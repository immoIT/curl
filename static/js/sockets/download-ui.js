// Active-download dashboard rendering and progress updates.

function escapeSubHtml(str) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_ESCAPESUBHTML_CALL_01");
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function ensureSubLineLoaderStyle() {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_ENSURESUBLINELOADERSTYLE_CALL_01");
    if (document.getElementById('subExtractLineLoaderStyle')) return;
    const style = document.createElement('style');
    style.id = 'subExtractLineLoaderStyle';
    style.textContent = `
        .sub-extract-line-track {
            display: block;
            width: 100%;
            height: 1.5px;
            margin: 2px 0;
            border-radius: 999px;
            background: currentColor;
        }
        .unzip-flash-line {
            position: relative;
            display: block;
            width: 100%;
            height: 2px;
            margin-top: 3px;
            border-radius: 999px;
            overflow: hidden;
            background: rgba(var(--bs-warning-rgb, 255, 193, 7), 0.25);
        }
        .unzip-flash-line::before {
            content: "";
            position: absolute;
            top: 0;
            left: -55%;
            width: 55%;
            height: 100%;
            border-radius: 999px;
            background: linear-gradient(90deg, transparent 0%, currentColor 40%, #fff8dc 55%, currentColor 70%, transparent 100%);
            box-shadow: 0 0 6px currentColor;
            animation: sub-line-flash-slide 1.05s cubic-bezier(0.4, 0, 0.2, 1) infinite;
        }
        .progress.sub-progress-flash {
            position: relative;
            height: 3px !important;
            overflow: hidden;
            background: rgba(var(--bs-warning-rgb, 255, 193, 7), 0.22) !important;
        }
        .progress.sub-progress-flash .progress-bar {
            opacity: 0 !important;
            width: 0% !important;
        }
        .progress.sub-progress-flash::before {
            content: "";
            position: absolute;
            top: 0;
            left: -45%;
            width: 45%;
            height: 100%;
            border-radius: 999px;
            background: linear-gradient(90deg, transparent 0%, var(--bs-warning, #ffc107) 38%, #fff8dc 55%, var(--bs-warning, #ffc107) 72%, transparent 100%);
            box-shadow: 0 0 8px var(--bs-warning, #ffc107);
            animation: sub-line-flash-slide 1.05s cubic-bezier(0.4, 0, 0.2, 1) infinite;
        }
        @keyframes sub-line-flash-slide {
            0% { left: -55%; opacity: 0.55; }
            50% { opacity: 1; }
            100% { left: 100%; opacity: 0.55; }
        }
    `;
    document.head.appendChild(style);
}

function getStackedStatusIcon(topLabel, bottomLabel, colorClass = 'text-warning') {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_GETSTACKEDSTATUSICON_CALL_01");
    ensureSubLineLoaderStyle();
    return (
        `<span class="${colorClass} d-inline-flex flex-column align-items-center lh-1" style="min-width: 56px;">` +
            `<span style="font-size:0.55rem; font-weight:800; letter-spacing:0.4px; line-height:1;">${escapeSubHtml(topLabel)}</span>` +
            '<span class="sub-extract-line-track"></span>' +
            `<span style="font-size:0.52rem; font-weight:800; letter-spacing:0.4px; line-height:1;">${escapeSubHtml(bottomLabel)}</span>` +
        '</span>'
    );
}

function getExtractStatusIcon(label = 'SUBS') {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_GETEXTRACTSTATUSICON_CALL_01");
    return getStackedStatusIcon('EXTRACTING', label, 'text-warning');
}

function getSubExtractStatusIcon() {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_GETSUBEXTRACTSTATUSICON_CALL_01");
    return getExtractStatusIcon('SUBS');
}

function getUnzipStatusIcon() {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_GETUNZIPSTATUSICON_CALL_01");
    ensureSubLineLoaderStyle();
    return (
        '<span class="text-warning d-inline-flex flex-column align-items-center lh-1" style="min-width: 58px;">' +
            '<span style="font-size:0.55rem; font-weight:800; letter-spacing:0.4px; line-height:1;">UNZIPPING</span>' +
            '<span class="unzip-flash-line"></span>' +
        '</span>'
    );
}

function createDownloadItem(data) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CREATEDOWNLOADITEM_CALL_01");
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
                    <div class="filename fw-bold mb-0 text-truncate" style="max-width: 100%; font-size: clamp(0.95rem, 2.5vw, 1.2rem); line-height: 1.2;">${escapeSubHtml((data.mode === 'extract' || data.mode === 'extract_sub') ? (data.source_filename || data.filename) : data.filename)}</div>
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

function updateSubSelectionSummary(downloadId) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_UPDATESUBSELECTIONSUMMARY_CALL_01");
    const panel = document.getElementById(`sub-select-panel-${downloadId}`);
    if (!panel) return;

    const allChecks = panel.querySelectorAll('.sub-select-cb');
    const checked = panel.querySelectorAll('.sub-select-cb:checked');
    const total = allChecks.length;
    const count = checked.length;

    const countBadge = panel.querySelector('.sub-selected-badge');
    if (countBadge) countBadge.textContent = `${count}/${total} selected`;

    const confirmBtn = panel.querySelector('.btn-confirm-subs');
    if (confirmBtn) {
        confirmBtn.disabled = count === 0;
        confirmBtn.innerHTML = `<i class="bi bi-check2-circle me-1"></i>Extract (${count})`;
    }

    const card = document.getElementById(`download-${downloadId}`);
    if (card) {
        const sizeEl = card.querySelector('.downloaded');
        if (sizeEl) sizeEl.innerText = `${count}/${total}`;
    }
}

function toggleAllSubCheckboxes(downloadId, checkedState) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_TOGGLEALLSUBCHECKBOXES_CALL_01");
    const panel = document.getElementById(`sub-select-panel-${downloadId}`);
    if (!panel) return;
    panel.querySelectorAll('.sub-select-cb').forEach(cb => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_TOGGLEALLSUBCHECKBOXES_FOREACH_CALL_01");
        cb.checked = !!checkedState;
    });
    updateSubSelectionSummary(downloadId);
}

function toggleSubDropdownBody(downloadId) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_TOGGLESUBDROPDOWNBODY_CALL_01");
    const body = document.getElementById(`sub-dropdown-body-${downloadId}`);
    const caret = document.getElementById(`sub-dropdown-caret-${downloadId}`);
    if (!body) return;
    const isHidden = body.classList.toggle('d-none');
    if (caret) {
        caret.className = isHidden ? 'bi bi-chevron-down' : 'bi bi-chevron-up';
    }
}

function confirmSubExtraction(downloadId) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMSUBEXTRACTION_CALL_01");
    const panel = document.getElementById(`sub-select-panel-${downloadId}`);
    if (!panel) return;

    const selectedIndices = Array.from(panel.querySelectorAll('.sub-select-cb:checked'))
        .map(cb => (globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMSUBEXTRACTION_MAP_CALL_01"), parseInt(cb.value, 10)))
        .filter(n => (globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMSUBEXTRACTION_FILTER_CALL_01"), !Number.isNaN(n)));

    if (selectedIndices.length === 0) {
        if (typeof showToast === 'function') showToast('Please select at least 1 subtitle', 'warning');
        return;
    }

    panel.querySelectorAll('input, button').forEach(el => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMSUBEXTRACTION_FOREACH_CALL_01"); el.disabled = true; });
    const confirmBtn = panel.querySelector('.btn-confirm-subs');
    if (confirmBtn) {
        confirmBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1" role="status"></span>Starting...';
    }

    const card = document.getElementById(`download-${downloadId}`);
    if (card) {
        const progWrap = card.querySelector('.progress');
        if (progWrap) {
            progWrap.classList.remove('d-none');
            progWrap.classList.add('sub-progress-flash');
        }
    }

    globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_SUBTITLE_SELECTION_CONFIRMED', 'info');
    socket.emit('confirm_sub_extraction', {
        download_id: downloadId,
        selected_indices: selectedIndices
    });
}

function renderSubSelectionPanel(cardEl, data) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_RENDERSUBSELECTIONPANEL_CALL_01");
    const did = data.download_id;
    let panel = document.getElementById(`sub-select-panel-${did}`);
    if (panel) return;

    const subs = Array.isArray(data.subtitles) ? data.subtitles : [];
    const itemsHtml = subs.map((sub, i) => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_RENDERSUBSELECTIONPANEL_MAP_CALL_01");
        const labelText = sub.title ? `${sub.filename} — ${sub.title}` : sub.filename;
        return `
            <label class="d-flex align-items-center gap-2 py-1 px-2 border-bottom small mb-0" style="cursor: pointer;">
                <input type="checkbox" class="form-check-input m-0 flex-shrink-0 sub-select-cb" value="${sub.index}" onchange="updateSubSelectionSummary('${did}')">
                <span class="badge bg-info-subtle text-info-emphasis border flex-shrink-0" style="font-size: 0.65rem; min-width: 42px;">${escapeSubHtml(sub.lang)}</span>
                <span class="text-truncate flex-grow-1" title="${escapeSubHtml(labelText)}">${escapeSubHtml(labelText)}</span>
                <span class="text-muted flex-shrink-0" style="font-size: 0.62rem;">${escapeSubHtml(sub.codec)}</span>
            </label>`;
    }).join('');

    panel = document.createElement('div');
    panel.id = `sub-select-panel-${did}`;
    panel.className = 'mt-2 border rounded bg-body-tertiary';
    panel.innerHTML = `
        <div class="d-flex align-items-center justify-content-between px-2 py-1 border-bottom" style="cursor: pointer;" onclick="toggleSubDropdownBody('${did}')">
            <div class="d-flex align-items-center gap-2">
                <i class="bi bi-chat-left-text-fill text-warning"></i>
                <span class="fw-semibold small">Select Subtitles</span>
                <span class="badge bg-secondary-subtle text-body border sub-selected-badge" style="font-size: 0.65rem;">0/${subs.length} selected</span>
            </div>
            <i id="sub-dropdown-caret-${did}" class="bi bi-chevron-up"></i>
        </div>
        <div id="sub-dropdown-body-${did}">
            <div style="max-height: 185px; overflow-y: auto;">
                ${itemsHtml}
            </div>
            <div class="d-flex align-items-center justify-content-between gap-2 p-2 bg-body border-top">
                <div class="d-flex gap-1">
                    <button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2" style="font-size: 0.72rem;" onclick="toggleAllSubCheckboxes('${did}', true)">Select All</button>
                    <button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2" style="font-size: 0.72rem;" onclick="toggleAllSubCheckboxes('${did}', false)">Clear</button>
                </div>
                <button type="button" class="btn btn-sm btn-warning fw-semibold py-0 px-3 btn-confirm-subs" style="font-size: 0.75rem;" disabled onclick="confirmSubExtraction('${did}')">
                    <i class="bi bi-check2-circle me-1"></i>Extract (0)
                </button>
            </div>
        </div>
    `;
    cardEl.appendChild(panel);
    updateSubSelectionSummary(did);
}


function updateAudioSelectionSummary(downloadId) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_UPDATEAUDIOSELECTIONSUMMARY_CALL_01");
    const panel = document.getElementById(`audio-select-panel-${downloadId}`);
    if (!panel) return;

    const allChecks = panel.querySelectorAll('.audio-select-cb');
    const checked = panel.querySelectorAll('.audio-select-cb:checked');
    const total = allChecks.length;
    const count = checked.length;

    const countBadge = panel.querySelector('.audio-selected-badge');
    if (countBadge) countBadge.textContent = `${count}/${total} selected`;

    const confirmBtn = panel.querySelector('.btn-confirm-audio');
    if (confirmBtn) {
        confirmBtn.disabled = count === 0;
        confirmBtn.innerHTML = `<i class="bi bi-check2-circle me-1"></i>Extract (${count})`;
    }

    const card = document.getElementById(`download-${downloadId}`);
    if (card) {
        const sizeEl = card.querySelector('.downloaded');
        if (sizeEl) sizeEl.innerText = `${count}/${total}`;
    }
}

function toggleAllAudioCheckboxes(downloadId, checkedState) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_TOGGLEALLAUDIOCHECKBOXES_CALL_01");
    const panel = document.getElementById(`audio-select-panel-${downloadId}`);
    if (!panel) return;
    panel.querySelectorAll('.audio-select-cb').forEach(cb => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_TOGGLEALLAUDIOCHECKBOXES_FOREACH_CALL_01");
        cb.checked = !!checkedState;
    });
    updateAudioSelectionSummary(downloadId);
}

function toggleAudioDropdownBody(downloadId) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_TOGGLEAUDIODROPDOWNBODY_CALL_01");
    const body = document.getElementById(`audio-dropdown-body-${downloadId}`);
    const caret = document.getElementById(`audio-dropdown-caret-${downloadId}`);
    if (!body) return;
    const isHidden = body.classList.toggle('d-none');
    if (caret) {
        caret.className = isHidden ? 'bi bi-chevron-down' : 'bi bi-chevron-up';
    }
}

function confirmAudioExtraction(downloadId) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMAUDIOEXTRACTION_CALL_01");
    const panel = document.getElementById(`audio-select-panel-${downloadId}`);
    if (!panel) return;

    const selectedIndices = Array.from(panel.querySelectorAll('.audio-select-cb:checked'))
        .map(cb => (globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMAUDIOEXTRACTION_MAP_CALL_01"), parseInt(cb.value, 10)))
        .filter(n => (globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMAUDIOEXTRACTION_FILTER_CALL_01"), !Number.isNaN(n)));

    if (selectedIndices.length === 0) {
        if (typeof showToast === 'function') showToast('Please select at least 1 audio track', 'warning');
        return;
    }

    panel.querySelectorAll('input, button').forEach(el => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMAUDIOEXTRACTION_FOREACH_CALL_01"); el.disabled = true; });
    const confirmBtn = panel.querySelector('.btn-confirm-audio');
    if (confirmBtn) {
        confirmBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1" role="status"></span>Starting...';
    }

    const card = document.getElementById(`download-${downloadId}`);
    if (card) {
        const progWrap = card.querySelector('.progress');
        if (progWrap) {
            progWrap.classList.remove('d-none');
            progWrap.classList.add('sub-progress-flash');
        }
    }

    globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_AUDIO_SELECTION_CONFIRMED', 'info');
    socket.emit('confirm_audio_extraction', {
        download_id: downloadId,
        selected_indices: selectedIndices
    });
}

function renderAudioSelectionPanel(cardEl, data) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_RENDERAUDIOSELECTIONPANEL_CALL_01");
    const did = data.download_id;
    let panel = document.getElementById(`audio-select-panel-${did}`);
    if (panel) return;

    const tracks = Array.isArray(data.audio_tracks) ? data.audio_tracks : [];
    const itemsHtml = tracks.map((trk) => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_RENDERAUDIOSELECTIONPANEL_MAP_CALL_01");
        const labelText = trk.title ? trk.title : trk.filename;
        const metaInfo = trk.channels ? `${trk.codec} • ${trk.channels}` : trk.codec;
        return `
            <label class="d-flex align-items-center gap-2 py-1 px-2 border-bottom small mb-0" style="cursor: pointer;">
                <input type="checkbox" class="form-check-input m-0 flex-shrink-0 audio-select-cb" value="${trk.index}" onchange="updateAudioSelectionSummary('${did}')">
                <span class="badge bg-primary-subtle text-primary-emphasis border flex-shrink-0" style="font-size: 0.65rem; min-width: 42px;">${escapeSubHtml(trk.lang)}</span>
                <span class="text-truncate flex-grow-1" title="${escapeSubHtml(labelText)}">${escapeSubHtml(labelText)}</span>
                <span class="text-muted flex-shrink-0" style="font-size: 0.62rem;">${escapeSubHtml(metaInfo)}</span>
            </label>`;
    }).join('');

    panel = document.createElement('div');
    panel.id = `audio-select-panel-${did}`;
    panel.className = 'mt-2 border rounded bg-body-tertiary';
    panel.innerHTML = `
        <div class="d-flex align-items-center justify-content-between px-2 py-1 border-bottom" style="cursor: pointer;" onclick="toggleAudioDropdownBody('${did}')">
            <div class="d-flex align-items-center gap-2">
                <i class="bi bi-music-note-beamed text-warning"></i>
                <span class="fw-semibold small">Select Audio Tracks</span>
                <span class="badge bg-secondary-subtle text-body border audio-selected-badge" style="font-size: 0.65rem;">0/${tracks.length} selected</span>
            </div>
            <i id="audio-dropdown-caret-${did}" class="bi bi-chevron-up"></i>
        </div>
        <div id="audio-dropdown-body-${did}">
            <div style="max-height: 185px; overflow-y: auto;">
                ${itemsHtml}
            </div>
            <div class="d-flex align-items-center justify-content-between gap-2 p-2 bg-body border-top">
                <div class="d-flex gap-1">
                    <button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2" style="font-size: 0.72rem;" onclick="toggleAllAudioCheckboxes('${did}', true)">Select All</button>
                    <button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2" style="font-size: 0.72rem;" onclick="toggleAllAudioCheckboxes('${did}', false)">Clear</button>
                </div>
                <button type="button" class="btn btn-sm btn-warning fw-semibold py-0 px-3 btn-confirm-audio" style="font-size: 0.75rem;" disabled onclick="confirmAudioExtraction('${did}')">
                    <i class="bi bi-check2-circle me-1"></i>Extract (0)
                </button>
            </div>
        </div>
    `;
    cardEl.appendChild(panel);
    updateAudioSelectionSummary(did);
}


function updateTorrentSelectionSummary(downloadId) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_UPDATETORRENTSELECTIONSUMMARY_CALL_01");
    const panel = document.getElementById(`torrent-select-panel-${downloadId}`);
    if (!panel) return;

    const allChecks = panel.querySelectorAll('.torrent-select-cb');
    const checked = panel.querySelectorAll('.torrent-select-cb:checked');
    const total = allChecks.length;
    const count = checked.length;

    let selectedBytes = 0;
    checked.forEach(cb => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_UPDATETORRENTSELECTIONSUMMARY_FOREACH_CALL_01");
        const b = parseInt(cb.dataset.sizeBytes || '0', 10);
        if (!Number.isNaN(b) && b > 0) selectedBytes += b;
    });

    const countBadge = panel.querySelector('.torrent-selected-badge');
    if (countBadge) {
        const sizeLabel = (selectedBytes > 0 && typeof formatBytes === 'function')
            ? ` • ${formatBytes(selectedBytes)}`
            : '';
        countBadge.textContent = `${count}/${total} selected${sizeLabel}`;
    }

    const confirmBtn = panel.querySelector('.btn-confirm-torrent');
    if (confirmBtn) {
        confirmBtn.disabled = count === 0;
        confirmBtn.innerHTML = `<i class="bi bi-download me-1"></i>Download (${count})`;
    }

    const card = document.getElementById(`download-${downloadId}`);
    if (card) {
        const sizeEl = card.querySelector('.downloaded');
        if (sizeEl) sizeEl.innerText = `${count}/${total}`;
    }
}

function toggleAllTorrentCheckboxes(downloadId, checkedState) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_TOGGLEALLTORRENTCHECKBOXES_CALL_01");
    const panel = document.getElementById(`torrent-select-panel-${downloadId}`);
    if (!panel) return;
    panel.querySelectorAll('.torrent-select-cb').forEach(cb => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_TOGGLEALLTORRENTCHECKBOXES_FOREACH_CALL_01");
        cb.checked = !!checkedState;
    });
    updateTorrentSelectionSummary(downloadId);
}

function toggleTorrentDropdownBody(downloadId) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_TOGGLETORRENTDROPDOWNBODY_CALL_01");
    const body = document.getElementById(`torrent-dropdown-body-${downloadId}`);
    const caret = document.getElementById(`torrent-dropdown-caret-${downloadId}`);
    if (!body) return;
    const isHidden = body.classList.toggle('d-none');
    if (caret) {
        caret.className = isHidden ? 'bi bi-chevron-down' : 'bi bi-chevron-up';
    }
}

function confirmTorrentDownload(downloadId) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMTORRENTDOWNLOAD_CALL_01");
    const panel = document.getElementById(`torrent-select-panel-${downloadId}`);
    if (!panel) return;

    const selectedIndices = Array.from(panel.querySelectorAll('.torrent-select-cb:checked'))
        .map(cb => (globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMTORRENTDOWNLOAD_MAP_CALL_01"), parseInt(cb.value, 10)))
        .filter(n => (globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMTORRENTDOWNLOAD_FILTER_CALL_01"), !Number.isNaN(n)));

    if (selectedIndices.length === 0) {
        if (typeof showToast === 'function') showToast('Please select at least 1 file', 'warning');
        return;
    }

    panel.querySelectorAll('input, button').forEach(el => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMTORRENTDOWNLOAD_FOREACH_CALL_01"); el.disabled = true; });
    const confirmBtn = panel.querySelector('.btn-confirm-torrent');
    if (confirmBtn) {
        confirmBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1" role="status"></span>Starting...';
    }

    const card = document.getElementById(`download-${downloadId}`);
    if (card) {
        const progWrap = card.querySelector('.progress');
        if (progWrap) {
            progWrap.classList.remove('d-none');
            progWrap.classList.add('sub-progress-flash');
        }
    }

    globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_TORRENT_SELECTION_CONFIRMED', 'info');
    socket.emit('confirm_torrent_download', {
        download_id: downloadId,
        selected_indices: selectedIndices
    });
}

function getTorrentExtBadgeClass(ext) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_GETTORRENTEXTBADGECLASS_CALL_01");
    const e = String(ext || '').toUpperCase();
    if (['MP4', 'MKV', 'WEBM', 'MOV', 'AVI', 'M4V', 'TS', 'FLV'].includes(e)) {
        return 'bg-danger-subtle text-danger-emphasis border';
    }
    if (['SRT', 'VTT', 'ASS', 'SSA', 'SUB'].includes(e)) {
        return 'bg-info-subtle text-info-emphasis border';
    }
    if (['MP3', 'M4A', 'FLAC', 'AAC', 'WAV', 'OGG'].includes(e)) {
        return 'bg-primary-subtle text-primary-emphasis border';
    }
    return 'bg-secondary-subtle text-body border';
}

function renderTorrentSelectionPanel(cardEl, data) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_RENDERTORRENTSELECTIONPANEL_CALL_01");
    const did = data.download_id;
    let panel = document.getElementById(`torrent-select-panel-${did}`);
    if (panel) return;

    const files = Array.isArray(data.torrent_files) ? data.torrent_files : [];
    const itemsHtml = files.map((f) => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_RENDERTORRENTSELECTIONPANEL_MAP_CALL_01");
        const displayPath = f.rel_path || f.name || f.path;
        const badgeCls = getTorrentExtBadgeClass(f.ext);
        return `
            <label class="d-flex align-items-center gap-2 py-1 px-2 border-bottom small mb-0" style="cursor: pointer;">
                <input type="checkbox" class="form-check-input m-0 flex-shrink-0 torrent-select-cb" value="${f.index}" data-size-bytes="${f.size_bytes || 0}" onchange="updateTorrentSelectionSummary('${did}')">
                <span class="badge ${badgeCls} flex-shrink-0" style="font-size: 0.62rem; min-width: 42px;">${escapeSubHtml(f.ext || 'FILE')}</span>
                <span class="text-truncate flex-grow-1" title="${escapeSubHtml(displayPath)}">${escapeSubHtml(displayPath)}</span>
                <span class="text-muted flex-shrink-0" style="font-size: 0.65rem;">${escapeSubHtml(f.size_str || '')}</span>
            </label>`;
    }).join('');

    panel = document.createElement('div');
    panel.id = `torrent-select-panel-${did}`;
    panel.className = 'mt-2 border rounded bg-body-tertiary';
    panel.innerHTML = `
        <div class="d-flex align-items-center justify-content-between px-2 py-1 border-bottom" style="cursor: pointer;" onclick="toggleTorrentDropdownBody('${did}')">
            <div class="d-flex align-items-center gap-2 overflow-hidden">
                <i class="bi bi-magnet text-info flex-shrink-0"></i>
                <span class="fw-semibold small text-nowrap">Select Torrent Files</span>
                <span class="badge bg-secondary-subtle text-body border torrent-selected-badge text-truncate" style="font-size: 0.65rem;">0/${files.length} selected</span>
            </div>
            <i id="torrent-dropdown-caret-${did}" class="bi bi-chevron-up flex-shrink-0 ms-1"></i>
        </div>
        <div id="torrent-dropdown-body-${did}">
            <div style="max-height: 210px; overflow-y: auto;">
                ${itemsHtml}
            </div>
            <div class="d-flex align-items-center justify-content-between gap-2 p-2 bg-body border-top">
                <div class="d-flex gap-1">
                    <button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2" style="font-size: 0.72rem;" onclick="toggleAllTorrentCheckboxes('${did}', true)">Select All</button>
                    <button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2" style="font-size: 0.72rem;" onclick="toggleAllTorrentCheckboxes('${did}', false)">Clear</button>
                </div>
                <button type="button" class="btn btn-sm btn-warning fw-semibold py-0 px-3 btn-confirm-torrent" style="font-size: 0.75rem;" disabled onclick="confirmTorrentDownload('${did}')">
                    <i class="bi bi-download me-1"></i>Download (0)
                </button>
            </div>
        </div>
    `;
    cardEl.appendChild(panel);
    updateTorrentSelectionSummary(did);
}


function updateDirectSelectionSummary(downloadId) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_UPDATEDIRECTSELECTIONSUMMARY_CALL_01");
    const panel = document.getElementById(`direct-select-panel-${downloadId}`);
    if (!panel) return;

    const zipCb = panel.querySelector('.direct-zip-cb');
    const isZipChecked = !!(zipCb && zipCb.checked);
    const modeBadge = panel.querySelector('.direct-mode-badge');
    if (modeBadge) {
        if (isZipChecked) {
            modeBadge.textContent = 'ZIP Extraction ON';
            modeBadge.className = 'badge bg-warning-subtle text-warning-emphasis border direct-mode-badge';
        } else {
            modeBadge.textContent = '';
            modeBadge.className = 'badge direct-mode-badge d-none';
        }
    }

    const confirmBtn = panel.querySelector('.btn-confirm-direct');
    if (confirmBtn) {
        confirmBtn.innerHTML = isZipChecked
            ? '<i class="bi bi-file-earmark-zip me-1"></i>Download &amp; Unzip'
            : '<i class="bi bi-download me-1"></i>Download';
    }
}

function toggleDirectDropdownBody(downloadId) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_TOGGLEDIRECTDROPDOWNBODY_CALL_01");
    const body = document.getElementById(`direct-dropdown-body-${downloadId}`);
    const caret = document.getElementById(`direct-dropdown-caret-${downloadId}`);
    if (!body) return;
    const isHidden = body.classList.toggle('d-none');
    if (caret) {
        caret.className = isHidden ? 'bi bi-chevron-down' : 'bi bi-chevron-up';
    }
}

function confirmDirectDownload(downloadId) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMDIRECTDOWNLOAD_CALL_01");
    const panel = document.getElementById(`direct-select-panel-${downloadId}`);
    if (!panel) return;

    const zipCb = panel.querySelector('.direct-zip-cb');
    const nameInput = panel.querySelector('.direct-filename-input');
    const extractZip = !!(zipCb && zipCb.checked);
    const customFilename = nameInput ? nameInput.value.trim() : '';

    panel.querySelectorAll('input, button').forEach(el => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_CONFIRMDIRECTDOWNLOAD_FOREACH_CALL_01"); el.disabled = true; });
    const confirmBtn = panel.querySelector('.btn-confirm-direct');
    if (confirmBtn) {
        confirmBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1" role="status"></span>Starting...';
    }

    const card = document.getElementById(`download-${downloadId}`);
    if (card) {
        const progWrap = card.querySelector('.progress');
        if (progWrap) {
            progWrap.classList.remove('d-none');
            progWrap.classList.add('sub-progress-flash');
        }
    }

    globalThis.BoltDiag?.event(extractZip ? 'BOLT_TRANSFER_UI_DIRECT_ZIP_CONFIRMED' : 'BOLT_TRANSFER_UI_DIRECT_CONFIRMED', 'info');
    socket.emit('confirm_direct_download', {
        download_id: downloadId,
        extract_zip: extractZip,
        custom_filename: customFilename
    });
}

function renderDirectSelectionPanel(cardEl, data) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_RENDERDIRECTSELECTIONPANEL_CALL_01");
    const did = data.download_id;
    let panel = document.getElementById(`direct-select-panel-${did}`);
    if (panel) return;

    const info = data.file_info || {};
    const fileName = info.name || data.filename || 'download_file';
    const fileExt = info.ext || 'FILE';
    const sizeStr = info.size_str || (info.size_bytes > 0 && typeof formatBytes === 'function' ? formatBytes(info.size_bytes) : 'Unknown size');
    const defaultExtractZip = !!data.default_extract_zip;

    panel = document.createElement('div');
    panel.id = `direct-select-panel-${did}`;
    panel.className = 'mt-2 border rounded bg-body-tertiary';
    panel.innerHTML = `
        <div class="d-flex align-items-center justify-content-between px-2 py-1 border-bottom" style="cursor: pointer;" onclick="toggleDirectDropdownBody('${did}')">
            <div class="d-flex align-items-center gap-2 overflow-hidden">
                <i class="bi bi-link-45deg text-primary flex-shrink-0"></i>
                <span class="badge bg-secondary-subtle text-body border text-truncate" style="font-size: 0.65rem;">${escapeSubHtml(fileExt)} • ${escapeSubHtml(sizeStr)}</span>
            </div>
            <i id="direct-dropdown-caret-${did}" class="bi bi-chevron-up flex-shrink-0 ms-1"></i>
        </div>
        <div id="direct-dropdown-body-${did}">
            <div class="p-2 border-bottom">
                <div class="d-flex align-items-center gap-2 mb-2">
                    <span class="badge bg-secondary-subtle text-body border flex-shrink-0" style="font-size: 0.62rem; min-width: 42px;">EDIT</span>
                    <input type="text" class="form-control form-control-sm direct-filename-input" value="${escapeSubHtml(fileName)}" placeholder="filename.ext" style="font-size: 0.78rem;">
                    <span class="text-muted flex-shrink-0 small text-nowrap" style="font-size: 0.68rem;">${escapeSubHtml(sizeStr)}</span>
                </div>
                <label class="d-flex align-items-center gap-2 py-1 px-2 rounded border bg-body small mb-0" style="cursor: pointer;">
                    <input type="checkbox" class="form-check-input m-0 flex-shrink-0 direct-zip-cb" ${defaultExtractZip ? 'checked' : ''} onchange="updateDirectSelectionSummary('${did}')">
                    <span class="badge bg-warning-subtle text-warning-emphasis border flex-shrink-0" style="font-size: 0.62rem;">ZIP</span>
                    <span class="flex-grow-1">ZIP Extraction <span class="text-muted" style="font-size: 0.68rem;">(auto-unzip &amp; upload extracted files)</span></span>
                </label>
            </div>
            <div class="d-flex align-items-center justify-content-between gap-2 p-2 bg-body">
                <span class="badge direct-mode-badge d-none" style="font-size: 0.68rem;"></span>
                <button type="button" class="btn btn-sm btn-warning fw-semibold py-0 px-3 ms-auto btn-confirm-direct" style="font-size: 0.75rem;" onclick="confirmDirectDownload('${did}')">
                    <i class="bi bi-download me-1"></i>Download
                </button>
            </div>
        </div>
    `;
    cardEl.appendChild(panel);
    updateDirectSelectionSummary(did);
}

function updateExtractionButton(fileId, isExtracting) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_UPDATEEXTRACTIONBUTTON_CALL_01");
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

function updateSubExtractionButton(fileId, isExtracting) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_UPDATESUBEXTRACTIONBUTTON_CALL_01");
    if (!fileId) return;

    const btn = document.getElementById(`extract-sub-btn-${fileId}`);
    if (!btn) return;

    if (isExtracting) {
        btn.innerHTML = '<div class="spinner-border spinner-border-sm text-info" role="status" aria-label="Extracting subtitles"></div>';
        btn.disabled = true;
        btn.style.cursor = 'wait';
    } else {
        btn.innerHTML = 'SUBS';
        btn.disabled = false;
        btn.style.cursor = '';
    }
}

function updateDownloadUI(data) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_UI_UPDATEDOWNLOADUI_CALL_01");
    if (cancelledIds.has(data.download_id)) return;

    const isSubExtract = data.mode === 'extract_sub' || data.download_id.startsWith('sub_');
    const isAudioExtract = data.mode === 'extract' || data.download_id.startsWith('ext_') || data.download_id.startsWith('auto_ext_');
    const isTorrent = data.mode === 'torrent' || data.download_id.startsWith('tor_');
    const isZipMode = data.mode === 'zip' || data.download_id.startsWith('zip_') || data.phase === 'unzipping';
    const isDirect = data.mode === 'direct' || isZipMode;

    if (isAudioExtract) {
        const fileId = data.file_id || data.source_file_id;
        if (fileId && ['probing', 'select_audio', 'extracting', 'uploading', 'finalizing'].includes(data.phase)) {
            activeExtractions.set(fileId, {
                download_id: data.download_id,
                filename: data.source_filename || data.original_filename || ''
            });
            updateExtractionButton(fileId, true);
        }
    }

    if (isSubExtract) {
        const fileId = data.file_id || data.source_file_id;
        if (fileId && ['probing', 'select_subs', 'extracting', 'uploading'].includes(data.phase)) {
            activeSubExtractions.set(fileId, {
                download_id: data.download_id,
                filename: data.source_filename || data.original_filename || ''
            });
            updateSubExtractionButton(fileId, true);
        }
    }

    if (
        isTorrent ||
        isAudioExtract ||
        isSubExtract ||
        isZipMode ||
        (isDirect && (data.phase === 'probing' || data.phase === 'select_direct')) ||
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

        if (
            data.download_id.startsWith('yt_') ||
            isAudioExtract ||
            isSubExtract ||
            data.phase === 'probing' ||
            data.phase === 'select_torrent' ||
            data.phase === 'select_direct' ||
            data.phase === 'unzipping' ||
            data.phase === 'uploading'
        ) {
            const pb = el.querySelector('.btn-pause');
            if (pb) pb.style.display = 'none';
        }
    } else {
        el.classList.remove('paused', 'error');
        const rb = el.querySelector('.btn-resume');
        const pb = el.querySelector('.btn-pause');
        if (rb && rb.style.display !== 'none') {
            rb.style.display = 'none';
            if (pb && !data.download_id.startsWith('yt_') && !isAudioExtract && !isSubExtract && data.phase === 'downloading') {
                pb.style.display = 'inline-block';
            }
        }
    }

    const progressWrap = el.querySelector('.progress');
    const metaRow = el.querySelector('.download-meta');
    const bar = el.querySelector('.progress-bar');
    const percentEl = el.querySelector('.percent');
    const statusText = el.querySelector('.status-text');
    const metaIcon = el.querySelector('.meta-icon');
    const sizeEl = el.querySelector('.downloaded');
    const speedEl = el.querySelector('.speed');
    const etaEl = el.querySelector('.eta');
    const filenameEl = el.querySelector('.filename');

    el.setAttribute('data-phase', data.phase);

    if (filenameEl) {
        if (isAudioExtract || isSubExtract) {
            filenameEl.innerText = data.source_filename || data.filename || '';
        } else {
            filenameEl.innerText = data.filename || '';
        }
    }

    if (bar && typeof data.percentage === 'number') {
        bar.style.width = `${data.percentage}%`;
    }
    if (percentEl && typeof data.percentage === 'number') {
        percentEl.innerText = `${data.percentage.toFixed(1)}%`;
    }

    if (sizeEl) {
        let sizeText = "";
        
        if (isTorrent && data.phase === 'select_torrent') {
            if (!document.getElementById(`torrent-select-panel-${data.download_id}`)) {
                const down = data.downloaded ?? '0';
                const tot = data.total_size ?? '0';
                sizeText = `${down}/${tot}`;
            }
        } else if (isTorrent && data.phase === 'downloading') {
            const down = data.downloaded || '0 B';
            const tot = data.total_size || 'Unknown';
            sizeText = `${down} / ${tot}`;
        } else if (isSubExtract) {
            if (data.phase !== 'select_subs' || !document.getElementById(`sub-select-panel-${data.download_id}`)) {
                const down = data.downloaded ?? '0';
                const tot = data.total_size ?? '0';
                sizeText = `${down}/${tot}`;
                sizeEl.innerText = sizeText;
            }
        } else if (isAudioExtract && data.phase === 'select_audio') {
            if (!document.getElementById(`audio-select-panel-${data.download_id}`)) {
                const down = data.downloaded ?? '0';
                const tot = data.total_size ?? '0';
                sizeText = `${down}/${tot}`;
            }
        } else if (isAudioExtract && data.phase === 'extracting') {
            const trackMatch = String(data.filename || '').match(/Extracting audio\s+(\d+\/\d+)/i);
            if (trackMatch) {
                sizeText = trackMatch[1];
            } else {
                const downloaded = typeof data.downloaded === 'number'
                    ? formatBytes(data.downloaded)
                    : data.downloaded || '0 B';
                const total = typeof data.total_size === 'number'
                    ? formatBytes(data.total_size)
                    : data.total_size || '—';
                sizeText = `${downloaded} / ${total}`;
            }
        } else {
            const downloaded = typeof data.downloaded === 'number'
                ? formatBytes(data.downloaded)
                : data.downloaded || '0 B';

            const total = typeof data.total_size === 'number'
                ? formatBytes(data.total_size)
                : data.total_size || '—';
                
            sizeText = `${downloaded} / ${total}`;
        }
        if (sizeText) sizeEl.innerText = sizeText;
    }

    const isTorrentConnecting = isTorrent && data.phase === 'downloading' && String(data.speed || '').toLowerCase().includes('connecting');
    if (isTorrent) {
        const tMeta = el.querySelector(`#torrent-meta-${data.download_id}`);
        if (tMeta) {
            if (data.phase === 'downloading' && !isTorrentConnecting) {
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

    const pauseBtnEl = el.querySelector('.btn-pause');

    if (data.phase === 'probing') {
        ensureSubLineLoaderStyle();
        if (pauseBtnEl) pauseBtnEl.style.display = 'none';
        if (progressWrap) {
            progressWrap.classList.remove('d-none');
            progressWrap.classList.add('sub-progress-flash');
        }
        if (metaRow) metaRow.classList.add('d-none');
        if (bar) {
            bar.className = 'progress-bar bg-warning';
            bar.style.width = '0%';
        }
        if (statusText) {
            if (isTorrent) {
                statusText.innerHTML = getStackedStatusIcon('FETCHING', 'TORRENT', 'text-warning');
            } else if (isAudioExtract) {
                statusText.innerHTML = getExtractStatusIcon('AUDIO');
            } else if (isSubExtract) {
                statusText.innerHTML = getExtractStatusIcon('SUBS');
            } else {
                statusText.innerHTML =
                    '<span class="text-primary fs-5"><i class="bi bi-arrow-down-circle bi-download-anim"></i></span>';
            }
        }
        if (metaIcon) {
            if (isTorrent) metaIcon.className = 'bi bi-magnet me-1';
            else if (isAudioExtract) metaIcon.className = 'bi bi-music-note-beamed me-1';
            else if (isSubExtract) metaIcon.className = 'bi bi-chat-left-text-fill me-1';
            else metaIcon.className = 'bi bi-hdd-fill me-1';
        }
    }
    else if (data.phase === 'select_direct') {
        if (pauseBtnEl) pauseBtnEl.style.display = 'none';
        if (progressWrap) {
            progressWrap.classList.remove('sub-progress-flash');
            progressWrap.classList.add('d-none');
        }
        if (metaRow) metaRow.classList.add('d-none');
        if (bar) {
            bar.className = 'progress-bar bg-warning';
            bar.style.width = '0%';
        }
        if (statusText) statusText.innerHTML = '<span class="text-primary fs-5"><i class="bi bi-arrow-down-circle bi-download-anim"></i></span>';
        if (metaIcon) metaIcon.className = 'bi bi-hdd-fill me-1';
        renderDirectSelectionPanel(el, data);
    }
    else if (data.phase === 'select_torrent') {
        if (pauseBtnEl) pauseBtnEl.style.display = 'none';
        if (progressWrap) {
            progressWrap.classList.remove('sub-progress-flash');
            progressWrap.classList.add('d-none');
        }
        if (metaRow) metaRow.classList.add('d-none');
        if (bar) {
            bar.className = 'progress-bar bg-warning';
            bar.style.width = '0%';
        }
        if (statusText) statusText.innerHTML = getStackedStatusIcon('FETCHING', 'TORRENT', 'text-warning');
        if (metaIcon) metaIcon.className = 'bi bi-magnet me-1';
        renderTorrentSelectionPanel(el, data);
    }
    else if (data.phase === 'select_subs') {
        if (progressWrap) {
            progressWrap.classList.remove('sub-progress-flash');
            progressWrap.classList.add('d-none');
        }
        if (metaRow) metaRow.classList.add('d-none');
        if (bar) {
            bar.className = 'progress-bar bg-warning';
            bar.style.width = '0%';
        }
        if (statusText) statusText.innerHTML = getExtractStatusIcon('SUBS');
        if (metaIcon) metaIcon.className = 'bi bi-chat-left-text-fill me-1';
        renderSubSelectionPanel(el, data);
    }
    else if (data.phase === 'select_audio') {
        if (progressWrap) {
            progressWrap.classList.remove('sub-progress-flash');
            progressWrap.classList.add('d-none');
        }
        if (metaRow) metaRow.classList.add('d-none');
        if (bar) {
            bar.className = 'progress-bar bg-warning';
            bar.style.width = '0%';
        }
        if (statusText) statusText.innerHTML = getExtractStatusIcon('AUDIO');
        if (metaIcon) metaIcon.className = 'bi bi-music-note-beamed me-1';
        renderAudioSelectionPanel(el, data);
    }
    else if (data.phase === 'extracting') {
        const existingPanel = document.getElementById(`sub-select-panel-${data.download_id}`);
        if (existingPanel) existingPanel.remove();
        const existingAudioPanel = document.getElementById(`audio-select-panel-${data.download_id}`);
        if (existingAudioPanel) existingAudioPanel.remove();

        const isAudioStarting = isAudioExtract && (
            !data.total_size ||
            Number(data.total_size) <= 0 ||
            String(data.speed || '').toLowerCase().includes('starting')
        );

        if (isAudioStarting) {
            ensureSubLineLoaderStyle();
            if (progressWrap) {
                progressWrap.classList.remove('d-none');
                progressWrap.classList.add('sub-progress-flash');
            }
            if (metaRow) metaRow.classList.add('d-none');
            if (bar) {
                bar.className = 'progress-bar bg-warning';
                bar.style.width = '0%';
            }
        } else {
            if (progressWrap) {
                progressWrap.classList.remove('sub-progress-flash', 'd-none');
            }
            if (metaRow) metaRow.classList.remove('d-none');
            if (bar)
                bar.className =
                    'progress-bar bg-warning progress-bar-striped progress-bar-animated';
        }

        if (statusText) {
            if (isSubExtract) {
                statusText.innerHTML = getExtractStatusIcon('SUBS');
            } else {
                statusText.innerHTML = getExtractStatusIcon('AUDIO');
            }
        }

        if (metaIcon) {
            if (isSubExtract) {
                metaIcon.className = 'bi bi-chat-left-text-fill me-1';
            } else if (isAudioExtract) {
                metaIcon.className = 'bi bi-music-note-beamed me-1';
            } else {
                metaIcon.className = 'bi bi-hdd-fill me-1';
            }
        }
    }
    else if (data.phase === 'finalizing') {
        if (progressWrap) progressWrap.classList.remove('sub-progress-flash', 'd-none');
        if (metaRow) metaRow.classList.remove('d-none');
        if (bar) bar.className = 'progress-bar bg-info progress-bar-striped progress-bar-animated';
        if (statusText) {
            if (isSubExtract) statusText.innerHTML = getExtractStatusIcon('SUBS');
            else if (isAudioExtract) statusText.innerHTML = getExtractStatusIcon('AUDIO');
            else statusText.innerHTML = '<span class="text-info fs-4"><i class="bi bi-arrow-up-circle bi-upload-anim"></i></span>';
        }
        if (metaIcon) {
            if (isSubExtract) metaIcon.className = 'bi bi-chat-left-text-fill me-1';
            else if (isAudioExtract) metaIcon.className = 'bi bi-music-note-beamed me-1';
            else metaIcon.className = 'bi bi-hdd-fill me-1';
        }
    }
    else if (data.phase === 'unzipping') {
        const existingDirectPanel = document.getElementById(`direct-select-panel-${data.download_id}`);
        if (existingDirectPanel) existingDirectPanel.remove();
        if (pauseBtnEl) pauseBtnEl.style.display = 'none';

        const isUnzipStarting = (
            !data.total_size ||
            Number(data.total_size) <= 0 ||
            String(data.speed || '').toLowerCase().includes('starting') ||
            String(data.speed || '').toLowerCase().includes('extracting')
        );

        if (isUnzipStarting) {
            ensureSubLineLoaderStyle();
            if (progressWrap) {
                progressWrap.classList.remove('d-none');
                progressWrap.classList.add('sub-progress-flash');
            }
            if (metaRow) metaRow.classList.add('d-none');
            if (bar) {
                bar.className = 'progress-bar bg-warning';
                bar.style.width = '0%';
            }
        } else {
            if (progressWrap) progressWrap.classList.remove('sub-progress-flash', 'd-none');
            if (metaRow) metaRow.classList.remove('d-none');
            if (bar) bar.className = 'progress-bar bg-warning progress-bar-striped progress-bar-animated';
        }

        if (statusText && !statusText.querySelector('.unzip-flash-line')) {
            statusText.innerHTML = getUnzipStatusIcon();
        }
        if (metaIcon) metaIcon.className = 'bi bi-file-earmark-zip-fill me-1 text-warning';
    }
    else if (data.phase === 'uploading') {
        const existingPanel = document.getElementById(`sub-select-panel-${data.download_id}`);
        if (existingPanel) existingPanel.remove();
        const existingAudioPanel = document.getElementById(`audio-select-panel-${data.download_id}`);
        if (existingAudioPanel) existingAudioPanel.remove();
        const existingTorrentPanel = document.getElementById(`torrent-select-panel-${data.download_id}`);
        if (existingTorrentPanel) existingTorrentPanel.remove();
        const existingDirectPanel = document.getElementById(`direct-select-panel-${data.download_id}`);
        if (existingDirectPanel) existingDirectPanel.remove();
        if (pauseBtnEl) pauseBtnEl.style.display = 'none';
        if (progressWrap) progressWrap.classList.remove('sub-progress-flash', 'd-none');
        if (metaRow) metaRow.classList.remove('d-none');

        if (bar)
            bar.className =
                'progress-bar bg-info progress-bar-striped progress-bar-animated';

        if (statusText)
            statusText.innerHTML =
                '<span class="text-info fs-4"><i class="bi bi-arrow-up-circle bi-upload-anim"></i></span>';

        if (metaIcon) {
            if (isSubExtract) metaIcon.className = 'bi bi-chat-left-text-fill me-1';
            else if (isAudioExtract) metaIcon.className = 'bi bi-music-note-beamed me-1';
            else if (isZipMode) metaIcon.className = 'bi bi-file-earmark-zip-fill me-1';
            else metaIcon.className = 'bi bi-hdd-fill me-1';
        }
    }
    else if (data.phase === 'zipping') {
        if (pauseBtnEl) pauseBtnEl.style.display = 'none';
        if (progressWrap) progressWrap.classList.remove('sub-progress-flash', 'd-none');
        if (metaRow) metaRow.classList.remove('d-none');
        if (bar)
            bar.className =
                'progress-bar bg-warning progress-bar-striped progress-bar-animated';

        if (statusText)
            statusText.innerHTML = getStackedStatusIcon('ZIPPING', 'ZIP', 'text-warning');

        if (metaIcon)
            metaIcon.className = 'bi bi-archive-fill me-1 text-warning';
    }
    else {
        const existingTorrentPanel = document.getElementById(`torrent-select-panel-${data.download_id}`);
        if (existingTorrentPanel) existingTorrentPanel.remove();
        const existingDirectPanel = document.getElementById(`direct-select-panel-${data.download_id}`);
        if (existingDirectPanel) existingDirectPanel.remove();

        const isConnecting = (isTorrent || isDirect) && String(data.speed || '').toLowerCase().includes('connecting');

        if (isConnecting) {
            ensureSubLineLoaderStyle();
            if (pauseBtnEl) pauseBtnEl.style.display = 'none';
            if (progressWrap) {
                progressWrap.classList.remove('d-none');
                progressWrap.classList.add('sub-progress-flash');
            }
            if (metaRow) metaRow.classList.add('d-none');
            if (bar) {
                bar.className = 'progress-bar bg-warning';
                bar.style.width = '0%';
            }
            if (statusText) {
                if (isTorrent) {
                    statusText.innerHTML = getStackedStatusIcon('DOWNLOADING', 'TORRENT', 'text-info');
                } else {
                    statusText.innerHTML =
                        '<span class="text-primary fs-5"><i class="bi bi-arrow-down-circle bi-download-anim"></i></span>';
                }
            }
            if (metaIcon) {
                if (isTorrent) metaIcon.className = 'bi bi-magnet me-1';
                else if (isZipMode) metaIcon.className = 'bi bi-file-earmark-zip-fill me-1';
                else metaIcon.className = 'bi bi-hdd-fill me-1';
            }
        } else {
            if (progressWrap) progressWrap.classList.remove('sub-progress-flash', 'd-none');
            if (metaRow) metaRow.classList.remove('d-none');
            if (pauseBtnEl && (isTorrent || isDirect)) pauseBtnEl.style.display = 'inline-block';

            if (bar) bar.className = isTorrent ? 'progress-bar bg-info' : 'progress-bar bg-primary';

            if (statusText) {
                if (isTorrent) {
                    statusText.innerHTML = getStackedStatusIcon('DOWNLOADING', 'TORRENT', 'text-info');
                } else {
                    statusText.innerHTML =
                        '<span class="text-primary fs-5"><i class="bi bi-arrow-down-circle bi-download-anim"></i></span>';
                }
            }

            if (metaIcon) {
                if (isTorrent) metaIcon.className = 'bi bi-magnet me-1';
                else if (isZipMode) metaIcon.className = 'bi bi-file-earmark-zip-fill me-1';
                else metaIcon.className = 'bi bi-hdd-fill me-1';
            }
        }
    }
}
