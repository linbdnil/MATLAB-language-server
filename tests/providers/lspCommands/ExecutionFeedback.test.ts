import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { CancellationToken, Connection, MessageType, Range, TextDocuments } from 'vscode-languageserver/node'
import { TextDocument } from 'vscode-languageserver-textdocument'
import ExecutionCodeActionProvider, { INTERRUPT_SESSION, RUN_SECTION, RUN_SELECTION } from '../../../src/providers/lspCommands/ExecutionCodeActionProvider'
import ExecuteCommandProvider from '../../../src/providers/lspCommands/ExecuteCommandProvider'
import LspExecutionFeedback from '../../../src/providers/lspCommands/LspExecutionFeedback'

function deferred<T> (): { promise: Promise<T>, resolve: (value: T) => void, reject: (reason: Error) => void } {
    let resolve!: (value: T) => void
    let reject!: (reason: Error) => void
    const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
    return { promise, resolve, reject }
}

function setup () {
    const events = new EventEmitter()
    const messages: Array<{ type: MessageType, message: string }> = []
    const phases: string[] = []
    const executionIds: string[] = []
    let next = deferred<unknown>()
    let calls = 0
    let interrupts = 0
    let enabled = true
    const ready = (): void => { events.emit('promptChange', 'READY', true) }
    const connect = (): void => { events.emit('stateChange', 'connected'); ready() }
    const doc = TextDocument.create('file:///d1.m', 'matlab', 1, 'disp(1)')
    const lookup = (): TextDocument => doc
    const provider = new ExecutionCodeActionProvider(Object.assign(events, {
        isReady: () => true,
        interrupt: () => { interrupts++ },
        getMatlabRelease: () => 'R2026b',
        eval: async () => { calls++; return await next.promise },
        feval: async () => { calls++; return await next.promise }
    }), async () => enabled, () => [Range.create(0, 0, 0, 0)], {
        start: id => {
            executionIds.push(id)
            phases.push('begin')
            return { report: value => phases.push(value), end: value => phases.push('end: ' + value) }
        },
        notify: (type, message) => { messages.push({ type, message }) }
    })
    const action = async (section = false): Promise<unknown[] | undefined> => (await provider.action({
        textDocument: { uri: doc.uri }, range: Range.create(0, 0, 0, section ? 0 : 7), context: { diagnostics: [] }
    }, lookup))?.command?.arguments

    const commands = new ExecuteCommandProvider({} as ConstructorParameters<typeof ExecuteCommandProvider>[0], provider)
    connect()
    return {
        command: async (args: unknown[] | undefined, command = RUN_SELECTION) => await commands.handleExecuteCommand({ command, arguments: args }, { get: lookup } as TextDocuments<TextDocument>, CancellationToken.None),
        action, events, messages, phases, executionIds, connect, ready,
        get interrupts () { return interrupts },
        interruptAction: async () => (await provider.interruptAction({
            textDocument: { uri: doc.uri }, range: Range.create(0, 0, 0, 7), context: { diagnostics: [] }
        }, lookup))?.command?.arguments,
        interrupt: async (args: unknown[] | undefined, cancelled = () => false) => await provider.interrupt(args, cancelled),
        execute: async (args: unknown[] | undefined, cancelled = () => false) => await provider.execute(args, lookup, cancelled),
        executeSection: async () => await provider.execute(await action(true), lookup, () => false, RUN_SECTION),
        replaceReply: () => { next = deferred<unknown>(); return next },
        get reply () { return next },
        get calls () { return calls },
        disable: () => { enabled = false }
    }
}

describe('Standard MATLAB execution feedback', () => {
    it('returns handled outcomes with one notification and keeps invalid parameters as RPC errors', async () => {
        const h = setup()
        h.events.emit('promptChange', 'BUSY', false)
        const outcome = await h.command(await h.action())
        assert.equal(outcome?.status, 'refused')
        assert.equal(h.calls, 0)
        assert.equal(h.messages.length, 1)
        await assert.rejects(h.command([]), /Invalid or expired/)
        assert.equal(h.messages.length, 1)
        h.ready()
        h.reply.resolve({ error: { id: 'D1:Mvm', msg: 'request error' } })
        assert.equal((await h.command(await h.action(true), RUN_SECTION))?.status, 'mvmError')
        assert.equal(h.messages.length, 2)
        h.ready()
        const reply = h.replaceReply()
        const pending = h.command(await h.action())
        await delay(0)
        reply.reject(new Error('transport lost'))
        assert.equal((await pending)?.status, 'unknown')
        assert.equal(h.messages.length, 3)
    })

    it('reuses one cached action with independent execution progress only after settlement and READY', async () => {
        const h = setup()
        const ticket = await h.action()
        const first = h.execute(ticket)
        await delay(0)
        h.ready()
        await assert.rejects(h.execute(ticket), /idle/)
        h.reply.resolve({})
        await first
        assert.deepEqual(await h.execute(ticket), { status: 'completed' })
        assert.equal(h.calls, 2)
        assert.equal(new Set(h.executionIds).size, 2)
        assert.equal(h.phases.filter(phase => phase === 'end: Response settled').length, 2)
        h.events.emit('stateChange', 'disconnected')
        h.connect()
        await assert.rejects(h.execute(ticket), /expired/)
        assert.equal(h.calls, 2)
    })

    it('settles without READY and waits for the actual prompt before accepting another run', async () => {
        const h = setup()
        const ticket = await h.action()
        const run = h.execute(await h.action())
        await delay(0)
        h.reply.resolve({ requestID: 'wire' })
        assert.deepEqual(await run, { status: 'completed' })
        assert.deepEqual(h.phases, ['begin', 'Submitted / Awaiting response', 'end: Response settled'])
        assert.deepEqual(h.messages, [])
        await assert.rejects(h.execute(ticket), /idle/)
        h.ready()
        assert.deepEqual(await h.execute(ticket), { status: 'completed' })
    })

    it('keeps the guard through early READY and post-submission LSP cancellation', async () => {
        const h = setup()
        let cancelled = false
        const ticket = await h.action()
        const run = h.execute(await h.action(), () => cancelled)
        await delay(0)
        h.events.emit('inputPrompt', 'test input')
        h.events.emit('promptChange', 'INPUT', false)
        h.ready()
        cancelled = true
        await assert.rejects(h.execute(ticket), /idle/)
        assert.equal(h.calls, 1)
        assert.ok(h.phases.some(value => value.includes('Session waiting for input')))
        h.reply.resolve({ requestID: 'wire', error: { id: 'D1:Explicit', msg: 'user error' } })
        assert.deepEqual(await run, { status: 'completed' })
        assert.deepEqual(h.messages.map(entry => entry.type), [MessageType.Warning, MessageType.Error])
        assert.match(h.messages[1].message, /D1:Explicit: user error/)
        assert.equal(h.phases.filter(value => value.startsWith('end:')).length, 1)
    })

    it('reports a native Section feval error once as a request error', async () => {
        const h = setup()
        h.reply.resolve({ requestID: 'wire', error: { id: 'D1:Mvm', msg: 'request error' } })
        await assert.rejects(h.executeSection(), /MVM request error/)
        assert.equal(h.messages.length, 1)
        assert.equal(h.messages[0].type, MessageType.Error)
        assert.match(h.messages[0].message, /D1:Mvm/)
        assert.equal(h.phases.at(-1), 'end: Response settled')
    })

    it('cleans up on disconnect and ignores late errors from the old connection', async () => {
        const h = setup()
        const oldReply = h.reply
        const first = h.execute(await h.action())
        const rejected = assert.rejects(first, /may have run/)
        await delay(0)
        h.events.emit('stateChange', 'disconnected')
        h.connect()
        await rejected
        const newReply = h.replaceReply()
        const ticket = await h.action()
        const second = h.execute(await h.action())
        await delay(0)
        oldReply.resolve({ error: { id: 'D1:Late', msg: 'late error' } })
        h.ready()
        await assert.rejects(h.execute(ticket), /idle/)
        newReply.resolve({})
        await second
        assert.deepEqual(h.phases.filter(value => value.startsWith('end:')), [
            'end: Execution result unknown', 'end: Response settled'
        ])
        assert.equal(h.messages.filter(entry => /may have run/.test(entry.message)).length, 1)
        assert.ok(h.messages.every(entry => !entry.message.includes('D1:Late')))
    })

    it('does not start cancelled or disabled requests and cleans up rejected transport promises', async () => {
        const h = setup()
        const ticket = await h.action()
        await assert.rejects(h.execute(ticket, () => true), /cancelled/)
        assert.equal(h.calls, 0)
        assert.deepEqual(h.phases, [])
        assert.deepEqual(h.messages, [])
        const run = h.execute(ticket)
        const rejected = assert.rejects(run, /could not be confirmed/)
        await delay(0)
        h.reply.reject(new Error('transport lost'))
        await rejected
        assert.equal(h.messages.length, 1)
        assert.equal(h.phases.at(-1), 'end: Execution result unknown')
        h.disable()
        await assert.rejects(h.execute(ticket), /disabled/)
        assert.equal(h.messages.length, 1)
    })
})

describe('MATLAB execution LSP progress', () => {
    function progressHarness (supported: boolean, timeoutMs = 1000) {
        const creation = deferred<void>()
        const sent: unknown[] = []
        let creates = 0
        const connection = {
            sendRequest: async () => { creates++; await creation.promise },
            sendProgress: async (_: unknown, token: string, value: unknown) => { sent.push({ token, value }) },
            sendNotification: async () => { throw new Error('client closed') }
        } as unknown as Connection
        const feedback = new LspExecutionFeedback(connection, () => supported, timeoutMs)
        return { feedback, creation, sent, get creates () { return creates } }
    }

    it('sends one begin and end on the same token and deduplicates reports', async () => {
        const h = progressHarness(true)
        const progress = h.feedback.start('id', 'Run')
        h.creation.resolve(undefined)
        await delay(0)
        progress?.report('Submitted / Awaiting response')
        progress?.report('Submitted / Awaiting response')
        progress?.end('Response settled')
        progress?.end('second end')
        progress?.report('late')
        assert.deepEqual(h.sent, [
            { token: 'matlab-execution-id', value: { kind: 'begin', title: 'Run', message: 'Preparing', cancellable: false } },
            { token: 'matlab-execution-id', value: { kind: 'report', message: 'Submitted / Awaiting response', cancellable: false } },
            { token: 'matlab-execution-id', value: { kind: 'end', message: 'Response settled' } }
        ])
    })

    it('ignores unsupported, rejected, late and timed-out creation and failed notifications', async () => {
        const unsupported = progressHarness(false)
        assert.equal(unsupported.feedback.start('id', 'Run'), undefined)
        assert.equal(unsupported.creates, 0)
        for (const mode of ['rejected', 'late', 'timeout']) {
            const h = progressHarness(true, 5)
            const progress = h.feedback.start('id', 'Run')
            if (mode === 'late') progress?.end('Ends early')
            if (mode === 'timeout') await delay(20)
            if (mode === 'rejected') h.creation.reject(new Error('declined'))
            else h.creation.resolve(undefined)
            await delay(0)
            progress?.end('Finished')
            h.feedback.notify(MessageType.Warning, 'client closed')
            assert.deepEqual(h.sent, [])
        }
    })
})

describe('Standard MATLAB explicit interrupt', () => {
    it('sends only one explicit interrupt and keeps the run and progress pending', async () => {
        const h = setup()
        const ticket = await h.action()
        assert.equal(await h.interruptAction(), undefined)
        let cancelled = false
        const run = h.execute(ticket, () => cancelled)
        await delay(0)
        const action = await h.interruptAction()
        assert.ok(action)
        cancelled = true
        await assert.rejects(h.interrupt(action, () => true), /cancelled/)
        assert.equal(h.interrupts, 0)
        assert.deepEqual(await h.command(action, INTERRUPT_SESSION), { status: 'interruptRequested' })
        assert.equal((await h.interrupt(action)).status, 'refused')
        assert.equal(h.interrupts, 1)
        await assert.rejects(h.execute(ticket), /idle/)
        assert.equal(h.phases.some(phase => phase.startsWith('end:')), false)
        h.reply.resolve({})
        assert.deepEqual(await run, { status: 'completed' })
        assert.equal(h.phases.at(-1), 'end: Response settled')
    })


    it('merges a detail-free Run reply into its interrupt acknowledgment only', async () => {
        for (const command of [RUN_SELECTION, RUN_SECTION]) {
            const h = setup()
            const ticket = await h.action(command === RUN_SECTION)
            const run = h.command(ticket, command)
            await delay(0)
            assert.equal((await h.interrupt(await h.interruptAction())).status, 'interruptRequested')
            h.reply.resolve({ error: {} })
            assert.equal((await run)?.status, command === RUN_SECTION ? 'mvmError' : 'completed')
            assert.deepEqual(h.messages.map(entry => entry.type), [MessageType.Info])
            assert.equal(h.phases.at(-1), 'end: Response settled')
            h.ready()
            h.replaceReply().resolve({ error: {} })
            await h.command(ticket, command)
            assert.deepEqual(h.messages.map(entry => entry.type), [MessageType.Info, MessageType.Error])
        }
    })

    it('still reports identifiable MATLAB errors after an explicit interrupt', async () => {
        const h = setup()
        const run = h.command(await h.action())
        await delay(0)
        await h.interrupt(await h.interruptAction())
        h.reply.resolve({ error: { id: 'D2:UserError' } })
        await run
        assert.deepEqual(h.messages.map(entry => entry.type), [MessageType.Info, MessageType.Error])
        assert.match(h.messages[1].message, /D2:UserError/)
    })

    it('rejects cached actions after idle, natural settlement, a new run and reconnect', async () => {
        const h = setup()
        const ticket = await h.action()
        const first = h.execute(ticket)
        await delay(0)
        const old = await h.interruptAction()
        assert.ok(old)
        h.ready()
        h.events.emit('promptChange', 'BUSY', false)
        assert.equal(await h.interruptAction(), undefined)
        assert.equal((await h.interrupt(old)).status, 'refused')
        h.reply.resolve({})
        await first
        assert.equal((await h.interrupt(old)).status, 'refused')
        h.ready()
        h.replaceReply()
        const second = h.execute(ticket)
        const rejected = assert.rejects(second, /disconnected/)
        await delay(0)
        const later = await h.interruptAction()
        assert.ok(later)
        assert.notDeepEqual(later, old)
        assert.equal((await h.interrupt(old)).status, 'refused')
        h.events.emit('stateChange', 'disconnected')
        h.connect()
        await rejected
        const thirdReply = h.replaceReply()
        const third = h.execute(await h.action())
        await delay(0)
        assert.equal((await h.interrupt(later)).status, 'refused')
        assert.equal(h.interrupts, 0)
        thirdReply.resolve({})
        await third
    })
})
