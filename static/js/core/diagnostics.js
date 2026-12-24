/* Bolt diagnostics: stable error codes; never log URLs, input values or credentials. */
(function (root) {
    'use strict';
    if (root.BoltDiag) return;
    const allowedCode = /^BOLT_[A-Z0-9_]{1,125}$/;
    const safeTypes = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
    const safeFields = new Set(['status', 'duration_ms', 'buffer_seconds', 'position_seconds', 'attempt', 'offset_bytes', 'stall_count', 'ready_state', 'exit_code', 'line', 'drift_ms', 'dropped_frames', 'total_frames', 'media_error_code', 'track_count']);
    const rawFetch = typeof root.fetch === 'function' ? root.fetch.bind(root) : null;
    const recent = new Map();
    let remoteWindow = [];
    let remoteInfoWindow = [];
    let remoteRoutineInfoWindow = [];
    let debug = false;
    let playbackId;
    try { debug = root.localStorage?.getItem('bolt.diagnostics.debug') === '1'; } catch (_) {}
    function errorType(error) {
        if (!error) return undefined;
        try {
            const candidate = error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException)
                ? error.name : typeof error === 'object' ? 'ObjectError' : typeof error === 'string' ? 'StringRejection' : 'UnknownError';
            return typeof candidate === 'string' && safeTypes.test(candidate) ? candidate : 'UnknownError';
        } catch (_) { return 'UnknownError'; }
    }
    function report(code, level = 'info', error, details = {}) {
        try {
            if (!allowedCode.test(code) || (level === 'debug' && !debug)) return;
            const item = { code, level };
            const type = errorType(error);
            if (type) item.error_type = type;
            for (const key of safeFields) {
                const value = details[key];
                if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
                    item[key] = Math.round(value * 1000) / 1000;
                }
            }
            if (typeof details.request_id === 'string' && /^[a-f0-9]{32}$/.test(details.request_id)) item.request_id = details.request_id;
            if (code.startsWith("BOLT_PLAYBACK_") && playbackId) item.playback_id = playbackId;
            const now = Date.now();
            const key = [code,item.error_type,item.request_id,item.playback_id,item.stall_count,item.attempt,item.offset_bytes].join(':');
            if (level !== 'debug' && recent.has(key) && now - recent.get(key) < 2000) return;
            if (recent.size >= 512) recent.clear();
            recent.set(key, now);
            const method = level === 'warning' ? 'warn' : level === 'error' ? 'error' : level === 'debug' ? 'debug' : 'info';
            root.console?.[method]?.('[Bolt]', item);
            if (!rawFetch || root.BOLT_CLIENT_LOGS !== true || level === 'debug' ||
                (level === 'info' && !code.startsWith('BOLT_PLAYBACK_') && !code.startsWith('BOLT_TRANSFER_'))) return;
            remoteWindow = remoteWindow.filter(t => now - t < 60000);
            remoteInfoWindow = remoteInfoWindow.filter(t => now - t < 60000);
            remoteRoutineInfoWindow = remoteRoutineInfoWindow.filter(t => now - t < 60000);
            // Keep the existing total ceiling. Routine lifecycle events can use
            // at most three slots; milestone events get three more, and at least
            // six slots remain available for actual warnings/errors.
            const routineInfo = level === 'info' && !/_(COMPLETE|COMPLETED|FINISHED|RECOVERED|VIDEO_PLAYING|PLAY_STARTED|SUCCEEDED|SUCCESS|DONE)$/.test(code);
            if (remoteWindow.length >= 12 ||
                (level === 'info' && remoteInfoWindow.length >= 6) ||
                (routineInfo && remoteRoutineInfoWindow.length >= 3)) return;
            remoteWindow.push(now);
            if (level === 'info') remoteInfoWindow.push(now);
            if (routineInfo) remoteRoutineInfoWindow.push(now);
            // Use the original fetch: a failed diagnostics request must not
            // produce recursive diagnostics, or interrupt user operations.
            rawFetch('/client_diagnostics', {
                method: 'POST', credentials: 'same-origin', keepalive: true,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(item)
            }).catch(() => {});
        } catch (_) { /* logging must never alter app behavior */ }
    }
    const api = {
        trace(code) { if (debug) report(code, 'debug'); },
        failure(code, error, details) { report(code, errorType(error) === 'AbortError' ? 'debug' : 'error', error, details); },
        // Call only when a current operation really was interrupted; report the
        // safe exception TYPE even for AbortError without transmitting its message.
        warning(code, error, details) { report(code, 'warning', error, details); },
        beginPlayback() {
            try { playbackId = Array.from(root.crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join(''); } catch (_) { playbackId = undefined; }
        },
        endPlayback() { playbackId = undefined; },
        event(code, level, details) { report(code, level, undefined, details); },
        setDebug(enabled) {
            debug = Boolean(enabled);
            try { root.localStorage?.setItem('bolt.diagnostics.debug', debug ? '1' : '0'); } catch (_) {}
        }
    };
    root.BoltDiag = Object.freeze(api);
    // Resource load errors do not bubble; capture them independently of
    // JavaScript runtime errors. Never include element URLs or raw attributes.
    // VIDEO/AUDIO failures are logged by the player's typed media listeners.
    root.addEventListener?.('error', event => {
        const tag = event.target?.tagName;
        const code = {
            SCRIPT: 'BOLT_JS_RESOURCE_SCRIPT_LOAD_FAILED',
            LINK: 'BOLT_JS_RESOURCE_LINK_LOAD_FAILED',
            IMG: 'BOLT_JS_RESOURCE_IMAGE_LOAD_FAILED',
            TRACK: 'BOLT_JS_RESOURCE_TRACK_LOAD_FAILED'
        }[tag];
        if (typeof code === 'string') report(code, 'warning');
    }, true);
    root.addEventListener?.('error', event => {
        if (event.target && event.target !== root) return;
        report('BOLT_JS_UNCAUGHT', 'error', event.error, { line: event.lineno });
    });
    root.addEventListener?.('unhandledrejection', event => {
        report('BOLT_JS_UNHANDLED_REJECTION', 'error', event.reason);
    });
    if (rawFetch) {
        root.fetch = function (...args) {
            return rawFetch(...args).then(response => {
                // Preserve response/body and the original fetch contract.
                if (!response.ok) {
                    report('BOLT_JS_HTTP_' + response.status, 'warning', undefined, {
                        status: response.status,
                        request_id: response.headers?.get('X-Bolt-Request-ID')
                    });
                }
                return response;
            }, error => {
                if (error?.name !== 'AbortError') report('BOLT_JS_FETCH_REJECTED', 'error', error);
                throw error;
            });
        };
    }
})(globalThis);

