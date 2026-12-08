import { setDefaultResultOrder } from 'dns'
import { readFile } from 'fs/promises'
import { MatlabConnection } from './MatlabCommunicationManager'
import Logger from '../logging/Logger'

// Faye is already a language-server dependency and does not ship TypeScript types.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Client } = require('faye')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { isValid: isValidBayeuxChannel } = require('faye/src/protocol/channel')
const matlabDebuggerChannelPrefix = '/eventmgr/1/::MathWorks::ExecutionEvents::'
const fayeDebuggerChannelPrefix = '/eventmgr/1/_lsp_debug/'

export interface MatlabConnectionFiles {
    certificatePath: string
    apiKeyPath: string
}

interface BayeuxMessage {
    id?: string
    channel?: string
    successful?: boolean
    connectionType?: string
    advice?: { timeout?: number }
    data?: unknown
    subscription?: string | string[]
}

export default class RegisteredMatlabConnection extends MatlabConnection {
    private readonly debuggerChannels = new Map<string, string>()

    constructor (private readonly endpoint: string, private readonly files: MatlabConnectionFiles) {
        super()
    }

    async initialize (): Promise<void> {
        const url = new URL(this.endpoint)
        if (url.protocol !== 'https:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
            url.pathname !== '/messageservice/async' || url.username || url.password || url.search || url.hash) {
            throw new Error('Expected a local MATLAB HTTPS endpoint')
        }

        const [certificate, apiKeyFile] = await Promise.all([
            readFile(this.files.certificatePath), readFile(this.files.apiKeyPath, 'utf8')
        ])
        const apiKey = apiKeyFile.trim()
        if (!certificate.length || !apiKey || /[\r\n]/.test(apiKey)) {
            throw new Error('The MATLAB session credentials are incomplete')
        }

        setDefaultResultOrder('ipv4first')
        this._client = new Client(url.href, { tls: { ca: certificate } })
        // The Desktop endpoint can leave WebSocket connect requests unanswered.
        this._client.disable('websocket')
        this._client.setHeader('mwapikey', apiKey)
        this.configureBayeuxMessages()

        let timeout: NodeJS.Timeout | undefined
        try {
            await Promise.race([
                new Promise<void>(resolve => { this._client.handshake(resolve) }),
                new Promise<never>((_resolve, reject) => {
                    timeout = setTimeout(() => { reject(new Error('The MATLAB session did not respond to the connection request')) }, 10000)
                })
            ])
        } finally {
            clearTimeout(timeout)
        }

        this.setupConnectionCallbacks()
        this.onConnectionSuccess()
    }

    subscribe (channel: string, callback: (message: unknown) => void): ReturnType<MatlabConnection['subscribe']> {
        if (!channel.startsWith(matlabDebuggerChannelPrefix)) {
            return super.subscribe(channel, callback)
        }

        // MATLAB uses colons in its debugger channels, which Faye cannot dispatch internally.
        const alias = fayeDebuggerChannelPrefix + channel.slice(matlabDebuggerChannelPrefix.length)
        this.debuggerChannels.set(`/matlab${alias}`, `/matlab${channel}`)
        return super.subscribe(alias, callback)
    }

    private configureBayeuxMessages (): void {
        const pending = new Map<string, { kind: string, sentAt: number }>()
        let transport = 'unknown'
        let advisedTimeout: number | undefined
        let loggedInvalidChannel = false
        this._client.addExtension({
            outgoing: (message: BayeuxMessage, forward: (message: BayeuxMessage) => void) => {
                if (message.channel === '/meta/connect') {
                    transport = message.connectionType ?? 'unknown'
                }
                if (message.id !== undefined) {
                    const kind = message.channel?.startsWith('/meta/') === true ? message.channel : 'MATLAB message'
                    pending.set(message.id, { kind, sentAt: Date.now() })
                }
                const matlabChannel = typeof message.subscription === 'string' ? this.debuggerChannels.get(message.subscription) : undefined
                forward(matlabChannel ? { ...message, subscription: matlabChannel } : message)
            },
            incoming: (message: BayeuxMessage, forward: (message: BayeuxMessage) => void) => {
                if (message.id !== undefined && message.successful !== undefined) {
                    pending.delete(message.id)
                }
                if (typeof message.advice?.timeout === 'number') {
                    advisedTimeout = message.advice.timeout
                }
                const prefix = `/matlab${matlabDebuggerChannelPrefix}`
                if (typeof message.channel === 'string' && message.channel.startsWith(prefix)) {
                    const alias = `/matlab${fayeDebuggerChannelPrefix}${message.channel.slice(prefix.length)}`
                    if (this.debuggerChannels.get(alias) === message.channel) {
                        forward({ ...message, channel: alias })
                        return
                    }
                }
                if (message.data !== undefined &&
                    (typeof message.channel !== 'string' || !isValidBayeuxChannel(message.channel))) {
                    if (!loggedInvalidChannel) {
                        Logger.warn('Ignored data on an invalid MATLAB Bayeux channel')
                        loggedInvalidChannel = true
                    }
                    // Preserve any acknowledgement while keeping invalid data out of Faye's channel dispatcher.
                    forward({ ...message, data: undefined })
                    return
                }
                forward(message)
            }
        })
        this._client.on('transport:down', () => {
            const now = Date.now()
            const oldest = Array.from(pending.values()).slice(0, 4)
                .map(({ kind, sentAt }) => `${kind} ${now - sentAt} ms`).join(', ')
            Logger.warn(`MATLAB transport ${transport}, advertised timeout ${advisedTimeout ?? 'unspecified'} ms, pending ${pending.size}${oldest ? ` (${oldest})` : ''}`)
        })
    }
}
