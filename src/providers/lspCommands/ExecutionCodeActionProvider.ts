import { randomUUID } from 'crypto'
import { CodeAction, CodeActionKind, CodeActionParams, ErrorCodes, LSPErrorCodes, MessageType, Position, Range, ResponseError } from 'vscode-languageserver/node'
import { TextDocument } from 'vscode-languageserver-textdocument'
import ConfigurationManager from '../../lifecycle/ConfigurationManager'
import Logger from '../../logging/Logger'
import MVM, { IMVM, MatlabMVMConnectionState, PromptState } from '../../mvm/impl/MVM'
import type { Capability } from '../../mvm/impl/RunOptions'
import { sectionArguments, sectionAtLine } from './RunSection'
import { fileTarget, prepareRunFile } from './RunFile'
import { ExecutionFailure, ExecutionOutcome } from './ExecutionOutcome'
import type { ExecutionFeedback, ExecutionProgress } from './LspExecutionFeedback'

export const RUN_SELECTION = 'matlabls.execution.runSelection'
export const RUN_SELECTION_KIND = 'matlab.execution.runSelection'
export const RUN_SECTION = 'matlabls.execution.runSection'
export const RUN_SECTION_KIND = 'matlab.execution.runSection'

export const RUN_FILE = 'matlabls.execution.runFile'
export const RUN_FILE_KIND = 'matlab.execution.runFile'

export type RunFileExecutionToken = symbol

interface RunFileExecutionListener {
    accepted?: (token: RunFileExecutionToken) => void
    submitted: (token: RunFileExecutionToken) => void
    settled: (token: RunFileExecutionToken) => void
}

export const INTERRUPT_SESSION = 'matlabls.execution.interruptSession'
const interruptKind = 'matlab.execution.interruptSession'
const interruptTitle = 'MATLAB: Interrupt Session'

const actions = {
    [RUN_FILE]: { title: 'MATLAB: Run File', kind: RUN_FILE_KIND },
    [RUN_SELECTION]: { title: 'MATLAB: Run Selection', kind: RUN_SELECTION_KIND },
    [RUN_SECTION]: { title: 'MATLAB: Run Section', kind: RUN_SECTION_KIND }
}
type ExecutionCommand = keyof typeof actions

interface Snapshot { uri: string, version: number, range: Range, id: string }
type ExecutionSnapshot = Snapshot & {
    document: TextDocument
    text: string
    command: ExecutionCommand
    sectionRanges?: readonly Range[]
    connectionGeneration: number
}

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

function sameRange (left: Range, right: Range): boolean {
    return samePosition(left.start, right.start) && samePosition(left.end, right.end)
}

function invalid (): never {
    throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid or expired MATLAB execution action. Request a new Code Action.')
}

function refused (message: string): never {
    throw new ExecutionFailure('refused', message)
}

interface ActiveExecution {
    id: string
    connectionGeneration: number
    submitted: boolean
    interruptible: boolean
    interruptRequested: boolean
    stopClaimed: boolean
    runFileToken?: RunFileExecutionToken
    progress?: ExecutionProgress
    disconnect: () => void
}

function responseError (response: unknown): { message: string, structured: boolean } | undefined {
    if (typeof response !== 'object' || response === null || !('error' in response)) return
    const error = (response as { error: unknown }).error
    if (error === undefined || error === null) return
    if (typeof error === 'object') {
        const { id, msg } = error as { id?: unknown, msg?: unknown }
        const parts = [id, msg].filter((value): value is string => typeof value === 'string' && value.trim() !== '')
        if (parts.length > 0) return { message: parts.join(': '), structured: true }
    }
    if (typeof error === 'string' && error.trim() !== '') return { message: error, structured: true }
    return { message: 'MATLAB returned an error response without details.', structured: false }
}

export default class ExecutionCodeActionProvider {
    private readonly snapshots = new Map<string, ExecutionSnapshot>()
    private readonly runFileListeners = new Set<RunFileExecutionListener>()
    private connected = false
    private connectionGeneration = 0
    private idle = false
    private waitingForInput = false
    private active?: ActiveExecution
    private pendingCommands = 0
    private commandSequence = 0

    constructor (private readonly mvm: Pick<MVM, 'on' | 'isReady' | 'eval' | 'feval' | 'getMatlabRelease' | 'interrupt'>,
        private readonly enabled = async (refresh = false): Promise<boolean> =>
            await ConfigurationManager.isExecutionCodeActionsEnabled(refresh),
        private readonly getSections: (document: TextDocument) => readonly Range[] | undefined = () => undefined,
        private readonly feedback?: ExecutionFeedback,
        private readonly traceRunFile?: (message: string) => void) {
        mvm.on(IMVM.Events.stateChange, (state: MatlabMVMConnectionState) => {
            this.connected = state === MatlabMVMConnectionState.CONNECTED
            this.idle = false
            this.waitingForInput = false
            if (!this.connected) {
                this.connectionGeneration++
                this.snapshots.clear()
                this.active?.disconnect()
            }
        })
        mvm.on(IMVM.Events.promptChange, (state: PromptState, idle: unknown) => {
            this.idle = this.connected && state === PromptState.READY && idle === true
            // After an idle prompt, the session can start unrelated work even if the Run reply is late.
            if (this.idle && this.active !== undefined) this.active.interruptible = false
            this.waitingForInput = this.connected && state === PromptState.INPUT
            this.reportActivity()
        })
        mvm.on(IMVM.Events.inputPrompt, () => {
            this.idle = false
            this.waitingForInput = this.connected
            this.reportActivity()
        })
    }

    private reportActivity (): void {
        const execution = this.active
        if (!this.connected || execution === undefined) return
        const phase = execution.submitted ? 'Submitted / Awaiting response' : 'Preparing'
        execution.progress?.report(this.waitingForInput ? phase + ' · Session waiting for input' : phase)
    }

    async trackCommand<T> (run: () => Promise<T>, isUserEval: boolean): Promise<T> {
        this.commandSequence++
        this.pendingCommands++
        if (isUserEval) this.idle = false
        try {
            return await run()
        } finally {
            this.pendingCommands--
        }
    }

    private interruptTarget (claimed = false): ActiveExecution | undefined {
        const execution = this.active
        if (execution?.submitted === true && execution.interruptible && this.connected && this.mvm.isReady() &&
            execution.connectionGeneration === this.connectionGeneration && execution.stopClaimed === claimed) return execution
    }

    onRunFileExecution (listener: RunFileExecutionListener): () => void {
        this.runFileListeners.add(listener)
        return () => { this.runFileListeners.delete(listener) }
    }

    private notifyRunFile (phase: keyof RunFileExecutionListener, token: RunFileExecutionToken): void {
        for (const listener of this.runFileListeners) {
            try {
                listener[phase]?.(token)
            } catch (error) {
                Logger.error(`Run File ${phase} listener failed: ${String(error)}`)
            }
        }
    }

    private runFileStopTarget (token: RunFileExecutionToken, claimed = false): ActiveExecution | undefined {
        const execution = this.interruptTarget(claimed)
        if (execution?.runFileToken !== undefined && execution.runFileToken === token) return execution
    }

    canStopRunFile (token: RunFileExecutionToken): boolean {
        return this.runFileStopTarget(token) !== undefined
    }

    claimRunFileStop (token: RunFileExecutionToken): boolean {
        const execution = this.runFileStopTarget(token)
        if (execution === undefined) return false
        execution.stopClaimed = true
        return true
    }

    // A confirmed rejection of dbquit allows a retry while the same execution is live.
    releaseRunFileStop (token: RunFileExecutionToken): void {
        const execution = this.runFileStopTarget(token, true)
        if (execution !== undefined) execution.stopClaimed = false
    }

    interruptRunFile (token: RunFileExecutionToken): boolean {
        const execution = this.runFileStopTarget(token)
        if (execution === undefined) return false
        this.requestInterrupt(execution)
        return true
    }

    private requestInterrupt (execution: ActiveExecution): void {
        execution.interruptible = false
        this.mvm.interrupt()
        execution.interruptRequested = true
        this.feedback?.notify(MessageType.Info, 'MATLAB session interrupt requested. MATLAB has not confirmed that execution stopped.')
    }

    async interruptAction (params: CodeActionParams, getDocument: (uri: string) => TextDocument | undefined): Promise<CodeAction | undefined> {
        if (params.context.only !== undefined && !params.context.only.some(only =>
            only === CodeActionKind.Empty || interruptKind === only || interruptKind.startsWith(only + '.'))) return
        if (getDocument(params.textDocument.uri)?.languageId !== 'matlab' || this.interruptTarget() === undefined || !await this.enabled()) return
        const execution = this.interruptTarget()
        if (execution === undefined) return
        return {
            title: interruptTitle,
            kind: interruptKind,
            command: {
                title: interruptTitle,
                command: INTERRUPT_SESSION,
                arguments: [execution.id, execution.connectionGeneration]
            }
        }
    }

    async interrupt (args: unknown[] | undefined, cancelled: () => boolean): Promise<ExecutionOutcome> {
        if (args?.length !== 2 || typeof args[0] !== 'string' || typeof args[1] !== 'number' || !Number.isSafeInteger(args[1])) invalid()
        const enabled = await this.enabled(true)
        if (cancelled()) throw new ResponseError(LSPErrorCodes.RequestCancelled, 'Interrupt was cancelled before submission.')
        const execution = this.interruptTarget()
        if (!enabled || execution === undefined || args[0] !== execution.id || args[1] !== execution.connectionGeneration) {
            const message = 'This action cannot interrupt the current MATLAB session. Request a new Code Action while MATLAB is executing.'
            this.feedback?.notify(MessageType.Warning, message)
            return { status: 'refused', message }
        }
        this.requestInterrupt(execution)
        return { status: 'interruptRequested' }
    }

    async action (params: CodeActionParams, getDocument: (uri: string) => TextDocument | undefined,
        explicitCommand?: typeof RUN_FILE): Promise<CodeAction | undefined> {
        const requestRange = readRange(params.range)
        if (requestRange === undefined) return
        // For a non-empty selection LSP does not identify the active endpoint.
        const command = explicitCommand ?? (samePosition(requestRange.start, requestRange.end) ? RUN_SECTION : RUN_SELECTION)
        const { title, kind } = actions[command]
        if ((params.context.only !== undefined && !params.context.only.some(only => only === CodeActionKind.Empty ||
            kind === only || kind.startsWith(only + '.'))) || !await this.enabled()) return
        const document = getDocument(params.textDocument.uri)
        if (document?.languageId !== 'matlab') return

        let range: Range | undefined = requestRange
        let text: string | undefined
        let sectionRanges: readonly Range[] | undefined
        if (command === RUN_SECTION) {
            if (requestRange.start.line >= document.lineCount ||
                !samePosition(document.positionAt(document.offsetAt(requestRange.start)), requestRange.start)) return
            sectionRanges = this.getSections(document)
            if (sectionRanges === undefined) return
            text = document.getText()
            range = sectionAtLine(text, sectionRanges, requestRange.start.line)
        } else if (command === RUN_FILE) {
            if (fileTarget(document.uri) === undefined) return
            text = document.getText()
        } else {
            text = selectionText(document, requestRange)
        }
        if (range === undefined || text === undefined) return

        const snapshot = { uri: document.uri, version: document.version, range, id: randomUUID() }
        if (this.snapshots.size >= 256) {
            const oldest = this.snapshots.keys().next()
            if (oldest.done !== true) this.snapshots.delete(oldest.value)
        }
        this.snapshots.set(snapshot.id, { ...snapshot, command, document, text, sectionRanges, connectionGeneration: this.connectionGeneration })
        return { title, kind, command: { title, command, arguments: [snapshot] } }
    }

    async execute (args: unknown[] | undefined, getDocument: (uri: string) => TextDocument | undefined,
        cancelled: () => boolean, command: ExecutionCommand = RUN_SELECTION): Promise<{ status: 'completed' }> {
        if (!await this.enabled(true)) throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB execution Code Actions are disabled.')
        try {
            return await this.executeEnabled(args, getDocument, cancelled, command)
        } catch (error) {
            if (error instanceof ExecutionFailure && error.notifyUser) {
                this.feedback?.notify(error.status === 'mvmError' ? MessageType.Error : MessageType.Warning, error.message)
            }
            throw error
        }
    }

    private async executeEnabled (args: unknown[] | undefined, getDocument: (uri: string) => TextDocument | undefined,
        cancelled: () => boolean, command: ExecutionCommand): Promise<{ status: 'completed' }> {
        if (cancelled()) throw new ResponseError(LSPErrorCodes.RequestCancelled, 'Execution was cancelled before submission.')
        if (!Array.isArray(args) || args.length !== 1) invalid()
        const arg = args[0]
        if (typeof arg !== 'object' || arg === null) invalid()
        const { uri, version, range: rawRange, id } = arg as Record<string, unknown>
        const range = readRange(rawRange)
        if (typeof uri !== 'string' || typeof version !== 'number' || !Number.isSafeInteger(version) ||
            range === undefined || typeof id !== 'string') invalid()
        const saved = this.snapshots.get(id)
        const doc = getDocument(uri)
        if (saved === undefined || saved.connectionGeneration !== this.connectionGeneration || doc !== saved.document || doc.languageId !== 'matlab' ||
            doc.version !== version || saved.version !== version || saved.uri !== uri ||
            saved.command !== command || !sameRange(saved.range, range)) invalid()
        if (command === RUN_SELECTION && selectionText(doc, range) !== saved.text) invalid()
        if (command === RUN_SECTION) {
            const current = this.getSections(doc)
            const original = saved.sectionRanges
            if (doc.getText() !== saved.text || current === undefined || original === undefined ||
                current.length !== original.length || !current.every((section, index) => sameRange(section, original[index]))) invalid()
        }
        if (!this.connected || !this.mvm.isReady()) refused('Connect MATLAB before running code.')
        if (this.active !== undefined || this.pendingCommands > 0 || !this.idle) refused('Wait until MATLAB reports an idle command prompt.')

        let run = async (): Promise<unknown> => await this.mvm.eval(saved.text, true)
        const nativeSection = command === RUN_SECTION && saved.sectionRanges !== undefined
        if (command === RUN_SECTION && saved.sectionRanges !== undefined) {
            const matlabArgs = sectionArguments(doc, range, saved.sectionRanges, this.mvm.getMatlabRelease())
            if (matlabArgs === undefined) refused('MATLAB release is unavailable or unsupported for Run Section.')
            run = async () => await this.mvm.feval('matlab.internal.editor.evaluateCode', 0, matlabArgs, true, ['Debugging' as Capability])
        }

        const sequence = this.commandSequence
        let disconnected = false
        let signalDisconnect!: () => void
        const connectionLost = new Promise<{ kind: 'disconnected' }>(resolve => {
            signalDisconnect = () => { resolve({ kind: 'disconnected' }) }
        })
        const execution: ActiveExecution = {
            id: randomUUID(),
            connectionGeneration: this.connectionGeneration,
            submitted: false,
            interruptible: false,
            interruptRequested: false,
            stopClaimed: false,
            disconnect: () => {
                disconnected = true
                signalDisconnect()
            }
        }
        execution.progress = this.feedback?.start(execution.id, actions[command].title)
        this.active = execution
        const runFileToken = command === RUN_FILE ? Symbol('Run File execution') : undefined
        let ending = 'Execution rejected before submission'
        try {
            if (runFileToken !== undefined) this.notifyRunFile('accepted', runFileToken)
            const dispatch = async (): Promise<{ kind: 'response', value: unknown }> => {
                if (command === RUN_FILE) {
                    const target = fileTarget(uri)
                    if (target === undefined) invalid()
                    const check = (): void => {
                        if (disconnected || execution.connectionGeneration !== this.connectionGeneration || !this.connected || !this.mvm.isReady()) refused('MATLAB disconnected before Run File was submitted.')
                        if (cancelled()) throw new ResponseError(LSPErrorCodes.RequestCancelled, 'Execution was cancelled before submission.')
                        if (getDocument(uri) !== doc || doc.version !== version || doc.getText() !== saved.text) invalid()
                        if (this.pendingCommands > 0 || this.commandSequence !== sequence || !this.idle) refused('MATLAB activity changed while preparing Run File.')
                    }
                    check()
                    let traceOrder = 0
                    const writeTrace = this.traceRunFile
                    const trace = writeTrace === undefined
                        ? undefined
                        : (message: string): void => writeTrace(`run=${execution.id} order=${++traceOrder} ${message}`)
                    const matlabCommand = await prepareRunFile(this.mvm, target, saved.text, check, async () => {
                        if (!await this.enabled(true)) refused('MATLAB execution Code Actions are disabled.')
                    }, trace)
                    check()
                    run = async () => await this.mvm.eval(matlabCommand, true)
                }
                this.idle = false
                execution.submitted = true
                execution.interruptible = true
                this.reportActivity()
                try {
                    if (runFileToken !== undefined) {
                        // Capture ownership before eval can emit synchronous debugger events.
                        this.notifyRunFile('submitted', runFileToken)
                        execution.runFileToken = runFileToken
                    }
                    return { kind: 'response', value: await run() }
                } catch (error) {
                    if (error instanceof ResponseError) throw error
                    throw new ExecutionFailure('unknown', 'MATLAB execution completion could not be confirmed. The code may have run.')
                } finally {
                    execution.interruptible = false
                }
            }
            const finished = await Promise.race([dispatch(), connectionLost])
            if (finished.kind === 'disconnected' || disconnected || !this.connected) {
                throw new ExecutionFailure(execution.submitted ? 'unknown' : 'refused', execution.submitted
                    ? 'MATLAB disconnected during execution. The code may have run.'
                    : 'MATLAB disconnected before Run File was submitted.')
            }
            ending = 'Response settled'
            const details = responseError(finished.value)
            // A paused dbquit can also settle the Run File eval without error details.
            const mergeWithStop = details?.structured === false && (execution.interruptRequested || execution.stopClaimed)
            if (nativeSection && typeof finished.value === 'object' && finished.value !== null && 'error' in finished.value) {
                if (mergeWithStop) {
                    throw new ExecutionFailure('mvmError', 'MATLAB returned an error without details after an interrupt was requested.', false)
                }
                throw new ExecutionFailure('mvmError',
                    'MATLAB returned an error while evaluating the section. MVM request error: ' +
                    (details?.message ?? 'No error details were returned.'))
            }
            if (details !== undefined && !mergeWithStop) {
                const label = details.structured ? 'MATLAB reported an execution error: ' : 'MVM request error: '
                this.feedback?.notify(MessageType.Error, label + details.message)
            }
            return { status: 'completed' }
        } catch (error) {
            if (execution.submitted && ending !== 'Response settled') ending = 'Execution result unknown'
            if (error instanceof ResponseError) {
                if (error.code === LSPErrorCodes.RequestCancelled) ending = 'Cancelled before submission'
                throw error
            }
            throw error
        } finally {
            execution.progress?.end(ending)
            if (this.active === execution) this.active = undefined
            if (runFileToken !== undefined) this.notifyRunFile('settled', runFileToken)
        }
    }
}
