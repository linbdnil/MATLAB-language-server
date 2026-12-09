'use strict';

const transports = new Set(['long-polling', 'websocket', 'callback-polling', 'eventsource', 'in-process', 'cross-origin-long-polling']);
const promptRequesters = new Set(['', 'BASE_PROMPT', 'NO_PROMPT', 'BANG_PROMPT', 'DEBUG_PROMPT', 'INPUT_PROMPT',
    'KEYBOARD_PROMPT', 'PAUSE_PROMPT', 'MORE_PROMPT', 'INCOMPLETE_BLOCK_PROMPT']);
const promptTag = 'mlutil::prompt::PromptEvent';
const userPromptTag = promptTag + '||UserGroup';
const promptSequences = new WeakMap();
const connectReplies = new WeakMap();
const receivedBatches = new WeakMap();
let write;
let configuration = { enabled: false, managedDesktop: false, transport: 'default', handshake: 'default' };
let sequence = 0;
let httpSequence = 0;
let ipcRequest;

function configureSessionDiagnostics (options, writer) {
    configuration = options;
    write = options.enabled ? writer : undefined;
    if (!write) return;
    write(`[Session Diagnostics] ${JSON.stringify({
        pid: process.pid,
        source: 'cli',
        sink: 'lsp-window-log+file',
        enabled: options.enabled,
        managedDesktop: managedDesktopEnabled(),
        transport: options.transport,
        handshake: options.handshake
    })}`);
}

function trace (stage, details) {
    if (!configuration.enabled || !write) return undefined;
    const seq = ++sequence;
    try {
        write(`[Session Trace] ${JSON.stringify({ seq, ms: Date.now(), stage, ...details })}`);
    } catch {
        // Output can be unavailable while the LS is shutting down.
    }
    return seq;
}

function requestId (value) {
    if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
    if (typeof value === 'string' && /^[a-z0-9]{1,12}$/u.test(value)) return value;
    return undefined;
}

function withIpcRequest (id, action) {
    if (!configuration.enabled) return action();
    const previous = ipcRequest;
    ipcRequest = requestId(id);
    try { return action(); } finally { ipcRequest = previous; }
}

function getLocalDiagnosticOptions (external) {
    const transport = configuration.enabled && configuration.transport;
    const handshake = configuration.enabled && configuration.handshake;
    return {
        transport: transport === 'long-polling' ? 'long-polling' : 'auto',
        waitForHandshake: handshake === 'explicit' ? true : handshake === 'lazy' ? false : external
    };
}

function managedDesktopEnabled () {
    return configuration.enabled && configuration.managedDesktop;
}

// Log only allowlisted channel labels and generated IDs. The original payload stays in the caller.
function channelKind (channel) {
    if (typeof channel !== 'string') return undefined;
    if (channel.endsWith('/eval/request') || channel.endsWith('/mvm/request/eval')) return 'eval.request';
    if (channel.endsWith('/eval/response')) return 'eval.response';
    if (channel.endsWith('/feval/request') || channel.endsWith('/mvm/request/feval')) return 'feval.request';
    if (channel.endsWith('/feval/response')) return 'feval.response';
    if (/\/mvm\/response\/[^/]+$/u.test(channel)) return 'legacy.response';
    if (channel.endsWith('/event/fireEvent') || channel.includes('/mvm/eventMgr/event/')) return 'events';
    if (channel.endsWith('/subscribeEvent/request') || channel.endsWith('/mvm/eventMgr/request')) return 'event-subscribe.request';
    if (channel.endsWith('/subscribeEvent/response') || channel.includes('/mvm/eventMgr/response/')) return 'event-subscribe.response';
    if (channel.endsWith('/attach/request') || channel.endsWith('/mvm/attach')) return 'attach.request';
    if (channel.includes('/mvm/attach/response')) return 'attach.response';
    return undefined;
}

function observePublication (channel, data, publication) {
    if (!configuration.enabled) return;
    const kind = channelKind(channel);
    if (kind !== 'eval.request' && kind !== 'feval.request' && kind !== 'event-subscribe.request' && kind !== 'attach.request') return;
    const event = data?.eventName;
    if (kind === 'event-subscribe.request' && event !== userPromptTag && event !== promptTag) return;
    const details = { kind, wireId: requestId(data?.requestID ?? data?.requestId), ipcId: ipcRequest };
    trace('faye.publish', details);
    // Observe the existing acknowledgment without replacing or awaiting the publication.
    void publication?.then(
        () => trace('faye.publish.ack', { ...details, ok: true }),
        () => trace('faye.publish.ack', { ...details, ok: false })
    );
}

function observeFayeSend (client, message) {
    if (!configuration.enabled || message.channel !== '/meta/connect' || !transports.has(message.connectionType)) return;
    const previous = connectReplies.get(client);
    trace('faye.connect.send', {
        transport: message.connectionType,
        metaId: requestId(message.id),
        previousMetaId: previous?.metaId,
        sinceReplyMs: previous ? Date.now() - previous.ms : undefined
    });
}

function observeConnectRetry (message, immediate) {
    if (configuration.enabled && message.channel === '/meta/connect') {
        trace('faye.connect.retry', { metaId: requestId(message.id), immediate: !!immediate });
    }
}

function observeHttpSend (transport, messages) {
    if (!configuration.enabled) return undefined;
    const batch = Array.isArray(messages) ? messages : [messages];
    const httpId = ++httpSequence;
    const started = Date.now();
    trace('faye.http.send', {
        httpId,
        transport: transports.has(transport.connectionType) ? transport.connectionType : undefined,
        count: batch.length,
        connectIds: batch.filter(message => message?.channel === '/meta/connect').map(message => requestId(message.id))
    });
    return { httpId, started };
}

function observeHttpResult (request, phase, status) {
    if (!request) return undefined;
    trace('faye.http.result', {
        httpId: request.httpId,
        phase,
        status: Number.isInteger(status) ? status : undefined,
        elapsedMs: Date.now() - request.started
    });
    return request.httpId;
}

function observeTransportBatch (transport, payload, httpId) {
    if (!configuration.enabled) return;
    const messages = Array.isArray(payload) ? payload : [payload];
    const counts = {};
    const items = [];
    const batchId = sequence + 1;
    let basePrompts = 0;
    messages.forEach((message, index) => {
        if (message && typeof message === 'object') receivedBatches.set(message, { batchId, index });
        const kind = message?.channel === '/meta/connect' ? 'meta.connect' : channelKind(message?.channel) ?? 'other';
        counts[kind] = (counts[kind] ?? 0) + 1;
        const requester = kind === 'events' ? message.data?.eventData?.requester : undefined;
        if (requester === 'BASE_PROMPT') basePrompts++;
        if (kind === 'other' || items.length >= 32) return;
        items.push({
            index, kind,
            metaId: kind === 'meta.connect' ? requestId(message.id) : undefined,
            wireId: requestId(message.data?.requestID ?? message.data?.requestId),
            requester: promptRequesters.has(requester) ? requester : undefined
        });
    });
    trace('faye.transport.batch', {
        batchId, httpId, transport: transports.has(transport.connectionType) ? transport.connectionType : undefined,
        count: messages.length, counts, basePrompts, items
    });
}

function observeDecodeFailure (transport) {
    if (configuration.enabled && transports.has(transport.connectionType)) {
        trace('faye.transport.decode-error', { transport: transport.connectionType });
    }
}

function observeFayeReceive (client, message) {
    if (!configuration.enabled) return;
    const batch = receivedBatches.get(message);
    const channel = message.channel;
    if (channel === '/meta/handshake' || channel === '/meta/connect') {
        const advice = message.advice?.reconnect;
        const metaId = requestId(message.id);
        if (channel === '/meta/connect') connectReplies.set(client, { metaId, ms: Date.now() });
        trace(channel === '/meta/connect' ? 'faye.connect.reply' : 'faye.handshake.reply', {
            ...batch, metaId,
            ok: message.successful === true,
            advice: ['retry', 'handshake', 'none'].includes(advice) ? advice : undefined,
            intervalMs: Number.isFinite(message.advice?.interval) ? message.advice.interval : undefined,
            timeoutMs: Number.isFinite(message.advice?.timeout) ? message.advice.timeout : undefined
        });
    } else if (channel === '/meta/subscribe') {
        const kinds = [].concat(message.subscription ?? []).map(channelKind).filter(Boolean);
        if (kinds.length) trace('faye.subscribe.reply', { kinds, ok: message.successful === true });
    } else if (message.data) {
        const kind = channelKind(channel);
        const data = message.data;
        if (kind === 'events') {
            const event = data.eventData;
            if (event && Object.hasOwn(event, 'requester')) {
                const seq = trace('faye.prompt.receive', {
                    ...batch,
                    requester: promptRequesters.has(event.requester) ? event.requester : 'unknown',
                    idle: event.isIdle === true,
                    userGroup: Array.isArray(event.filterTags) && event.filterTags.includes(userPromptTag)
                });
                if (seq !== undefined) promptSequences.set(event, seq);
            }
        } else if (kind === 'eval.response' || kind === 'feval.response' || kind === 'legacy.response' ||
            kind === 'event-subscribe.response' || kind === 'attach.response') {
            trace('faye.response.receive', { ...batch, kind, wireId: requestId(data.requestID ?? data.requestId), ok: !data.error });
        }
    }
}

function observeIncomingFilter (original, transformed) {
    if (!configuration.enabled || transformed) return;
    const channel = original.channel;
    const kind = channel === '/meta/connect' ? 'meta.connect' : channelKind(channel);
    if (kind) trace('faye.incoming.filtered', { ...receivedBatches.get(original), kind,
        metaId: kind === 'meta.connect' ? requestId(original.id) : undefined,
        wireId: requestId(original.data?.requestID ?? original.data?.requestId) });
}

function tracePromptDispatch (event, state) {
    if (!configuration.enabled) return undefined;
    const wireSeq = promptSequences.get(event);
    trace('mvm.prompt.dispatch', { wireSeq, state: typeof state === 'string' ? state : 'unknown', idle: event.isIdle === true });
    return wireSeq;
}

function traceMvmMatch (id, entry) {
    if (configuration.enabled) trace('mvm.response.match', { wireId: requestId(id), matched: !!entry });
}

module.exports = { get enabled () { return configuration.enabled; }, configureSessionDiagnostics, trace, requestId, withIpcRequest,
    getLocalDiagnosticOptions, managedDesktopEnabled,
    observePublication, observeFayeSend, observeConnectRetry, observeHttpSend, observeHttpResult, observeTransportBatch,
    observeDecodeFailure, observeFayeReceive, observeIncomingFilter, tracePromptDispatch, traceMvmMatch };
