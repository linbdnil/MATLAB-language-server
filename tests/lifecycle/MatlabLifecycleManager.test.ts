import assert from 'assert'
import sinon from 'sinon'
import ClientConnection from '../../src/ClientConnection'
import ConfigurationManager, { Argument, ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import LifecycleNotificationHelper from '../../src/lifecycle/LifecycleNotificationHelper'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import { ConnectionState } from '../../src/lifecycle/MatlabSession'

describe('MatlabLifecycleManager persistent creation', () => {
    const startupFailure = new Error('MATLAB did not register in time')
    afterEach(() => sinon.restore())

    function setup (timing: ConnectionTiming) {
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves({
            matlabConnectionTiming: timing
        } as Settings)
        sinon.stub(ConfigurationManager, 'getSessionLaunchSettings').resolves({ keepAlive: true, launchDesktop: true })
        sinon.stub(ConfigurationManager, 'getArgument').returns('')
        const request = sinon.stub().rejects(startupFailure)
        const reportError = sinon.stub()
        sinon.stub(ClientConnection, 'getConnection').returns({
            sendRequest: request, sendNotification: reportError
        } as unknown as ReturnType<typeof ClientConnection.getConnection>)
        const status = sinon.stub(LifecycleNotificationHelper, 'notifyConnectionStatusChange')
        return { manager: new MatlabLifecycleManager(), request, reportError, status }
    }

    it('shares one in-flight launch and clears it on failure for a retry', async () => {
        const { manager, request, reportError, status } = setup(ConnectionTiming.OnDemand)
        const sources = await Promise.allSettled([
            manager.getMatlabConnection(true), manager.connectToMatlab(), manager.getMatlabConnection(true)
        ])
        assert.deepStrictEqual(sources[0], { status: 'fulfilled', value: null })
        assert.deepStrictEqual(sources[1], { status: 'rejected', reason: startupFailure })
        assert.deepStrictEqual(sources[2], { status: 'fulfilled', value: null })
        sinon.assert.calledOnceWithExactly(request, 'matlab/session/createPersistent', { launchDesktop: true })
        sinon.assert.calledOnce(reportError)
        sinon.assert.calledWithExactly(status.firstCall, ConnectionState.CONNECTING)
        sinon.assert.calledWithExactly(status.lastCall, ConnectionState.DISCONNECTED)
        assert.equal(manager.isMatlabConnected(), false)
        await assert.rejects(manager.connectToMatlab(), startupFailure)
        sinon.assert.calledTwice(request)
    })

    it('does not start implicitly with never and still permits explicit creation', async () => {
        const { manager, request } = setup(ConnectionTiming.Never)
        assert.equal(await manager.getMatlabConnection(true), null)
        sinon.assert.notCalled(request)
        await assert.rejects(manager.connectToMatlab(), startupFailure)
        sinon.assert.calledOnce(request)
    })
    it('creates a new session on explicit request even when the LS was started with an existing target', async () => {
        const { manager, request } = setup(ConnectionTiming.OnDemand)
        const getArgument = ConfigurationManager.getArgument as sinon.SinonStub
        getArgument.withArgs(Argument.MatlabUrl).returns('https://localhost:12345/messageservice/async')
        await assert.rejects(manager.connectToMatlab(true), startupFailure)
        sinon.assert.calledOnceWithExactly(request, 'matlab/session/createPersistent', { launchDesktop: true })
    })
})
