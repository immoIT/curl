// 1. INITIALIZATION & THEME CONFIGURATION 5e86971
// 2. SOCKET EVENTS & FORM HANDLING c029378
// 3. YOUTUBE DOWNLOADER LOGIC 299e527
// 4. DASHBOARD UI & PROGRESS MANAGEMENT f214243
// 5. TASK CONTROL & FILE OPERATIONS 0707323
// 6. INPUT UTILITIES & VALIDATION e97022e
// 7. LIBRARY & SAVED FILES MANAGEMENT 9d5594b
// 8. MEDIA PLAYER CONTROLLER 9b3236e
// 9. NAVIGATION & VIEW SWITCHING a90d338
// 10. SWIPE TO DELETE LOGIC (TOUCH EVENTS)

// =========================================================
// 1. INITIALIZATION & THEME CONFIGURATION
// =========================================================

const DEFAULT_THEME_URL = "https://cdn.jsdelivr.net/npm/bootstrap@5.3.2/dist/css/bootstrap.min.css";
const themeLink = document.getElementById('themeStylesheet');

const toggle = document.getElementById('darkModeToggle');
const themeIcon = document.getElementById('themeIcon');
const themeSelect = document.getElementById('themeSelector');
const applyThemeBtn = document.getElementById('applyThemeBtn');
const themeLoader = document.getElementById('themeLoader');

const convertAudioToggle = document.getElementById('convertAudioToggle');

function updateThemeIcon(isDark) {
    if(themeIcon) themeIcon.className = isDark ? 'bi bi-moon-stars-fill' : 'bi bi-sun-fill';
}

const currentDarkMode = localStorage.getItem('themeMode'); 
if (currentDarkMode === 'dark') {
    document.documentElement.setAttribute('data-bs-theme', 'dark');
    if(toggle) toggle.checked = true;
    updateThemeIcon(true);
} else {
    document.documentElement.setAttribute('data-bs-theme', 'light');
    updateThemeIcon(false);
}

if(toggle) {
    toggle.addEventListener('change', () => {
        const isDark = toggle.checked;
        const mode = isDark ? 'dark' : 'light';
        
        document.documentElement.setAttribute('data-bs-theme', mode);
        localStorage.setItem('themeMode', mode);
        updateThemeIcon(isDark);
    });
}

const currentThemeName = localStorage.getItem('themeName') || 'default';
if(themeSelect) themeSelect.value = currentThemeName;

if (convertAudioToggle) {
    const savedConvertSetting = localStorage.getItem('convertHQAudio');
    convertAudioToggle.checked = savedConvertSetting === 'true';
    
    convertAudioToggle.addEventListener('change', () => {
        localStorage.setItem('convertHQAudio', convertAudioToggle.checked);
    });
}

if(applyThemeBtn && themeSelect) {
    applyThemeBtn.addEventListener('click', () => {
        const themeName = themeSelect.value;
        const modalEl = document.getElementById('settingsModal');
        if(modalEl) bootstrap.Modal.getOrCreateInstance(modalEl).hide();
        if(themeName === localStorage.getItem('themeName')) return;
        if(themeLoader) themeLoader.classList.remove('d-none');
        
        let newUrl = DEFAULT_THEME_URL;
        if (themeName !== 'default') {
            newUrl = `https://cdn.jsdelivr.net/npm/bootswatch@5.3.2/dist/${themeName}/bootstrap.min.css`;
        }

        const safetyTimer = setTimeout(() => { if(themeLoader) themeLoader.classList.add('d-none'); }, 3000);
        themeLink.href = newUrl;
        localStorage.setItem('themeName', themeName);
        themeLink.onload = () => {
            clearTimeout(safetyTimer);
            setTimeout(() => { if(themeLoader) themeLoader.classList.add('d-none'); }, 600);
        };
        themeLink.onerror = () => {
            clearTimeout(safetyTimer);
            if(themeLoader) themeLoader.classList.add('d-none');
            alert("Failed to download theme.");
        };
    });
}

// =========================================================
// 2. SOCKET EVENTS & FORM HANDLING
// =========================================================

const socket = io();
let activeDownloadCount = 0;
const cancelledIds = new Set();
const ytAbortControllers = new Map();
const activeExtractionFiles = new Set(); 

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

    // Fetch locked folders from server and sync localStorage
    fetch('/get_locks')
        .then(r => r.json())
        .then(serverLocks => {
            lockedFolders = serverLocks;
            localStorage.setItem('bolt_locked_folders', JSON.stringify(lockedFolders));
            updateGlobalLockUI();
            loadSavedFiles();
        })
        .catch(err => console.warn('Failed to fetch locks from server', err));

    loadSavedFiles();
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
    loadSavedFiles();
});

socket.on('download_progress', (data) => updateDownloadUI(data));
socket.on('download_complete', (data) => handleComplete(data));
socket.on('download_error', (data) => handleError(data));
socket.on('download_paused', (data) => handlePaused(data));

if(document.getElementById('downloadForm')) {
    document.getElementById('downloadForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const url = document.getElementById('url').value.trim();
        
        let custom = '';
        const customInput = document.getElementById('customFilename');
        if (customInput && customInput.style.display === 'block') {
            custom = customInput.value.trim();
        }
        
        const extractZip = document.getElementById('extractZipCheck')?.checked || false;
        const mode = custom ? 'custom' : 'original';
        
        if(!url) return showToast('Please enter a URL', 'danger');
        
        showActiveDownloads();
        
        socket.emit('start_download', {
            url: url,
            filename_mode: mode,
            custom_filename: custom,
            mode: 'direct',
            extract_zip: extractZip
        });
        
        showToast(extractZip ? 'ZIP extraction task started' : 'Download started', 'primary');
        
        if (typeof directUrlDebounceTimer !== 'undefined') {
            clearTimeout(directUrlDebounceTimer);
        }
        
        document.getElementById('url').value = '';
        if (customInput) {
            customInput.value = '';
            customInput.style.display = 'none';
        }
        
        const previewMode = document.getElementById('previewModeDisplay');
        if (previewMode) previewMode.style.display = 'flex';
        
        document.getElementById('filenamePreviewWrapper').style.display = 'none';
        
        const zipWrapper = document.getElementById('extractZipWrapper');
        if (zipWrapper) zipWrapper.style.display = 'none';
        
        const zipCheck = document.getElementById('extractZipCheck');
        if (zipCheck) zipCheck.checked = false;
    });
}

if(document.getElementById('torrentForm')) {
    document.getElementById('torrentForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const url = document.getElementById('torrentUrl').value.trim();
        
        if(!url) return showToast('Enter Magnet Link', 'danger');
        
        showActiveDownloads();
        socket.emit('start_download', { url: url, mode: 'torrent' });
        
        showToast('Initializing torrent metadata...', 'info');
        document.getElementById('torrentUrl').value = '';
    });
}

// =========================================================
// 3. YOUTUBE DOWNLOADER LOGIC
// =========================================================

const ytForm = document.getElementById('ytSearchForm');

if(ytForm) {
    ytForm.addEventListener('submit', (e) => {
        e.preventDefault();
        fetchYoutubeInfo();
    });
}

function fetchYoutubeInfo() {
    const url = document.getElementById('ytUrl').value;
    const loading = document.getElementById('ytLoading');
    const infoArea = document.getElementById('ytInfoArea');
    const fetchBtn = document.getElementById('ytFetchBtn');

    if(!url) return showToast('Please enter a YouTube URL', 'warning');

    loading.classList.remove('d-none');
    infoArea.classList.add('d-none');
    fetchBtn.disabled = true;

    fetch('/youtube/fetch_info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
    })
    .then(r => r.json())
    .then(data => {
        if (data.success) {
            document.getElementById('ytThumb').src = data.thumbnail;
            document.getElementById('ytTitle').innerText = data.title;
            document.getElementById('ytDur').innerText = data.duration;
            
            const qualityList = document.getElementById('ytQualities');
            qualityList.innerHTML = '';
            
            if(data.formats.length === 0) {
                 qualityList.innerHTML = '<div class="text-muted p-2">No suitable formats found.</div>';
            } else {
                data.formats.forEach(f => {
                    const btn = document.createElement('button');
                    btn.className = "list-group-item list-group-item-action d-flex justify-content-between align-items-center";
                    btn.innerHTML = `<span><i class="bi bi-film me-2"></i>${f.res}</span>
                                     <span class="badge bg-primary rounded-pill">${f.size}</span>`;
                    
                    btn.onclick = () => {
                        hideActiveDownloads(); 
                        showYtLine();          
                        performYoutubeDownload(url, f.res);
                    };
                    qualityList.appendChild(btn);
                });
            }
            
            infoArea.classList.remove('d-none');
        } else {
            showToast("Error: " + data.error, 'danger');
        }
    })
    .catch(err => showToast("Fetch failed: " + err.message, 'danger'))
    .finally(() => {
        loading.classList.add('d-none');
        fetchBtn.disabled = false;
    });
}

async function performYoutubeDownload(url, resolution) {
    try {
        const res = await fetch('/youtube/download_and_upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url, resolution })
        });

        const data = await res.json();
        if (!data.success) throw new Error(data.error);

    } catch (e) {
        hideYtLine();
        showToast(e.message, 'danger');
    }
}

function showYtLine() {
    document.getElementById('ytThinProgress')?.classList.remove('d-none');
}

function hideYtLine() {
    document.getElementById('ytThinProgress')?.classList.add('d-none');
}

// =========================================================
// 4. DASHBOARD UI & PROGRESS MANAGEMENT
// =========================================================

function formatBytes(bytes, decimals = 2) {
    if (!+bytes) return '0 B';
    if (typeof bytes === 'string') return bytes;

    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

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

function updateDownloadUI(data) {
    if (cancelledIds.has(data.download_id)) return;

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
// 5. TASK CONTROL & FILE OPERATIONS
// =========================================================

function handleComplete(data) {
    if(cancelledIds.has(data.download_id)) return;

    if (data.mode === 'extract' || String(data.download_id || '').startsWith('ext_')) {
        if (data.file_id) activeExtractionFiles.delete(data.file_id);
        const extractBtn = data.file_id ? document.getElementById(`extract-btn-${data.file_id}`) : null;
        if (extractBtn) { extractBtn.disabled = false; extractBtn.innerHTML = '<i class="bi bi-music-note-list"></i>'; }
    }
    
    const el = document.getElementById(`download-${data.download_id}`);
    if (el) {
        el.classList.remove('paused');
        
        const bar = el.querySelector('.progress-bar');
        const percentEl = el.querySelector('.percent'); 
        const statusText = el.querySelector('.status-text');

        if (bar) {
            bar.classList.remove('progress-bar-animated', 'progress-bar-striped', 'bg-info', 'bg-warning');
            bar.classList.add('bg-success');
            bar.style.width = '100%';
        }
        
        if (percentEl) {
            percentEl.innerText = '100%';
            percentEl.classList.remove('text-primary');
            percentEl.classList.add('text-success');
        }

        if (statusText) statusText.innerHTML = '<span class="text-success">Completed</span>';
        el.querySelector('.btn-group').innerHTML = `<a href="#" class="btn btn-sm btn-success disabled">Saved</a>`;
        
        loadSavedFiles();
        
        setTimeout(() => {
            el.style.opacity = '0';
            setTimeout(() => {
                el.remove();
                activeDownloadCount--;
                if (activeDownloadCount < 0) activeDownloadCount = 0;
                document.getElementById('activeCount').innerText = activeDownloadCount;

                if (activeDownloadCount === 0) {
                    const es = document.getElementById('emptyState');
                    if (es) es.style.display = 'block';
                }

                if (data.download_id.startsWith('yt_')) {
                    hideActiveDownloads();
                }
            }, 500);
        }, 3000);
    }
}

function handlePaused(data) {
    if(cancelledIds.has(data.download_id)) return;
    const el = document.getElementById(`download-${data.download_id}`);
    if (el) {
        el.classList.add('paused');
        el.querySelector('.status-text').innerText = 'Paused';
        el.querySelector('.progress-bar').classList.remove('progress-bar-animated');
        el.querySelector('.btn-pause').style.display = 'none';
        el.querySelector('.btn-resume').style.display = 'inline-block';
        
        if (!data.silent) {
            showToast('Download paused', 'warning');
        }
    }
}


function handleError(data) {
     if(cancelledIds.has(data.download_id)) return;

    if (data.mode === 'extract' || String(data.download_id || '').startsWith('ext_')) {
        if (data.file_id) activeExtractionFiles.delete(data.file_id);
        const extractBtn = data.file_id ? document.getElementById(`extract-btn-${data.file_id}`) : null;
        if (extractBtn) { extractBtn.disabled = false; extractBtn.innerHTML = '<i class="bi bi-music-note-list"></i>'; }
    }

    const el = document.getElementById(`download-${data.download_id}`);
    if (el) {
        el.classList.add('error');
        el.querySelector('.progress-bar').classList.add('bg-danger');
        el.querySelector('.status-text').innerHTML = `<span class="text-danger">Error: ${data.error}</span>`;
        showToast(`Error: ${data.error}`, 'danger');
    }
}

let confirmCallback = null;
const confirmModalEl = document.getElementById('confirmModal');
const confirmModal = new bootstrap.Modal(confirmModalEl);
const confirmBtn = document.getElementById('confirmActionBtn');

function showConfirm(config, callback) {
    document.getElementById('modalTitle').textContent = config.title;
    document.getElementById('confirmMessage').textContent = config.message;
    confirmBtn.textContent = config.btnText;
    confirmBtn.className = 'btn px-4 ' + config.btnClass;
    document.getElementById('modalIcon').className = 'bi display-3 mb-3 d-block ' + config.iconClass;
    confirmCallback = callback;
    confirmModal.show();
}

if(confirmBtn) {
    confirmBtn.addEventListener('click', () => {
        if (confirmCallback) confirmCallback();
        confirmModal.hide();
    });
}

function pauseDownload(id) { 
    showConfirm({
        title: 'Pause Download?',
        message: 'Do you want to pause this download temporarily?',
        btnText: 'Pause',
        btnClass: 'btn-warning',
        iconClass: 'bi-pause-circle text-warning'
    }, () => { socket.emit('pause_download', {download_id: id}); });
}

function resumeDownload(id) { 
    const el = document.getElementById(`download-${id}`);
    if (el) {
        el.classList.remove('paused');
        el.querySelector('.btn-resume').style.display = 'none';
        
        if (!id.startsWith('yt_') && !id.startsWith('ext_')) {
            el.querySelector('.btn-pause').style.display = 'inline-block';
        }
        
        const statusText = el.querySelector('.status-text');
        if (statusText) {
            statusText.innerHTML = '<span class="text-primary fs-5"><i class="bi bi-arrow-down-circle bi-download-anim"></i></span>';
        }
    }
    socket.emit('resume_download', {download_id: id}); 
}


function cancelDownload(id) { 
    const el = document.getElementById(`download-${id}`);
    const isUploading = el && el.getAttribute('data-phase') === 'uploading';
    const isZipping = el && el.getAttribute('data-phase') === 'zipping';
    const isUnzipping = el && el.getAttribute('data-phase') === 'unzipping';
    const isYoutube = id.startsWith('yt_');
    
    let title, msg, btnText;
    
    if (isYoutube) {
        title = 'Cancel Stream?';
        msg = 'Stop streaming from YouTube?';
        btnText = 'Stop';
    } else {
        if (isUploading) {
            title = 'Cancel Uploading?';
            msg = 'Stop uploading to Google Drive? The file will be lost.';
            btnText = 'Cancel Upload';
        } else if (isZipping || isUnzipping) {
            title = 'Cancel Extraction?';
            msg = 'Stop the extraction process? Partial files will be discarded.';
            btnText = 'Stop Process';
        } else {
            title = 'Cancel Download?';
            msg = 'Are you sure? The partial file will be deleted.';
            btnText = 'Cancel Download';
        }
    }

    showConfirm({
        title: title,
        message: msg,
        btnText: btnText,
        btnClass: 'btn-danger',
        iconClass: 'bi-x-circle text-danger'
    }, () => {
        cancelledIds.add(id);
        
        if (isYoutube) {
            if(ytAbortControllers.has(id)) {
                ytAbortControllers.get(id).abort();
                ytAbortControllers.delete(id);
            }
        } else {
            socket.emit('cancel_download', {download_id: id});
        }
        
        if(el) {
            el.remove();
            activeDownloadCount--;
            if(activeDownloadCount < 0) activeDownloadCount = 0;
            document.getElementById('activeCount').innerText = activeDownloadCount;
            if(activeDownloadCount === 0) {
                const es = document.getElementById('emptyState');
                if(es) es.style.display = 'block';
            }
        }
    });
}



function deleteFile(fileId, filename) {
    showConfirm({
        title: 'Delete File?',
        message: `Permanently delete "${filename}"?`,
        btnText: 'Delete',
        btnClass: 'btn-danger',
        iconClass: 'bi-trash3 text-danger'
    }, () => {
        const innerEl = document.getElementById(`file-${fileId}`); 
        let outerEl = innerEl;
        
        if (innerEl) {
            const swipeParent = innerEl.closest('.swipe-container');
            
            if (swipeParent) {
                outerEl = swipeParent;
                
                const swipeBg = swipeParent.querySelector('.swipe-background');
                if (swipeBg) swipeBg.style.display = 'none';
                
                innerEl.style.transition = 'transform 0.3s ease';
                innerEl.style.transform = 'translateX(0)';
            }
            
            setTimeout(() => {
                innerEl.classList.add('deleting-item');
            }, 300);
        }

        fetch('/delete_file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file_id: fileId })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                setTimeout(() => {
                    if (outerEl) outerEl.remove();
                    loadSavedFiles(); 
                }, 800);
            } else {
                showToast('Delete failed', 'danger');
                if (innerEl) innerEl.classList.remove('deleting-item');
            }
        });
    });
}

function confirmDeleteAudio(fileId, lang, parentName) {
    showConfirm({
        title: 'Delete Audio Track?',
        message: `Permanently delete the "${lang}" audio track for "${parentName}"?`,
        btnText: 'Delete Track',
        btnClass: 'btn-danger',
        iconClass: 'bi-trash3 text-danger'
    }, () => {
        
        showToast(`Deleting ${lang} track...`, 'info');

        fetch('/delete_file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file_id: fileId })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                showToast(`Audio track "${lang}" deleted successfully.`, 'success');
                loadSavedFiles(); 
            } else {
                showToast('Failed to delete audio track.', 'danger');
            }
        })
        .catch(err => {
            console.error(err);
            showToast('Network error while deleting.', 'danger');
        });
    });
}

// =========================================================
// 6. INPUT UTILITIES & VALIDATION
// =========================================================

function showToast(msg, type='primary') {
    const toastEl = document.getElementById('liveToast');
    const toast = new bootstrap.Toast(toastEl);
    
    document.getElementById('toastBody').innerText = msg;
    
    toastEl.className = `toast align-items-center text-white bg-${type} border-0`;
    
    toast.show();
}

async function pasteText(id) {
    try {
        const text = await navigator.clipboard.readText();
        const el = document.getElementById(id);
        el.value = text;
        
        if(id === 'url') debounceDirectUrl(true);
        if(id === 'gdriveUrl') debounceConvertGDrive(true);
        if(id === 'torrentUrl' || id === 'ytUrl') {
            el.focus(); 
        }
    } catch(e) { 
        showToast('Clipboard access denied or empty', 'warning'); 
    }
}

function detectFilename() {
    const inputUrlEl = document.getElementById('url');
    const url = inputUrlEl.value.trim();
    const wrapper = document.getElementById('filenamePreviewWrapper');
    const preview = document.getElementById('filenamePreview');
    const displayMode = document.getElementById('previewModeDisplay');
    const input = document.getElementById('customFilename');
    const zipWrapper = document.getElementById('extractZipWrapper');
    const zipCheck = document.getElementById('extractZipCheck');

    if(!url) {
        if(wrapper) wrapper.style.display = 'none';
        preview.innerText = '';
        if(zipWrapper) zipWrapper.style.display = 'none';
        if(zipCheck) zipCheck.checked = false;
        return;
    }

    fetch('/detect_filename', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({url})
    })
    .then(r => r.json())
    .then(data => {
        if(inputUrlEl.value.trim() === '') return;
        
        if(data.success) {
            preview.innerText = data.filename;
            wrapper.style.display = 'block';
            
            if (input.style.display !== 'block') {
                displayMode.style.display = 'flex';
                input.style.display = 'none';
                input.value = '';
            }

            if (zipWrapper) {
                const lowerName = (data.filename || '').toLowerCase();
                const lowerUrl = url.toLowerCase();
                
                if (lowerName.endsWith('.zip') || lowerUrl.endsWith('.zip')) {
                    zipWrapper.style.display = 'block';
                } else {
                    zipWrapper.style.display = 'none';
                    if(zipCheck) zipCheck.checked = false;
                }
            }
        }
    });
}

let directUrlDebounceTimer;
function debounceDirectUrl(immediate = false) {
     clearTimeout(directUrlDebounceTimer);
     if(immediate) validateDirectUrl();
     else directUrlDebounceTimer = setTimeout(validateDirectUrl, 800);
}

function validateDirectUrl() {
     const input = document.getElementById('url');
     const url = input.value.trim();
     
     if(!url) {
         document.getElementById('filenamePreviewWrapper').style.display = 'none';
         return;
     }
     
     const isUrl = url.match(/^(http|https):\/\/[^ "]+$/);
     if (!isUrl) {
         input.classList.add('shake-invalid');
         setTimeout(() => input.classList.remove('shake-invalid'), 400);
         showToast('Invalid URL', 'warning');
         return;
     }
     
     detectFilename();
}

let debounceTimer;
function debounceConvertGDrive(immediate = false) {
    clearTimeout(debounceTimer);
    if(immediate) validateAndConvert();
    else debounceTimer = setTimeout(validateAndConvert, 800);
}

function validateAndConvert() {
    const input = document.getElementById('gdriveUrl');
    const url = input.value.trim();
    const resultDiv = document.getElementById('gdriveResult');
    
    if (!url) {
        resultDiv.style.display = 'none';
        return;
    }

    let fileId = null;
    const patterns = [/\/file\/d\/([^/]+)/, /id=([^&]+)/, /\/open\?id=([^&]+)/];
    for (let p of patterns) {
        let m = url.match(p);
        if (m) { fileId = m[1]; break; }
    }

    if (!fileId) {
        input.classList.add('shake-invalid');
        setTimeout(() => input.classList.remove('shake-invalid'), 400);
        showToast('Invalid Google Drive Link', 'warning');
        resultDiv.style.display = 'none';
        return;
    }

    const directLink = `https://drive.google.com/uc?export=download&id=${fileId}`;
    
    document.getElementById('gdriveFilenameDisplay').innerText = directLink;
    document.getElementById('hiddenDirectLink').value = directLink;
    resultDiv.style.display = 'block';
}

function copyGDriveLink() {
    const link = document.getElementById('hiddenDirectLink').value;
    if(link) {
        navigator.clipboard.writeText(link).then(() => showToast('Direct Link Copied!', 'success'));
    }
}

// =========================================================
// 7. LIBRARY & SAVED FILES MANAGEMENT
// =========================================================

function getFileIcon(filename) {
    if (!filename) return 'bi-file-earmark-fill text-secondary';
    const ext = filename.split('.').pop().toLowerCase();
    
    const iconMap = {
        'zip': 'bi-file-earmark-zip-fill text-warning',
        'rar': 'bi-file-earmark-zip-fill text-warning',
        '7z': 'bi-file-earmark-zip-fill text-warning',
        'tar': 'bi-file-earmark-zip-fill text-warning',
        'gz':  'bi-file-earmark-zip-fill text-warning',
        'bz2': 'bi-file-earmark-zip-fill text-warning',
        'mp4': 'bi-file-earmark-play-fill text-danger',
        'mkv': 'bi-file-earmark-play-fill text-danger',
        'webm':'bi-file-earmark-play-fill text-danger',
        'mov': 'bi-file-earmark-play-fill text-danger',
        'avi': 'bi-file-earmark-play-fill text-danger',
        'm4v': 'bi-file-earmark-play-fill text-danger',
        'mp3': 'bi-file-earmark-music-fill text-info',
        'wav': 'bi-file-earmark-music-fill text-info',
        'm4a': 'bi-file-earmark-music-fill text-info',
        'flac':'bi-file-earmark-music-fill text-info',
        'aac': 'bi-file-earmark-music-fill text-info',
        'doc': 'bi-file-earmark-word-fill text-primary',
        'docx':'bi-file-earmark-word-fill text-primary',
        'pdf': 'bi-file-earmark-pdf-fill text-danger',
        'xls': 'bi-file-earmark-excel-fill text-success',
        'xlsx':'bi-file-earmark-excel-fill text-success',
        'ppt': 'bi-file-earmark-ppt-fill text-warning',
        'pptx':'bi-file-earmark-ppt-fill text-warning',
        'txt': 'bi-file-earmark-text-fill text-secondary',
        'jpg': 'bi-file-earmark-image-fill text-success',
        'jpeg':'bi-file-earmark-image-fill text-success',
        'png': 'bi-file-earmark-image-fill text-success',
        'gif': 'bi-file-earmark-image-fill text-success',
        'webp':'bi-file-earmark-image-fill text-success',
        'py': 'bi-file-earmark-code-fill text-primary',
        'js': 'bi-file-earmark-code-fill text-warning',
        'html':'bi-file-earmark-code-fill text-danger',
        'css': 'bi-file-earmark-code-fill text-info'
    };
    return iconMap[ext] || 'bi-file-earmark-fill text-secondary';
}

function isVideo(filename) {
    if (!filename) return false;
    const ext = filename.split('.').pop().toLowerCase();
    return ['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v'].includes(ext);
}

function buildIntentLink(fileUrl, title) {
    let rawUrl = fileUrl.replace(/^https?:\/\//, '');
    const scheme = fileUrl.startsWith('https') ? 'https' : 'http';
    return `intent://${rawUrl}#Intent;scheme=${scheme};action=android.intent.action.VIEW;type=video/*;S.title=${encodeURIComponent(title)};end`;
}

function toggleFolder(folderId) {
    const childContainer = document.getElementById(`children-${folderId}`);
    const icon = document.getElementById(`icon-${folderId}`);
    const folderElement = document.getElementById(`file-${folderId}`);
    
    if (!childContainer || !icon || !folderElement) return;

    let parentList;
    if (folderElement.parentElement.classList.contains('swipe-container')) {
        parentList = folderElement.parentElement.parentElement; 
    } else {
        parentList = folderElement.parentElement; 
    }

    if (parentList) {
        Array.from(parentList.children).forEach(siblingNode => {
            let sibFileEl = null;
            
            if (siblingNode.classList.contains('swipe-container')) {
                sibFileEl = siblingNode.querySelector('.swipe-content');
            } else if (siblingNode.id && siblingNode.id.startsWith('file-')) {
                sibFileEl = siblingNode;
            }

            if (sibFileEl && sibFileEl.id !== folderElement.id) {
                const sibId = sibFileEl.id.replace('file-', '');
                const sibChildContainer = document.getElementById(`children-${sibId}`);
                
                if (sibChildContainer && !sibChildContainer.classList.contains('d-none')) {
                    sibChildContainer.classList.add('d-none');
                    
                    const sibIcon = document.getElementById(`icon-${sibId}`);
                    if (sibIcon) sibIcon.className = 'bi bi-folder-fill text-warning fs-5 me-2';
                    
                    const sibArrow = sibFileEl.querySelector('.bi-chevron-up');
                    if (sibArrow) sibArrow.className = 'bi bi-chevron-down ms-auto text-muted small flex-shrink-0';

                    const openNestedFolders = sibChildContainer.querySelectorAll('div[id^="children-"]:not(.d-none)');
                    openNestedFolders.forEach(nestedContainer => {
                        nestedContainer.classList.add('d-none');
                        
                        const nestedId = nestedContainer.id.replace('children-', '');
                        const nestedIcon = document.getElementById(`icon-${nestedId}`);
                        if (nestedIcon) nestedIcon.className = 'bi bi-folder-fill text-warning fs-5 me-2';
                        
                        const nestedBtn = nestedContainer.previousElementSibling;
                        if (nestedBtn) {
                            const nestedArrow = nestedBtn.querySelector('.bi-chevron-up');
                            if (nestedArrow) nestedArrow.className = 'bi bi-chevron-down ms-auto text-muted small flex-shrink-0';
                        }
                    });
                }
            }
        });
    }

    const arrow = folderElement.querySelector('.bi-chevron-down, .bi-chevron-up');
    if (childContainer.classList.contains('d-none')) {
        childContainer.classList.remove('d-none');
        icon.className = 'bi bi-folder2-open text-warning fs-5 me-2';
        if (arrow) arrow.className = 'bi bi-chevron-up ms-auto text-muted small flex-shrink-0';
    } else {
        childContainer.classList.add('d-none');
        icon.className = 'bi bi-folder-fill text-warning fs-5 me-2';
        if (arrow) arrow.className = 'bi bi-chevron-down ms-auto text-muted small flex-shrink-0';
    }
}

let isLibraryLocked = true;
let lockedFolders = JSON.parse(localStorage.getItem('bolt_locked_folders')) || [];
let captchaExpectedAnswer = '';
let currentLibraryPage = 1;
let subtitleUploadTargetId = null;

function triggerSubtitleUpload(fileId) {
    subtitleUploadTargetId = fileId;
    document.getElementById('librarySubFileInput').click();
}

function loadSavedFiles(page = currentLibraryPage) {
    currentLibraryPage = page;
    const refreshIcon = document.getElementById('refreshIcon');
    if (refreshIcon) refreshIcon.classList.add('rotate-anim');

    const c = document.getElementById('savedFilesList');
    if (!c) return;

    function renderSkeleton(count = 5) {
        let html = '';
        for (let i = 0; i < count; i++) {
            html += `
                <div class="skeleton-item skeleton-pulse">
                    <div class="skeleton-icon"></div>
                    <div style="flex-grow: 1;">
                        <div class="skeleton-line medium"></div>
                        <div class="skeleton-line short" style="margin-top: 0.3rem;"></div>
                        <div class="d-flex gap-2 mt-1">
                            <div class="skeleton-line" style="width: 20%;"></div>
                            <div class="skeleton-line" style="width: 20%;"></div>
                            <div class="skeleton-line" style="width: 20%;"></div>
                        </div>
                    </div>
                </div>
            `;
        }
        c.innerHTML = html;
    }
    renderSkeleton(6);

    const startTime = Date.now();

    fetch(`/list_files?page=${page}&sort=${currentSortOrder}&locked=${isLibraryLocked}`)
    .then(r => r.json())
    .then(data => {
        const elapsed = Date.now() - startTime;
        const minDisplay = 300;
        const delay = Math.max(0, minDisplay - elapsed);

        setTimeout(() => {
            window.currentLibraryFiles = data.files;
            if (data.files.length === 0 && data.page === 1) {
                c.innerHTML = '<div class="text-center text-muted p-3 small">No active downloads finished yet.</div>';
            } else {
                const activeExtractions = activeExtractionFiles;

                const generateHtml = (file, level = 0) => {
                    if (file.is_folder) {
                        const childrenHtml = (file.children || []).map(child => generateHtml(child, level + 1)).join('');
                        
                        if (level === 0) {
                            const isFolderLocked = lockedFolders.includes(file.gdrive_id);
                            const hideClass = (isFolderLocked && isLibraryLocked) ? 'locked-item-hidden' : '';

                            return `
                            <div class="swipe-container root-folder-swipe mb-2 ${hideClass}" data-id="${file.gdrive_id}" data-name="${file.name.replace(/'/g, "\\'")}">
                                <div class="swipe-background-lock" onclick="toggleFolderLock('${file.gdrive_id}', '${file.name.replace(/'/g, "\\'")}')">
                                    <i class="bi ${isFolderLocked ? 'bi-unlock-fill' : 'bi-lock-fill'}"></i>
                                </div>
                                <div class="swipe-background" onclick="deleteFile('${file.gdrive_id}', '${file.name.replace(/'/g, "\\'")}')">
                                    <i class="bi bi-trash3-fill"></i>
                                </div>
                                <div class="swipe-content card m-0" id="file-${file.gdrive_id}">
                                    <div class="card-body p-0 position-relative">
                                        <button class="btn text-start w-100 p-2 d-flex align-items-center shadow-none border-0 bg-transparent text-body" onclick="toggleFolder('${file.gdrive_id}')" title="${file.name}">
                                            <i id="icon-${file.gdrive_id}" class="bi bi-folder-fill text-warning fs-5 me-2 flex-shrink-0"></i>
                                            <div class="d-flex align-items-center flex-grow-1 overflow-hidden me-2" style="min-width: 0;">
                                                <span class="fw-bold text-truncate" style="font-size: 0.75rem;">${file.name}</span>
                                                <span class="badge bg-secondary ms-2 flex-shrink-0" style="font-size: 0.65rem;">${(file.children && file.children.length > 0) ? file.children.length + ' items' : 'Empty'}</span>
                                            </div>
                                            <i class="bi bi-chevron-down ms-auto text-muted small flex-shrink-0"></i>
                                        </button>
                                        <div id="children-${file.gdrive_id}" class="d-none px-2 pb-1 border-start ms-3">
                                            ${childrenHtml}
                                        </div>
                                    </div>
                                </div>
                            </div>`;
                        } else {
                            return `
                            <div class="card mb-1 border-0" id="file-${file.gdrive_id}" style="background: rgba(0,0,0,0.02); margin-left: ${level * 10}px;">
                                <div class="card-body p-0 position-relative">
                                    <button class="btn text-start w-100 p-2 d-flex align-items-center shadow-none border-0 bg-transparent text-body" onclick="toggleFolder('${file.gdrive_id}')" title="${file.name}">
                                        <i id="icon-${file.gdrive_id}" class="bi bi-folder-fill text-warning fs-5 me-2 flex-shrink-0"></i>
                                        <div class="d-flex align-items-center flex-grow-1 overflow-hidden me-2" style="min-width: 0;">
                                            <span class="fw-bold text-truncate" style="font-size: 0.75rem;">${file.name}</span>
                                            <span class="badge bg-secondary ms-2 flex-shrink-0" style="font-size: 0.65rem;">${(file.children && file.children.length > 0) ? file.children.length + ' items' : 'Empty'}</span>
                                        </div>
                                        <i class="bi bi-chevron-down ms-auto text-muted small flex-shrink-0"></i>
                                    </button>
                                    <div id="children-${file.gdrive_id}" class="d-none px-2 pb-1 border-start ms-3">
                                        ${childrenHtml}
                                    </div>
                                </div>
                            </div>`;
                        }
                    } else {
                        const iconClass = getFileIcon(file.name);
                        const showPlay = isVideo(file.name);
                        const langs = file.audio_langs_data || [];
                        let langTags = '';
                        if (langs.length > 0 || file.has_subs) {
                            langTags = `<div class="d-flex gap-1 mt-1 flex-wrap">`;
                            if (langs.length > 0) {
                                langTags += langs.map(l => `
                                    <div class="position-relative d-inline-block me-2 mb-1 mt-1">
                                        <span class="badge bg-primary border border-primary bg-opacity-10 text-primary pointer-event" 
                                              style="font-size:0.65rem; cursor:pointer;" 
                                              onclick="event.stopPropagation(); openPlayer('${file.name.replace(/'/g, "\\'")}', '${file.gdrive_id}', '${l.id}', '${l.lang}');">
                                            <i class="bi bi-music-note me-1"></i>${l.lang}
                                        </span>
                                        <button type="button" class="btn btn-sm text-danger position-absolute top-0 start-100 translate-middle p-0 border-0 bg-transparent lh-1" 
                                                style="font-size: 0.75rem; z-index: 2; width: 14px; height: 14px; display: flex; align-items: center; justify-content: center;" 
                                                onclick="event.stopPropagation(); confirmDeleteAudio('${l.id}', '${l.lang}', '${file.name.replace(/'/g, "\\'")}');">
                                            <i class="bi bi-x-circle-fill" style="margin-top: -1px;"></i>
                                        </button>
                                    </div>
                                `).join('');
                            }
                            if (file.has_subs) {
                                langTags += `
                                    <div class="position-relative d-inline-block me-2 mb-1 mt-1">
                                        <span class="badge bg-info border border-info bg-opacity-10 text-info" style="font-size:0.65rem; cursor:default;">
                                            <i class="bi bi-chat-left-text me-1"></i>SUBS
                                        </span>
                                    </div>
                                `;
                            }
                            langTags += `</div>`;
                        }
                        const downloadBtn = file.gdrive_id ? `<a href="/download_drive/${file.gdrive_id}" class="btn btn-sm btn-outline-success border-0 p-0 px-1" style="font-size: 0.75rem;"><i class="bi bi-cloud-download"></i></a>` : '';
                        const playBtn = showPlay ? `<button class="btn btn-sm btn-outline-primary border-0 p-0 px-1" style="font-size: 0.75rem;" onclick="openPlayer('${file.name.replace(/'/g, "\\'")}', '${file.gdrive_id}')"><i class="bi bi-play-circle-fill"></i></button>` : '';
                        
                        let extractBtn = '';
                        const isExtracting = activeExtractions.has(file.gdrive_id);

                        if (showPlay) {
                            if (isExtracting) {
                                extractBtn = `<button class="btn btn-sm btn-outline-warning border-0 p-0 px-1" style="font-size: 0.75rem;" disabled><div class="spinner-border spinner-border-sm text-secondary" role="status"></div></button>`;
                            } else if (file.has_audio) {
                                extractBtn = `<button class="btn btn-sm btn-outline-success border-0 p-0 px-1" style="font-size: 0.75rem; cursor: default;"><i class="bi bi-check-circle-fill"></i></button>`;
                            } else {
                                extractBtn = `<button id="extract-btn-${file.gdrive_id}" class="btn btn-sm btn-outline-warning border-0 p-0 px-1" style="font-size: 0.75rem;" onclick="extractAudio('${file.gdrive_id}', '${file.name.replace(/'/g, "\\'")}')"><i class="bi bi-music-note-list"></i></button>`;
                            }
                        }

                        let subUploadBtn = '';
                        if (langs.length > 0 && !file.has_subs) {
                            subUploadBtn = `<button class="btn btn-sm btn-outline-info border-0 p-0 px-1" style="font-size: 0.75rem;" onclick="triggerSubtitleUpload('${file.gdrive_id}')" title="Upload Subtitles"><i class="bi bi-cloud-upload"></i></button>`;
                        }

                        return `
                        <div class="p-1 d-flex align-items-center border-bottom border-light" id="file-${file.gdrive_id}" style="margin-left: ${level * 10}px;">
                            <span class="me-2 flex-shrink-0" style="font-size: 1.1rem;"><i class="bi ${iconClass}"></i></span>
                            <div class="w-100 overflow-hidden" style="min-width: 0;">
                                <div class="fw-bold text-truncate lh-1" style="font-size: 0.75rem;" title="${file.name}">${file.name}</div>
                                ${langTags}
                                <div class="d-flex align-items-center justify-content-between mt-1">
                                    <span class="text-muted flex-shrink-0" style="font-size: 0.65rem;">${formatBytes(file.size)}</span>
                                    <div class="d-flex gap-1 flex-wrap justify-content-end flex-grow-1 ms-2">
                                        ${extractBtn}
                                        ${subUploadBtn}
                                        ${downloadBtn}
                                        ${playBtn}
                                        <button class="btn btn-sm btn-outline-danger border-0 p-0 px-1" style="font-size: 0.75rem;" onclick="deleteFile('${file.gdrive_id}', '${file.name.replace(/'/g, "\\'")}')"><i class="bi bi-trash"></i></button>
                                    </div>
                                </div>
                            </div>
                        </div>`;
                    }
                };

                let html = data.files.map(f => generateHtml(f)).join('');

                if (data.total_pages > 1) {
                    let paginationHtml = `
                    <div class="d-flex justify-content-between align-items-center mt-3 pt-2 border-top">
                        <button class="btn btn-sm btn-outline-primary" ${data.page <= 1 ? 'disabled' : ''} onclick="loadSavedFiles(${data.page - 1})">
                            <i class="bi bi-chevron-left"></i>
                        </button>
                        <span class="text-muted small fw-bold">Page ${data.page} of ${data.total_pages}</span>
                        <button class="btn btn-sm btn-outline-primary" ${data.page >= data.total_pages ? 'disabled' : ''} onclick="loadSavedFiles(${data.page + 1})">
                            <i class="bi bi-chevron-right"></i>
                        </button>
                    </div>`;
                    html += paginationHtml;
                }

                c.innerHTML = html;
                attachSwipeListeners();
            }
            if (refreshIcon) refreshIcon.classList.remove('rotate-anim');
        }, delay);
    })
    .catch(err => {
        c.innerHTML = `<div class="text-center text-danger p-3 small">⚠️ Failed to load library. <a href="#" onclick="loadSavedFiles(${page})">Retry</a></div>`;
        if (refreshIcon) refreshIcon.classList.remove('rotate-anim');
    });
}

document.addEventListener('DOMContentLoaded', function() {
    const fileInput = document.getElementById('librarySubFileInput');
    if (fileInput) {
        fileInput.addEventListener('change', function() {
            if (this.files.length === 0 || !subtitleUploadTargetId) return;
            const file = this.files[0];
            const formData = new FormData();
            formData.append('file', file);

            showToast('Uploading subtitle...', 'info');

            fetch(`/upload_sub/${subtitleUploadTargetId}`, {
                method: 'POST',
                body: formData
            })
            .then(r => r.json())
            .then(data => {
                if (data.success) {
                    showToast('Subtitle uploaded successfully!', 'success');
                    loadSavedFiles();
                } else {
                    showToast('Upload failed: ' + (data.error || 'Unknown error'), 'danger');
                }
            })
            .catch(err => {
                activeExtractionFiles.delete(fileId);
        showToast('Network error', 'danger');
            })
            .finally(() => {
                this.value = '';
                subtitleUploadTargetId = null;
            });
        });
    }
});

function attachSwipeListeners() {
    document.querySelectorAll('.root-folder-swipe').forEach(container => {
        const content = container.querySelector('.swipe-content');

        let startX = 0;
        let currentX = 0;
        let isDragging = false;

        const maxSwipe = 80;
        const swipeThreshold = 60;

        content.addEventListener('touchstart', (e) => {
            const folderId = container.dataset.id;
            const children = document.getElementById(`children-${folderId}`);

            if (children && !children.classList.contains('d-none')) {
                isDragging = false;
                return;
            }

            startX = e.touches[0].clientX;
            currentX = 0;
            isDragging = true;
            content.style.transition = 'none';
        }, { passive: true });

        content.addEventListener('touchmove', (e) => {
            if (!isDragging) return;

            currentX = e.touches[0].clientX - startX;

            let translate = Math.max(-maxSwipe, Math.min(currentX, maxSwipe));
            content.style.transform = `translateX(${translate}px)`;

            if (translate < -10) {
                container.classList.add('is-swiping');
                container.classList.remove('is-swiping-right');
            } else if (translate > 10) {
                container.classList.add('is-swiping-right');
                container.classList.remove('is-swiping');
            } else {
                container.classList.remove('is-swiping', 'is-swiping-right');
            }
        }, { passive: true });

        content.addEventListener('touchend', () => {
            if (!isDragging) return;

            isDragging = false;
            content.style.transition = 'transform .25s ease';

            if (currentX <= -swipeThreshold) {
                content.style.transform = `translateX(-${maxSwipe}px)`;
                container.classList.add('is-swiping');
                container.classList.remove('is-swiping-right');
            } else if (currentX >= swipeThreshold) {
                content.style.transform = `translateX(${maxSwipe}px)`;
                container.classList.add('is-swiping-right');
                container.classList.remove('is-swiping');
            } else {
                content.style.transform = 'translateX(0)';
                setTimeout(() => {
                    container.classList.remove('is-swiping', 'is-swiping-right');
                }, 250);
            }
        });
    });
}

function toggleFolderLock(folderId, folderName) {
    const item = document.getElementById(`file-${folderId}`);
    const container = document.querySelector(`.swipe-container[data-id="${folderId}"]`);
    
    if (item) {
        item.style.transition = 'transform 0.3s ease';
        item.style.transform = 'translateX(0)';
    }
    if (container) {
        container.classList.remove('is-swiping', 'is-swiping-right');
    }

    const isCurrentlyLocked = lockedFolders.includes(folderId);
    const actionText = isCurrentlyLocked ? 'Unlock' : 'Lock';
    const iconClass = isCurrentlyLocked ? 'bi-unlock-fill text-warning' : 'bi-lock-fill text-warning';

    showConfirm({
        title: `${actionText} Folder?`,
        message: `Are you sure you want to ${actionText.toLowerCase()} "${folderName}"?`,
        btnText: actionText,
        btnClass: 'btn-warning',
        iconClass: iconClass
    }, () => {
        fetch('/toggle_lock', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ folder_id: folderId })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                lockedFolders = data.locked_folders;
                localStorage.setItem('bolt_locked_folders', JSON.stringify(lockedFolders));
                
                // ✅ Reset to page 1 to ensure the unlocked folder is visible
                loadSavedFiles(1);
                updateGlobalLockUI();
                
                const isLocked = lockedFolders.includes(folderId);
                showToast(isLocked ? 'Folder locked' : 'Folder unlocked', isLocked ? 'warning' : 'success');
            } else {
                showToast('Failed to toggle lock', 'danger');
            }
        })
        .catch(err => {
            showToast('Network error', 'danger');
        });
    });
}

function triggerUnlockCaptcha() {
    if (!isLibraryLocked) {
        isLibraryLocked = true;
        updateGlobalLockUI();
        loadSavedFiles();
        showToast('Folders locked securely.', 'info');
        return;
    }
    
    // Generate a random 6-character alphanumeric string
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let captchaStr = '';
    for (let i = 0; i < 6; i++) {
        captchaStr += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    
    captchaExpectedAnswer = captchaStr;
    
    document.getElementById('captchaQuestion').innerText = `Type this exact code: ${captchaStr}`;
    
    const inputEl = document.getElementById('captchaAnswer');
    inputEl.value = '';
    inputEl.type = 'text'; // Ensures the input accepts letters even if HTML was set to "number"
    
    const captchaModal = new bootstrap.Modal(document.getElementById('captchaModal'));
    captchaModal.show();
}

function verifyCaptcha() {
    // We remove parseInt so it reads the exact string the user typed
    const userAnswer = document.getElementById('captchaAnswer').value.trim();
    
    // Strict equality check (case-sensitive)
    if (userAnswer === captchaExpectedAnswer) {
        isLibraryLocked = false;
        
        const modalEl = document.getElementById('captchaModal');
        bootstrap.Modal.getInstance(modalEl).hide();
        
        updateGlobalLockUI();
        loadSavedFiles();
        showToast('Locked folders revealed!', 'success');
    } else {
        const inputEl = document.getElementById('captchaAnswer');
        inputEl.classList.add('shake-invalid');
        setTimeout(() => inputEl.classList.remove('shake-invalid'), 400);
        showToast('Incorrect CAPTCHA. Try again.', 'danger');
    }
}


function updateGlobalLockUI() {
    const icon = document.getElementById('globalLockIcon');
    if (isLibraryLocked) {
        icon.className = 'bi bi-lock-fill fs-6 text-danger';
    } else {
        icon.className = 'bi bi-unlock-fill fs-6 text-success';
    }
}

function extractAudio(fileId, filename) {
    const btn = document.getElementById(`extract-btn-${fileId}`);
    
    if(btn) {
        btn.innerHTML = '<div class="spinner-border spinner-border-sm text-secondary" role="status"></div>';
        btn.disabled = true;
    }

    showToast(`Queued extraction for ${filename}...`, 'info');

    const convertHQ = localStorage.getItem('convertHQAudio') === 'true';
    activeExtractionFiles.add(fileId);

    fetch('/extract_audio_manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
            file_id: fileId,
            filename: filename,
            convert_hq: convertHQ 
        })
    })
    .then(r => r.json())
    .then(data => {
        if (data.success) {
            showToast('Extraction task started!', 'success');
            
            switchView('dashboard');
            showActiveDownloads();
            
        } else {
            activeExtractionFiles.delete(fileId);
            showToast('Failed to start: ' + data.error, 'danger');
            if(btn) {
                btn.innerHTML = '<i class="bi bi-music-note-list"></i>';
                btn.disabled = false;
            }
        }
    })
    .catch(err => {
        activeExtractionFiles.delete(fileId);
        showToast('Network error', 'danger');
        if(btn) {
            btn.innerHTML = '<i class="bi bi-music-note-list"></i>';
            btn.disabled = false;
        }
    });
}

function extractZip(fileId, filename) {
    const btn = document.getElementById(`extract-zip-btn-${fileId}`);
    
    if(btn) {
        btn.innerHTML = '<div class="spinner-border spinner-border-sm text-secondary" role="status"></div>';
        btn.disabled = true;
    }

    showToast(`Queued extraction for ${filename}...`, 'info');

    fetch('/extract_zip_manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
            file_id: fileId,
            filename: filename
        })
    })
    .then(r => r.json())
    .then(data => {
        if (data.success) {
            showToast('Zip extraction task started!', 'success');
            
            switchView('dashboard');
            showActiveDownloads();
            
        } else {
            activeExtractionFiles.delete(fileId);
            showToast('Failed to start: ' + data.error, 'danger');
            if(btn) {
                btn.innerHTML = '<i class="fas fa-file-archive"></i>';
                btn.disabled = false;
            }
        }
    })
    .catch(err => {
        showToast('Network error', 'danger');
        if(btn) {
            btn.innerHTML = '<i class="fas fa-file-archive"></i>';
            btn.disabled = false;
        }
    });
}

// =========================================================
// 8. MEDIA PLAYER CONTROLLER
// =========================================================

const video = document.getElementById('video');
const wrapper = document.getElementById('wrapper');
const rotator = document.getElementById('rotator');
const controls = document.getElementById('controls');
const videoTitle = document.getElementById('videoTitle');
const centerPlayBtn = document.getElementById('centerPlayBtn');

const progressBg = document.getElementById('progressBg');
const progressFill = document.getElementById('progressFill');
const zoomIcon = document.getElementById('zoomIcon');
const zoomBtn = document.getElementById('zoomBtn'); 
const speedBtn = document.getElementById('speedBtn');
const qualityBtn = document.getElementById('qualityBtn');
const volSlider = document.getElementById('volSlider');
const muteBtn = document.getElementById('muteBtn');
const closePlayerBtn = document.getElementById('closePlayerBtn');

const playerSkeleton = document.getElementById('playerSkeleton');
let isSkeletonVisible = false;
let skeletonHidden = false;
let audioSyncComplete = false;

let playerModalInstance = null;
let hideTimer;
let controlHideTimer;
let isHoveringControls = false;
let isOverlay = false; 
let isRotated = false;
let zoomIdx = 0;
let subOffset = 0;
let subtitleSyncSaveTimer = null;
const zoomModes = ['contain', 'fill', 'cover', 'smart-crop']; 
const zoomIcons = ['fa-expand', 'fa-arrows-alt-h', 'fa-compress-arrows-alt', 'fa-crop'];

let externalAudio = new Audio();
let availableAudioTracks = []; 
let currentAudioIdx = 0;
let syncInterval; 
const SYNC_THRESHOLD = 0.050;

// Skeleton control functions
function showSkeleton() {
    if (playerSkeleton) {
        playerSkeleton.classList.remove('hidden');
        isSkeletonVisible = true;
        skeletonHidden = false;
        // Immediately hide all controls (bottom bar, center play, title, close)
        hideControls(true);
    }
}

function hideSkeleton() {
    if (!skeletonHidden && isSkeletonVisible) {
        if (playerSkeleton) playerSkeleton.classList.add('hidden');
        isSkeletonVisible = false;
        skeletonHidden = true;
        // Do NOT show controls automatically.
        // They will only appear when the user clicks/taps.
    }
}


function onWaiting() {
    if (!video.paused && !video.ended) {
        showSkeleton();
    }
}

function onPlaying() {
    if (audioSyncComplete) {
        hideSkeleton();
    }
}

function loadExternalAudioTracks(driveId) {
    const menu = document.getElementById('audioMenu');
    const audioBtn = menu ? menu.previousElementSibling : null;
    availableAudioTracks = [{
        label: 'D',
        localId: null,
        driveId: null
    }];
    currentAudioIdx = 0;
    if (audioBtn) {
        audioBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
        audioBtn.onclick = null;
    }
    try {
        fetch(`/get_folder_audio/${driveId}`)
            .then(res => res.json())
            .then(tracks => {
                if (Array.isArray(tracks)) {
                    tracks.forEach(track => {
                        let shortCode = 'TRK';
                        const match = track.name.match(/audio-track-([a-z0-9]+)/i);
                        if (match) shortCode = match[1].toUpperCase().substring(0, 3);
                        let existing = availableAudioTracks.find(t => t.label === shortCode);
                        if (existing) {
                            if (track.source === 'local') existing.localId = track.id;
                            else existing.driveId = track.id;
                        } else {
                            availableAudioTracks.push({
                                label: shortCode,
                                localId: track.source === 'local' ? track.id : null,
                                driveId: track.source === 'drive' ? track.id : null
                            });
                        }
                    });
                }
                let trackToSelect = availableAudioTracks[0];
                let elementToSelect = null;
                if (window.preferredAudioLabel) {
                    const foundTrack = availableAudioTracks.find(t => t.label === window.preferredAudioLabel);
                    if (foundTrack) {
                        trackToSelect = foundTrack;
                    }
                }
                menu.innerHTML = '';
                availableAudioTracks.forEach((trackObj) => {
                    const div = document.createElement('div');
                    div.className = 'menu-opt';
                    div.innerText = trackObj.label;
                    if (trackObj.label === trackToSelect.label) {
                        div.classList.add('selected');
                        elementToSelect = div;
                    }
                    div.onclick = () => {
                        selectAudioTrack(trackObj, div);
                        toggleMenu('audioMenu');
                    };
                    menu.appendChild(div);
                });
                if (audioBtn) {
                    audioBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); cycleAudio(); };
                }
                selectAudioTrack(trackToSelect, elementToSelect);
            })
            .catch(err => {
                console.error("Audio Load Error:", err);
                if (audioBtn) {
                    audioBtn.innerHTML = '<span class="btn-text">D</span>';
                    audioBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); cycleAudio(); };
                }
                menu.innerHTML = '';
                const div = document.createElement('div');
                div.className = 'menu-opt selected';
                div.innerText = 'D';
                div.onclick = () => {
                    selectAudioTrack(availableAudioTracks[0], div);
                    toggleMenu('audioMenu');
                };
                menu.appendChild(div);
                selectAudioTrack(availableAudioTracks[0], null);
            });
    } catch (err) {
        console.error("Audio Load Error:", err);
        if (audioBtn) {
            audioBtn.innerHTML = '<span class="btn-text">D</span>';
            audioBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); cycleAudio(); };
        }
        menu.innerHTML = '';
        const div = document.createElement('div');
        div.className = 'menu-opt selected';
        div.innerText = 'D';
        div.onclick = () => {
            selectAudioTrack(availableAudioTracks[0], div);
            toggleMenu('audioMenu');
        };
        menu.appendChild(div);
        selectAudioTrack(availableAudioTracks[0], null);
    }
}

async function selectAudioTrack(trackObj, element) {
    window.preferredAudioLabel = trackObj.label;
    if (element) {
        document.querySelectorAll('#audioMenu .menu-opt').forEach(opt => opt.classList.remove('selected'));
        element.classList.add('selected');
    }
    const audioBtn = document.getElementById('audioMenu')?.previousElementSibling;
    if (audioBtn) audioBtn.innerHTML = `<span class="btn-text">${trackObj.label}</span>`;
    setPlayerSyncing(true);
    hideControls(true);
    video.pause();
    externalAudio.pause();
    externalAudio.oncanplaythrough = null;
    externalAudio.onerror = null;
    if (!trackObj.driveId) {
        video.muted = false;
        audioSyncComplete = true;
        setPlayerSyncing(false);
        hideSkeleton();
        await video.play().catch(() => {});
        if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
        showControls(3000);
        return;
    }
    const audioSrc = `/stream_drive/${trackObj.driveId}`;
    externalAudio.src = audioSrc;
    externalAudio.load();
    video.muted = true;
    const audioReady = new Promise((resolve, reject) => {
        const onReady = () => {
            externalAudio.removeEventListener('canplay', onReady);
            externalAudio.removeEventListener('error', onError);
            resolve();
        };
        const onError = (e) => {
            externalAudio.removeEventListener('canplay', onReady);
            externalAudio.removeEventListener('error', onError);
            reject(e);
        };
        externalAudio.addEventListener('canplay', onReady);
        externalAudio.addEventListener('error', onError);
    });

    const videoReady = new Promise((resolve) => {
        if (video.readyState >= 3) { resolve(); return; }
        const onCanPlay = () => {
            video.removeEventListener('canplay', onCanPlay);
            resolve();
        };
        video.addEventListener('canplay', onCanPlay);
        setTimeout(resolve, 3000);
    });
    try {
        await Promise.all([audioReady, videoReady]);
        externalAudio.currentTime = video.currentTime;
        externalAudio.playbackRate = video.playbackRate;
        await Promise.all([
            externalAudio.play(),
            video.play()
        ]);
        const drift = Math.abs(externalAudio.currentTime - video.currentTime);
        if (drift > 0.05) {
            externalAudio.currentTime = video.currentTime;
        }
        audioSyncComplete = true;
        setPlayerSyncing(false);
        hideSkeleton();
        showToast("Audio Synced Successfully", "success");
        if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
        showControls(3000);
    } catch (err) {
        console.error('Audio sync failed:', err);
        video.muted = false;
        audioSyncComplete = true;
        setPlayerSyncing(false);
        hideSkeleton();
        showToast("Audio track failed. Using default.", "danger");
        await video.play().catch(() => {});
        if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
        showControls(3000);
    }
}


function cycleAudio() {
    if (availableAudioTracks.length <= 1) {
        showToast("No other audio tracks", "info");
        return;
    }
    const currentTrackIdx = availableAudioTracks.findIndex(t => t.label === window.preferredAudioLabel);
    if (currentTrackIdx !== -1) {
        currentAudioIdx = currentTrackIdx;
    }
    currentAudioIdx = (currentAudioIdx + 1) % availableAudioTracks.length;
    const track = availableAudioTracks[currentAudioIdx];
    const menuItems = document.querySelectorAll('#audioMenu .menu-opt');
    let targetEl = null;
    menuItems.forEach(el => {
        if (el.innerText === track.label) targetEl = el;
    });
    selectAudioTrack(track, targetEl);
}

function setPlayerSyncing(isSyncing) {
    const bufferingIcon = document.getElementById('bufferingIcon');
    if (isSyncing) {
        if (bufferingIcon) bufferingIcon.style.display = 'block';
        showSkeleton(); // Shows the skeleton loader during seeking/buffering
        video.style.opacity = '0.5';
        hideControls(true);
    } else {
        if (bufferingIcon) bufferingIcon.style.display = 'none';
        hideSkeleton(); // Hides the skeleton loader when playback resumes
        video.style.opacity = '1';
    }
}



function snapSync() {
    if (externalAudio.src) {
        externalAudio.currentTime = video.currentTime;
        externalAudio.playbackRate = video.playbackRate;
    }
}

function manualSnapSync() {
    if (!externalAudio.src) {
        showToast("Using default audio (Sync not required)", "info");
        return;
    }
    setPlayerSyncing(true);
    video.wasPlayingBeforeSeek = !video.paused;
    video.pause();
    externalAudio.pause();
    externalAudio.currentTime = video.currentTime;
    externalAudio.playbackRate = video.playbackRate;
    
    // Check readiness immediately, no manual timeout delay
    ensureMediaReady();
}


function ensureMediaReady() {
    setPlayerSyncing(true);
    
    const checkReady = () => {
        const videoReady = video.readyState >= 3;
        const audioReady = !externalAudio.src || externalAudio.readyState >= 3;
        
        if (videoReady && audioReady) {
            // Final exact sync adjustment before playing to prevent initial tear
            if (externalAudio.src && Math.abs(externalAudio.currentTime - video.currentTime) > 0.05) {
                externalAudio.currentTime = video.currentTime;
            }
            
            externalAudio.playbackRate = video.playbackRate;
            
            if (video.wasPlayingBeforeSeek) {
                const p1 = video.play();
                const p2 = externalAudio.src ? externalAudio.play() : Promise.resolve();
                
                Promise.all([p1, p2]).then(() => {
                    setPlayerSyncing(false); // Hide skeleton ONLY when actually playing sync
                    video.wasPlayingBeforeSeek = false;
                }).catch(e => {
                    console.log("Auto-play interrupted", e);
                    setPlayerSyncing(false);
                });
            } else {
                setPlayerSyncing(false); // Hide skeleton
            }
            return true;
        }
        return false;
    };
    
    if (checkReady()) return;
    
    // Poll smoothly without a hard timeout limit until buffers are truly ready
    const interval = setInterval(() => {
        if (checkReady()) {
            clearInterval(interval);
        }
    }, 50);
}


video.addEventListener('play', () => {
    snapSync();
    if (externalAudio.src) externalAudio.play();
    hideControls(true);
});

video.addEventListener('pause', () => {
    if (externalAudio.src) externalAudio.pause();
    showControls();
});

video.addEventListener('ended', () => {
    const driveId = video.getAttribute('data-drive-id');
    const filename = videoTitle.innerText;
    const storageKey = driveId ? `resume_${driveId}` : `resume_${filename}`;
    localStorage.removeItem(storageKey);

    if (window.currentPlaylist && window.currentPlaylist.length > 0) {
        const currentIndex = window.currentPlaylist.findIndex(v => v.gdrive_id === driveId);
        if (currentIndex !== -1 && currentIndex + 1 < window.currentPlaylist.length) {
            const nextVid = window.currentPlaylist[currentIndex + 1];
            showToast(`Playing next episode: ${nextVid.name}`, "info");
            openPlayer(nextVid.name, nextVid.gdrive_id);
            return;
        }
    }

    closePlayer();
    showToast("Playback completed", "info");
});

video.addEventListener('ratechange', () => {
    externalAudio.playbackRate = video.playbackRate;
});

video.addEventListener('volumechange', () => {
    if (externalAudio.src) externalAudio.volume = video.volume;
});

video.addEventListener('seeking', () => {
    if (externalAudio.src && externalAudio.src !== window.location.href && externalAudio.src !== "") {
        externalAudio.pause();
        setPlayerSyncing(true);
    } else {
        setPlayerSyncing(true);
    }
});

video.addEventListener('seeked', () => {
    if (externalAudio.src && externalAudio.src !== window.location.href && externalAudio.src !== "") {
        snapSync();
        ensureMediaReady();
    } else {
        setPlayerSyncing(true);
        
        const checkNativeReady = () => {
            if (video.readyState >= 3) {
                setPlayerSyncing(false); // Hide skeleton only when native video is ready
                if (video.wasPlayingBeforeSeek || !video.paused) {
                    video.play().catch(e => console.log("Native Play Error:", e));
                }
                video.wasPlayingBeforeSeek = false;
            } else {
                requestAnimationFrame(checkNativeReady);
            }
        };
        
        checkNativeReady();
    }
});


video.addEventListener('waiting', () => {
    if (externalAudio.src) externalAudio.pause();
    setTimeout(() => {
        if (video.readyState < 3) setPlayerSyncing(true);
    }, 500);
});

video.addEventListener('playing', () => {
    setPlayerSyncing(false);
    if (externalAudio.src && externalAudio.paused && !video.paused) {
        snapSync();
        externalAudio.play();
    }
});

video.addEventListener('canplay', () => {
    if (!externalAudio.src || externalAudio.src === window.location.href) {
    }
});

if (controls) {
    controls.addEventListener('mouseenter', () => { 
        isHoveringControls = true; 
    });
    
    controls.addEventListener('mouseleave', () => { 
        isHoveringControls = false; 
        showControls(5000); 
    });
}

function openPlayer(filename, driveId = null, audioId = null, audioLang = null) {
    for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = 'hidden';
    }
    video.querySelectorAll('track').forEach(t => t.remove());
    const subContainer = document.getElementById('subListContainer');
    if (subContainer) subContainer.innerHTML = '';
    subOffset = 0;
    setupPlayerControls();
    syncLastPlayedTracking(filename, driveId, audioId, audioLang);
    if (audioLang) {
        window.preferredAudioLabel = audioLang;
    } else {
        window.preferredAudioLabel = null;
    }
    if (window.currentLibraryFiles) {
        window.currentPlaylist = buildPlaylistForVideo(window.currentLibraryFiles);
    }
    video.setAttribute('data-drive-id', driveId || '');
    const modalEl = document.getElementById('playerModal');
    playerModalInstance = new bootstrap.Modal(modalEl);
    playerModalInstance.show();
    setPlayerSyncing(true);
    hideControls(true);
    videoTitle.innerText = filename;
    const streamUrl = driveId
        ? `/stream_drive/${driveId}?t=${Date.now()}`
        : `/stream/${encodeURIComponent(filename)}?t=${Date.now()}`;
    externalAudio.oncanplaythrough = null;
    externalAudio.onerror = null;
    externalAudio.pause();
    externalAudio.currentTime = 0;
    externalAudio.removeAttribute('src');
    externalAudio.load();
    video.pause();
    video.currentTime = 0;
    video.removeAttribute('src');
    video.load();
    video.muted = false;
    video.preload = "auto";
    video.setAttribute('playsinline', '');
    progressFill.style.width = '0%';
    document.getElementById('currTime').innerText = "00:00";
    document.getElementById('durTime').innerText = "00:00";
    video.playbackRate = 1.0;
    video.volume = 1.0;
    volSlider.value = 1.0;
    zoomIdx = 0;
    subOffset = 0;
    video.style.objectFit = 'contain';
    video.style.transform = '';
    toggleOverlay(false);
    setRotationState(false);
    currentSpeedIdx = 0;
    if (speedBtn) speedBtn.innerHTML = '<span class="btn-text">1X</span>';
    let detectedRes = "SD";
    const resMatch = filename.match(/(2160p|4k|1440p|1080p|720p|480p|360p)/i);
    if (resMatch) {
        detectedRes = resMatch[0].toUpperCase() === '2160P' ? '4K' : resMatch[0].toUpperCase();
    }
    if (qualityBtn) qualityBtn.innerHTML = `<span class="btn-text">${detectedRes}</span>`;
    video.src = streamUrl;
    video.load();
    audioSyncComplete = !driveId;
    showSkeleton();
    setTimeout(() => {
        hideSkeleton();
    }, 15000);
    const storageKey = driveId ? `resume_${driveId}` : `resume_${filename}`;
    const savedTime = localStorage.getItem(storageKey);
    if (savedTime) {
        const resumeTime = parseFloat(savedTime);
        const onMetaLoad = () => {
            if (resumeTime > 0 && resumeTime < video.duration) {
                video.currentTime = resumeTime;
            }
            video.removeEventListener('loadedmetadata', onMetaLoad);
        };
        video.addEventListener('loadedmetadata', onMetaLoad);
    }
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('playing', onPlaying);
    if (!driveId) {
        video.oncanplay = function() {
            video.play()
                .then(() => {
                    hideSkeleton();
                    if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
                })
                .catch(e => {
                    console.log("Auto-play blocked:", e);
                    hideSkeleton();
                    showControls();
                });
        };
        video.onerror = function() {
            hideSkeleton();
            showToast("Failed to load video", "danger");
        };
    } else {
        video.oncanplay = function() {
        };
        video.onerror = function() {
            hideSkeleton();
            showToast("Failed to load video", "danger");
        };
        loadExternalAudioTracks(driveId);
        loadExistingSubs(driveId);
    }
}

function closePlayer() {
    video.pause();
    try {
        video.currentTime = 0;
    } catch (e) {
        console.warn("Failed to reset video currentTime:", e);
    }
    video.removeAttribute('src');
    video.load();
    video.removeAttribute('data-drive-id');
    externalAudio.oncanplaythrough = null;
    externalAudio.onerror = null;
    externalAudio.pause();
    try {
        externalAudio.currentTime = 0;
    } catch (e) {
        console.warn("Failed to reset externalAudio currentTime:", e);
    }
    externalAudio.removeAttribute('src');
    externalAudio.load();
    if (syncInterval) {
        clearInterval(syncInterval);
        syncInterval = null;
    }
    availableAudioTracks = [];
    currentAudioIdx = 0;
    for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = 'hidden';
    }
    video.querySelectorAll('track').forEach(t => t.remove());
    const subContainer = document.getElementById('subListContainer');
    if (subContainer) subContainer.innerHTML = '';
    subOffset = 0;
    setPlayerSyncing(false);
    progressFill.style.width = '0%';
    document.getElementById('currTime').innerText = '00:00';
    document.getElementById('durTime').innerText = '00:00';
    video.onloadeddata = null;
    video.onerror = null;
    video.oncanplay = null;

    video.removeEventListener('waiting', onWaiting);
    video.removeEventListener('playing', onPlaying);

    audioSyncComplete = false;

    hideSkeleton();

    if (playerModalInstance) {
        playerModalInstance.hide();
    }
    setTimeout(() => {
        document.querySelectorAll('.modal-backdrop').forEach(el => el.remove());
        document.body.classList.remove('modal-open');
        document.body.style.overflow = '';
        document.body.style.paddingRight = '';
    }, 300);
}

const speedValues = [1.0, 2.0, 4.0, 8.0];
let currentSpeedIdx = 0;

function cycleSpeed() {
    currentSpeedIdx = (currentSpeedIdx + 1) % speedValues.length;
    const newRate = speedValues[currentSpeedIdx];
    video.playbackRate = newRate;
    if (externalAudio.src) externalAudio.playbackRate = newRate;
    if (speedBtn) speedBtn.innerHTML = `<span class="btn-text">${newRate}X</span>`;
}

function buildPlaylistForVideo(files) {
    let playlist = [];
    if (!files) return playlist;
    for (let f of files) {
        if (f.is_folder) {
            playlist = playlist.concat(buildPlaylistForVideo(f.children));
        } else if (isVideo(f.name)) {
            playlist.push(f);
        }
    }
    return playlist;
}

function playNextVideo() {
    // =================================================================
    // CONTROLS VISIBILITY CHECK (CLICK ACCIDENT PREVENTION)
    // =================================================================
    // Agar controls container par 'ui-hidden' class maujood hai (yaani controls screen par gayab hain),
    // toh user ka click ignore kiya jayega aur function yahi se bina kuch kiye return ho jayega.
    if (controls.classList.contains('ui-hidden')) {
        return;
    }

    if (!window.currentPlaylist || window.currentPlaylist.length === 0) {
        return;
    }

    const currentDriveId = video.getAttribute('data-drive-id');
    const currentIndex = window.currentPlaylist.findIndex(v => v.gdrive_id === currentDriveId);
    
    if (currentIndex !== -1 && currentIndex + 1 < window.currentPlaylist.length) {
        const nextVid = window.currentPlaylist[currentIndex + 1];
        openPlayer(nextVid.name, nextVid.gdrive_id);
    } else {
        showToast("You've reached the end of the loaded videos", "info");
    }
}

function playPrevVideo() {
    // =================================================================
    // CONTROLS VISIBILITY CHECK (CLICK ACCIDENT PREVENTION)
    // =================================================================
    // Agar controls container par 'ui-hidden' class maujood hai (yaani controls screen par gayab hain),
    // toh user ka click ignore kiya jayega aur function yahi se bina kuch kiye return ho jayega.
    if (controls.classList.contains('ui-hidden')) {
        return;
    }

    if (!window.currentPlaylist || window.currentPlaylist.length === 0) {
        return;
    }

    const currentDriveId = video.getAttribute('data-drive-id');
    const currentIndex = window.currentPlaylist.findIndex(v => v.gdrive_id === currentDriveId);
    
    if (currentIndex > 0) {
        const prevVid = window.currentPlaylist[currentIndex - 1];
        openPlayer(prevVid.name, prevVid.gdrive_id);
    } else {
        showToast("This is the first video", "info");
    }
}

function setupPlayerControls() {
    if (centerPlayBtn && !document.getElementById('centerControlsWrapper')) {
        const controlsContainer = centerPlayBtn.parentNode;
        
        const centerWrapper = document.createElement('div');
        centerWrapper.id = 'centerControlsWrapper';
        centerWrapper.className = 'position-absolute top-50 start-50 translate-middle d-flex align-items-center justify-content-center gap-4 gap-md-5';
        centerWrapper.style.zIndex = '1050';
        centerWrapper.style.width = '100%';
        centerWrapper.style.pointerEvents = 'none'; 
        
        controlsContainer.insertBefore(centerWrapper, centerPlayBtn);
        centerWrapper.appendChild(centerPlayBtn);
        
        centerPlayBtn.classList.remove('position-absolute', 'top-50', 'start-50', 'translate-middle');
        centerPlayBtn.style.position = 'static';
        centerPlayBtn.style.transform = 'none';
        centerPlayBtn.style.pointerEvents = 'auto'; 
        
        const prevBtn = document.createElement('button');
        prevBtn.id = 'prevVideoBtn';
        prevBtn.className = 'btn text-white border-0 bg-transparent custom-ctrl-btn';
        prevBtn.style.pointerEvents = 'auto';
        prevBtn.innerHTML = '<i class="bi bi-skip-backward-fill display-5" style="text-shadow: 0 2px 6px rgba(0,0,0,0.8);"></i>';
        prevBtn.onclick = (e) => { e.stopPropagation(); playPrevVideo(); };
        centerWrapper.insertBefore(prevBtn, centerPlayBtn);
        
        const nextBtn = document.createElement('button');
        nextBtn.id = 'nextVideoBtn';
        nextBtn.className = 'btn text-white border-0 bg-transparent custom-ctrl-btn';
        nextBtn.style.pointerEvents = 'auto';
        nextBtn.innerHTML = '<i class="bi bi-skip-forward-fill display-5" style="text-shadow: 0 2px 6px rgba(0,0,0,0.8);"></i>';
        nextBtn.onclick = (e) => { e.stopPropagation(); playNextVideo(); };
        centerWrapper.appendChild(nextBtn);

        if (!document.getElementById('customCtrlStyles')) {
            const style = document.createElement('style');
            style.id = 'customCtrlStyles';
            style.innerHTML = `
                .custom-ctrl-btn { transition: transform 0.2s ease, opacity 0.2s ease; opacity: 0.85; }
                .custom-ctrl-btn:hover { transform: scale(1.15); opacity: 1; }
                #centerControlsWrapper.ui-hidden { opacity: 0; pointer-events: none; transition: opacity 0.3s ease; }
            `;
            document.head.appendChild(style);
        }

        const observer = new MutationObserver((mutations) => {
            mutations.forEach((mutation) => {
                if (mutation.attributeName === 'class') {
                    if (centerPlayBtn.classList.contains('ui-hidden')) {
                        centerWrapper.classList.add('ui-hidden');
                    } else {
                        centerWrapper.classList.remove('ui-hidden');
                    }
                }
            });
        });
        observer.observe(centerPlayBtn, { attributes: true });

        if (centerPlayBtn.classList.contains('ui-hidden')) {
            centerWrapper.classList.add('ui-hidden');
        }
    }
}


function togglePlayPause() {
    if (video.paused) { 
        if (video.readyState < 3) {
            setPlayerSyncing(true);
        }
        
        video.play().then(() => {
            setPlayerSyncing(false);
            if(centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>'; 
            showControls(2000); 
        });
    } else { 
        video.pause(); 
        if(centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-play"></i>'; 
        showControls();
        clearTimeout(controlHideTimer);
    }
}

function toggleMenu(id) {
    document.querySelectorAll('.popup-menu').forEach(x => {
        if(x.id !== id) x.classList.remove('active');
    });
    const el = document.getElementById(id);
    if(el) {
        el.classList.toggle('active');
        if (!el.classList.contains('active')) showControls(); 
        else clearTimeout(controlHideTimer); 
    }
}

function cycleZoom() {
    zoomIdx = (zoomIdx + 1) % zoomModes.length;
    const mode = zoomModes[zoomIdx];
    
    video.style.transform = ''; 
   if (isRotated) {
         if (mode === 'smart-crop') {
            video.style.objectFit = 'contain';
            video.style.transform = 'scale(1.35)';
        } else {
            video.style.objectFit = mode;
        }
    } else {
        if (mode === 'smart-crop') {
            video.style.objectFit = 'cover'; 
            video.style.transform = 'scale(1.2)'; 
        } else {
            video.style.objectFit = mode;
        }
    }
    if(zoomIcon) zoomIcon.className = 'fas ' + zoomIcons[zoomIdx];
}

function toggleRotation() {
    setRotationState(!isRotated);
}

function setRotationState(active) {
    isRotated = active;
    const dialog = document.querySelector('#playerModal .modal-dialog');
    const content = document.querySelector('#playerModal .modal-content');

    if (isRotated) {
        wrapper.classList.add('player-landscape');
        
        if(dialog) dialog.style.cssText = 'transform: none !important; max-width: none !important; margin: 0 !important; transition: none !important;';
        if(content) content.style.cssText = 'border: none !important; background: transparent !important;';

        wrapper.style.cssText = 'position: fixed !important; top: 0 !important; left: 0 !important; width: 100vw !important; height: 100vh !important; z-index: 9999 !important; border-radius: 0;';

        rotator.style.transform = "rotate(90deg)";
        rotator.style.width = "100vh"; 
        rotator.style.height = "100vw";
        rotator.style.position = "absolute";
        rotator.style.top = "50%"; 
        rotator.style.left = "50%";
        rotator.style.marginTop = "-50vw"; 
        rotator.style.marginLeft = "-50vh";
        
        if (wrapper.requestFullscreen) wrapper.requestFullscreen().catch(() => {});
        if(zoomBtn) zoomBtn.style.display = 'inline-block';

    } else {
        wrapper.classList.remove('player-landscape');
        
        if(dialog) dialog.style.cssText = '';
        if(content) content.style.cssText = '';
        wrapper.style.cssText = ''; 
        rotator.style.cssText = ''; 
        
        if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen().catch(() => {});
        
        if(zoomBtn) zoomBtn.style.display = 'none';
        video.style.objectFit = 'contain'; 
        video.style.transform = ''; 
    }
}

function toggleOverlay(active) {
    if(isRotated) return;
    isOverlay = active;
    const dialog = document.querySelector('#playerModal .modal-dialog');
    const content = document.querySelector('#playerModal .modal-content');
    const fsBtn = document.getElementById('fsBtn');

    if (isOverlay) {
        if (wrapper.requestFullscreen) wrapper.requestFullscreen().catch(console.log);
        
        if(dialog) dialog.style.cssText = 'transform: none !important; max-width: none !important; margin: 0 !important;';
        if(content) content.style.cssText = 'border: none !important; background: black !important; height: 100vh !important;';
        
        wrapper.style.cssText = 'position: fixed !important; top: 0; left: 0; width: 100vw; height: 100vh; z-index: 9999; border-radius: 0;';
        rotator.style.cssText = 'width: 100%; height: 100%; transform: none;';
        
        if(zoomBtn) zoomBtn.style.display = 'inline-block';
        if(fsBtn) fsBtn.innerHTML = '<i class="fas fa-compress"></i>';
    } else {
        if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen();
        
        if(dialog) dialog.style.cssText = '';
        if(content) content.style.cssText = '';
        wrapper.style.cssText = '';
        rotator.style.cssText = '';
        
        if(zoomBtn) zoomBtn.style.display = 'none';
        if(fsBtn) fsBtn.innerHTML = '<i class="fas fa-expand-arrows-alt"></i>';
    }
}

async function togglePiP() {
    try {
        if (video !== document.pictureInPictureElement) await video.requestPictureInPicture();
        else await document.exitPictureInPicture();
    } catch(e) { showToast('PiP not supported', 'warning'); }
}

async function loadExistingSubs(driveId) {
    if (!driveId) return;

    try {
        const res = await fetch(`/get_subs/${driveId}`);
        const subs = await res.json();
        
        buildSubMenu(subs);

        if (Array.isArray(subs) && subs.length > 0) {
            const firstSub = subs[0];
            
            setTimeout(() => {
                document.querySelectorAll('#subListContainer .menu-opt').forEach(el => el.classList.remove('selected'));
                const firstSubEl = document.getElementById(`sub-item-${firstSub.id}`);
                if (firstSubEl) firstSubEl.classList.add('selected');

                for(let i=0; i<video.textTracks.length; i++) {
                    video.textTracks[i].mode = (video.textTracks[i].label === firstSub.name) ? 'showing' : 'hidden';
                }
                if (subOffset !== 0) {
                    setTimeout(() => applySubOffsetToVisibleTracks(subOffset), 100);
                }
                updateSubSyncDisplay();
            }, 100);
        }
    } catch (e) { 
        console.error("Error fetching subs", e); 
    }
}

function buildSubMenu(subs) {
    const container = document.getElementById('subListContainer');
    
    video.querySelectorAll('track').forEach(t => t.remove());

    const hasSubs = Array.isArray(subs) && subs.length > 0;
    const offSelectedClass = hasSubs ? "" : "selected";

    const controlsHtml = `
        <div class="sub-switcher-row">
            <button class="sub-nav-arrow" onclick="toggleSubInput('file')"><i class="fas fa-chevron-left"></i></button>
            <div class="sub-input-container" id="subInputWrapper">
                <label for="subFileInput" class="sub-icon-btn text-primary" id="subUploadLabel" title="Upload File" style="font-size: 14px;"><i class="fas fa-cloud-upload-alt"></i></label>
                <button class="btn btn-sm p-0 sub-icon-btn text-info d-none" id="subPasteBtn" onclick="fetchSubFromUrl()" title="Paste URL" style="font-size: 14px;"><i class="fas fa-paste"></i></button>
            </div>
            <button class="sub-nav-arrow" onclick="toggleSubInput('url')"><i class="fas fa-chevron-right"></i></button>
        </div>
        <div class="sub-sync-row">
            <button class="sync-btn" onclick="adjustSubOffset(-0.1)" title="Subtitle -0.1s" style="font-size: 8px;"><i class="fas fa-minus"></i></button>
            <span class="sync-val" id="subSyncValue">SYNC 0.0s</span>
            <button class="sync-btn" onclick="adjustSubOffset(0.1)" title="Subtitle +0.1s" style="font-size: 8px;"><i class="fas fa-plus"></i></button>
        </div>
        <div class="menu-opt off-center ${offSelectedClass}" onclick="toggleSub(false, this)" style="font-size: 10px; padding: 2px;">Off</div>
    `;
    container.innerHTML = controlsHtml;

    if (hasSubs) {
        subs.forEach(sub => addSubToMenu(sub.name, sub.id));
    }
}

function updateSubSyncDisplay() {
    const el = document.getElementById('subSyncValue');
    if (!el) return;
    const value = Number(subOffset || 0);
    el.textContent = `SYNC ${value > 0 ? '+' : ''}${value.toFixed(1)}s`;
}

async function getPersistentSubOffset(driveId) {
    if (!driveId) return 0;
    try {
        const res = await fetch(`/subtitle_sync/${encodeURIComponent(driveId)}`);
        const data = await res.json();
        if (data && data.success) {
            const offset = Number(data.offset);
            if (Number.isFinite(offset)) {
                localStorage.setItem(`sub_sync_${driveId}`, offset.toFixed(1));
                return Math.round(offset * 10) / 10;
            }
        }
    } catch (e) {
        console.warn('Persistent subtitle sync unavailable, using local fallback', e);
    }

    const fallback = parseFloat(localStorage.getItem(`sub_sync_${driveId}`));
    return Number.isFinite(fallback) ? Math.round(fallback * 10) / 10 : 0;
}

function persistSubOffset(driveId, offset) {
    if (!driveId) return;
    localStorage.setItem(`sub_sync_${driveId}`, Number(offset).toFixed(1));

    clearTimeout(subtitleSyncSaveTimer);
    subtitleSyncSaveTimer = setTimeout(async () => {
        try {
            const res = await fetch(`/subtitle_sync/${encodeURIComponent(driveId)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ offset: Number(offset.toFixed(1)) })
            });
            const data = await res.json();
            if (!data.success) throw new Error(data.error || 'Save failed');
            // Server is authoritative after a successful save.
            localStorage.setItem(`sub_sync_${driveId}`, Number(data.offset).toFixed(1));
        } catch (e) {
            console.error('Failed to persist subtitle sync:', e);
            showToast('Subtitle sync saved locally; server save failed', 'warning');
        }
    }, 150);
}

function applySubOffsetToVisibleTracks(targetOffset, retries = 20) {
    const tracks = video.textTracks;
    let applied = false;
    for (let i = 0; i < tracks.length; i++) {
        if (tracks[i].mode === 'showing' && tracks[i].cues) {
            Array.from(tracks[i].cues).forEach(cue => {
                cue.startTime += targetOffset;
                cue.endTime += targetOffset;
            });
            applied = true;
        }
    }
    if (!applied && targetOffset !== 0 && retries > 0) {
        setTimeout(() => applySubOffsetToVisibleTracks(targetOffset, retries - 1), 100);
    }
}

function adjustSubOffset(amount) {
    subOffset = Math.round((subOffset + amount) * 10) / 10;
    const tracks = video.textTracks;
    for (let i = 0; i < tracks.length; i++) {
        if (tracks[i].mode === 'showing' && tracks[i].cues) {
            Array.from(tracks[i].cues).forEach(cue => {
                cue.startTime += amount;
                cue.endTime += amount;
            });
        }
    }
    updateSubSyncDisplay();
    showToast(`Sync: ${subOffset > 0 ? '+' : ''}${subOffset.toFixed(1)}s`, 'primary');

    const driveId = video.getAttribute('data-drive-id');
    if (driveId) persistSubOffset(driveId, subOffset);
}


function toggleSubInput(mode) {
    const uploadLabel = document.getElementById('subUploadLabel');
    const pasteBtn = document.getElementById('subPasteBtn');
    if (mode === 'url') {
        uploadLabel.classList.add('d-none');
        pasteBtn.classList.remove('d-none');
    } else {
        uploadLabel.classList.remove('d-none');
        pasteBtn.classList.add('d-none');
    }
}

async function fetchSubFromUrl() {
    let url;
    try {
        url = await navigator.clipboard.readText();
        url = url.trim();
    } catch (err) {
        showToast("Clipboard access denied", "danger");
        return;
    }

    if (!url || !url.startsWith('http')) {
        showToast("No valid URL in clipboard", "warning");
        return;
    }

    const videoFileId = video.getAttribute('data-drive-id'); 
    const pasteBtn = document.getElementById('subPasteBtn');
    const bufferingIcon = document.getElementById('bufferingIcon');

    if (!videoFileId) return;

    const wasPlaying = !video.paused;
    video.pause();
    if (externalAudio.src) externalAudio.pause();

    if (bufferingIcon) bufferingIcon.style.display = 'block';
    
    const originalIcon = pasteBtn.innerHTML;
    pasteBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
    pasteBtn.style.pointerEvents = 'none';

    try {
        const res = await fetch('/upload_sub_url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ 
                url: url,
                video_file_id: videoFileId 
            })
        });
        
        const data = await res.json();
        
        if (data.success) {
            video.querySelectorAll('track').forEach(t => t.remove());
            await loadExistingSubs(videoFileId);
            
            showToast("Subtitle fetched and uploaded", "success");

            setTimeout(() => {
                const list = document.getElementById('subListContainer');
                if (list && list.lastElementChild) {
                    list.lastElementChild.click();
                }
                
                if (bufferingIcon) bufferingIcon.style.display = 'none';
                if (wasPlaying) {
                    video.play();
                    if (externalAudio.src) externalAudio.play();
                }
            }, 200);
        } else {
            showToast(data.error, "danger");
        }
    } catch (e) {
        showToast("Network error during fetch", "danger");
    } finally {
        pasteBtn.innerHTML = originalIcon;
        pasteBtn.style.pointerEvents = 'auto';
        if (bufferingIcon) bufferingIcon.style.display = 'none';
    }
}

function addSubToMenu(name, fileId) {
    const container = document.getElementById('subListContainer');
    
    Array.from(video.querySelectorAll('track')).forEach(t => {
        if(t.label === name) t.remove();
    });

    const div = document.createElement('div');
    div.className = 'menu-opt sub-item-row';
    div.id = `sub-item-${fileId}`;
    
    div.innerHTML = `
        <span class="sub-name-text">${name}</span>
        <button class="btn-sub-delete p-0 border-0 bg-transparent" 
                onclick="event.stopPropagation(); deleteSubtitle('${fileId}', '${name}')">
            <i class="bi bi-trash3-fill"></i>
        </button>
    `;
    
    div.onclick = function() {
        for(let i=0; i<video.textTracks.length; i++) {
            video.textTracks[i].mode = (video.textTracks[i].label === name) ? 'showing' : 'hidden';
        }
        document.querySelectorAll('#subListContainer .menu-opt').forEach(el => el.classList.remove('selected'));
        div.classList.add('selected');
        toggleMenu('subMenu');
    };

    const track = document.createElement("track");
    track.kind = "captions"; 
    track.label = name; 
    track.src = "/stream_drive/" + fileId; 
    track.srclang = "en"; 
    video.appendChild(track);

    container.appendChild(div);
}

async function deleteSubtitle(fileId, name) {
    const item = document.getElementById(`sub-item-${fileId}`);
    if (!item) return;
    
    const btn = item.querySelector('.btn-sub-delete');
    const originalIcon = btn.innerHTML;
    
    btn.innerHTML = '<span class="spinner-border spinner-border-sm" style="width:10px; height:10px; border-width:1px;"></span>';
    btn.style.pointerEvents = 'none';
    
    try {
        const res = await fetch('/delete_subtitle', { 
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file_id: fileId }) 
        });
        
        const data = await res.json();
        
        if (data.success) {
            Array.from(video.querySelectorAll('track')).forEach(t => {
                if(t.label === name) t.remove();
            });
            item.remove();
            showToast("Subtitle deleted", "info");
        } else {
            throw new Error(data.error || "Delete failed");
        }
    } catch (e) {
        btn.innerHTML = originalIcon;
        btn.style.pointerEvents = 'auto';
        showToast("Error deleting subtitle", "danger");
    }
}

function toggleSub(enable, el) {
    for(let i=0; i<video.textTracks.length; i++) video.textTracks[i].mode = 'hidden';
    if(el) {
        document.querySelectorAll('#subListContainer .menu-opt').forEach(x => x.classList.remove('selected'));
        el.classList.add('selected');
    }
    toggleMenu('subMenu');
}

function showControls(delay) {
    if (isSkeletonVisible) return;

    const bufferingIcon = document.getElementById('bufferingIcon');
    if (bufferingIcon && bufferingIcon.style.display === 'block') {
        return;
    }

    const autoHideTime = (typeof delay === 'number') ? delay : 5000;

    controls.classList.remove('ui-hidden');
    videoTitle.classList.remove('ui-hidden');
    if (centerPlayBtn) centerPlayBtn.classList.remove('ui-hidden');
    if (closePlayerBtn) closePlayerBtn.classList.remove('ui-hidden');

    wrapper.style.cursor = "default";
    clearTimeout(controlHideTimer);

    if (!video.paused) {
        controlHideTimer = setTimeout(() => {
            if (!isHoveringControls) {
                hideControls();
            }
        }, autoHideTime);
    }
}

function hideControls(force = false) {
    const isMenuOpen = document.querySelector('.popup-menu.active');
    
    if (!force && (isMenuOpen || video.paused)) return;

    controls.classList.add('ui-hidden');
    videoTitle.classList.add('ui-hidden');
    if(centerPlayBtn) centerPlayBtn.classList.add('ui-hidden');
    if(closePlayerBtn) closePlayerBtn.classList.add('ui-hidden');
    wrapper.style.cursor = "none";
}

wrapper.addEventListener('mousemove', showControls);
wrapper.addEventListener('touchstart', showControls); 

wrapper.addEventListener('click', (e) => {
    const bufferingIcon = document.getElementById('bufferingIcon');
    if (bufferingIcon && bufferingIcon.style.display === 'block') {
        return;
    }

    if(!e.target.closest('button') && !e.target.closest('.popup-menu') && !e.target.closest('.progress-bg')) {
        showControls();
    }
});

if(centerPlayBtn) centerPlayBtn.addEventListener('click', (e) => { 
    e.stopPropagation(); 
    togglePlayPause(); 
});

progressBg.addEventListener('click', (e) => {
    const rect = progressBg.getBoundingClientRect();
    const pos = (e.clientX - rect.left) / rect.width;
    
    video.wasPlayingBeforeSeek = !video.paused;
    
    if (externalAudio.src && externalAudio.src !== window.location.href && externalAudio.src !== "") {
        setPlayerSyncing(true);
        externalAudio.pause();
    } else {
        setPlayerSyncing(false);
    }

    video.pause();
    video.currentTime = pos * video.duration;
});

video.addEventListener('timeupdate', () => {
    if (!isNaN(video.duration)) {
        const pct = (video.currentTime / video.duration) * 100;
        progressFill.style.width = pct + '%';
        document.getElementById('currTime').innerText = fmt(video.currentTime);
        document.getElementById('durTime').innerText = fmt(video.duration);
        
        const driveId = video.getAttribute('data-drive-id');
        const filename = videoTitle.innerText;
        const storageKey = driveId ? `resume_${driveId}` : `resume_${filename}`;
        
        if (pct > 99) {
            localStorage.removeItem(storageKey);
        } else if (video.currentTime > 5) {
            localStorage.setItem(storageKey, video.currentTime);
        }
    }
});

function fmt(s) { 
    if(isNaN(s) || s < 0) return "00:00"; 
    
    let h = Math.floor(s / 3600);
    let m = Math.floor((s % 3600) / 60);
    let sc = Math.floor(s % 60); 

    if (h > 0) {
        return (h < 10 ? '0' + h : h) + ':' + 
               (m < 10 ? '0' + m : m) + ':' + 
               (sc < 10 ? '0' + sc : sc);
    } else {
        return (m < 10 ? '0' + m : m) + ':' + 
               (sc < 10 ? '0' + sc : sc);
    }
}

volSlider.addEventListener('input', (e) => { 
    video.volume = e.target.value; 
    if(externalAudio.src) externalAudio.volume = e.target.value;
});

muteBtn.addEventListener('click', () => { 
    if(externalAudio.src) {
        externalAudio.muted = !externalAudio.muted;
        muteBtn.innerHTML = externalAudio.muted ? '<i class="fas fa-volume-mute"></i>' : '<i class="fas fa-volume-up"></i>';
    } else {
        video.muted = !video.muted;
        muteBtn.innerHTML = video.muted ? '<i class="fas fa-volume-mute"></i>' : '<i class="fas fa-volume-up"></i>';
    }
});

video.addEventListener('loadedmetadata', () => { loadExistingSubs(); });
document.getElementById('playerModal').addEventListener('hidden.bs.modal', closePlayer);

document.getElementById('subFileInput').addEventListener('change', async function() {
    const driveId = video.getAttribute('data-drive-id');
    const uploadLabel = document.getElementById('subUploadLabel');
    const bufferingIcon = document.getElementById('bufferingIcon'); 

    if(this.files[0] && driveId) {
        
        const wasPlaying = !video.paused;
        video.pause();
        if(externalAudio.src) externalAudio.pause();

        if(bufferingIcon) bufferingIcon.style.display = 'block'; 
        
        const originalIcon = uploadLabel.innerHTML;
        uploadLabel.innerHTML = '<i class="fas fa-spinner fa-spin"></i>'; 
        uploadLabel.style.pointerEvents = 'none'; 

        const formData = new FormData(); 
        formData.append('file', this.files[0]);

        try {
            const res = await fetch(`/upload_sub/${driveId}`, { method: 'POST', body: formData });
            const data = await res.json();
            
            if(data.success) {
                video.querySelectorAll('track').forEach(t => t.remove());
                await loadExistingSubs(driveId); 
                
                setTimeout(() => { 
                    const list = document.getElementById('subListContainer');
                    if(list && list.lastElementChild) {
                        list.lastElementChild.click(); 
                    }
                    
                    if(bufferingIcon) bufferingIcon.style.display = 'none';
                    if (wasPlaying) {
                        video.play().then(() => {
                            if(centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
                            if(externalAudio.src) externalAudio.play();
                        }).catch(e => console.log("Auto-resume blocked", e));
                    }
                }, 200); 
            }
        } catch(e) { 
            console.error("Subtitle upload error:", e);
            if(bufferingIcon) bufferingIcon.style.display = 'none';
        } finally { 
            uploadLabel.innerHTML = originalIcon;
            uploadLabel.style.pointerEvents = 'auto';
            toggleMenu('subMenu'); 
            this.value = ''; 
        }
    }
});

document.addEventListener('keydown', (e) => {
    const playerModalEl = document.getElementById('playerModal');
    const isPlayerOpen = playerModalEl && playerModalEl.classList.contains('show');

    if (isPlayerOpen) {
        if (e.key === 'Escape' || e.key === 'Back' || e.keyCode === 27 || e.keyCode === 8 || e.keyCode === 10009) {
            
            if (controls.classList.contains('ui-hidden')) {
                e.preventDefault(); 
                e.stopPropagation();
                showControls(5000); 
            } else {
                if (isRotated) {
                    e.preventDefault();
                    setRotationState(false);
                } else if (isOverlay) {
                    e.preventDefault();
                    toggleOverlay(false);
                }
            }
        }
    }
});

// =========================================================
// 9. NAVIGATION & VIEW SWITCHING
// =========================================================

function switchView(viewName, navElement) {
    const sections = {
        direct: document.getElementById('section-direct'),
        drive: document.getElementById('section-drive'),
        youtube: document.getElementById('section-youtube'),
        torrent: document.getElementById('section-torrent') 
    };
    
    const breadcrumb = document.getElementById('breadcrumbCurrent');
    
    document.querySelectorAll('.sidebar-nav .nav-link').forEach(el => el.classList.remove('active'));
    if (navElement) navElement.classList.add('active');

    Object.values(sections).forEach(el => {
        if (el) {
            el.classList.add('d-none'); 
            el.classList.remove('col-12', 'col-lg-6', 'mt-3', 'mt-lg-0'); 
        }
    });

    if (viewName === 'dashboard') {
        if(sections.direct) {
            sections.direct.classList.remove('d-none');
            sections.direct.classList.add('col-lg-6');
        }
        
        if(sections.drive) {
            sections.drive.classList.remove('d-none');
            sections.drive.classList.add('col-lg-6', 'mt-3', 'mt-lg-0');
        }
        
        if (typeof activeDownloadCount !== 'undefined' && activeDownloadCount > 0) {
            showActiveDownloads();
        }
        
        if (breadcrumb) breadcrumb.innerText = 'Dashboard';

    } else {
        const target = sections[viewName];
        if (target) {
            target.classList.remove('d-none');
            target.classList.add('col-12');
            
            hideActiveDownloads();

            if (breadcrumb) {
                breadcrumb.innerText = viewName.charAt(0).toUpperCase() + 
                                     viewName.slice(1) + ' Downloader';
            }
        }
    }

    const sidebar = document.getElementById('sidebarMenu');
    if (sidebar && window.innerWidth < 768) {
        const bsOffcanvas = bootstrap.Offcanvas.getInstance(sidebar);
        if (bsOffcanvas) bsOffcanvas.hide();
    }
}

window.addEventListener('popstate', (event) => {
    if (event.state && event.state.view) {
        switchView(event.state.view, null); 
    } else {
        const path = window.location.pathname;
        if(path.includes('direct')) switchView('direct', null);
        else if(path.includes('drive')) switchView('drive', null);
        else if(path.includes('youtube')) switchView('youtube', null);
        else if(path.includes('torrent')) switchView('torrent', null); 
        else switchView('dashboard', null);
    }
});

function hideActiveDownloads() {
    document.getElementById('activeDownloadsSection')?.classList.add('d-none');
}

function showActiveDownloads() {
    document.getElementById('activeDownloadsSection')?.classList.remove('d-none');
}

function enableEditMode() {
    const previewMode = document.getElementById('previewModeDisplay');
    const customInput = document.getElementById('customFilename');
    const previewText = document.getElementById('filenamePreview');

    if (previewMode && customInput) {
        previewMode.style.display = 'none';
        customInput.style.display = 'block';
        
        customInput.value = previewText.innerText;
        customInput.focus();
    }
}

// =========================================================
// 10. SWIPE TO DELETE LOGIC (TOUCH EVENTS)
// =========================================================

function toggleLibrarySort() {
    const btn = document.getElementById('sortToggleBtn');
    if (!btn) return;
    
    if (currentSortOrder === 'default') {
        currentSortOrder = 'uploaded';
        btn.innerHTML = '<i class="bi bi-clock-history fs-6" title="Sorted by Latest"></i>';
    } else {
        currentSortOrder = 'default';
        btn.innerHTML = '<i class="bi bi-sort-alpha-down fs-6" title="Sorted by Name"></i>';
    }
    
    loadSavedFiles(1); 
}

function syncLastPlayedTracking(filename, driveId, audioId = null, audioLang = null) {
    if (!filename) return;
    
    const prevDriveId = localStorage.getItem('bolt_last_played_id');

    localStorage.setItem('bolt_last_played_title', filename);
    if (driveId) localStorage.setItem('bolt_last_played_id', driveId);
    else localStorage.removeItem('bolt_last_played_id');

    if (audioId) {
        localStorage.setItem('bolt_last_played_audio_id', audioId);
        localStorage.setItem('bolt_last_played_audio_lang', audioLang);
    } 
    else if (driveId !== prevDriveId) {
        localStorage.removeItem('bolt_last_played_audio_id');
        localStorage.removeItem('bolt_last_played_audio_lang');
    }

    renderLastPlayedSidebar();
}

function renderLastPlayedSidebar() {
    const section = document.getElementById('lastPlayedSidebarSection');
    const titleEl = document.getElementById('lastPlayedVideoTitle');
    const wrapper = document.getElementById('lastPlayedActionWrapper');
    
    const savedTitle = localStorage.getItem('bolt_last_played_title');
    const savedId = localStorage.getItem('bolt_last_played_id');
    const savedAudioId = localStorage.getItem('bolt_last_played_audio_id') || null;
    const savedAudioLang = localStorage.getItem('bolt_last_played_audio_lang') || null;
    
    if (!savedTitle || !section || !titleEl || !wrapper) return;
    
    titleEl.innerText = savedTitle;
    section.classList.remove('d-none');
    
    wrapper.onclick = (e) => {
        e.preventDefault();
        openPlayer(savedTitle, savedId, savedAudioId, savedAudioLang);
    };
}

document.addEventListener('DOMContentLoaded', () => {
    renderLastPlayedSidebar();
});