// Library item and audio-track deletion controls.

function deleteFile(fileId, filename) {
    BoltLog.call('delete.deleteFile');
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

        BoltLog.http('/delete_file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file_id: fileId })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                setTimeout(() => {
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

function confirmDeleteAudio(fileId, lang, parentName) {
    BoltLog.call('delete.confirmDeleteAudio');
    showConfirm({
        title: 'Delete Audio Track?',
        message: `Permanently delete the "${lang}" audio track for "${parentName}"?`,
        btnText: 'Delete Track',
        btnClass: 'btn-danger',
        iconClass: 'bi-trash3 text-danger'
    }, () => {
        
        showToast(`Deleting ${lang} track...`, 'info');

        BoltLog.http('/delete_file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file_id: fileId })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                showToast(`Audio track "${lang}" deleted successfully.`, 'success');
                loadSavedFiles(1, true); 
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
