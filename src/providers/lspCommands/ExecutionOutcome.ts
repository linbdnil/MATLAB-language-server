import { LSPErrorCodes, ResponseError } from 'vscode-languageserver/node'

export type ExecutionFailureStatus = 'refused' | 'mvmError' | 'unknown'
export type ExecutionOutcome = { status: 'completed' | 'interruptRequested' } | { status: ExecutionFailureStatus, message: string }

export class ExecutionFailure extends ResponseError<void> {
    constructor (readonly status: ExecutionFailureStatus, message: string, readonly notifyUser = true) {
        super(LSPErrorCodes.RequestFailed, message)
        Object.setPrototypeOf(this, ExecutionFailure.prototype)
    }
}
