const ytForm = document.getElementById('ytSearchForm');

if(ytForm) {
    ytForm.addEventListener('submit', (e) => {
        e.preventDefault();
        fetchYoutubeInfo();
    });
}

function fetchYoutubeInfo() {
    BoltLog.call('youtube.fetchYoutubeInfo');
    const url = document.getElementById('ytUrl').value;
    const loading = document.getElementById('ytLoading');
    const infoArea = document.getElementById('ytInfoArea');
    const fetchBtn = document.getElementById('ytFetchBtn');

    if(!url) return showToast('Please enter a YouTube URL', 'warning');

    loading.classList.remove('d-none');
    infoArea.classList.add('d-none');
    fetchBtn.disabled = true;

    BoltLog.http('/youtube/fetch_info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
    })
    .then(r => r.json())
    .then(data => {
        if (data.success) {
            document.getElementById('ytThumb').src = data.thumbnail;
            document.getElementById('ytTitle').innerText = data.title;
            document.getElementById('ytDur').innerText = data.duration;
            
            const qualityList = document.getElementById('ytQualities');
            qualityList.innerHTML = '';
            
            if(data.formats.length === 0) {
                 qualityList.innerHTML = '<div class="text-muted p-2">No suitable formats found.</div>';
            } else {
                data.formats.forEach(f => {
                    const btn = document.createElement('button');
                    btn.className = "list-group-item list-group-item-action d-flex justify-content-between align-items-center";
                    btn.innerHTML = `<span><i class="bi bi-film me-2"></i>${f.res}</span>
                                     <span class="badge bg-primary rounded-pill">${f.size}</span>`;
                    
                    btn.onclick = () => {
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
    .catch(err => showToast("Fetch failed: " + err.message, 'danger'))
    .finally(() => {
        loading.classList.add('d-none');
        fetchBtn.disabled = false;
    });
}

async function performYoutubeDownload(url, resolution) {
    BoltLog.call('youtube.performYoutubeDownload');
    try {
        const res = await BoltLog.http('/youtube/download_and_upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url, resolution })
        });

        const data = await res.json();
        if (!data.success) throw new Error(data.error);

    } catch (e) {
        hideYtLine();
        showToast(e.message, 'danger');
    }
}

function showYtLine() {
    BoltLog.call('youtube.showYtLine');
    document.getElementById('ytThinProgress')?.classList.remove('d-none');
}

function hideYtLine() {
    BoltLog.call('youtube.hideYtLine');
    document.getElementById('ytThinProgress')?.classList.add('d-none');
}

// =========================================================
