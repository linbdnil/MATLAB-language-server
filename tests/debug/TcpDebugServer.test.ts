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
    rejectQuit = false
    quitWait?: Promise<void>
    variablesWait?: Promise<void>
    stackWait?: Promise<void>
    emptyStack = false
    breakpointWait?: Promise<void>
    breakpointStatus = [] as Array<{ file: string, line: number, expression: string, anonymous: number }>

    isReady (): boolean { return this.ready }
    getMatlabRelease (): string { return 'R2026b' }
    async eval (command: string): Promise<unknown> {
        this.evals.push(command)
        if (command.includes('dbquit')) {
            this.emit('quit-requested')
            await this.quitWait
            if (this.rejectQuit) throw new Error('Transport did not confirm the request')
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
                    : this.emptyStack
                        ? [] : [{ mwtype: 'struct', mwsize: [2, 1], mwdata: {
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

    async setBreakpoint (file: string, line: number, expression = ''): Promise<void> {
        this.emit('set-breakpoint')
        await this.breakpointWait
        this.breakpointStatus.push({ file, line, expression, anonymous: 0 })
    }

    async clearBreakpoint (file: string, line: number, _condition?: string, anonymous = 0): Promise<void> {
        this.breakpointStatus = this.breakpointStatus.filter(point =>
            !(point.file === file && point.line === line && point.anonymous === anonymous))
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
    let logs: string[]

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
        logs = []
        port = await new Promise(resolve => {
            const mvm = matlab as unknown as IMVM & { isReady: () => boolean }
            server = new TcpDebugServer({ port: 0, token, trace: true }, mvm, new DebugServices(mvm), runs, line => {
                logs.push(line)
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

    it('sends the Continue response before an already observed pause', async () => {
        const client = await connect()
        await client.attach()
        runs.submit()
        matlab.stop()
        await client.event('stopped')
        const evalCommand = matlab.eval.bind(matlab)
        matlab.eval = async command => {
            const result = await evalCommand(command)
            matlab.continue()
            matlab.stop()
            return result
        }

        const response = await client.request('continue', { threadId: 0 })
        const continued = await client.event('continued')
        const stopped = await client.event('stopped', 2)
        assert.equal(response.success, true)
        assert.ok(continued.seq < response.seq && response.seq < stopped.seq)
        const wire = logs.filter(line => /tx dapSeq=\d+ (event command=continued|event command=stopped|response command=continue)/.test(line))
        assert.deepEqual(wire.slice(-3).map(line => Number(line.match(/dapSeq=(\d+)/)?.[1])),
            [continued.seq, response.seq, stopped.seq])
        const orders = wire.map(line => Number(line.match(/order=(\d+)/)?.[1]))
        assert.ok(orders.every((order, index) => index === 0 || order > orders[index - 1]))
        assert.match(wire[wire.length - 1], /session=1 pause=2 .*event command=stopped/)
        assert.ok(logs.some(line => line.includes('source=DBCont leave pause=1')))
        assert.ok(logs.every(line => !line.includes(token)))
    })

    it('does not send a deferred pause that ends before Continue responds', async () => {
        const client = await connect()
        await client.attach()
        const run = runs.submit()
        matlab.stop()
        await client.event('stopped')
        matlab.eval = async () => {
            matlab.continue()
            matlab.stop()
            matlab.continue()
            runs.settle(run)
            matlab.emit(IMVM.Events.promptChange, PromptState.READY, true)
        }

        assert.equal((await client.request('continue', { threadId: 0 })).success, true)
        assert.equal((await client.request('threads')).success, true)
        assert.equal(client.received.filter(event => event.event === 'stopped').length, 1)
        assert.ok(client.received.every(event => event.event !== 'terminated'))
    })

    it('publishes a still-valid pause after a failed Continue response', async () => {
        const client = await connect()
        await client.attach()
        runs.submit()
        matlab.stop()
        await client.event('stopped')
        matlab.eval = async () => {
            matlab.continue()
            matlab.stop()
            return { error: { msg: 'Test rejection' } }
        }

        const response = await client.request('continue', { threadId: 0 })
        assert.equal(response.success, false)
        assert.ok(response.seq < (await client.event('stopped', 2)).seq)
        assert.equal((await client.request('stackTrace', { threadId: 0 })).success, true)
    })

    it('initializes an existing MATLAB pause before Attach configures breakpoints', async () => {
        matlab.emit(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        const pending = createResolvablePromise<void>()
        matlab.stackWait = pending
        const probe = once(matlab, 'read-stack')
        matlab.emit(IMVM.Events.promptChange, PromptState.DEBUG, true)
        await probe

        const client = await connect()
        assert.equal((await client.request('initialize', { adapterID: 'MATLAB' })).success, true)
        const requestedAttach = once(client.peer, 'data')
        const attaching = client.request('attach', { token, resumePausedExecution: true })
        await requestedAttach
        assert.equal(server.pause, undefined)
        assert.deepEqual(matlab.evals, [])
        pending.resolve()
        assert.equal((await attaching).success, true)
        await client.event('initialized')

        const source = { path: path.resolve('fixture.m') }
        assert.equal((await client.request('setBreakpoints', { source, breakpoints: [] })).success, true)
        assert.equal((await client.request('configurationDone')).success, true)
        await client.event('stopped')
        assert.equal((await client.request('next', { threadId: 0 })).success, true)
        assert.equal((await client.request('terminate')).success, true)
        assert.deepEqual(matlab.evals.map(command => command.match(/, (.*); end/)?.[1]), ['dbstep', 'dbquit'])
    })

    it('does not invent an initial pause from an empty MATLAB stack', async () => {
        matlab.emit(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        matlab.emptyStack = true
        matlab.emit(IMVM.Events.promptChange, PromptState.DEBUG, true)
        const client = await connect()
        await client.attach(true, true)
        assert.equal(server.pause, undefined)
        assert.equal((await client.request('next', { threadId: 0 })).success, false)
        assert.deepEqual(matlab.evals, [])
    })

    for (const change of ['native stop', 'DBCont', 'READY', 'connection lost']) {
        it(`ignores an initial stack result after ${change}`, async () => {
            matlab.emit(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
            const pending = createResolvablePromise<void>()
            matlab.stackWait = pending
            const probe = once(matlab, 'read-stack')
            matlab.emit(IMVM.Events.promptChange, PromptState.DEBUG, true)
            await probe
            if (change === 'native stop') matlab.stop()
            else if (change === 'DBCont') matlab.continue()
            else if (change === 'READY') matlab.emit(IMVM.Events.promptChange, PromptState.READY, true)
            else matlab.emit(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
            const expected = server.pause
            pending.resolve()
            await new Promise<void>(resolve => setImmediate(resolve))
            assert.equal(server.pause, expected)
            assert.equal(logs.some(line => line.includes('source=initial dbstack') && line.includes('enter pause=')), false)
            assert.deepEqual(matlab.evals, [])
        })
    }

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

    it('adopts an unowned Run File pause for sequential stepping and paused Terminate', async () => {
        const run = runs.submit()
        matlab.stop()
        const client = await connect()
        await client.attach(true, true)
        await client.event('stopped')
        let stops = 1
        for (const command of ['next', 'stepIn', 'stepOut', 'continue']) {
            assert.equal((await client.request(command, { threadId: 0 })).success, true)
            matlab.continue()
            matlab.stop()
            await client.event('stopped', ++stops)
        }
        assert.equal((await client.request('terminate')).success, true)
        await client.event('terminated')
        assert.deepEqual(matlab.evals.map(command => command.match(/, (.*); end/)?.[1]),
            ['dbstep', 'dbstep in', 'dbstep out', 'dbcont', 'dbquit'])
        assert.equal(runs.active, run)
        assert.equal(runs.claimed, false)
        assert.equal(runs.interrupted, 0)
    })

    it('shows an unowned pause without granting control on ordinary Attach', async () => {
        matlab.stop()
        const client = await connect()
        await client.attach()
        await client.event('stopped')
        assert.equal((await client.request('stackTrace', { threadId: 0 })).success, true)
        assert.equal((await client.request('next', { threadId: 0 })).success, false)
        const detached = once(client.socket, 'close')
        assert.equal((await client.request('disconnect')).success, true)
        await detached
        const replacement = await connect()
        await replacement.attach(true, true)
        await replacement.event('stopped')
        assert.equal((await replacement.request('next', { threadId: 0 })).success, true)
        assert.equal(matlab.evals.length, 1)
    })

    for (const end of ['DBExit', 'READY', 'Detach']) {
        it(`revokes adopted pause control after ${end}`, async () => {
            matlab.stop()
            let client = await connect()
            await client.attach(true, true)
            await client.event('stopped')
            if (end === 'Detach') {
                const detached = once(client.socket, 'close')
                assert.equal((await client.request('disconnect')).success, true)
                await detached
                client = await connect()
                await client.attach()
                await client.event('stopped')
            } else {
                if (end === 'DBExit') matlab.emit('ExitDebuggerEvent', { DebugNestLevel: 2, IsDebuggerActive: false })
                else matlab.emit(IMVM.Events.promptChange, PromptState.READY, true)
                matlab.stop()
                await client.event('stopped', 2)
            }
            assert.equal((await client.request('next', { threadId: 0 })).success, false)
            assert.deepEqual(matlab.evals, [])
        })
    }

    it('does not grant a busy Interrupt to an adopted pause', async () => {
        runs.submit()
        matlab.stop()
        const client = await connect()
        await client.attach(true, true)
        await client.event('stopped')
        assert.equal((await client.request('continue', { threadId: 0 })).success, true)
        matlab.continue()
        matlab.emit(IMVM.Events.promptChange, PromptState.BUSY, false)
        await client.event('continued')
        assert.equal((await client.request('pause', { threadId: 0 })).success, false)
        assert.equal((await client.request('terminate')).success, true)
        await client.event('terminated')
        assert.equal(runs.interrupted, 0)
        assert.equal(matlab.evals.length, 1)
    })

    for (const kind of ['owned', 'adopted']) {
        it(`keeps an unconfirmed ${kind} Stop fenced across reconnects to the same pause`, async () => {
            const original = await connect()
            if (kind === 'owned') {
                await original.attach()
                runs.submit()
                matlab.stop()
            } else {
                matlab.stop()
                await original.attach(true, true)
            }
            await original.event('stopped')
            matlab.rejectQuit = true
            const rejected = await original.request('terminate')
            assert.match(rejected.message ?? '', /did not confirm/)
            const detached = once(original.socket, 'close')
            assert.equal((await original.request('disconnect')).success, true)
            await detached
            const replacement = await connect()
            await replacement.attach(true, true)
            await replacement.event('stopped')
            const repeated = await replacement.request('terminate')
            assert.equal(repeated.success, false)
            assert.match(repeated.message ?? '', /earlier Stop/)
            assert.equal(matlab.evals.length, 1)
        })
    }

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

    it('keeps a rejected eval claim on the original Run when the Stop outcome is unknown', async () => {
        const client = await connect()
        await client.attach()
        const run = runs.submit()
        matlab.stop()
        await client.event('stopped')
        matlab.rejectQuit = true
        const stop = await client.request('terminate')
        assert.equal(stop.success, false)
        assert.match(stop.message ?? '', /did not confirm whether Stop took effect/)
        assert.equal(runs.claimed, true)
        assert.equal(matlab.evals.length, 1)
        assert.equal((await client.request('continue', { threadId: 0 })).success, true)
        matlab.continue()
        runs.settle(run)
        runs.submit()
        matlab.stop()
        await client.event('stopped', 2)
        matlab.rejectQuit = false
        assert.equal((await client.request('terminate')).success, true)
        await client.event('terminated')
        assert.deepEqual(matlab.evals.map(command => command.match(/, (.*); end/)?.[1]), ['dbquit', 'dbcont', 'dbquit'])
    })

    for (const mode of ['paused', 'running']) {
        it(`detaches with a notice on Stop without owning the ${mode} MATLAB execution`, async () => {
            // The execution was already submitted when this client attached.
            const externalRun = runs.submit()
            const client = await connect()
            await client.attach()
            if (mode === 'paused') {
                matlab.stop()
                await client.event('stopped')
            } else matlab.emit(IMVM.Events.promptChange, PromptState.BUSY, false)

            const closed = once(client.socket, 'close')
            assert.equal((await client.request('terminate')).success, true)
            const notice = await client.event('output') as DebugProtocol.OutputEvent
            assert.match(notice.body.output, /No MATLAB Stop command was sent/)
            await client.event('terminated')
            await closed
            assert.equal(runs.active, externalRun)
            assert.equal(runs.interrupted, 0)
            assert.deepEqual(matlab.evals, [])
        })
    }

    it('detaches on an unavailable paused Stop claim and accepts a fresh Attach after MATLAB stops', async () => {
        const original = await connect()
        await original.attach()
        const run = runs.submit()
        matlab.stop()
        await original.event('stopped')
        runs.claimed = true
        const closed = once(original.socket, 'close')
        assert.equal((await original.request('terminate')).success, true)
        const notice = await original.event('output') as DebugProtocol.OutputEvent
        assert.match(notice.body.output, /No MATLAB Stop command was sent/)
        await original.event('terminated')
        await closed
        assert.deepEqual(matlab.evals, [])
        assert.equal(runs.active, run)
        runs.settle(run)
        matlab.emit(IMVM.Events.promptChange, PromptState.READY, true)
        const replacement = await connect()
        await replacement.attach()
        assert.equal((await replacement.request('threads')).success, true)
    })

    it('keeps the Run File token from Continue through the next pause', async () => {
        const client = await connect()
        await client.attach()
        runs.submit()
        matlab.stop()
        await client.event('stopped')
        assert.equal((await client.request('continue', { threadId: 0 })).success, true)
        matlab.continue()
        matlab.emit(IMVM.Events.promptChange, PromptState.BUSY, false)
        await client.event('continued')
        matlab.stop()
        await client.event('stopped', 2)
        assert.equal((await client.request('next', { threadId: 0 })).success, true)
        assert.deepEqual(matlab.evals.map(command => command.match(/, (.*); end/)?.[1]), ['dbcont', 'dbstep'])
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

    it('synchronizes paused and initial lists, and preserves breakpoints on Detach and LS disposal', async () => {
        const client = await connect()
        await client.attach()
        const source = { path: path.resolve('fixture.m') }
        const { body } = await client.request('setBreakpoints', { source, breakpoints: [{ line: 4 }] })
        assert.equal(body.breakpoints[0].verified, true)
        matlab.stop()
        const temporary = await client.request('setBreakpoints', { source, breakpoints: [{ line: 4 }, { line: 9 }] })
        assert.deepEqual(temporary.body.breakpoints.map((bp: DebugProtocol.Breakpoint) => bp.verified), [true, true])
        assert.deepEqual((await client.request('setBreakpoints', { source, breakpoints: [] })).body.breakpoints, [])
        assert.deepEqual(matlab.breakpointStatus, [])
        await client.request('setBreakpoints', { source, breakpoints: [{ line: 4 }] })
        const detached = once(client.socket, 'close')
        assert.equal((await client.request('disconnect')).success, true)
        await detached
        const replacement = await connect()
        await replacement.attach(false)
        const initial = await replacement.request('setBreakpoints', { source, breakpoints: [{ line: 4 }, { line: 10 }] })
        assert.deepEqual(initial.body.breakpoints.map((bp: DebugProtocol.Breakpoint) => bp.verified), [true, true])
        server.dispose()
        assert.deepEqual(matlab.breakpointStatus.map(point => point.line), [4, 10])
    })

    it('publishes changed verification when MATLAB removes a mapped breakpoint', async () => {
        const client = await connect()
        await client.attach()
        const source = { path: path.resolve('fixture.m') }
        const placed = await client.request('setBreakpoints', { source, breakpoints: [{ line: 4 }] })
        const id = placed.body.breakpoints[0].id
        matlab.breakpointStatus = []
        matlab.emit('DeleteAllBreakpointsEvent')
        const event = await client.event('breakpoint') as DebugProtocol.BreakpointEvent
        assert.equal(event.body.reason, 'changed')
        assert.equal(event.body.breakpoint.id, id)
        assert.equal(event.body.breakpoint.verified, false)
        const repeated = await client.request('setBreakpoints', { source, breakpoints: [{ line: 4 }] })
        assert.equal(repeated.body.breakpoints[0].verified, false)
        assert.deepEqual(matlab.breakpointStatus, [])
    })

    it('fences a pending breakpoint write after Detach until the original write settles', async () => {
        const client = await connect()
        await client.attach()
        const pending = createResolvablePromise<void>()
        matlab.breakpointWait = pending
        const source = { path: path.resolve('fixture.m') }
        const sent = once(matlab, 'set-breakpoint')
        const write = client.request('setBreakpoints', { source, breakpoints: [{ line: 4 }] })
        await sent
        const closed = once(client.socket, 'close')
        assert.ok((await client.request('disconnect')).success)
        await closed
        assert.equal((await write).success, false)
        const blocked = await connect()
        const blockedClosed = once(blocked.socket, 'close')
        assert.ok((await blocked.request('initialize', { adapterID: 'MATLAB' })).success)
        assert.equal((await blocked.request('attach', { token })).success, false)
        await blockedClosed
        pending.resolve()
        await new Promise<void>(resolve => setImmediate(resolve))
        const replacement = await connect()
        await replacement.attach()
        assert.deepEqual(matlab.breakpointStatus, [{ file: source.path, line: 4, expression: '', anonymous: 0 }])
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
