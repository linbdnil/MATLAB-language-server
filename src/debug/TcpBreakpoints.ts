import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { DebugProtocol } from '@vscode/debugprotocol'
import type { IMVM } from '../mvm/impl/MVM'
import parse from '../mvm/MdaParser'

interface MatlabBreakpoint {
    file: string
    line: number
    anonymous: number
    condition: string
}

interface RequestedBreakpoint {
    id: number
    line: number
    condition: string
    marker?: string
}

interface OwnedBreakpoint {
    file: string
    condition: string
}

function fileKey (file: string): string {
    return /^[a-z]:[\\/]|^\\\\/i.test(file) ? path.win32.normalize(file).toLowerCase() : path.posix.normalize(file)
}

function isAbsolute (file: string): boolean {
    return path.posix.isAbsolute(file) || /^[a-z]:[\\/]|^\\\\/i.test(file)
}

function isLine (line: unknown): line is number {
    return typeof line === 'number' && Number.isSafeInteger(line) && line > 0
}

function hasError (value: unknown): boolean {
    return typeof value === 'object' && value !== null && 'error' in value && value.error != null
}

function result (value: unknown): unknown {
    if (typeof value === 'object' && value !== null && 'result' in value &&
        !hasError(value) && Array.isArray(value.result) && value.result.length === 1) return parse(value.result[0]) as unknown
    throw new Error('MATLAB did not return breakpoint information.')
}

function statusRecords (encoded: unknown): MatlabBreakpoint[] {
    if (typeof encoded !== 'string') throw new Error('MATLAB returned invalid breakpoint information.')
    const decoded: unknown = JSON.parse(encoded)
    return [decoded].flat().flatMap(record => {
        if (typeof record !== 'object' || record === null) throw new Error('MATLAB returned an invalid breakpoint record.')
        const { file, line, anonymous, expression, cond } = record as Record<string, unknown>
        const global = typeof cond === 'string' && cond !== '' && (Array.isArray(line) && line.length === 0)
        if (global && (file === '' || (Array.isArray(file) && file.length === 0))) return []
        if (typeof file !== 'string' || !isAbsolute(file)) throw new Error('MATLAB did not identify the breakpoint source.')
        const lines = [line].flat()
        const indices = [anonymous].flat()
        const conditions = [expression].flat()
        if (indices.length !== lines.length || conditions.length !== lines.length) {
            throw new Error('MATLAB returned inconsistent breakpoint locations or expressions.')
        }
        return lines.map((location, index) => {
            const anonymousIndex = indices[index]
            const condition = conditions[index]
            if (!isLine(location) || typeof anonymousIndex !== 'number' || !Number.isSafeInteger(anonymousIndex) ||
                anonymousIndex < 0 || typeof condition !== 'string') throw new Error('MATLAB returned an invalid breakpoint location.')
            return { file, line: location, anonymous: anonymousIndex, condition }
        })
    })
}

function unsupported (point: DebugProtocol.SourceBreakpoint): string | undefined {
    if (!isLine(point.line)) return 'The breakpoint requires a positive source line.'
    if ((point.hitCondition ?? '') !== '' || (point.logMessage ?? '') !== '') {
        return 'MATLAB line breakpoints do not support hit counts or log messages.'
    }
    if (/[\r\n]/.test(point.condition ?? '')) return 'Enter the MATLAB breakpoint condition on one line.'
}

export default class TcpBreakpoints {
    private readonly requests = new Map<string, Map<number, RequestedBreakpoint>>()
    private readonly owned = new Map<string, OwnedBreakpoint>()
    private nextId = 1

    constructor (
        private readonly mvm: Pick<IMVM, 'feval' | 'setBreakpoint' | 'clearBreakpoint'>,
        private readonly assertActive: () => void
    ) {}

    get hasOwnedBreakpoints (): boolean {
        return this.owned.size !== 0
    }

    async set (args: DebugProtocol.SetBreakpointsArguments): Promise<DebugProtocol.Breakpoint[]> {
        this.assertActive()
        const requested: DebugProtocol.SourceBreakpoint[] = args.breakpoints ?? args.lines?.map(line => ({ line })) ?? []
        const unverified = (point: DebugProtocol.SourceBreakpoint, message: string): DebugProtocol.Breakpoint => ({
            verified: false, source: args.source, line: isLine(point.line) ? point.line : undefined, message
        })
        const sourcePath = args.source.path
        if (sourcePath === undefined || !isAbsolute(sourcePath)) {
            return requested.map(point => unverified(point, 'MATLAB requires an absolute breakpoint source path.'))
        }
        // DAP sourceModified can be sent after saving. Resolve locations against the source MATLAB can read.
        const canonical = result(await this.call(async () => await this.mvm.feval('builtin', 1, ['_canonicalizepath', sourcePath])))
        if (typeof canonical !== 'string' || !isAbsolute(canonical)) throw new Error('MATLAB did not resolve the breakpoint source path.')
        const key = fileKey(canonical)
        const previous = this.requests.get(key)
        const selected = new Map<number, RequestedBreakpoint>()
        const conflicts = new Set<number>()
        for (const point of requested) {
            if (unsupported(point) !== undefined) continue
            const condition = point.condition?.trim() ?? ''
            const duplicate = selected.get(point.line)
            if (duplicate !== undefined) {
                if (duplicate.condition !== condition) conflicts.add(point.line)
                continue
            }
            const old = previous?.get(point.line)
            selected.set(point.line, {
                id: old?.id ?? this.nextId++,
                line: point.line,
                condition,
                marker: old !== undefined && old.condition === condition ? old.marker : undefined
            })
        }
        for (const line of conflicts) selected.delete(line)
        const keptMarkers = new Set(Array.from(selected.values(), point => point.marker))
        for (const [marker, owned] of this.owned) {
            if (owned.file === key && !keptMarkers.has(marker)) await this.remove(marker)
        }
        if (selected.size > 0) this.requests.set(key, selected)
        else this.requests.delete(key)

        const locations = new Map<number, DebugProtocol.Breakpoint>()
        const source = { ...args.source, path: canonical }
        // Add in increasing order so earlier breakpoints do not start behind later requests.
        const ordered = Array.from(selected.values()).sort((a, b) => a.line - b.line)
        for (const point of ordered) {
            const placed = await this.place(canonical, point)
            locations.set(point.line, {
                id: point.id,
                verified: typeof placed !== 'string',
                source: typeof placed === 'string' ? source : { ...source, path: placed.file },
                line: typeof placed === 'string' ? point.line : placed.line,
                message: typeof placed === 'string' ? placed : undefined
            })
        }
        this.assertActive()
        return requested.map(point => {
            const reason = unsupported(point)
            if (reason !== undefined) return unverified(point, reason)
            if (conflicts.has(point.line)) return unverified(point, 'Conflicting conditions were requested on this MATLAB line.')
            return locations.get(point.line) ?? unverified(point, 'MATLAB could not verify this breakpoint.')
        })
    }

    async clear (): Promise<void> {
        this.assertActive()
        for (const marker of this.owned.keys()) await this.remove(marker)
        this.requests.clear()
    }

    private async call<T> (request: () => Promise<T>): Promise<T> {
        this.assertActive()
        try {
            return await request()
        } finally {
            this.assertActive()
        }
    }

    private async status (): Promise<MatlabBreakpoint[]> {
        // Export struct vectors and cells as JSON across the different MVM data formats.
        const expression = "builtin('jsonencode',builtin('dbstatus','-completenames'))"
        return statusRecords(result(await this.call(async () => await this.mvm.feval('evalin', 1, ['base', expression]))))
    }

    private async place (file: string, point: RequestedBreakpoint): Promise<MatlabBreakpoint | string> {
        const key = fileKey(file)
        const before = await this.status()
        const current = before.filter(existing => fileKey(existing.file) === key)
        if (point.marker !== undefined) {
            const retained = before.filter(existing => existing.condition === point.marker)
            if (retained.length === 1 && fileKey(retained[0].file) === key) return retained[0]
            if (retained.length > 0) return 'MATLAB could not confirm the existing session breakpoint location.'
            this.owned.delete(point.marker)
            point.marker = undefined
        }

        const exact = current.filter(existing => existing.line === point.line && existing.anonymous === 0)
        if (exact.length === 1) {
            const existing = exact[0]
            const owned = this.owned.get(existing.condition)
            if ((owned?.condition ?? existing.condition) === point.condition) {
                if (owned !== undefined) point.marker = existing.condition
                return existing
            }
        }
        // MATLAB may move a request forward to an executable line. Do not probe by writing
        // where the requested or relocated line could replace an existing breakpoint.
        const pFile = /\.m$/i.test(file) ? fileKey(file.slice(0, -1) + 'p') : undefined
        if (current.some(existing => existing.line >= point.line) ||
            before.some(existing => pFile !== undefined && fileKey(existing.file) === pFile)) {
            return 'An existing MATLAB breakpoint could be overwritten. Choose an executable line without this conflict.'
        }

        const nonce = `matlabls_${randomUUID()}`
        const tag = `builtin('strcmp','${nonce}','${nonce}')`
        const marker = point.condition === '' ? tag : `${tag} && (${point.condition})`
        // Track before writing: a lost reply may still leave a breakpoint in MATLAB.
        this.owned.set(marker, { file: key, condition: point.condition })
        point.marker = marker
        const response: unknown = await this.call(async () => await this.mvm.setBreakpoint(file, point.line, marker))
        const after = await this.status()
        const matches = after.filter(existing => existing.condition === marker)
        if (matches.length === 0) {
            this.owned.delete(marker)
            point.marker = undefined
        }
        if (hasError(response) || matches.length !== 1 || fileKey(matches[0].file) !== key || matches[0].line < point.line) {
            return 'MATLAB could not verify where it placed this breakpoint.'
        }
        return matches[0]
    }

    private async remove (marker: string): Promise<void> {
        const before = await this.status()
        const matches = before.filter(point => point.condition === marker)
        if (matches.length > 1) throw new Error('MATLAB reported multiple locations for a session breakpoint. Cleanup was skipped.')
        const point = matches[0]
        if (point !== undefined) {
            if (before.filter(other => fileKey(other.file) === fileKey(point.file) && other.line === point.line &&
                other.anonymous === point.anonymous).length !== 1) {
                throw new Error('MATLAB breakpoint ownership is ambiguous. Cleanup was skipped.')
            }
            // Desktop can still make edits between this snapshot and the MVM call.
            const response: unknown = await this.call(async () => await this.mvm.clearBreakpoint(
                point.file, point.line, undefined, point.anonymous === 0 ? undefined : point.anonymous
            ))
            if (hasError(response) || (await this.status()).some(existing => existing.condition === marker)) {
                throw new Error('MATLAB did not confirm it removed the session breakpoint.')
            }
        }
        this.owned.delete(marker)
    }
}
