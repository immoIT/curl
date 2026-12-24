// Pause, resume, cancel, confirmation, and file deletion controls.

function handleComplete(data) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_CONTROL_HANDLECOMPLETE_CALL_01");
    if(cancelledIds.has(data.download_id)) return;

    if (data.download_id && (data.download_id.startsWith('ext_') || data.download_id.startsWith('auto_ext_'))) {
        if (data.file_id) {
            activeExtractions.delete(data.file_id);
            updateExtractionButton(data.file_id, false);
        } else {
            for (const [fileId, task] of activeExtractions.entries()) {
                if (task.download_id === data.download_id) {
                    activeExtractions.delete(fileId);
                    updateExtractionButton(fileId, false);
                    break;
                }
            }
        }
    }

    if (data.download_id && data.download_id.startsWith('sub_')) {
        if (data.file_id) {
            activeSubExtractions.delete(data.file_id);
            updateSubExtractionButton(data.file_id, false);
        } else {
            for (const [fileId, task] of activeSubExtractions.entries()) {
                if (task.download_id === data.download_id) {
                    activeSubExtractions.delete(fileId);
                    updateSubExtractionButton(fileId, false);
                    break;
                }
            }
        }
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
        
        loadSavedFiles(currentLibraryPage, true);
        
        setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_CONTROL_HANDLECOMPLETE_SETTIMEOUT_CALL_01");
            el.style.opacity = '0';
            setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_CONTROL_HANDLECOMPLETE_SETTIMEOUT_SETTIMEOUT_CALL_01");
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

function handlePaused(data) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_CONTROL_HANDLEPAUSED_CALL_01");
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


function handleError(data) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_CONTROL_HANDLEERROR_CALL_01");
     if(cancelledIds.has(data.download_id)) return;

    if (data.download_id && (data.download_id.startsWith('ext_') || data.download_id.startsWith('auto_ext_'))) {
        if (data.file_id) {
            activeExtractions.delete(data.file_id);
            updateExtractionButton(data.file_id, false);
        } else {
            for (const [fileId, task] of activeExtractions.entries()) {
                if (task.download_id === data.download_id) {
                    activeExtractions.delete(fileId);
                    updateExtractionButton(fileId, false);
                    break;
                }
            }
        }
    }

    if (data.download_id && data.download_id.startsWith('sub_')) {
        if (data.file_id) {
            activeSubExtractions.delete(data.file_id);
            updateSubExtractionButton(data.file_id, false);
        } else {
            for (const [fileId, task] of activeSubExtractions.entries()) {
                if (task.download_id === data.download_id) {
                    activeSubExtractions.delete(fileId);
                    updateSubExtractionButton(fileId, false);
                    break;
                }
            }
        }
    }

    const el = document.getElementById(`download-${data.download_id}`);
    if (el) {
        const subPanel = document.getElementById(`sub-select-panel-${data.download_id}`);
        if (subPanel) subPanel.remove();
        const audioPanel = document.getElementById(`audio-select-panel-${data.download_id}`);
        if (audioPanel) audioPanel.remove();
        const torrentPanel = document.getElementById(`torrent-select-panel-${data.download_id}`);
        if (torrentPanel) torrentPanel.remove();
        const directPanel = document.getElementById(`direct-select-panel-${data.download_id}`);
        if (directPanel) directPanel.remove();
        const progWrap = el.querySelector('.progress');
        if (progWrap) progWrap.classList.remove('sub-progress-flash', 'd-none');
        el.classList.add('error');
        const errBar = el.querySelector('.progress-bar');
        if (errBar) {
            errBar.classList.remove('bg-warning', 'bg-info', 'progress-bar-striped', 'progress-bar-animated');
            errBar.classList.add('bg-danger');
            errBar.style.width = '100%';
        }
        el.querySelector('.status-text').innerHTML = `<span class="text-danger">Error: ${data.error}</span>`;
        showToast(`Error: ${data.error}`, 'danger');
    }
}

const confirmModalEl = document.getElementById('confirmModal');
const confirmModal = new bootstrap.Modal(confirmModalEl);
const confirmBtn = document.getElementById('confirmActionBtn');

function showConfirm(config, callback) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_CONTROL_SHOWCONFIRM_CALL_01");
    document.getElementById('modalTitle').textContent = config.title;
    document.getElementById('confirmMessage').textContent = config.message;
    confirmBtn.textContent = config.btnText;
    confirmBtn.className = 'btn px-4 ' + config.btnClass;
    document.getElementById('modalIcon').className = 'bi display-3 mb-3 d-block ' + config.iconClass;
    confirmCallback = callback;
    confirmModal.show();
}

if(confirmBtn) {
    confirmBtn.addEventListener('click', () => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_CONTROL_ADDEVENTLISTENER_CLICK_CALL_01");
        if (confirmCallback) confirmCallback();
        confirmModal.hide();
    });
}

function pauseDownload(id) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_CONTROL_PAUSEDOWNLOAD_CALL_01"); 
    showConfirm({
        title: 'Pause Download?',
        message: 'Do you want to pause this download temporarily?',
        btnText: 'Pause',
        btnClass: 'btn-warning',
        iconClass: 'bi-pause-circle text-warning'
    }, () => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_CONTROL_PAUSEDOWNLOAD_SHOWCONFIRM_CALL_01"); globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_PAUSE_REQUESTED', 'info'); socket.emit('pause_download', {download_id: id}); });
}

function resumeDownload(id) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_CONTROL_RESUMEDOWNLOAD_CALL_01"); 
    const el = document.getElementById(`download-${id}`);
    if (el) {
        el.classList.remove('paused');
        el.querySelector('.btn-resume').style.display = 'none';
        
        if (!id.startsWith('yt_') && !id.startsWith('ext_') && !id.startsWith('auto_ext_') && !id.startsWith('sub_')) {
            el.querySelector('.btn-pause').style.display = 'inline-block';
        }
        
        const statusText = el.querySelector('.status-text');
        if (statusText) {
            statusText.innerHTML = '<span class="text-primary fs-5"><i class="bi bi-arrow-down-circle bi-download-anim"></i></span>';
        }
    }
    globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_RESUME_REQUESTED', 'info');
    socket.emit('resume_download', {download_id: id}); 
}


function cancelDownload(id) {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_CONTROL_CANCELDOWNLOAD_CALL_01"); 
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
    }, () => {;globalThis.BoltDiag?.trace("BOLT_JS_SOCKETS_DOWNLOAD_CONTROL_CANCELDOWNLOAD_SHOWCONFIRM_CALL_01");
        if (typeof recordTransferObservation === 'function') {
            recordTransferObservation({download_id: id}, 'CANCEL_REQUESTED');
        }
        cancelledIds.add(id);

        if (id.startsWith('ext_') || id.startsWith('auto_ext_')) {
            for (const [fileId, task] of activeExtractions.entries()) {
                if (task.download_id === id) {
                    activeExtractions.delete(fileId);
                    updateExtractionButton(fileId, false);
                    break;
                }
            }
        }

        if (id.startsWith('sub_')) {
            for (const [fileId, task] of activeSubExtractions.entries()) {
                if (task.download_id === id) {
                    activeSubExtractions.delete(fileId);
                    updateSubExtractionButton(fileId, false);
                    break;
                }
            }
        }
        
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
