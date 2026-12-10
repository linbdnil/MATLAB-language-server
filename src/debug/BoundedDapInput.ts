import { Transform, TransformCallback } from 'node:stream'

const headerLimit = 1024
const bodyLimit = 256 * 1024
const frameTimeout = 5000
const separator = Buffer.from('\r\n\r\n')

/** Buffer one bounded frame before passing it to the DAP SDK's JSON decoder. */
export default class BoundedDapInput extends Transform {
    private readonly header = Buffer.alloc(headerLimit)
    private headerLength = 0
    private frame?: Buffer
    private frameOffset = 0
    private deadline?: NodeJS.Timeout

    _transform (chunk: Buffer, encoding: BufferEncoding, done: TransformCallback): void {
        try {
            let offset = 0
            while (offset < chunk.length) {
                this.deadline ??= setTimeout(() => this.destroy(new Error('Incomplete DAP frame.')), frameTimeout)
                if (this.frame === undefined) {
                    const byte = chunk[offset++]
                    if (this.headerLength === headerLimit) throw new Error('DAP header exceeds its limit.')
                    this.header[this.headerLength++] = byte
                    if (byte === 10 && this.headerLength >= separator.length &&
                        this.header.subarray(this.headerLength - separator.length, this.headerLength).equals(separator)) {
                        this.allocateFrame()
                    }
                } else {
                    const copied = chunk.copy(this.frame, this.frameOffset, offset, offset + this.frame.length - this.frameOffset)
                    offset += copied
                    this.frameOffset += copied
                    if (this.frameOffset === this.frame.length) {
                        clearTimeout(this.deadline)
                        this.deadline = undefined
                        this.push(this.frame)
                        this.frame = undefined
                        this.headerLength = 0
                    }
                }
            }
            done()
        } catch (error) {
            done(error instanceof Error ? error : new Error('Invalid DAP frame.'))
        }
    }

    private allocateFrame (): void {
        const headers = this.header.toString('latin1', 0, this.headerLength - separator.length).split('\r\n')
        const lengths = headers.filter(line => /^Content-Length:/i.test(line))
        const length = Number(lengths[0]?.match(/^Content-Length: *([0-9]+)$/i)?.[1])
        if (lengths.length !== 1 || !Number.isSafeInteger(length) || length < 1 || length > bodyLimit) {
            throw new Error('Invalid or oversized DAP Content-Length.')
        }
        const prefix = Buffer.from(`Content-Length: ${length}\r\n\r\n`)
        this.frame = Buffer.allocUnsafe(prefix.length + length)
        prefix.copy(this.frame)
        this.frameOffset = prefix.length
    }

    _destroy (error: Error | null, done: (error: Error | null) => void): void {
        clearTimeout(this.deadline)
        done(error)
    }
}
