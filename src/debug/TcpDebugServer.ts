import { timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer, Socket } from 'node:net'
import * as dap from '@vscode/debugadapter'
import { DebugProtocol } from '@vscode/debugprotocol'
import BoundedDapInput from './BoundedDapInput'
import MatlabDebugAdaptor from './MatlabDebugAdaptor'
import { DebugServices } from './DebugServices'
import TcpBreakpoints from './TcpBreakpoints'
import { IMVM, MatlabMVMConnectionState, PromptState } from '../mvm/impl/MVM'
import type ExecutionCodeActionProvider from '../providers/lspCommands/ExecutionCodeActionProvider'
import type { RunFileExecutionToken } from '../providers/lspCommands/ExecutionCodeActionProvider'
import { createResolvablePromise, type ResolvablePromise } from '../utils/PromiseUtils'

const host = '127.0.0.1'
const threadId = 0
const requestTimeout = 15_000
const attachTimeout = 5_000
const drainTimeout = 1_000
const terminateHandshakeTimeout = 2_000
const tracedCommands = new Set(['attach', 'setBreakpoints', 'continue', 'next', 'stepIn', 'stepOut', 'pause', 'terminate', 'disconnect'])

type Target = IMVM & { isReady: () => boolean }
type RunFile = Pick<ExecutionCodeActionProvider,
'onRunFileExecution' | 'canStopRunFile' | 'claimRunFileStop' | 'releaseRunFileStop' | 'interruptRunFile' | 'trackCommand'>

export interface TcpDebugOptions {
    port: number
    token: string
    trace?: boolean
    autoDiscover?: boolean
}

export function readTcpDebugOptions (env: NodeJS.ProcessEnv, stdio: boolean): TcpDebugOptions | undefined {
    const port = env.MATLAB_LS_DAP_PORT
    const autoDiscover = env.MATLAB_LS_DAP_DISCOVERY === '1'
    if (!stdio || (!autoDiscover && port === undefined)) return
    if (autoDiscover) {
        if (port !== undefined || process.send === undefined) {
            throw new Error('Automatic MATLAB DAP discovery requires the stdio launcher IPC channel and no fixed port.')
        }
    } else if (port === undefined || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
        throw new Error('Set MATLAB_LS_DAP_PORT to a TCP port (1–65535).')
    }
    const token = env.MATLAB_LS_DAP_TOKEN
    if (token === undefined || !/^[a-zA-Z0-9_-]{32,128}$/.test(token)) {
        throw new Error('Set MATLAB_LS_DAP_TOKEN to a random 32–128 character URL-safe token.')
    }
    return { port: autoDiscover ? 0 : Number(port), token, trace: env.MATLAB_LS_DAP_TRACE === '1', autoDiscover }
}

type State = 'new' | 'initialized' | 'attached' | 'configured' | 'terminating' | 'closing'
interface RequestTarget {
    run?: RunFileExecutionToken
    pause?: number
    breakpointTarget?: { pause: number | undefined }
}

class SocketAdaptor extends MatlabDebugAdaptor {
    constructor (
        mvm: IMVM,
        services: DebugServices,
        private readonly reply: (response: DebugProtocol.Response) => void,
        private readonly restoring: (active: boolean) => void
    ) {
        super(mvm, services, true)
    }

    sendResponse (response: DebugProtocol.Response): void {
        this.reply(response)
    }

    protected async _restoreTcpWorkspace (frame: number, amount: number): Promise<void> {
        this.restoring(true)
        try {
            await super._restoreTcpWorkspace(frame, amount)
        } finally {
            this.restoring(false)
        }
    }
}

class TcpDebugSession extends dap.DebugSession {
    private state: State = 'new'
    private readonly setupTimer: NodeJS.Timeout
    private terminationTimer?: NodeJS.Timeout
    private queue = Promise.resolve()
    private activeRequest?: string
    private readonly outstanding = new Set<DebugProtocol.Response>()
    private ended = false
    private restoring = false
    private resumePausedExecution = false
    private pause?: number
    private continuePending = false
    private requiredPause?: number
    private breakpointTarget?: RequestTarget['breakpointTarget']
    private nextFrameId = 1
    private readonly frames = new Map<number, number>()
    private readonly adapter: SocketAdaptor
    private readonly breakpoints: TcpBreakpoints
    private breakpointRefreshPending = false
    private breakpointRefreshQueued = false
    private readonly input = new BoundedDapInput()

    constructor (
        private readonly socket: Socket,
        services: DebugServices,
        private readonly server: TcpDebugServer,
        private readonly generation: number,
        private readonly sessionId: number
    ) {
        super()
        this.setRunAsServer(true)
        const mvm = server.mvm
        // Legacy DAP callbacks require IMVM. All socket work stays fenced to its original
        // attachment. Every MATLAB call checks again after awaiting earlier work.
        const guardedMvm: IMVM = Object.assign(new EventEmitter(), {
            getMatlabRelease: () => mvm.getMatlabRelease(),
            eval: async (...args: Parameters<IMVM['eval']>) => await this.command(() => mvm.eval(...args)),
            feval: async (...args: Parameters<IMVM['feval']>) => await this.command(() => mvm.feval(...args)),
            setBreakpoint: async (...args: Parameters<IMVM['setBreakpoint']>) => await this.command(() => mvm.setBreakpoint(...args)),
            clearBreakpoint: async (...args: Parameters<IMVM['clearBreakpoint']>) => await this.command(() => mvm.clearBreakpoint(...args)),
            interrupt: () => this.command(() => mvm.interrupt()),
            pauseInDebugger: () => this.command(() => mvm.pauseInDebugger()),
            unpause: () => this.command(() => mvm.unpause())
        })
        this.adapter = new SocketAdaptor(guardedMvm, services, response => this.reply(response), active => {
            this.restoring = active
        })
        this.breakpoints = new TcpBreakpoints(guardedMvm, () => {
            this.checkTarget()
            this.server.checkBreakpointPrompt()
            if (this.breakpointTarget?.pause !== this.server.pause) {
                throw new Error('The MATLAB breakpoint prompt has changed.')
            }
        })

        this.setupTimer = setTimeout(() => this.close(), attachTimeout)
        this.on('error', () => this.close())
        // ProtocolServer assigns seq and writes to the socket before firing this event.
        this.onDidSendMessage(outbound => {
            const message = outbound as DebugProtocol.ProtocolMessage
            if (message.type === 'response') {
                const response = message as DebugProtocol.Response
                this.trace(`tx dapSeq=${response.seq} response command=${response.command} request_seq=${response.request_seq} success=${String(response.success)}`)
            } else if (message.type === 'event') {
                const event = message as DebugProtocol.Event
                this.trace(`tx dapSeq=${event.seq} event command=${event.event} request_seq=-`)
            }
            if (socket.writableLength > 2 * 1024 * 1024) socket.destroy()
        })
        socket.once('close', () => this.close())
        this.start(socket.pipe(this.input), socket)
    }

    get configured (): boolean {
        return this.state === 'configured'
    }

    get closed (): boolean {
        return this.ended
    }

    private checkTarget (): void {
        if (!(this.server.isCurrent(this, this.generation) ||
            (this.restoring && this.server.isRecovering(this, this.generation))) ||
            (this.requiredPause !== undefined && this.requiredPause !== this.server.pause)) {
            throw new Error('The MATLAB connection or pause has ended.')
        }
    }

    private command<T> (run: () => T): T {
        this.checkTarget()
        if (this.ended && !this.restoring) throw new Error('The debug adapter disconnected.')
        return run()
    }

    private reply (response: DebugProtocol.Response): void {
        if (this.ended || response.seq !== 0) return
        if (response.success && this.requiredPause !== undefined &&
            ['stackTrace', 'scopes', 'variables'].includes(response.command)) this.checkTarget()
        if (response.command === 'stackTrace' && response.success) {
            const stack = response as DebugProtocol.StackTraceResponse
            for (const frame of stack.body.stackFrames) {
                const internalId = frame.id
                const known = Array.from(this.frames).find(([, id]) => id === internalId)
                frame.id = known?.[0] ?? this.nextFrameId++
                this.frames.set(frame.id, internalId)
            }
        }
        this.sendResponse(response)
        this.outstanding.delete(response)
    }

    private trace (message: string): void {
        this.server.trace(`session=${this.sessionId} pause=${this.pause ?? '-'} ${message}`)
    }

    protected dispatchRequest (request: DebugProtocol.Request): void {
        if (this.ended) return
        if (!Number.isSafeInteger(request.seq) || typeof request.command !== 'string') {
            this.close()
            return
        }
        if (tracedCommands.has(request.command)) {
            this.trace(`rx request command=${request.command} request_seq=${request.seq} run=${String(this.server.ownedRun(this) !== undefined)}`)
        }
        const response = new dap.Response(request)
        if (this.state === 'terminating') {
            if (request.command === 'disconnect') this.finish(response)
            else this.fail(response, 'The MATLAB connection ended.')
            return
        }
        const target: RequestTarget = {
            run: this.server.ownedRun(this),
            pause: this.pause,
            breakpointTarget: this.server.hasBreakpointPrompt ? { pause: this.server.pause } : undefined
        }
        if (request.command === 'disconnect' && request.arguments?.terminateDebuggee !== true) {
            this.finish(response)
            return
        }
        if (this.configured && this.requiredPause === undefined && this.server.isRunningDebuggee() &&
            (request.command === 'terminate' || request.command === 'disconnect')) {
            try {
                this.finish(response, this.server.interruptOwnedRun(this, target.run))
            } catch (error) {
                this.fail(response, error instanceof Error ? error.message : 'MATLAB could not be interrupted.')
            }
            return
        }
        if (this.outstanding.size >= 64) {
            this.fail(response, 'Too many pending debug requests.')
            this.close()
            return
        }
        this.outstanding.add(response)
        this.queue = this.queue.then(async () => {
            if (this.ended || this.state === 'terminating') return
            this.activeRequest = request.command
            const timer = setTimeout(() => {
                if (this.ended || response.seq !== 0) return
                this.fail(response, 'MATLAB did not complete the debug request in time.')
                this.close()
            }, requestTimeout)
            try {
                await this.handleRequest(request, response, target)
            } catch (error) {
                this.fail(response, error instanceof Error ? error.message : 'The debug request failed.')
            } finally {
                clearTimeout(timer)
                this.requiredPause = undefined
                this.breakpointTarget = undefined
                this.activeRequest = undefined
                if (this.continuePending) {
                    this.continuePending = false
                    // A late Continue response can overwrite a newer stopped event in Zed.
                    if (this.configured && this.server.isCurrent(this, this.generation) &&
                        this.pause !== undefined && this.pause !== target.pause && this.pause === this.server.pause) {
                        this.sendStopped()
                    }
                }
            }
        })
    }

    private fail (response: DebugProtocol.Response, message: string): void {
        if (this.ended || response.seq !== 0) return
        response.success = false
        response.message = message
        delete response.body
        this.sendResponse(response)
        this.outstanding.delete(response)
    }

    private async handleRequest (request: DebugProtocol.Request, response: DebugProtocol.Response, target: RequestTarget): Promise<void> {
        const args = request.arguments ?? {}
        switch (request.command) {
            case 'initialize':
                if (this.state !== 'new') throw new Error('The DAP connection is already initialized.')
                if (args.linesStartAt1 === false || args.columnsStartAt1 === false ||
                    (args.pathFormat !== undefined && args.pathFormat !== 'path')) {
                    throw new Error('MATLAB DAP requires native paths and one-based coordinates.')
                }
                this.state = 'initialized'
                response.body = {
                    supportsConfigurationDoneRequest: true,
                    supportsConditionalBreakpoints: true,
                    supportsTerminateRequest: true,
                    supportTerminateDebuggee: true
                } satisfies DebugProtocol.Capabilities
                this.reply(response)
                return
            case 'attach': {
                if (this.state !== 'initialized') throw new Error('Initialize the DAP connection before Attach.')
                if (!this.server.authenticate(args.token)) {
                    this.fail(response, 'The MATLAB DAP attachment token is invalid.')
                    this.close()
                    return
                }
                const initializingPause = this.server.initialPauseReady
                if (initializingPause !== undefined) await initializingPause
                if (this.server.hasPendingRecovery) {
                    this.fail(response, 'An earlier MATLAB debug operation is pending. Retry after it settles or reconnect MATLAB.')
                    this.close()
                    return
                }
                if (!this.server.isCurrent(this, this.generation)) {
                    this.fail(response, 'Connect MATLAB and wait for the LS before attaching the debugger.')
                    this.close()
                    return
                }
                this.resumePausedExecution = args.resumePausedExecution === true
                this.state = 'attached'
                this.setupTimer.refresh()
                this.reply(response)
                this.sendEvent(new dap.InitializedEvent())
                return
            }
            case 'disconnect':
            case 'terminate': {
                const terminate = request.command === 'terminate'
                if (terminate && !this.configured) throw new Error('Attach and configure the debugger before stopping.')
                const stopSubmitted = this.configured && (terminate || args.terminateDebuggee === true)
                    ? await this.server.stopOwnedRun(this, target)
                    : undefined
                this.activeRequest = undefined
                if (this.continuePending) {
                    this.continuePending = false
                    // A late Continue response can overwrite a newer stopped event in Zed.
                    if (this.configured && this.server.isCurrent(this, this.generation) &&
                        this.pause !== undefined && this.pause !== target.pause && this.pause === this.server.pause) {
                        this.sendStopped()
                    }
                }
                this.finish(response, stopSubmitted)
                return
            }
        }

        if (this.state !== 'attached' && !this.configured) throw new Error('Attach the debugger first.')
        this.checkTarget()
        switch (request.command) {
            case 'setBreakpoints': {
                if (target.breakpointTarget === undefined || target.breakpointTarget.pause !== this.server.pause) {
                    throw new Error('Wait for MATLAB to become idle or pause before changing breakpoints.')
                }
                this.breakpointTarget = target.breakpointTarget
                const breakpoints = await this.server.updateBreakpoints(async () => await this.breakpoints.set(args))
                response.body = { breakpoints }
                this.reply(response)
                return
            }
            case 'configurationDone':
                if (this.configured) throw new Error('The debugger is already configured.')
                this.state = 'configured'
                clearTimeout(this.setupTimer)
                this.reply(response)
                this.server.replayPause(this, this.resumePausedExecution)
                this.refreshBreakpoints()
                return
            case 'threads':
                this.adapter.threadsRequest(response as DebugProtocol.ThreadsResponse)
                return
        }

        if (!this.configured) throw new Error('Complete DAP configuration first.')
        if (request.command === 'pause') {
            this.server.requireOwnedRun(this, target.run)
            if (target.pause !== undefined || !this.server.isRunningDebuggee()) {
                throw new Error('The selected Run File execution is no longer running.')
            }
            this.command(() => this.server.mvm.pauseInDebugger())
            this.reply(response)
            return
        }
        if (target.pause === undefined || this.pause !== target.pause) throw new Error('The requested MATLAB pause is no longer available.')
        this.requiredPause = target.pause
        switch (request.command) {
            case 'stackTrace':
                if (args.threadId !== threadId) throw new Error('Unknown MATLAB thread.')
                await this.adapter.stackTraceRequest(response as DebugProtocol.StackTraceResponse, args)
                break
            case 'scopes': {
                this.frame(args.frameId)
                this.adapter.scopesRequest(response as DebugProtocol.ScopesResponse, args)
                break
            }
            case 'variables':
                await this.adapter.variablesRequest(response as DebugProtocol.VariablesResponse, { ...args, variablesReference: this.frame(args.variablesReference) })
                break
            case 'continue':
            case 'next':
            case 'stepIn':
            case 'stepOut': {
                if (args.threadId !== threadId) throw new Error('Unknown MATLAB thread.')
                this.server.requirePausedControl(this, target.run)
                const handlers = {
                    continue: this.adapter.continueRequest,
                    next: this.adapter.nextRequest,
                    stepIn: this.adapter.stepInRequest,
                    stepOut: this.adapter.stepOutRequest
                }
                this.trace(`submit MATLAB ${request.command} request_seq=${request.seq}`)
                this.continuePending = request.command === 'continue'
                await handlers[request.command].call(this.adapter, response as DebugProtocol.ContinueResponse, args)
                break
            }
            default:
                throw new Error(`Unsupported MATLAB debug request: ${request.command}`)
        }
    }

    private frame (id: number): number {
        const frame = this.frames.get(id)
        if (frame === undefined) throw new Error('The stack frame is no longer available.')
        return frame
    }

    private finish (response: DebugProtocol.Response, stopSubmitted?: boolean): void {
        if (this.ended || response.seq !== 0) return
        if (stopSubmitted === false) {
            this.sendEvent(new dap.OutputEvent('MATLAB debug session detached. No MATLAB Stop command was sent.\n', 'important'))
        }
        this.reply(response)
        if (this.configured && response.command === 'terminate') this.sendEvent(new dap.TerminatedEvent())
        this.close()
    }

    refreshBreakpoints (invalidate = false): void {
        if (invalidate) this.breakpointRefreshPending = true
        if (!this.configured || this.ended || !this.breakpointRefreshPending || this.breakpointRefreshQueued ||
            !this.server.hasBreakpointPrompt) return
        this.breakpointRefreshQueued = true
        this.queue = this.queue.then(async () => {
            this.breakpointRefreshQueued = false
            if (!this.configured || this.ended || !this.server.hasBreakpointPrompt) return
            this.breakpointRefreshPending = false
            this.breakpointTarget = { pause: this.server.pause }
            const timer = setTimeout(() => this.close(), requestTimeout)
            try {
                const changed = await this.server.updateBreakpoints(async () => await this.breakpoints.refresh())
                this.checkTarget()
                for (const breakpoint of changed) this.sendEvent(new dap.BreakpointEvent('changed', breakpoint))
            } catch {
                // Retry at the next debugger stop, idle prompt, or native breakpoint event.
                this.breakpointRefreshPending = true
            } finally {
                clearTimeout(timer)
                this.breakpointTarget = undefined
            }
        })
    }

    stopped (pause: number): void {
        if (!this.configured || this.pause === pause) return
        this.pause = pause
        this.frames.clear()
        if (!this.continuePending) this.sendStopped()
    }

    private sendStopped (): void {
        const event: DebugProtocol.StoppedEvent = new dap.StoppedEvent('breakpoint', threadId)
        event.body.allThreadsStopped = true
        this.sendEvent(event)
    }

    continued (): void {
        if (!this.configured || this.pause === undefined) return
        this.pause = undefined
        this.frames.clear()
        this.sendEvent(new dap.ContinuedEvent(threadId, true))
    }

    lostMatlab (waitForDisconnect: boolean): void {
        for (const response of this.outstanding) this.fail(response, 'The MATLAB connection ended.')
        if (!this.configured) {
            this.close()
            return
        }
        this.state = 'terminating'
        // Some clients complete the UI teardown only after the adapter acknowledges disconnect.
        // This socket cannot run MATLAB work or claim the slot in the next MATLAB generation.
        if (waitForDisconnect) this.terminationTimer = setTimeout(() => this.close(), terminateHandshakeTimeout)
        this.sendEvent(new dap.TerminatedEvent())
        if (!waitForDisconnect) this.close()
    }

    close (): void {
        if (this.ended) return
        if (this.socket.writable && !this.socket.destroyed) {
            for (const response of this.outstanding) this.fail(response, 'The debug adapter disconnected.')
        }
        this.outstanding.clear()
        this.ended = true
        this.state = 'closing'
        clearTimeout(this.setupTimer)
        clearTimeout(this.terminationTimer)
        this.input.destroy()
        if (!this.socket.destroyed) {
            const drain = setTimeout(() => this.socket.destroy(), drainTimeout)
            this.socket.once('close', () => clearTimeout(drain))
            this.socket.resume()
            this.socket.end()
        }
        this.trace(`close activeRequest=${this.activeRequest ?? '-'}`)
        // Keep unconfirmed MATLAB mutations fenced off from a replacement client.
        // Read-only stackTrace results are discarded without waiting for them.
        const needsDrain = this.activeRequest !== undefined &&
            ['setBreakpoints', 'variables', 'continue', 'next', 'stepIn', 'stepOut', 'terminate', 'disconnect'].includes(this.activeRequest)
        if (needsDrain) this.server.recover(this, this.generation, this.queue)
        this.server.release(this)
    }
}

export default class TcpDebugServer {
    private readonly listener = createServer(socket => this.accept(socket))
    private session?: TcpDebugSession
    private readonly terminatingSessions = new Set<TcpDebugSession>()
    private recovering?: TcpDebugSession
    private matlabLifetime = new AbortController()
    private generation = 0
    private pauseSequence = 0
    private needsInitialPause = true
    private initialPause?: ResolvablePromise<void>
    private stopped?: number
    private idle = false
    private prompt?: PromptState
    private candidate?: { token: RunFileExecutionToken, owner: TcpDebugSession }
    private run?: { token: RunFileExecutionToken, owner: TcpDebugSession }
    private adoptedPauseOwner?: TcpDebugSession
    private submittedStopPause?: number
    private readonly removeRunListener: () => void
    private disposed = false

    constructor (
        options: TcpDebugOptions,
        readonly mvm: Target,
        private readonly services: DebugServices,
        readonly runFile: RunFile,
        readonly log: (message: string) => void,
        onListening?: (port: number) => void
    ) {
        this.token = Buffer.from(options.token)
        this.tracing = options.trace === true
        mvm.on(IMVM.Events.stateChange, this.onMatlabState)
        mvm.on(IMVM.Events.promptChange, this.onPrompt)
        services.on(DebugServices.Events.DBStop, this.onStop)
        services.on(DebugServices.Events.DBCont, this.onContinue)
        services.on(DebugServices.Events.DBExit, this.onExit)
        services.on(DebugServices.Events.BreakpointAdded, this.onBreakpointChange)
        services.on(DebugServices.Events.BreakpointRemoved, this.onBreakpointChange)
        services.on(DebugServices.Events.BreakpointsCleared, this.onBreakpointChange)
        this.removeRunListener = runFile.onRunFileExecution({
            accepted: token => {
                if (this.session?.configured === true) this.candidate = { token, owner: this.session }
            },
            submitted: token => {
                this.idle = false
                const candidate = this.candidate
                this.candidate = undefined
                if (candidate?.token === token && candidate.owner === this.session && candidate.owner.configured) this.run = candidate
                this.trace(`Run File submitted, attached owner=${String(this.run?.token === token)}`)
            },
            settled: token => {
                this.trace('Run File settled')
                if (this.candidate?.token === token) this.candidate = undefined
                if (this.run?.token === token) this.run = undefined
            }
        })
        this.listener.on('error', (error: NodeJS.ErrnoException) => this.log(`MATLAB DAP could not listen on ${host}:${options.port}: ${error.code ?? 'TCP error'}.`))
        this.listener.listen(options.port, host, () => {
            const address = this.listener.address()
            if (address !== null && typeof address !== 'string') {
                this.log(`MATLAB DAP listening on ${host}:${address.port}.`)
                onListening?.(address.port)
            }
        }).unref()
    }

    private readonly token: Buffer
    private readonly tracing: boolean
    private traceSequence = 0
    private nextSessionId = 1

    trace (message: string): void {
        if (this.tracing) this.log(`MATLAB DAP trace: order=${++this.traceSequence} ${message}`)
    }

    get pause (): number | undefined {
        return this.stopped
    }

    authenticate (value: unknown): boolean {
        if (typeof value !== 'string') return false
        const provided = Buffer.from(value)
        return provided.length === this.token.length && timingSafeEqual(provided, this.token)
    }

    private accept (socket: Socket): void {
        if (this.disposed || this.session !== undefined) {
            this.trace('reject TCP connection because the DAP slot is unavailable')
            socket.destroy()
            return
        }
        const sessionId = this.nextSessionId++
        this.trace(`session=${sessionId} accept TCP connection generation=${this.generation}`)
        this.session = new TcpDebugSession(socket, this.services, this, this.generation, sessionId)
    }

    isCurrent (session: TcpDebugSession, generation: number): boolean {
        return this.session === session && this.hasGeneration(generation)
    }

    hasGeneration (generation: number): boolean {
        return !this.disposed && this.generation === generation && this.mvm.isReady()
    }

    get hasPendingRecovery (): boolean {
        return this.recovering !== undefined
    }

    isRecovering (session: TcpDebugSession, generation: number): boolean {
        return this.recovering === session && this.hasGeneration(generation)
    }

    recover (session: TcpDebugSession, generation: number, work: Promise<void>): void {
        if (!this.hasGeneration(generation) || this.recovering !== undefined) return
        this.recovering = session
        this.trace('waiting for an earlier debug command')
        void work.then(() => {
            if (!this.isRecovering(session, generation)) return
            this.recovering = undefined
            this.trace('earlier debug command settled')
        })
    }

    release (session: TcpDebugSession): void {
        if (this.session === session) this.session = undefined
        if (this.adoptedPauseOwner === session) this.adoptedPauseOwner = undefined
        this.terminatingSessions.delete(session)
    }

    get hasBreakpointPrompt (): boolean {
        return this.idle || this.stopped !== undefined
    }

    checkBreakpointPrompt (): void {
        if (!this.idle && this.stopped === undefined) throw new Error('Wait for MATLAB to become idle or pause before reading breakpoints.')
    }

    async updateBreakpoints<T> (run: () => Promise<T>): Promise<T> {
        this.checkBreakpointPrompt()
        const signal = this.matlabLifetime.signal
        return await this.runFile.trackCommand(async () => await new Promise<T>((resolve, reject) => {
            const cancel = (): void => reject(signal.reason)
            signal.addEventListener('abort', cancel, { once: true })
            void run().then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
        }), false)
    }

    replayPause (session: TcpDebugSession, adopt: boolean): void {
        if (this.stopped === undefined) return
        const run = this.run
        if (adopt) {
            if (run?.owner.closed === true && this.runFile.canStopRunFile(run.token)) run.owner = session
            else this.adoptedPauseOwner = session
        }
        session.stopped(this.stopped)
    }

    ownedRun (session: TcpDebugSession): RunFileExecutionToken | undefined {
        if (this.run?.owner === session) return this.run.token
    }

    requireOwnedRun (session: TcpDebugSession, token?: RunFileExecutionToken): void {
        if (token === undefined || this.ownedRun(session) !== token) {
            throw new Error('Run the saved MATLAB file from this attached editor before controlling its execution.')
        }
    }

    requirePausedControl (session: TcpDebugSession, token?: RunFileExecutionToken): void {
        if (this.adoptedPauseOwner !== session) this.requireOwnedRun(session, token)
    }

    isRunningDebuggee (): boolean {
        return !this.idle && this.stopped === undefined && this.prompt !== PromptState.DEBUG
    }

    interruptOwnedRun (session: TcpDebugSession, token?: RunFileExecutionToken): boolean {
        if (token === undefined || this.ownedRun(session) !== token || !this.mvm.isReady()) return false
        if (!this.isRunningDebuggee() || !this.runFile.interruptRunFile(token)) {
            throw new Error('MATLAB could not confirm the Run File execution is interruptible. Try Stop again after the next debug prompt update.')
        }
        return true
    }

    async stopOwnedRun (session: TcpDebugSession, target: RequestTarget): Promise<boolean> {
        const token = target.run
        const ownsRun = token !== undefined && this.ownedRun(session) === token
        const adopted = target.pause !== undefined && this.adoptedPauseOwner === session
        if ((!ownsRun && !adopted) || this.session !== session || !this.mvm.isReady()) return false
        if (target.pause !== this.stopped) throw new Error('The MATLAB pause has changed since Stop was requested.')
        if (this.stopped === undefined) return this.interruptOwnedRun(session, token)
        if (ownsRun) {
            if (!this.runFile.claimRunFileStop(token)) return false
        } else if (this.submittedStopPause === this.stopped) {
            // An earlier dbquit may still take effect, even after a new Attach.
            throw new Error('MATLAB has not confirmed the earlier Stop for this pause.')
        }
        this.submittedStopPause = this.stopped
        this.trace('submit MATLAB dbquit')
        let result: unknown
        try {
            result = await this.mvm.eval("if system_dependent('IsDebugMode')==1, dbquit; end")
        } catch {
            // Eval can reject after dispatch. Keep the claim until this Run settles or MATLAB disconnects.
            throw new Error('MATLAB did not confirm whether Stop took effect. Check the current execution in MATLAB.')
        }
        if (typeof result === 'object' && result !== null && 'error' in result) {
            if (ownsRun) this.runFile.releaseRunFileStop(token)
            if (this.submittedStopPause === target.pause) this.submittedStopPause = undefined
            throw new Error('MATLAB rejected the request to stop debugging.')
        }
        return true
    }

    get initialPauseReady (): Promise<void> | undefined {
        return this.initialPause
    }

    private finishInitialPause (): void {
        this.needsInitialPause = false
        this.initialPause?.resolve()
        this.initialPause = undefined
    }

    private async checkInitialPause (): Promise<void> {
        if (!this.needsInitialPause || this.initialPause !== undefined || !this.mvm.isReady()) return
        const generation = this.generation
        const pending = createResolvablePromise()
        this.initialPause = pending
        try {
            const snapshot: unknown = await this.mvm.feval('dbstack', 1, ['-completenames'])
            if (this.initialPause !== pending || !this.hasGeneration(generation) || this.prompt !== PromptState.DEBUG) return
            const line = this.initialStackLine(snapshot)
            if (line !== undefined) {
                this.finishInitialPause()
                this.enterPause('initial dbstack', line)
            }
        } catch {
            this.trace('Initial MATLAB debug stack query failed.')
        } finally {
            if (this.initialPause === pending) this.initialPause = undefined
            pending.resolve()
        }
    }

    private initialStackLine (snapshot: unknown): number | undefined {
        if (typeof snapshot !== 'object' || snapshot === null || 'error' in snapshot ||
            !('result' in snapshot) || !Array.isArray(snapshot.result)) return
        const first: unknown = snapshot.result[0]
        if (typeof first !== 'object' || first === null) return
        let line: unknown
        if ('mwdata' in first) {
            const data = first.mwdata
            if (typeof data === 'object' && data !== null && 'line' in data && Array.isArray(data.line)) line = data.line[0]
        } else if ('line' in first) line = first.line
        if (typeof line === 'number' && Number.isSafeInteger(line) && line !== 0) return line
    }

    private readonly onBreakpointChange = (): void => {
        this.session?.refreshBreakpoints(true)
    }

    private readonly onStop = (_file?: string, line?: number): void => {
        this.finishInitialPause()
        this.enterPause('DBStop', line)
    }

    private enterPause (source: 'DBStop' | 'DBExit' | 'initial dbstack', line?: number): void {
        if (!this.mvm.isReady() || this.stopped !== undefined) {
            this.trace(`source=${source} line=${line ?? '-'} ignored pause=${this.stopped ?? '-'}`)
            return
        }
        this.idle = false
        this.stopped = ++this.pauseSequence
        this.trace(`source=${source} line=${line ?? '-'} enter pause=${this.stopped}`)
        this.session?.stopped(this.stopped)
        this.session?.refreshBreakpoints()
    }

    private readonly onContinue = (): void => {
        this.finishInitialPause()
        this.leavePause('DBCont')
    }

    private leavePause (source: 'DBCont' | 'DBExit' | 'READY'): void {
        this.trace(`source=${source} leave pause=${this.stopped ?? '-'}`)
        this.stopped = undefined
        this.session?.continued()
    }

    private readonly onExit = (debuggerStillActive: boolean): void => {
        this.trace(`source=DBExit debuggerStillActive=${String(debuggerStillActive)} previousPause=${this.stopped ?? '-'}`)
        this.finishInitialPause()
        if (debuggerStillActive) {
            this.stopped = undefined
            this.enterPause('DBExit')
        } else {
            this.adoptedPauseOwner = undefined
            this.leavePause('DBExit')
        }
    }

    private readonly onPrompt = (state: PromptState, idle: boolean): void => {
        this.trace(`source=prompt state=${state} idle=${String(idle)} previousPause=${this.stopped ?? '-'}`)
        this.prompt = state
        this.idle = state === PromptState.READY && idle
        if (this.idle) {
            this.finishInitialPause()
            this.run = undefined
            this.adoptedPauseOwner = undefined
            this.leavePause('READY')
            this.session?.refreshBreakpoints()
        } else if (state === PromptState.DEBUG && idle) {
            void this.checkInitialPause()
        }
    }

    private readonly onMatlabState = (state: MatlabMVMConnectionState): void => {
        if (state !== MatlabMVMConnectionState.DISCONNECTED) return
        this.generation++
        this.finishInitialPause()
        this.needsInitialPause = true
        this.adoptedPauseOwner = undefined
        this.submittedStopPause = undefined
        this.recovering = undefined
        this.matlabLifetime.abort(new Error('The MATLAB connection ended.'))
        this.matlabLifetime = new AbortController()
        this.stopped = undefined
        this.idle = false
        this.prompt = undefined
        this.candidate = undefined
        this.run = undefined
        const session = this.session
        if (session !== undefined) {
            this.session = undefined
            this.terminatingSessions.add(session)
            session.lostMatlab(true)
        }
    }

    dispose (): void {
        if (this.disposed) return
        this.disposed = true
        this.finishInitialPause()
        this.recovering = undefined
        this.matlabLifetime.abort(new Error('The MATLAB DAP server closed.'))
        this.removeRunListener()
        this.mvm.off(IMVM.Events.stateChange, this.onMatlabState)
        this.mvm.off(IMVM.Events.promptChange, this.onPrompt)
        this.services.off(DebugServices.Events.DBStop, this.onStop)
        this.services.off(DebugServices.Events.DBCont, this.onContinue)
        this.services.off(DebugServices.Events.DBExit, this.onExit)
        this.services.off(DebugServices.Events.BreakpointAdded, this.onBreakpointChange)
        this.services.off(DebugServices.Events.BreakpointRemoved, this.onBreakpointChange)
        this.services.off(DebugServices.Events.BreakpointsCleared, this.onBreakpointChange)
        this.session?.lostMatlab(false)
        for (const session of this.terminatingSessions) session.close()
        this.listener.close()
    }
}
