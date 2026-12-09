// Copyright 2022 - 2024 The MathWorks, Inc.

import { EventEmitter } from 'events'
import { MessageType, ShowMessageNotification } from 'vscode-languageserver'

import ClientConnection from '../ClientConnection'
import ConfigurationManager, { Argument, ConnectionTiming } from './ConfigurationManager'
import LifecycleNotificationHelper from './LifecycleNotificationHelper'
import { MatlabConnection } from './MatlabCommunicationManager'
import MatlabSession, { ConnectionState, launchNewMatlab, connectToMatlab } from './MatlabSession'

interface RegisteredMatlabConnection {
    url: string
    certificatePath: string
    apiKeyPath: string
    release: string
}

export default class MatlabLifecycleManager {
    eventEmitter = new EventEmitter()

    private matlabSession: MatlabSession | null = null
    private connectionPromise: Promise<MatlabSession> | null = null
    private ignoreStartupTarget = false

    /**
     * Gets the current connection to MATLAB.
     *
     * @param startMatlab If no existing MATLAB connection exists, this determines whether
     * a new connection should be established. If true, this will attempt to establish a
     * new connection. If false, it will not and will return null.
     *
     * @returns The MATLAB connection object, or null if no connection exists.
     */
    async getMatlabConnection (startMatlab: boolean = false): Promise<MatlabConnection | null> {
        // If MATLAB is already connected, return the current connection
        if (this.matlabSession != null) {
            return this.matlabSession.getConnection()
        }

        // If MATLAB is actively connecting, wait for the connection to be established
        if (this.connectionPromise != null) {
            const connectionPromise = this.connectionPromise;
            return await new Promise<MatlabConnection | null>(resolve => {
                connectionPromise.then(matlabSession => {
                    resolve(matlabSession.getConnection())
                }).catch(() => {
                    resolve(null)
                })
            })
        }

        // No connection currently established or establishing. Attempt to connect to MATLAB if desired.
        const matlabConnectionTiming = (await ConfigurationManager.getConfiguration()).matlabConnectionTiming
        const shouldStartMatlab = startMatlab && matlabConnectionTiming !== ConnectionTiming.Never
        if (shouldStartMatlab) {
            try {
                const matlabSession = await this.connectToMatlab()
                return matlabSession.getConnection()
            } catch (err) {
                return null
            }
        } else {
            return null
        }
    }

    /**
     * Attempt to connect to MATLAB. This will not create a second connection to MATLAB
     * if a session already exists.
     *
     * @returns The active MATLAB session
     */
    async connectToMatlab (createNew = false): Promise<MatlabSession> {
        // If MATLAB is already connected, do not try to connect again
        if (this.matlabSession != null) {
            return this.matlabSession
        }

        if (this.connectionPromise == null) {
            if (createNew) this.ignoreStartupTarget = true
            this.connectionPromise = this.openSession().then(matlabSession => {
                this.matlabSession = matlabSession
                matlabSession.eventEmitter.on('shutdown', () => {
                    this.matlabSession = null
                    this.eventEmitter.emit('disconnected')
                })
                this.eventEmitter.emit('connected')
                return matlabSession
            }).finally(() => {
                this.connectionPromise = null
            })
        }
        return await this.connectionPromise
    }

    private async openSession (): Promise<MatlabSession> {
        const url = ConfigurationManager.getArgument(Argument.MatlabUrl)
        const certificatePath = ConfigurationManager.getArgument(Argument.MatlabCertificatePath)
        const apiKeyPath = ConfigurationManager.getArgument(Argument.MatlabApiKeyPath)
        const release = ConfigurationManager.getArgument(Argument.MatlabRelease)
        if (!this.ignoreStartupTarget && (url || certificatePath || apiKeyPath || release)) {
            return await connectToMatlab(url, certificatePath, apiKeyPath, release)
        }

        const session = await ConfigurationManager.getSessionLaunchSettings()
        const launchDesktop = session?.launchDesktop === true
        if (session?.keepAlive === true) {
            return await this.connectToNewPersistentMatlab(launchDesktop)
        }
        return await launchNewMatlab(this, launchDesktop)
    }

    private async connectToNewPersistentMatlab (launchDesktop: boolean): Promise<MatlabSession> {
        const client = ClientConnection.getConnection()
        LifecycleNotificationHelper.notifyConnectionStatusChange(ConnectionState.CONNECTING)
        let target: RegisteredMatlabConnection
        try {
            target = await client.sendRequest<RegisteredMatlabConnection>('matlab/session/createPersistent', { launchDesktop })
        } catch (error) {
            LifecycleNotificationHelper.notifyConnectionStatusChange(ConnectionState.DISCONNECTED)
            const message = error instanceof Error ? error.message : 'The MATLAB launcher failed.'
            client.sendNotification(ShowMessageNotification.type, {
                type: MessageType.Error,
                message: 'Could not create a persistent MATLAB session. ' + message
            })
            throw error
        }

        try {
            if (!target?.certificatePath || !target.apiKeyPath) throw new Error('Missing MATLAB session credentials')
            return await connectToMatlab(target.url, target.certificatePath, target.apiKeyPath, target.release)
        } catch {
            LifecycleNotificationHelper.notifyConnectionStatusChange(ConnectionState.DISCONNECTED)
            const message = 'MATLAB started, but the language server could not connect. Check the running session before retrying.'
            client.sendNotification(ShowMessageNotification.type, { type: MessageType.Error, message })
            throw new Error(message)
        }
    }

    isRegisteredLocalSession (): boolean {
        return this.matlabSession?.isRegisteredLocal === true
    }

    /**
     * Terminate the current MATLAB session.
     *
     * Emits a 'disconnected' event.
     */
    disconnectFromMatlab (): void {
        if (this.matlabSession == null) {
            return
        }

        this.matlabSession.shutdown()
        this.matlabSession = null

        this.eventEmitter.emit('disconnected')
    }

    /**
     * Determine if MATLAB is connected.
     *
     * @returns True if there is an active MATLAB session, false otherwise
     */
    isMatlabConnected (): boolean {
        return this.matlabSession != null || this.connectionPromise != null
    }

    /**
     * Gets the release of the currently connected MATLAB.
     *
     * @returns The MATLAB release (e.g. "R2023b") of the active session, or null if unknown
     */
    getMatlabRelease (): string | null {
        return this.matlabSession == null ? null : this.matlabSession.getMatlabRelease()
    }
}
