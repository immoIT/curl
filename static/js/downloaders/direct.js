// Direct URL downloader form handling.

if(document.getElementById('downloadForm')) {
    document.getElementById('downloadForm').addEventListener('submit', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_DIRECT_ADDEVENTLISTENER_SUBMIT_CALL_01");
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
        globalThis.BoltDiag?.event(extractZip ? 'BOLT_TRANSFER_UI_DIRECT_ZIP_REQUESTED' : 'BOLT_TRANSFER_UI_DIRECT_REQUESTED', 'info');
        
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
