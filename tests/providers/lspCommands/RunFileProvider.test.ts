import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Range } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import ExecutionCodeActionProvider, { RUN_FILE, RUN_FILE_KIND, RUN_SECTION, RUN_SELECTION } from '../../../src/providers/lspCommands/ExecutionCodeActionProvider'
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
    const calls: string[] = []
    const evaluations: string[] = []
    const emitter = new EventEmitter()
    const provider = new ExecutionCodeActionProvider(Object.assign(emitter, {
        isReady: () => true,
        interrupt: () => {},
        getMatlabRelease: () => 'R2026b',
        eval: async (command: string) => { evaluations.push(command) },
        feval: async (command: string) => {
            calls.push(command)
            if (command === 'mdbfileonpath') { await onMdb(); return { result: mdb } }
            if (command === 'evalin') return { result: [which] }
            return { result: [] }
        }
    }), async () => enabled, () => [Range.create(0, 0, 2, 0)])
    const lookup = (): TextDocument | undefined => current
    return {
        filename, resolved, uri, doc, emitter, calls, evaluations,
        enable: (value: boolean) => { enabled = value },
        close: () => { current = undefined },
        mdb: (value: unknown[]) => { mdb = value },
        which: (value: unknown) => { which = value },
        onMdb: (callback: () => Promise<void>) => { onMdb = callback },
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
            let enter = (): void => {}
            let finish = (): void => {}
            const entered = new Promise<void>(resolve => { enter = resolve })
            h.onMdb(async () => {
                enter()
                await new Promise<void>(resolve => { finish = resolve })
            })
            const pending = h.run(file)
            await entered
            assert.equal(await h.interruptAction(), undefined)
            assert.equal((await h.interrupt()).status, 'refused')
            for (const command of [RUN_FILE, RUN_SECTION, RUN_SELECTION] as const) {
                await assert.rejects(h.run((await h.action(command))?.command?.arguments, command), /idle/)
            }
            h.emitter.emit('stateChange', 'disconnected')
            await assert.rejects(pending, /disconnected before Run File was submitted/)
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
