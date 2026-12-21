// Socket.IO connection and real-time library/download event handlers.

socket = io();
BoltLog.socketEvents(socket);

socket.on('connect', () => {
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

    BoltLog.http('/get_locks')
        .then(r => r.json())
        .then(serverLocks => {
            lockedFolders = serverLocks;
            localStorage.setItem('bolt_locked_folders', JSON.stringify(lockedFolders));
            updateGlobalLockUI();
        })
        .catch(err => console.warn('Failed to fetch locks from server', err))
        .finally(() => {
            loadSavedFiles();
        });

    socket.emit('request_active_downloads');
});

socket.on('disconnect', () => {
    const status = document.getElementById('connectionStatus');
    if(status) {
        status.className = 'badge bg-danger';
        status.innerHTML = '<i class="bi bi-wifi-off"></i> Offline';
    }
});

socket.on('library_update', () => {
    loadSavedFiles(currentLibraryPage, true);
});

socket.on('download_progress', (data) => updateDownloadUI(data));
socket.on('download_complete', (data) => handleComplete(data));
socket.on('download_error', (data) => handleError(data));
socket.on('download_paused', (data) => handlePaused(data));
