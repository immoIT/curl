// Active-download dashboard rendering and progress updates.

function createDownloadItem(data) {
    const div = document.createElement('div');
    div.id = `download-${data.download_id}`;
    div.className = 'download-item';
    div.setAttribute('data-phase', 'downloading'); 
    
    if(data.mode === 'torrent') {
        div.classList.add('torrent');
    }

    div.innerHTML = `
        <div class="download-header-row">
            <div class="download-info-col">
                <div class="d-flex align-items-center gap-2">
                    <small class="status-text"></small> 
                    <div class="filename fw-bold mb-0 text-truncate" style="max-width: 100%; font-size: clamp(0.95rem, 2.5vw, 1.2rem); line-height: 1.2;">${data.filename}</div>
                </div>
            </div>
            <div class="download-btn-col">
                <div class="btn-group">
                    <button class="btn btn-sm btn-outline-warning btn-pause" onclick="pauseDownload('${data.download_id}')" title="Pause"><i class="bi bi-pause-fill"></i></button>
                    <button class="btn btn-sm btn-outline-success btn-resume" onclick="resumeDownload('${data.download_id}')" title="Resume" style="display:none;"><i class="bi bi-play-fill"></i></button>
                    <button class="btn btn-sm btn-outline-danger" onclick="cancelDownload('${data.download_id}')" title="Cancel"><i class="bi bi-x-lg"></i></button>
                </div>
            </div>
        </div>
        <div class="progress mt-2"><div class="progress-bar" role="progressbar" style="width: 0%"></div></div>
        
        <div class="download-meta d-flex justify-content-between mt-1">
            <span><i class="bi bi-hdd-fill me-1 meta-icon"></i><span class="downloaded">0/0</span></span>
            <span><i class="bi bi-speedometer2 me-1"></i><span class="speed">0 B/s</span></span>
            <span><i class="bi bi-clock me-1"></i><span class="eta">--</span></span>
            <span class="fw-bold percent text-primary">0%</span>
        </div>
        
        <div class="torrent-meta mt-2 small text-muted d-none" id="torrent-meta-${data.download_id}" style="font-size: 0.8rem; background: rgba(0,0,0,0.03); padding: 4px 8px; border-radius: 4px;">
             <span class="me-3"><i class="bi bi-arrow-up-circle-fill text-success me-1"></i>Seeds: <span class="seeds fw-bold">0</span></span>
             <span><i class="bi bi-arrow-down-circle-fill text-info me-1"></i>Peers: <span class="peers fw-bold">0</span></span>
        </div>`;
    return div;
}

// Keep the Library's Extract button synchronized with the server-side extraction task.
// The Socket.IO reconnect path restores this state after a browser refresh.
function updateExtractionButton(fileId, isExtracting) {
    if (!fileId) return;

    const btn = document.getElementById(`extract-btn-${fileId}`);
    if (!btn) return;

    if (isExtracting) {
        btn.innerHTML = '<div class="spinner-border spinner-border-sm text-secondary" role="status" aria-label="Extracting"></div>';
        btn.disabled = true;
        btn.style.cursor = 'wait';
    } else {
        btn.innerHTML = '<i class="bi bi-music-note-list"></i>';
        btn.disabled = false;
        btn.style.cursor = '';
    }
}

function updateDownloadUI(data) {
    if (cancelledIds.has(data.download_id)) return;

    if (data.mode === 'extract' || data.download_id.startsWith('ext_')) {
        const fileId = data.file_id || data.source_file_id;
        if (fileId && (data.phase === 'extracting' || data.phase === 'uploading')) {
            activeExtractions.set(fileId, {
                download_id: data.download_id,
                filename: data.source_filename || data.original_filename || ''
            });
            updateExtractionButton(fileId, true);
        }
    }

    if (
        data.mode === 'torrent' ||
        data.download_id.startsWith('tor_') ||
        data.download_id.startsWith('ext_') ||
        data.download_id.startsWith('zip_') ||
        (data.download_id.startsWith('yt_') && data.phase === 'uploading')
    ) {
        hideYtLine();
        showActiveDownloads();
    }

    const container = document.getElementById('activeDownloads');
    let el = document.getElementById(`download-${data.download_id}`);
    const emptyState = document.getElementById('emptyState');
    if (emptyState) emptyState.style.display = 'none';

    if (!el) {
        el = createDownloadItem(data);
        container.prepend(el);

        activeDownloadCount++;
        const ac = document.getElementById('activeCount');
        if (ac) ac.innerText = activeDownloadCount;

        if (data.download_id.startsWith('yt_') || data.download_id.startsWith('ext_') || data.download_id.startsWith('zip_')) {
            const pb = el.querySelector('.btn-pause');
            if (pb) pb.style.display = 'none';
        }
    } else {
        el.classList.remove('paused', 'error');
        const rb = el.querySelector('.btn-resume');
        const pb = el.querySelector('.btn-pause');
        if (rb && rb.style.display !== 'none') {
            rb.style.display = 'none';
            if (pb && !data.download_id.startsWith('yt_') && !data.download_id.startsWith('ext_') && !data.download_id.startsWith('zip_')) {
                pb.style.display = 'inline-block';
            }
        }
    }

    const bar = el.querySelector('.progress-bar');
    const percentEl = el.querySelector('.percent');
    const statusText = el.querySelector('.status-text');
    const metaIcon = el.querySelector('.meta-icon');
    const sizeEl = el.querySelector('.downloaded');
    const speedEl = el.querySelector('.speed');
    const etaEl = el.querySelector('.eta');
    const filenameEl = el.querySelector('.filename');

    el.setAttribute('data-phase', data.phase);

    if (filenameEl) filenameEl.innerText = data.filename || '';

    if (bar && typeof data.percentage === 'number') {
        bar.style.width = `${data.percentage}%`;
    }
    if (percentEl && typeof data.percentage === 'number') {
        percentEl.innerText = `${data.percentage.toFixed(1)}%`;
    }

    if (sizeEl) {
        let sizeText = "";
        
        if (data.mode === 'torrent' && data.phase === 'downloading') {
            const down = data.downloaded || '0 B';
            const tot = data.total_size || 'Unknown';
            sizeText = `${down} / ${tot}`;
        } else {
            const downloaded = typeof data.downloaded === 'number'
                ? formatBytes(data.downloaded)
                : data.downloaded || '0 B';

            const total = typeof data.total_size === 'number'
                ? formatBytes(data.total_size)
                : data.total_size || '—';
                
            sizeText = `${downloaded} / ${total}`;
        }
        sizeEl.innerText = sizeText;
    }

    if (data.mode === 'torrent') {
        const tMeta = el.querySelector(`#torrent-meta-${data.download_id}`);
        if (tMeta) {
            if (data.phase === 'downloading') {
                tMeta.classList.remove('d-none');
                tMeta.querySelector('.seeds').innerText = data.seeds || 0;
                tMeta.querySelector('.peers').innerText = data.leechers || 0;
            } else {
                tMeta.classList.add('d-none');
            }
        }
    }

    if (speedEl) speedEl.innerText = data.speed || '—';
    if (etaEl) etaEl.innerText = data.eta || '--';

    if (data.phase === 'extracting') {
        if (bar)
            bar.className =
                'progress-bar bg-warning progress-bar-striped progress-bar-animated';

        if (statusText)
            statusText.innerHTML =
                '<span class="text-warning fs-5"><i class="bi bi-scissors bi-pulse"></i></span>';

        if (metaIcon)
            metaIcon.className = 'bi bi-hdd-fill me-1';
    }
    else if (data.phase === 'unzipping') {
        if (bar) bar.className = 'progress-bar bg-warning progress-bar-striped progress-bar-animated';
        if (statusText) statusText.innerHTML = '<span class="text-warning fs-5"><i class="fas fa-file-archive fa-beat-fade"></i></span>';
        if (metaIcon) metaIcon.className = 'fas fa-file-archive me-1 text-warning';
    }
    else if (data.phase === 'uploading') {
        if (bar)
            bar.className =
                'progress-bar bg-info progress-bar-striped progress-bar-animated';

        if (statusText)
            statusText.innerHTML =
                '<span class="text-info fs-4"><i class="bi bi-arrow-up-circle bi-upload-anim"></i></span>';

        if (metaIcon)
            metaIcon.className = 'bi bi-hdd-fill me-1';
    }
    else if (data.phase === 'zipping') {
        if (bar)
            bar.className =
                'progress-bar bg-warning progress-bar-striped progress-bar-animated';

        if (statusText)
            statusText.innerHTML =
                '<span class="text-warning fs-5"><i class="bi bi-file-zip-fill bi-upload-anim"></i></span>';

        if (metaIcon)
            metaIcon.className = 'bi bi-archive-fill me-1 text-warning';
    }
    else {
        if (bar) bar.className = 'progress-bar bg-primary';

        if (statusText)
            statusText.innerHTML =
                '<span class="text-primary fs-5"><i class="bi bi-arrow-down-circle bi-download-anim"></i></span>';

        if (metaIcon)
            metaIcon.className = 'bi bi-hdd-fill me-1';
    }
}

// =========================================================
