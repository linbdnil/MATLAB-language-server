import {
    CancellationTokenSource, Connection, MessageType, ShowMessageNotification,
    WorkDoneProgress, WorkDoneProgressCreateRequest
} from 'vscode-languageserver/node'

export interface ExecutionProgress {
    report: (message: string) => void
    end: (message: string) => void
}

export interface ExecutionFeedback {
    start: (id: string, title: string) => ExecutionProgress | undefined
    notify: (type: MessageType, message: string) => void
}

// Feedback is best-effort. A protocol failure must never change execution.
export default class LspExecutionFeedback implements ExecutionFeedback {
    constructor (
        private readonly connection: Pick<Connection, 'sendRequest' | 'sendProgress' | 'sendNotification'>,
        private readonly supportsProgress: () => boolean,
        private readonly createTimeoutMs = 2000
    ) {}

    start (id: string, title: string): ExecutionProgress | undefined {
        if (!this.supportsProgress()) return
        const token = `matlab-execution-${id}`
        const cancellation = new CancellationTokenSource()
        let message = 'Preparing'
        let ended = false
        let started = false
        const timeout = setTimeout(() => { cancellation.cancel() }, this.createTimeoutMs)
        const create = async (): Promise<void> => {
            try {
                await this.connection.sendRequest(WorkDoneProgressCreateRequest.type, { token }, cancellation.token)
                if (ended || cancellation.token.isCancellationRequested) return
                started = true
                this.send(() => this.connection.sendProgress(WorkDoneProgress.type, token, {
                    kind: 'begin', title, message, cancellable: false
                }))
            } catch {
                // The client may decline progress.
            } finally {
                clearTimeout(timeout)
                cancellation.dispose()
            }
        }
        void create()
        return {
            report: next => {
                if (ended || message === next) return
                message = next
                if (started) {
                    this.send(() => this.connection.sendProgress(WorkDoneProgress.type, token, { kind: 'report', message, cancellable: false }))
                }
            },
            end: final => {
                if (ended) return
                ended = true
                if (started) {
                    this.send(() => this.connection.sendProgress(WorkDoneProgress.type, token, { kind: 'end', message: final }))
                } else {
                    clearTimeout(timeout)
                    cancellation.cancel()
                }
            }
        }
    }

    notify (type: MessageType, message: string): void {
        this.send(() => this.connection.sendNotification(ShowMessageNotification.type, { type, message }))
    }

    private send (write: () => Promise<void>): void {
        const deliver = async (): Promise<void> => {
            try {
                await write()
            } catch {
                // A closed client or failed notification cannot affect MATLAB.
            }
        }
        void deliver()
    }
}
