import { randomUUID } from 'crypto'
import { CodeAction, CodeActionKind, CodeActionParams, ErrorCodes, LSPErrorCodes, Position, Range, ResponseError } from 'vscode-languageserver/node'
import { TextDocument } from 'vscode-languageserver-textdocument'
import ConfigurationManager from '../../lifecycle/ConfigurationManager'
import MVM, { IMVM, MatlabMVMConnectionState, PromptState } from '../../mvm/impl/MVM'

export const RUN_SELECTION = 'matlabls.execution.runSelection'
export const RUN_SELECTION_KIND = 'matlab.execution.runSelection'

interface Snapshot { uri: string, version: number, range: Range, id: string }
type Selection = Snapshot & { document: TextDocument, text: string }

function readPosition (value: unknown): Position | undefined {
    if (typeof value !== 'object' || value === null) return
    const { line, character } = value as Record<string, unknown>
    if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 0 ||
        typeof character !== 'number' || !Number.isSafeInteger(character) || character < 0) return
    return { line, character }
}

function samePosition (left: Position, right: Position): boolean {
    return left.line === right.line && left.character === right.character
}

function readRange (value: unknown): Range | undefined {
    if (typeof value !== 'object' || value === null) return
    const { start, end } = value as Record<string, unknown>
    const first = readPosition(start)
    const last = readPosition(end)
    if (first === undefined || last === undefined) return
    return { start: first, end: last }
}

function selectionText (document: TextDocument, range: Range): string | undefined {
    const start = document.offsetAt(range.start)
    const end = document.offsetAt(range.end)
    const text = document.getText()
    const splitsSurrogate = (offset: number): boolean => {
        const previous = text.charCodeAt(offset - 1)
        const next = text.charCodeAt(offset)
        return previous >= 0xD800 && previous <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF
    }
    const withinLine = (position: Position, offset: number): boolean => {
        if (position.line >= document.lineCount) return false
        if (position.line + 1 === document.lineCount) return offset <= text.length
        let limit = document.offsetAt({ line: position.line + 1, character: 0 })
        if (text[limit - 1] === '\n') limit--
        if (text[limit - 1] === '\r') limit--
        return offset <= limit
    }
    if (!withinLine(range.start, start) || !withinLine(range.end, end) || end <= start || !samePosition(document.positionAt(start), range.start) ||
        !samePosition(document.positionAt(end), range.end) || splitsSurrogate(start) || splitsSurrogate(end)) return
    const selected = text.slice(start, end)
    return selected.trim() === '' ? undefined : selected
}

function invalid (): never {
    throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid, expired, or already used MATLAB selection. Request a new Code Action.')
}

function refused (message: string): never {
    throw new ResponseError(LSPErrorCodes.RequestFailed, message)
}

export default class RunSelectionProvider {
    private readonly selections = new Map<string, Selection>()
    private connected = false
    private idle = false
    private active = false
    private disconnect?: () => void
    private pendingCommands = 0

    constructor (private readonly mvm: Pick<MVM, 'on' | 'isReady' | 'eval'>,
        private readonly enabled = async (refresh = false): Promise<boolean> =>
            await ConfigurationManager.isExecutionCodeActionsEnabled(refresh)) {
        mvm.on(IMVM.Events.stateChange, (state: MatlabMVMConnectionState) => {
            this.connected = state === MatlabMVMConnectionState.CONNECTED
            this.idle = false
            if (!this.connected) {
                this.selections.clear()
                this.disconnect?.()
            }
        })
        mvm.on(IMVM.Events.promptChange, (state: PromptState, idle: unknown) => {
            this.idle = this.connected && state === PromptState.READY && idle === true
        })
        mvm.on(IMVM.Events.inputPrompt, () => { this.idle = false })
    }

    async trackCommand<T> (run: () => Promise<T>, isUserEval: boolean): Promise<T> {
        this.pendingCommands++
        if (isUserEval) this.idle = false
        try {
            return await run()
        } finally {
            this.pendingCommands--
        }
    }

    async action (params: CodeActionParams, getDocument: (uri: string) => TextDocument | undefined): Promise<CodeAction | undefined> {
        const range = readRange(params.range)
        if (range === undefined || samePosition(range.start, range.end) ||
            (params.context.only !== undefined && !params.context.only.some(kind => kind === CodeActionKind.Empty || RUN_SELECTION_KIND === kind || RUN_SELECTION_KIND.startsWith(kind + '.'))) ||
            !await this.enabled()) return
        const document = getDocument(params.textDocument.uri)
        if (document?.languageId !== 'matlab') return
        const text = selectionText(document, range)
        if (text === undefined) return
        const snapshot = { uri: document.uri, version: document.version, range, id: randomUUID() }
        if (this.selections.size >= 256) {
            const oldest = this.selections.keys().next()
            if (oldest.done !== true) this.selections.delete(oldest.value)
        }
        this.selections.set(snapshot.id, { ...snapshot, document, text })
        return {
            title: 'MATLAB: Run Selection',
            kind: RUN_SELECTION_KIND,
            command: { title: 'MATLAB: Run Selection', command: RUN_SELECTION, arguments: [snapshot] }
        }
    }

    async execute (args: unknown[] | undefined, getDocument: (uri: string) => TextDocument | undefined,
        cancelled: () => boolean): Promise<{ status: 'completed' }> {
        if (!await this.enabled(true)) refused('MATLAB execution Code Actions are disabled.')
        if (cancelled()) throw new ResponseError(LSPErrorCodes.RequestCancelled, 'Execution was cancelled before submission.')
        if (!Array.isArray(args) || args.length !== 1) invalid()
        const arg = args[0]
        if (typeof arg !== 'object' || arg === null) invalid()
        const { uri, version, range: rawRange, id } = arg as Record<string, unknown>
        const range = readRange(rawRange)
        if (typeof uri !== 'string' || typeof version !== 'number' || !Number.isSafeInteger(version) ||
            range === undefined || typeof id !== 'string') invalid()
        const saved = this.selections.get(id)
        const doc = getDocument(uri)
        if (saved === undefined || doc !== saved.document || doc.languageId !== 'matlab' ||
            doc.version !== version || saved.version !== version || saved.uri !== uri ||
            !samePosition(saved.range.start, range.start) || !samePosition(saved.range.end, range.end) ||
            selectionText(doc, range) !== saved.text) invalid()
        if (!this.connected || !this.mvm.isReady()) refused('Connect MATLAB before running a selection.')
        if (this.active || this.pendingCommands > 0 || !this.idle) refused('Wait until MATLAB reports an idle command prompt.')

        this.selections.delete(id)
        this.active = true
        this.idle = false
        const disconnected = new Promise<'disconnected'>(resolve => {
            this.disconnect = () => resolve('disconnected')
        })
        try {
            const finished = await Promise.race([this.mvm.eval(saved.text, true).then(() => 'completed' as const), disconnected])
            if (finished === 'disconnected' || !this.connected) refused('MATLAB disconnected during execution. The selection may have run.')
            return { status: 'completed' }
        } catch (error) {
            if (error instanceof ResponseError) throw error
            refused('MATLAB execution completion could not be confirmed. The selection may have run.')
        } finally {
            this.disconnect = undefined
            this.active = false
        }
    }
}
