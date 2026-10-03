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
let isReleasingFocus = false;
let lastMuteToggleAt = 0;
let isDraggingProgress = false;
let progressSaveTimer = null;
let localSeekPending = false;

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

// ============================================================================
// SHOWTOAST FALLBACK (agar main script ise already define karta hai to ye
// skip ho jayega — load order safe hai)
// ============================================================================
if (typeof window.showToast !== 'function') {
    window.showToast = function (message, type = 'info') {
        let container = document.getElementById('toastContainer');
        if (!container) {
            container = document.createElement('div');
            container.id = 'toastContainer';
            container.className = 'toast-container position-fixed top-0 end-0 p-3';
            container.style.zIndex = '20000';
            document.body.appendChild(container);
        }
        const map = { danger: 'danger', success: 'success', warning: 'warning', info: 'primary', primary: 'primary' };
        const toastEl = document.createElement('div');
        toastEl.className = 'toast align-items-center text-bg-' + (map[type] || 'primary') + ' border-0';
        toastEl.setAttribute('role', 'alert');
        toastEl.innerHTML = '<div class="d-flex"><div class="toast-body">' + message +
            '</div><button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button></div>';
        container.appendChild(toastEl);
        if (window.bootstrap && bootstrap.Toast) {
            const t = new bootstrap.Toast(toastEl, { delay: 2500 });
            t.show();
            toastEl.addEventListener('hidden.bs.toast', () => toastEl.remove());
        } else {
            setTimeout(() => toastEl.remove(), 2500);
        }
    };
}

// ============================================================================
// VOLUME BOOST CORE (0% – 300%)
// ============================================================================
let audioCtx = null;
let videoGainNode = null;
let extGainNode = null;
let videoGraphReady = false;
let extGraphReady = false;
let currentVolume = 1.0;
const MAX_BOOST = 3.0; // 300%

function ensureAudioGraph() {
    try {
        if (!audioCtx) {
            audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }
        if (audioCtx.state === 'suspended') audioCtx.resume();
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

// AudioContext kabhi bhi suspend ho jaye to koi bhi user gesture turant
// resume kar de — warna graph ke through gaya audio silent reh sakta hai.
['pointerdown', 'keydown', 'touchstart'].forEach(evt => {
    document.addEventListener(evt, () => {
        if (audioCtx && audioCtx.state === 'suspended') {
            audioCtx.resume().catch(() => {});
        }
    }, { passive: true });
});

function applyVolume(v) {
    currentVolume = Math.max(0, Math.min(parseFloat(v) || 0, MAX_BOOST));

    // FIX 3: Gain graph ko sirf tab build karo jab boost actually chahiye
    // (AudioContext user gesture me hi reliably chalta hai).
    if (currentVolume > 1.0) {
        ensureAudioGraph();
    }
    if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
    }

    // 0–100%  -> element volume direct
    // 100–300% -> element 100% + GainNode se amplify
    const elVol = Math.min(currentVolume, 1.0);
    const boost = currentVolume > 1.0 ? currentVolume : 1.0;

    video.volume = elVol;
    externalAudio.volume = elVol;

    if (videoGainNode && audioCtx) videoGainNode.gain.setTargetAtTime(boost, audioCtx.currentTime, 0.05);
    if (extGainNode && audioCtx) extGainNode.gain.setTargetAtTime(boost, audioCtx.currentTime, 0.05);

    // Slider ko 0 se upar kheenchne par auto un-mute
    // (external-audio mode me video element jaan-bujh kar muted rehta hai)
    if (currentVolume > 0 && video.muted && !isExternalAudioActive()) {
        video.muted = false;
    }

    if (volSlider) volSlider.value = currentVolume;
    updateVolumeBoostUI();
}

// ---------------------------------------------------------------------------
// VOLUME UI: badge (percentage), mute icon, nudge helper
// ---------------------------------------------------------------------------
function updateVolumeBoostUI() {
    const badge = document.getElementById('volValueBadge');
    if (badge) {
        badge.textContent = Math.round(currentVolume * 100) + '%';
        badge.classList.toggle('boost', currentVolume > 1.0);
    }
    if (volSlider) volSlider.classList.toggle('boosting', currentVolume > 1.0);
    updateMuteIcon();
}

function updateMuteIcon() {
    if (!muteBtn) return;
    const muted = isExternalAudioActive() ? externalAudio.muted : video.muted;
    if (muted || currentVolume === 0) {
        muteBtn.innerHTML = '<i class="fas fa-volume-off"></i>';
    } else if (currentVolume > 1.0) {
        muteBtn.innerHTML = '<i class="fas fa-volume-up"></i>';
    } else {
        muteBtn.innerHTML = '<i class="fas fa-volume-down"></i>';
    }
}

function toggleMute() {
    const now = Date.now();
    // Debounce: agar HTML ka inline onclick + hamara listener dono chalein
    // to double-toggle (net zero) na ho.
    if (now - lastMuteToggleAt < 200) return;
    lastMuteToggleAt = now;

    if (isExternalAudioActive()) {
        externalAudio.muted = !externalAudio.muted; // video element muted hi rehta hai (no double audio)
    } else {
        video.muted = !video.muted;
    }
    updateMuteIcon();
    if (isDpadNavigationActive) resetDpadHideTimer();
}

function nudgeVolume(delta) {
    applyVolume(currentVolume + delta);
    if (isDpadNavigationActive) resetDpadHideTimer(6000);
}

function markVolumeWrapperOpen(open) {
    const base = volSlider || muteBtn;
    if (!base || !base.closest) return;
    const wrap = base.closest('.volume-wrapper');
    if (wrap) wrap.classList.toggle('slider-open', open);
}

// FIX 2 + 3: Slider ko 300% range + TV focus support ke saath wire karo
function setupVolumeControls() {
    if (!volSlider || volSlider.__volumeEnhanced) return;
    volSlider.__volumeEnhanced = true;

    // 0 – 3.0  =>  0% – 300%
    volSlider.min = '0';
    volSlider.max = String(MAX_BOOST);
    volSlider.step = '0.05';
    volSlider.value = String(currentVolume);

    const sliderContainer = volSlider.closest('.volume-slider-container') || volSlider.parentElement;

    // Live percentage badge (e.g. "250%")
    if (sliderContainer && !document.getElementById('volValueBadge')) {
        const badge = document.createElement('div');
        badge.id = 'volValueBadge';
        badge.className = 'vol-value-badge';
        sliderContainer.appendChild(badge);
    }
    // 100% marker line (normal zone | boost zone ka separator)
    if (sliderContainer && !sliderContainer.querySelector('.vol-boost-mark')) {
        const mark = document.createElement('div');
        mark.className = 'vol-boost-mark';
        mark.title = '100%';
        sliderContainer.appendChild(mark);
    }

    volSlider.addEventListener('input', () => {
        applyVolume(parseFloat(volSlider.value));
    });
    volSlider.addEventListener('change', () => {
        applyVolume(parseFloat(volSlider.value));
    });

    // FIX 2: slider focused rahe to visible rahe (Android TV)
    volSlider.addEventListener('focus', () => {
        markVolumeWrapperOpen(true);
        resetDpadHideTimer(8000);
    });
    volSlider.addEventListener('blur', () => markVolumeWrapperOpen(false));

    updateVolumeBoostUI();
}

// FIX 2: Mute button — D-pad focus par slider kholo + arrows se volume
function setupMuteButtonTV() {
    if (!muteBtn || muteBtn.__tvEnhanced) return;
    muteBtn.__tvEnhanced = true;

    muteBtn.addEventListener('focus', () => {
        markVolumeWrapperOpen(true);
        resetDpadHideTimer();
    });
    muteBtn.addEventListener('blur', () => markVolumeWrapperOpen(false));

    muteBtn.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
            e.preventDefault();
            nudgeVolume(0.05);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
            e.preventDefault();
            nudgeVolume(-0.05);
        }
    });

    // Safety binding (agar HTML me inline onclick nahi hai)
    muteBtn.addEventListener('click', () => toggleMute());
}

// ============================================================================
// FIX 1: D-PAD FOCUS MANAGEMENT
// ---------------------------------------------------------------------------
function focusCenterPlayButton() {
    if (!centerPlayBtn || centerPlayBtn.classList.contains('ui-hidden')) return;
    try {
        centerPlayBtn.focus({ preventScroll: true });
    } catch (e) {
        try { centerPlayBtn.focus(); } catch (e2) {}
    }
}

function releasePlayerFocus() {
    if (!wrapper) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== wrapper && wrapper.contains(active)) {
        try { active.blur(); } catch (e) {}
    }
    // Focus ko player shell par trap rakho taaki TV spatial navigation
    // player ke peeche wale page me bhaag na jaye.
    isReleasingFocus = true;
    try { wrapper.focus({ preventScroll: true }); } catch (e) { try { wrapper.focus(); } catch (e2) {} }
    isReleasingFocus = false;
}

function isElementReallyVisible(el) {
    if (!el) return false;
    try {
        let node = el;
        while (node && node !== document.body) {
            const s = window.getComputedStyle(node);
            if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) return false;
            node = node.parentElement;
        }
    } catch (e) { return false; }
    return true;
}

function anyMenuOpen() {
    return !!document.querySelector('.popup-menu.active');
}

function closeAllMenus() {
    document.querySelectorAll('.popup-menu').forEach(x => x.classList.remove('active'));
}

// Popup menu options ko D-pad navigable banao (div default me focusable nahi)
function makeMenuOptionFocusable(el) {
    if (!el || el.__focusable) return el;
    el.__focusable = true;
    el.tabIndex = 0;
    el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
            e.preventDefault();
            el.click();
        }
    });
    return el;
}

// ---------------------------------------------------------------------------
// SHOW / HIDE CONTROLS  (dono me FIX 1 integrated hai)
// ---------------------------------------------------------------------------
function showControls(timeout, force) {
    // Buffering/sync ke dauraan UI chhupa rehna hai — lekin explicit user
    // request (force=true) hamesha jeetegi.
    if (isSkeletonVisible && !force) return;

    clearTimeout(controlHideTimer);

    if (controls) controls.classList.remove('ui-hidden');
    if (videoTitle) videoTitle.classList.remove('ui-hidden');
    if (closePlayerBtn) closePlayerBtn.classList.remove('ui-hidden');
    if (centerPlayBtn) {
        centerPlayBtn.classList.remove('ui-hidden');
        const ccw = document.getElementById('centerControlsWrapper');
        if (ccw) ccw.classList.remove('ui-hidden');
    }

    // ── FIX 1 ──────────────────────────────────────────────────────────
    // Controls jab bhi (dobara) dikhen aur user remote/D-pad use kar raha
    // ho, focus HAMESHA center play/pause par land kare — chahe pehle
    // focus kisi bhi control par tha ya kho chuka tha.
    const active = document.activeElement;
    const activeIsVisibleControl = !!(
        active && active !== document.body && active !== wrapper && active !== video &&
        wrapper && wrapper.contains(active) && isElementReallyVisible(active)
    );
    const usingRemote = isDpadNavigationActive || (Date.now() - lastDpadInteractionAt < 8000);

    if (usingRemote && !activeIsVisibleControl && !anyMenuOpen()) {
        focusCenterPlayButton();
    }
    // ───────────────────────────────────────────────────────────────────

    if (timeout && timeout > 0) {
        controlHideTimer = setTimeout(() => {
            if (!isHoveringControls && !isDpadNavigationActive && !anyMenuOpen()) {
                hideControls();
            }
        }, timeout);
    }
}

function hideControls(immediate) {
    clearTimeout(controlHideTimer);

    if (controls) controls.classList.add('ui-hidden');
    if (videoTitle) videoTitle.classList.add('ui-hidden');
    if (closePlayerBtn) closePlayerBtn.classList.add('ui-hidden');
    if (centerPlayBtn) {
        centerPlayBtn.classList.add('ui-hidden');
        const ccw = document.getElementById('centerControlsWrapper');
        if (ccw) ccw.classList.add('ui-hidden');
    }

    closeAllMenus();

    // ── FIX 1 ──────────────────────────────────────────────────────────
    // Ab hidden buttons se focus release karo, taaki agli baar controls
    // show hone par fresh start center play/pause se ho.
    releasePlayerFocus();
}

function resetDpadHideTimer(ms) {
    if (!wrapper) return;
    clearTimeout(dpadHideTimer);
    isDpadNavigationActive = true;
    lastDpadInteractionAt = Date.now();
    dpadHideTimer = setTimeout(() => {
        isDpadNavigationActive = false;
        if (!isHoveringControls && !anyMenuOpen()) {
            hideControls();
        }
    }, ms || 5000);
}

// ============================================================================
// SKELETON CONTROL
// ============================================================================
function showSkeleton() {
    if (playerSkeleton) {
        playerSkeleton.classList.remove('hidden');
        isSkeletonVisible = true;
        skeletonHidden = false;
        hideControls(true);
    }
}

function hideSkeleton() {
    if (!skeletonHidden && isSkeletonVisible) {
        if (playerSkeleton) playerSkeleton.classList.add('hidden');
        isSkeletonVisible = false;
        skeletonHidden = true;
        // Controls sirf user ke click/tap par aayenge — automatically nahi.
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

// ============================================================================
// EXTERNAL AUDIO TRACKS
// ============================================================================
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
                    makeMenuOptionFocusable(div); // TV: D-pad navigable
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
                makeMenuOptionFocusable(div);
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
        makeMenuOptionFocusable(div);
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

// ============================================================================
// SYNC + VIDEO EVENT LISTENERS
// ============================================================================
function setPlayerSyncing(isSyncing) {
    const bufferingIcon = document.getElementById('bufferingIcon');
    if (isSyncing) {
        if (bufferingIcon) bufferingIcon.style.display = 'block';
        showSkeleton();
        video.style.opacity = '0.5';
        hideControls(true);
    } else {
        if (bufferingIcon) bufferingIcon.style.display = 'none';
        hideSkeleton();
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
    updateMuteIcon();
});

// localSeekPending = true → keyboard/scrub seek par skeleton flash nahi
// hoga (controls visible rehte hain). Real buffering 'waiting' se pakdi
// jaati hai.
video.addEventListener('seeking', () => {
    if (isExternalAudioActive()) externalAudio.pause();
    if (localSeekPending) return;
    setPlayerSyncing(true);
});

video.addEventListener('seeked', () => {
    if (localSeekPending) {
        localSeekPending = false;
        if (isExternalAudioActive()) {
            snapSync();
            ensureMediaReady();
        } else {
            if (video.wasPlayingBeforeSeek || !video.paused) {
                video.play().catch(e => console.log("Native Play Error:", e));
            }
            video.wasPlayingBeforeSeek = false;
        }
        return;
    }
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

// Progress + resume-save
video.addEventListener('timeupdate', () => {
    updateProgress();
    saveProgressDebounced();
});

video.addEventListener('loadedmetadata', () => {
    const durEl = document.getElementById('durTime');
    if (durEl && video.duration) durEl.innerText = formatTime(video.duration);
});

function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
    const s = Math.floor(seconds % 60);
    const m = Math.floor((seconds / 60) % 60);
    const h = Math.floor(seconds / 3600);
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function updateProgress() {
    if (!video.duration) return;
    if (progressFill) progressFill.style.width = ((video.currentTime / video.duration) * 100) + '%';
    const cur = document.getElementById('currTime');
    if (cur) cur.innerText = formatTime(video.currentTime);
}

function saveProgressDebounced() {
    clearTimeout(progressSaveTimer);
    progressSaveTimer = setTimeout(() => {
        if (!video.duration) return;
        const driveId = video.getAttribute('data-drive-id');
        const filename = videoTitle ? videoTitle.innerText : '';
        const key = driveId ? `resume_${driveId}` : `resume_${filename}`;
        if (video.currentTime > 5 && (video.duration - video.currentTime) > 20) {
            localStorage.setItem(key, String(Math.floor(video.currentTime)));
        }
    }, 1200);
}

function seekBy(seconds) {
    if (!video.duration) return;
    const target = Math.max(0, Math.min(video.currentTime + seconds, video.duration - 0.2));
    video.wasPlayingBeforeSeek = !video.paused;
    localSeekPending = true;
    video.currentTime = target;
    if (isDpadNavigationActive) resetDpadHideTimer(6000);
}

// ============================================================================
// POINTER / TOUCH / FOCUS HANDLERS
// ============================================================================
if (controls) {
    controls.addEventListener('mouseenter', () => {
        if (isDpadNavigationActive) return; // TV synthetic hover ignore
        isHoveringControls = true;
    });

    controls.addEventListener('mouseleave', () => {
        isHoveringControls = false;
        showControls(5000);
    });
}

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

// FIX 1: focus tracking — D-pad button-to-button move karte hi controls
// alive rehte hain.
wrapper.addEventListener('focusin', (e) => {
    if (isReleasingFocus) return;            // focus-sink programmatic focus
    if (e.target === wrapper) return;        // sink itself = not navigation
    if (controls && controls.classList.contains('ui-hidden')) return;
    if (isDpadNavigationActive || document.activeElement !== document.body) {
        resetDpadHideTimer();
    }
});

// Tap/click on video area → toggle controls; double-click → fullscreen
if (wrapper) {
    wrapper.addEventListener('click', (e) => {
        if (e.target.closest('.controls-container') || e.target.closest('#centerControlsWrapper') ||
            e.target.closest('.popup-menu') || e.target.closest('.close-player-btn')) return;
        if (controls && controls.classList.contains('ui-hidden')) {
            showControls(3000, true);
        } else {
            hideControls();
        }
    });
    wrapper.addEventListener('dblclick', (e) => {
        if (e.target.closest('.controls-container') || e.target.closest('#centerControlsWrapper') ||
            e.target.closest('.popup-menu') || e.target.closest('.close-player-btn')) return;
        toggleOverlay(!isOverlay);
    });
}

// ============================================================================
// OPEN / CLOSE PLAYER
// ============================================================================
function openPlayer(filename, driveId = null, audioId = null, audioLang = null, preserveAudioLanguage = false) {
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
    // Fresh open: D-pad state reset (naya video, fresh navigation)
    isDpadNavigationActive = false;
    localSeekPending = false;
    isDraggingProgress = false;
    closeAllMenus();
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
        video.oncanplay = function () {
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
        video.onerror = function () {
            hideSkeleton();
            showToast("Failed to load video", "danger");
        };
    } else {
        video.oncanplay = function () {
        };
        video.onerror = function () {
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

    clearTimeout(dpadHideTimer);
    clearTimeout(controlHideTimer);
    clearTimeout(progressSaveTimer);
    closeAllMenus();
    localSeekPending = false;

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

// ============================================================================
// SPEED / PLAYLIST
// ============================================================================
const speedValues = [1.0, 2.0, 4.0, 8.0];
let currentSpeedIdx = 0;

function cycleSpeed() {
    currentSpeedIdx = (currentSpeedIdx + 1) % speedValues.length;
    const newRate = speedValues[currentSpeedIdx];
    video.playbackRate = newRate;
    if (isExternalAudioActive()) externalAudio.playbackRate = newRate;
    if (speedBtn) speedBtn.innerHTML = `<span class="btn-text">${newRate}X</span>`;
}

function isVideo(name) {
    return /\.(mp4|mkv|webm|mov|avi|m4v|flv|3gp|wmv|ts)$/i.test(name || '');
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

// ============================================================================
// SETUP PLAYER CONTROLS
// ============================================================================
function setupPlayerControls() {
    // Enhanced controls — bind-once guards ke saath har open par safe call
    setupVolumeControls();
    setupMuteButtonTV();
    setupProgressControls();

    if (wrapper) wrapper.setAttribute('tabindex', '-1'); // focus sink

    if (centerPlayBtn && !centerPlayBtn.onclick && !centerPlayBtn.__clickBound) {
        centerPlayBtn.__clickBound = true;
        centerPlayBtn.addEventListener('click', (e) => { e.stopPropagation(); togglePlayPause(); });
    }
    if (closePlayerBtn && !closePlayerBtn.onclick && !closePlayerBtn.__clickBound) {
        closePlayerBtn.__clickBound = true;
        closePlayerBtn.addEventListener('click', (e) => { e.stopPropagation(); closePlayer(); });
    }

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

// Progress bar: D-pad focusable + arrows se seek + pointer scrub
function setupProgressControls() {
    if (!progressBg || progressBg.__enhanced) return;
    progressBg.__enhanced = true;

    // TV: progress bar focusable banake arrow keys se seek
    progressBg.tabIndex = 0;
    progressBg.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
            e.preventDefault();
            seekBy(-10);
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
            e.preventDefault();
            seekBy(10);
        }
    });

    const ratioFromEvent = (e) => {
        const rect = progressBg.getBoundingClientRect();
        return Math.max(0, Math.min((e.clientX - rect.left) / rect.width, 1));
    };
    const updatePreview = (ratio) => {
        if (!video.duration) return;
        progressFill.style.width = (ratio * 100) + '%';
        const cur = document.getElementById('currTime');
        if (cur) cur.innerText = formatTime(ratio * video.duration);
    };
    const commitSeek = (ratio) => {
        if (!video.duration) return;
        video.wasPlayingBeforeSeek = !video.paused;
        localSeekPending = true;
        video.currentTime = ratio * video.duration;
    };

    progressBg.addEventListener('pointerdown', (e) => {
        isDraggingProgress = true;
        try { progressBg.setPointerCapture(e.pointerId); } catch (err) {}
        commitSeek(ratioFromEvent(e)); // tap-to-seek
    });
    progressBg.addEventListener('pointermove', (e) => {
        if (!isDraggingProgress) return;
        updatePreview(ratioFromEvent(e)); // sirf preview — final commit release par
    });
    const endDrag = () => {
        if (!isDraggingProgress) return;
        isDraggingProgress = false;
        const rect = progressBg.getBoundingClientRect();
        const ratio = Math.max(0, Math.min((event.clientX - rect.left) / rect.width, 1));
        commitSeek(ratio);
    };
    progressBg.addEventListener('pointerup', (e) => {
        if (!isDraggingProgress) return;
        isDraggingProgress = false;
        commitSeek(ratioFromEvent(e));
    });
    progressBg.addEventListener('pointercancel', () => { isDraggingProgress = false; });
}

// ============================================================================
// PLAY / PAUSE + MENUS
// ============================================================================
function togglePlayPause() {
    if (video.paused) {
        if (video.readyState < 3) {
            setPlayerSyncing(true);
        }

        video.play().then(() => {
            setPlayerSyncing(false);
            if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
            showControls(2000, true);
        });
    } else {
        video.pause();
        if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-play"></i>';
        showControls(null, true);
        clearTimeout(controlHideTimer);
    }
}

function toggleMenu(id) {
    document.querySelectorAll('.popup-menu').forEach(x => {
        if (x.id !== id) x.classList.remove('active');
    });
    const el = document.getElementById(id);
    if (el) {
        el.classList.toggle('active');
        if (!el.classList.contains('active')) showControls();
        else clearTimeout(controlHideTimer);
    }
}

// ============================================================================
// ZOOM / ROTATION / OVERLAY / PIP
// ============================================================================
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
    if (zoomIcon) zoomIcon.className = 'fas ' + zoomIcons[zoomIdx];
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

        if (dialog) dialog.style.cssText = 'transform: none !important; max-width: none !important; margin: 0 !important; transition: none !important;';
        if (content) content.style.cssText = 'border: none !important; background: transparent !important;';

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
        if (zoomBtn) zoomBtn.style.display = 'inline-block';

    } else {
        wrapper.classList.remove('player-landscape');

        if (dialog) dialog.style.cssText = '';
        if (content) content.style.cssText = '';
        wrapper.style.cssText = '';
        rotator.style.cssText = '';

        if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen().catch(() => {});

        if (zoomBtn) zoomBtn.style.display = 'none';
        video.style.objectFit = 'contain';
        video.style.transform = '';
    }
}

function toggleOverlay(active) {
    if (isRotated) return;
    isOverlay = active;
    const dialog = document.querySelector('#playerModal .modal-dialog');
    const content = document.querySelector('#playerModal .modal-content');
    const fsBtn = document.getElementById('fsBtn');

    if (isOverlay) {
        if (wrapper.requestFullscreen) wrapper.requestFullscreen().catch(console.log);

        if (dialog) dialog.style.cssText = 'transform: none !important; max-width: none !important; margin: 0 !important;';
        if (content) content.style.cssText = 'border: none !important; background: black !important; height: 100vh !important;';

        wrapper.style.cssText = 'position: fixed !important; top: 0; left: 0; width: 100vw; height: 100vh; z-index: 9999; border-radius: 0;';
        rotator.style.cssText = 'width: 100%; height: 100%; transform: none;';

        if (zoomBtn) zoomBtn.style.display = 'inline-block';
        if (fsBtn) fsBtn.innerHTML = '<i class="fas fa-compress"></i>';
    } else {
        if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen();

        if (dialog) dialog.style.cssText = '';
        if (content) content.style.cssText = '';
        wrapper.style.cssText = '';
        rotator.style.cssText = '';

        if (zoomBtn) zoomBtn.style.display = 'none';
        if (fsBtn) fsBtn.innerHTML = '<i class="fas fa-expand-arrows-alt"></i>';
    }
}

async function togglePiP() {
    try {
        if (video !== document.pictureInPictureElement) await video.requestPictureInPicture();
        else await document.exitPictureInPicture();
    } catch (e) {
        showToast('PiP not supported', 'warning');
    }
}

// ============================================================================
// SUBTITLES
// ============================================================================
async function loadExistingSubs(driveId) {
    if (!driveId) return;

    try {
        const res = await fetch(`/get_subs/${driveId}`);
        const subs = await res.json();

        buildSubMenu(subs);

        const savedOffset = await getPersistentSubOffset(driveId);
        subOffset = savedOffset;
        updateSubSyncDisplay();

        if (Array.isArray(subs) && subs.length > 0) {
            const firstSub = subs[0];

            setTimeout(() => {
                document.querySelectorAll('#subListContainer .menu-opt').forEach(el => el.classList.remove('selected'));
                const firstSubEl = document.getElementById(`sub-item-${firstSub.id}`);
                if (firstSubEl) firstSubEl.classList.add('selected');

                for (let i = 0; i < video.textTracks.length; i++) {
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

    // TV: 'Off' option D-pad navigable
    makeMenuOptionFocusable(container.querySelector('.off-center'));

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
    showToast(`Sync: ${subOffset > 0 ? '+' : ''}${subOffset.toFixed(1)}s`, "primary");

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
        if (t.label === name) t.remove();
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

    div.onclick = function () {
        for (let i = 0; i < video.textTracks.length; i++) {
            video.textTracks[i].mode = (video.textTracks[i].label === name) ? 'showing' : 'hidden';
        }
        document.querySelectorAll('#subListContainer .menu-opt').forEach(el => el.classList.remove('selected'));
        div.classList.add('selected');
        toggleMenu('subMenu');

        updateSubSyncDisplay();
        if (subOffset !== 0) {
            setTimeout(() => applySubOffsetToVisibleTracks(subOffset), 100);
        }
    };

    makeMenuOptionFocusable(div); // TV: D-pad navigable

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
    try {
        // NOTE: endpoint ko apne server route se match karna — agar aapke
        // server pe subtitle delete ka route alag hai to wahi use karein.
        const res = await fetch(`/delete_sub/${fileId}`, { method: 'POST' });
        const data = await res.json();
        if (data.success) {
            if (item) item.remove();
            Array.from(video.querySelectorAll('track')).forEach(t => {
                if (t.label === name) t.remove();
            });
            for (let i = 0; i < video.textTracks.length; i++) {
                if (video.textTracks[i].label === name) video.textTracks[i].mode = 'hidden';
            }
            showToast("Subtitle deleted", "success");
        } else {
            showToast(data.error || "Failed to delete subtitle", "danger");
        }
    } catch (e) {
        showToast("Network error while deleting subtitle", "danger");
    }
}

function toggleSub(show, element) {
    // 'Off' option — saare subtitle tracks hide
    for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = 'hidden';
    }
    if (element) {
        document.querySelectorAll('#subListContainer .menu-opt').forEach(el => el.classList.remove('selected'));
        element.classList.add('selected');
    }
    toggleMenu('subMenu');
    showToast("Subtitles off", "info");
}

// ============================================================================
// KEYBOARD / D-PAD (ANDROID TV REMOTE) HANDLER
// ============================================================================
function isPlayerModalOpen() {
    const modal = document.getElementById('playerModal');
    return !!(modal && modal.classList.contains('show'));
}

// Kuch TV browsers/remote 'Unidentified' key bhejte hain — keyCode fallback
function normalizeRemoteKey(e) {
    let key = e.key || '';
    if (key === 'Unidentified' || key === '') {
        switch (e.keyCode) {
            case 4: case 461: key = 'GoBack'; break;
            case 23: key = 'Enter'; break;
            case 37: key = 'ArrowLeft'; break;
            case 38: key = 'ArrowUp'; break;
            case 39: key = 'ArrowRight'; break;
            case 40: key = 'ArrowDown'; break;
            case 179: key = 'MediaPlayPause'; break;
            case 227: key = 'Rewind'; break;
            case 228: key = 'FastForward'; break;
        }
    }
    return key;
}

document.addEventListener('keydown', (e) => {
    if (!isPlayerModalOpen()) return;

    const key = normalizeRemoteKey(e);
    const active = document.activeElement;
    const activeTag = active ? String(active.tagName || '').toLowerCase() : '';
    const isSliderFocused = active === volSlider;
    const isTypingTarget = !isSliderFocused && (activeTag === 'input' || activeTag === 'textarea' ||
        activeTag === 'select' || (active && active.isContentEditable));

    const isArrow = key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight';
    const isConfirm = key === 'Enter' || key === ' ' || key === 'Spacebar';
    const isBack = key === 'Escape' || key === 'GoBack' || key === 'BrowserBack';
    const isRemoteKey = isArrow || isConfirm || isBack || key.indexOf('Media') === 0 ||
        key === 'FastForward' || key === 'Rewind' || key.indexOf('AudioVolume') === 0;

    if (isRemoteKey) {
        isDpadNavigationActive = true;
        lastDpadInteractionAt = Date.now();
    }

    if (isTypingTarget) return;
    if (isConfirm && e.repeat) return; // OK dabaye rakho → rapid-toggle nahi

    // Hardware volume keys (remote) hamesha kaam karte hain
    if (key === 'AudioVolumeUp' || key === 'AudioVolumeDown' || key === 'AudioVolumeMute') {
        e.preventDefault();
        if (controls && controls.classList.contains('ui-hidden')) showControls(3000, true);
        if (key === 'AudioVolumeMute') toggleMute();
        else nudgeVolume(key === 'AudioVolumeUp' ? 0.05 : -0.05);
        return;
    }

    // Popup menu khula hai → menu ke andar navigate karo, Back se band
    if (anyMenuOpen()) {
        if (isBack) {
            e.preventDefault();
            closeAllMenus();
            showControls(3000, true);
        } else if (isArrow || isConfirm) {
            resetDpadHideTimer(8000);
        }
        return;
    }

    const controlsHidden = !controls || controls.classList.contains('ui-hidden');

    // Back key: pehle controls chhupao, dobara dabao to player band
    if (isBack) {
        e.preventDefault();
        if (controlsHidden) closePlayer();
        else hideControls();
        return;
    }

    // ── Controls HIDDEN hain: pehla remote key UI dikhata hai aur focus
    //    CENTER PLAY/PAUSE par rakhta hai (FIX 1 ka core) ──
    if (controlsHidden) {
        if (isArrow || isConfirm) {
            e.preventDefault();
            showControls(5000, true);
            resetDpadHideTimer(6000);
            focusCenterPlayButton();
            return;
        }
        switch (key) {
            case 'MediaPlayPause': case 'MediaPlay': case 'MediaPause': case 'k': case 'K':
                e.preventDefault(); togglePlayPause(); return;
            case 'MediaStop':
                e.preventDefault(); video.pause(); return;
            case 'FastForward': e.preventDefault(); seekBy(30); return;
            case 'Rewind': e.preventDefault(); seekBy(-30); return;
            case 'MediaTrackNext': e.preventDefault(); seekBy(10); return;
            case 'MediaTrackPrevious': e.preventDefault(); seekBy(-10); return;
            case 'm': case 'M': e.preventDefault(); toggleMute(); return;
            case 'f': case 'F': e.preventDefault(); toggleOverlay(!isOverlay); return;
        }
        return;
    }

    // ── Controls VISIBLE hain ──
    resetDpadHideTimer(6000);

    const activeIsVisibleControl = !!(
        active && active !== document.body && active !== wrapper && active !== video &&
        wrapper && wrapper.contains(active) && isElementReallyVisible(active)
    );

    // Focus kisi visible control par hai: browser handle kare —
    // Enter = click, arrows = spatial navigation (TV) / native range keys.
    if (activeIsVisibleControl && (isArrow || isConfirm)) return;

    // Focus koi specific control nahi (wrapper sink / body / video) →
    // global shortcuts
    if (isConfirm) {
        e.preventDefault();
        togglePlayPause();
        return;
    }
    switch (key) {
        case 'k': case 'K': e.preventDefault(); togglePlayPause(); return;
        case 'm': case 'M': e.preventDefault(); toggleMute(); return;
        case 'f': case 'F': e.preventDefault(); toggleOverlay(!isOverlay); return;
        case 'ArrowLeft': e.preventDefault(); seekBy(-10); return;
        case 'ArrowRight': e.preventDefault(); seekBy(10); return;
        case 'ArrowUp': e.preventDefault(); nudgeVolume(0.05); return;
        case 'ArrowDown': e.preventDefault(); nudgeVolume(-0.05); return;
        case 'MediaPlayPause': case 'MediaPlay': case 'MediaPause':
            e.preventDefault(); togglePlayPause(); return;
        case 'MediaStop': e.preventDefault(); video.pause(); return;
        case 'FastForward': e.preventDefault(); seekBy(30); return;
        case 'Rewind': e.preventDefault(); seekBy(-30); return;
        case 'MediaTrackNext': e.preventDefault(); seekBy(10); return;
        case 'MediaTrackPrevious': e.preventDefault(); seekBy(-10); return;
    }
});

// ============================================================================
// INIT
// ============================================================================
function initPlayerTVEnhancements() {
    if (wrapper) wrapper.setAttribute('tabindex', '-1');
    setupVolumeControls();
    setupMuteButtonTV();
    setupProgressControls();
    updateVolumeBoostUI();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPlayerTVEnhancements);
} else {
    initPlayerTVEnhancements();
}