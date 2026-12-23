// Socket.IO connection and real-time library/download event handlers.

socket = io();

socket.on('connect', () => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_CONNECT_CALL_01");
    const status = document.getElementById('connectionStatus');
    if(status) {
        status.className = 'badge bg-success';
        status.innerHTML = '<i class="bi bi-wifi"></i> Connected';
    }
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
            loadSavedFiles();
        });

    socket.emit('request_active_downloads');
});

socket.on('connect_error', error => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_CONNECT_ERROR_CALL_01");
    globalThis.BoltDiag?.failure("BOLT_JS_SOCKET_CONNECT_ERROR", error);
});

socket.on('disconnect', () => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_DISCONNECT_CALL_01");
    globalThis.BoltDiag?.event("BOLT_JS_SOCKET_DISCONNECTED", "warning");
    const status = document.getElementById('connectionStatus');
    if(status) {
        status.className = 'badge bg-danger';
        status.innerHTML = '<i class="bi bi-wifi-off"></i> Offline';
    }
});

socket.on('library_update', () => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_LIBRARY_UPDATE_CALL_01");
    loadSavedFiles(currentLibraryPage, true);
});

socket.on('download_progress', (data) => (globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_DOWNLOAD_PROGRESS_CALL_01"), updateDownloadUI(data)));
socket.on('download_complete', (data) => (globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_DOWNLOAD_COMPLETE_CALL_01"), handleComplete(data)));
socket.on('download_error', (data) => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_DOWNLOAD_ERROR_CALL_01");
    globalThis.BoltDiag?.event('BOLT_JS_SOCKET_DOWNLOAD_ERROR', 'error');
    return handleError(data);
});
socket.on('download_paused', (data) => (globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_SOCKET_ON_DOWNLOAD_PAUSED_CALL_01"), handlePaused(data)));
