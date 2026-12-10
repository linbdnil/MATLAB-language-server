import assert from 'node:assert/strict'
import type { DebugProtocol } from '@vscode/debugprotocol'
import TcpBreakpoints from '../../src/debug/TcpBreakpoints'

const canonical = 'D:\\Project\\script.m'
const source = { path: 'd:/Project/alias.m' }

interface Point { file: string, line: number, anonymous: number, condition: string }

function fixture (...initial: Point[]) {
    const state = initial.slice()
    const added: Array<{ file: string, line: number, condition: string }> = []
    const removed: Array<{ file: string, line: number, anonymous: number }> = []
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
        setBreakpoint: async (file: string, line: number, condition = '') => {
            added.push({ file, line, condition })
            const point = { file, line, anonymous: 0, condition, ...placement(line) }
            const previous = state.findIndex(old => old.file === point.file && old.line === point.line && old.anonymous === point.anonymous)
            if (previous === -1) state.push(point)
            else state[previous] = point
            afterSet()
        },
        clearBreakpoint: async (file: string, line: number, condition?: string, anonymous = 0) => {
            assert.equal(condition, undefined)
            removed.push({ file, line, anonymous })
            const index = state.findIndex(point => point.file === file && point.line === line && point.anonymous === anonymous)
            if (index >= 0) state.splice(index, 1)
        }
    }, () => { if (!active) throw new Error('stale MATLAB connection') })
    return {
        manager, added, removed, state,
        set: async (...breakpoints: DebugProtocol.SourceBreakpoint[]) => await manager.set({ source, breakpoints }),
        placeAt: (next: typeof placement) => { placement = next },
        reply: (next: typeof status) => { status = next },
        afterSet: (next: typeof afterSet) => { afterSet = next },
        connected: (connected: boolean) => { active = connected }
    }
}

describe('TCP MATLAB breakpoint ownership', () => {
    it('returns the actual resolved line and a stable ID, then clears the exact anonymous breakpoint', async () => {
        const h = fixture()
        h.placeAt(line => ({ line: line + 2, anonymous: 2 }))
        const [first] = await h.set({ line: 5, condition: 'x > 1' })
        assert.equal(first.verified, true)
        assert.equal(first.line, 7)
        assert.equal(first.source?.path, canonical)
        assert.ok(typeof first.id === 'number')
        assert.match(h.added[0].condition, /\) && \(x > 1\)$/)
        assert.deepEqual(await h.set({ line: 5, condition: 'x > 1' }), [first])
        assert.equal(h.added.length, 1)
        await h.manager.clear()
        assert.deepEqual(h.removed, [{ file: canonical, line: 7, anonymous: 2 }])
    })

    it('reuses a matching external breakpoint and refuses writes that could collide', async () => {
        const external = { file: canonical, line: 7, anonymous: 0, condition: 'x == 1' }
        const h = fixture(external)
        const [matching] = await h.set({ line: 7, condition: 'x == 1' })
        assert.equal(matching.verified, true)
        const [earlier, conflicting] = await h.set({ line: 5 }, { line: 7, condition: 'x == 2' })
        assert.equal(earlier.verified, false)
        assert.equal(conflicting.verified, false)
        assert.match(earlier.message ?? '', /could be overwritten/)
        assert.deepEqual(h.added, [])
        await h.manager.clear()
        assert.deepEqual(h.removed, [])
        assert.deepEqual(h.state, [external])
    })

    it('shares a verified exact location and keeps it until the last request is removed', async () => {
        const h = fixture()
        h.placeAt(() => ({ line: 5 }))
        const [exact, relocated, uncertain] = await h.set({ line: 5 }, { line: 3 }, { line: 4 })
        assert.equal(exact.verified, true)
        assert.equal(relocated.verified, true)
        assert.equal(relocated.line, 5)
        assert.equal(uncertain.verified, false)
        assert.equal(h.added.length, 1)
        await h.set({ line: 5 })
        assert.deepEqual(h.removed, [])
        await h.set()
        assert.deepEqual(h.removed, [{ file: canonical, line: 5, anonymous: 0 }])
    })

    it('preserves an independently edited breakpoint and refuses ambiguous cleanup', async () => {
        const h = fixture()
        await h.set({ line: 3 })
        h.state[0].condition = 'x < 2'
        await h.manager.clear()
        assert.deepEqual(h.removed, [])
        assert.equal(h.state[0].condition, 'x < 2')

        await h.set({ line: 8 })
        h.state.push({ ...h.state[1] })
        await assert.rejects(h.manager.clear(), /multiple locations/)
        assert.deepEqual(h.removed, [])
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
        await assert.rejects(stale.manager.clear(), /stale MATLAB connection/)
        assert.deepEqual(stale.removed, [])
    })
})
