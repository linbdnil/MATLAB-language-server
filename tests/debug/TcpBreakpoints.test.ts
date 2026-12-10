import assert from 'node:assert/strict'
import type { DebugProtocol } from '@vscode/debugprotocol'
import TcpBreakpoints from '../../src/debug/TcpBreakpoints'

const canonical = 'D:\\Project\\script.m'
const source = { path: 'd:/Project/alias.m' }

interface Point { file: string, line: number, anonymous: number, condition: string }

function fixture (...initial: Point[]) {
    const state = initial.slice()
    const added: Array<{ file: string, line: number, condition: string }> = []
    let active = true
    let placement = (line: number): Partial<Point> => ({ line })
    let afterSet = (): void => {}
    let status = (): unknown => {
        if (state.length === 0) return []
        const { file } = state[0]
        assert.ok(state.every(point => point.file === file))
        return [{
            file, line: state.map(point => point.line),
            anonymous: state.map(point => point.anonymous), expression: state.map(point => point.condition)
        }, { file: [], line: [], cond: 'error' }]
    }
    const mda = (value: string): { result: unknown[] } => ({
        result: [{ mwtype: 'char', mwsize: [1, value.length], mwdata: [value] }]
    })
    const manager = new TcpBreakpoints({
        feval: async (name, outputs, args) => {
            assert.equal(outputs, 1)
            if (name === 'builtin') {
                assert.deepEqual(args, ['_canonicalizepath', source.path])
                return mda(canonical)
            }
            assert.equal(name, 'evalin')
            assert.deepEqual(args, ['base', "builtin('jsonencode',builtin('dbstatus','-completenames'))"])
            return mda(JSON.stringify(status()))
        },
        setBreakpoint: async (file: string, line: number, condition = '', anonymous = 0) => {
            added.push({ file, line, condition })
            const point = { file, line, anonymous, condition, ...placement(line) }
            const previous = state.findIndex(old => old.file === point.file && old.line === point.line && old.anonymous === point.anonymous)
            if (previous === -1) state.push(point)
            else state[previous] = point
            afterSet()
        },
        clearBreakpoint: async (file, line, _condition, anonymous) => {
            const index = state.findIndex(point => point.file === file && point.line === line && point.anonymous === anonymous)
            if (index !== -1) state.splice(index, 1)
        }
    }, () => { if (!active) throw new Error('stale MATLAB connection') })
    return {
        manager, added, state,
        set: async (...breakpoints: DebugProtocol.SourceBreakpoint[]) => await manager.set({ source, breakpoints }),
        placeAt: (next: typeof placement) => { placement = next },
        reply: (next: typeof status) => { status = next },
        afterSet: (next: typeof afterSet) => { afterSet = next },
        connected: (connected: boolean) => { active = connected }
    }
}

describe('TCP MATLAB native breakpoints', () => {
    it('returns the actual resolved line and a stable ID without changing the original condition', async () => {
        const h = fixture()
        h.placeAt(line => ({ line: line + 2, anonymous: 2 }))
        const condition = '  x > 1  '
        const [first] = await h.set({ line: 5, condition })
        assert.equal(first.verified, true)
        assert.equal(first.line, 7)
        assert.equal(first.source?.path, canonical)
        assert.ok(typeof first.id === 'number')
        assert.equal(h.added[0].condition, condition)
        assert.deepEqual(await h.set({ line: 5, condition }), [first])
        assert.equal(h.added.length, 1)
        assert.deepEqual(await h.set(), [])
        assert.deepEqual(h.state, [])
    })

    it('adds earlier breakpoints and edits mapped native breakpoints without touching unrelated locations', async () => {
        const external = { file: canonical, line: 7, anonymous: 0, condition: 'x == 1' }
        const untouched = { ...external, line: 11 }
        const h = fixture(external, untouched)
        const [matching] = await h.set({ line: 7, condition: 'x == 1' })
        assert.equal(matching.verified, true)
        const [earlier, conflicting] = await h.set({ line: 5 }, { line: 7, condition: 'x == 2' })
        assert.equal(earlier.verified, true)
        assert.equal(conflicting.verified, true)
        assert.equal(h.state[0].condition, 'x == 2')
        assert.equal(h.state[2].line, 5)
        await h.set()
        assert.deepEqual(h.state, [untouched])
    })

    it('clears a native ordinary breakpoint only after its final mapping is removed', async () => {
        const h = fixture()
        h.placeAt(() => ({ line: 5 }))
        const [exact, relocated, uncertain] = await h.set({ line: 5 }, { line: 3 }, { line: 4 })
        assert.equal(exact.verified, true)
        assert.equal(relocated.verified, true)
        assert.equal(relocated.line, 5)
        assert.equal(uncertain.verified, false)
        assert.equal(h.added.length, 2)
        assert.equal(h.added[0].condition, '')
        await h.set({ line: 5 })
        assert.equal(h.state.length, 1)
        await h.set()
        assert.deepEqual(h.state, [])
    })

    it('maps a relocated write that updates an existing native condition', async () => {
        const current = { file: canonical, line: 7, anonymous: 2, condition: 'x == 1' }
        const h = fixture(current)
        h.placeAt(() => ({ line: 7, anonymous: 2 }))
        const [relocated] = await h.set({ line: 5, condition: 'x == 2' })
        assert.equal(relocated.verified, true)
        assert.equal(relocated.line, 7)
        assert.equal(h.state[0].condition, 'x == 2')
        await h.set()
        assert.deepEqual(h.state, [])
    })

    it('does not overwrite or recreate a breakpoint edited or removed in MATLAB', async () => {
        const h = fixture()
        await h.set({ line: 3 })
        h.state[0].condition = 'x < 2'
        assert.equal((await h.set({ line: 3 }))[0].verified, false)
        assert.equal(h.state[0].condition, 'x < 2')
        h.state.pop()
        assert.equal((await h.set({ line: 3 }))[0].verified, false)
        assert.equal(h.added.length, 1)
    })

    it('merges initial requests and applies saved source relocation as a change in the effective list', async () => {
        const old = { file: canonical, line: 7, anonymous: 0, condition: "builtin('strcmp','old-marker','old-marker')" }
        const h = fixture(old)
        const first = await h.set({ line: 8 }, { line: 7, condition: 'x == 3' })
        assert.deepEqual(first.map(bp => bp.verified), [true, true])
        const saved = await h.manager.set({ source, sourceModified: true, breakpoints: [{ line: 9 }, { line: 7, condition: 'x == 3' }] })
        assert.deepEqual(saved.map(bp => bp.verified), [true, true])
        assert.deepEqual(h.state.map(point => [point.line, point.condition]), [[7, 'x == 3'], [9, '']])
    })

    it('reports verification changes for mapped breakpoints without rewriting desktop edits', async () => {
        const h = fixture()
        const [first] = await h.set({ line: 5, condition: 'x == 1' })
        h.state[0].condition = 'x == 2'
        assert.deepEqual((await h.manager.refresh()).map(bp => [bp.id, bp.verified]), [[first.id, false]])
        assert.deepEqual(await h.manager.refresh(), [])
        h.state[0].condition = 'x == 1'
        assert.deepEqual((await h.manager.refresh()).map(bp => [bp.id, bp.verified]), [[first.id, true]])
        assert.equal(h.added.length, 1)
    })

    it('rejects malformed breakpoint status before writing and rechecks the connection after a write', async () => {
        const badStatus = fixture()
        badStatus.reply(() => ({ file: canonical, line: 3, anonymous: [], expression: [''] }))
        await assert.rejects(badStatus.set({ line: 3 }), /inconsistent breakpoint/)
        assert.deepEqual(badStatus.added, [])

        const stale = fixture()
        stale.afterSet(() => { stale.connected(false) })
        await assert.rejects(stale.set({ line: 3 }, { line: 4 }), /stale MATLAB connection/)
        assert.equal(stale.added.length, 1)
        assert.equal(stale.state.length, 1)
    })
})
