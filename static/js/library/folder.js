// Folder expansion/locking and extraction controls.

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
            // The backend immediately reports the task over Socket.IO.
            // The spinner state therefore stays authoritative on the server and
            // is restored automatically after a page refresh.
            
        } else {
            showToast('Failed to start: ' + data.error, 'danger');
            if(btn) {
                btn.innerHTML = '<i class="bi bi-music-note-list"></i>';
                btn.disabled = false;
            }
        }
    })
    .catch(err => {
        showToast('Network error', 'danger');
        if(btn) {
            btn.innerHTML = '<i class="bi bi-music-note-list"></i>';
            btn.disabled = false;
        }
    });
}

// Toggle sequential auto-extraction for one Library root folder.
// The server owns the queue so it keeps running even if the library is paged/refreshed.
function toggleAutoExtraction(rootFolderId, rootFolderName, enabled, event) {
    if (event) {
        event.preventDefault();
        event.stopPropagation();
    }

    const nextState = !!enabled;
    autoExtractionFolders[rootFolderId] = nextState;
    localStorage.setItem('bolt_auto_extraction_folders', JSON.stringify(autoExtractionFolders));

    updateAutoExtractionButton(rootFolderId, nextState);

    fetch(nextState ? '/auto_extract_folder/start' : '/auto_extract_folder/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            root_folder_id: rootFolderId,
            root_folder_name: rootFolderName,
            convert_hq: localStorage.getItem('convertHQAudio') === 'true'
        })
    })
    .then(r => r.json())
    .then(data => {
        if (!data.success) {
            autoExtractionFolders[rootFolderId] = false;
            localStorage.setItem('bolt_auto_extraction_folders', JSON.stringify(autoExtractionFolders));
            updateAutoExtractionButton(rootFolderId, false);
            showToast(data.error || 'Unable to change auto extraction', 'danger');
            return;
        }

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
    .catch(() => {
        autoExtractionFolders[rootFolderId] = !nextState;
        localStorage.setItem('bolt_auto_extraction_folders', JSON.stringify(autoExtractionFolders));
        updateAutoExtractionButton(rootFolderId, !nextState);
        showToast('Network error while changing auto extraction', 'danger');
    });
}

function updateAutoExtractionButton(rootFolderId, enabled) {
    const btn = document.getElementById(`auto-extract-${rootFolderId}`);
    if (!btn) return;

    btn.classList.toggle('btn-success', enabled);
    btn.classList.toggle('btn-outline-secondary', !enabled);
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    btn.title = enabled
        ? 'Auto extraction ON — click to stop after the current file'
        : 'Auto extraction OFF — click to start from the first folder';

    const icon = btn.querySelector('i');
    const label = btn.querySelector('.auto-extract-label');
    if (icon) icon.className = `bi ${enabled ? 'bi-toggle-on' : 'bi-toggle-off'}`;
    if (label) label.textContent = enabled ? 'AUTO ON' : 'AUTO OFF';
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
            // The backend immediately reports the task over Socket.IO.
            // The spinner state therefore stays authoritative on the server and
            // is restored automatically after a page refresh.
            
        } else {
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
