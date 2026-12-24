// Input, validation, formatting, and clipboard utilities.

function formatBytes(bytes, decimals = 2) {;globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_FORMATBYTES_CALL_01");
    if (!+bytes) return '0 B';
    if (typeof bytes === 'string') return bytes;

    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

function showToast(msg, type='primary') {;globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_SHOWTOAST_CALL_01");
    const toastEl = document.getElementById('liveToast');
    const toast = new bootstrap.Toast(toastEl);
    
    document.getElementById('toastBody').innerText = msg;
    
    toastEl.className = `toast align-items-center text-white bg-${type} border-0`;
    
    toast.show();
}

async function pasteText(id) {;globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_PASTETEXT_CALL_01");
    try {
        const text = await navigator.clipboard.readText();
        const el = document.getElementById(id);
        el.value = text;
        
        if(id === 'url') debounceDirectUrl(true);
        if(id === 'gdriveUrl') debounceConvertGDrive(true);
        if(id === 'torrentUrl' || id === 'ytUrl') {
            el.focus(); 
        }
    } catch(e) {;globalThis.BoltDiag?.failure("BOLT_JS_CORE_UTILS_PASTETEXT_EXC_01", e); 
        showToast('Clipboard access denied or empty', 'warning'); 
    }
}

function detectFilename() {;globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_DETECTFILENAME_CALL_01");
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
    .then(r => (globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_DETECTFILENAME_THEN_CALL_01"), r.json()))
    .then(data => {;globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_DETECTFILENAME_THEN_CALL_02");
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

function debounceDirectUrl(immediate = false) {;globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_DEBOUNCEDIRECTURL_CALL_01");
     clearTimeout(directUrlDebounceTimer);
     if(immediate) validateDirectUrl();
     else directUrlDebounceTimer = setTimeout(validateDirectUrl, 800);
}

function validateDirectUrl() {;globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_VALIDATEDIRECTURL_CALL_01");
     const input = document.getElementById('url');
     const url = input.value.trim();
     
     if(!url) {
         document.getElementById('filenamePreviewWrapper').style.display = 'none';
         return;
     }
     
     const isUrl = url.match(/^(http|https):\/\/[^ "]+$/);
     if (!isUrl) {
         input.classList.add('shake-invalid');
         setTimeout(() => (globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_VALIDATEDIRECTURL_SETTIMEOUT_CALL_01"), input.classList.remove('shake-invalid')), 400);
         showToast('Invalid URL', 'warning');
         return;
     }
     
     detectFilename();
}

function debounceConvertGDrive(immediate = false) {;globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_DEBOUNCECONVERTGDRIVE_CALL_01");
    clearTimeout(debounceTimer);
    if(immediate) validateAndConvert();
    else debounceTimer = setTimeout(validateAndConvert, 800);
}

function validateAndConvert() {;globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_VALIDATEANDCONVERT_CALL_01");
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
        setTimeout(() => (globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_VALIDATEANDCONVERT_SETTIMEOUT_CALL_01"), input.classList.remove('shake-invalid')), 400);
        showToast('Invalid Google Drive Link', 'warning');
        resultDiv.style.display = 'none';
        return;
    }

    const directLink = `https://drive.google.com/uc?export=download&id=${fileId}`;
    
    document.getElementById('gdriveFilenameDisplay').innerText = directLink;
    document.getElementById('hiddenDirectLink').value = directLink;
    resultDiv.style.display = 'block';
}

function copyGDriveLink() {;globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_COPYGDRIVELINK_CALL_01");
    const link = document.getElementById('hiddenDirectLink').value;
    if(link) {
        navigator.clipboard.writeText(link).then(() => (globalThis.BoltDiag?.trace("BOLT_JS_CORE_UTILS_COPYGDRIVELINK_THEN_CALL_01"), showToast('Direct Link Copied!', 'success')));
    }
}

// =========================================================
