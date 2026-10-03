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
let audioSelectionToken = 0;
let externalAudioActive = false;
let externalAudioTrackKey = null;
let availableAudioTracks = []; 
let currentAudioIdx = 0;
let syncInterval; 
const SYNC_THRESHOLD = 0.050;

// Volume Boost Configuration
let audioCtx = null;
let videoGainNode = null;
let extGainNode = null;
let videoGraphReady = false;
let extGraphReady = false;
let currentVolume = 1.0;
const MAX_BOOST = 3.0;
const VOLUME_STEP = 0.05;

function ensureAudioGraph() {
    try {
        if (!audioCtx) {
            const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
            if (!AudioContextCtor) throw new Error('Web Audio API unavailable');
            audioCtx = new AudioContextCtor();
        }

        if (audioCtx.state === 'suspended') {
            audioCtx.resume().catch(() => {});
        }

        if (!videoGraphReady && video) {
            const src = audioCtx.createMediaElementSource(video);
            videoGainNode = audioCtx.createGain();
            videoGainNode.gain.value = 1;
            src.connect(videoGainNode);
            videoGainNode.connect(audioCtx.destination);
            videoGraphReady = true;
        }

        if (!extGraphReady && externalAudio) {
            const src = audioCtx.createMediaElementSource(externalAudio);
            extGainNode = audioCtx.createGain();
            extGainNode.gain.value = 1;
            src.connect(extGainNode);
            extGainNode.connect(audioCtx.destination);
            extGraphReady = true;
        }
    } catch (e) {
        console.warn('Volume boost unavailable:', e);
    }
}

function resumeAudioContext() {
    if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
    }
}

function updateVolumeUI() {
    const badge = document.getElementById('volValueBadge');
    if (badge) {
        badge.textContent = Math.round(currentVolume * 100) + '%';
        badge.classList.toggle('boost', currentVolume > 1.0);
    }

    if (volSlider) {
        volSlider.value = String(currentVolume);
        volSlider.classList.toggle('boosting', currentVolume > 1.0);
    }

    updateMuteIcon();
}

function updateMuteIcon() {
    if (!muteBtn) return;

    const icon = muteBtn.querySelector('i');
    if (!icon) return;

    const isMuted = video?.muted || currentVolume === 0 ||
        (isExternalAudioActive() && externalAudio?.muted);

    icon.className = isMuted
        ? 'fas fa-volume-off'
        : (currentVolume > 1.0 ? 'fas fa-volume-up' : 'fas fa-volume-down');
}

function applyVolume(v) {
    currentVolume = Math.max(0, Math.min(parseFloat(v) || 0, MAX_BOOST));

    // Keep native media audio untouched at 0–100%. Create the Web Audio
    // graph only when boost (>100%) is actually requested.
    if (currentVolume > 1.0) {
        ensureAudioGraph();
    }
    resumeAudioContext();

    const elVol = Math.min(currentVolume, 1.0);
    const boost = currentVolume > 1.0 ? currentVolume : 1.0;

    if (video) video.volume = elVol;
    if (externalAudio) externalAudio.volume = elVol;

    if (videoGainNode && audioCtx) {
        videoGainNode.gain.setTargetAtTime(boost, audioCtx.currentTime, 0.05);
    }
    if (extGainNode && audioCtx) {
        extGainNode.gain.setTargetAtTime(boost, audioCtx.currentTime, 0.05);
    }

    // Moving the slider above 0 also restores audio if it was muted.
    if (currentVolume > 0) {
        if (video?.muted) video.muted = false;
        if (externalAudio?.muted) externalAudio.muted = false;
    }

    updateVolumeUI();
}

function nudgeVolume(delta) {
    applyVolume(currentVolume + delta);
}

function toggleMute() {
    const shouldMute = !(video?.muted || (isExternalAudioActive() && externalAudio?.muted));

    if (video) video.muted = shouldMute;
    if (externalAudio && isExternalAudioActive()) externalAudio.muted = shouldMute;

    if (videoGainNode && audioCtx) {
        videoGainNode.gain.setTargetAtTime(
            shouldMute ? 0 : (currentVolume > 1 ? currentVolume : 1),
            audioCtx.currentTime,
            0.01
        );
    }
    if (extGainNode && audioCtx) {
        extGainNode.gain.setTargetAtTime(
            shouldMute ? 0 : (currentVolume > 1 ? currentVolume : 1),
            audioCtx.currentTime,
            0.01
        );
    }

    updateVolumeUI();
}

function setVolumeSliderOpen(open) {
    const base = volSlider || muteBtn;
    if (!base || !base.closest) return;
    const wrap = base.closest('.volume-wrapper');
    if (wrap) wrap.classList.toggle('slider-open', !!open);
}

function setupVolumeBoostUI() {
    if (!volSlider) return;

    // Force the range to the full 0–300% volume range.
    volSlider.min = '0';
    volSlider.max = String(MAX_BOOST);
    volSlider.step = String(VOLUME_STEP);
    volSlider.value = String(currentVolume);

    const container =
        volSlider.closest('.volume-slider-container') ||
        volSlider.parentElement;

    if (container) {
        container.classList.add('volume-boost-enabled');
        if (getComputedStyle(container).position === 'static') {
            container.style.position = 'absolute';
        }

        if (!document.getElementById('volValueBadge')) {
            const badge = document.createElement('div');
            badge.id = 'volValueBadge';
            badge.className = 'vol-value-badge';
            container.appendChild(badge);
        }

        if (!container.querySelector('.vol-boost-mark')) {
            const mark = document.createElement('div');
            mark.className = 'vol-boost-mark';
            mark.title = '100%';
            container.appendChild(mark);
        }
    }

    // Prevent duplicate listeners if setupPlayerControls() is called repeatedly.
    if (!volSlider.dataset.volumeBoostBound) {
        volSlider.addEventListener('input', () => {
            applyVolume(parseFloat(volSlider.value));
        });
        volSlider.addEventListener('change', () => {
            applyVolume(parseFloat(volSlider.value));
        });

        volSlider.addEventListener('focus', () => setVolumeSliderOpen(true));
        volSlider.addEventListener('blur', () => setVolumeSliderOpen(false));

        /*
         * The range is visually rotated -90deg. Some Android/WebView
         * implementations calculate pointer coordinates from the original
         * horizontal box, so the visible knob can disagree with the value.
         * Map pointer position against the visible vertical container.
         */
        if (container && !container.dataset.volumePointerBound) {
            let draggingVolume = false;
            let dragStartX = 0;
            let dragStartY = 0;
            let dragStartVol = 1.0;
            let dragAxis = null;

            // Tap = jump to the tapped height. Swipe = dominant axis controls
            // volume: swipe right = up, swipe left = down, swipe up = up,
            // swipe down = down.
            const setVolumeFromPointer = (clientX, clientY) => {
                const rect = container.getBoundingClientRect();
                if (!rect.height || !rect.width) return;

                const dx = clientX - dragStartX;
                const dy = clientY - dragStartY;

                if (!dragAxis) {
                    if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) {
                        // Treat as a tap: map the vertical position directly.
                        const ratio = Math.max(0, Math.min(1, (rect.bottom - clientY) / rect.height));
                        applyVolume(ratio * MAX_BOOST);
                        return;
                    }
                    dragAxis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
                }

                const size = dragAxis === 'x' ? rect.width : rect.height;
                const delta = dragAxis === 'x' ? dx : -dy;
                if (!size) return;
                applyVolume(dragStartVol + (delta / size) * MAX_BOOST);
            };

            container.addEventListener('pointerdown', (e) => {
                if (e.pointerType === 'mouse' && e.button !== 0) return;
                draggingVolume = true;
                dragStartX = e.clientX;
                dragStartY = e.clientY;
                dragStartVol = currentVolume;
                dragAxis = null;
                setVolumeSliderOpen(true);
                setVolumeFromPointer(e.clientX, e.clientY);
                try { container.setPointerCapture(e.pointerId); } catch (_) {}
                e.preventDefault();
                e.stopPropagation();
            });

            container.addEventListener('pointermove', (e) => {
                if (!draggingVolume) return;
                setVolumeFromPointer(e.clientX, e.clientY);
                e.preventDefault();
                e.stopPropagation();
            });

            const stopVolumePointer = (e) => {
                if (!draggingVolume) return;
                draggingVolume = false;
                try { container.releasePointerCapture(e.pointerId); } catch (_) {}
            };

            container.addEventListener('pointerup', stopVolumePointer);
            container.addEventListener('pointercancel', stopVolumePointer);

            // Touch swipe on the vertical seekbar: swipe left = volume down,
            // swipe right = volume up (vertical swipes also work). This covers
            // Android TV WebViews where the rotated native range mis-reports
            // pointer coordinates but still delivers touch events.
            let volTouchStartX = 0;
            let volTouchStartY = 0;
            let volTouchStartVol = 1.0;
            let volTouchAxis = null;

            container.addEventListener('touchstart', (e) => {
                if (e.touches.length !== 1) return;
                const t = e.touches[0];
                volTouchStartX = t.clientX;
                volTouchStartY = t.clientY;
                volTouchStartVol = currentVolume;
                volTouchAxis = null;
                setVolumeSliderOpen(true);
            }, { passive: true });

            container.addEventListener('touchmove', (e) => {
                if (e.touches.length !== 1) return;
                if (e.cancelable) e.preventDefault();
                const t = e.touches[0];
                const dx = t.clientX - volTouchStartX;
                const dy = t.clientY - volTouchStartY;

                if (!volTouchAxis) {
                    if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
                    volTouchAxis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
                }

                const rect = container.getBoundingClientRect();
                const size = volTouchAxis === 'x' ? rect.width : rect.height;
                const delta = volTouchAxis === 'x' ? dx : -dy;
                if (!size) return;

                applyVolume(Math.max(0, Math.min(MAX_BOOST, volTouchStartVol + (delta / size) * MAX_BOOST)));
            }, { passive: false });

            container.addEventListener('touchend', () => {
                volTouchStartX = 0;
                volTouchStartY = 0;
                volTouchStartVol = currentVolume;
                volTouchAxis = null;
            }, { passive: true });

            container.dataset.volumePointerBound = '1';
        }

        volSlider.dataset.volumeBoostBound = '1';
    }

    if (muteBtn && !muteBtn.dataset.volumeBoostBound) {
        muteBtn.addEventListener('focus', () => setVolumeSliderOpen(true));
        muteBtn.addEventListener('blur', () => setVolumeSliderOpen(false));

        muteBtn.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
                e.preventDefault();
                e.stopPropagation();
                nudgeVolume(VOLUME_STEP);
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
                e.preventDefault();
                e.stopPropagation();
                nudgeVolume(-VOLUME_STEP);
            }
        });

        muteBtn.dataset.volumeBoostBound = '1';
    }

    if (!document.documentElement.dataset.volumeBoostGestures) {
        ['pointerdown', 'keydown', 'touchstart'].forEach(evt => {
            document.addEventListener(evt, resumeAudioContext, { passive: true });
        });
        document.documentElement.dataset.volumeBoostGestures = '1';
    }

    updateVolumeUI();
}

function initVolumeBoost() {
    setupVolumeBoostUI();
    applyVolume(1.0);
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
            openPlayer(nextVid.name, nextVid.gdrive_id, null, null, true);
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

/* ------------------------------------------------------------
 * Touch/swipe volume control.
 *
 * LEFT  -> volume down
 * RIGHT -> volume up
 * UP    -> volume up
 * DOWN  -> volume down
 *
 * The previous implementation only used Y movement, so horizontal
 * swipes could never change volume.
 * ------------------------------------------------------------ */
let gestureStartX = 0;
let gestureStartY = 0;
let gestureInitialVol = 1.0;
let gestureActive = false;
let gestureAxis = null;

function keepVolumeSliderVisible() {
    const volContainer = document.querySelector('.volume-slider-container');
    if (!volContainer) return;

    volContainer.classList.add('force-visible');
    clearTimeout(volContainer.hideTimer);
    volContainer.hideTimer = setTimeout(() => {
        volContainer.classList.remove('force-visible');
    }, 1500);
}

function handleVolumeGestureMove(clientX, clientY) {
    const dx = clientX - gestureStartX;
    const dy = clientY - gestureStartY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    if (!gestureActive) {
        if (Math.max(absX, absY) < 18) return false;
        gestureAxis = absX >= absY ? 'x' : 'y';
        gestureActive = true;
    }

    const size = gestureAxis === 'x'
        ? (wrapper.clientWidth || window.innerWidth)
        : (wrapper.clientHeight || window.innerHeight);

    if (!size) return false;

    // Horizontal: right = volume up, left = volume down.
    // Vertical: up = volume up, down = volume down.
    const delta = gestureAxis === 'x' ? dx : -dy;
    const volumeChange = (delta / size) * MAX_BOOST;
    const newVol = Math.max(0, Math.min(MAX_BOOST, gestureInitialVol + volumeChange));

    applyVolume(newVol);
    keepVolumeSliderVisible();
    showControls(2000);
    return true;
}

wrapper.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;

    const target = e.target;
    if (target && (target.closest?.('#volSlider') || target.closest?.('.volume-slider-container'))) {
        return;
    }

    const touch = e.touches[0];
    gestureStartX = touch.clientX;
    gestureStartY = touch.clientY;
    gestureInitialVol = currentVolume;
    gestureActive = false;
    gestureAxis = null;

    clearTimeout(dpadHideTimer);
    dpadHideTimer = null;
    isDpadNavigationActive = false;
    lastDpadInteractionAt = 0;
    isHoveringControls = false;
}, { passive: true });

wrapper.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 1 || (!gestureStartX && !gestureStartY)) return;

    const target = e.target;
    if (target && (target.closest?.('#volSlider') || target.closest?.('.volume-slider-container'))) {
        return;
    }

    const touch = e.touches[0];
    if (handleVolumeGestureMove(touch.clientX, touch.clientY)) {
        if (e.cancelable) e.preventDefault();
    }
}, { passive: false });

wrapper.addEventListener('touchend', () => {
    gestureStartX = 0;
    gestureStartY = 0;
    gestureInitialVol = currentVolume;
    gestureActive = false;
    gestureAxis = null;
}, { passive: true });

wrapper.addEventListener('touchcancel', () => {
    gestureStartX = 0;
    gestureStartY = 0;
    gestureInitialVol = currentVolume;
    gestureActive = false;
    gestureAxis = null;
}, { passive: true });


// FIX: Track focus events (essential for D-Pad tracking on buttons)
wrapper.addEventListener('focusin', (e) => {
    if (isDpadNavigationActive || document.activeElement !== document.body) {
        resetDpadHideTimer();
    }
});

function openPlayer(filename, driveId = null, audioId = null, audioLang = null, preserveAudioLanguage = false) {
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
    
    if (typeof syncLastPlayedTracking === 'function') {
        syncLastPlayedTracking(filename, driveId, audioId, navigationAudioLang);
    }
    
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
    
    // Apply default volume to reset any boost from previous videos
    applyVolume(1.0);
    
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
    if (isDpadNavigationActive) return false;

    try {
        // Agar volume slider ya kisi control k andar active element (focus) hai, toh hide mat karo
        return controls.matches(':hover') || controls.contains(document.activeElement);
    } catch (_) {
        return isHoveringControls || controls.contains(document.activeElement);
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

initVolumeBoost();

// Public API for the rest of the player.
window.BoltVolume = {
    applyVolume,
    nudgeVolume,
    toggleMute,
    get: () => currentVolume,
    MAX_BOOST
};

if (video) {
    video.addEventListener('volumechange', updateVolumeUI);
}
if (externalAudio) {
    externalAudio.addEventListener('volumechange', updateVolumeUI);
}

video.addEventListener('loadedmetadata', () => { loadExistingSubs(); });
if (document.getElementById('playerModal')) {
    document.getElementById('playerModal').addEventListener('hidden.bs.modal', closePlayer);
}

if (document.getElementById('subFileInput')) {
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
}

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
 * Hardware volume keys (Android TV remote / keyboard).
 * ------------------------------------------------------------ */
document.addEventListener('keydown', (e) => {
    const playerModalEl = document.getElementById('playerModal');
    if (!playerModalEl || !playerModalEl.classList.contains('show')) return;

    if (e.key === 'AudioVolumeUp') {
        e.preventDefault();
        nudgeVolume(VOLUME_STEP);
    } else if (e.key === 'AudioVolumeDown') {
        e.preventDefault();
        nudgeVolume(-VOLUME_STEP);
    } else if (e.key === 'AudioVolumeMute') {
        e.preventDefault();
        toggleMute();
    }
});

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

    // Volume slider is vertical: while it has focus, every arrow direction
    // adjusts volume (Up/Right = up, Down/Left = down). Left/Right no longer
    // steal focus away, so a TV remote can sweep 0-300% without leaving it.
    if (isRange && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(key)) {
        e.preventDefault();
        e.stopPropagation();
        nudgeVolume((key === 'ArrowUp' || key === 'ArrowRight') ? VOLUME_STEP : -VOLUME_STEP);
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
