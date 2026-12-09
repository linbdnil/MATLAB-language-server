// Copyright 2026 The MathWorks, Inc.

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import sinon from 'sinon'
import { DidChangeConfigurationParams, LogMessageNotification, MessageType } from 'vscode-languageserver'
import ClientConnection, { Connection } from '../../src/ClientConnection'
import ClientCapabilitiesManager from '../../src/lifecycle/ClientCapabilitiesManager'
import { ConfigurationManager } from '../../src/lifecycle/ConfigurationManager'
import SessionOutputLogger from '../../src/logging/SessionOutputLogger'
import { IMVM, MatlabMVMConnectionState } from '../../src/mvm/impl/MVM'

describe('SessionOutputLogger', () => {
    let clock: sinon.SinonFakeTimers

    beforeEach(() => { clock = sinon.useFakeTimers() })
    afterEach(() => {
        clock.restore()
        ClientConnection._clearConnection()
        ClientCapabilitiesManager.initialize({})
    })

    function setup () {
        const mvm = new EventEmitter()
        const sendNotification = sinon.stub().resolves()
        const logger = new SessionOutputLogger(mvm, { sendNotification })
        const connect = (): void => { mvm.emit(IMVM.Events.stateChange, MatlabMVMConnectionState.CONNECTED) }
        const disconnect = (): void => { mvm.emit(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED) }
        const output = (text: string, stream = 0): void => { mvm.emit(IMVM.Events.output, { stream, text }) }
        connect()
        return { logger, sendNotification, output, connect, disconnect }
    }

    it('defaults to off and supports explicit opt-in and live configuration updates', async () => {
        const { logger, sendNotification, output } = setup()
        const configuration = new ConfigurationManager()
        let change!: (params: DidChangeConfigurationParams) => void
        const getConfiguration = sinon.stub().resolves({ enableSessionOutputLogging: 'true' })
        ClientCapabilitiesManager.initialize({ workspace: { configuration: true } })
        ClientConnection._setConnection({
            workspace: { getConfiguration },
            onDidChangeConfiguration: (callback: typeof change) => { change = callback }
        } as unknown as Connection)
        configuration.addSettingCallback('enableSessionOutputLogging', settings => {
            logger.setEnabled(settings.enableSessionOutputLogging)
        })
        configuration.setup()
        assert.equal((await configuration.getConfiguration()).enableSessionOutputLogging, false)
        output('disabled')
        await clock.tickAsync(500)
        sinon.assert.notCalled(sendNotification)

        getConfiguration.resolves({ enableSessionOutputLogging: true })
        change({ settings: null })
        await clock.tickAsync(0)
        output('pending')
        getConfiguration.resolves({})
        change({ settings: null })
        await clock.tickAsync(0)
        output('also disabled')
        await clock.tickAsync(500)
        sinon.assert.calledOnce(sendNotification)
        assert.match(sendNotification.firstCall.args[1].message, /Discarded 7 pending.*disabled/)

        getConfiguration.resolves({ enableSessionOutputLogging: true })
        change({ settings: null })
        await clock.tickAsync(0)
        output('enabled')
        await clock.tickAsync(250)
        assert.equal(sendNotification.secondCall.args[1].message, '[MATLAB stdout] enabled')
    })

    it('accepts a push-only MATLAB setting without losing other defaults', async () => {
        const configuration = new ConfigurationManager()
        let change!: (params: DidChangeConfigurationParams) => void
        ClientCapabilitiesManager.initialize({})
        ClientConnection._setConnection({
            onDidChangeConfiguration: (callback: typeof change) => { change = callback }
        } as unknown as Connection)
        configuration.setup()
        change({ settings: { MATLAB: { enableSessionOutputLogging: true } } })
        const settings = await configuration.getConfiguration()
        assert.equal(settings.enableSessionOutputLogging, true)
        assert.equal(settings.enableExecutionCodeActions, false)
        assert.equal(settings.installPath, '')
        change({ settings: { MATLAB: { enableSessionOutputLogging: false } } })
        assert.equal((await configuration.getConfiguration()).enableSessionOutputLogging, false)
    })

    it('applies explicit opt-in from the initial workspace reply', async () => {
        const { logger, sendNotification, output } = setup()
        const configuration = new ConfigurationManager()
        ClientCapabilitiesManager.initialize({ workspace: { configuration: true } })
        ClientConnection._setConnection({
            workspace: { getConfiguration: sinon.stub().resolves({ enableSessionOutputLogging: true }) },
            onDidChangeConfiguration: sinon.stub()
        } as unknown as Connection)
        configuration.addSettingCallback('enableSessionOutputLogging', settings => {
            logger.setEnabled(settings.enableSessionOutputLogging)
        })
        configuration.setup()
        await configuration.getConfiguration()
        output('initial opt-in')
        await clock.tickAsync(250)
        assert.equal(sendNotification.firstCall.args[1].message, '[MATLAB stdout] initial opt-in')
    })

    it('keeps a newer opt-out when an older configuration reply arrives late', async () => {
        const configuration = new ConfigurationManager()
        let change!: (params: DidChangeConfigurationParams) => void
        let resolveOlder!: (settings: unknown) => void
        const older = new Promise(resolve => { resolveOlder = resolve })
        const getConfiguration = sinon.stub().resolves({ enableSessionOutputLogging: false })
        getConfiguration.onFirstCall().returns(older)
        ClientCapabilitiesManager.initialize({ workspace: { configuration: true } })
        ClientConnection._setConnection({
            workspace: { getConfiguration },
            onDidChangeConfiguration: (callback: typeof change) => { change = callback }
        } as unknown as Connection)
        configuration.setup()
        const initial = configuration.getConfiguration()
        change({ settings: null })
        await clock.tickAsync(0)
        resolveOlder({ enableSessionOutputLogging: true })
        assert.equal((await initial).enableSessionOutputLogging, false)
    })

    it('batches stdout and stderr in arrival order using only standard log messages', async () => {
        const { logger, sendNotification, output } = setup()
        logger.setEnabled(true)
        output('part ')
        output('one\n')
        output('diagnostic text', 1)
        output('part two')
        await clock.tickAsync(249)
        sinon.assert.notCalled(sendNotification)
        await clock.tickAsync(1)
        sinon.assert.calledOnceWithExactly(sendNotification, LogMessageNotification.type, {
            type: MessageType.Log,
            message: '[MATLAB stdout] part one\n[MATLAB stderr] diagnostic text\n[MATLAB stdout] part two'
        })
    })

    it('limits oversized input and names the omitted amount', async () => {
        const { logger, sendNotification, output } = setup()
        logger.setEnabled(true)
        output('a'.repeat(4095) + '😀' + 'b'.repeat(10000))
        output('omitted')
        await clock.tickAsync(250)
        sinon.assert.calledOnce(sendNotification)
        assert.equal(sendNotification.firstCall.args[1].message,
            '[MATLAB stdout] ' + 'a'.repeat(4095) + '\n[MATLAB session output] Output truncated. Omitted 10009 UTF-16 code units due to batch limits.')
    })

    it('bounds alternating streams and keeps a bounded batch while a write is pending', async () => {
        const { logger, sendNotification, output } = setup()
        let finishWrite!: () => void
        sendNotification.onFirstCall().returns(new Promise<void>(resolve => { finishWrite = resolve }))
        logger.setEnabled(true)
        for (let i = 0; i < 1000; i++) output('x', i % 2)
        await clock.tickAsync(250)
        assert.match(sendNotification.firstCall.args[1].message, /Omitted 984/)
        for (let i = 0; i < 1000; i++) output('12345678')
        await clock.tickAsync(1000)
        sinon.assert.calledOnce(sendNotification)
        finishWrite()
        await clock.tickAsync(250)
        sinon.assert.calledTwice(sendNotification)
        assert.match(sendNotification.secondCall.args[1].message, /Omitted 3904/)
    })

    it('discards pending text on disconnect and starts fresh after reconnecting', async () => {
        const { logger, sendNotification, output, connect, disconnect } = setup()
        logger.setEnabled(true)
        output('old text')
        disconnect()
        output('late text')
        connect()
        output('new text')
        await clock.tickAsync(250)
        sinon.assert.calledTwice(sendNotification)
        assert.match(sendNotification.firstCall.args[1].message, /Discarded 8 pending.*disconnected/)
        assert.equal(sendNotification.secondCall.args[1].message, '[MATLAB stdout] new text')
    })
})
