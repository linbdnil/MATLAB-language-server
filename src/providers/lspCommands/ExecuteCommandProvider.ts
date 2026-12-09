// Copyright 2022 - 2024 The MathWorks, Inc.

import { CancellationToken, ExecuteCommandParams, Range, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import LintingSupportProvider from '../linting/LintingSupportProvider'
import ExecutionCodeActionProvider, { INTERRUPT_SESSION, RUN_FILE, RUN_SECTION, RUN_SELECTION } from './ExecutionCodeActionProvider'

import { ExecutionFailure, ExecutionOutcome } from './ExecutionOutcome'

interface LintSuppressionArgs {
    id: string
    range: Range
    uri: string
}

export const MatlabLSCommands = {
    INTERRUPT_SESSION,
    RUN_SELECTION,
    RUN_SECTION,
    RUN_FILE,
    MLINT_SUPPRESS_ON_LINE: 'matlabls.lint.suppress.line',
    MLINT_SUPPRESS_IN_FILE: 'matlabls.lint.suppress.file'
}

/**
 * Handles requests to execute commands
 */
class ExecuteCommandProvider {
    constructor (private readonly lintingSupportProvider: LintingSupportProvider, private readonly execution: ExecutionCodeActionProvider) {}

    /**
     * Handles command execution requests.
     *
     * @param params Parameters from the onExecuteCommand request
     * @param documentManager The text document manager
     * @param token The request cancellation token
     */
    async handleExecuteCommand (params: ExecuteCommandParams, documentManager: TextDocuments<TextDocument>, token: CancellationToken): Promise<ExecutionOutcome | undefined> {
        switch (params.command) {
            case INTERRUPT_SESSION:
                return await this.execution.interrupt(params.arguments, () => token.isCancellationRequested)
            case RUN_SELECTION:
            case RUN_SECTION:
            case RUN_FILE:
                try {
                    return await this.execution.execute(params.arguments, uri => documentManager.get(uri), () => token.isCancellationRequested, params.command)
                } catch (error) {
                    // The execution provider already sends the actionable notification.
                    if (error instanceof ExecutionFailure) return { status: error.status, message: error.message }
                    throw error
                }
            case MatlabLSCommands.MLINT_SUPPRESS_ON_LINE:
            case MatlabLSCommands.MLINT_SUPPRESS_IN_FILE:
                void this.handleLintingSuppression(params, documentManager)
        }
    }

    /**
     * Handles command to suppress a linting diagnostic.
     *
     * @param params Parameters from the onExecuteCommand request
     * @param documentManager The text document manager
     * @param connection The language server connection
     */
    private async handleLintingSuppression (params: ExecuteCommandParams, documentManager: TextDocuments<TextDocument>): Promise<void> {
        const args = params.arguments?.[0] as LintSuppressionArgs
        const range = args.range
        const uri = args.uri
        const doc = documentManager.get(uri)

        if (doc == null) {
            return
        }

        const shouldSuppressThroughoutFile = params.command === MatlabLSCommands.MLINT_SUPPRESS_IN_FILE
        void this.lintingSupportProvider.suppressDiagnostic(doc, range, args.id, shouldSuppressThroughoutFile)
    }
}

export default ExecuteCommandProvider
