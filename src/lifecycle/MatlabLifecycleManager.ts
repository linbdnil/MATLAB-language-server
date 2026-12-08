// Copyright 2022 - 2024 The MathWorks, Inc.

import { EventEmitter } from 'events'

import ConfigurationManager, { Argument, ConnectionTiming } from './ConfigurationManager'
import { MatlabConnection } from './MatlabCommunicationManager'
import MatlabSession, { launchNewMatlab, connectToMatlab } from './MatlabSession'

export default class MatlabLifecycleManager {
    eventEmitter = new EventEmitter()

    private matlabSession: MatlabSession | null = null
    private connectionPromise: Promise<MatlabSession> | null = null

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
    async connectToMatlab (): Promise<MatlabSession> {
        // If MATLAB is already connected, do not try to connect again
        if (this.matlabSession != null) {
            return this.matlabSession
        }

        // If MATLAB is actively connecting, wait and return that session
        if (this.connectionPromise != null) {
            const connectionPromise = this.connectionPromise;
            // MATLAB is actively connecting
            return await new Promise<MatlabSession>((resolve, reject) => {
                connectionPromise.then(matlabSession => {
                    resolve(matlabSession)
                }).catch(reason => {
                    reject(reason)
                })
            })
        }

        // Use the supplied connection target, or launch a process owned by this server.
        const url = ConfigurationManager.getArgument(Argument.MatlabUrl)
        const certificatePath = ConfigurationManager.getArgument(Argument.MatlabCertificatePath)
        const apiKeyPath = ConfigurationManager.getArgument(Argument.MatlabApiKeyPath)
        const release = ConfigurationManager.getArgument(Argument.MatlabRelease)
        if (url || certificatePath || apiKeyPath || release) {
            return await this.connectToExternalMatlab(url, certificatePath, apiKeyPath, release)
        }
        return await this.connectToManagedMatlab()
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

    /**
     * Starts a new session with a locally installed MATLAB instance.
     *
     * @returns The new MATLAB session
     */
    private async connectToManagedMatlab (): Promise<MatlabSession> {
        this.connectionPromise = launchNewMatlab(this)

        return await new Promise<MatlabSession>((resolve, reject) => {
            this.connectionPromise?.then(matlabSession => {
                this.matlabSession = matlabSession
                this.matlabSession.eventEmitter.on('shutdown', () => {
                    this.matlabSession = null
                    this.eventEmitter.emit('disconnected')
                })
                this.eventEmitter.emit('connected')
                resolve(matlabSession)
            }).catch(reason => {
                reject(reason)
            }).finally(() => {
                this.connectionPromise = null
            })
        })
    }

    /**
     * Connects to an existing MATLAB process over a local or remote URL.
     *
     * @returns The new MATLAB session
     */
    private async connectToExternalMatlab (url: string, certificatePath: string, apiKeyPath: string, release: string): Promise<MatlabSession> {
        this.connectionPromise = connectToMatlab(url, certificatePath, apiKeyPath, release)

        return await new Promise<MatlabSession>((resolve, reject) => {
            this.connectionPromise?.then(matlabSession => {
                this.matlabSession = matlabSession
                this.matlabSession.eventEmitter.on('shutdown', () => {
                    this.matlabSession = null
                    this.eventEmitter.emit('disconnected')
                })
                this.eventEmitter.emit('connected')
                resolve(matlabSession)
            }).catch(reason => {
                reject(reason)
            }).finally(() => {
                this.connectionPromise = null
            })
        })
    }
}
