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
let dpadHideTimer = null;
let isHoveringControls = false;

// Android TV / remote navigation can synthesize mouseenter/:hover while a
// D-pad is moving focus. That must NOT keep the controls permanently visible.
let isDpadNavigationActive = false;
let lastDpadInteractionAt = 0;
let isOverlay = false; 
let isRotated = false;
let zoomIdx = 0;
let subOffset = 0;
let subtitleSyncSaveTimer = null;
const zoomModes = ['contain', 'fill', 'cover', 'smart-crop']; 
const zoomIcons = ['fa-expand', 'fa-arrows-alt-h', 'fa-compress-arrows-alt', 'fa-crop'];

let externalAudio = new Audio();
// Set CORS before any src is assigned so MediaElementSource can safely consume
// cross-origin responses as well as same-origin streams.
externalAudio.crossOrigin = 'anonymous';
externalAudio.preload = 'auto';
externalAudio.volume = 1;
let audioSelectionToken = 0;
let externalAudioActive = false;
let externalAudioTrackKey = null;
let availableAudioTracks = []; 
let currentAudioIdx = 0;
let syncInterval;
let audioSyncRaf = null;
let audioContext = null;
let videoAudioNode = null;
let externalAudioNode = null;
let videoGainNode = null;
let externalAudioGainNode = null;
let audioGraphInitialized = false;
let audioContextResumePromise = null;
const SYNC_THRESHOLD = 0.020;
const SYNC_HARD_SNAP = 0.250;
const SYNC_MAX_RATE_ADJUST = 0.008;
const SYNC_POLL_MS = 50;
let lastAudioSyncAt = 0;
let mediaSyncActionInProgress = false;
let lastVideoPauseAt = 0;

// Web Audio provides one shared audio timeline for the video element and the
// optional external audio element. It does NOT magically lock video.currentTime
// to audio.currentTime, so a lightweight PLL-style controller below keeps the
// external track phase-locked during playback. The graph is created once per
// HTMLMediaElement and reused when the external track URL changes.
function initAudioGraph() {
    if (audioGraphInitialized) return true;
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextCtor) {
        console.warn('Web Audio API is unavailable; using legacy audio sync.');
        return false;
    }

    try {
        audioContext = new AudioContextCtor();
        videoAudioNode = audioContext.createMediaElementSource(video);
        externalAudioNode = audioContext.createMediaElementSource(externalAudio);
        videoGainNode = audioContext.createGain();
        externalAudioGainNode = audioContext.createGain();

        // Keep media output deterministic. The player is a stereo mix here;
        // only ONE of the two media paths is ever allowed to reach destination.
        try {
            videoAudioNode.channelCount = 2;
            videoAudioNode.channelCountMode = 'explicit';
            videoAudioNode.channelInterpretation = 'speakers';
            externalAudioNode.channelCount = 2;
            externalAudioNode.channelCountMode = 'explicit';
            externalAudioNode.channelInterpretation = 'speakers';
            videoGainNode.channelCount = 2;
            videoGainNode.channelCountMode = 'explicit';
            videoGainNode.channelInterpretation = 'speakers';
            externalAudioGainNode.channelCount = 2;
            externalAudioGainNode.channelCountMode = 'explicit';
            externalAudioGainNode.channelInterpretation = 'speakers';
            audioContext.destination.channelCount = 2;
            audioContext.destination.channelCountMode = 'explicit';
            audioContext.destination.channelInterpretation = 'speakers';
        } catch (_) {}

        videoAudioNode.connect(videoGainNode);
        externalAudioNode.connect(externalAudioGainNode);
        videoGainNode.connect(audioContext.destination);
        externalAudioGainNode.connect(audioContext.destination);

        // Start silent until the routing state is explicitly selected.
        videoGainNode.gain.value = 0;
        externalAudioGainNode.gain.value = 0;
        updateAudioGraphRouting();
        audioGraphInitialized = true;
        return true;
    } catch (err) {
        console.warn('Web Audio graph initialization failed; using legacy sync:', err);
        try {
            if (videoAudioNode) videoAudioNode.disconnect();
            if (externalAudioNode) externalAudioNode.disconnect();
            if (videoGainNode) videoGainNode.disconnect();
            if (externalAudioGainNode) externalAudioGainNode.disconnect();
            if (audioContext) audioContext.close();
        } catch (_) {}
        audioContext = null;
        videoAudioNode = null;
        externalAudioNode = null;
        videoGainNode = null;
        externalAudioGainNode = null;
        audioGraphInitialized = false;
        return false;
    }
}

function updateAudioGraphRouting() {
    if (!audioGraphInitialized && (!videoGainNode || !externalAudioGainNode)) return;

    const externalMode = externalAudioActive &&
        externalAudioTrackKey !== null &&
        String(window.preferredAudioLabel || '').trim().toUpperCase() !== 'D' &&
        !!externalAudio.src;

    if (videoGainNode) {
        // IMPORTANT: never allow native video audio through while an external
        // track is active. This prevents the original + external track being
        // heard together (echo/double audio).
        videoGainNode.gain.value = externalMode ? 0 : (video.muted ? 0 : video.volume);
    }
    if (externalAudioGainNode) {
        // Web Audio gain is the single volume control for the external track.
        // Keep HTMLMediaElement.volume at 1 to avoid applying volume twice.
        externalAudioGainNode.gain.value = externalMode && !externalAudio.muted
            ? video.volume
            : 0;
    }
}

// Keep the two output paths mutually exclusive at the graph level. The gain
// values above are the normal routing mechanism; these assertions make stale
// state from a previous track selection harmless.
function enforceExclusiveAudioOutput() {
    if (!videoGainNode || !externalAudioGainNode) return;
    const externalMode = isExternalAudioActive();
    if (externalMode) {
        videoGainNode.gain.value = 0;
        externalAudioGainNode.gain.value = externalAudio.muted ? 0 : video.volume;
    } else {
        externalAudioGainNode.gain.value = 0;
        videoGainNode.gain.value = video.muted ? 0 : video.volume;
    }
}

async function resumeAudioContext() {
    if (!audioContext || audioContext.state === 'running') return;
    if (audioContextResumePromise) return audioContextResumePromise;
    audioContextResumePromise = audioContext.resume().catch(err => {
        console.warn('AudioContext resume failed:', err);
    }).finally(() => {
        audioContextResumePromise = null;
    });
    return audioContextResumePromise;
}

function resetExternalAudioRate() {
    if (isExternalAudioActive()) {
        externalAudio.playbackRate = video.playbackRate;
    }
}

function stopRealtimeAudioSync() {
    if (audioSyncRaf !== null) {
        cancelAnimationFrame(audioSyncRaf);
        audioSyncRaf = null;
    }
    resetExternalAudioRate();
}

function runRealtimeAudioSync(now = performance.now()) {
    audioSyncRaf = requestAnimationFrame(runRealtimeAudioSync);

    if (!isExternalAudioActive() || video.paused || externalAudio.paused || !audioSyncComplete) {
        return;
    }
    if (now - lastAudioSyncAt < SYNC_POLL_MS) return;
    lastAudioSyncAt = now;

    const drift = externalAudio.currentTime - video.currentTime;
    const absDrift = Math.abs(drift);

    if (!Number.isFinite(drift)) return;

    // A large discontinuity normally means a seek/buffer jump. Correct it
    // immediately rather than waiting for the gradual PLL correction.
    if (absDrift >= SYNC_HARD_SNAP) {
        try { externalAudio.currentTime = video.currentTime; } catch (_) {}
        externalAudio.playbackRate = video.playbackRate;
        return;
    }

    // Within ~20 ms the streams are effectively lip-synced. Return to the
    // requested playback rate so speed controls remain authoritative.
    if (absDrift <= SYNC_THRESHOLD) {
        if (externalAudio.playbackRate !== video.playbackRate) {
            externalAudio.playbackRate = video.playbackRate;
        }
        return;
    }

    // Audio ahead of video => slow it slightly. Audio behind => speed it up.
    // The adjustment is deliberately tiny to avoid audible pitch/timing jumps.
    const correction = Math.max(
        -SYNC_MAX_RATE_ADJUST,
        Math.min(SYNC_MAX_RATE_ADJUST, -drift * 0.06)
    );
    const correctedRate = video.playbackRate * (1 + correction);
    externalAudio.playbackRate = Math.max(0.25, Math.min(16, correctedRate));
}

function startRealtimeAudioSync() {
    if (!audioSyncRaf) {
        lastAudioSyncAt = 0;
        audioSyncRaf = requestAnimationFrame(runRealtimeAudioSync);
    }
}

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

// Build the graph lazily after the DOM media elements exist. Calling this again is safe.
initAudioGraph();

function isExternalAudioActive() {
    return externalAudioActive &&
           externalAudioTrackKey !== null &&
           String(window.preferredAudioLabel || '').trim().toUpperCase() !== 'D' &&
           !!externalAudio.src;
}

function stopExternalAudio(resetSource = true) {
    stopRealtimeAudioSync();
    externalAudioActive = false;
    externalAudioTrackKey = null;
    updateAudioGraphRouting();
    try { externalAudio.pause(); } catch (e) {}
    externalAudio.muted = false;
    externalAudio.volume = 1;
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
        initAudioGraph();
        await resumeAudioContext();
        if (Math.abs(externalAudio.currentTime - video.currentTime) > SYNC_THRESHOLD) {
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
    updateAudioGraphRouting();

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

    initAudioGraph();
    await resumeAudioContext();

    // D/native audio is a hard exclusive mode: no external source, no external
    // playback flag, and native video audio is unmuted.
    if (selectedLabel === 'D' || !trackObj?.driveId) {
        video.muted = false;
        updateAudioGraphRouting();
        enforceExclusiveAudioOutput();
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
    // Keep HTMLMediaElement volume at unity. Actual external-track volume is
    // controlled only by externalAudioGainNode to avoid double attenuation.
    externalAudio.volume = 1;
    externalAudio.muted = false;
    updateAudioGraphRouting();
    externalAudio.load();
    video.muted = true;
    updateAudioGraphRouting();
    enforceExclusiveAudioOutput();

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
        startRealtimeAudioSync();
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
        try { externalAudio.currentTime = video.currentTime; } catch (_) {}
        externalAudio.playbackRate = video.playbackRate;
        lastAudioSyncAt = performance.now();
    }
}

// Keep play/pause state and the media timeline locked together. MediaElement
// playback cannot be sample-accurately started from JavaScript, so every play
// operation first aligns the external track to the video's currentTime, then
// starts both elements from that same position. Pause does the reverse: pause
// the external element and immediately copy the final video position to it.
async function syncExternalPlaybackState() {
    if (!isExternalAudioActive() || mediaSyncActionInProgress) return;

    mediaSyncActionInProgress = true;
    const token = audioSelectionToken;
    try {
        initAudioGraph();
        await resumeAudioContext();
        if (token !== audioSelectionToken || !isExternalAudioActive()) return;

        if (video.paused) {
            try { externalAudio.pause(); } catch (_) {}
            snapSync();
            stopRealtimeAudioSync();
            return;
        }

        // Align immediately before starting external audio. This is the key
        // step for accurate resume/play after a pause or seek.
        snapSync();
        externalAudio.playbackRate = video.playbackRate;
        await externalAudio.play();
        if (token !== audioSelectionToken || !isExternalAudioActive() || video.paused) {
            try { externalAudio.pause(); } catch (_) {}
            return;
        }
        startRealtimeAudioSync();
    } catch (e) {
        if (token === audioSelectionToken && isExternalAudioActive()) {
            console.warn('External playback-state sync failed:', e);
        }
    } finally {
        mediaSyncActionInProgress = false;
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
                        startRealtimeAudioSync();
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
    initAudioGraph();
    resumeAudioContext();
    if (isExternalAudioActive()) {
        syncExternalPlaybackState();
    }
    hideControls(true);
});

video.addEventListener('pause', () => {
    lastVideoPauseAt = performance.now();
    if (isExternalAudioActive()) {
        // Pause and align immediately so a later resume starts at the exact
        // video position instead of accumulating a pause/resume offset.
        try { externalAudio.pause(); } catch (_) {}
        snapSync();
    }
    stopRealtimeAudioSync();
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
            openPlayer(nextVid.name, nextVid.gdrive_id, null, null, true);
            return;
        }
    }

    closePlayer();
    showToast("Playback completed", "info");
});

video.addEventListener('ratechange', () => {
    if (isExternalAudioActive()) {
        externalAudio.playbackRate = video.playbackRate;
        lastAudioSyncAt = 0;
    }
});

// External audio is controlled ONLY by the video playback state machine.
// Do not call play()/pause() from the external element's own play/pause events:
// doing so creates a feedback loop during buffering/seek and can cause audible
// re-start/overlap artifacts that sound like echo.
externalAudio.addEventListener('pause', () => {
    if (!isExternalAudioActive() || mediaSyncActionInProgress) return;
    if (video.paused) snapSync();
});

externalAudio.addEventListener('play', () => {
    // If a stale play request survives a track switch/pause, stop it. During
    // normal playback we deliberately do nothing here; video.play/playing is
    // the single authority that starts the external track.
    if (video.paused && isExternalAudioActive() && !mediaSyncActionInProgress) {
        try { externalAudio.pause(); } catch (_) {}
        snapSync();
    }
});

video.addEventListener('volumechange', () => {
    updateAudioGraphRouting();
});

externalAudio.addEventListener('volumechange', updateAudioGraphRouting);

video.addEventListener('seeking', () => {
    stopRealtimeAudioSync();
    if (isExternalAudioActive()) externalAudio.pause();
    setPlayerSyncing(true);
});

video.addEventListener('seeked', () => {
    if (isExternalAudioActive()) {
        // Re-align immediately after every seek, then resume both elements from
        // the same timestamp if the video was playing before the seek.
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
    initAudioGraph();
    resumeAudioContext();
    // Do not start externalAudio here. The video 'play' handler already owns
    // that transition; starting it from both events causes race/restart timing.
    if (isExternalAudioActive() && !externalAudio.paused) {
        startRealtimeAudioSync();
    }
});

if (controls) {
    controls.addEventListener('mouseenter', () => {
        // Ignore synthetic mouseenter generated by TV spatial/D-pad focus.
        if (isDpadNavigationActive) return;
        isHoveringControls = true;
    });

    controls.addEventListener('mouseleave', () => {
        isHoveringControls = false;
        showControls(5000);
    });
}

// RESTORED ORIGINAL POINTERMOVE LOGIC
wrapper.addEventListener('pointermove', (e) => {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    clearTimeout(dpadHideTimer);
    dpadHideTimer = null;
    isDpadNavigationActive = false;
    lastDpadInteractionAt = 0;
    isHoveringControls = controls ? controls.matches(':hover') : false;
});

wrapper.addEventListener('touchstart', () => {
    clearTimeout(dpadHideTimer);
    dpadHideTimer = null;
    isDpadNavigationActive = false;
    lastDpadInteractionAt = 0;
    isHoveringControls = false;
}, { passive: true });

// FIX: Track focus events (essential for D-Pad tracking on buttons)
wrapper.addEventListener('focusin', (e) => {
    if (isDpadNavigationActive || document.activeElement !== document.body) {
        resetDpadHideTimer();
    }
});

function openPlayer(filename, driveId = null, audioId = null, audioLang = null, preserveAudioLanguage = false) {
    initAudioGraph();
    // When moving inside the player playlist, keep the language/audio selection
    // from the video that just finished or from the currently playing video.
    // A fresh click from the Library still starts with its explicit language
    // selection (or the native/default audio when none was selected).
    const navigationAudioLang = preserveAudioLanguage
        ? (window.preferredAudioLabel || null)
        : audioLang;
    for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = 'hidden';
    }
    video.querySelectorAll('track').forEach(t => t.remove());
    const subContainer = document.getElementById('subListContainer');
    if (subContainer) subContainer.innerHTML = '';
    subOffset = 0;
    updateSubSyncDisplay();
    setupPlayerControls();
    syncLastPlayedTracking(filename, driveId, audioId, navigationAudioLang);
    externalAudioActive = false;
    externalAudioTrackKey = null;
    if (navigationAudioLang) {
        window.preferredAudioLabel = navigationAudioLang;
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
    updateSubSyncDisplay();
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
    stopRealtimeAudioSync();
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
        openPlayer(nextVid.name, nextVid.gdrive_id, null, null, true);
    } else {
        showToast("You've reached the end of the loaded videos", "info");
    }
}

function playPrevVideo() {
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
        openPlayer(prevVid.name, prevVid.gdrive_id, null, null, true);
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
        // FIX: Removed tabIndex = -1 to allow D-pad to reach this button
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

        // Subtitle timing is a property of the video, not this browser.
        // Load the saved value from the server so it follows the video across
        // refreshes and other phones/browsers.
        const savedOffset = await getPersistentSubOffset(driveId);
        subOffset = savedOffset;
        updateSubSyncDisplay();

        if (Array.isArray(subs) && subs.length > 0) {
            const firstSub = subs[0];
            
            setTimeout(() => {
                document.querySelectorAll('#subListContainer .menu-opt').forEach(el => el.classList.remove('selected'));
                const firstSubEl = document.getElementById(`sub-item-${firstSub.id}`);
                if (firstSubEl) firstSubEl.classList.add('selected');

                for(let i=0; i<video.textTracks.length; i++) {
                    video.textTracks[i].mode = (video.textTracks[i].label === firstSub.name) ? 'showing' : 'hidden';
                }
                if (subOffset !== 0) {
                    setTimeout(() => applySubOffsetToVisibleTracks(subOffset), 100);
                }
                updateSubSyncDisplay();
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
            <button class="sync-btn" onclick="adjustSubOffset(-0.1)" title="Subtitle -0.1s" style="font-size: 8px;"><i class="fas fa-minus"></i></button>
            <span class="sync-val" id="subSyncValue">SYNC 0.0s</span>
            <button class="sync-btn" onclick="adjustSubOffset(0.1)" title="Subtitle +0.1s" style="font-size: 8px;"><i class="fas fa-plus"></i></button>
        </div>
        <div class="menu-opt off-center ${offSelectedClass}" onclick="toggleSub(false, this)" style="font-size: 10px; padding: 2px;">Off</div>
    `;
    container.innerHTML = controlsHtml;

    if (hasSubs) {
        subs.forEach(sub => addSubToMenu(sub.name, sub.id));
    }
}

function updateSubSyncDisplay() {
    const el = document.getElementById('subSyncValue');
    if (!el) return;
    const value = Number(subOffset || 0);
    el.textContent = `SYNC ${value > 0 ? '+' : ''}${value.toFixed(1)}s`;
}

async function getPersistentSubOffset(driveId) {
    if (!driveId) return 0;
    try {
        const res = await fetch(`/subtitle_sync/${encodeURIComponent(driveId)}`);
        const data = await res.json();
        if (data && data.success) {
            const offset = Number(data.offset);
            if (Number.isFinite(offset)) {
                localStorage.setItem(`sub_sync_${driveId}`, offset.toFixed(1));
                return Math.round(offset * 10) / 10;
            }
        }
    } catch (e) {
        console.warn('Persistent subtitle sync unavailable, using local fallback', e);
    }

    const fallback = parseFloat(localStorage.getItem(`sub_sync_${driveId}`));
    return Number.isFinite(fallback) ? Math.round(fallback * 10) / 10 : 0;
}

function persistSubOffset(driveId, offset) {
    if (!driveId) return;
    localStorage.setItem(`sub_sync_${driveId}`, Number(offset).toFixed(1));

    clearTimeout(subtitleSyncSaveTimer);
    subtitleSyncSaveTimer = setTimeout(async () => {
        try {
            const res = await fetch(`/subtitle_sync/${encodeURIComponent(driveId)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ offset: Number(offset.toFixed(1)) })
            });
            const data = await res.json();
            if (!data.success) throw new Error(data.error || 'Save failed');
            // Server is authoritative after a successful save.
            localStorage.setItem(`sub_sync_${driveId}`, Number(data.offset).toFixed(1));
        } catch (e) {
            console.error('Failed to persist subtitle sync:', e);
            showToast('Subtitle sync saved locally; server save failed', 'warning');
        }
    }, 150);
}

function applySubOffsetToVisibleTracks(targetOffset, retries = 20) {
    const tracks = video.textTracks;
    let applied = false;
    for (let i = 0; i < tracks.length; i++) {
        if (tracks[i].mode === 'showing' && tracks[i].cues) {
            Array.from(tracks[i].cues).forEach(cue => {
                cue.startTime += targetOffset;
                cue.endTime += targetOffset;
            });
            applied = true;
        }
    }
    if (!applied && targetOffset !== 0 && retries > 0) {
        setTimeout(() => applySubOffsetToVisibleTracks(targetOffset, retries - 1), 100);
    }
}

function adjustSubOffset(amount) {
    subOffset = Math.round((subOffset + amount) * 10) / 10;
    const tracks = video.textTracks;
    for (let i = 0; i < tracks.length; i++) {
        if (tracks[i].mode === 'showing' && tracks[i].cues) {
            Array.from(tracks[i].cues).forEach(cue => {
                cue.startTime += amount;
                cue.endTime += amount;
            });
        }
    }
    updateSubSyncDisplay();
    showToast(`Sync: ${subOffset > 0 ? '+' : ''}${subOffset.toFixed(1)}s`, 'primary');

    const driveId = video.getAttribute('data-drive-id');
    if (driveId) persistSubOffset(driveId, subOffset);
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

        // The offset has already been loaded from the server when the subtitle
        // menu was built. A newly selected track still needs the absolute
        // video-specific offset applied to its cues.
        updateSubSyncDisplay();
        if (subOffset !== 0) {
            setTimeout(() => applySubOffsetToVisibleTracks(subOffset), 100);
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

            // Keep the video-specific sync offset. Deleting a subtitle must not
            // reset the timing preference for this video.
            updateSubSyncDisplay();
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
 * FIXED AUTO-HIDE (TV-safe)
 * - ':hover' real pointer position check karta hai (focus/synthetic
 *   events se stuck hovering state nahi banta)
 * - Hover ya popup menu hone par TIMER RETRY karta hai (pehle
 *   one-shot tha: ek baar fail = hamesha dikhte rehte the)
 * - Video paused ho to hide nahi karta (user controls use kar raha)
 * ------------------------------------------------------------ */
const CONTROL_HIDE_RETRY_MS = 800;
const DPAD_HIDE_DELAY = 5000;

// D-pad navigation has its own inactivity timer. Every arrow/OK press
// restarts this timer. When navigation stops, the timer expires and the
// controls are allowed to hide even if the focused button reports :hover.
function resetDpadHideTimer() {
    clearTimeout(dpadHideTimer);

    isDpadNavigationActive = true;
    lastDpadInteractionAt = Date.now();
    isHoveringControls = false;

    // Keep the controls visible immediately and reset the normal hide timer.
    showControls(DPAD_HIDE_DELAY);

    dpadHideTimer = setTimeout(() => {
        dpadHideTimer = null;
        isDpadNavigationActive = false;
        lastDpadInteractionAt = 0;
        isHoveringControls = false;

        // Focus may still be on a control, but D-pad focus is not real pointer
        // hover. Force the normal auto-hide path after D-pad inactivity.
        if (!video.paused) {
            clearTimeout(controlHideTimer);
            hideControls(true);
        }
    }, DPAD_HIDE_DELAY);
}

function isPointerOverControls() {
    // Android TV may synthesize :hover/mouseenter for the focused control.
    // During D-pad navigation that is not real pointer hover and must not
    // prevent the auto-hide timer from hiding the controls.
    if (isDpadNavigationActive) return false;

    try {
        return controls.matches(':hover');
    } catch (_) {
        return isHoveringControls;
    }
}

function attemptControlHide() {
    const isMenuOpen = document.querySelector('.popup-menu.active');

    // D-pad navigation owns the hide countdown. Any normal auto-hide timer
    // that was scheduled by showControls(), mouse/focus events, etc. must not
    // be allowed to hide the controls while the remote is still navigating.
    if (isDpadNavigationActive) {
        const elapsed = Date.now() - lastDpadInteractionAt;
        const remaining = Math.max(0, DPAD_HIDE_DELAY - elapsed);

        clearTimeout(controlHideTimer);

        if (remaining > 0) {
            controlHideTimer = setTimeout(attemptControlHide, remaining);
        } else {
            // The dedicated D-pad timer normally handles this, but keeping
            // this path here makes the protection race-safe.
            dpadHideTimer = null;
            isDpadNavigationActive = false;
            lastDpadInteractionAt = 0;
            isHoveringControls = false;

            if (!video.paused && !isMenuOpen) {
                hideControls(true);
            }
        }
        return;
    }

    if (isMenuOpen) {
        controlHideTimer = setTimeout(attemptControlHide, CONTROL_HIDE_RETRY_MS);
        return;
    }

    if (video.paused) return;

    if (isPointerOverControls()) {
        controlHideTimer = setTimeout(attemptControlHide, CONTROL_HIDE_RETRY_MS);
        return;
    }

    hideControls(true);
}

function scheduleControlHide(delay) {
    clearTimeout(controlHideTimer);
    if (video.paused) return;
    controlHideTimer = setTimeout(attemptControlHide, delay);
}

function setPlayerControlsFocusable(enabled) {
    if (!controls) return;

    controls.querySelectorAll('button, [role="button"], input, select, textarea, a, [tabindex]').forEach(el => {
        if (enabled) {
            if (el.dataset.playerSavedTabindex !== undefined) {
                const saved = el.dataset.playerSavedTabindex;
                if (saved === '') el.removeAttribute('tabindex');
                else el.setAttribute('tabindex', saved);
                delete el.dataset.playerSavedTabindex;
            }
        } else {
            if (el.dataset.playerSavedTabindex === undefined) {
                el.dataset.playerSavedTabindex = el.getAttribute('tabindex') ?? '';
            }
            el.setAttribute('tabindex', '-1');
        }
    });
}

function clearHiddenPlayerFocus() {
    const active = document.activeElement;
    if (!active) return;

    const insidePlayerControls = controls && controls.contains(active);
    const insideCenterControls = document.getElementById('centerControlsWrapper')?.contains(active);
    const insideCloseButton = closePlayerBtn?.contains(active);

    if (insidePlayerControls || insideCenterControls || insideCloseButton) {
        active.blur();
    }
}

function showControls(delay) {
    if (isSkeletonVisible) return;

    const bufferingIcon = document.getElementById('bufferingIcon');
    if (bufferingIcon && bufferingIcon.style.display === 'block') {
        return;
    }

    const autoHideTime = (typeof delay === 'number') ? delay : 5000;
    
    // Check if controls are currently hidden before we remove the class
    const wasHidden = controls.classList.contains('ui-hidden');

    controls.classList.remove('ui-hidden');
    setPlayerControlsFocusable(true);
    videoTitle.classList.remove('ui-hidden');
    if (centerPlayBtn) centerPlayBtn.classList.remove('ui-hidden');
    if (closePlayerBtn) closePlayerBtn.classList.remove('ui-hidden');
    
    // FIX: Removed aggressive blurring of left side controls
    // Only force focus to Play/Pause if controls were completely hidden OR focus was lost completely
    if (centerPlayBtn && (wasHidden || document.activeElement === document.body)) {
        requestAnimationFrame(() => centerPlayBtn.focus({ preventScroll: true }));
    }

    wrapper.style.cursor = "default";

    // While navigating with a D-pad, only the D-pad inactivity clock is
    // authoritative. Do not replace it with a normal pointer auto-hide timer.
    if (isDpadNavigationActive) {
        clearTimeout(controlHideTimer);
        const elapsed = Date.now() - lastDpadInteractionAt;
        const remaining = Math.max(0, DPAD_HIDE_DELAY - elapsed);
        controlHideTimer = setTimeout(attemptControlHide, remaining);
        return;
    }

    scheduleControlHide(autoHideTime);
}

function hideControls(force = false) {
    const isMenuOpen = document.querySelector('.popup-menu.active');
    
    if (!force && (isMenuOpen || video.paused)) return;

    // A hidden control must never retain keyboard/D-pad focus.
    // opacity/pointer-events alone do not remove it from the focus order.
    clearHiddenPlayerFocus();
    setPlayerControlsFocusable(false);

    // Close transient popup menus as part of hiding the controls. Otherwise a
    // menu option can retain its selected/focused state while the whole UI is hidden.
    document.querySelectorAll('#controls .popup-menu.active').forEach(menu => {
        menu.classList.remove('active');
    });

    controls.classList.add('ui-hidden');
    videoTitle.classList.add('ui-hidden');
    if(centerPlayBtn) centerPlayBtn.classList.add('ui-hidden');
    if(closePlayerBtn) closePlayerBtn.classList.add('ui-hidden');
    wrapper.style.cursor = "none";
}

wrapper.addEventListener('mousemove', showControls);
wrapper.addEventListener('touchstart', showControls); 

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

// PREVENT D-pad/keyboard focus on the progress bar
if (progressBg) {
    progressBg.tabIndex = -1;
}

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
    video.volume = Number(e.target.value);
    updateAudioGraphRouting();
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

/* ------------------------------------------------------------
 * PLAYER D-PAD FOCUS NAVIGATION
 *
 * Native <input type="range"> consumes arrow keys for its value, while
 * subtitle/audio popup options are plain <div>s and therefore are not part
 * of the browser's focus order. On Android/TV this can make focus appear
 * stuck on the volume or CC area.
 *
 * Keep volume Up/Down for volume adjustment, but use Left/Right to leave the
 * slider. For normal player controls, explicitly move focus to the nearest
 * control in the requested direction. Popup menu options get the same
 * directional navigation without trapping focus inside the popup.
 * ------------------------------------------------------------ */
function getPlayerFocusableElements() {
    if (!controls) return [];

    const selectors = [
        'button:not([disabled])',
        'input:not([disabled]):not([type="hidden"])',
        '.menu-opt[tabindex="0"]'
    ];

    return [...controls.querySelectorAll(selectors.join(','))]
        .filter(el => {
            const style = window.getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return style.display !== 'none' &&
                   style.visibility !== 'hidden' &&
                   rect.width > 0 && rect.height > 0 &&
                   !el.closest('.popup-menu:not(.active)');
        });
}

function getDirectionalPlayerTarget(current, direction) {
    const all = getPlayerFocusableElements();
    if (!current || !all.length) return null;

    const currentRect = current.getBoundingClientRect();
    const cx = currentRect.left + currentRect.width / 2;
    const cy = currentRect.top + currentRect.height / 2;

    const candidates = all
        .filter(el => el !== current)
        .map(el => {
            const r = el.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            const dx = x - cx;
            const dy = y - cy;

            let primary;
            let secondary;
            let valid = false;

            if (direction === 'left') {
                valid = dx < -2;
                primary = -dx;
                secondary = Math.abs(dy);
            } else if (direction === 'right') {
                valid = dx > 2;
                primary = dx;
                secondary = Math.abs(dy);
            } else if (direction === 'up') {
                valid = dy < -2;
                primary = -dy;
                secondary = Math.abs(dx);
            } else {
                valid = dy > 2;
                primary = dy;
                secondary = Math.abs(dx);
            }

            if (!valid) return null;

            // Strongly prefer controls on the same row/column, but still
            // allow movement when the layout is responsive.
            const score = primary + secondary * 2.5;
            return { el, score, primary, secondary };
        })
        .filter(Boolean)
        .sort((a, b) => a.score - b.score);

    return candidates.length ? candidates[0].el : null;
}

function movePlayerFocus(direction) {
    const current = document.activeElement;
    if (!current || !controls.contains(current)) return false;

    const target = getDirectionalPlayerTarget(current, direction);
    if (!target) return false;

    target.focus({ preventScroll: true });
    return true;
}

function normalizePopupMenuFocus() {
    document.querySelectorAll('.popup-menu .menu-opt').forEach(opt => {
        // Dynamically-created menu options must also become non-focusable while
        // the whole player control bar is hidden.
        if (controls && controls.classList.contains('ui-hidden')) {
            if (opt.dataset.playerSavedTabindex === undefined) {
                opt.dataset.playerSavedTabindex = opt.getAttribute('tabindex') ?? '0';
            }
            opt.tabIndex = -1;
            return;
        }

        // Visible menu options are explicit keyboard/TV targets.
        if (!opt.id || opt.id !== 'subListContainer') {
            opt.tabIndex = 0;
        }
    });
}

// Observe dynamically-created audio/subtitle menu entries.
if (controls) {
    const playerMenuObserver = new MutationObserver(normalizePopupMenuFocus);
    playerMenuObserver.observe(controls, { childList: true, subtree: true });
    normalizePopupMenuFocus();
}

/* ------------------------------------------------------------
 * Explicit directional handling for TV/Android D-pad.
 * ------------------------------------------------------------ */
document.addEventListener('keydown', (e) => {
    const playerModalEl = document.getElementById('playerModal');
    const isPlayerOpen = playerModalEl && playerModalEl.classList.contains('show');
    if (!isPlayerOpen || !controls) return;

    // Never navigate a hidden player control. The wake-up handler below owns
    // the first D-pad press while the controls are hidden.
    if (controls.classList.contains('ui-hidden')) return;
    if (!controls.contains(document.activeElement)) return;

    const key = e.key;
    const current = document.activeElement;
    const isRange = current instanceof HTMLInputElement && current.type === 'range';

    // Volume slider: keep native Up/Down volume behavior. Left/Right leave
    // the slider and move to the neighbouring player control.
    if (isRange && (key === 'ArrowUp' || key === 'ArrowDown')) {
        resetDpadHideTimer();
        return;
    }

    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) return;

    const direction = key.replace('Arrow', '').toLowerCase();

    // If a popup option currently has focus, arrows navigate its siblings
    // first. At the edge, continue into the normal player controls instead
    // of trapping focus inside the menu.
    if (current.classList && current.classList.contains('menu-opt')) {
        const menu = current.closest('.popup-menu.active');
        if (menu) {
            const options = [...menu.querySelectorAll('.menu-opt[tabindex="0"]')]
                .filter(el => {
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                });

            const idx = options.indexOf(current);
            if (idx !== -1 && (direction === 'up' || direction === 'down')) {
                const nextIdx = direction === 'up' ? idx - 1 : idx + 1;
                if (options[nextIdx]) {
                    e.preventDefault();
                    e.stopPropagation();
                    options[nextIdx].focus({ preventScroll: true });
                    resetDpadHideTimer();
                    return;
                }
            }
        }
    }

    if (movePlayerFocus(direction)) {
        e.preventDefault();
        e.stopPropagation();
        resetDpadHideTimer();
    }
}, true);

// FIX: Added explicit focus on centerPlayBtn when D-pad wakes up the controls
document.addEventListener('keydown', (e) => {
    const playerModalEl = document.getElementById('playerModal');
    const isPlayerOpen = playerModalEl && playerModalEl.classList.contains('show');

    if (!isPlayerOpen) return;

    const isBackKey = e.key === 'Escape' || e.key === 'Back' || e.keyCode === 27 ||
                      e.keyCode === 8 || e.keyCode === 10009;

    // TV/D-pad: arrow keys + OK/Enter (Added 19-23 for Android TVs)
    const isDpadKey = e.keyCode === 13 || e.keyCode === 37 || e.keyCode === 38 ||
                      e.keyCode === 39 || e.keyCode === 40 ||
                      e.keyCode === 19 || e.keyCode === 20 ||
                      e.keyCode === 21 || e.keyCode === 22 ||
                      e.keyCode === 23 ||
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
        // Agar controls hidden hain, toh pehla press sirf unhein show karega aur Play/Pause par focus karega
        if (controls.classList.contains('ui-hidden')) {
            e.preventDefault();
            e.stopPropagation();
            resetDpadHideTimer();
            
            // UI visible hone ke liye thoda delay (50ms) dekar focus set karna zaroori hai
            setTimeout(() => {
                if (centerPlayBtn) centerPlayBtn.focus();
            }, 50);
        } else {
            // Controls already visible hain, toh normal navigation hone dein
            resetDpadHideTimer();
        }
    }
});
// =========================================================
