// Input, validation, formatting, and clipboard utilities.

function formatBytes(bytes, decimals = 2) {
    BoltLog.call('utils.formatBytes');
    if (!+bytes) return '0 B';
    if (typeof bytes === 'string') return bytes;

    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

function showToast(msg, type='primary') {
    BoltLog.call('utils.showToast');
    const toastEl = document.getElementById('liveToast');
    const toast = new bootstrap.Toast(toastEl);
    
    document.getElementById('toastBody').innerText = msg;
    
    toastEl.className = `toast align-items-center text-white bg-${type} border-0`;
    
    toast.show();
}

async function pasteText(id) {
    BoltLog.call('utils.pasteText');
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
    BoltLog.call('utils.detectFilename');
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

    BoltLog.http('/detect_filename', {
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

function debounceDirectUrl(immediate = false) {
    BoltLog.call('utils.debounceDirectUrl');
     clearTimeout(directUrlDebounceTimer);
     if(immediate) validateDirectUrl();
     else directUrlDebounceTimer = setTimeout(validateDirectUrl, 800);
}

function validateDirectUrl() {
    BoltLog.call('utils.validateDirectUrl');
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

function debounceConvertGDrive(immediate = false) {
    BoltLog.call('utils.debounceConvertGDrive');
    clearTimeout(debounceTimer);
    if(immediate) validateAndConvert();
    else debounceTimer = setTimeout(validateAndConvert, 800);
}

function validateAndConvert() {
    BoltLog.call('utils.validateAndConvert');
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
    BoltLog.call('utils.copyGDriveLink');
    const link = document.getElementById('hiddenDirectLink').value;
    if(link) {
        navigator.clipboard.writeText(link).then(() => showToast('Direct Link Copied!', 'success'));
    }
}

// =========================================================
