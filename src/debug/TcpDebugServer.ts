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

const host = '127.0.0.1'
const threadId = 0
const requestTimeout = 15_000
const attachTimeout = 5_000
const drainTimeout = 1_000
const terminateHandshakeTimeout = 2_000

type Target = IMVM & { isReady: () => boolean }
type RunFile = Pick<ExecutionCodeActionProvider,
'onRunFileExecution' | 'canStopRunFile' | 'claimRunFileStop' | 'releaseRunFileStop' | 'interruptRunFile' | 'trackCommand'>

export interface TcpDebugOptions {
    port: number
    token: string
}

export function readTcpDebugOptions (env: NodeJS.ProcessEnv, stdio: boolean): TcpDebugOptions | undefined {
    const port = env.MATLAB_LS_DAP_PORT
    if (!stdio || port === undefined) return
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
        throw new Error('Set MATLAB_LS_DAP_PORT to a TCP port (1–65535).')
    }
    const token = env.MATLAB_LS_DAP_TOKEN
    if (token === undefined || !/^[a-zA-Z0-9_-]{32,128}$/.test(token)) {
        throw new Error('Set MATLAB_LS_DAP_TOKEN to a random 32–128 character URL-safe token.')
    }
    return { port: Number(port), token }
}

type State = 'new' | 'initialized' | 'attached' | 'configured' | 'terminating' | 'closing'
interface RequestTarget {
    run?: RunFileExecutionToken
    pause?: number
}

interface BreakpointCleanup {
    generation: number
    run: (signal: AbortSignal) => Promise<void>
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
    private cleanupSignal?: AbortSignal
    private restoring = false
    private resumePausedExecution = false
    private pause?: number
    private requiredPause?: number
    private nextFrameId = 1
    private readonly frames = new Map<number, number>()
    private readonly adapter: SocketAdaptor
    private readonly breakpoints: TcpBreakpoints
    private readonly input = new BoundedDapInput()

    constructor (
        private readonly socket: Socket,
        services: DebugServices,
        private readonly server: TcpDebugServer,
        private readonly generation: number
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
            if (this.ended && this.cleanupSignal === undefined) throw new Error('The debug adapter disconnected.')
            this.server.checkBreakpointPrompt()
        })

        this.setupTimer = setTimeout(() => this.close(), attachTimeout)
        this.on('error', () => this.close())
        this.onDidSendMessage(() => {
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
        if (this.cleanupSignal !== undefined) {
            this.cleanupSignal.throwIfAborted()
            if (!this.server.hasGeneration(this.generation)) throw new Error('The MATLAB connection ended.')
            this.server.checkBreakpointPrompt()
            return
        }
        if (!(this.server.isCurrent(this, this.generation) ||
            (this.restoring && this.server.isRecovering(this, this.generation))) ||
            (this.requiredPause !== undefined && this.requiredPause !== this.server.pause)) {
            throw new Error('The MATLAB connection or pause has ended.')
        }
    }

    private command<T> (run: () => T): T {
        this.checkTarget()
        if (this.ended && this.cleanupSignal === undefined && !this.restoring) throw new Error('The debug adapter disconnected.')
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

    protected dispatchRequest (request: DebugProtocol.Request): void {
        if (this.ended) return
        if (!Number.isSafeInteger(request.seq) || typeof request.command !== 'string') {
            this.close()
            return
        }
        const response = new dap.Response(request)
        if (this.state === 'terminating') {
            if (request.command === 'disconnect') this.finish(response)
            else this.fail(response, 'The MATLAB connection ended.')
            return
        }
        const target: RequestTarget = { run: this.server.ownedRun(this), pause: this.pause }
        if (request.command === 'disconnect' && request.arguments?.terminateDebuggee !== true) {
            this.finish(response)
            return
        }
        if (this.configured && this.requiredPause === undefined && this.server.isRunningDebuggee() &&
            (request.command === 'terminate' || request.command === 'disconnect')) {
            try {
                this.server.interruptOwnedRun(this, target.run)
                this.finish(response)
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
                this.activeRequest = undefined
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
            case 'attach':
                if (this.state !== 'initialized') throw new Error('Initialize the DAP connection before Attach.')
                if (!this.server.authenticate(args.token)) {
                    this.fail(response, 'The MATLAB DAP attachment token is invalid.')
                    this.close()
                    return
                }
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
            case 'disconnect':
                if (args.terminateDebuggee === true && this.configured) await this.server.stopOwnedRun(this, target)
                this.finish(response)
                return
            case 'terminate':
                if (!this.configured) throw new Error('Attach and configure the debugger before stopping.')
                await this.server.stopOwnedRun(this, target)
                this.finish(response)
                return
        }

        if (this.state !== 'attached' && !this.configured) throw new Error('Attach the debugger first.')
        this.checkTarget()
        switch (request.command) {
            case 'setBreakpoints':
                response.body = { breakpoints: await this.server.updateBreakpoints(async () => await this.breakpoints.set(args)) }
                this.reply(response)
                return
            case 'configurationDone':
                if (this.configured) throw new Error('The debugger is already configured.')
                this.state = 'configured'
                clearTimeout(this.setupTimer)
                this.reply(response)
                this.server.replayPause(this, this.resumePausedExecution)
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
                this.server.requireOwnedRun(this, target.run)
                const handlers = {
                    continue: this.adapter.continueRequest,
                    next: this.adapter.nextRequest,
                    stepIn: this.adapter.stepInRequest,
                    stepOut: this.adapter.stepOutRequest
                }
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

    private finish (response: DebugProtocol.Response): void {
        if (this.ended || response.seq !== 0) return
        this.reply(response)
        if (this.configured && response.command === 'terminate') this.sendEvent(new dap.TerminatedEvent())
        this.close()
    }

    stopped (pause: number): void {
        if (!this.configured || this.pause === pause) return
        this.pause = pause
        this.frames.clear()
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
        const wasAttached = this.state === 'attached' || this.configured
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
        const cleanup = (): void => {
            if (wasAttached && this.breakpoints.hasOwnedBreakpoints) {
                this.server.deferBreakpointCleanup({
                    generation: this.generation,
                    run: async signal => {
                        this.cleanupSignal = signal
                        try {
                            await this.breakpoints.clear()
                        } finally {
                            this.cleanupSignal = undefined
                        }
                    }
                })
            }
        }
        // stackTrace only reads the paused stack. Late results are dropped, so a missing
        // reply can neither occupy the client slot nor delay breakpoint cleanup.
        const needsDrain = this.activeRequest !== undefined &&
            ['setBreakpoints', 'variables', 'continue', 'next', 'stepIn', 'stepOut', 'terminate', 'disconnect'].includes(this.activeRequest)
        if (needsDrain) this.server.recover(this, this.generation, this.queue, cleanup)
        this.server.release(this)
        if (!needsDrain) cleanup()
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
    private stopped?: number
    private idle = false
    private prompt?: PromptState
    private readonly deferredCleanup: BreakpointCleanup[] = []
    private cleanupTask?: { settled: Promise<void>, abort: AbortController }
    private candidate?: { token: RunFileExecutionToken, owner: TcpDebugSession }
    private run?: { token: RunFileExecutionToken, owner: TcpDebugSession }
    private readonly removeRunListener: () => void
    private disposed = false

    constructor (
        options: TcpDebugOptions,
        readonly mvm: Target,
        private readonly services: DebugServices,
        readonly runFile: RunFile,
        readonly log: (message: string) => void
    ) {
        this.token = Buffer.from(options.token)
        mvm.on(IMVM.Events.stateChange, this.onMatlabState)
        mvm.on(IMVM.Events.promptChange, this.onPrompt)
        services.on(DebugServices.Events.DBStop, this.onStop)
        services.on(DebugServices.Events.DBCont, this.onContinue)
        services.on(DebugServices.Events.DBExit, this.onExit)
        this.removeRunListener = runFile.onRunFileExecution({
            accepted: token => {
                if (this.session?.configured === true) this.candidate = { token, owner: this.session }
            },
            submitted: token => {
                this.idle = false
                const candidate = this.candidate
                this.candidate = undefined
                if (candidate?.token === token && candidate.owner === this.session && candidate.owner.configured) this.run = candidate
            },
            settled: token => {
                if (this.candidate?.token === token) this.candidate = undefined
                if (this.run?.token === token) this.run = undefined
            }
        })
        this.listener.on('error', (error: NodeJS.ErrnoException) => this.log(`MATLAB DAP could not listen on ${host}:${options.port}: ${error.code ?? 'TCP error'}.`))
        this.listener.listen(options.port, host, () => {
            const address = this.listener.address()
            if (address !== null && typeof address !== 'string') this.log(`MATLAB DAP listening on ${host}:${address.port}.`)
        }).unref()
    }

    private readonly token: Buffer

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
            socket.destroy()
            return
        }
        this.session = new TcpDebugSession(socket, this.services, this, this.generation)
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

    recover (session: TcpDebugSession, generation: number, work: Promise<void>, cleanup: () => void): void {
        if (!this.hasGeneration(generation) || this.recovering !== undefined) return
        this.recovering = session
        void work.then(() => {
            if (!this.isRecovering(session, generation)) return
            this.recovering = undefined
            cleanup()
            this.startBreakpointCleanup()
        })
    }

    release (session: TcpDebugSession): void {
        if (this.session === session) this.session = undefined
        this.terminatingSessions.delete(session)
    }

    private get canEditBreakpoints (): boolean {
        return this.idle || this.stopped !== undefined
    }

    checkBreakpointPrompt (): void {
        if (!this.canEditBreakpoints) throw new Error('Wait for MATLAB to become idle or pause before editing breakpoints.')
    }

    async updateBreakpoints<T> (run: () => Promise<T>): Promise<T> {
        this.checkBreakpointPrompt()
        while (this.cleanupTask !== undefined) {
            await this.cleanupTask.settled
            this.checkBreakpointPrompt()
        }
        const signal = this.matlabLifetime.signal
        return await this.runFile.trackCommand(async () => await new Promise<T>((resolve, reject) => {
            const cancel = (): void => reject(signal.reason)
            signal.addEventListener('abort', cancel, { once: true })
            void run().then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
        }), false)
    }

    deferBreakpointCleanup (cleanup: BreakpointCleanup): void {
        if (!this.hasGeneration(cleanup.generation)) return
        this.deferredCleanup.push(cleanup)
        this.startBreakpointCleanup()
    }

    private startBreakpointCleanup (): void {
        if (!this.canEditBreakpoints || this.cleanupTask !== undefined || this.hasPendingRecovery) return
        const cleanup = this.deferredCleanup.shift()
        if (cleanup === undefined || !this.hasGeneration(cleanup.generation)) return
        const abort = new AbortController()
        const timer = setTimeout(() => abort.abort(new Error('Breakpoint cleanup did not complete in time.')), requestTimeout)
        const work = Promise.resolve().then(async () => {
            await this.runFile.trackCommand(async () => await Promise.race([
                new Promise<never>((_resolve, reject) => {
                    if (abort.signal.aborted) reject(abort.signal.reason)
                    else abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true })
                }),
                cleanup.run(abort.signal)
            ]), false)
        })
        const settled = work.catch(() => {
            if (!this.hasGeneration(cleanup.generation)) return
            if (this.canEditBreakpoints || abort.signal.aborted) this.log('Could not confirm removal of MATLAB DAP breakpoints.')
            else this.deferredCleanup.unshift(cleanup)
        }).finally(() => {
            clearTimeout(timer)
            if (this.cleanupTask?.abort !== abort) return
            this.cleanupTask = undefined
            this.startBreakpointCleanup()
        })
        this.cleanupTask = { settled, abort }
    }

    replayPause (session: TcpDebugSession, adopt: boolean): void {
        if (this.stopped === undefined) return
        const run = this.run
        if (adopt && run?.owner.closed === true && this.runFile.canStopRunFile(run.token)) run.owner = session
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

    isRunningDebuggee (): boolean {
        return !this.idle && this.stopped === undefined && this.prompt !== PromptState.DEBUG
    }

    interruptOwnedRun (session: TcpDebugSession, token?: RunFileExecutionToken): void {
        if (token === undefined || this.ownedRun(session) !== token || !this.mvm.isReady()) return
        if (!this.isRunningDebuggee() || !this.runFile.interruptRunFile(token)) {
            throw new Error('MATLAB could not confirm the Run File execution is interruptible. Try Stop again after the next debug prompt update.')
        }
    }

    async stopOwnedRun (session: TcpDebugSession, target: RequestTarget): Promise<void> {
        const token = target.run
        if (token === undefined || this.ownedRun(session) !== token || !this.mvm.isReady()) return
        if (target.pause !== this.stopped) throw new Error('The MATLAB pause has changed since Stop was requested.')
        if (this.stopped === undefined) {
            this.interruptOwnedRun(session, token)
        } else {
            if (!this.runFile.claimRunFileStop(token)) throw new Error('The paused MATLAB execution could not be stopped.')
            const result: unknown = await this.mvm.eval("if system_dependent('IsDebugMode')==1, dbquit; end")
            if (typeof result === 'object' && result !== null && 'error' in result) {
                this.runFile.releaseRunFileStop(token)
                throw new Error('MATLAB rejected the request to stop debugging.')
            }
        }
    }

    private readonly onStop = (): void => {
        if (!this.mvm.isReady() || this.stopped !== undefined) return
        this.idle = false
        this.stopped = ++this.pauseSequence
        this.startBreakpointCleanup()
        this.session?.stopped(this.stopped)
    }

    private readonly onContinue = (): void => {
        this.stopped = undefined
        this.session?.continued()
    }

    private readonly onExit = (debuggerStillActive: boolean): void => {
        if (debuggerStillActive) {
            this.stopped = undefined
            this.onStop()
        } else this.onContinue()
    }

    private readonly onPrompt = (state: PromptState, idle: boolean): void => {
        this.prompt = state
        this.idle = state === PromptState.READY && idle
        if (this.idle) {
            this.run = undefined
            this.onContinue()
            this.startBreakpointCleanup()
        }
    }

    private readonly onMatlabState = (state: MatlabMVMConnectionState): void => {
        if (state !== MatlabMVMConnectionState.DISCONNECTED) return
        this.generation++
        this.recovering = undefined
        this.matlabLifetime.abort(new Error('The MATLAB connection ended.'))
        this.matlabLifetime = new AbortController()
        this.stopped = undefined
        this.idle = false
        this.prompt = undefined
        this.candidate = undefined
        this.run = undefined
        this.deferredCleanup.length = 0
        this.cleanupTask?.abort.abort()
        this.cleanupTask = undefined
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
        this.recovering = undefined
        this.matlabLifetime.abort(new Error('The MATLAB DAP server closed.'))
        this.deferredCleanup.length = 0
        this.cleanupTask?.abort.abort()
        this.removeRunListener()
        this.mvm.off(IMVM.Events.stateChange, this.onMatlabState)
        this.mvm.off(IMVM.Events.promptChange, this.onPrompt)
        this.services.off(DebugServices.Events.DBStop, this.onStop)
        this.services.off(DebugServices.Events.DBCont, this.onContinue)
        this.services.off(DebugServices.Events.DBExit, this.onExit)
        this.session?.lostMatlab(false)
        for (const session of this.terminatingSessions) session.close()
        this.listener.close()
    }
}
