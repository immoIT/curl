// Folder expansion/locking and extraction controls.

const openFolders = new Set();

function toggleFolder(folderId) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEFOLDER_CALL_01");
    const idStr = String(folderId);
    const childContainer = document.getElementById(`children-${idStr}`);
    const icon = document.getElementById(`icon-${idStr}`);
    const folderElement = document.getElementById(`file-${idStr}`);
    
    if (!childContainer || !icon || !folderElement) return;

    let parentList;
    if (folderElement.parentElement.classList.contains('swipe-container')) {
        parentList = folderElement.parentElement.parentElement; 
    } else {
        parentList = folderElement.parentElement; 
    }

    if (parentList) {
        Array.from(parentList.children).forEach(siblingNode => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEFOLDER_FOREACH_CALL_01");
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
                    openFolders.delete(sibId);
                    
                    const sibIcon = document.getElementById(`icon-${sibId}`);
                    if (sibIcon) sibIcon.className = 'bi bi-folder-fill text-warning fs-5 me-2';
                    
                    const sibArrow = sibFileEl.querySelector('.bi-chevron-up');
                    if (sibArrow) sibArrow.className = 'bi bi-chevron-down ms-auto text-muted small flex-shrink-0';

                    const openNestedFolders = sibChildContainer.querySelectorAll('div[id^="children-"]:not(.d-none)');
                    openNestedFolders.forEach(nestedContainer => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEFOLDER_FOREACH_FOREACH_CALL_01");
                        nestedContainer.classList.add('d-none');
                        
                        const nestedId = nestedContainer.id.replace('children-', '');
                        openFolders.delete(nestedId);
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
        openFolders.add(idStr);
        icon.className = 'bi bi-folder2-open text-warning fs-5 me-2';
        if (arrow) arrow.className = 'bi bi-chevron-up ms-auto text-muted small flex-shrink-0';
    } else {
        childContainer.classList.add('d-none');
        openFolders.delete(idStr);
        icon.className = 'bi bi-folder-fill text-warning fs-5 me-2';
        if (arrow) arrow.className = 'bi bi-chevron-down ms-auto text-muted small flex-shrink-0';

        const openNested = childContainer.querySelectorAll('div[id^="children-"]:not(.d-none)');
        openNested.forEach(nested => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEFOLDER_FOREACH_CALL_02");
            nested.classList.add('d-none');
            openFolders.delete(nested.id.replace('children-', ''));
        });
    }
}

function restoreOpenFolders() {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_RESTOREOPENFOLDERS_CALL_01");
    openFolders.forEach(folderId => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_RESTOREOPENFOLDERS_FOREACH_CALL_01");
        const childContainer = document.getElementById(`children-${folderId}`);
        const icon = document.getElementById(`icon-${folderId}`);
        const folderElement = document.getElementById(`file-${folderId}`);

        if (!childContainer || !icon || !folderElement) return;

        childContainer.classList.remove('d-none');
        icon.className = 'bi bi-folder2-open text-warning fs-5 me-2';

        const arrow = folderElement.querySelector('.bi-chevron-down, .bi-chevron-up');
        if (arrow) arrow.className = 'bi bi-chevron-up ms-auto text-muted small flex-shrink-0';
    });
}

function toggleFolderLock(folderId, folderName) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEFOLDERLOCK_CALL_01");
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
    }, () => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEFOLDERLOCK_SHOWCONFIRM_CALL_01");
        fetch('/toggle_lock', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ folder_id: folderId })
        })
        .then(r => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEFOLDERLOCK_SHOWCONFIRM_THEN_CALL_01"), r.json()))
        .then(data => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEFOLDERLOCK_SHOWCONFIRM_THEN_CALL_02");
            if (data.success) {
                lockedFolders = data.locked_folders;
                localStorage.setItem('bolt_locked_folders', JSON.stringify(lockedFolders));
                
                loadSavedFiles(1);
                updateGlobalLockUI();
                
                const isLocked = lockedFolders.includes(folderId);
                showToast(isLocked ? 'Folder locked' : 'Folder unlocked', isLocked ? 'warning' : 'success');
            } else {
                showToast('Failed to toggle lock', 'danger');
            }
        })
        .catch(err => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEFOLDERLOCK_SHOWCONFIRM_CATCH_CALL_01");globalThis.BoltDiag?.failure("BOLT_JS_LIBRARY_FOLDER_TOGGLEFOLDERLOCK_SHOWCONFIRM_CATCH_REJECT_01", err);
            showToast('Network error', 'danger');
        });
    });
}

function triggerUnlockCaptcha() {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TRIGGERUNLOCKCAPTCHA_CALL_01");
    if (!isLibraryLocked) {
        isLibraryLocked = true;
        updateGlobalLockUI();
        loadSavedFiles();
        showToast('Folders locked securely.', 'info');
        return;
    }
    
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let captchaStr = '';
    for (let i = 0; i < 6; i++) {
        captchaStr += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    
    captchaExpectedAnswer = captchaStr;
    
    document.getElementById('captchaQuestion').innerText = `Type this exact code: ${captchaStr}`;
    
    const inputEl = document.getElementById('captchaAnswer');
    inputEl.value = '';
    inputEl.type = 'text';
    
    const captchaModal = new bootstrap.Modal(document.getElementById('captchaModal'));
    captchaModal.show();
}

function verifyCaptcha() {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_VERIFYCAPTCHA_CALL_01");
    const userAnswer = document.getElementById('captchaAnswer').value.trim();
    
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
        setTimeout(() => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_VERIFYCAPTCHA_SETTIMEOUT_CALL_01"), inputEl.classList.remove('shake-invalid')), 400);
        showToast('Incorrect CAPTCHA. Try again.', 'danger');
    }
}

function updateGlobalLockUI() {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_UPDATEGLOBALLOCKUI_CALL_01");
    const icon = document.getElementById('globalLockIcon');
    if (isLibraryLocked) {
        icon.className = 'bi bi-lock-fill fs-6 text-danger';
    } else {
        icon.className = 'bi bi-unlock-fill fs-6 text-success';
    }
}

function extractAudio(fileId, filename) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_EXTRACTAUDIO_CALL_01");
    const btn = document.getElementById(`extract-btn-${fileId}`);
    
    if(btn) {
        btn.innerHTML = '<div class="spinner-border spinner-border-sm text-secondary" role="status"></div>';
        btn.disabled = true;
    }

    showToast(`Queued extraction for ${filename}...`, 'info');

    const convertHQ = localStorage.getItem('convertHQAudio') === 'true';

    const extractionStartedAt = Date.now();
    globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_AUDIO_EXTRACTION_REQUESTED', 'info');
    fetch('/extract_audio_manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
            file_id: fileId,
            filename: filename,
            convert_hq: convertHQ 
        })
    })
    .then(r => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_EXTRACTAUDIO_THEN_CALL_01"), r.json()))
    .then(data => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_EXTRACTAUDIO_THEN_CALL_02");
        if (data.success) {
            globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_AUDIO_EXTRACTION_REQUEST_ACCEPTED', 'info', {duration_ms: Date.now() - extractionStartedAt});
            showToast('Extraction task started!', 'success');
            
            switchView('dashboard');
            showActiveDownloads();
            
        } else {
            globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_AUDIO_EXTRACTION_REQUEST_REJECTED', 'error', {duration_ms: Date.now() - extractionStartedAt});
            showToast('Failed to start: ' + data.error, 'danger');
            if(btn) {
                btn.innerHTML = '<i class="bi bi-music-note-list"></i>';
                btn.disabled = false;
            }
        }
    })
    .catch(err => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_EXTRACTAUDIO_CATCH_CALL_01");globalThis.BoltDiag?.failure("BOLT_JS_LIBRARY_FOLDER_EXTRACTAUDIO_CATCH_REJECT_01", err);
        showToast('Network error', 'danger');
        if(btn) {
            btn.innerHTML = '<i class="bi bi-music-note-list"></i>';
            btn.disabled = false;
        }
    });
}

function extractSubtitles(fileId, filename) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_EXTRACTSUBTITLES_CALL_01");
    const btn = document.getElementById(`extract-sub-btn-${fileId}`);

    if (btn) {
        btn.innerHTML = '<div class="spinner-border spinner-border-sm text-info" role="status"></div>';
        btn.disabled = true;
    }

    showToast(`Queued subtitle extraction for ${filename}...`, 'info');

    const extractionStartedAt = Date.now();
    globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_SUBTITLE_EXTRACTION_REQUESTED', 'info');
    fetch('/extract_subs_manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            file_id: fileId,
            filename: filename
        })
    })
    .then(r => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_EXTRACTSUBTITLES_THEN_CALL_01"), r.json()))
    .then(data => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_EXTRACTSUBTITLES_THEN_CALL_02");
        if (data.success) {
            globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_SUBTITLE_EXTRACTION_REQUEST_ACCEPTED', 'info', {duration_ms: Date.now() - extractionStartedAt});
            showToast('Subtitle extraction started!', 'success');
            switchView('dashboard');
            showActiveDownloads();
        } else {
            globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_SUBTITLE_EXTRACTION_REQUEST_REJECTED', 'error', {duration_ms: Date.now() - extractionStartedAt});
            showToast('Failed to start: ' + (data.error || 'Unknown error'), 'danger');
            if (btn) {
                btn.innerHTML = 'SUBS';
                btn.disabled = false;
            }
        }
    })
    .catch(err => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_EXTRACTSUBTITLES_CATCH_CALL_01");globalThis.BoltDiag?.failure("BOLT_JS_LIBRARY_FOLDER_EXTRACTSUBTITLES_CATCH_REJECT_01", err);
        showToast('Network error', 'danger');
        if (btn) {
            btn.innerHTML = 'SUBS';
            btn.disabled = false;
        }
    });
}

function toggleAutoExtraction(rootFolderId, rootFolderName, enabled, event) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEAUTOEXTRACTION_CALL_01");
    if (event) {
        event.preventDefault();
        event.stopPropagation();
    }

    const nextState = !!enabled;
    autoExtractionFolders[rootFolderId] = nextState;
    localStorage.setItem('bolt_auto_extraction_folders', JSON.stringify(autoExtractionFolders));

    updateAutoExtractionButton(rootFolderId, nextState);

    globalThis.BoltDiag?.event(nextState ? 'BOLT_TRANSFER_UI_AUTO_EXTRACTION_START_REQUESTED' : 'BOLT_TRANSFER_UI_AUTO_EXTRACTION_STOP_REQUESTED', 'info');
    fetch(nextState ? '/auto_extract_folder/start' : '/auto_extract_folder/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            root_folder_id: rootFolderId,
            root_folder_name: rootFolderName,
            convert_hq: localStorage.getItem('convertHQAudio') === 'true'
        })
    })
    .then(r => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEAUTOEXTRACTION_THEN_CALL_01"), r.json()))
    .then(data => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEAUTOEXTRACTION_THEN_CALL_02");
        if (!data.success) {
            globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_AUTO_EXTRACTION_REQUEST_REJECTED', 'error');
            autoExtractionFolders[rootFolderId] = false;
            localStorage.setItem('bolt_auto_extraction_folders', JSON.stringify(autoExtractionFolders));
            updateAutoExtractionButton(rootFolderId, false);
            showToast(data.error || 'Unable to change auto extraction', 'danger');
            return;
        }

        globalThis.BoltDiag?.event(nextState ? 'BOLT_TRANSFER_UI_AUTO_EXTRACTION_START_ACCEPTED' : 'BOLT_TRANSFER_UI_AUTO_EXTRACTION_STOP_ACCEPTED', 'info');
        if (nextState) {
            showToast(
                `Auto extraction started for "${rootFolderName}". Already extracted files will be skipped.`,
                'success'
            );
        } else {
            showToast(
                `Auto extraction stopped for "${rootFolderName}". The current extraction may finish first.`,
                'warning'
            );
        }
    })
    .catch(err => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_TOGGLEAUTOEXTRACTION_CATCH_CALL_01");globalThis.BoltDiag?.failure("BOLT_JS_LIBRARY_FOLDER_TOGGLEAUTOEXTRACTION_CATCH_REJECT_01", err);
        autoExtractionFolders[rootFolderId] = !nextState;
        localStorage.setItem('bolt_auto_extraction_folders', JSON.stringify(autoExtractionFolders));
        updateAutoExtractionButton(rootFolderId, !nextState);
        showToast('Network error while changing auto extraction', 'danger');
    });
}

function updateAutoExtractionButton(rootFolderId, enabled) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_UPDATEAUTOEXTRACTIONBUTTON_CALL_01");
    const btn = document.getElementById(`auto-extract-${rootFolderId}`);
    if (!btn) return;

    btn.classList.toggle('btn-success', enabled);
    btn.classList.toggle('btn-outline-secondary', !enabled);
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    btn.title = enabled
        ? 'Auto extraction ON — click to stop after the current file'
        : 'Auto extraction OFF — click to start from the first folder';

    const label = btn.querySelector('.auto-extract-label');
    if (label) label.textContent = 'AUTO EXTRACTION';
}

function extractZip(fileId, filename) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_EXTRACTZIP_CALL_01");
    const btn = document.getElementById(`extract-zip-btn-${fileId}`);
    
    if(btn) {
        btn.innerHTML = '<div class="spinner-border spinner-border-sm text-secondary" role="status"></div>';
        btn.disabled = true;
    }

    showToast(`Queued extraction for ${filename}...`, 'info');

    const extractionStartedAt = Date.now();
    globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_ZIP_EXTRACTION_REQUESTED', 'info');
    fetch('/extract_zip_manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
            file_id: fileId,
            filename: filename
        })
    })
    .then(r => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_EXTRACTZIP_THEN_CALL_01"), r.json()))
    .then(data => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_EXTRACTZIP_THEN_CALL_02");
        if (data.success) {
            globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_ZIP_EXTRACTION_REQUEST_ACCEPTED', 'info', {duration_ms: Date.now() - extractionStartedAt});
            showToast('Zip extraction task started!', 'success');
            
            switchView('dashboard');
            showActiveDownloads();
            
        } else {
            globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_ZIP_EXTRACTION_REQUEST_REJECTED', 'error', {duration_ms: Date.now() - extractionStartedAt});
            showToast('Failed to start: ' + data.error, 'danger');
            if(btn) {
                btn.innerHTML = '<i class="fas fa-file-archive"></i>';
                btn.disabled = false;
            }
        }
    })
    .catch(err => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_FOLDER_EXTRACTZIP_CATCH_CALL_01");globalThis.BoltDiag?.failure("BOLT_JS_LIBRARY_FOLDER_EXTRACTZIP_CATCH_REJECT_01", err);
        showToast('Network error', 'danger');
        if(btn) {
            btn.innerHTML = '<i class="fas fa-file-archive"></i>';
            btn.disabled = false;
        }
    });
}
