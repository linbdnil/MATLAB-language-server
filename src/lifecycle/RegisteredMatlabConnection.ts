import { setDefaultResultOrder } from 'dns'
import { readFile } from 'fs/promises'
import { MatlabConnection } from './MatlabCommunicationManager'

// Faye is already a language-server dependency and does not ship TypeScript types.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Client } = require('faye')

export interface MatlabConnectionFiles {
    certificatePath: string
    apiKeyPath: string
}

export default class RegisteredMatlabConnection extends MatlabConnection {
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
        this._client = new Client(url.href, { tls: { ca: certificate }, retry: 1 })
        this._client.setHeader('mwapikey', apiKey)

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
}
