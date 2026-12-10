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
    location?: MatlabBreakpoint
    verified: boolean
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

function sameLocation (left: MatlabBreakpoint, right: MatlabBreakpoint): boolean {
    return fileKey(left.file) === fileKey(right.file) && left.line === right.line && left.anonymous === right.anonymous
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
    private nextId = 1

    constructor (
        private readonly mvm: Pick<IMVM, 'feval' | 'setBreakpoint' | 'clearBreakpoint'>,
        private readonly assertActive: () => void
    ) {}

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
        const previous = this.requests.get(key) ?? new Map<number, RequestedBreakpoint>()
        const selected = new Map<number, RequestedBreakpoint>()
        const conflicts = new Set<number>()
        for (const point of requested) {
            if (unsupported(point) !== undefined) continue
            const condition = point.condition ?? ''
            const duplicate = selected.get(point.line)
            if (duplicate !== undefined) {
                if (duplicate.condition !== condition) conflicts.add(point.line)
                continue
            }
            const old = previous.get(point.line)
            selected.set(point.line, {
                id: old?.id ?? this.nextId++,
                line: point.line,
                condition,
                location: old?.location,
                verified: false
            })
        }
        for (const line of conflicts) selected.delete(line)
        const messages = new Map<number, string>()
        const requestedLines = new Set(requested.map(point => point.line))
        const source = { ...args.source, path: canonical }
        let snapshot = await this.status()
        this.requests.set(key, previous)

        // Resolve retained and new references before removing anything. Different
        // requested lines can resolve to the same native breakpoint.
        for (const point of [...selected.values()].sort((a, b) => a.line - b.line)) {
            const old = previous.get(point.line)
            const current = this.find(snapshot, point, canonical)
            const changed = old?.condition !== point.condition
            let message: string | undefined
            if (current?.condition === point.condition) {
                point.location = current
            } else if (changed) {
                if (current === undefined && this.hasPFileBreakpoint(snapshot, canonical)) {
                    message = 'MATLAB has a breakpoint in the corresponding P-file. Choose the native breakpoint source.'
                } else {
                    const target = current ?? { file: canonical, line: point.line, anonymous: 0 }
                    const condition = point.condition === '' ? undefined : point.condition
                    const response: unknown = await this.call(async () =>
                        await this.mvm.setBreakpoint(target.file, target.line, condition, target.anonymous))
                    const before = snapshot
                    snapshot = await this.status()
                    const matches = snapshot.filter(candidate => candidate.condition === point.condition &&
                        (current !== undefined
                            ? sameLocation(candidate, current)
                            : fileKey(candidate.file) === key && candidate.line >= point.line &&
                            !before.some(existing => sameLocation(existing, candidate) && existing.condition === candidate.condition)))
                    if (!hasError(response) && matches.length === 1) {
                        point.location = matches[0]
                    } else {
                        message = 'MATLAB could not verify the breakpoint change.'
                    }
                }
            }
            previous.set(point.line, point)
            if (message !== undefined) messages.set(point.line, message)
        }
        for (const [line, point] of previous) {
            // Invalid or conflicting entries do not express deletion.
            if (requestedLines.has(line)) continue
            const location = point.location
            if (location !== undefined &&
                ![...previous.values()].some(other => requestedLines.has(other.line) &&
                    other.location !== undefined && sameLocation(other.location, location)) &&
                snapshot.some(candidate => sameLocation(candidate, location))) {
                const response: unknown = await this.call(async () =>
                    await this.mvm.clearBreakpoint(location.file, location.line, undefined, location.anonymous))
                snapshot = await this.status()
                if (hasError(response) || snapshot.some(candidate => sameLocation(candidate, location))) {
                    throw new Error('MATLAB could not verify removal of the mapped breakpoint.')
                }
            }
            previous.delete(line)
        }
        if (previous.size === 0) this.requests.delete(key)
        return requested.map(point => {
            const reason = unsupported(point)
            if (reason !== undefined) return unverified(point, reason)
            if (conflicts.has(point.line)) return unverified(point, 'Conflicting conditions were requested on this MATLAB line.')
            const mapped = selected.get(point.line)
            if (mapped === undefined) return unverified(point, 'MATLAB could not verify this breakpoint.')
            mapped.verified = this.isVerified(snapshot, mapped)
            return {
                ...this.asDap(mapped, source),
                message: mapped.verified ? undefined : messages.get(point.line) ?? 'The MATLAB breakpoint does not match this request.'
            }
        })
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

    async refresh (): Promise<DebugProtocol.Breakpoint[]> {
        if (this.requests.size === 0) return []
        const snapshot = await this.status()
        const changes: DebugProtocol.Breakpoint[] = []
        for (const requests of this.requests.values()) {
            for (const point of requests.values()) {
                const location = point.location
                if (location === undefined) continue
                const verified = this.isVerified(snapshot, point)
                if (point.verified !== verified) {
                    point.verified = verified
                    changes.push(this.asDap(point, { path: location.file }))
                }
            }
        }
        return changes
    }

    private isVerified (snapshot: MatlabBreakpoint[], point: RequestedBreakpoint): boolean {
        const location = point.location
        return location !== undefined && snapshot.some(candidate => sameLocation(candidate, location) &&
            candidate.condition === point.condition)
    }

    private asDap (point: RequestedBreakpoint, source: DebugProtocol.Source): DebugProtocol.Breakpoint {
        const location = point.location
        return {
            id: point.id,
            verified: point.verified,
            source: location === undefined ? source : { ...source, path: location.file },
            line: location?.line ?? point.line
        }
    }

    private find (snapshot: MatlabBreakpoint[], point: RequestedBreakpoint, file: string): MatlabBreakpoint | undefined {
        const location = point.location
        return snapshot.find(candidate => location !== undefined && sameLocation(candidate, location)) ??
            snapshot.find(candidate => fileKey(candidate.file) === fileKey(file) && candidate.line === point.line && candidate.anonymous === 0)
    }

    private hasPFileBreakpoint (snapshot: MatlabBreakpoint[], file: string): boolean {
        if (!/\.m$/i.test(file)) return false
        const pFile = fileKey(file.slice(0, -1) + 'p')
        return snapshot.some(existing => fileKey(existing.file) === pFile)
    }
}
