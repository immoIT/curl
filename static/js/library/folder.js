// Folder expansion/locking and extraction controls.

function toggleFolder(folderId, triggerElement = null) {
    const childContainer = document.getElementById(`children-${folderId}`);
    const folderElement = document.getElementById(`file-${folderId}`);

    if (!childContainer || !folderElement) return;

    // The root folder is wrapped by .swipe-container; nested folders are not.
    const swipeContainer = folderElement.closest('.root-folder-swipe');
    const folderButton = triggerElement || folderElement.querySelector('.folder-toggle');
    const icon = document.getElementById(`icon-${folderId}`);

    // Opening a folder should always bring its content back to the normal position.
    if (swipeContainer) {
        const swipeContent = swipeContainer.querySelector('.swipe-content');
        if (swipeContent) {
            swipeContent.style.transition = 'transform .2s ease-out';
            swipeContent.style.transform = 'translateX(0)';
        }
        swipeContainer.classList.remove('is-swiping', 'is-swiping-right');
    }

    // Find the list that contains this folder. This works for both root and
    // nested folders and does not depend on fragile parentElement positions.
    const parentList = swipeContainer
        ? swipeContainer.parentElement
        : folderElement.parentElement;

    if (parentList) {
        Array.from(parentList.children).forEach(siblingNode => {
            let siblingFolder = null;

            if (siblingNode.classList.contains('swipe-container')) {
                siblingFolder = siblingNode.querySelector('.swipe-content[id^="file-"]');
            } else if (siblingNode.id && siblingNode.id.startsWith('file-')) {
                siblingFolder = siblingNode;
            }

            if (!siblingFolder || siblingFolder.id === folderElement.id) return;

            const siblingId = siblingFolder.id.slice('file-'.length);
            const siblingChildren = document.getElementById(`children-${siblingId}`);
            if (!siblingChildren || siblingChildren.classList.contains('d-none')) return;

            siblingChildren.classList.add('d-none');

            const siblingIcon = document.getElementById(`icon-${siblingId}`);
            if (siblingIcon) {
                siblingIcon.className = 'bi bi-folder-fill text-warning fs-5 me-2 flex-shrink-0';
            }

            const siblingButton = siblingFolder.querySelector('.folder-toggle');
            const siblingArrow = siblingButton?.querySelector('.folder-arrow');
            if (siblingArrow) {
                siblingArrow.className = 'bi bi-chevron-down ms-auto text-muted small flex-shrink-0 folder-arrow';
            }

            // Reset any open descendants when their parent is collapsed.
            siblingChildren.querySelectorAll('div[id^="children-"]').forEach(nested => {
                nested.classList.add('d-none');
                const nestedId = nested.id.slice('children-'.length);
                const nestedIcon = document.getElementById(`icon-${nestedId}`);
                if (nestedIcon) {
                    nestedIcon.className = 'bi bi-folder-fill text-warning fs-5 me-2 flex-shrink-0';
                }
                const nestedButton = document
                    .getElementById(`file-${nestedId}`)
                    ?.querySelector('.folder-toggle');
                const nestedArrow = nestedButton?.querySelector('.folder-arrow');
                if (nestedArrow) {
                    nestedArrow.className = 'bi bi-chevron-down ms-auto text-muted small flex-shrink-0 folder-arrow';
                }
            });
        });
    }

    const isClosed = childContainer.classList.contains('d-none');

    if (isClosed) {
        childContainer.classList.remove('d-none');
        if (icon) {
            icon.className = 'bi bi-folder2-open text-warning fs-5 me-2 flex-shrink-0';
        }
        const arrow = folderButton?.querySelector('.folder-arrow') ||
                      folderElement.querySelector('.folder-arrow');
        if (arrow) {
            arrow.className = 'bi bi-chevron-up ms-auto text-muted small flex-shrink-0 folder-arrow';
        }
    } else {
        childContainer.classList.add('d-none');
        if (icon) {
            icon.className = 'bi bi-folder-fill text-warning fs-5 me-2 flex-shrink-0';
        }
        const arrow = folderButton?.querySelector('.folder-arrow') ||
                      folderElement.querySelector('.folder-arrow');
        if (arrow) {
            arrow.className = 'bi bi-chevron-down ms-auto text-muted small flex-shrink-0 folder-arrow';
        }
    }
}

function setupFolderClickHandling() {
    const library = document.getElementById('savedFilesList');
    if (!library || library.dataset.folderClickBound === '1') return;

    // Event delegation is important because the library is re-rendered after
    // every refresh/pagination operation.
    library.addEventListener('click', (event) => {
        const button = event.target.closest('.folder-toggle');
        if (!button || !library.contains(button)) return;

        // A swipe should never turn into an accidental folder open/close.
        if (button.closest('.root-folder-swipe')?.dataset.suppressClick === '1') {
            event.preventDefault();
            event.stopPropagation();
            return;
        }

        event.preventDefault();
        event.stopPropagation();

        const folderId = button.dataset.folderId;
        if (folderId) toggleFolder(folderId, button);
    });

    library.dataset.folderClickBound = '1';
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
            // Refresh immediately and again after the background upload has had
            // time to update Drive/history. The socket library_update remains
            // the primary refresh path when the backend emits it.
            loadSavedFiles();
            setTimeout(() => loadSavedFiles(), 1200);
            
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
            // Refresh immediately and again after the background upload has had
            // time to update Drive/history. The socket library_update remains
            // the primary refresh path when the backend emits it.
            loadSavedFiles();
            setTimeout(() => loadSavedFiles(), 1200);
            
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
