import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { CodeActionParams } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import ExecutionCodeActionProvider, { RUN_SELECTION_KIND } from '../../../src/providers/lspCommands/ExecutionCodeActionProvider'

function setup () {
    const mvm = new EventEmitter()
    const commands: Array<[string, boolean]> = []
    let doc = TextDocument.create('file:///probe.m', 'matlab', 1, '%😀\r\nx = 1;\r\n')
    let enabled = true
    let ready = true
    let pending = Promise.resolve()
    const provider = new ExecutionCodeActionProvider(Object.assign(mvm, {
        isReady: () => ready,
        feval: async () => undefined,
        getMatlabRelease: () => null,
        eval: async (text: string, user: boolean) => { commands.push([text, user]); await pending }
    }), async () => enabled)
    const p = (line: number, character: number) => ({ line, character })
    const r = { start: p(0, 1), end: p(1, 6) }
    const lookup = () => doc
    const action = async (range = r, only?: string[]) => await provider.action({
        textDocument: { uri: doc.uri }, range, context: { diagnostics: [], only }
    } as CodeActionParams, lookup)
    const execute = async (args?: unknown[], cancelled = false) => await provider.execute(args, lookup, () => cancelled)
    const connect = () => {
        mvm.emit('stateChange', 'connected')
        mvm.emit('promptChange', 'READY', true)
    }
    return { provider, mvm, commands, action, execute, connect, p, r,
        enable: (value: boolean) => { enabled = value }, ready: (value: boolean) => { ready = value },
        delay: (value: Promise<void>) => { pending = value },
        replace: (value: TextDocument) => { doc = value },
        document: () => doc }
}

describe('Standard MATLAB Run Selection', () => {
    it('is opt-in, honors kind filters, and queries without executing', async () => {
        const h = setup()
        h.enable(false)
        assert.equal(await h.action(), undefined)
        await assert.rejects(h.execute([]), /disabled/)
        h.enable(true)
        const action = await h.action(h.r, ['matlab.execution'])
        assert.equal(action?.kind, RUN_SELECTION_KIND)
        assert.equal(action?.isPreferred, undefined)
        assert.equal(await h.action(h.r, ['quickfix']), undefined)
        assert.equal(await h.action({ start: h.p(0, 0), end: h.p(0, 0) }), undefined)
        assert.deepEqual(h.commands, [])
        h.enable(false)
        await assert.rejects(h.execute(action?.command?.arguments), /disabled/)
        h.replace(TextDocument.create('file:///probe.m', 'plaintext', 1, 'a'))
        h.enable(true)
        assert.equal(await h.action(), undefined)
    })

    it('checks UTF-16 positions and rejects clipped, split, malformed and reversed ranges', async () => {
        const h = setup()
        for (const range of [
            { start: h.p(0, 2), end: h.p(1, 0) },
            { start: h.p(0, 4), end: h.p(1, 0) },
            { start: h.p(0, 0), end: h.p(7, 0) },
            { start: h.p(1, 0), end: h.p(0, 0) },
            { start: h.p(0, -1), end: h.p(1, 0) }
        ]) assert.equal(await h.action(range), undefined)
        h.connect()
        const action = await h.action()
        await assert.rejects(h.execute([{ uri: 'file:///probe.m' }]), /Invalid/)
        assert.deepEqual(await h.execute(action?.command?.arguments), { status: 'completed' })
        assert.deepEqual(h.commands, [['😀\r\nx = 1;', true]])
        await assert.rejects(h.execute(action?.command?.arguments), /already used/)
    })

    it('rejects changed documents and reopened documents with reused version and content', async () => {
        const h = setup()
        const original = h.document()
        const beforeChange = await h.action()
        TextDocument.update(original, [{ text: original.getText() }], 2)
        await assert.rejects(h.execute(beforeChange?.command?.arguments), /expired/)
        const beforeClose = await h.action()
        h.replace(TextDocument.create(original.uri, 'matlab', original.version, original.getText()))
        await assert.rejects(h.execute(beforeClose?.command?.arguments), /expired/)
    })

    it('rejects unknown, busy, input and pending execution and checks cancel before submission', async () => {
        const h = setup()
        const args = (await h.action())?.command?.arguments
        await assert.rejects(h.execute(args), /Connect MATLAB/)
        h.connect()
        h.ready(false)
        await assert.rejects(h.execute(args), /Connect MATLAB/)
        h.ready(true)
        h.mvm.emit('promptChange', 'BUSY', false)
        await assert.rejects(h.execute(args), /idle/)
        h.mvm.emit('promptChange', 'READY', true)
        h.mvm.emit('inputPrompt', 'input')
        await assert.rejects(h.execute(args), /idle/)
        h.mvm.emit('promptChange', 'READY', true)
        let release = () => {}
        const other = h.provider.trackCommand(async () => await new Promise<void>(resolve => { release = resolve }), false)
        h.mvm.emit('promptChange', 'READY', true)
        await assert.rejects(h.execute(args), /idle/)
        release()
        await other
        await assert.rejects(h.execute(args, true), /cancelled/)
        assert.deepEqual(h.commands, [])
    })

    it('blocks concurrent commands and reports disconnect without replaying', async () => {
        const h = setup()
        h.connect()
        const first = (await h.action())?.command?.arguments
        const second = (await h.action())?.command?.arguments
        h.delay(new Promise<void>(() => {}))
        const pending = h.execute(first)
        await Promise.resolve()
        h.mvm.emit('promptChange', 'READY', true)
        await assert.rejects(h.execute(second), /idle/)
        h.mvm.emit('stateChange', 'disconnected')
        await assert.rejects(pending, /disconnected/)
        assert.equal(h.commands.length, 1)
    })
})
