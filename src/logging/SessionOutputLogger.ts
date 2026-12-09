// Copyright 2026 The MathWorks, Inc.

import { Connection, LogMessageNotification, MessageType } from 'vscode-languageserver/node'
import { IMVM, MatlabMVMConnectionState, TextEvent } from '../mvm/impl/MVM'
import type { EventEmitter } from 'node:events'

const BATCH_INTERVAL_MS = 250
const MAX_TEXT_LENGTH = 4096
const MAX_STREAM_BLOCKS = 16
const LABEL = '[MATLAB session output]'

/** Mirrors text already visible to this MVM connection into the client's LSP logs. */
export default class SessionOutputLogger {
    private enabled = false
    private connected = false
    private timer: NodeJS.Timeout | undefined
    private sending = false
    private blocks: TextEvent[] = []
    private textLength = 0
    private omitted = 0

    constructor (mvm: Pick<EventEmitter, 'on'>, private readonly connection: Pick<Connection, 'sendNotification'>) {
        mvm.on(IMVM.Events.output, (event: TextEvent) => this.onOutput(event))
        mvm.on(IMVM.Events.stateChange, (state: MatlabMVMConnectionState) => {
            this.connected = state === MatlabMVMConnectionState.CONNECTED
            if (!this.connected) this.discard('MATLAB disconnected')
        })
    }

    setEnabled (enabled: boolean): void {
        this.enabled = enabled
        if (!enabled) this.discard('output logging was disabled')
    }

    private onOutput (event: TextEvent): void {
        if (!this.enabled || !this.connected || typeof event?.text !== 'string' || event.text.length === 0) return

        // Keep a contiguous prefix of the batch. Bound both retained text and stream changes.
        const previous = this.blocks[this.blocks.length - 1]
        const sameStream = previous != null && previous.stream === event.stream
        if (this.omitted === 0 && (sameStream || this.blocks.length < MAX_STREAM_BLOCKS)) {
            let end = Math.min(event.text.length, MAX_TEXT_LENGTH - this.textLength)
            // Avoid cutting a surrogate pair at the text limit.
            if (end < event.text.length && /[\uD800-\uDBFF]/.test(event.text.charAt(end - 1))) end--
            if (end > 0) {
                const text = event.text.slice(0, end)
                if (sameStream) previous.text += text
                else this.blocks.push({ text, stream: event.stream })
                this.textLength += end
            }
            this.omitted += event.text.length - end
        } else {
            this.omitted += event.text.length
        }

        this.scheduleFlush()
    }

    private scheduleFlush (): void {
        if (!this.sending && this.timer == null && this.textLength + this.omitted > 0) {
            this.timer = setTimeout(() => { void this.flush() }, BATCH_INTERVAL_MS)
        }
    }

    private async flush (): Promise<void> {
        const lines = this.blocks.map(({ stream, text }, index) => {
            const separator = index > 0 && !this.blocks[index - 1].text.endsWith('\n') ? '\n' : ''
            // MVM stream IDs are zero-based, unlike MATLAB's fprintf file IDs.
            return `${separator}[MATLAB ${stream === 0 ? 'stdout' : stream === 1 ? 'stderr' : 'output'}] ${text}`
        })
        if (this.omitted > 0) {
            const separator = lines[lines.length - 1]?.endsWith('\n') ? '' : '\n'
            lines.push(`${separator}${LABEL} Output truncated. Omitted ${this.omitted} UTF-16 code units due to batch limits.`)
        }
        this.clear()
        this.sending = true
        await this.send(MessageType.Log, lines.join(''))
        this.sending = false
        this.scheduleFlush()
    }

    private discard (reason: string): void {
        const discarded = this.textLength + this.omitted
        this.clear()
        if (discarded > 0) {
            void this.send(MessageType.Warning, `${LABEL} Discarded ${discarded} pending UTF-16 code units because ${reason}.`)
        }
    }

    private clear (): void {
        clearTimeout(this.timer)
        this.timer = undefined
        this.blocks = []
        this.textLength = 0
        this.omitted = 0
    }

    private async send (type: MessageType, message: string): Promise<void> {
        try {
            await this.connection.sendNotification(LogMessageNotification.type, { type, message })
        } catch {
            // The client connection may already be closed.
        }
    }
}
