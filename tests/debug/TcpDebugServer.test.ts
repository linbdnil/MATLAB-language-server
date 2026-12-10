import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createConnection, Socket } from 'node:net'
import path from 'node:path'
import * as dap from '@vscode/debugadapter'
import { DebugProtocol } from '@vscode/debugprotocol'
import { DebugServices } from '../../src/debug/DebugServices'
import TcpDebugServer, { readTcpDebugOptions } from '../../src/debug/TcpDebugServer'
import { IMVM, MatlabMVMConnectionState, PromptState } from '../../src/mvm/impl/MVM'
import type { RunFileExecutionToken } from '../../src/providers/lspCommands/ExecutionCodeActionProvider'
import { createResolvablePromise } from '../../src/utils/PromiseUtils'

const token = 'a'.repeat(32)

class Matlab extends EventEmitter {
    ready = true
    frame = 1
    evals: string[] = []
    failQuit = false
    quitWait?: Promise<void>
    variablesWait?: Promise<void>
    stackWait?: Promise<void>
    breakpointStatus = [] as Array<{ file: string, line: number, expression: string, anonymous: number }>

    isReady (): boolean { return this.ready }
    getMatlabRelease (): string { return 'R2026b' }
    async eval (command: string): Promise<unknown> {
        this.evals.push(command)
        if (command.includes('dbquit')) {
            this.emit('quit-requested')
            await this.quitWait
            if (this.failQuit) return { error: { msg: 'Test rejection' } }
        }
    }

    async feval (name: string, nargout: number, args: unknown[]): Promise<{ result: unknown[] }> {
        switch (name) {
            case 'dbstack':
                if (nargout === 1) {
                    this.emit('read-stack')
                    await this.stackWait
                }
                return { result: nargout === 2
                    ? [[], this.frame]
                    : [{ mwtype: 'struct', mwsize: [2, 1], mwdata: {
                        name: ['inner', 'outer'], file: ['fixture.m', 'fixture.m'], line: [9, 4]
                    } }] }
            case 'dbup': this.frame++; return { result: [] }
            case 'dbdown': this.frame--; return { result: [] }
            case 'matlab.internal.datatoolsservices.getWorkspaceDisplay':
                this.emit('read-variables')
                await this.variablesWait
                return { result: [{ mwsize: [1, 1], mwdata: {
                    Name: ['x'], Class: ['double'], Size: ['1×1'], Value: [String(this.frame)], IsSummary: [false]
                } }] }
            case 'builtin': return { result: [args[1]] }
            case 'evalin': return { result: [JSON.stringify(this.breakpointStatus)] }
            default: throw new Error(`Unexpected MATLAB function ${name}.`)
        }
    }

    async setBreakpoint (file: string, line: number, expression: string): Promise<void> {
        this.breakpointStatus.push({ file, line, expression, anonymous: 0 })
    }

    async clearBreakpoint (_file: string, line: number): Promise<void> {
        this.breakpointStatus = this.breakpointStatus.filter(entry => entry.line !== line)
        this.emit('clear-breakpoint')
    }
    pauseInDebugger (): void {}
    interrupt (): void { throw new Error('Stop must use the Run File token.') }
    unpause (): void {}

    stop (): void { this.emit('EnterDebuggerEvent', { DebugNestLevel: 1, Filespec: 'fixture.m', LineNumber: 9 }) }
    continue (): void { this.emit('ContinueExecutionEvent', {}) }
}

class Runs {
    listener?: {
        accepted?: (token: RunFileExecutionToken) => void
        submitted: (token: RunFileExecutionToken) => void
        settled: (token: RunFileExecutionToken) => void
    }
    active?: RunFileExecutionToken
    claimed = false
    interrupted = 0

    onRunFileExecution (listener: Runs['listener']): () => void {
        this.listener = listener
        return () => { this.listener = undefined }
    }

    async trackCommand<T> (run: () => Promise<T>): Promise<T> { return await run() }
    canStopRunFile (token: RunFileExecutionToken): boolean { return !this.claimed && this.active === token }
    claimRunFileStop (token: RunFileExecutionToken): boolean {
        if (!this.canStopRunFile(token)) return false
        this.claimed = true
        return true
    }

    releaseRunFileStop (token: RunFileExecutionToken): void {
        if (this.active === token) this.claimed = false
    }

    interruptRunFile (token: RunFileExecutionToken): boolean {
        if (!this.claimRunFileStop(token)) return false
        this.interrupted++
        return true
    }

    submit (): RunFileExecutionToken {
        const token = Symbol()
        this.listener?.accepted?.(token)
        this.active = token
        this.claimed = false
        this.listener?.submitted(token)
        return token
    }

    settle (token: RunFileExecutionToken): void {
        if (this.active === token) this.active = undefined
        this.listener?.settled(token)
    }
}

class Client extends dap.DebugSession {
    readonly received: DebugProtocol.Event[] = []

    constructor (readonly socket: Socket, readonly peer: Socket) {
        super()
        this.setRunAsServer(true)
        this.start(socket, socket)
    }

    handleMessage (message: DebugProtocol.ProtocolMessage): void {
        if (message.type === 'event') {
            this.received.push(message as DebugProtocol.Event)
            this.emit('dap-event')
        }
        super.handleMessage(message)
    }

    request (command: string, args?: object): Promise<DebugProtocol.Response> {
        return new Promise(resolve => this.sendRequest(command, args, 1000, resolve))
    }

    async event (name: string, count = 1): Promise<DebugProtocol.Event> {
        const signal = AbortSignal.timeout(1000)
        for (;;) {
            const event = this.received.filter(event => event.event === name)[count - 1]
            if (event) return event
            await once(this, 'dap-event', { signal })
        }
    }

    async attach (configure = true, resumePausedExecution = false): Promise<void> {
        const initialize = await this.request('initialize', { adapterID: 'MATLAB', pathFormat: 'path' })
        assert.equal(initialize.success, true)
        assert.equal(initialize.body.supportsConfigurationDoneRequest, true)
        assert.equal((await this.request('attach', { token, resumePausedExecution })).success, true)
        await this.event('initialized')
        if (configure) assert.equal((await this.request('configurationDone')).success, true)
    }
}

describe('Standalone TCP DAP', () => {
    let matlab: Matlab
    let runs: Runs
    let server: TcpDebugServer
    let port: number
    let clients: Socket[]

    async function connect (): Promise<Client> {
        const peer = once(server['listener'], 'connection')
        const socket = createConnection(port, '127.0.0.1')
        clients.push(socket)
        await once(socket, 'connect')
        return new Client(socket, (await peer)[0] as Socket)
    }

    beforeEach(async () => {
        matlab = new Matlab()
        runs = new Runs()
        clients = []
        port = await new Promise(resolve => {
            const mvm = matlab as unknown as IMVM & { isReady: () => boolean }
            server = new TcpDebugServer({ port: 0, token }, mvm, new DebugServices(mvm), runs, line => {
                const port = line.match(/listening on 127\.0\.0\.1:(\d+)/)?.[1]
                if (port !== undefined) resolve(Number(port))
            })
        })
        matlab.emit(IMVM.Events.promptChange, PromptState.READY, true)
    })

    afterEach(() => {
        for (const socket of clients) socket.destroy()
        server.dispose()
    })

    it('requires explicit stdio opt-in and an attachment token', async () => {
        assert.equal(readTcpDebugOptions({}, true), undefined)
        assert.equal(readTcpDebugOptions({ MATLAB_LS_DAP_PORT: '1234' }, false), undefined)
        assert.throws(() => readTcpDebugOptions({ MATLAB_LS_DAP_PORT: '1234' }, true), /MATLAB_LS_DAP_TOKEN/)
        const client = await connect()
        assert.equal((await client.request('initialize', { adapterID: 'MATLAB' })).success, true)
        const closed = once(client.socket, 'close')
        assert.equal((await client.request('attach', { token: 'wrong' })).success, false)
        await closed
    })

    it('rejects another client until the active socket is detached', async () => {
        const owner = await connect()
        await owner.attach()
        const other = createConnection(port, '127.0.0.1')
        clients.push(other)
        const closed = once(other, 'close')
        other.on('error', () => {})
        await closed.catch(() => {})
        assert.equal((await owner.request('threads')).body.threads[0].id, 0)
        const detached = once(owner.socket, 'close')
        assert.equal((await owner.request('disconnect', { terminateDebuggee: false })).success, true)
        await detached
        const replacement = await connect()
        await replacement.attach()
    })

    it('reuses one session for two runs, with one stop per pause and fresh frame IDs', async () => {
        const client = await connect()
        await client.attach()
        let previousFrame: number | undefined
        for (const n of [1, 2]) {
            const run = runs.submit()
            matlab.stop()
            matlab.stop()
            assert.equal((await client.event('stopped', n)).body.threadId, 0)
            if (previousFrame !== undefined) assert.equal((await client.request('scopes', { frameId: previousFrame })).success, false)
            const stack = await client.request('stackTrace', { threadId: 0 })
            assert.equal(stack.success, true, stack.message)
            const frame = stack.body.stackFrames[1].id as number
            assert.notEqual(frame, previousFrame)
            const scope = await client.request('scopes', { frameId: frame })
            assert.equal(scope.success, true, scope.message)
            const variables = await client.request('variables', { variablesReference: scope.body.scopes[0].variablesReference })
            assert.equal(variables.success, true, variables.message)
            assert.equal(variables.body.variables[0].value, '2')
            assert.equal(matlab.frame, 1)
            previousFrame = frame
            const command = n === 1 ? 'next' : 'continue'
            assert.equal((await client.request(command, { threadId: 0 })).success, true)
            matlab.continue()
            runs.settle(run)
            matlab.emit('ExitDebuggerEvent', { DebugNestLevel: 2, IsDebuggerActive: false })
            await client.event('continued', n)
        }
        assert.equal(client.received.filter(event => event.event === 'stopped').length, 2)
        assert.ok(client.received.every(event => !['exited', 'terminated'].includes(event.event)))
        assert.deepEqual(matlab.evals, ["if system_dependent('IsDebugMode')==1, dbstep; end", "if system_dependent('IsDebugMode')==1, dbcont; end"])
    })

    it('keeps a paused Run File on Detach and replays the stop once to a new attachment', async () => {
        const original = await connect()
        await original.attach()
        runs.submit()
        matlab.stop()
        await original.event('stopped')
        const detached = once(original.socket, 'close')
        assert.equal((await original.request('disconnect', { terminateDebuggee: false })).success, true)
        await detached
        assert.deepEqual(matlab.evals, [])
        const replacement = await connect()
        await replacement.attach(false, true)
        assert.ok(replacement.received.every(event => event.event !== 'stopped'))
        assert.equal((await replacement.request('configurationDone')).success, true)
        await replacement.event('stopped')
        assert.equal((await replacement.request('terminate')).success, true)
        await replacement.event('terminated')
        assert.deepEqual(matlab.evals, ["if system_dependent('IsDebugMode')==1, dbquit; end"])
    })

    it('releases a dropped client while preserving its paused Run File', async () => {
        const original = await connect()
        await original.attach()
        const run = runs.submit()
        matlab.stop()
        await original.event('stopped')
        const dropped = once(original.peer, 'close')
        original.socket.destroy()
        await dropped
        assert.equal(runs.active, run)
        assert.deepEqual(matlab.evals, [])
        const replacement = await connect()
        await replacement.attach(true, true)
        await replacement.event('stopped')
        assert.equal((await replacement.request('continue', { threadId: 0 })).success, true)
    })

    it('uses the owned execution token for running Stop and rejects late control after READY', async () => {
        const original = await connect()
        await original.attach()
        runs.submit()
        const stopped = once(original.socket, 'close')
        assert.equal((await original.request('terminate')).success, true)
        await stopped
        assert.equal(runs.interrupted, 1)
        const replacement = await connect()
        await replacement.attach()
        const run = runs.submit()
        matlab.stop()
        await replacement.event('stopped')
        runs.settle(run)
        matlab.emit(IMVM.Events.promptChange, PromptState.READY, true)
        await replacement.event('continued')
        assert.equal((await replacement.request('terminate')).success, true)
        assert.equal(runs.interrupted, 1)
        assert.deepEqual(matlab.evals, [])
    })

    it('lets the old client acknowledge MATLAB loss while a fresh generation attaches', async () => {
        const original = await connect()
        await original.attach()
        matlab.stop()
        await original.event('stopped')
        const pending = createResolvablePromise<void>()
        matlab.stackWait = pending
        const reading = once(matlab, 'read-stack')
        const stack = original.request('stackTrace', { threadId: 0 })
        await reading
        const ended = once(original.socket, 'close')
        matlab.ready = false
        matlab.emit(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        matlab.emit(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        await original.event('terminated')
        assert.equal((await stack).success, false)
        assert.equal(original.received.filter(event => event.event === 'terminated').length, 1)
        const stale = await original.request('threads')
        assert.equal(stale.success, false)
        assert.match(stale.message ?? '', /MATLAB connection ended/)
        matlab.ready = true
        const replacement = await connect()
        await replacement.attach()
        runs.submit()
        assert.equal((await original.request('disconnect', { terminateDebuggee: true })).success, true)
        await ended
        pending.resolve()
        assert.equal(runs.interrupted, 0)
        assert.deepEqual(matlab.evals, [])
        assert.equal((await replacement.request('threads')).success, true)
    })

    it('closes the old socket when a client does not acknowledge MATLAB loss', async function () {
        this.timeout(4000)
        const client = await connect()
        await client.attach()
        const ended = once(client.socket, 'close')
        matlab.ready = false
        matlab.emit(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        await client.event('terminated')
        await ended
    })

    it('does not let a late paused Stop cut off the MATLAB loss handshake', async () => {
        const client = await connect()
        await client.attach()
        runs.submit()
        matlab.stop()
        await client.event('stopped')
        const pending = createResolvablePromise<void>()
        matlab.quitWait = pending
        const submitted = once(matlab, 'quit-requested')
        const stop = client.request('terminate')
        await submitted
        const ended = once(client.socket, 'close')
        matlab.ready = false
        matlab.emit(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        await client.event('terminated')
        assert.equal((await stop).success, false)
        pending.resolve()
        await new Promise<void>(resolve => setImmediate(resolve))
        assert.equal((await client.request('disconnect')).success, true)
        await ended
        assert.equal(client.received.filter(event => event.event === 'terminated').length, 1)
    })

    it('does not grant a queued Continue control of a later pause', async () => {
        const client = await connect()
        await client.attach()
        runs.submit()
        matlab.stop()
        await client.event('stopped')
        const { body } = await client.request('stackTrace', { threadId: 0 })
        const frameId = body.stackFrames[0].id as number
        const reading = once(matlab, 'read-variables')
        const work = createResolvablePromise<void>()
        matlab.variablesWait = work
        const variables = client.request('variables', { variablesReference: frameId })
        await reading
        const received = once(client.peer, 'data')
        const continued = client.request('continue', { threadId: 0 })
        await received
        matlab.continue()
        matlab.stop()
        await client.event('stopped', 2)
        work.resolve()
        assert.equal((await variables).success, false)
        const attempt = await continued
        assert.equal(attempt.success, false)
        assert.match(attempt.message ?? '', /pause is no longer available/)
        assert.deepEqual(matlab.evals, [])
        assert.equal((await client.request('continue', { threadId: 0 })).success, true)
    })

    it('retains Continue and retry after MATLAB explicitly rejects a paused Stop', async () => {
        const client = await connect()
        await client.attach()
        runs.submit()
        matlab.stop()
        await client.event('stopped')
        matlab.failQuit = true
        assert.equal((await client.request('terminate')).success, false)
        assert.equal((await client.request('continue', { threadId: 0 })).success, true)
        matlab.continue()
        matlab.stop()
        await client.event('stopped', 2)
        matlab.failQuit = false
        assert.equal((await client.request('terminate')).success, true)
        await client.event('terminated')
        assert.deepEqual(matlab.evals.map(command => command.match(/, (.*); end/)?.[1]), ['dbquit', 'dbcont', 'dbquit'])
    })

    it('keeps the attachment when Stop lands between DBCont and the running prompt', async () => {
        const client = await connect()
        await client.attach()
        runs.submit()
        matlab.stop()
        matlab.emit(IMVM.Events.promptChange, PromptState.DEBUG, true)
        await client.event('stopped')
        matlab.continue()
        await client.event('continued')
        const response = await client.request('terminate')
        assert.equal(response.success, false)
        assert.match(response.message ?? '', /interruptible/)
        assert.equal(runs.interrupted, 0)
        matlab.emit(IMVM.Events.promptChange, PromptState.BUSY, false)
        assert.equal((await client.request('terminate')).success, true)
        assert.equal(runs.interrupted, 1)
    })

    it('reattaches even when a detached stackTrace never returns', async () => {
        const client = await connect()
        await client.attach()
        const run = runs.submit()
        matlab.stop()
        await client.event('stopped')
        const pending = createResolvablePromise<void>()
        matlab.stackWait = pending
        const reading = once(matlab, 'read-stack')
        const stack = client.request('stackTrace', { threadId: 0 })
        await reading
        const closed = once(client.socket, 'close')
        assert.equal((await client.request('disconnect')).success, true)
        assert.equal((await stack).success, false)
        await closed
        const replacement = await connect()
        await replacement.attach(false, true)
        assert.equal((await replacement.request('configurationDone')).success, true)
        await replacement.event('stopped')
        assert.equal((await replacement.request('threads')).success, true)
        pending.resolve()
        assert.equal((await replacement.request('continue', { threadId: 0 })).success, true)
        runs.settle(run)
    })

    it('explains how to recover an attachment with an unresolved workspace change', async () => {
        const client = await connect()
        await client.attach()
        runs.submit()
        matlab.stop()
        await client.event('stopped')
        const stack = await client.request('stackTrace', { threadId: 0 })
        const pending = createResolvablePromise<void>()
        matlab.variablesWait = pending
        const reading = once(matlab, 'read-variables')
        const variables = client.request('variables', { variablesReference: stack.body.stackFrames[1].id as number })
        await reading
        assert.equal(matlab.frame, 2)
        const closed = once(client.socket, 'close')
        assert.equal((await client.request('disconnect')).success, true)
        assert.equal((await variables).success, false)
        await closed
        const blocked = await connect()
        assert.equal((await blocked.request('initialize', { adapterID: 'MATLAB' })).success, true)
        const blockedClosed = once(blocked.socket, 'close')
        const attach = await blocked.request('attach', { token, resumePausedExecution: true })
        assert.equal(attach.success, false)
        assert.match(attach.message ?? '', /reconnect MATLAB/)
        await blockedClosed
        pending.resolve()
        await new Promise<void>(resolve => setImmediate(resolve))
        const replacement = await connect()
        await replacement.attach()
        assert.equal(matlab.frame, 1)
    })

    it('opens a new attachment while waiting for a safe breakpoint cleanup prompt', async () => {
        const client = await connect()
        await client.attach()
        const source = { path: path.resolve('fixture.m') }
        const { body } = await client.request('setBreakpoints', { source, sourceModified: true, breakpoints: [{ line: 4 }] })
        assert.equal(body.breakpoints[0].verified, true)
        runs.submit()
        matlab.emit(IMVM.Events.promptChange, PromptState.BUSY, false)
        const detached = once(client.socket, 'close')
        assert.equal((await client.request('disconnect')).success, true)
        await detached
        const replacement = await connect()
        await replacement.attach()
        assert.equal(matlab.breakpointStatus.length, 1)
        const cleaned = once(matlab, 'clear-breakpoint')
        matlab.emit(IMVM.Events.promptChange, PromptState.READY, true)
        await cleaned
        assert.equal(matlab.breakpointStatus.length, 0)
        assert.equal((await replacement.request('threads')).success, true)
    })

    it('rejects an oversized DAP frame before allocating its advertised body', async () => {
        const client = await connect()
        const closed = once(client.socket, 'close')
        client.socket.write('Content-Length: 16777216\r\n\r\n')
        await closed
        const replacement = await connect()
        await replacement.attach()
    })
})
