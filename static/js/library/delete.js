// Library item and audio-track deletion controls.

function deleteFile(fileId, filename) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_DELETE_DELETEFILE_CALL_01");
    showConfirm({
        title: 'Delete File?',
        message: `Permanently delete "${filename}"?`,
        btnText: 'Delete',
        btnClass: 'btn-danger',
        iconClass: 'bi-trash3 text-danger'
    }, () => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_DELETE_DELETEFILE_SHOWCONFIRM_CALL_01");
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
            
            setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_DELETE_DELETEFILE_SHOWCONFIRM_SETTIMEOUT_CALL_01");
                innerEl.classList.add('deleting-item');
            }, 300);
        }

        fetch('/delete_file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file_id: fileId })
        })
        .then(r => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_DELETE_DELETEFILE_SHOWCONFIRM_THEN_CALL_01"), r.json()))
        .then(data => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_DELETE_DELETEFILE_SHOWCONFIRM_THEN_CALL_02");
            if (data.success) {
                setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_DELETE_DELETEFILE_SHOWCONFIRM_THEN_SETTIMEOUT_CALL_01");
                    if (outerEl) outerEl.remove();
                    loadSavedFiles(1, true); 
                }, 800);
            } else {
                showToast('Delete failed', 'danger');
                if (innerEl) innerEl.classList.remove('deleting-item');
            }
        });
    });
}

function confirmDeleteAudio(fileId, lang, parentName) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_DELETE_CONFIRMDELETEAUDIO_CALL_01");
    showConfirm({
        title: 'Delete Audio Track?',
        message: `Permanently delete the "${lang}" audio track for "${parentName}"?`,
        btnText: 'Delete Track',
        btnClass: 'btn-danger',
        iconClass: 'bi-trash3 text-danger'
    }, () => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_DELETE_CONFIRMDELETEAUDIO_SHOWCONFIRM_CALL_01");
        
        showToast(`Deleting ${lang} track...`, 'info');

        fetch('/delete_file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file_id: fileId })
        })
        .then(r => (globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_DELETE_CONFIRMDELETEAUDIO_SHOWCONFIRM_THEN_CALL_01"), r.json()))
        .then(data => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_DELETE_CONFIRMDELETEAUDIO_SHOWCONFIRM_THEN_CALL_02");
            if (data.success) {
                showToast(`Audio track "${lang}" deleted successfully.`, 'success');
                loadSavedFiles(1, true); 
            } else {
                showToast('Failed to delete audio track.', 'danger');
            }
        })
        .catch(err => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_DELETE_CONFIRMDELETEAUDIO_SHOWCONFIRM_CATCH_CALL_01");globalThis.BoltDiag?.failure("BOLT_JS_LIBRARY_DELETE_CONFIRMDELETEAUDIO_SHOWCONFIRM_CATCH_REJECT_01", err);
            (globalThis.BoltDiag?.event("BOLT_JS_LIBRARY_DELETE_CONFIRMDELETEAUDIO_SHOWCONFIRM_CATCH_ERR_01", "error"), console.error(err));
            showToast('Network error while deleting.', 'danger');
        });
    });
}
