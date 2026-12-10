import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MessageType, Range } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import ExecutionCodeActionProvider, { RUN_FILE, RUN_FILE_KIND, RUN_SECTION, RUN_SELECTION, type RunFileExecutionToken } from '../../../src/providers/lspCommands/ExecutionCodeActionProvider'
import { fileTarget } from '../../../src/providers/lspCommands/RunFile'

const text = "% café\nx = 1;\n"
const cursor = Range.create(1, 0, 1, 0)
const selection = Range.create(1, 0, 1, 6)

async function setup (test: (fixture: Awaited<ReturnType<typeof fixture>>) => Promise<void>): Promise<void> {
    const directory = await mkdtemp(path.join(os.tmpdir(), "run file's # "))
    try {
        await test(await fixture(directory))
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
}

async function fixture (directory: string) {
    const filename = path.join(directory, 'runFileFixture.m')
    await writeFile(filename, '\uFEFF' + text.replace(/\n/g, '\r\n'))
    const resolved = await realpath(filename)
    const uri = pathToFileURL(filename).href
    const doc = TextDocument.create(uri, 'matlab', 1, text)
    let current: TextDocument | undefined = doc
    let enabled = false
    let mdb: unknown[] = [resolved, 1]
    let which: unknown = resolved
    let onMdb: () => Promise<void> = async () => {}
    let onEval: () => Promise<unknown> = async () => {}
    let onInterrupt: () => void = () => {}
    let mvmReady = true
    const calls: string[] = []
    const evaluations: string[] = []
    const messages: Array<{ type: MessageType, message: string }> = []
    const traces: string[] = []
    const emitter = new EventEmitter()
    const provider = new ExecutionCodeActionProvider(Object.assign(emitter, {
        isReady: () => mvmReady,
        interrupt: () => { onInterrupt() },
        getMatlabRelease: () => 'R2026b',
        eval: (command: string): Promise<void> => {
            evaluations.push(command)
            return onEval() as Promise<void>
        },
        feval: async (command: string) => {
            calls.push(command)
            if (command === 'mdbfileonpath') { await onMdb(); return { result: mdb } }
            if (command === 'evalin') return { result: [which] }
            return { result: [] }
        }
    }), async () => enabled, () => [Range.create(0, 0, 2, 0)], {
        start: () => undefined,
        notify: (type, message) => { messages.push({ type, message }) }
    }, message => traces.push(message))
    const lookup = (): TextDocument | undefined => current
    return {
        filename, resolved, uri, doc, provider, emitter, calls, evaluations, messages, traces,
        enable: (value: boolean) => { enabled = value },
        close: () => { current = undefined },
        mdb: (value: unknown[]) => { mdb = value },
        which: (value: unknown) => { which = value },
        onMdb: (callback: () => Promise<void>) => { onMdb = callback },
        onEval: (callback: () => Promise<unknown>) => { onEval = callback },
        onInterrupt: (callback: () => void) => { onInterrupt = callback },
        mvmReady: (value: boolean) => { mvmReady = value },
        ready: () => emitter.emit('promptChange', 'READY', true),
        connect: () => { emitter.emit('stateChange', 'connected'); emitter.emit('promptChange', 'READY', true) },
        action: async (command = RUN_FILE as string, only?: string[]) => await provider.action({
            textDocument: { uri }, range: command === RUN_SELECTION ? selection : cursor, context: { diagnostics: [], only }
        }, lookup, command === RUN_FILE ? RUN_FILE : undefined),
        interrupt: async () => await provider.interrupt(['preflight', 0], () => false),
        interruptAction: async () => await provider.interruptAction({
            textDocument: { uri }, range: cursor, context: { diagnostics: [] }
        }, lookup),
        run: async (args?: unknown[], command: typeof RUN_FILE | typeof RUN_SECTION | typeof RUN_SELECTION = RUN_FILE) =>
            await provider.execute(args, lookup, () => false, command)
    }
}

describe('Standard MATLAB Run File', () => {
    it('is opt-in and decodes a file URI with special characters without executing on query', async () => {
        await setup(async h => {
            assert.equal(await h.action(), undefined)
            h.enable(true)
            assert.equal(fileTarget(h.uri)?.filename, h.filename)
            assert.equal(fileTarget('untitled:probe.m'), undefined)
            assert.equal(fileTarget(pathToFileURL(path.join(path.dirname(h.filename), '+pkg', 'f.m')).href), undefined)
            assert.equal(await h.action(RUN_FILE, ['quickfix']), undefined)
            const action = await h.action(RUN_FILE, ['matlab.execution'])
            assert.equal(action?.kind, RUN_FILE_KIND)
            assert.equal(action?.isPreferred, undefined)
            assert.deepEqual(h.calls, [])
            assert.deepEqual(h.evaluations, [])
            h.enable(false)
            await assert.rejects(h.run(action?.command?.arguments), /disabled/)
        })
    })

    it('runs only the resolved saved file using its guarded name', async () => {
        await setup(async h => {
            h.enable(true)
            h.connect()
            const args = (await h.action())?.command?.arguments
            assert.deepEqual(await h.run(args), { status: 'completed' })
            assert.deepEqual(h.calls, ['mdbfileonpath', 'evalin', 'matlabls.utils.saveHelper'])
            assert.match(h.evaluations[0], /runFileFixture; else/)
            assert.match(h.evaluations[0], /file''s #/)
            assert.ok(!h.evaluations[0].includes(text))
            h.ready()
            assert.deepEqual(await h.run(args), { status: 'completed' })
            assert.equal(h.calls.filter(call => call === 'mdbfileonpath').length, 2)
            assert.equal(h.calls.filter(call => call === 'evalin').length, 2)
            h.ready()
            h.which(path.join(path.dirname(h.filename), 'shadow.m'))
            await assert.rejects(h.run(args), /different or unconfirmed file/)
            await writeFile(h.filename, 'external = true;')
            await assert.rejects(h.run(args), /editor buffer differs/)
            assert.equal(h.evaluations.length, 2)
        })
    })

    it('rejects unsaved, externally changed, deleted and stale documents', async () => {
        await setup(async h => {
            h.enable(true)
            h.connect()
            const args = (await h.action())?.command?.arguments
            TextDocument.update(h.doc, [{ text: 'x = 2;' }], 2)
            await assert.rejects(h.run(args), /expired/)
            await assert.rejects(h.run((await h.action())?.command?.arguments), /editor buffer differs/)
            TextDocument.update(h.doc, [{ text }], 3)
            await writeFile(h.filename, 'external = true;')
            await assert.rejects(h.run((await h.action())?.command?.arguments), /editor buffer differs/)
            await unlink(h.filename)
            await assert.rejects(h.run((await h.action())?.command?.arguments), /could not be read/)
            const closed = (await h.action())?.command?.arguments
            h.close()
            await assert.rejects(h.run(closed), /expired/)
            assert.deepEqual(h.calls, [])
        })
    })

    it('rejects non-path, shadowed and unknown targets, even when status alone looks runnable', async () => {
        await setup(async h => {
            h.enable(true)
            h.connect()
            for (const [status, error] of [[0, /search path/], [2, /shadowed/], [17, /shadowed/], [20, /could not confirm/]] as const) {
                h.mdb([h.resolved, status])
                await assert.rejects(h.run((await h.action())?.command?.arguments), error)
            }
            h.mdb([h.resolved, 1])
            h.which('built-in (other)')
            await assert.rejects(h.run((await h.action())?.command?.arguments), /different or unconfirmed/)
            assert.deepEqual(h.evaluations, [])
        })
    })

    it('locks all standard execution entries through preflight and discards a disconnected run', async () => {
        await setup(async h => {
            h.enable(true)
            const file = (await h.action())?.command?.arguments
            await assert.rejects(h.run(file), /Connect MATLAB/)
            h.connect()
            h.emitter.emit('promptChange', 'BUSY', false)
            await assert.rejects(h.run(file), /idle/)
            h.ready()
            const accepted: RunFileExecutionToken[] = []
            const submitted: RunFileExecutionToken[] = []
            const settled: RunFileExecutionToken[] = []
            h.provider.onRunFileExecution({
                accepted: token => { accepted.push(token) },
                submitted: token => { submitted.push(token) },
                settled: token => { settled.push(token) }
            })
            let enter = (): void => {}
            let finish = (): void => {}
            const entered = new Promise<void>(resolve => { enter = resolve })
            h.onMdb(async () => {
                enter()
                await new Promise<void>(resolve => { finish = resolve })
            })
            const pending = h.run(file)
            await entered
            assert.match(h.traces[h.traces.length - 1], /order=3 mdbfileonpath begin$/)
            assert.ok(h.traces.every(line => !line.includes(h.filename)))
            assert.equal(accepted.length, 1)
            assert.equal(h.provider.canStopRunFile(accepted[0]), false)
            assert.deepEqual(submitted, [])
            assert.deepEqual(settled, [])
            assert.equal(await h.interruptAction(), undefined)
            assert.equal((await h.interrupt()).status, 'refused')
            for (const command of [RUN_FILE, RUN_SECTION, RUN_SELECTION] as const) {
                await assert.rejects(h.run((await h.action(command))?.command?.arguments, command), /idle/)
            }
            h.emitter.emit('stateChange', 'disconnected')
            await assert.rejects(pending, /disconnected before Run File was submitted/)
            assert.deepEqual(settled, accepted)
            h.connect()
            finish()
            await Promise.resolve()
            assert.deepEqual(h.evaluations, [])
        })
    })

    it('checks the actual file again after the MATLAB path check', async () => {
        await setup(async h => {
            h.enable(true)
            h.connect()
            h.onMdb(async () => { await writeFile(h.filename, 'x = 2;') })
            await assert.rejects(h.run((await h.action())?.command?.arguments), /editor buffer differs/)
            assert.deepEqual(h.evaluations, [])
        })
    })
})

describe('Run File debugger ownership', () => {
    it('tracks acceptance and submission with the same token before a synchronous native debugger event', async () => {
        await setup(async h => {
            h.enable(true)
            h.connect()
            const accepted: RunFileExecutionToken[] = []
            const submitted: RunFileExecutionToken[] = []
            const settled: RunFileExecutionToken[] = []
            const events: string[] = []
            const eligibleBeforeEval: boolean[] = []
            const dispose = h.provider.onRunFileExecution({
                accepted: token => {
                    accepted.push(token)
                    events.push('accepted')
                },
                submitted: token => {
                    submitted.push(token)
                    events.push('submitted')
                    eligibleBeforeEval.push(h.provider.canStopRunFile(token))
                },
                settled: token => {
                    settled.push(token)
                    events.push('settled')
                }
            })
            for (const command of [RUN_SECTION, RUN_SELECTION] as const) {
                await h.run((await h.action(command))?.command?.arguments, command)
                h.ready()
            }
            assert.deepEqual(events, [])
            h.mdb([h.resolved, 0])
            const file = (await h.action())?.command?.arguments
            await assert.rejects(h.run(file), /search path/)
            assert.deepEqual(events, ['accepted', 'settled'])
            assert.deepEqual(settled, accepted)
            assert.deepEqual(submitted, [])
            h.mdb([h.resolved, 1])
            h.onMdb(async () => { assert.deepEqual(events, ['accepted', 'settled', 'accepted']) })
            h.emitter.once('EnterDebuggerEvent', () => {
                assert.equal(submitted.length, 1)
                assert.equal(h.provider.canStopRunFile(submitted[0]), true)
                events.push('stopped')
            })
            h.onEval(async () => { h.emitter.emit('EnterDebuggerEvent') })
            await h.run(file)
            assert.notEqual(accepted[0], accepted[1])
            assert.deepEqual(submitted, accepted.slice(1))
            assert.deepEqual(settled, accepted)
            const expected = ['accepted', 'settled', 'accepted', 'submitted', 'stopped', 'settled']
            assert.deepEqual(events, expected)
            assert.deepEqual(eligibleBeforeEval, [false])

            dispose()
            h.ready()
            h.onMdb(async () => {})
            await h.run(file)
            assert.deepEqual(events, expected)
        })
    })

    it('allows one scoped interrupt and preserves the LSP interrupt acknowledgment', async () => {
        await setup(async h => {
            h.enable(true)
            h.connect()
            let submitted!: RunFileExecutionToken
            let finish!: () => void
            h.provider.onRunFileExecution({ submitted: token => { submitted = token }, settled: () => {} })
            const entered = new Promise<void>(resolve => {
                h.onEval(() => new Promise<void>(done => { finish = done; resolve() }))
            })
            const pending = h.run((await h.action())?.command?.arguments)
            await entered

            let interrupts = 0
            h.onInterrupt(() => {
                assert.equal(h.provider.canStopRunFile(submitted), false)
                interrupts++
            })
            assert.equal(h.provider.interruptRunFile(Symbol()), false)
            h.mvmReady(false)
            assert.equal(h.provider.interruptRunFile(submitted), false)
            h.mvmReady(true)
            assert.ok(await h.interruptAction())
            assert.equal(h.provider.interruptRunFile(submitted), true)
            h.provider.releaseRunFileStop(submitted)
            assert.equal(h.provider.interruptRunFile(submitted), false)
            assert.equal(h.provider.claimRunFileStop(submitted), false)
            assert.equal(await h.interruptAction(), undefined)
            assert.equal(interrupts, 1)
            assert.deepEqual(h.messages.map(({ type }) => type), [MessageType.Info])
            finish()
            await pending
        })
    })

    it('releases a rejected paused Stop while the original Run File is live', async () => {
        await setup(async h => {
            h.enable(true)
            h.connect()
            let token!: RunFileExecutionToken
            let finish!: () => void
            h.provider.onRunFileExecution({ submitted: value => { token = value }, settled: () => {} })
            const entered = new Promise<void>(resolve => {
                h.onEval(() => new Promise<void>(done => { finish = done; resolve() }))
            })
            const pending = h.run((await h.action())?.command?.arguments)
            await entered
            h.emitter.emit('promptChange', 'DEBUG', true)
            assert.equal(h.provider.claimRunFileStop(token), true)
            assert.equal(await h.interruptAction(), undefined)
            h.provider.releaseRunFileStop(Symbol())
            assert.equal(h.provider.canStopRunFile(token), false)
            h.provider.releaseRunFileStop(token)
            assert.equal(h.provider.canStopRunFile(token), true)
            assert.ok(await h.interruptAction())
            assert.equal(h.provider.claimRunFileStop(token), true)

            h.ready()
            h.emitter.emit('promptChange', 'BUSY', false)
            h.provider.releaseRunFileStop(token)
            assert.equal(h.provider.canStopRunFile(token), false)
            finish()
            await pending
            h.provider.releaseRunFileStop(token)
            assert.equal(h.provider.canStopRunFile(token), false)
        })
    })

    it('merges only the detail-free Run File error from a claimed paused Stop', async () => {
        const noDetails = { error: {} }
        const transportMessage = 'MVM request error: MATLAB returned an error response without details.'
        const cases = [
            { stop: 'claimed', response: noDetails, message: undefined },
            { stop: 'claimed', response: { error: { id: 'Tests:RunError', msg: 'Program error' } },
                message: 'MATLAB reported an execution error: Tests:RunError: Program error' },
            { stop: 'released', response: noDetails, message: transportMessage },
            { stop: undefined, response: noDetails, message: transportMessage }
        ] as const
        await setup(async h => {
            h.enable(true)
            h.connect()
            let token!: RunFileExecutionToken
            h.provider.onRunFileExecution({ submitted: value => { token = value }, settled: () => {} })
            const args = (await h.action())?.command?.arguments
            for (const { stop, response, message } of cases) {
                h.onEval(async () => {
                    if (stop !== undefined) {
                        h.emitter.emit('promptChange', 'DEBUG', true)
                        assert.equal(h.provider.claimRunFileStop(token), true)
                        if (stop === 'released') h.provider.releaseRunFileStop(token)
                    }
                    return response
                })
                assert.deepEqual(await h.run(args), { status: 'completed' })
                assert.deepEqual(h.messages.splice(0), message === undefined ? [] : [{ type: MessageType.Error, message }])
                h.ready()
            }
        })
    })

    it('revokes old ownership across disconnect and a replacement run', async () => {
        await setup(async h => {
            h.enable(true)
            h.connect()
            const submitted: RunFileExecutionToken[] = []
            const settled: RunFileExecutionToken[] = []
            h.provider.onRunFileExecution({
                submitted: token => { submitted.push(token) },
                settled: token => { settled.push(token) }
            })
            let finishFirst!: () => void
            const firstEntered = new Promise<void>(resolve => {
                h.onEval(() => new Promise<void>(done => { finishFirst = done; resolve() }))
            })
            const first = h.run((await h.action())?.command?.arguments)
            const disconnected = assert.rejects(first, /disconnected during execution/)
            await firstEntered
            const oldToken = submitted[0]
            assert.equal(h.provider.canStopRunFile(oldToken), true)
            assert.equal(h.provider.claimRunFileStop(oldToken), true)
            h.emitter.emit('stateChange', 'disconnected')
            h.provider.releaseRunFileStop(oldToken)
            assert.equal(h.provider.claimRunFileStop(oldToken), false)
            await disconnected
            assert.deepEqual(settled, [oldToken])

            h.connect()
            let finishSecond!: () => void
            const secondEntered = new Promise<void>(resolve => {
                h.onEval(() => new Promise<void>(done => { finishSecond = done; resolve() }))
            })
            const second = h.run((await h.action())?.command?.arguments)
            await secondEntered
            const newToken = submitted[1]
            assert.notEqual(newToken, oldToken)
            finishFirst()
            assert.equal(h.provider.interruptRunFile(oldToken), false)
            assert.equal(h.provider.claimRunFileStop(newToken), true)
            h.provider.releaseRunFileStop(oldToken)
            assert.equal(h.provider.claimRunFileStop(newToken), false)
            assert.equal(h.provider.interruptRunFile(newToken), false)
            finishSecond()
            await second
            assert.deepEqual(settled, [oldToken, newToken])
        })
    })

    it('settles ownership after a synchronous eval failure and an asynchronous rejection', async () => {
        await setup(async h => {
            h.enable(true)
            h.connect()
            const submitted: RunFileExecutionToken[] = []
            const settled: RunFileExecutionToken[] = []
            h.provider.onRunFileExecution({
                submitted: token => { submitted.push(token) },
                settled: token => { settled.push(token) }
            })
            const file = (await h.action())?.command?.arguments
            const fail = (): never => { throw new Error('MVM failure') }
            h.onEval(fail)
            await assert.rejects(h.run(file), /could not be confirmed/)
            h.ready()
            h.onEval(async () => { fail() })
            await assert.rejects(h.run(file), /could not be confirmed/)
            assert.equal(submitted.length, 2)
            assert.deepEqual(settled, submitted)
            assert.ok(settled.every(token => !h.provider.canStopRunFile(token)))
        })
    })
})
