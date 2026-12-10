import { realpath, open } from 'fs/promises'
import path from 'path'
import { fileURLToPath } from 'url'
import { TextDecoder } from 'util'
import { ResponseError } from 'vscode-languageserver'
import { ExecutionFailure } from './ExecutionOutcome'
import MVM from '../../mvm/impl/MVM'

interface FileTarget { filename: string, name: string }
interface DiskSnapshot { filename: string, identity: string, bytes: Buffer }
const decoder = new TextDecoder('utf-8', { fatal: true })
const keywords = new Set(['arguments', 'break', 'case', 'catch', 'classdef', 'continue', 'else', 'elseif', 'end', 'enumeration', 'events', 'for', 'function', 'global', 'if', 'methods', 'otherwise', 'parfor', 'persistent', 'properties', 'return', 'spmd', 'switch', 'try', 'while'])

export function fileTarget (uri: string): FileTarget | undefined {
    try {
        const url = new URL(uri)
        if (url.protocol !== 'file:' || url.search !== '' || url.hash !== '') return
        const filename = fileURLToPath(url)
        const name = path.basename(filename, '.m')
        if (path.extname(filename) !== '.m' || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) || keywords.has(name) ||
            filename.includes('\0') || /(?:^|[\\/])(?:[+@][^\\/]*|private)(?:[\\/]|$)/i.test(path.dirname(filename))) return
        return { filename, name }
    } catch {
        return undefined
    }
}

function refused (message: string): never {
    throw new ExecutionFailure('refused', message)
}

async function readSavedFile (filename: string, text: string): Promise<DiskSnapshot> {
    let snapshot: DiskSnapshot
    let decoded: string
    try {
        const resolved = await realpath(filename)
        const handle = await open(resolved, 'r')
        try {
            const before = await handle.stat({ bigint: true })
            if (!before.isFile()) refused('Run File requires a saved MATLAB file.')
            const bytes = await handle.readFile()
            const after = await handle.stat({ bigint: true })
            const identity = [before.dev, before.ino, before.size, before.mtimeNs, before.ctimeNs].join(':')
            if (identity !== [after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs].join(':') ||
                await realpath(filename) !== resolved) refused('The file changed while preparing Run File.')
            snapshot = { filename: resolved, identity, bytes }
        } finally {
            await handle.close()
        }
        decoded = decoder.decode(snapshot.bytes)
        if (decoded.includes('\0')) refused('Run File requires UTF-8 MATLAB source.')
    } catch (error) {
        if (error instanceof ResponseError) throw error
        if (error instanceof TypeError) refused('Run File requires UTF-8 MATLAB source.')
        refused('The saved MATLAB file could not be read. Check that it exists and is accessible.')
    }
    if (decoded.replace(/\r\n?/g, '\n') !== text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')) {
        refused('The editor buffer differs from the saved file. Save or reload the file before running it.')
    }
    return snapshot
}

function result (response: unknown): unknown[] {
    const value = response as { result?: unknown, error?: unknown } | null | undefined
    if (value?.error !== undefined || !Array.isArray(value?.result)) refused('MATLAB could not confirm the Run File target.')
    return value?.result as unknown[]
}

async function sameFile (returned: unknown, expected: string): Promise<boolean> {
    if (typeof returned !== 'string' || !path.isAbsolute(returned)) return false
    try {
        return await realpath(returned) === expected
    } catch {
        return false
    }
}

function quote (value: string): string {
    return "'" + value.replace(/'/g, "''") + "'"
}

function firstCodeLine (text: string): string {
    let blockComment = false
    for (const line of text.split(/\r\n|\r|\n/)) {
        const trimmed = line.trim()
        if (trimmed === '%{') blockComment = true
        else if (trimmed === '%}') blockComment = false
        else if (!blockComment && trimmed !== '' && !trimmed.startsWith('%')) return trimmed
    }
    return ''
}

export async function prepareRunFile (
    mvm: Pick<MVM, 'feval'>,
    target: FileTarget,
    text: string,
    check: () => void,
    checkConfiguration: () => Promise<void>,
    trace?: (message: string) => void
): Promise<string> {
    async function preflight<T> (stage: string, operation: () => Promise<T>): Promise<T> {
        trace?.(`${stage} begin`)
        try {
            const value = await operation()
            trace?.(`${stage} returned`)
            return value
        } catch (error) {
            trace?.(`${stage} rejected`)
            throw error
        }
    }

    const initial = await preflight('read saved file', async () => await readSavedFile(target.filename, text))
    check()
    const [candidate, status] = result(await preflight('mdbfileonpath', async () => await mvm.feval('mdbfileonpath', 2, [initial.filename])))
    check()
    if (status === 0) refused('MATLAB cannot run this file from the current folder or search path.')
    if (typeof status === 'number' && [2, 3, 4, 5, 6, 7, 17, 19].includes(status)) refused('The file is shadowed in MATLAB.')
    if (status !== 1 || !await preflight('compare mdbfileonpath target', async () => await sameFile(candidate, initial.filename))) refused('MATLAB could not confirm the Run File target.')
    check()

    const lookup = `builtin('which',${quote(target.name)})`
    const [resolved] = result(await preflight('evalin which', async () => await mvm.feval('evalin', 1, ['base', lookup])))
    check()
    if (typeof resolved !== 'string' || /[\r\n]/.test(resolved) || !await preflight('compare which target', async () => await sameFile(resolved, initial.filename))) refused('MATLAB resolves the command to a different or unconfirmed file.')
    check()

    const header = firstCodeLine(text)
    if (/^classdef\b/.test(header)) refused('Run File supports ordinary scripts and functions with zero input parameters.')
    // Refresh MATLAB's cached source using the existing save helper.
    const refresh: unknown = await preflight('matlabls.utils.saveHelper', async () =>
        await mvm.feval('matlabls.utils.saveHelper', 0, [initial.filename]))
    check()
    if (typeof refresh === 'object' && refresh !== null && 'error' in refresh) refused('MATLAB could not refresh the saved file.')

    if (/^function\b/.test(header)) {
        const [inputs] = result(await preflight('nargin', async () => await mvm.feval('nargin', 1, [target.name])))
        check()
        if (inputs !== 0) refused('Run File only supports functions with zero input parameters.')
    }

    await preflight('check configuration', checkConfiguration)
    check()
    const final = await preflight('recheck saved file', async () => await readSavedFile(target.filename, text))
    if (initial.filename !== final.filename || initial.identity !== final.identity || !initial.bytes.equals(final.bytes)) {
        refused('The file changed while preparing Run File. Request a new Code Action.')
    }
    check()
    // Check again inside the same user eval, without loading any alternative target.
    return `if builtin('strcmp', ${lookup}, ${quote(resolved)}), ${target.name}; else, builtin('error','MATLAB:RunFileTargetChanged','Run File target changed before execution.'); end`
}
