const video = document.getElementById('video');
const wrapper = document.getElementById('wrapper');
const rotator = document.getElementById('rotator');
const controls = document.getElementById('controls');
const videoTitle = document.getElementById('videoTitle');
const centerPlayBtn = document.getElementById('centerPlayBtn');

const progressBg = document.getElementById('progressBg');
const progressFill = document.getElementById('progressFill');
const zoomIcon = document.getElementById('zoomIcon');
const zoomBtn = document.getElementById('zoomBtn'); 
const speedBtn = document.getElementById('speedBtn');
const qualityBtn = document.getElementById('qualityBtn');
const volSlider = document.getElementById('volSlider');
const muteBtn = document.getElementById('muteBtn');
const closePlayerBtn = document.getElementById('closePlayerBtn');

const playerSkeleton = document.getElementById('playerSkeleton');
let isSkeletonVisible = false;
let skeletonHidden = false;
let audioSyncComplete = false;

let playerModalInstance = null;
let hideTimer;
let controlHideTimer;
let isHoveringControls = false;
// FIXED: last user interaction timestamp — hide decision is activity-based
let lastControlActivity = Date.now();
// FIXED v3: force-hide cooldown aur max-visible cap (TV synthetic events se bachav)
let lastControlsShownAt = Date.now();
let controlsForceHiddenAt = 0;
let isOverlay = false; 
let isRotated = false;
let zoomIdx = 0;
let subOffset = 0; 
const zoomModes = ['contain', 'fill', 'cover', 'smart-crop']; 
const zoomIcons = ['fa-expand', 'fa-arrows-alt-h', 'fa-compress-arrows-alt', 'fa-crop'];

let externalAudio = new Audio();
let audioSelectionToken = 0;
let externalAudioActive = false;
let externalAudioTrackKey = null;
let availableAudioTracks = []; 
let currentAudioIdx = 0;
let syncInterval; 
const SYNC_THRESHOLD = 0.050;

// Skeleton control functions
function showSkeleton() {
    if (playerSkeleton) {
        playerSkeleton.classList.remove('hidden');
        isSkeletonVisible = true;
        skeletonHidden = false;
        // Immediately hide all controls (bottom bar, center play, title, close)
        hideControls(true);
    }
}

function hideSkeleton() {
    if (!skeletonHidden && isSkeletonVisible) {
        if (playerSkeleton) playerSkeleton.classList.add('hidden');
        isSkeletonVisible = false;
        skeletonHidden = true;
        // Do NOT show controls automatically.
        // They will only appear when the user clicks/taps.
    }
}


function onWaiting() {
    if (!video.paused && !video.ended) {
        showSkeleton();
    }
}

function onPlaying() {
    if (audioSyncComplete) {
        hideSkeleton();
    }
}

function loadExternalAudioTracks(driveId) {
    const menu = document.getElementById('audioMenu');
    const audioBtn = menu ? menu.previousElementSibling : null;
    availableAudioTracks = [{
        label: 'D',
        localId: null,
        driveId: null
    }];
    currentAudioIdx = 0;
    if (audioBtn) {
        audioBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
        audioBtn.onclick = null;
    }
    try {
        fetch(`/get_folder_audio/${driveId}`)
            .then(res => res.json())
            .then(tracks => {
                if (Array.isArray(tracks)) {
                    tracks.forEach(track => {
                        let shortCode = 'TRK';
                        const match = track.name.match(/audio-track-([a-z0-9]+)/i);
                        if (match) shortCode = match[1].toUpperCase().substring(0, 3);
                        let existing = availableAudioTracks.find(t => t.label === shortCode);
                        if (existing) {
                            if (track.source === 'local') existing.localId = track.id;
                            else existing.driveId = track.id;
                        } else {
                            availableAudioTracks.push({
                                label: shortCode,
                                localId: track.source === 'local' ? track.id : null,
                                driveId: track.source === 'drive' ? track.id : null
                            });
                        }
                    });
                }
                let trackToSelect = availableAudioTracks[0];
                let elementToSelect = null;
                if (window.preferredAudioLabel) {
                    const wanted = String(window.preferredAudioLabel).trim().toUpperCase();
                    const foundTrack = availableAudioTracks.find(t => String(t.label).trim().toUpperCase() === wanted);
                    if (foundTrack) {
                        trackToSelect = foundTrack;
                    }
                }
                menu.innerHTML = '';
                availableAudioTracks.forEach((trackObj) => {
                    const div = document.createElement('div');
                    div.className = 'menu-opt';
                    div.innerText = trackObj.label;
                    if (trackObj.label === trackToSelect.label) {
                        div.classList.add('selected');
                        elementToSelect = div;
                    }
                    div.onclick = () => {
                        selectAudioTrack(trackObj, div);
                        toggleMenu('audioMenu');
                    };
                    menu.appendChild(div);
                });
                if (audioBtn) {
                    audioBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); cycleAudio(); };
                }
                selectAudioTrack(trackToSelect, elementToSelect);
            })
            .catch(err => {
                console.error("Audio Load Error:", err);
                if (audioBtn) {
                    audioBtn.innerHTML = '<span class="btn-text">D</span>';
                    audioBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); cycleAudio(); };
                }
                menu.innerHTML = '';
                const div = document.createElement('div');
                div.className = 'menu-opt selected';
                div.innerText = 'D';
                div.onclick = () => {
                    selectAudioTrack(availableAudioTracks[0], div);
                    toggleMenu('audioMenu');
                };
                menu.appendChild(div);
                selectAudioTrack(availableAudioTracks[0], null);
            });
    } catch (err) {
        console.error("Audio Load Error:", err);
        if (audioBtn) {
            audioBtn.innerHTML = '<span class="btn-text">D</span>';
            audioBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); cycleAudio(); };
        }
        menu.innerHTML = '';
        const div = document.createElement('div');
        div.className = 'menu-opt selected';
        div.innerText = 'D';
        div.onclick = () => {
            selectAudioTrack(availableAudioTracks[0], div);
            toggleMenu('audioMenu');
        };
        menu.appendChild(div);
        selectAudioTrack(availableAudioTracks[0], null);
    }
}

function isExternalAudioActive() {
    return externalAudioActive &&
           externalAudioTrackKey !== null &&
           String(window.preferredAudioLabel || '').trim().toUpperCase() !== 'D' &&
           !!externalAudio.src;
}

function stopExternalAudio(resetSource = true) {
    externalAudioActive = false;
    externalAudioTrackKey = null;
    try { externalAudio.pause(); } catch (e) {}
    externalAudio.oncanplaythrough = null;
    externalAudio.onerror = null;
    externalAudio.onended = null;
    if (resetSource) {
        try { externalAudio.currentTime = 0; } catch (e) {}
        externalAudio.removeAttribute('src');
        externalAudio.load();
    }
}

async function playExternalAudioOnce(selectionToken) {
    if (selectionToken !== audioSelectionToken || !isExternalAudioActive() || video.paused) {
        return false;
    }

    try {
        if (Math.abs(externalAudio.currentTime - video.currentTime) > 0.05) {
            externalAudio.currentTime = video.currentTime;
        }
        externalAudio.playbackRate = video.playbackRate;
        if (!externalAudio.paused) return true;

        await externalAudio.play();

        // A pending play() can resolve after the user has switched back to D
        // or another track. Never allow that stale request to keep playing.
        if (selectionToken !== audioSelectionToken || !isExternalAudioActive() || video.paused) {
            externalAudio.pause();
            return false;
        }
        return true;
    } catch (e) {
        if (selectionToken === audioSelectionToken && isExternalAudioActive()) {
            console.warn('External audio play failed:', e);
        }
        return false;
    }
}

async function selectAudioTrack(trackObj, element) {
    const selectionToken = ++audioSelectionToken;
    const selectedLabel = String(trackObj?.label || 'D').trim().toUpperCase();
    const selectedTrackKey = trackObj?.driveId ? String(trackObj.driveId) : null;

    window.preferredAudioLabel = trackObj?.label || 'D';
    externalAudioActive = false;
    externalAudioTrackKey = null;

    if (element) {
        document.querySelectorAll('#audioMenu .menu-opt').forEach(opt => opt.classList.remove('selected'));
        element.classList.add('selected');
    }
    const audioBtn = document.getElementById('audioMenu')?.previousElementSibling;
    if (audioBtn) audioBtn.innerHTML = `<span class="btn-text">${trackObj?.label || 'D'}</span>`;

    setPlayerSyncing(true);
    hideControls(true);
    video.pause();
    stopExternalAudio(true);

    // D/native audio is a hard exclusive mode: no external source, no external
    // playback flag, and native video audio is unmuted.
    if (selectedLabel === 'D' || !trackObj?.driveId) {
        video.muted = false;
        audioSyncComplete = true;
        setPlayerSyncing(false);
        hideSkeleton();
        if (selectionToken !== audioSelectionToken) return;
        try {
            await video.play();
        } catch (e) {}
        if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
        showControls(3000);
        return;
    }

    const audioSrc = `/stream_drive/${trackObj.driveId}`;
    externalAudioTrackKey = selectedTrackKey;
    externalAudioActive = true;
    externalAudio.src = audioSrc;
    externalAudio.load();
    video.muted = true;

    const audioReady = new Promise((resolve, reject) => {
        const onReady = () => {
            externalAudio.removeEventListener('canplay', onReady);
            externalAudio.removeEventListener('error', onError);
            resolve();
        };
        const onError = (e) => {
            externalAudio.removeEventListener('canplay', onReady);
            externalAudio.removeEventListener('error', onError);
            reject(e);
        };
        externalAudio.addEventListener('canplay', onReady);
        externalAudio.addEventListener('error', onError);
    });

    const videoReady = new Promise((resolve) => {
        if (video.readyState >= 3) { resolve(); return; }
        const onCanPlay = () => {
            video.removeEventListener('canplay', onCanPlay);
            resolve();
        };
        video.addEventListener('canplay', onCanPlay);
        setTimeout(resolve, 3000);
    });

    try {
        await Promise.all([audioReady, videoReady]);
        if (selectionToken !== audioSelectionToken || !isExternalAudioActive()) return;

        externalAudio.currentTime = video.currentTime;
        externalAudio.playbackRate = video.playbackRate;

        // Start video first while muted. Only after video playback succeeds do we
        // start the single external audio element.
        try {
            await video.play();
        } catch (playErr) {
            throw playErr;
        }

        if (selectionToken !== audioSelectionToken || !isExternalAudioActive()) {
            externalAudio.pause();
            return;
        }

        const externalStarted = await playExternalAudioOnce(selectionToken);
        if (!externalStarted) throw new Error('External audio did not start');

        const drift = Math.abs(externalAudio.currentTime - video.currentTime);
        if (drift > 0.05 && isExternalAudioActive()) {
            externalAudio.currentTime = video.currentTime;
        }
        audioSyncComplete = true;
        setPlayerSyncing(false);
        hideSkeleton();
        showToast("Audio Synced Successfully", "success");
        if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
        showControls(3000);
    } catch (err) {
        if (selectionToken !== audioSelectionToken) return;
        console.error('Audio sync failed:', err);
        stopExternalAudio(true);
        video.muted = false;
        audioSyncComplete = true;
        setPlayerSyncing(false);
        hideSkeleton();
        showToast("Audio track failed. Using default.", "danger");
        await video.play().catch(() => {});
        if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
        showControls(3000);
    }
}


function cycleAudio() {
    if (availableAudioTracks.length <= 1) {
        showToast("No other audio tracks", "info");
        return;
    }
    const currentTrackIdx = availableAudioTracks.findIndex(t => String(t.label).trim().toUpperCase() === String(window.preferredAudioLabel || '').trim().toUpperCase());
    if (currentTrackIdx !== -1) {
        currentAudioIdx = currentTrackIdx;
    }
    currentAudioIdx = (currentAudioIdx + 1) % availableAudioTracks.length;
    const track = availableAudioTracks[currentAudioIdx];
    const menuItems = document.querySelectorAll('#audioMenu .menu-opt');
    let targetEl = null;
    menuItems.forEach(el => {
        if (el.innerText === track.label) targetEl = el;
    });
    selectAudioTrack(track, targetEl);
}

function setPlayerSyncing(isSyncing) {
    const bufferingIcon = document.getElementById('bufferingIcon');
    if (isSyncing) {
        if (bufferingIcon) bufferingIcon.style.display = 'block';
        showSkeleton(); // Shows the skeleton loader during seeking/buffering
        video.style.opacity = '0.5';
        hideControls(true);
    } else {
        if (bufferingIcon) bufferingIcon.style.display = 'none';
        hideSkeleton(); // Hides the skeleton loader when playback resumes
        video.style.opacity = '1';
    }
}



function snapSync() {
    if (isExternalAudioActive()) {
        externalAudio.currentTime = video.currentTime;
        externalAudio.playbackRate = video.playbackRate;
    }
}

function manualSnapSync() {
    if (!isExternalAudioActive()) {
        showToast("Using default audio (Sync not required)", "info");
        return;
    }
    setPlayerSyncing(true);
    video.wasPlayingBeforeSeek = !video.paused;
    video.pause();
    externalAudio.pause();
    externalAudio.currentTime = video.currentTime;
    externalAudio.playbackRate = video.playbackRate;
    
    // Check readiness immediately, no manual timeout delay
    ensureMediaReady();
}


function ensureMediaReady() {
    setPlayerSyncing(true);
    const operationToken = audioSelectionToken;

    const checkReady = () => {
        const videoReady = video.readyState >= 3;
        const audioReady = !isExternalAudioActive() || externalAudio.readyState >= 3;

        if (videoReady && audioReady) {
            if (isExternalAudioActive()) {
                if (Math.abs(externalAudio.currentTime - video.currentTime) > 0.05) {
                    externalAudio.currentTime = video.currentTime;
                }
                externalAudio.playbackRate = video.playbackRate;
            }

            if (video.wasPlayingBeforeSeek) {
                video.play().then(async () => {
                    if (operationToken !== audioSelectionToken) return;
                    if (isExternalAudioActive()) {
                        await playExternalAudioOnce(operationToken);
                    }
                    if (operationToken === audioSelectionToken) {
                        setPlayerSyncing(false);
                        video.wasPlayingBeforeSeek = false;
                    }
                }).catch(e => {
                    console.log("Auto-play interrupted", e);
                    if (operationToken === audioSelectionToken) setPlayerSyncing(false);
                });
            } else {
                setPlayerSyncing(false);
            }
            return true;
        }
        return false;
    };

    if (checkReady()) return;

    const interval = setInterval(() => {
        if (operationToken !== audioSelectionToken || !document.getElementById('playerModal')?.classList.contains('show')) {
            clearInterval(interval);
            return;
        }
        if (checkReady()) clearInterval(interval);
    }, 50);
}


video.addEventListener('play', () => {
    if (isExternalAudioActive()) {
        snapSync();
        playExternalAudioOnce(audioSelectionToken);
    }
    hideControls(true);
});

video.addEventListener('pause', () => {
    if (isExternalAudioActive()) externalAudio.pause();
    showControls();
});

video.addEventListener('ended', () => {
    if (isExternalAudioActive()) externalAudio.pause();
    const driveId = video.getAttribute('data-drive-id');
    const filename = videoTitle.innerText;
    const storageKey = driveId ? `resume_${driveId}` : `resume_${filename}`;
    localStorage.removeItem(storageKey);

    if (window.currentPlaylist && window.currentPlaylist.length > 0) {
        const currentIndex = window.currentPlaylist.findIndex(v => v.gdrive_id === driveId);
        if (currentIndex !== -1 && currentIndex + 1 < window.currentPlaylist.length) {
            const nextVid = window.currentPlaylist[currentIndex + 1];
            showToast(`Playing next episode: ${nextVid.name}`, "info");
            openPlayer(nextVid.name, nextVid.gdrive_id);
            return;
        }
    }

    closePlayer();
    showToast("Playback completed", "info");
});

video.addEventListener('ratechange', () => {
    if (isExternalAudioActive()) externalAudio.playbackRate = video.playbackRate;
});

video.addEventListener('volumechange', () => {
    if (isExternalAudioActive()) externalAudio.volume = video.volume;
});

video.addEventListener('seeking', () => {
    if (isExternalAudioActive()) externalAudio.pause();
    setPlayerSyncing(true);
});

video.addEventListener('seeked', () => {
    if (isExternalAudioActive()) {
        snapSync();
        ensureMediaReady();
    } else {
        setPlayerSyncing(true);
        const checkNativeReady = () => {
            if (video.readyState >= 3) {
                setPlayerSyncing(false);
                if (video.wasPlayingBeforeSeek || !video.paused) {
                    video.play().catch(e => console.log("Native Play Error:", e));
                }
                video.wasPlayingBeforeSeek = false;
            } else {
                requestAnimationFrame(checkNativeReady);
            }
        };
        checkNativeReady();
    }
});

video.addEventListener('waiting', () => {
    if (isExternalAudioActive()) externalAudio.pause();
    setTimeout(() => {
        if (video.readyState < 3) setPlayerSyncing(true);
    }, 500);
});

video.addEventListener('playing', () => {
    setPlayerSyncing(false);
    if (isExternalAudioActive() && externalAudio.paused && !video.paused) {
        snapSync();
        playExternalAudioOnce(audioSelectionToken);
    }
});

if (controls) {
    controls.addEventListener('mouseenter', () => { 
        isHoveringControls = true; 
    });
    
    controls.addEventListener('mouseleave', () => { 
        isHoveringControls = false; 
        showControls(5000); 
    });
}

function openPlayer(filename, driveId = null, audioId = null, audioLang = null) {
    for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = 'hidden';
    }
    video.querySelectorAll('track').forEach(t => t.remove());
    const subContainer = document.getElementById('subListContainer');
    if (subContainer) subContainer.innerHTML = '';
    subOffset = 0;
    setupPlayerControls();
    syncLastPlayedTracking(filename, driveId, audioId, audioLang);
    externalAudioActive = false;
    externalAudioTrackKey = null;
    if (audioLang) {
        window.preferredAudioLabel = audioLang;
    } else {
        window.preferredAudioLabel = null;
    }
    if (window.currentLibraryFiles) {
        window.currentPlaylist = buildPlaylistForVideo(window.currentLibraryFiles);
    }
    video.setAttribute('data-drive-id', driveId || '');
    const modalEl = document.getElementById('playerModal');
    playerModalInstance = new bootstrap.Modal(modalEl);
    playerModalInstance.show();
    setPlayerSyncing(true);
    hideControls(true);
    videoTitle.innerText = filename;
    const streamUrl = driveId
        ? `/stream_drive/${driveId}?t=${Date.now()}`
        : `/stream/${encodeURIComponent(filename)}?t=${Date.now()}`;
    audioSelectionToken++;
    stopExternalAudio(true);
    video.pause();
    video.currentTime = 0;
    video.removeAttribute('src');
    video.load();
    video.muted = false;
    video.preload = "auto";
    video.setAttribute('playsinline', '');
    progressFill.style.width = '0%';
    document.getElementById('currTime').innerText = "00:00";
    document.getElementById('durTime').innerText = "00:00";
    video.playbackRate = 1.0;
    video.volume = 1.0;
    volSlider.value = 1.0;
    zoomIdx = 0;
    subOffset = 0;
    video.style.objectFit = 'contain';
    video.style.transform = '';
    toggleOverlay(false);
    setRotationState(false);
    currentSpeedIdx = 0;
    if (speedBtn) speedBtn.innerHTML = '<span class="btn-text">1X</span>';
    let detectedRes = "SD";
    const resMatch = filename.match(/(2160p|4k|1440p|1080p|720p|480p|360p)/i);
    if (resMatch) {
        detectedRes = resMatch[0].toUpperCase() === '2160P' ? '4K' : resMatch[0].toUpperCase();
    }
    if (qualityBtn) qualityBtn.innerHTML = `<span class="btn-text">${detectedRes}</span>`;
    video.src = streamUrl;
    video.load();
    audioSyncComplete = !driveId;
    showSkeleton();
    setTimeout(() => {
        hideSkeleton();
    }, 15000);
    const storageKey = driveId ? `resume_${driveId}` : `resume_${filename}`;
    const savedTime = localStorage.getItem(storageKey);
    if (savedTime) {
        const resumeTime = parseFloat(savedTime);
        const onMetaLoad = () => {
            if (resumeTime > 0 && resumeTime < video.duration) {
                video.currentTime = resumeTime;
            }
            video.removeEventListener('loadedmetadata', onMetaLoad);
        };
        video.addEventListener('loadedmetadata', onMetaLoad);
    }
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('playing', onPlaying);
    if (!driveId) {
        video.oncanplay = function() {
            video.play()
                .then(() => {
                    hideSkeleton();
                    if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
                })
                .catch(e => {
                    console.log("Auto-play blocked:", e);
                    hideSkeleton();
                    showControls();
                });
        };
        video.onerror = function() {
            hideSkeleton();
            showToast("Failed to load video", "danger");
        };
    } else {
        video.oncanplay = function() {
        };
        video.onerror = function() {
            hideSkeleton();
            showToast("Failed to load video", "danger");
        };
        loadExternalAudioTracks(driveId);
        loadExistingSubs(driveId);
    }
}

function closePlayer() {
    video.pause();
    try {
        video.currentTime = 0;
    } catch (e) {
        console.warn("Failed to reset video currentTime:", e);
    }
    video.removeAttribute('src');
    video.load();
    video.removeAttribute('data-drive-id');
    audioSelectionToken++;
    stopExternalAudio(true);
    if (syncInterval) {
        clearInterval(syncInterval);
        syncInterval = null;
    }
    availableAudioTracks = [];
    currentAudioIdx = 0;
    for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = 'hidden';
    }
    video.querySelectorAll('track').forEach(t => t.remove());
    const subContainer = document.getElementById('subListContainer');
    if (subContainer) subContainer.innerHTML = '';
    subOffset = 0;
    setPlayerSyncing(false);
    progressFill.style.width = '0%';
    document.getElementById('currTime').innerText = '00:00';
    document.getElementById('durTime').innerText = '00:00';
    video.onloadeddata = null;
    video.onerror = null;
    video.oncanplay = null;

    video.removeEventListener('waiting', onWaiting);
    video.removeEventListener('playing', onPlaying);

    audioSyncComplete = false;

    hideSkeleton();

    if (playerModalInstance) {
        playerModalInstance.hide();
    }
    setTimeout(() => {
        document.querySelectorAll('.modal-backdrop').forEach(el => el.remove());
        document.body.classList.remove('modal-open');
        document.body.style.overflow = '';
        document.body.style.paddingRight = '';
    }, 300);
}

const speedValues = [1.0, 2.0, 4.0, 8.0];
let currentSpeedIdx = 0;

function cycleSpeed() {
    currentSpeedIdx = (currentSpeedIdx + 1) % speedValues.length;
    const newRate = speedValues[currentSpeedIdx];
    video.playbackRate = newRate;
    if (isExternalAudioActive()) externalAudio.playbackRate = newRate;
    if (speedBtn) speedBtn.innerHTML = `<span class="btn-text">${newRate}X</span>`;
}

function buildPlaylistForVideo(files) {
    let playlist = [];
    if (!files) return playlist;
    for (let f of files) {
        if (f.is_folder) {
            playlist = playlist.concat(buildPlaylistForVideo(f.children));
        } else if (isVideo(f.name)) {
            playlist.push(f);
        }
    }
    return playlist;
}

function playNextVideo() {
    // =================================================================
    // CONTROLS VISIBILITY CHECK (CLICK ACCIDENT PREVENTION)
    // =================================================================
    // Agar controls container par 'ui-hidden' class maujood hai (yaani controls screen par gayab hain),
    // toh user ka click ignore kiya jayega aur function yahi se bina kuch kiye return ho jayega.
    if (controls.classList.contains('ui-hidden')) {
        return;
    }

    if (!window.currentPlaylist || window.currentPlaylist.length === 0) {
        return;
    }

    const currentDriveId = video.getAttribute('data-drive-id');
    const currentIndex = window.currentPlaylist.findIndex(v => v.gdrive_id === currentDriveId);
    
    if (currentIndex !== -1 && currentIndex + 1 < window.currentPlaylist.length) {
        const nextVid = window.currentPlaylist[currentIndex + 1];
        openPlayer(nextVid.name, nextVid.gdrive_id);
    } else {
        showToast("You've reached the end of the loaded videos", "info");
    }
}

function playPrevVideo() {
    // =================================================================
    // CONTROLS VISIBILITY CHECK (CLICK ACCIDENT PREVENTION)
    // =================================================================
    // Agar controls container par 'ui-hidden' class maujood hai (yaani controls screen par gayab hain),
    // toh user ka click ignore kiya jayega aur function yahi se bina kuch kiye return ho jayega.
    if (controls.classList.contains('ui-hidden')) {
        return;
    }

    if (!window.currentPlaylist || window.currentPlaylist.length === 0) {
        return;
    }

    const currentDriveId = video.getAttribute('data-drive-id');
    const currentIndex = window.currentPlaylist.findIndex(v => v.gdrive_id === currentDriveId);
    
    if (currentIndex > 0) {
        const prevVid = window.currentPlaylist[currentIndex - 1];
        openPlayer(prevVid.name, prevVid.gdrive_id);
    } else {
        showToast("This is the first video", "info");
    }
}

function setupPlayerControls() {
    if (centerPlayBtn && !document.getElementById('centerControlsWrapper')) {
        const controlsContainer = centerPlayBtn.parentNode;
        
        const centerWrapper = document.createElement('div');
        centerWrapper.id = 'centerControlsWrapper';
        centerWrapper.className = 'position-absolute top-50 start-50 translate-middle d-flex align-items-center justify-content-center gap-4 gap-md-5';
        centerWrapper.style.zIndex = '1050';
        centerWrapper.style.width = '100%';
        centerWrapper.style.pointerEvents = 'none'; 
        
        controlsContainer.insertBefore(centerWrapper, centerPlayBtn);
        centerWrapper.appendChild(centerPlayBtn);
        
        centerPlayBtn.classList.remove('position-absolute', 'top-50', 'start-50', 'translate-middle');
        centerPlayBtn.style.position = 'static';
        centerPlayBtn.style.transform = 'none';
        centerPlayBtn.style.pointerEvents = 'auto'; 
        
        const prevBtn = document.createElement('button');
        prevBtn.id = 'prevVideoBtn';
        prevBtn.className = 'btn text-white border-0 bg-transparent custom-ctrl-btn';
        prevBtn.style.pointerEvents = 'auto';
        prevBtn.innerHTML = '<i class="bi bi-skip-backward-fill display-5" style="text-shadow: 0 2px 6px rgba(0,0,0,0.8);"></i>';
        prevBtn.onclick = (e) => { e.stopPropagation(); playPrevVideo(); };
        centerWrapper.insertBefore(prevBtn, centerPlayBtn);
        
        const nextBtn = document.createElement('button');
        nextBtn.id = 'nextVideoBtn';
        nextBtn.className = 'btn text-white border-0 bg-transparent custom-ctrl-btn';
        nextBtn.style.pointerEvents = 'auto';
        nextBtn.innerHTML = '<i class="bi bi-skip-forward-fill display-5" style="text-shadow: 0 2px 6px rgba(0,0,0,0.8);"></i>';
        nextBtn.onclick = (e) => { e.stopPropagation(); playNextVideo(); };
        centerWrapper.appendChild(nextBtn);

        if (!document.getElementById('customCtrlStyles')) {
            const style = document.createElement('style');
            style.id = 'customCtrlStyles';
            style.innerHTML = `
                .custom-ctrl-btn { transition: transform 0.2s ease, opacity 0.2s ease; opacity: 0.85; }
                .custom-ctrl-btn:hover { transform: scale(1.15); opacity: 1; }
                #centerControlsWrapper.ui-hidden { opacity: 0; pointer-events: none; transition: opacity 0.3s ease; }
            `;
            document.head.appendChild(style);
        }

        const observer = new MutationObserver((mutations) => {
            mutations.forEach((mutation) => {
                if (mutation.attributeName === 'class') {
                    if (centerPlayBtn.classList.contains('ui-hidden')) {
                        centerWrapper.classList.add('ui-hidden');
                    } else {
                        centerWrapper.classList.remove('ui-hidden');
                    }
                }
            });
        });
        observer.observe(centerPlayBtn, { attributes: true });

        if (centerPlayBtn.classList.contains('ui-hidden')) {
            centerWrapper.classList.add('ui-hidden');
        }
    }
}


function togglePlayPause() {
    if (video.paused) { 
        if (video.readyState < 3) {
            setPlayerSyncing(true);
        }
        
        video.play().then(() => {
            setPlayerSyncing(false);
            if(centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>'; 
            showControls(2000); 
        });
    } else { 
        video.pause(); 
        if(centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-play"></i>'; 
        showControls();
        clearTimeout(controlHideTimer);
    }
}

function toggleMenu(id) {
    document.querySelectorAll('.popup-menu').forEach(x => {
        if(x.id !== id) x.classList.remove('active');
    });
    const el = document.getElementById(id);
    if(el) {
        el.classList.toggle('active');
        if (!el.classList.contains('active')) showControls(); 
        else clearTimeout(controlHideTimer); 
    }
}

function cycleZoom() {
    zoomIdx = (zoomIdx + 1) % zoomModes.length;
    const mode = zoomModes[zoomIdx];
    
    video.style.transform = ''; 
   if (isRotated) {
         if (mode === 'smart-crop') {
            video.style.objectFit = 'contain';
            video.style.transform = 'scale(1.35)';
        } else {
            video.style.objectFit = mode;
        }
    } else {
        if (mode === 'smart-crop') {
            video.style.objectFit = 'cover'; 
            video.style.transform = 'scale(1.2)'; 
        } else {
            video.style.objectFit = mode;
        }
    }
    if(zoomIcon) zoomIcon.className = 'fas ' + zoomIcons[zoomIdx];
}

function toggleRotation() {
    setRotationState(!isRotated);
}

function setRotationState(active) {
    isRotated = active;
    const dialog = document.querySelector('#playerModal .modal-dialog');
    const content = document.querySelector('#playerModal .modal-content');

    if (isRotated) {
        wrapper.classList.add('player-landscape');
        
        if(dialog) dialog.style.cssText = 'transform: none !important; max-width: none !important; margin: 0 !important; transition: none !important;';
        if(content) content.style.cssText = 'border: none !important; background: transparent !important;';

        wrapper.style.cssText = 'position: fixed !important; top: 0 !important; left: 0 !important; width: 100vw !important; height: 100vh !important; z-index: 9999 !important; border-radius: 0;';

        rotator.style.transform = "rotate(90deg)";
        rotator.style.width = "100vh"; 
        rotator.style.height = "100vw";
        rotator.style.position = "absolute";
        rotator.style.top = "50%"; 
        rotator.style.left = "50%";
        rotator.style.marginTop = "-50vw"; 
        rotator.style.marginLeft = "-50vh";
        
        if (wrapper.requestFullscreen) wrapper.requestFullscreen().catch(() => {});
        if(zoomBtn) zoomBtn.style.display = 'inline-block';

    } else {
        wrapper.classList.remove('player-landscape');
        
        if(dialog) dialog.style.cssText = '';
        if(content) content.style.cssText = '';
        wrapper.style.cssText = ''; 
        rotator.style.cssText = ''; 
        
        if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen().catch(() => {});
        
        if(zoomBtn) zoomBtn.style.display = 'none';
        video.style.objectFit = 'contain'; 
        video.style.transform = ''; 
    }
}

function toggleOverlay(active) {
    if(isRotated) return;
    isOverlay = active;
    const dialog = document.querySelector('#playerModal .modal-dialog');
    const content = document.querySelector('#playerModal .modal-content');
    const fsBtn = document.getElementById('fsBtn');

    if (isOverlay) {
        if (wrapper.requestFullscreen) wrapper.requestFullscreen().catch(console.log);
        
        if(dialog) dialog.style.cssText = 'transform: none !important; max-width: none !important; margin: 0 !important;';
        if(content) content.style.cssText = 'border: none !important; background: black !important; height: 100vh !important;';
        
        wrapper.style.cssText = 'position: fixed !important; top: 0; left: 0; width: 100vw; height: 100vh; z-index: 9999; border-radius: 0;';
        rotator.style.cssText = 'width: 100%; height: 100%; transform: none;';
        
        if(zoomBtn) zoomBtn.style.display = 'inline-block';
        if(fsBtn) fsBtn.innerHTML = '<i class="fas fa-compress"></i>';
    } else {
        if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen();
        
        if(dialog) dialog.style.cssText = '';
        if(content) content.style.cssText = '';
        wrapper.style.cssText = '';
        rotator.style.cssText = '';
        
        if(zoomBtn) zoomBtn.style.display = 'none';
        if(fsBtn) fsBtn.innerHTML = '<i class="fas fa-expand-arrows-alt"></i>';
    }
}

async function togglePiP() {
    try {
        if (video !== document.pictureInPictureElement) await video.requestPictureInPicture();
        else await document.exitPictureInPicture();
    } catch(e) { showToast('PiP not supported', 'warning'); }
}

async function loadExistingSubs(driveId) {
    if (!driveId) return;

    try {
        const res = await fetch(`/get_subs/${driveId}`);
        const subs = await res.json();
        
        buildSubMenu(subs);

        if (Array.isArray(subs) && subs.length > 0) {
            const firstSub = subs[0];
            
            setTimeout(() => {
                document.querySelectorAll('#subListContainer .menu-opt').forEach(el => el.classList.remove('selected'));
                const firstSubEl = document.getElementById(`sub-item-${firstSub.id}`);
                if (firstSubEl) firstSubEl.classList.add('selected');

                for(let i=0; i<video.textTracks.length; i++) {
                    video.textTracks[i].mode = (video.textTracks[i].label === firstSub.name) ? 'showing' : 'hidden';
                }
            }, 100);
        }
    } catch (e) { 
        console.error("Error fetching subs", e); 
    }
}

function buildSubMenu(subs) {
    const container = document.getElementById('subListContainer');
    
    video.querySelectorAll('track').forEach(t => t.remove());

    const hasSubs = Array.isArray(subs) && subs.length > 0;
    const offSelectedClass = hasSubs ? "" : "selected";

    const controlsHtml = `
        <div class="sub-switcher-row">
            <button class="sub-nav-arrow" onclick="toggleSubInput('file')"><i class="fas fa-chevron-left"></i></button>
            <div class="sub-input-container" id="subInputWrapper">
                <label for="subFileInput" class="sub-icon-btn text-primary" id="subUploadLabel" title="Upload File" style="font-size: 14px;"><i class="fas fa-cloud-upload-alt"></i></label>
                <button class="btn btn-sm p-0 sub-icon-btn text-info d-none" id="subPasteBtn" onclick="fetchSubFromUrl()" title="Paste URL" style="font-size: 14px;"><i class="fas fa-paste"></i></button>
            </div>
            <button class="sub-nav-arrow" onclick="toggleSubInput('url')"><i class="fas fa-chevron-right"></i></button>
        </div>
        <div class="sub-sync-row">
            <button class="sync-btn" onclick="adjustSubOffset(-0.1)" title="Delay -0.5s" style="font-size: 8px;"><i class="fas fa-minus"></i></button>
            <span class="sync-val">SYNC</span>
            <button class="sync-btn" onclick="adjustSubOffset(0.1)" title="Advance +0.5s" style="font-size: 8px;"><i class="fas fa-plus"></i></button>
        </div>
        <div class="menu-opt off-center ${offSelectedClass}" onclick="toggleSub(false, this)" style="font-size: 10px; padding: 2px;">Off</div>
    `;
    container.innerHTML = controlsHtml;

    if (hasSubs) {
        subs.forEach(sub => addSubToMenu(sub.name, sub.id));
    }
}

function adjustSubOffset(amount) {
    subOffset += amount;
    const tracks = video.textTracks;
    for (let i = 0; i < tracks.length; i++) {
        if (tracks[i].mode === 'showing' && tracks[i].cues) {
            Array.from(tracks[i].cues).forEach(cue => {
                cue.startTime += amount;
                cue.endTime += amount;
            });
        }
    }
    showToast(`Sync: ${subOffset > 0 ? '+' : ''}${subOffset.toFixed(1)}s`, 'primary');
    
    const driveId = video.getAttribute('data-drive-id');
    if (driveId) {
        localStorage.setItem(`sub_sync_${driveId}`, subOffset);
    }
}


function toggleSubInput(mode) {
    const uploadLabel = document.getElementById('subUploadLabel');
    const pasteBtn = document.getElementById('subPasteBtn');
    if (mode === 'url') {
        uploadLabel.classList.add('d-none');
        pasteBtn.classList.remove('d-none');
    } else {
        uploadLabel.classList.remove('d-none');
        pasteBtn.classList.add('d-none');
    }
}

async function fetchSubFromUrl() {
    let url;
    try {
        url = await navigator.clipboard.readText();
        url = url.trim();
    } catch (err) {
        showToast("Clipboard access denied", "danger");
        return;
    }

    if (!url || !url.startsWith('http')) {
        showToast("No valid URL in clipboard", "warning");
        return;
    }

    const videoFileId = video.getAttribute('data-drive-id'); 
    const pasteBtn = document.getElementById('subPasteBtn');
    const bufferingIcon = document.getElementById('bufferingIcon');

    if (!videoFileId) return;

    const wasPlaying = !video.paused;
    video.pause();
    if (isExternalAudioActive()) externalAudio.pause();

    if (bufferingIcon) bufferingIcon.style.display = 'block';
    
    const originalIcon = pasteBtn.innerHTML;
    pasteBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
    pasteBtn.style.pointerEvents = 'none';

    try {
        const res = await fetch('/upload_sub_url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ 
                url: url,
                video_file_id: videoFileId 
            })
        });
        
        const data = await res.json();
        
        if (data.success) {
            video.querySelectorAll('track').forEach(t => t.remove());
            await loadExistingSubs(videoFileId);
            
            showToast("Subtitle fetched and uploaded", "success");

            setTimeout(() => {
                const list = document.getElementById('subListContainer');
                if (list && list.lastElementChild) {
                    list.lastElementChild.click();
                }
                
                if (bufferingIcon) bufferingIcon.style.display = 'none';
                if (wasPlaying) {
                    video.play();
                    if (isExternalAudioActive()) playExternalAudioOnce(audioSelectionToken);
                }
            }, 200);
        } else {
            showToast(data.error, "danger");
        }
    } catch (e) {
        showToast("Network error during fetch", "danger");
    } finally {
        pasteBtn.innerHTML = originalIcon;
        pasteBtn.style.pointerEvents = 'auto';
        if (bufferingIcon) bufferingIcon.style.display = 'none';
    }
}

function addSubToMenu(name, fileId) {
    const container = document.getElementById('subListContainer');
    
    Array.from(video.querySelectorAll('track')).forEach(t => {
        if(t.label === name) t.remove();
    });

    const div = document.createElement('div');
    div.className = 'menu-opt sub-item-row';
    div.id = `sub-item-${fileId}`;
    
    div.innerHTML = `
        <span class="sub-name-text">${name}</span>
        <button class="btn-sub-delete p-0 border-0 bg-transparent" 
                onclick="event.stopPropagation(); deleteSubtitle('${fileId}', '${name}')">
            <i class="bi bi-trash3-fill"></i>
        </button>
    `;
    
    div.onclick = function() {
        for(let i=0; i<video.textTracks.length; i++) {
            video.textTracks[i].mode = (video.textTracks[i].label === name) ? 'showing' : 'hidden';
        }
        document.querySelectorAll('#subListContainer .menu-opt').forEach(el => el.classList.remove('selected'));
        div.classList.add('selected');
        toggleMenu('subMenu');

        const driveId = video.getAttribute('data-drive-id');
        if (driveId) {
            const savedSync = localStorage.getItem(`sub_sync_${driveId}`);
            if (savedSync) {
                const targetOffset = parseFloat(savedSync);
                subOffset = 0; 
                setTimeout(() => {
                    adjustSubOffset(targetOffset);
                }, 500);
            }
        }
    };

    const track = document.createElement("track");
    track.kind = "captions"; 
    track.label = name; 
    track.src = "/stream_drive/" + fileId; 
    track.srclang = "en"; 
    video.appendChild(track);

    container.appendChild(div);
}


async function deleteSubtitle(fileId, name) {
    const item = document.getElementById(`sub-item-${fileId}`);
    if (!item) return;
    
    const btn = item.querySelector('.btn-sub-delete');
    const originalIcon = btn.innerHTML;
    
    btn.innerHTML = '<span class="spinner-border spinner-border-sm" style="width:10px; height:10px; border-width:1px;"></span>';
    btn.style.pointerEvents = 'none';
    
    try {
        const res = await fetch('/delete_subtitle', { 
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file_id: fileId }) 
        });
        
        const data = await res.json();
        
        if (data.success) {
            Array.from(video.querySelectorAll('track')).forEach(t => {
                if(t.label === name) t.remove();
            });
            item.remove();
            showToast("Subtitle deleted", "info");

            const driveId = video.getAttribute('data-drive-id');
            if (driveId) {
                localStorage.removeItem(`sub_sync_${driveId}`);
                subOffset = 0;
            }
        } else {
            throw new Error(data.error || "Delete failed");
        }
    } catch (e) {
        btn.innerHTML = originalIcon;
        btn.style.pointerEvents = 'auto';
        showToast("Error deleting subtitle", "danger");
    }
}


function toggleSub(enable, el) {
    for(let i=0; i<video.textTracks.length; i++) video.textTracks[i].mode = 'hidden';
    if(el) {
        document.querySelectorAll('#subListContainer .menu-opt').forEach(x => x.classList.remove('selected'));
        el.classList.add('selected');
    }
    toggleMenu('subMenu');
}

/* ------------------------------------------------------------
 * FIXED AUTO-HIDE v3 (TV-safe, activity-based + hard cap)
 * - Hide decision = "5s since LAST user interaction". Play/pause
 *   state matter nahi karta (seekbar-click pause bug fix).
 * - ':hover' sirf real pointer check karta hai; pointer controls
 *   par ho AUR user active ho -> aur time. Hard cap: chahe kuch
 *   bhi ho, MAX_CONTROLS_VISIBLE_MS baad controls pakka hide —
 *   isse TV ke synthetic mousemove/hover events (jo activity ko
 *   hamesha fresh rakhte hain) se kabhi stuck nahi honge.
 * - Force-hide ke baad COOLDOWN: synthetic mousemove turant
 *   controls wapas nahi laata; D-pad/keyboard se turant aa jate hain.
 * ------------------------------------------------------------ */
const CONTROL_HIDE_RETRY_MS = 800;
const CONTROL_IDLE_HIDE_MS = 5000;
const MAX_CONTROLS_VISIBLE_MS = 8000;
const CONTROLS_COOLDOWN_MS = 1500;

function noteControlActivity() {
    lastControlActivity = Date.now();
}

function isPointerOverControls() {
    try {
        return controls.matches(':hover');
    } catch (_) {
        return isHoveringControls;
    }
}

function attemptControlHide() {
    const isMenuOpen = document.querySelector('.popup-menu.active');

    if (isMenuOpen) {
        controlHideTimer = setTimeout(attemptControlHide, CONTROL_HIDE_RETRY_MS);
        return;
    }

    const visibleFor = Date.now() - lastControlsShownAt;
    const idleFor = Date.now() - lastControlActivity;
    const pointerHere = isPointerOverControls();

    // Pointer controls par hai AUR user active tha AUR cap nahi hua -> aur mauka
    if (visibleFor < MAX_CONTROLS_VISIBLE_MS && pointerHere && idleFor < CONTROL_IDLE_HIDE_MS) {
        controlHideTimer = setTimeout(attemptControlHide, CONTROL_HIDE_RETRY_MS);
        return;
    }

    controlsForceHiddenAt = Date.now();
    hideControls(true);
}

function scheduleControlHide(delay) {
    clearTimeout(controlHideTimer);
    // FIXED v3: hard-cap clamp — mousemove se deadline aage nahi khisakti.
    // Cap ke baad ka scheduled time kaam kar deta hai, to force-hide
    // guaranteed hai chahe synthetic mousemove kitna bhi aaye.
    const capRemaining = MAX_CONTROLS_VISIBLE_MS - (Date.now() - lastControlsShownAt);
    const effDelay = Math.min(delay, Math.max(capRemaining, 0));
    controlHideTimer = setTimeout(attemptControlHide, effDelay);
}

function showControls(delay) {
    if (isSkeletonVisible) return;

    const bufferingIcon = document.getElementById('bufferingIcon');
    if (bufferingIcon && bufferingIcon.style.display === 'block') {
        return;
    }

    const autoHideTime = (typeof delay === 'number') ? delay : 5000;

    // FIXED v3: cap-clock sirf hidden->visible transition par reset ho.
    // Synthetic mousemove se showControls() baar-baar call hota hai;
    // agar visible re-show par reset karein to hard-cap kabhi hit nahi hota.
    const wasHidden = controls.classList.contains('ui-hidden');

    controls.classList.remove('ui-hidden');
    videoTitle.classList.remove('ui-hidden');
    if (centerPlayBtn) centerPlayBtn.classList.remove('ui-hidden');
    if (closePlayerBtn) closePlayerBtn.classList.remove('ui-hidden');

    wrapper.style.cursor = "default";
    if (wasHidden) lastControlsShownAt = Date.now();
    scheduleControlHide(autoHideTime);
}

function hideControls(force = false) {
    const isMenuOpen = document.querySelector('.popup-menu.active');
    
    if (!force && (isMenuOpen || video.paused)) return;

    controls.classList.add('ui-hidden');
    videoTitle.classList.add('ui-hidden');
    if(centerPlayBtn) centerPlayBtn.classList.add('ui-hidden');
    if(closePlayerBtn) closePlayerBtn.classList.add('ui-hidden');
    wrapper.style.cursor = "none";
}

// FIXED v3: cooldown ke dauraan synthetic mousemove controls wapas NA laaye
wrapper.addEventListener('mousemove', () => {
    if (Date.now() - controlsForceHiddenAt >= CONTROLS_COOLDOWN_MS) {
        showControls();
    }
});
wrapper.addEventListener('touchstart', showControls);

// FIXED: har interaction activity timestamp update kare (activity-based hide)
wrapper.addEventListener('mousemove', noteControlActivity);
wrapper.addEventListener('touchstart', noteControlActivity, { passive: true });
wrapper.addEventListener('click', noteControlActivity); 

wrapper.addEventListener('click', (e) => {
    const bufferingIcon = document.getElementById('bufferingIcon');
    if (bufferingIcon && bufferingIcon.style.display === 'block') {
        return;
    }

    if(!e.target.closest('button') && !e.target.closest('.popup-menu') && !e.target.closest('.progress-bg')) {
        showControls();
    }
});

if(centerPlayBtn) centerPlayBtn.addEventListener('click', (e) => { 
    e.stopPropagation(); 
    togglePlayPause(); 
});

progressBg.addEventListener('click', (e) => {
    const rect = progressBg.getBoundingClientRect();
    const pos = (e.clientX - rect.left) / rect.width;
    
    video.wasPlayingBeforeSeek = !video.paused;
    
    if (isExternalAudioActive()) {
        setPlayerSyncing(true);
        externalAudio.pause();
    } else {
        setPlayerSyncing(false);
    }

    video.pause();
    video.currentTime = pos * video.duration;
});

video.addEventListener('timeupdate', () => {
    if (!isNaN(video.duration)) {
        const pct = (video.currentTime / video.duration) * 100;
        progressFill.style.width = pct + '%';
        document.getElementById('currTime').innerText = fmt(video.currentTime);
        document.getElementById('durTime').innerText = fmt(video.duration);
        
        const driveId = video.getAttribute('data-drive-id');
        const filename = videoTitle.innerText;
        const storageKey = driveId ? `resume_${driveId}` : `resume_${filename}`;
        
        if (pct > 99) {
            localStorage.removeItem(storageKey);
        } else if (video.currentTime > 5) {
            localStorage.setItem(storageKey, video.currentTime);
        }
    }
});

function fmt(s) { 
    if(isNaN(s) || s < 0) return "00:00"; 
    
    let h = Math.floor(s / 3600);
    let m = Math.floor((s % 3600) / 60);
    let sc = Math.floor(s % 60); 

    if (h > 0) {
        return (h < 10 ? '0' + h : h) + ':' + 
               (m < 10 ? '0' + m : m) + ':' + 
               (sc < 10 ? '0' + sc : sc);
    } else {
        return (m < 10 ? '0' + m : m) + ':' + 
               (sc < 10 ? '0' + sc : sc);
    }
}

volSlider.addEventListener('input', (e) => { 
    video.volume = e.target.value; 
    if(isExternalAudioActive()) externalAudio.volume = e.target.value;
});

muteBtn.addEventListener('click', () => { 
    if(isExternalAudioActive()) {
        externalAudio.muted = !externalAudio.muted;
        muteBtn.innerHTML = externalAudio.muted ? '<i class="fas fa-volume-mute"></i>' : '<i class="fas fa-volume-up"></i>';
    } else {
        video.muted = !video.muted;
        muteBtn.innerHTML = video.muted ? '<i class="fas fa-volume-mute"></i>' : '<i class="fas fa-volume-up"></i>';
    }
});

video.addEventListener('loadedmetadata', () => { loadExistingSubs(); });
document.getElementById('playerModal').addEventListener('hidden.bs.modal', closePlayer);

document.getElementById('subFileInput').addEventListener('change', async function() {
    const driveId = video.getAttribute('data-drive-id');
    const uploadLabel = document.getElementById('subUploadLabel');
    const bufferingIcon = document.getElementById('bufferingIcon'); 

    if(this.files[0] && driveId) {
        
        const wasPlaying = !video.paused;
        video.pause();
        if(isExternalAudioActive()) externalAudio.pause();

        if(bufferingIcon) bufferingIcon.style.display = 'block'; 
        
        const originalIcon = uploadLabel.innerHTML;
        uploadLabel.innerHTML = '<i class="fas fa-spinner fa-spin"></i>'; 
        uploadLabel.style.pointerEvents = 'none'; 

        const formData = new FormData(); 
        formData.append('file', this.files[0]);

        try {
            const res = await fetch(`/upload_sub/${driveId}`, { method: 'POST', body: formData });
            const data = await res.json();
            
            if(data.success) {
                video.querySelectorAll('track').forEach(t => t.remove());
                await loadExistingSubs(driveId); 
                
                setTimeout(() => { 
                    const list = document.getElementById('subListContainer');
                    if(list && list.lastElementChild) {
                        list.lastElementChild.click(); 
                    }
                    
                    if(bufferingIcon) bufferingIcon.style.display = 'none';
                    if (wasPlaying) {
                        video.play().then(() => {
                            if(centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
                            if(isExternalAudioActive()) playExternalAudioOnce(audioSelectionToken);
                        }).catch(e => console.log("Auto-resume blocked", e));
                    }
                }, 200); 
            }
        } catch(e) { 
            console.error("Subtitle upload error:", e);
            if(bufferingIcon) bufferingIcon.style.display = 'none';
        } finally { 
            uploadLabel.innerHTML = originalIcon;
            uploadLabel.style.pointerEvents = 'auto';
            toggleMenu('subMenu'); 
            this.value = ''; 
        }
    }
});

document.addEventListener('keydown', (e) => {
    const playerModalEl = document.getElementById('playerModal');
    const isPlayerOpen = playerModalEl && playerModalEl.classList.contains('show');

    if (!isPlayerOpen) return;

    noteControlActivity();

    const isBackKey = e.key === 'Escape' || e.key === 'Back' || e.keyCode === 27 ||
                      e.keyCode === 8 || e.keyCode === 10009;

    // TV/D-pad: arrow keys + OK/Enter
    const isDpadKey = e.keyCode === 13 || e.keyCode === 37 || e.keyCode === 38 ||
                      e.keyCode === 39 || e.keyCode === 40 ||
                      e.key === 'Enter' ||
                      (typeof e.key === 'string' && e.key.indexOf('Arrow') === 0);

    if (isBackKey) {
        if (controls.classList.contains('ui-hidden')) {
            e.preventDefault();
            e.stopPropagation();
            showControls(5000);
        } else {
            if (isRotated) {
                e.preventDefault();
                setRotationState(false);
            } else if (isOverlay) {
                e.preventDefault();
                toggleOverlay(false);
            }
        }
    } else if (isDpadKey) {
        // Remote/D-pad: controls chhupe hon to dikhao (page scroll rok kar)
        if (controls.classList.contains('ui-hidden')) {
            e.preventDefault();
            e.stopPropagation();
            showControls(5000);
        }
    }
});

// =========================================================
