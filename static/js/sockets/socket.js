// Socket.IO connection and real-time library/download event handlers.

// Observe coarse server-reported transfer phases; do not log progress ticks,
// arbitrary mode/phase strings, task IDs, media names, URLs or raw error text.
const transferDiagnosticState = new Map();
const transferDiagnosticModes = Object.freeze({
    direct: 'DIRECT', torrent: 'TORRENT', zip: 'ZIP',
    extract: 'AUDIO_EXTRACTION', extract_sub: 'SUBTITLE_EXTRACTION'
});
const transferDiagnosticPhases = Object.freeze({
    probing: 'PROBING', select_direct: 'SELECT_DIRECT', select_torrent: 'SELECT_TORRENT',
    select_audio: 'SELECT_AUDIO', select_subs: 'SELECT_SUBTITLES',
    downloading: 'DOWNLOADING', uploading: 'UPLOADING', extracting: 'EXTRACTING',
    unzipping: 'UNZIPPING', zipping: 'ZIPPING', finalizing: 'FINALIZING'
});
function transferDiagnosticMode(data, previous) {
    const id = typeof data.download_id === 'string' ? data.download_id : '';
    if (id.startsWith('yt_')) return 'YOUTUBE';
    if (id.startsWith('sub_')) return 'SUBTITLE_EXTRACTION';
    if (id.startsWith('ext_') || id.startsWith('auto_ext_')) return 'AUDIO_EXTRACTION';
    if (id.startsWith('tor_')) return 'TORRENT';
    if (id.startsWith('zip_')) return 'ZIP';
    // The ZIP workflow can switch from a direct request to archive handling.
    if (data.phase === 'unzipping' || previous?.mode === 'ZIP') return 'ZIP';
    return typeof data.mode === 'string' && Object.hasOwn(transferDiagnosticModes, data.mode)
        ? transferDiagnosticModes[data.mode] : previous?.mode || 'UNKNOWN';
}
function recordTransferObservation(data, state) {
    try {
        const id = data?.download_id;
        if (typeof id !== 'string' || !id || cancelledIds.has(id)) return;
        const previous = transferDiagnosticState.get(id);
        const mode = transferDiagnosticMode(data, previous);
        const phase = typeof data.phase === 'string' && Object.hasOwn(transferDiagnosticPhases, data.phase)
            ? transferDiagnosticPhases[data.phase] : null;
        const now = Date.now();
        const event = (suffix, level = 'info') => globalThis.BoltDiag?.event(
            'BOLT_TRANSFER_UI_' + mode + '_' + suffix, level,
            previous ? {duration_ms: Math.max(0, now - previous.observedAt)} : {}
        );
        if (state === 'PROGRESS') {
            if (!phase || (previous && previous.phase === phase && previous.mode === mode)) return;
            event(phase);
            // Bounded memory even when a terminal event never arrives.
            if (transferDiagnosticState.size >= 512 && !previous) {
                transferDiagnosticState.delete(transferDiagnosticState.keys().next().value);
            }
            transferDiagnosticState.set(id, {mode, phase, observedAt: now});
        } else if (state === 'PAUSED') {
            if (previous?.phase === 'PAUSED') return;
            event('PAUSED');
            if (transferDiagnosticState.size >= 512 && !previous) {
                transferDiagnosticState.delete(transferDiagnosticState.keys().next().value);
            }
            transferDiagnosticState.set(id, {mode, phase: 'PAUSED', observedAt: now});
        } else if (state === 'COMPLETE' || state === 'ERROR' || state === 'CANCEL_REQUESTED') {
            event(state === 'ERROR' ? (phase || previous?.phase || 'UNKNOWN_PHASE') + '_ERROR' : state,
                state === 'ERROR' ? 'error' : 'info');
            transferDiagnosticState.delete(id);
        }
    } catch (_) { /* observers must never prevent transfer UI updates */ }
}

function setSocketConnectionStatus(connected) {
    const status = document.getElementById('connectionStatus');
    if (!status) return;
    status.className = connected ? 'badge bg-success' : 'badge bg-danger';
    status.innerHTML = connected ? '<i class="bi bi-wifi"></i> Socket connected' : '<i class="bi bi-wifi-off"></i> Socket offline';
}
if (typeof io !== 'function') {
    setSocketConnectionStatus(false);
    globalThis.BoltDiag?.event('BOLT_JS_SOCKET_CLIENT_UNAVAILABLE', 'error');
    throw new Error('Socket.IO client failed to load');
}
socket = io();

socket.on('connect', () => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_CONNECT_CALL_01");
    setSocketConnectionStatus(true);
    const ad = document.getElementById('activeDownloads');
    if(ad) {
        ad.innerHTML = `
            <div id="emptyState" class="text-center py-3 py-md-5 text-muted opacity-50 border rounded-3 border-dashed bg-body-tertiary">
                <i class="bi bi-cpu display-1"></i>
                <p class="mt-2 mt-md-3 mb-0">No active tasks running</p>
            </div>`;
    }
    activeDownloadCount = 0;
    const ac = document.getElementById('activeCount');
    if(ac) ac.innerText = 0;

    fetch('/get_locks')
        .then(r => (globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_CONNECT_THEN_CALL_01"), r.json()))
        .then(serverLocks => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_CONNECT_THEN_CALL_02");
            lockedFolders = serverLocks;
            localStorage.setItem('bolt_locked_folders', JSON.stringify(lockedFolders));
            updateGlobalLockUI();
        })
        .catch(err => (globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_CONNECT_CATCH_CALL_01"), globalThis.BoltDiag?.failure("BOLT_JS_SOCKETS_SOCKET_ON_CONNECT_CATCH_REJECT_01", err), (globalThis.BoltDiag?.event("BOLT_JS_SOCKETS_SOCKET_ON_CONNECT_CATCH_ERR_01", "warning"), console.warn('Failed to fetch locks from server', err))))
        .finally(() => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_CONNECT_FINALLY_CALL_01");
            if (!isLibraryFetching) loadSavedFiles(currentLibraryPage, true);
        });

    socket.emit('request_active_downloads');
});

socket.on('connect_error', error => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_CONNECT_ERROR_CALL_01");
    setSocketConnectionStatus(false);
    globalThis.BoltDiag?.failure("BOLT_JS_SOCKET_CONNECT_ERROR", error);
});

socket.on('disconnect', () => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_DISCONNECT_CALL_01");
    globalThis.BoltDiag?.event("BOLT_JS_SOCKET_DISCONNECTED", "warning");
    setSocketConnectionStatus(false);
});

socket.on('library_update', () => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_LIBRARY_UPDATE_CALL_01");
    loadSavedFiles(currentLibraryPage, true);
});

socket.on('download_progress', (data) => {
    globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_DOWNLOAD_PROGRESS_CALL_01");
    recordTransferObservation(data, 'PROGRESS');
    return updateDownloadUI(data);
});
socket.on('download_complete', (data) => {
    globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_DOWNLOAD_COMPLETE_CALL_01");
    recordTransferObservation(data, 'COMPLETE');
    return handleComplete(data);
});
socket.on('download_error', (data) => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_DOWNLOAD_ERROR_CALL_01");
    recordTransferObservation(data, 'ERROR');
    return handleError(data);
});
socket.on('download_paused', (data) => {
    globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_DOWNLOAD_PAUSED_CALL_01");
    recordTransferObservation(data, 'PAUSED');
    return handlePaused(data);
});
