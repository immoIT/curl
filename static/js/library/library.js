// Saved-file library rendering and file metadata helpers.

let isLibraryFetching = false;
let libraryFetchSeq = 0;

function getFileIcon(filename) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_GETFILEICON_CALL_01");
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
        'srt': 'bi-file-earmark-text-fill text-info',
        'vtt': 'bi-file-earmark-text-fill text-info',
        'ass': 'bi-file-earmark-text-fill text-info',
        'ssa': 'bi-file-earmark-text-fill text-info',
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

function isVideo(filename) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_ISVIDEO_CALL_01");
    if (!filename) return false;
    const ext = filename.split('.').pop().toLowerCase();
    return ['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v'].includes(ext);
}

function buildIntentLink(fileUrl, title) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_BUILDINTENTLINK_CALL_01");
    let rawUrl = fileUrl.replace(/^https?:\/\//, '');
    const scheme = fileUrl.startsWith('https') ? 'https' : 'http';
    return `intent://${rawUrl}#Intent;scheme=${scheme};action=android.intent.action.VIEW;type=video/*;S.title=${encodeURIComponent(title)};end`;
}

function triggerSubtitleUpload(fileId) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_TRIGGERSUBTITLEUPLOAD_CALL_01");
    subtitleUploadTargetId = fileId;
    document.getElementById('librarySubFileInput').click();
}

function setDriveLibraryStatus(state) {
    const status = document.getElementById('driveConnectionStatus');
    if (!status) return;
    const labels = {loading: ['secondary', 'Drive checking'], connected: ['success', 'Drive connected'], error: ['danger', 'Drive unavailable']};
    const [color, label] = labels[state] || labels.error;
    status.className = 'badge rounded-pill bg-' + color;
    status.textContent = label;
    status.title = state === 'connected' ? 'Library refreshed ' + new Date().toLocaleTimeString() : label;
}

function loadSavedFiles(page = currentLibraryPage, forceRefresh = false) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_CALL_01");
    currentLibraryPage = Math.max(1, page || 1);

    const refreshIcon = document.getElementById('refreshIcon');
    if (refreshIcon) refreshIcon.classList.add('rotate-anim');

    const c = document.getElementById('savedFilesList');
    if (!c) return;

    function renderSkeleton(count = 6) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_RENDERSKELETON_CALL_01");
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
                </div>`;
        }
        c.innerHTML = html;
    }

    if (!forceRefresh && Array.isArray(libraryFilesCache)) {
        renderLibraryFromCache();
        return;
    }

    if (isLibraryFetching && !forceRefresh) return;
    isLibraryFetching = true;
    setDriveLibraryStatus('loading');
    const reqSeq = ++libraryFetchSeq;

    renderSkeleton();
    const startTime = Date.now();

    fetch(`/list_files?sort=${currentSortOrder}&locked=false&t=${Date.now()}`, {cache: 'no-store'})
    .then(r => { globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_THEN_CALL_01"); if (!r.ok) throw new Error('Drive library unavailable'); return r.json(); })
    .then(data => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_THEN_CALL_02");
        if (reqSeq !== libraryFetchSeq) return;
        if (data.success === false || !Array.isArray(data.files)) throw new Error('Invalid Drive library response');
        libraryFilesCache = data.files;
        window.currentLibraryFiles = libraryFilesCache;
        setDriveLibraryStatus('connected');

        const delay = Math.max(0, 300 - (Date.now() - startTime));
        setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_THEN_SETTIMEOUT_CALL_01");
            if (reqSeq !== libraryFetchSeq) return;
            isLibraryFetching = false;
            renderLibraryFromCache();
            if (refreshIcon) refreshIcon.classList.remove('rotate-anim');
        }, delay);
    })
    .catch(err => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_CATCH_CALL_01");globalThis.BoltDiag?.failure("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_CATCH_REJECT_01", err);
        if (reqSeq !== libraryFetchSeq) return;
        isLibraryFetching = false;
        libraryFilesCache = null;
        window.currentLibraryFiles = [];
        setDriveLibraryStatus('error');
        c.innerHTML = `<div class="text-center text-danger p-3 small">⚠️ Failed to load library. <a href="#" onclick="loadSavedFiles(${currentLibraryPage}, true); return false;">Retry</a></div>`;
        if (refreshIcon) refreshIcon.classList.remove('rotate-anim');
    });

    function renderLibraryFromCache() {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_RENDERLIBRARYFROMCACHE_CALL_01");
        if (!Array.isArray(libraryFilesCache)) return;

        const filterTree = (file) => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_RENDERLIBRARYFROMCACHE_FILTERTREE_CALL_01");
            if (!file) return null;
            if (file.is_folder && lockedFolders.includes(file.gdrive_id) && isLibraryLocked) {
                return null;
            }
            const copy = { ...file };
            if (copy.is_folder) {
                copy.children = (copy.children || []).map(filterTree).filter(Boolean);
            }
            return copy;
        };

        let visibleFiles = libraryFilesCache.map(filterTree).filter(Boolean);

        if (currentSortOrder === 'uploaded') {
            visibleFiles.sort((a, b) => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_RENDERLIBRARYFROMCACHE_SORT_CALL_01");
                if (!!a.is_folder !== !!b.is_folder) return a.is_folder ? 1 : -1;
                return String(b.createdTime || '').localeCompare(String(a.createdTime || ''));
            });
        } else {
            const naturalSortKey = (value) => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_RENDERLIBRARYFROMCACHE_NATURALSORTKEY_CALL_01"), String(value || '').trim().toLowerCase()
                .split(/(\d+)/).filter(Boolean)
                .map(part => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_RENDERLIBRARYFROMCACHE_NATURALSORTKEY_MAP_CALL_01"), /^\d+$/.test(part) ? [1, parseInt(part, 10)] : [0, part])));

            visibleFiles.sort((a, b) => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_RENDERLIBRARYFROMCACHE_SORT_CALL_02");
                if (!!a.is_folder !== !!b.is_folder) return a.is_folder ? -1 : 1;
                const ak = naturalSortKey(a.name), bk = naturalSortKey(b.name);
                for (let i = 0; i < Math.max(ak.length, bk.length); i++) {
                    if (!ak[i]) return -1;
                    if (!bk[i]) return 1;
                    if (ak[i][0] !== bk[i][0]) return ak[i][0] - bk[i][0];
                    if (ak[i][1] < bk[i][1]) return -1;
                    if (ak[i][1] > bk[i][1]) return 1;
                }
                return 0;
            });
        }

        const itemsPerPage = 5;
        const totalPages = Math.max(1, Math.ceil(visibleFiles.length / itemsPerPage));
        currentLibraryPage = Math.min(currentLibraryPage, totalPages);
        const startIdx = (currentLibraryPage - 1) * itemsPerPage;
        const pageFiles = visibleFiles.slice(startIdx, startIdx + itemsPerPage);

        if (pageFiles.length === 0 && currentLibraryPage === 1) {
            c.innerHTML = '<div class="text-center text-muted p-3 small">No active downloads finished yet.</div>';
            if (refreshIcon) refreshIcon.classList.remove('rotate-anim');
            return;
        }

        const generateHtml = (file, level = 0) => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_RENDERLIBRARYFROMCACHE_GENERATEHTML_CALL_01");
            const renameBtn = file.gdrive_id && document.body.dataset.boltReadOnly !== '1'
                ? `<button type="button" class="btn btn-sm btn-outline-secondary border-0 p-0 px-1" title="Rename" aria-label="Rename" data-file-id="${encodeURIComponent(file.gdrive_id)}" data-file-name="${encodeURIComponent(file.name)}" onclick="renameLibraryItem(this)"><i class="bi bi-pencil-square"></i></button>` : '';
            if (file.is_folder) {
                const childrenHtml = (file.children || []).map(child => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_RENDERLIBRARYFROMCACHE_GENERATEHTML_MAP_CALL_01"), generateHtml(child, level + 1))).join('');
                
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
                                    <div class="d-flex justify-content-end align-items-center py-1 gap-2">
                                        ${renameBtn}
                                        <span role="button" tabindex="0"
                                            id="auto-extract-${file.gdrive_id}"
                                            class="btn btn-sm ${autoExtractionFolders[file.gdrive_id] ? 'btn-success' : 'btn-outline-secondary'} py-0 px-2 auto-extract-toggle"
                                            style="font-size: 0.62rem; line-height: 1.35;"
                                            aria-pressed="${autoExtractionFolders[file.gdrive_id] ? 'true' : 'false'}"
                                            title="${autoExtractionFolders[file.gdrive_id] ? 'Auto extraction ON — click to stop after the current file' : 'Auto extraction OFF — click to start from the first folder'}"
                                            onclick="toggleAutoExtraction('${file.gdrive_id}', '${file.name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}', ${autoExtractionFolders[file.gdrive_id] ? 'false' : 'true'}, event)">
                                            <span class="auto-extract-label">AUTO EXTRACTION</span>
                                        </span>
                                    </div>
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
                                <div class="d-flex justify-content-end py-1">${renameBtn}</div>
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
                        langTags += langs.map(l => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_RENDERLIBRARYFROMCACHE_GENERATEHTML_MAP_CALL_02"), `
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
                        `)).join('');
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

                let extractSubBtn = '';
                const isExtractingSub = typeof activeSubExtractions !== 'undefined' && activeSubExtractions.has(file.gdrive_id);

                if (showPlay) {
                    if (isExtractingSub) {
                        extractSubBtn = `<button id="extract-sub-btn-${file.gdrive_id}" class="btn btn-sm btn-outline-info border-0 p-0 px-1" style="font-size: 0.65rem;" disabled title="Extracting subtitles..."><div class="spinner-border spinner-border-sm text-info" role="status"></div></button>`;
                    } else if (file.has_subs) {
                        extractSubBtn = `<button id="extract-sub-btn-${file.gdrive_id}" class="btn btn-sm btn-outline-success border-0 p-0 px-1 fw-bold" style="font-size: 0.62rem;" onclick="extractSubtitles('${file.gdrive_id}', '${file.name.replace(/'/g, "\\'")}')" title="Subtitles available — click to extract again">SUBS</button>`;
                    } else {
                        extractSubBtn = `<button id="extract-sub-btn-${file.gdrive_id}" class="btn btn-sm btn-outline-info border-0 p-0 px-1 fw-bold" style="font-size: 0.62rem;" onclick="extractSubtitles('${file.gdrive_id}', '${file.name.replace(/'/g, "\\'")}')" title="Extract Subtitles">SUBS</button>`;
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
                                ${extractSubBtn}
                                ${subUploadBtn}
                                ${downloadBtn}
                                ${playBtn}
                                ${renameBtn}
                                <button class="btn btn-sm btn-outline-danger border-0 p-0 px-1" style="font-size: 0.75rem;" onclick="deleteFile('${file.gdrive_id}', '${file.name.replace(/'/g, "\\'")}')"><i class="bi bi-trash"></i></button>
                            </div>
                        </div>
                    </div>
                </div>`;
            }
        };

        let html = pageFiles.map(f => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_LOADSAVEDFILES_RENDERLIBRARYFROMCACHE_MAP_CALL_01"), generateHtml(f))).join('');

        if (totalPages > 1) {
            html += `
                <div class="d-flex justify-content-between align-items-center mt-3 pt-2 border-top">
                    <button class="btn btn-sm btn-outline-primary" ${currentLibraryPage <= 1 ? 'disabled' : ''} onclick="loadSavedFiles(${currentLibraryPage - 1})">
                        <i class="bi bi-chevron-left"></i>
                    </button>
                    <span class="text-muted small fw-bold">Page ${currentLibraryPage} of ${totalPages}</span>
                    <button class="btn btn-sm btn-outline-primary" ${currentLibraryPage >= totalPages ? 'disabled' : ''} onclick="loadSavedFiles(${currentLibraryPage + 1})">
                        <i class="bi bi-chevron-right"></i>
                    </button>
                </div>`;
        }

        c.innerHTML = html;
        if (typeof restoreOpenFolders === 'function') {
            restoreOpenFolders();
        }
        attachSwipeListeners();
        if (refreshIcon) refreshIcon.classList.remove('rotate-anim');
    }
}

function setupSubtitleUpload() {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_SETUPSUBTITLEUPLOAD_CALL_01");
    const fileInput = document.getElementById('librarySubFileInput');
    if (fileInput) {
        fileInput.addEventListener('change', function() {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_SETUPSUBTITLEUPLOAD_ADDEVENTLISTENER_CHANGE_CALL_01");
            if (this.files.length === 0 || !subtitleUploadTargetId) return;
            const file = this.files[0];
            const formData = new FormData();
            formData.append('file', file);

            const uploadStartedAt = Date.now();
            globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_SUBTITLE_UPLOAD_REQUESTED', 'info');
            showToast('Uploading subtitle...', 'info');

            fetch(`/upload_sub/${subtitleUploadTargetId}`, {
                method: 'POST',
                body: formData
            })
            .then(r => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_SETUPSUBTITLEUPLOAD_ADDEVENTLISTENER_CHANGE_THEN_CALL_01"), r.json()))
            .then(data => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_SETUPSUBTITLEUPLOAD_ADDEVENTLISTENER_CHANGE_THEN_CALL_02");
                if (data.success) {
                    globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_SUBTITLE_UPLOAD_COMPLETE', 'info', {duration_ms: Date.now() - uploadStartedAt});
                    showToast('Subtitle uploaded successfully!', 'success');
                    loadSavedFiles(currentLibraryPage, true);
                } else {
                    globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_SUBTITLE_UPLOAD_REJECTED', 'error', {duration_ms: Date.now() - uploadStartedAt});
                    showToast('Upload failed: ' + (data.error || 'Unknown error'), 'danger');
                }
            })
            .catch(err => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_SETUPSUBTITLEUPLOAD_ADDEVENTLISTENER_CHANGE_CATCH_CALL_01");globalThis.BoltDiag?.failure("BOLT_JS_LIBRARY_LIBRARY_SETUPSUBTITLEUPLOAD_ADDEVENTLISTENER_CHANGE_CATCH_REJECT_01", err);
                showToast('Network error', 'danger');
            })
            .finally(() => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_LIBRARY_SETUPSUBTITLEUPLOAD_ADDEVENTLISTENER_CHANGE_FINALLY_CALL_01");
                this.value = '';
                subtitleUploadTargetId = null;
            });
        });
    }
}


async function renameLibraryItem(button) {
    const fileId = decodeURIComponent(button.dataset.fileId);
    const oldName = decodeURIComponent(button.dataset.fileName);
    const proposed = window.prompt('Rename file or folder (keep the file extension):', oldName);
    if (proposed === null || proposed.trim() === oldName) return;
    const name = proposed.trim();
    if (!name) { showToast('Enter a filename.', 'warning'); return; }
    button.disabled = true;
    try {
        const response = await fetch('/rename_file', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({file_id: fileId, name})
        });
        const result = await response.json();
        if (!response.ok || !result.success) {
            showToast(result.error || 'Rename failed.', 'danger');
            return;
        }
        showToast('Renamed successfully.', 'success');
        loadSavedFiles(currentLibraryPage, true);
    } catch (error) {
        globalThis.BoltDiag?.failure('BOLT_JS_LIBRARY_RENAME_FAILED', error);
        showToast('Network error while renaming.', 'danger');
    } finally {
        button.disabled = false;
    }
}

// Refresh on return to the tab; another server may have changed the same Drive.
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !isLibraryFetching) loadSavedFiles(currentLibraryPage, true);
});
