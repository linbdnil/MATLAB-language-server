// Copyright 2024-2026 The MathWorks, Inc.

import NotificationService, { Notification } from '../notifications/NotificationService'
import Logger from '../logging/Logger'
import { enabled as sessionTracingEnabled, requestId as safeRequestId, trace, withIpcRequest } from '../logging/SessionDiagnostics'
import MVM, { IMVM, MatlabMVMConnectionState, EvalRequest, EvalResponse, FEvalRequest, FEvalResponse, BreakpointRequest, PromptState } from './impl/MVM'

/**
 * Provides an interface for sending evals and fevals and listening to the results.
 */
export default class MVMServer {
    private readonly _mvm: MVM;
    private readonly _notificationService: typeof NotificationService;

    constructor (mvm: MVM, notificationService: typeof NotificationService,
        private readonly trackCommand: <T>(run: () => Promise<T>, isUserEval: boolean) => Promise<T> = async run => await run()) {
        this._mvm = mvm;
        this._notificationService = notificationService;

        this._setupListeners();

        // Set up connection notification listeners
        this._notificationService.registerNotificationListener(Notification.MVMEvalRequest, this._doEval.bind(this));
        this._notificationService.registerNotificationListener(Notification.MVMFevalRequest, this._doFeval.bind(this));
        this._notificationService.registerNotificationListener(Notification.MVMInterruptRequest, this._doInterrupt.bind(this));
        this._notificationService.registerNotificationListener(Notification.MVMSetBreakpointRequest, this._doSetBreakpoint.bind(this));
        this._notificationService.registerNotificationListener(Notification.MVMClearBreakpointRequest, this._doClearBreakpoint.bind(this));
        this._notificationService.registerNotificationListener(Notification.MVMUnpauseRequest, this._doUnpause.bind(this));
    }

    private _setupListeners (): void {
        this._mvm.on(IMVM.Events.stateChange, this._handleMvmStateChange.bind(this))
        this._mvm.on(IMVM.Events.output, this._handleOutput.bind(this));
        this._mvm.on(IMVM.Events.clc, this._handleClc.bind(this));
        this._mvm.on(IMVM.Events.inputPrompt, this._handleInputPrompt.bind(this));
        this._mvm.on(IMVM.Events.promptChange, this._handlePromptChange.bind(this));
    }

    private _handleMvmStateChange (state: MatlabMVMConnectionState, release?: string): void {
        if (sessionTracingEnabled) trace('ls.mvm.state', { state })
        this._notificationService.sendNotification(Notification.MVMStateChange, { state, release });
    }

    private _doEval (data: EvalRequest): void {
        const requestId = data.requestId;

        if (requestId === undefined) {
            return;
        }

        const ipcId = sessionTracingEnabled ? safeRequestId(requestId) : undefined
        if (sessionTracingEnabled) trace('ls.eval.request', { ipcId })
        const run = (): Promise<void> => withIpcRequest(requestId, () => this._mvm.eval(data.command, data.isUserEval, data.capabilitiesToRemove))
        const pending = this.trackCommand(run, data.isUserEval === true)
        void pending.then(() => {
            if (sessionTracingEnabled) trace('ls.eval.reply', { ipcId, settled: 'resolved' })
            this._notificationService.sendNotification(Notification.MVMEvalComplete, {
                requestId
            } as EvalResponse)
        }, (reason: unknown) => {
            if (sessionTracingEnabled) trace('ls.eval.reply', { ipcId, settled: 'rejected' })
            if (data.isUserEval) {
                Logger.warn('MATLAB command ended without a completion response')
            }
            this._notificationService.sendNotification(Notification.MVMEvalComplete, {
                requestId,
                error: reason instanceof Error ? reason.message : 'MATLAB did not return command completion.'
            })
        });
    }

    private _doFeval (data: FEvalRequest): void {
        const requestId = data.requestId;
        if (requestId === undefined) {
            return;
        }
        const ipcId = sessionTracingEnabled ? safeRequestId(requestId) : undefined
        if (sessionTracingEnabled) trace('ls.feval.request', { ipcId })
        const run = (): Promise<unknown> => withIpcRequest(requestId, () =>
            this._mvm.feval(data.functionName, data.nargout, data.args, data.isUserEval, data.capabilitiesToRemove))
        const pending = this.trackCommand(run, data.isUserEval === true)
        void pending.then((result: unknown) => {
            if (sessionTracingEnabled) trace('ls.feval.reply', { ipcId, settled: 'resolved' })
            this._notificationService.sendNotification(Notification.MVMFevalComplete, {
                requestId,
                result
            } as FEvalResponse);
        }, (reason: unknown) => {
            if (sessionTracingEnabled) trace('ls.feval.reply', { ipcId, settled: 'rejected' })
            this._notificationService.sendNotification(Notification.MVMFevalComplete, {
                requestId,
                result: { error: { id: 'MATLAB:RequestIncomplete', msg: reason instanceof Error ? reason.message : 'MATLAB did not return a function result.' } }
            } as FEvalResponse);
        });
    }

    private _doSetBreakpoint (data: BreakpointRequest): void {
        const requestId = data.requestId;
        if (requestId === undefined) {
            return;
        }
        void this._mvm.setBreakpoint(data.fileName, data.lineNumber, data.condition, data.anonymousIndex).then((result: unknown) => {
            this._notificationService.sendNotification(Notification.MVMSetBreakpointComplete, {
                requestId,
                result
            });
        }, () => this._sendBreakpointFailure(Notification.MVMSetBreakpointComplete, requestId));
    }

    private _doClearBreakpoint (data: BreakpointRequest): void {
        const requestId = data.requestId;
        if (requestId === undefined) {
            return;
        }
        void this._mvm.clearBreakpoint(data.fileName, data.lineNumber, data.condition, data.anonymousIndex).then((result: unknown) => {
            this._notificationService.sendNotification(Notification.MVMClearBreakpointComplete, {
                requestId,
                result
            });
        }, () => this._sendBreakpointFailure(Notification.MVMClearBreakpointComplete, requestId));
    }

    private _sendBreakpointFailure (notification: Notification, requestId: BreakpointRequest['requestId']): void {
        this._notificationService.sendNotification(notification, {
            requestId,
            error: { error: { id: 'MATLAB:RequestIncomplete', msg: 'MATLAB did not complete the breakpoint request.' } }
        })
    }

    private _doInterrupt (): void {
        this._mvm.interrupt();
    }

    private _doUnpause (): void {
        this._mvm.unpause();
    }

    private _handleOutput (data: unknown): void {
        this._notificationService.sendNotification(Notification.MVMText, data)
    }

    private _handleClc (): void {
        this._notificationService.sendNotification(Notification.MVMClc);
    }

    private _handleInputPrompt (promptString: string): void {
        this._notificationService.sendNotification(Notification.MVMInputPrompt, promptString);
    }

    private _handlePromptChange (state: PromptState, isIdle: boolean, wireSeq?: number): void {
        if (sessionTracingEnabled) trace('ls.prompt.notify', { wireSeq, state, idle: isIdle })
        this._notificationService.sendNotification(Notification.MVMPromptChange, {
            state,
            isIdle,
            wireSeq
        });
    }
}
