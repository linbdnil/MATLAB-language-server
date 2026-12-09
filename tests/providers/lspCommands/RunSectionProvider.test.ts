import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Range } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import ExecutionCodeActionProvider, { RUN_SECTION, RUN_SECTION_KIND } from '../../../src/providers/lspCommands/ExecutionCodeActionProvider'
import { sectionArguments, sectionAtLine } from '../../../src/providers/lspCommands/RunSection'

const source = 'intro = 1;\r\n%% First\r\nx = 2;\r\n%% Empty\r\n% Comment\r\n%% Last\r\ny = 3;'
const r = (start: number, end: number): Range => Range.create(start, 0, end, 0)
const ranges = [r(0, 0), r(1, 2), r(3, 4), r(5, 6)]

function setup () {
    const emitter = new EventEmitter()
    const calls: unknown[][] = []
    let document = TextDocument.create('file:///probe.m', 'matlab', 8, source)
    let enabled = false
    let sections: readonly Range[] | undefined = ranges
    let output: Promise<unknown> = Promise.resolve(undefined)
    const provider = new ExecutionCodeActionProvider(Object.assign(emitter, {
        isReady: () => true,
        interrupt: () => {},
        getMatlabRelease: () => 'R2026b',
        eval: async (...args: unknown[]) => { calls.push(args); await output },
        feval: async (...args: unknown[]) => { calls.push(args); return await output }
    }), async () => enabled, () => sections)
    const lookup = () => document
    const action = async (line: number, endCharacter = 0, only?: string[]) => await provider.action({
        textDocument: { uri: document.uri },
        range: Range.create(line, 0, line, endCharacter),
        context: { diagnostics: [], only }
    }, lookup)
    return {
        action, calls, emitter, document: lookup,
        connect: () => {
            emitter.emit('stateChange', 'connected')
            emitter.emit('promptChange', 'READY', true)
        },
        enable: (value: boolean) => { enabled = value },
        model: (value?: readonly Range[]) => { sections = value },
        replace: (value: TextDocument) => { document = value },
        hold: (value: Promise<unknown>) => { output = value },
        execute: async (args: unknown[] | undefined, section = true) =>
            await provider.execute(args, lookup, () => false, section ? RUN_SECTION : undefined)
    }
}

describe('Standard MATLAB Run Section', () => {
    it('uses inclusive parser ranges for the prelude, marker, nested sections and EOF', () => {
        assert.equal(sectionAtLine(source, ranges, 0), ranges[0])
        assert.equal(sectionAtLine(source, ranges, 1), ranges[1])
        assert.equal(sectionAtLine(source, ranges, 2), ranges[1])
        assert.equal(sectionAtLine(source, ranges, 3), undefined)
        assert.equal(sectionAtLine(source, ranges, 4), undefined)
        assert.equal(sectionAtLine(source, ranges, 5), ranges[3])
        assert.equal(sectionAtLine(source, ranges, 6), ranges[3])
        assert.equal(sectionAtLine(source, ranges, 7), undefined)
        assert.deepEqual(sectionAtLine(source, [r(0, 6), ...ranges], 2), ranges[1])
        assert.deepEqual(sectionAtLine('x=1;\ny=2;', [r(0, 1)], 1), r(0, 1))
        assert.equal(sectionAtLine('%{\nnotCode\n%}\n', [r(1, 2)], 1), undefined)
    })

    it('uses native VS Code argument shapes at the R2023a/R2023b boundary', () => {
        const doc = setup().document()
        const common = [-1, 'vscode', '', false, false]
        assert.deepEqual(sectionArguments(doc, ranges[1], ranges, 'R2023a'),
            ['probe.m', 'probe.m', source, 11, 16, ...common])
        assert.deepEqual(sectionArguments(doc, ranges[1], ranges, 'R2023b'),
            ['probe.m', 'probe.m', source, 2, 3, ...common, [[1, 1], [2, 3], [4, 5], [6, 7]]])
        assert.equal(sectionArguments(doc, ranges[1], ranges, null), undefined)
        assert.equal(sectionArguments(doc, ranges[1], ranges, 'R2021a'), undefined)
    })

    it('gates queries on opt-in, kind, and current section metadata without dispatching', async () => {
        const h = setup()
        assert.equal(await h.action(0), undefined)
        h.enable(true)
        assert.equal(await h.action(1, 0, ['quickfix']), undefined)
        assert.equal(await h.action(3), undefined)
        const action = await h.action(1, 0, ['matlab.execution'])
        assert.equal(action?.kind, RUN_SECTION_KIND)
        assert.equal(action?.isPreferred, undefined)
        assert.deepEqual(action?.command?.arguments?.[0].range, ranges[1])
        h.model()
        assert.equal(await h.action(1), undefined)
        await assert.rejects(h.execute(action?.command?.arguments), /expired/)
        assert.deepEqual(h.calls, [])
    })

    it('uses the synced buffer and rejects stale, reopened and cross-command snapshots', async () => {
        const h = setup()
        h.enable(true)
        const stale = (await h.action(2))?.command?.arguments
        const next = source.replace('x = 2;', 'x = 42;')
        TextDocument.update(h.document(), [{ text: next }], 9)
        await assert.rejects(h.execute(stale), /expired/)
        const reopened = (await h.action(2))?.command?.arguments
        h.replace(TextDocument.create(h.document().uri, 'matlab', 9, next))
        await assert.rejects(h.execute(reopened), /expired/)
        const current = (await h.action(2))?.command?.arguments
        await assert.rejects(h.execute(current), /Connect MATLAB/)
        await assert.rejects(h.execute(current, false), /expired/)
        h.connect()
        h.emitter.emit('promptChange', 'BUSY', false)
        await assert.rejects(h.execute(current), /idle/)
        h.emitter.emit('promptChange', 'READY', true)
        assert.deepEqual(await h.execute(current), { status: 'completed' })
        assert.deepEqual(h.calls[0], ['matlab.internal.editor.evaluateCode', 0,
            sectionArguments(h.document(), ranges[1], ranges, 'R2026b'), true, ['Debugging']])
        await assert.rejects(h.execute(current), /idle/)
    })

    it('rejects cross-command execution while either request is pending', async () => {
        for (const sectionFirst of [true, false]) {
            const h = setup()
            h.enable(true)
            h.connect()
            const section = (await h.action(2))?.command?.arguments
            const selection = (await h.action(2, 6))?.command?.arguments
            let finish = (_value: unknown): void => {}
            h.hold(new Promise(resolve => { finish = resolve }))
            const first = h.execute(sectionFirst ? section : selection, sectionFirst)
            await Promise.resolve()
            h.emitter.emit('promptChange', 'READY', true)
            await assert.rejects(h.execute(sectionFirst ? selection : section, !sectionFirst), /idle/)
            assert.equal(h.calls.length, 1)
            finish(undefined)
            await first
        }
    })
})
