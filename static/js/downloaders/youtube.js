const ytForm = document.getElementById('ytSearchForm');

if(ytForm) {
    ytForm.addEventListener('submit', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_YOUTUBE_ADDEVENTLISTENER_SUBMIT_CALL_01");
        e.preventDefault();
        fetchYoutubeInfo();
    });
}

function fetchYoutubeInfo() {;globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_YOUTUBE_FETCHYOUTUBEINFO_CALL_01");
    const url = document.getElementById('ytUrl').value;
    const loading = document.getElementById('ytLoading');
    const infoArea = document.getElementById('ytInfoArea');
    const fetchBtn = document.getElementById('ytFetchBtn');

    if(!url) return showToast('Please enter a YouTube URL', 'warning');

    loading.classList.remove('d-none');
    infoArea.classList.add('d-none');
    fetchBtn.disabled = true;

    fetch('/youtube/fetch_info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
    })
    .then(r => (globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_YOUTUBE_FETCHYOUTUBEINFO_THEN_CALL_01"), r.json()))
    .then(data => {;globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_YOUTUBE_FETCHYOUTUBEINFO_THEN_CALL_02");
        if (data.success) {
            document.getElementById('ytThumb').src = data.thumbnail;
            document.getElementById('ytTitle').innerText = data.title;
            document.getElementById('ytDur').innerText = data.duration;
            
            const qualityList = document.getElementById('ytQualities');
            qualityList.innerHTML = '';
            
            if(data.formats.length === 0) {
                 qualityList.innerHTML = '<div class="text-muted p-2">No suitable formats found.</div>';
            } else {
                data.formats.forEach(f => {;globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_YOUTUBE_FETCHYOUTUBEINFO_THEN_FOREACH_CALL_01");
                    const btn = document.createElement('button');
                    btn.className = "list-group-item list-group-item-action d-flex justify-content-between align-items-center";
                    btn.innerHTML = `<span><i class="bi bi-film me-2"></i>${f.res}</span>
                                     <span class="badge bg-primary rounded-pill">${f.size}</span>`;
                    
                    btn.onclick = () => {;globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_YOUTUBE_FETCHYOUTUBEINFO_THEN_FOREACH_ONCLICK_CALL_01");
                        hideActiveDownloads(); 
                        showYtLine();          
                        performYoutubeDownload(url, f.res);
                    };
                    qualityList.appendChild(btn);
                });
            }
            
            infoArea.classList.remove('d-none');
        } else {
            showToast("Error: " + data.error, 'danger');
        }
    })
    .catch(err => (globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_YOUTUBE_FETCHYOUTUBEINFO_CATCH_CALL_01"), globalThis.BoltDiag?.failure("BOLT_JS_DOWNLOADERS_YOUTUBE_FETCHYOUTUBEINFO_CATCH_REJECT_01", err), showToast("Fetch failed: " + err.message, 'danger')))
    .finally(() => {;globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_YOUTUBE_FETCHYOUTUBEINFO_FINALLY_CALL_01");
        loading.classList.add('d-none');
        fetchBtn.disabled = false;
    });
}

async function performYoutubeDownload(url, resolution) {;globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_YOUTUBE_PERFORMYOUTUBEDOWNLOAD_CALL_01");
    try {
        const res = await fetch('/youtube/download_and_upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url, resolution })
        });

        const data = await res.json();
        if (!data.success) throw new Error(data.error);

    } catch (e) {;globalThis.BoltDiag?.failure("BOLT_JS_DOWNLOADERS_YOUTUBE_PERFORMYOUTUBEDOWNLOAD_EXC_01", e);
        hideYtLine();
        showToast(e.message, 'danger');
    }
}

function showYtLine() {;globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_YOUTUBE_SHOWYTLINE_CALL_01");
    document.getElementById('ytThinProgress')?.classList.remove('d-none');
}

function hideYtLine() {;globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_YOUTUBE_HIDEYTLINE_CALL_01");
    document.getElementById('ytThinProgress')?.classList.add('d-none');
}

// =========================================================
