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
let waitingSyncTimer = null;
let skeletonFallbackTimer = null;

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

// Skeleton control functions
function showSkeleton() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SHOWSKELETON_CALL_01");
    if (playerSkeleton) {
        playerSkeleton.classList.remove('hidden');
        isSkeletonVisible = true;
        skeletonHidden = false;
        // Immediately hide all controls (bottom bar, center play, title, close)
        hideControls(true);
    }
}

function clearWaitingSyncTimer() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CLEARWAITINGSYNCTIMER_CALL_01");
    if (waitingSyncTimer) {
        clearTimeout(waitingSyncTimer);
        waitingSyncTimer = null;
    }
}

function clearSkeletonFallbackTimer() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CLEARSKELETONFALLBACKTIMER_CALL_01");
    if (skeletonFallbackTimer) {
        clearTimeout(skeletonFallbackTimer);
        skeletonFallbackTimer = null;
    }
}

function hideSkeleton() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_HIDESKELETON_CALL_01");
    clearSkeletonFallbackTimer();
    if (!skeletonHidden && isSkeletonVisible) {
        if (playerSkeleton) playerSkeleton.classList.add('hidden');
        isSkeletonVisible = false;
        skeletonHidden = true;
        // Do NOT show controls automatically.
        // They will only appear when the user clicks/taps.
    }
}

// Native-media playback resilience: keep a real, contiguous playable reserve.
// Never seek forward to hide a stall. A native video element cannot be forced
// to retain an arbitrary number of seconds; bounded waits respect its limits.
const playbackGuard = {
    epoch: 0, open: false, pending: false, reloading: false, stalls: 0,
    retries: 0, lastTime: 0, lastMovement: 0, lastStable: 0,
    wantsPlay: false
};

// Observational diagnostics only: never seek, pause, reload or modify a
// media element from these helpers. A frame-counter anomaly is a rendering
// symptom, not proof of a visually black frame or a network stall.
let playbackTelemetry;
function resetPlaybackTelemetry() {
    playbackTelemetry = {
        startedAt: performance.now(), hasPlayed: false, frames: null,
        videoWaitAt: null, overlay: null, driftAdjusting: false,
        lastByCode: new Map()
    };
}
resetPlaybackTelemetry();

function playerDiag(code, level = 'info', fields = {}, cooldownMs = 0, error = undefined) {
    try {
        if (!playbackGuard.open) return;
        const now = performance.now(), previous = playbackTelemetry.lastByCode.get(code);
        if (cooldownMs && previous !== undefined && now - previous < cooldownMs) return;
        playbackTelemetry.lastByCode.set(code, now);
        const details = { position_seconds: video.currentTime, ready_state: video.readyState, ...fields };
        if (error !== undefined && level === 'warning') globalThis.BoltDiag?.warning(code, error, details);
        else if (error !== undefined && level === 'error') globalThis.BoltDiag?.failure(code, error, details);
        else globalThis.BoltDiag?.event(code, level, details);
    } catch (_) { /* diagnostics must not interrupt playback */ }
}

function observePlaybackFrameQuality() {
    try {
        if (!playbackGuard.open || playbackGuard.pending || playbackGuard.reloading ||
            !playbackTelemetry.hasPlayed || video.paused || video.seeking || video.ended ||
            document.hidden || video.readyState < 3) {
            playbackTelemetry.frames = null;
            return;
        }
        const quality = typeof video.getVideoPlaybackQuality === 'function'
            ? video.getVideoPlaybackQuality() : null;
        const total = quality?.totalVideoFrames ?? video.webkitDecodedFrameCount;
        const dropped = quality?.droppedVideoFrames ?? video.webkitDroppedFrameCount;
        if (!Number.isFinite(total) || !Number.isFinite(dropped) || total <= 0 || dropped < 0) {
            playbackTelemetry.frames = null;
            return;
        }
        const now = performance.now(), at = video.currentTime;
        const previous = playbackTelemetry.frames;
        playbackTelemetry.frames = { now, at, total, dropped };
        if (!previous) return;
        const elapsed = now - previous.now, advance = at - previous.at;
        const newTotal = total - previous.total, newDropped = dropped - previous.dropped;
        // Ignore counter resets, seeks, paused clocks and throttled/background samples.
        if (elapsed < 250 || elapsed > 2000 || advance <= 0.05 ||
            advance > elapsed / 1000 * Math.max(1, video.playbackRate) + 0.5 ||
            newTotal < 0 || newDropped < 0) return;
        if (newDropped > 0) {
            playerDiag('BOLT_PLAYBACK_RENDER_FRAME_DROPS', 'warning', {
                duration_ms: elapsed, total_frames: newTotal, dropped_frames: newDropped
            }, 15000);
        } else if (newTotal === 0 && elapsed >= 400 && advance >= 0.4) {
            // Some low-frame-rate media can naturally produce this symptom.
            playerDiag('BOLT_PLAYBACK_RENDER_FRAME_GAP', 'warning', {
                duration_ms: elapsed, total_frames: 0, dropped_frames: 0
            }, 15000);
        }
    } catch (_) { playbackTelemetry.frames = null; }
}

function observeVideoWaitStart() {
    if (playbackGuard.open && playbackTelemetry.hasPlayed && !document.hidden &&
        !playbackGuard.pending && !playbackGuard.reloading && !video.paused &&
        !video.seeking && !video.ended && playbackTelemetry.videoWaitAt === null) {
        playbackTelemetry.videoWaitAt = performance.now();
    }
}

function observeVideoWaitEnd() {
    const started = playbackTelemetry.videoWaitAt;
    playbackTelemetry.videoWaitAt = null;
    if (started === null || document.hidden || video.seeking || playbackGuard.pending || playbackGuard.reloading) return;
    const elapsed = performance.now() - started;
    if (elapsed >= 50) {
        playerDiag(elapsed < 500 ? 'BOLT_PLAYBACK_SHORT_VIDEO_WAIT' : 'BOLT_PLAYBACK_VIDEO_WAIT_RECOVERED',
            'warning', { duration_ms: elapsed, buffer_seconds: playableReserve() }, 5000);
    }
}

function observeSyncOverlay(isSyncing) {
    // The existing UI actually dims video.opacity and shows the skeleton.
    // Record brief in-playback transitions separately from media frame drops.
    if (!playbackGuard.open) return;
    if (isSyncing) {
        if (!playbackTelemetry.overlay) {
            playbackTelemetry.overlay = {
                startedAt: performance.now(),
                duringPlayback: playbackTelemetry.hasPlayed && !document.hidden &&
                    !video.seeking && !video.ended && (!video.paused || playbackGuard.wantsPlay)
            };
        }
    } else {
        const overlay = playbackTelemetry.overlay;
        playbackTelemetry.overlay = null;
        if (!overlay?.duringPlayback || document.hidden) return;
        const elapsed = performance.now() - overlay.startedAt;
        if (elapsed < 500) {
            playerDiag('BOLT_PLAYBACK_SHORT_SYNC_OVERLAY', 'warning', { duration_ms: elapsed }, 5000);
        } else {
            playerDiag('BOLT_PLAYBACK_SYNC_OVERLAY_COMPLETED', 'info', { duration_ms: elapsed }, 5000);
        }
    }
}

function cancelPlaybackGuard(reset = false) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CANCELPLAYBACKGUARD_CALL_01");
    playbackGuard.epoch++;
    playbackGuard.pending = false;
    playbackGuard.reloading = false;
    playbackGuard.wantsPlay = false;
    clearWaitingSyncTimer();
    playbackTelemetry.frames = null;
    playbackTelemetry.videoWaitAt = null;
    playbackTelemetry.driftAdjusting = false;
    if (reset) {
        playbackGuard.stalls = 0;
        playbackGuard.retries = 0;
        playbackGuard.lastTime = 0;
        playbackGuard.lastMovement = performance.now();
        playbackGuard.lastStable = 0;
    }
}

function playerGuardActive(epoch) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PLAYERGUARDACTIVE_CALL_01");
    return epoch === playbackGuard.epoch && playbackGuard.open && !!video.getAttribute('src');
}

function contiguousBufferedAhead(media, at = media.currentTime) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CONTIGUOUSBUFFEREDAHEAD_CALL_01");
    if (!Number.isFinite(at) || !media.buffered) return 0;
    for (let i = 0; i < media.buffered.length; i++) {
        const start = media.buffered.start(i), end = media.buffered.end(i);
        // Do not count the next disconnected segment as playable data.
        if (at >= start - 0.02 && at < end) return Math.max(0, end - Math.max(start, at));
    }
    return 0;
}

function playableReserve() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PLAYABLERESERVE_CALL_01");
    const at = video.currentTime;
    const videoAhead = contiguousBufferedAhead(video, at);
    if (!isExternalAudioActive()) return videoAhead;
    return Math.min(videoAhead, contiguousBufferedAhead(externalAudio, at));
}

function allMediaReady() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ALLMEDIAREADY_CALL_01");
    return !video.error && !video.seeking && video.readyState >= 3 &&
        (!isExternalAudioActive() || (!externalAudio.error && !externalAudio.seeking && externalAudio.readyState >= 3));
}

function sleepPlayback(ms) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SLEEPPLAYBACK_CALL_01"); return new Promise(resolve => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SLEEPPLAYBACK_CALLBACK_CALL_01"), setTimeout(resolve, ms))); }

async function waitForPlayableReserve(epoch, targetSeconds, maxWaitMs) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_WAITFORPLAYABLERESERVE_CALL_01");
    const started = performance.now();
    globalThis.BoltDiag?.event("BOLT_PLAYBACK_RESERVE_CHECK", "debug", {
        buffer_seconds: playableReserve(), position_seconds: video.currentTime
    });
    const rate = Math.max(1, video.playbackRate || 1);
    while (playerGuardActive(epoch)) {
        const remaining = Number.isFinite(video.duration) ?
            Math.max(0, video.duration - video.currentTime) : Infinity;
        const target = Math.min(remaining, targetSeconds * rate);
        const ahead = playableReserve();
        if (allMediaReady() && (ahead >= target || remaining <= 0.15)) return true;
        if (performance.now() - started >= maxWaitMs) {
            globalThis.BoltDiag?.event("BOLT_PLAYBACK_RESERVE_LIMIT", "debug", {
                buffer_seconds: ahead, ready_state: video.readyState, duration_ms: performance.now() - started
            });
            // Some native browsers cap preloading while paused. Never wait
            // forever for a target the browser cannot reach.
            return allMediaReady() && (ahead >= Math.min(remaining, 0.75 * rate) ||
                video.readyState >= 4 && (!isExternalAudioActive() || externalAudio.readyState >= 4));
        }
        if (video.error || (isExternalAudioActive() && externalAudio.error)) return false;
        await sleepPlayback(150);
    }
    return false;
}

function waitMediaEvent(media, event, timeoutMs, epoch) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_WAITMEDIAEVENT_CALL_01");
    return new Promise(resolve => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_WAITMEDIAEVENT_CALLBACK_CALL_01");
        let timer;
        const finish = ok => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_WAITMEDIAEVENT_CALLBACK_FINISH_CALL_01");
            clearTimeout(timer);
            media.removeEventListener(event, success);
            media.removeEventListener('error', failure);
            resolve(ok && playerGuardActive(epoch));
        };
        const success = () => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_WAITMEDIAEVENT_CALLBACK_SUCCESS_CALL_01"), finish(true));
        const failure = () => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_WAITMEDIAEVENT_CALLBACK_FAILURE_CALL_01"), finish(false));
        media.addEventListener(event, success, { once: true });
        media.addEventListener('error', failure, { once: true });
        timer = setTimeout(failure, timeoutMs);
    });
}

async function reloadMediaAtPosition(media, position, epoch) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_RELOADMEDIAATPOSITION_CALL_01");
    if (!playerGuardActive(epoch)) return false;
    // Reopen the exact source and exact timestamp, never skip a frame range.
    const src = media.getAttribute('src');
    if (!src || !src.includes('/stream_drive/')) return false;
    const rate = media.playbackRate, muted = media.muted;
    const metadata = waitMediaEvent(media, 'loadedmetadata', 12000, epoch);
    media.load();
    if (!(await metadata) || !playerGuardActive(epoch)) return false;
    media.playbackRate = rate;
    media.muted = muted;
    if (position > 0 && Number.isFinite(position)) {
        const end = Number.isFinite(media.duration) ? media.duration : position;
        const seeked = waitMediaEvent(media, 'seeked', 8000, epoch);
        media.currentTime = Math.min(position, end);
        if (media.seeking && !(await seeked)) return false;
        // A no-op seek may not dispatch seeked; its bounded listener is safe.
    }
    return playerGuardActive(epoch);
}

async function playVideoBounded(epoch) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PLAYVIDEOBOUNDED_CALL_01");
    let timer;
    try {
        await Promise.race([
            video.play(),
            new Promise((_, reject) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PLAYVIDEOBOUNDED_CALLBACK_CALL_01"); timer = setTimeout(() => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PLAYVIDEOBOUNDED_CALLBACK_SETTIMEOUT_CALL_01"), reject(new Error('Playback start timeout'))), 15000); })
        ]);
    } catch (error) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_PLAYVIDEOBOUNDED_EXC_01", error);
        if (playerGuardActive(epoch)) video.pause();
        throw error;
    } finally { clearTimeout(timer); }
}

async function playWithReserve(targetSeconds = 12, waitMs = 7000) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PLAYWITHRESERVE_CALL_01");
    const epoch = ++playbackGuard.epoch;
    playbackGuard.pending = true;
    playbackGuard.wantsPlay = true;
    if (playableReserve() < targetSeconds) setPlayerSyncing(true);
    video.preload = 'auto';
    externalAudio.preload = 'auto';
    try {
        if (isExternalAudioActive() && Math.abs(externalAudio.currentTime - video.currentTime) > 0.05) {
            externalAudio.currentTime = video.currentTime;
        }
        await waitForPlayableReserve(epoch, targetSeconds, waitMs);
        if (!playerGuardActive(epoch) || !playbackGuard.wantsPlay) return false;
        if (video.getAttribute('data-drive-id') && (video.error?.code === 2 || isExternalAudioActive() && externalAudio.error?.code === 2)) {
            playbackGuard.pending = false;
            return recoverPlayback('startup network error');
        }
        await playVideoBounded(epoch);
        if (!playerGuardActive(epoch) || !playbackGuard.wantsPlay) return false;
        return true;
    } finally {
        if (epoch === playbackGuard.epoch) {
            playbackGuard.pending = false;
            if (audioSyncComplete || !isExternalAudioActive()) setPlayerSyncing(false);
        }
    }
}

async function recoverPlayback(reason) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_RECOVERPLAYBACK_CALL_01");
    if (playbackGuard.pending || video.ended || video.seeking ||
        (!playbackGuard.wantsPlay && video.paused) || !video.getAttribute('data-drive-id')) return false;
    const epoch = ++playbackGuard.epoch;
    playbackGuard.pending = true;
    playbackGuard.wantsPlay = true;
    playbackGuard.stalls++;
    globalThis.BoltDiag?.event("BOLT_PLAYBACK_STALL_DETECTED", "warning", {
        stall_count: playbackGuard.stalls, position_seconds: video.currentTime,
        buffer_seconds: playableReserve(), ready_state: video.readyState
    });
    playbackGuard.lastStable = 0;
    const position = video.currentTime;
    video.pause(); // Already stalled: rebuild reserve rather than resume into another stall.
    if (isExternalAudioActive()) externalAudio.pause();
    setPlayerSyncing(true);
    try {
        const target = Math.min(24, 8 + playbackGuard.stalls * 4);
        // If the clock repeatedly freezes despite ready media, reset the native
        // decoder at the original timestamp, using the same bounded retry budget.
        if (reason === 'watchdog frozen' && playbackGuard.stalls > 1 && playbackGuard.retries < 3) {
            playbackGuard.retries++;
            playbackGuard.reloading = true;
            try { await reloadMediaAtPosition(video, position, epoch); }
            finally { if (epoch === playbackGuard.epoch) playbackGuard.reloading = false; }
        }
        let ready = await waitForPlayableReserve(epoch, target, 8500);
        while (!ready && playerGuardActive(epoch) && playbackGuard.wantsPlay && playbackGuard.retries < 3) {
            // Only reopen an affected source after a genuine underrun or network error.
            // A healthy but small native buffer must not be thrown away.
            const videoBad = video.error?.code === 2 || video.readyState < 3 && contiguousBufferedAhead(video, position) < 0.25;
            const audioBad = isExternalAudioActive() && (externalAudio.error?.code === 2 ||
                externalAudio.readyState < 3 && contiguousBufferedAhead(externalAudio, position) < 0.25);
            if (!videoBad && !audioBad) break;
            if ((video.error && video.error.code !== 2) ||
                (isExternalAudioActive() && externalAudio.error && externalAudio.error.code !== 2)) break;
            playbackGuard.retries++;
            globalThis.BoltDiag?.event("BOLT_PLAYBACK_RECONNECT_ATTEMPT", "warning", {
                attempt: playbackGuard.retries, position_seconds: position, buffer_seconds: playableReserve()
            });
            await sleepPlayback(350 * playbackGuard.retries);
            if (!playerGuardActive(epoch) || !playbackGuard.wantsPlay) return false;
            playbackGuard.reloading = true;
            try {
                if (videoBad && !(await reloadMediaAtPosition(video, position, epoch))) continue;
                if (audioBad && !(await reloadMediaAtPosition(externalAudio, position, epoch))) continue;
            } finally {
                if (epoch === playbackGuard.epoch) playbackGuard.reloading = false;
            }
            ready = await waitForPlayableReserve(epoch, target, 8500);
        }
        if (!playerGuardActive(epoch) || !playbackGuard.wantsPlay) return false;
        if (!ready && !allMediaReady()) {
            playbackGuard.wantsPlay = false;
            globalThis.BoltDiag?.event("BOLT_PLAYBACK_RECOVERY_EXHAUSTED", "error", {
                attempt: playbackGuard.retries, position_seconds: position, buffer_seconds: playableReserve()
            });
            showToast('Playback connection unavailable. Press play to retry.', 'warning');
            return false;
        }
        // Preserve the video position; only align external audio with it.
        if (isExternalAudioActive()) snapSync();
        await playVideoBounded(epoch);
        if (!playerGuardActive(epoch) || !playbackGuard.wantsPlay) return false;
        if (isExternalAudioActive()) await playExternalAudioOnce(audioSelectionToken);
        playbackGuard.lastMovement = performance.now();
        globalThis.BoltDiag?.event("BOLT_PLAYBACK_RECOVERED", "info", {
            stall_count: playbackGuard.stalls, position_seconds: video.currentTime, buffer_seconds: playableReserve()
        });
        return true;
    } catch (err) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_RECOVERPLAYBACK_EXC_01", err);
        if (playerGuardActive(epoch)) {
            playbackGuard.wantsPlay = false;
            globalThis.BoltDiag?.failure("BOLT_PLAYBACK_RECOVERY_FAILED", err, {
                attempt: playbackGuard.retries, position_seconds: position
            });
            (globalThis.BoltDiag?.event("BOLT_JS_PLAYER_PLAYER_RECOVERPLAYBACK_ERR_01", "warning"), console.warn('Playback recovery failed:', reason, err));
            showToast('Playback could not recover. Press play to retry.', 'warning');
        }
        return false;
    } finally {
        if (epoch === playbackGuard.epoch) {
            playbackGuard.pending = false;
            playbackGuard.reloading = false;
            setPlayerSyncing(false);
            if (video.paused) showControls();
        }
    }
}

// Only monitor actual playback. Never pause a healthy video simply because the
// reserve is small; that would manufacture a new stall.
setInterval(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SETINTERVAL_CALL_01");
    observePlaybackFrameQuality();
    if (!playerGuardActive(playbackGuard.epoch) || playbackGuard.pending ||
        video.paused || video.seeking || video.ended || document.hidden) return;
    const now = performance.now(), at = video.currentTime;
    if (Math.abs(at - playbackGuard.lastTime) > 0.025) {
        playbackGuard.lastTime = at;
        playbackGuard.lastMovement = now;
        if (!playbackGuard.lastStable) playbackGuard.lastStable = now;
        if (now - playbackGuard.lastStable > 30000) {
            playbackGuard.retries = 0; playbackGuard.stalls = 0;
        }
    } else if (now - playbackGuard.lastMovement > 3000 &&
        (!Number.isFinite(video.duration) || video.duration - at > 0.25)) {
        playbackGuard.lastStable = 0;
        recoverPlayback(video.readyState < 3 ? 'watchdog' : 'watchdog frozen');
    }
    if (isExternalAudioActive() && !externalAudio.seeking && audioSyncComplete) {
        if (externalAudio.readyState < 3 && contiguousBufferedAhead(externalAudio, at) < 0.25) {
            playerDiag('BOLT_PLAYBACK_EXTERNAL_AUDIO_UNDERRUN', 'warning', {
                ready_state: externalAudio.readyState, buffer_seconds: contiguousBufferedAhead(externalAudio, at)
            }, 5000);
            playbackGuard.lastStable = 0;
            recoverPlayback('audio underrun');
        } else {
            if (externalAudio.paused) playExternalAudioOnce(audioSelectionToken);
            const drift = externalAudio.currentTime - at;
            if (Math.abs(drift) > 0.45) {
                playerDiag("BOLT_PLAYBACK_AV_HARD_RESYNC", "warning", { drift_ms: drift * 1000 }, 5000);
                globalThis.BoltDiag?.event("BOLT_PLAYBACK_AUDIO_RESYNC", "debug", { position_seconds: at });
                playbackTelemetry.driftAdjusting = false;
                snapSync();
            } else {
                const adjusting = Math.abs(drift) > 0.08;
                if (adjusting !== playbackTelemetry.driftAdjusting) {
                    playerDiag(adjusting ? "BOLT_PLAYBACK_AV_RATE_CORRECTION" : "BOLT_PLAYBACK_AV_DRIFT_ALIGNED",
                        "info", { drift_ms: drift * 1000 }, 10000);
                    playbackTelemetry.driftAdjusting = adjusting;
                }
                externalAudio.playbackRate = video.playbackRate * (adjusting ? 1 - Math.sign(drift) * 0.025 : 1);
            }
        }
    }
}, 500);

function loadExternalAudioTracks(driveId) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_CALL_01");
    const requestToken = audioSelectionToken;
    const lookupStarted = performance.now();
    const stillCurrent = () => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_STILLCURRENT_CALL_01"), requestToken === audioSelectionToken && video.getAttribute('data-drive-id') === String(driveId));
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
            .then(res => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_THEN_CALL_01"), res.json()))
            .then(tracks => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_THEN_CALL_02");
                if (!stillCurrent()) return;
                if (Array.isArray(tracks)) {
                    tracks.forEach(track => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_THEN_FOREACH_CALL_01");
                        let shortCode = 'TRK';
                        const match = track.name.match(/audio-track-([a-z0-9]+)/i);
                        if (match) shortCode = match[1].toUpperCase().substring(0, 3);
                        let existing = availableAudioTracks.find(t => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_THEN_FOREACH_FIND_CALL_01"), t.label === shortCode));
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
                playerDiag('BOLT_PLAYBACK_EXTERNAL_AUDIO_TRACKS_LOADED', 'info', {
                    track_count: availableAudioTracks.length - 1, duration_ms: performance.now() - lookupStarted
                });
                let trackToSelect = availableAudioTracks[0];
                let elementToSelect = null;
                if (window.preferredAudioLabel) {
                    const wanted = String(window.preferredAudioLabel).trim().toUpperCase();
                    const foundTrack = availableAudioTracks.find(t => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_THEN_FIND_CALL_01"), String(t.label).trim().toUpperCase() === wanted));
                    if (foundTrack) {
                        trackToSelect = foundTrack;
                    }
                }
                menu.innerHTML = '';
                availableAudioTracks.forEach((trackObj) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_THEN_FOREACH_CALL_02");
                    const div = document.createElement('div');
                    div.className = 'menu-opt';
                    div.innerText = trackObj.label;
                    if (trackObj.label === trackToSelect.label) {
                        div.classList.add('selected');
                        elementToSelect = div;
                    }
                    div.onclick = () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_THEN_FOREACH_ONCLICK_CALL_01");
                        selectAudioTrack(trackObj, div);
                        toggleMenu('audioMenu');
                    };
                    menu.appendChild(div);
                });
                if (audioBtn) {
                    audioBtn.onclick = (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_THEN_ONCLICK_CALL_01"); e.preventDefault(); e.stopPropagation(); cycleAudio(); };
                }
                selectAudioTrack(trackToSelect, elementToSelect);
            })
            .catch(err => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_CATCH_CALL_01");globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_CATCH_REJECT_01", err);
                if (!stillCurrent()) return;
                playerDiag('BOLT_PLAYBACK_EXTERNAL_AUDIO_TRACK_LOOKUP_FAILED', 'warning',
                    { duration_ms: performance.now() - lookupStarted }, 5000, err);
                console.error("Audio Load Error:", err);
                if (audioBtn) {
                    audioBtn.innerHTML = '<span class="btn-text">D</span>';
                    audioBtn.onclick = (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_CATCH_ONCLICK_CALL_01"); e.preventDefault(); e.stopPropagation(); cycleAudio(); };
                }
                menu.innerHTML = '';
                const div = document.createElement('div');
                div.className = 'menu-opt selected';
                div.innerText = 'D';
                div.onclick = () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_CATCH_ONCLICK_CALL_02");
                    selectAudioTrack(availableAudioTracks[0], div);
                    toggleMenu('audioMenu');
                };
                menu.appendChild(div);
                selectAudioTrack(availableAudioTracks[0], null);
            });
    } catch (err) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_EXC_01", err);
        playerDiag('BOLT_PLAYBACK_EXTERNAL_AUDIO_TRACK_LOOKUP_FAILED', 'warning',
            { duration_ms: performance.now() - lookupStarted }, 5000, err);
        console.error("Audio Load Error:", err);
        if (audioBtn) {
            audioBtn.innerHTML = '<span class="btn-text">D</span>';
            audioBtn.onclick = (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_ONCLICK_CALL_01"); e.preventDefault(); e.stopPropagation(); cycleAudio(); };
        }
        menu.innerHTML = '';
        const div = document.createElement('div');
        div.className = 'menu-opt selected';
        div.innerText = 'D';
        div.onclick = () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXTERNALAUDIOTRACKS_ONCLICK_CALL_02");
            selectAudioTrack(availableAudioTracks[0], div);
            toggleMenu('audioMenu');
        };
        menu.appendChild(div);
        selectAudioTrack(availableAudioTracks[0], null);
    }
}

function isExternalAudioActive() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ISEXTERNALAUDIOACTIVE_CALL_01");
    return externalAudioActive &&
           externalAudioTrackKey !== null &&
           String(window.preferredAudioLabel || '').trim().toUpperCase() !== 'D' &&
           !!externalAudio.src;
}

function stopExternalAudio(resetSource = true) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_STOPEXTERNALAUDIO_CALL_01");
    playbackTelemetry.driftAdjusting = false;
    externalAudioActive = false;
    externalAudioTrackKey = null;
    try { externalAudio.pause(); } catch (e) {;globalThis.BoltDiag?.event("BOLT_JS_PLAYER_PLAYER_STOPEXTERNALAUDIO_EXC_01", "debug");}
    externalAudio.oncanplaythrough = null;
    externalAudio.onerror = null;
    externalAudio.onended = null;
    if (resetSource) {
        try { externalAudio.currentTime = 0; } catch (e) {;globalThis.BoltDiag?.event("BOLT_JS_PLAYER_PLAYER_STOPEXTERNALAUDIO_EXC_02", "debug");}
        externalAudio.removeAttribute('src');
        externalAudio.load();
    }
}

async function playExternalAudioOnce(selectionToken) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PLAYEXTERNALAUDIOONCE_CALL_01");
    if (selectionToken !== audioSelectionToken || !isExternalAudioActive() || video.paused) {
        return false;
    }

    const attemptStarted = performance.now();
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
        playerDiag('BOLT_PLAYBACK_EXTERNAL_AUDIO_PLAY_STARTED', 'info', {
            duration_ms: performance.now() - attemptStarted,
            drift_ms: (externalAudio.currentTime - video.currentTime) * 1000,
            ready_state: externalAudio.readyState
        }, 10000);
        return true;
    } catch (e) {
        if (selectionToken === audioSelectionToken && isExternalAudioActive()) {
            // A current AbortError is an interrupted play attempt, not a network
            // or decoder failure. Send the sanitized exception type in either case.
            playerDiag(e?.name === 'AbortError' ? 'BOLT_PLAYBACK_EXTERNAL_AUDIO_PLAY_INTERRUPTED' :
                'BOLT_PLAYBACK_EXTERNAL_AUDIO_PLAY_FAILED', 'warning', {
                duration_ms: performance.now() - attemptStarted,
                drift_ms: (externalAudio.currentTime - video.currentTime) * 1000,
                ready_state: externalAudio.readyState, media_error_code: externalAudio.error?.code
            }, 5000, e);
            console.warn('External audio play failed:', e);
        } else {
            globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PLAYEXTERNALAUDIOONCE_STALE");
        }
        return false;
    }
}

async function selectAudioTrack(trackObj, element) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SELECTAUDIOTRACK_CALL_01");
    cancelPlaybackGuard();
    const trackGuardEpoch = playbackGuard.epoch;
    const selectionToken = ++audioSelectionToken;
    const selectedLabel = String(trackObj?.label || 'D').trim().toUpperCase();
    const selectedTrackKey = trackObj?.driveId ? String(trackObj.driveId) : null;
    const selectionStarted = performance.now();

    window.preferredAudioLabel = trackObj?.label || 'D';
    externalAudioActive = false;
    externalAudioTrackKey = null;

    if (element) {
        document.querySelectorAll('#audioMenu .menu-opt').forEach(opt => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SELECTAUDIOTRACK_FOREACH_CALL_01"), opt.classList.remove('selected')));
        element.classList.add('selected');
    }
    const audioBtn = document.getElementById('audioMenu')?.previousElementSibling;
    if (audioBtn) audioBtn.innerHTML = `<span class="btn-text">${trackObj?.label || 'D'}</span>`;

    audioSyncComplete = false;
    setPlayerSyncing(true);
    hideControls(true);
    video.pause();
    stopExternalAudio(true);

    // D/native audio is a hard exclusive mode: no external source, no external
    // playback flag, and native video audio is unmuted.
    if (selectedLabel === 'D' || !trackObj?.driveId) {
        playerDiag('BOLT_PLAYBACK_NATIVE_AUDIO_SELECTED', 'info');
        video.muted = false;
        audioSyncComplete = true;
        setPlayerSyncing(false);
        hideSkeleton();
        if (selectionToken !== audioSelectionToken) return;
        try {
            if (!(await playWithReserve())) return;
        } catch (e) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_SELECTAUDIOTRACK_EXC_01", e); hideSkeleton(); showControls(); return; }
        if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
        showControls(3000);
        return;
    }

    playbackGuard.pending = true;
    playbackGuard.wantsPlay = true;
    const audioSrc = `/stream_drive/${trackObj.driveId}`;
    externalAudioTrackKey = selectedTrackKey;
    externalAudioActive = true;
    externalAudio.preload = 'auto';
    externalAudio.src = audioSrc;
    playerDiag('BOLT_PLAYBACK_EXTERNAL_AUDIO_LOADING', 'info', { ready_state: externalAudio.readyState });
    externalAudio.load();
    video.muted = true;

    const audioReady = new Promise((resolve, reject) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SELECTAUDIOTRACK_CALLBACK_CALL_01");
        if (externalAudio.readyState >= 3) { resolve(); return; }
        let timeout;
        const onReady = () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SELECTAUDIOTRACK_CALLBACK_ONREADY_CALL_01");
            clearTimeout(timeout);
            externalAudio.removeEventListener('canplay', onReady);
            externalAudio.removeEventListener('error', onError);
            resolve();
        };
        const onError = (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SELECTAUDIOTRACK_CALLBACK_ONERROR_CALL_01");
            clearTimeout(timeout);
            externalAudio.removeEventListener('canplay', onReady);
            externalAudio.removeEventListener('error', onError);
            reject(e);
        };
        externalAudio.addEventListener('canplay', onReady);
        externalAudio.addEventListener('error', onError);
        timeout = setTimeout(() => {
            globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SELECTAUDIOTRACK_CALLBACK_SETTIMEOUT_CALL_01");
            if (selectionToken === audioSelectionToken && isExternalAudioActive()) {
                playerDiag('BOLT_PLAYBACK_EXTERNAL_AUDIO_STARTUP_TIMEOUT', 'warning', {
                    duration_ms: performance.now() - selectionStarted, ready_state: externalAudio.readyState
                });
            }
            onError(new Error('Audio startup timeout'));
        }, 15000);
    });

    const videoReady = new Promise((resolve) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SELECTAUDIOTRACK_CALLBACK_CALL_02");
        if (video.readyState >= 3) { resolve(); return; }
        const onCanPlay = () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SELECTAUDIOTRACK_CALLBACK_ONCANPLAY_CALL_01");
            video.removeEventListener('canplay', onCanPlay);
            resolve();
        };
        video.addEventListener('canplay', onCanPlay);
        setTimeout(resolve, 3000);
    });

    try {
        await Promise.all([audioReady, videoReady]);
        if (selectionToken !== audioSelectionToken || trackGuardEpoch !== playbackGuard.epoch || !playbackGuard.wantsPlay || !isExternalAudioActive()) return;
        playerDiag('BOLT_PLAYBACK_EXTERNAL_AUDIO_READY', 'info', {
            duration_ms: performance.now() - selectionStarted, ready_state: externalAudio.readyState
        });

        externalAudio.currentTime = video.currentTime;
        externalAudio.playbackRate = video.playbackRate;

        // Start video first while muted. Only after video playback succeeds do we
        // start the single external audio element.
        try {
            if (!(await playWithReserve())) return;
        } catch (playErr) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_SELECTAUDIOTRACK_EXC_02", playErr);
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
        playerDiag('BOLT_PLAYBACK_AV_SYNC_COMPLETE', 'info', {
            duration_ms: performance.now() - selectionStarted,
            drift_ms: (externalAudio.currentTime - video.currentTime) * 1000,
            ready_state: externalAudio.readyState
        });
        setPlayerSyncing(false);
        hideSkeleton();
        showToast("Audio Synced Successfully", "success");
        if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
        showControls(3000);
    } catch (err) {
        if (selectionToken !== audioSelectionToken || !playbackGuard.wantsPlay) return;
        playbackGuard.pending = false;
        playerDiag('BOLT_PLAYBACK_AV_SYNC_FAILED_FALLBACK_NATIVE', 'warning', {
            duration_ms: performance.now() - selectionStarted,
            drift_ms: (externalAudio.currentTime - video.currentTime) * 1000,
            ready_state: externalAudio.readyState, media_error_code: externalAudio.error?.code
        }, 5000, err);
        console.error('Audio sync failed:', err);
        stopExternalAudio(true);
        video.muted = false;
        audioSyncComplete = true;
        setPlayerSyncing(false);
        hideSkeleton();
        showToast("Audio track failed. Using default.", "danger");
        await playWithReserve().catch(() => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SELECTAUDIOTRACK_CATCH_CALL_01"), globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_SELECTAUDIOTRACK_CATCH_REJECT_01"), false));
        if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
        showControls(3000);
    }
}

function cycleAudio() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CYCLEAUDIO_CALL_01");
    if (availableAudioTracks.length <= 1) {
        showToast("No other audio tracks", "info");
        return;
    }
    const currentTrackIdx = availableAudioTracks.findIndex(t => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CYCLEAUDIO_FINDINDEX_CALL_01"), String(t.label).trim().toUpperCase() === String(window.preferredAudioLabel || '').trim().toUpperCase()));
    if (currentTrackIdx !== -1) {
        currentAudioIdx = currentTrackIdx;
    }
    currentAudioIdx = (currentAudioIdx + 1) % availableAudioTracks.length;
    const track = availableAudioTracks[currentAudioIdx];
    const menuItems = document.querySelectorAll('#audioMenu .menu-opt');
    let targetEl = null;
    menuItems.forEach(el => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CYCLEAUDIO_FOREACH_CALL_01");
        if (el.innerText === track.label) targetEl = el;
    });
    selectAudioTrack(track, targetEl);
}

function setPlayerSyncing(isSyncing) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SETPLAYERSYNCING_CALL_01");
    observeSyncOverlay(isSyncing);
    const bufferingIcon = document.getElementById('bufferingIcon');
    if (isSyncing) {
        if (bufferingIcon) bufferingIcon.style.display = 'block';
        showSkeleton(); // Shows the skeleton loader during seeking/buffering
        video.style.opacity = '0.5';
        hideControls(true);
    } else {
        clearWaitingSyncTimer();
        if (bufferingIcon) bufferingIcon.style.display = 'none';
        hideSkeleton(); // Hides the skeleton loader when playback resumes
        video.style.opacity = '1';
    }
}

function snapSync() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SNAPSYNC_CALL_01");
    if (isExternalAudioActive()) {
        externalAudio.currentTime = video.currentTime;
        externalAudio.playbackRate = video.playbackRate;
    }
}

function manualSnapSync() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_MANUALSNAPSYNC_CALL_01");
    if (!isExternalAudioActive()) {
        showToast("Using default audio (Sync not required)", "info");
        return;
    }
    playerDiag('BOLT_PLAYBACK_AV_MANUAL_SYNC', 'info', {
        drift_ms: (externalAudio.currentTime - video.currentTime) * 1000
    });
    setPlayerSyncing(true);
    video.wasPlayingBeforeSeek = !video.paused || playbackGuard.wantsPlay;
    cancelPlaybackGuard();
    video.pause();
    externalAudio.pause();
    externalAudio.currentTime = video.currentTime;
    externalAudio.playbackRate = video.playbackRate;
    
    // Check readiness immediately, no manual timeout delay
    ensureMediaReady();
}

function ensureMediaReady() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ENSUREMEDIAREADY_CALL_01");
    setPlayerSyncing(true);
    const operationToken = audioSelectionToken;
    const guardEpoch = playbackGuard.epoch;
    const started = performance.now();

    const checkReady = () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ENSUREMEDIAREADY_CHECKREADY_CALL_01");
        const videoReady = video.readyState >= 3;
        const audioReady = !isExternalAudioActive() || externalAudio.readyState >= 3;

        if (videoReady && audioReady) {
            playerDiag('BOLT_PLAYBACK_SYNC_MEDIA_READY', 'info', {
                duration_ms: performance.now() - started
            }, 5000);
            if (isExternalAudioActive()) {
                if (Math.abs(externalAudio.currentTime - video.currentTime) > 0.05) {
                    externalAudio.currentTime = video.currentTime;
                }
                externalAudio.playbackRate = video.playbackRate;
            }

            if (video.wasPlayingBeforeSeek) {
                playWithReserve(8, 4000).then(async started => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ENSUREMEDIAREADY_CHECKREADY_THEN_CALL_01");
                    if (!started) return;
                    if (operationToken !== audioSelectionToken) return;
                    if (isExternalAudioActive()) {
                        await playExternalAudioOnce(operationToken);
                    }
                    if (operationToken === audioSelectionToken) {
                        setPlayerSyncing(false);
                        video.wasPlayingBeforeSeek = false;
                    }
                }).catch(e => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ENSUREMEDIAREADY_CHECKREADY_CATCH_CALL_01");globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_ENSUREMEDIAREADY_CHECKREADY_CATCH_REJECT_01", e);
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

    const interval = setInterval(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ENSUREMEDIAREADY_SETINTERVAL_CALL_01");
        if (operationToken !== audioSelectionToken || guardEpoch !== playbackGuard.epoch || !document.getElementById('playerModal')?.classList.contains('show')) {
            clearInterval(interval);
            return;
        }
        if (checkReady()) clearInterval(interval);
        else if (performance.now() - started > 15000) {
            playerDiag('BOLT_PLAYBACK_SYNC_READY_TIMEOUT', 'warning', {
                duration_ms: performance.now() - started, buffer_seconds: playableReserve()
            });
            clearInterval(interval);
            video.wasPlayingBeforeSeek = false;
            setPlayerSyncing(false);
            showControls();
        }
    }, 50);
}

video.addEventListener('play', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_PLAY_CALL_01");
    playbackGuard.wantsPlay = true;
    playbackGuard.lastTime = video.currentTime;
    playbackGuard.lastMovement = performance.now();
    if (isExternalAudioActive() && audioSyncComplete && !playbackGuard.pending) {
        snapSync();
        playExternalAudioOnce(audioSelectionToken);
    }
    hideControls(true);
});

video.addEventListener('pause', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_PAUSE_CALL_01");
    playbackTelemetry.frames = null;
    playbackTelemetry.driftAdjusting = false;
    playbackTelemetry.videoWaitAt = null;
    if (!playbackGuard.pending) playbackGuard.wantsPlay = false;
    clearWaitingSyncTimer();
    if (isExternalAudioActive()) externalAudio.pause();
    showControls();
});

video.addEventListener('ended', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_ENDED_CALL_01");
    cancelPlaybackGuard(true);
    clearWaitingSyncTimer();
    if (isExternalAudioActive()) externalAudio.pause();
    const driveId = video.getAttribute('data-drive-id');
    const filename = videoTitle.innerText;
    const storageKey = driveId ? `resume_${driveId}` : `resume_${filename}`;
    localStorage.removeItem(storageKey);

    if (window.currentPlaylist && window.currentPlaylist.length > 0) {
        const currentIndex = window.currentPlaylist.findIndex(v => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_ENDED_FINDINDEX_CALL_01"), v.gdrive_id === driveId));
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

video.addEventListener('ratechange', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_RATECHANGE_CALL_01");
    if (isExternalAudioActive()) externalAudio.playbackRate = video.playbackRate;
});

video.addEventListener('volumechange', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_VOLUMECHANGE_CALL_01");
    if (isExternalAudioActive()) externalAudio.volume = video.volume;
});

video.addEventListener('seeking', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_SEEKING_CALL_01");
    playbackTelemetry.frames = null;
    playbackTelemetry.videoWaitAt = null;
    playbackTelemetry.driftAdjusting = false;
    if (playbackGuard.reloading) return;
    if (isExternalAudioActive()) externalAudio.pause();
    setPlayerSyncing(true);
});

video.addEventListener('seeked', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_SEEKED_CALL_01");
    if (playbackGuard.reloading || playbackGuard.pending) return;
    if (isExternalAudioActive()) {
        snapSync();
        ensureMediaReady();
    } else {
        setPlayerSyncing(true);
        const checkNativeReady = () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_SEEKED_CHECKNATIVEREADY_CALL_01");
            if (video.readyState >= 3) {
                setPlayerSyncing(false);
                if (video.wasPlayingBeforeSeek || !video.paused) {
                    playWithReserve(8, 4000).catch(e => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_SEEKED_CHECKNATIVEREADY_CATCH_CALL_01"), globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_SEEKED_CHECKNATIVEREADY_CATCH_REJECT_01", e), console.log("Native Play Error:", e)));
                }
                video.wasPlayingBeforeSeek = false;
            } else {
                requestAnimationFrame(checkNativeReady);
            }
        };
        checkNativeReady();
    }
});

video.addEventListener('waiting', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_WAITING_CALL_01");
    observeVideoWaitStart();
    if (playbackGuard.reloading || playbackGuard.pending) return;
    if (isExternalAudioActive()) externalAudio.pause();
    clearWaitingSyncTimer();
    if (video.paused || video.ended) return;

    waitingSyncTimer = setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_WAITING_SETTIMEOUT_CALL_01");
        waitingSyncTimer = null;
        const isModalOpen = document.getElementById('playerModal')?.classList.contains('show');
        if (isModalOpen && !video.paused && !video.ended && video.readyState < 3) {
            if (video.getAttribute('data-drive-id')) recoverPlayback('video waiting');
            else setPlayerSyncing(true);
        }
    }, 500);
});

externalAudio.addEventListener('waiting', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_WAITING_CALL_02");
    if (!video.paused && !video.seeking && !externalAudio.seeking && isExternalAudioActive() && !playbackGuard.pending && externalAudio.readyState < 3) {
        playerDiag('BOLT_PLAYBACK_EXTERNAL_AUDIO_WAITING', 'warning', {
            ready_state: externalAudio.readyState, buffer_seconds: contiguousBufferedAhead(externalAudio, video.currentTime),
            drift_ms: (externalAudio.currentTime - video.currentTime) * 1000
        }, 5000);
        recoverPlayback('external audio waiting');
    }
});
externalAudio.addEventListener('error', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_ERROR_CALL_01");
    if (isExternalAudioActive() && externalAudio.error) {
        playerDiag('BOLT_PLAYBACK_EXTERNAL_AUDIO_MEDIA_ERROR', 'error', {
            media_error_code: externalAudio.error.code, ready_state: externalAudio.readyState
        }, 5000);
    }
    if (!playbackGuard.pending && audioSyncComplete && isExternalAudioActive() && externalAudio.error?.code === 2 && playbackGuard.wantsPlay) {
        recoverPlayback('external audio network error');
    }
});

video.addEventListener('playing', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_PLAYING_CALL_01");
    observeVideoWaitEnd();
    if (playbackGuard.open && !playbackTelemetry.hasPlayed) {
        playbackTelemetry.hasPlayed = true;
        playerDiag('BOLT_PLAYBACK_VIDEO_PLAYING', 'info', {
            duration_ms: performance.now() - playbackTelemetry.startedAt
        });
    }
    clearWaitingSyncTimer();
    if (playbackGuard.pending) return;
    if (audioSyncComplete) {
        setPlayerSyncing(false);
    }
    if (isExternalAudioActive() && externalAudio.paused && !video.paused) {
        snapSync();
        playExternalAudioOnce(audioSelectionToken);
    }
});

// Native media errors and stalled fetch events are distinct from a
// paused playback clock; the HTTP diagnostics cannot see these browser events.
video.addEventListener('error', () => {
    if (video.error) playerDiag(video.getAttribute('data-drive-id') ?
        'BOLT_PLAYBACK_DRIVE_VIDEO_MEDIA_ERROR' : 'BOLT_PLAYBACK_LOCAL_VIDEO_MEDIA_ERROR',
        'error', { media_error_code: video.error.code }, 5000);
});
video.addEventListener('stalled', () => {
    if (playbackTelemetry.hasPlayed && !video.paused && !video.ended && !video.seeking && !document.hidden) {
        playerDiag('BOLT_PLAYBACK_VIDEO_FETCH_STALLED', 'warning', {
            buffer_seconds: contiguousBufferedAhead(video)
        }, 10000);
    }
});
externalAudio.addEventListener('stalled', () => {
    if (isExternalAudioActive() && !video.paused && !video.ended && !video.seeking && !document.hidden) {
        playerDiag('BOLT_PLAYBACK_EXTERNAL_AUDIO_FETCH_STALLED', 'warning', {
            ready_state: externalAudio.readyState, buffer_seconds: contiguousBufferedAhead(externalAudio, video.currentTime)
        }, 10000);
    }
});
document.addEventListener('visibilitychange', () => {
    playbackTelemetry.frames = null;
    playbackTelemetry.videoWaitAt = null;
    playbackTelemetry.overlay = null;
    playbackTelemetry.driftAdjusting = false;
});

if (controls) {
    controls.addEventListener('mouseenter', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_MOUSEENTER_CALL_01");
        // Ignore synthetic mouseenter generated by TV spatial/D-pad focus.
        if (isDpadNavigationActive) return;
        isHoveringControls = true;
    });

    controls.addEventListener('mouseleave', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_MOUSELEAVE_CALL_01");
        isHoveringControls = false;
        showControls(5000);
    });
}

// RESTORED ORIGINAL POINTERMOVE LOGIC
wrapper.addEventListener('pointermove', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_POINTERMOVE_CALL_01");
    if (e.pointerType && e.pointerType !== 'mouse') return;
    clearTimeout(dpadHideTimer);
    dpadHideTimer = null;
    isDpadNavigationActive = false;
    lastDpadInteractionAt = 0;
    isHoveringControls = controls ? controls.matches(':hover') : false;
});

wrapper.addEventListener('touchstart', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_TOUCHSTART_CALL_01");
    clearTimeout(dpadHideTimer);
    dpadHideTimer = null;
    isDpadNavigationActive = false;
    lastDpadInteractionAt = 0;
    isHoveringControls = false;
}, { passive: true });

// FIX: Track focus events (essential for D-Pad tracking on buttons)
wrapper.addEventListener('focusin', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_FOCUSIN_CALL_01");
    if (isDpadNavigationActive || document.activeElement !== document.body) {
        resetDpadHideTimer();
    }
});

function openPlayer(filename, driveId = null, audioId = null, audioLang = null, preserveAudioLanguage = false) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_OPENPLAYER_CALL_01");
    cancelPlaybackGuard(true);
    playbackGuard.open = true;
    resetPlaybackTelemetry();
    globalThis.BoltDiag?.beginPlayback();
    globalThis.BoltDiag?.event(driveId ? 'BOLT_PLAYBACK_DRIVE_OPENED' : 'BOLT_PLAYBACK_LOCAL_OPENED', 'info');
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
    video.querySelectorAll('track').forEach(t => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_OPENPLAYER_FOREACH_CALL_01"), t.remove()));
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
    clearProgressBufferBar();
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
    clearWaitingSyncTimer();
    clearSkeletonFallbackTimer();
    showSkeleton();
    skeletonFallbackTimer = setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_OPENPLAYER_SETTIMEOUT_CALL_01");
        skeletonFallbackTimer = null;
        hideSkeleton();
    }, 15000);
    const startFromBeginning = localStorage.getItem('startVideosFromBeginning') === 'true';
    if (!startFromBeginning) {
        const storageKey = driveId ? `resume_${driveId}` : `resume_${filename}`;
        const savedTime = localStorage.getItem(storageKey);
        if (savedTime) {
            const resumeTime = parseFloat(savedTime);
            const onMetaLoad = () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_OPENPLAYER_ONMETALOAD_CALL_01");
                if (video.getAttribute('src') === streamUrl && resumeTime > 0 && resumeTime < video.duration) {
                    video.currentTime = resumeTime;
                }
                video.removeEventListener('loadedmetadata', onMetaLoad);
            };
            video.addEventListener('loadedmetadata', onMetaLoad, { once: true });
        }
    }
    if (!driveId) {
        video.oncanplay = function() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_OPENPLAYER_ONCANPLAY_CALL_01");
            if (playbackGuard.pending) return;
            video.oncanplay = null;
            playWithReserve()
                .then(started => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_OPENPLAYER_ONCANPLAY_THEN_CALL_01");
                    if (!started) return;
                    hideSkeleton();
                    if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
                })
                .catch(e => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_OPENPLAYER_ONCANPLAY_CATCH_CALL_01");globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_OPENPLAYER_ONCANPLAY_CATCH_REJECT_01", e);
                    console.log("Auto-play blocked:", e);
                    hideSkeleton();
                    showControls();
                });
        };
        video.onerror = function() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_OPENPLAYER_ONERROR_CALL_01");
            hideSkeleton();
            showToast("Failed to load video", "danger");
        };
    } else {
        video.oncanplay = function() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_OPENPLAYER_ONCANPLAY_CALL_02");
        };
        video.onerror = function() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_OPENPLAYER_ONERROR_CALL_02");
            if (playbackGuard.pending) return;
            if (video.error?.code === 2 && playbackGuard.wantsPlay) { recoverPlayback("video network error"); return; }
            hideSkeleton();
            showToast("Failed to load video", "danger");
        };
        loadExternalAudioTracks(driveId);
        loadExistingSubs(driveId);
    }
}

function closePlayer() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CLOSEPLAYER_CALL_01");
    playerDiag('BOLT_PLAYBACK_CLOSED', 'info', { duration_ms: performance.now() - playbackTelemetry.startedAt });
    playbackGuard.open = false;
    resetPlaybackTelemetry();
    globalThis.BoltDiag?.endPlayback();
    cancelPlaybackGuard(true);
    video.pause();
    try {
        video.currentTime = 0;
    } catch (e) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_CLOSEPLAYER_EXC_01", e);
        (globalThis.BoltDiag?.event("BOLT_JS_PLAYER_PLAYER_CLOSEPLAYER_ERR_01", "warning"), console.warn("Failed to reset video currentTime:", e));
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
    video.querySelectorAll('track').forEach(t => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CLOSEPLAYER_FOREACH_CALL_01"), t.remove()));
    const subContainer = document.getElementById('subListContainer');
    if (subContainer) subContainer.innerHTML = '';
    subOffset = 0;
    setPlayerSyncing(false);
    progressFill.style.width = '0%';
    clearProgressBufferBar();
    document.getElementById('currTime').innerText = '00:00';
    document.getElementById('durTime').innerText = '00:00';
    video.onloadeddata = null;
    video.onerror = null;
    video.oncanplay = null;

    clearWaitingSyncTimer();
    clearSkeletonFallbackTimer();

    audioSyncComplete = false;

    hideSkeleton();

    if (playerModalInstance) {
        playerModalInstance.hide();
    }
    setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CLOSEPLAYER_SETTIMEOUT_CALL_01");
        document.querySelectorAll('.modal-backdrop').forEach(el => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CLOSEPLAYER_SETTIMEOUT_FOREACH_CALL_01"), el.remove()));
        document.body.classList.remove('modal-open');
        document.body.style.overflow = '';
        document.body.style.paddingRight = '';
    }, 300);
}

const speedValues = [1.0, 2.0, 4.0, 8.0];
let currentSpeedIdx = 0;

function cycleSpeed() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CYCLESPEED_CALL_01");
    currentSpeedIdx = (currentSpeedIdx + 1) % speedValues.length;
    const newRate = speedValues[currentSpeedIdx];
    video.playbackRate = newRate;
    if (isExternalAudioActive()) externalAudio.playbackRate = newRate;
    if (speedBtn) speedBtn.innerHTML = `<span class="btn-text">${newRate}X</span>`;
}

function buildPlaylistForVideo(files) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_BUILDPLAYLISTFORVIDEO_CALL_01");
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

function playNextVideo() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PLAYNEXTVIDEO_CALL_01");
    if (controls.classList.contains('ui-hidden')) {
        return;
    }

    if (!window.currentPlaylist || window.currentPlaylist.length === 0) {
        return;
    }

    const currentDriveId = video.getAttribute('data-drive-id');
    const currentIndex = window.currentPlaylist.findIndex(v => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PLAYNEXTVIDEO_FINDINDEX_CALL_01"), v.gdrive_id === currentDriveId));
    
    if (currentIndex !== -1 && currentIndex + 1 < window.currentPlaylist.length) {
        const nextVid = window.currentPlaylist[currentIndex + 1];
        openPlayer(nextVid.name, nextVid.gdrive_id, null, null, true);
    } else {
        showToast("You've reached the end of the loaded videos", "info");
    }
}

function playPrevVideo() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PLAYPREVVIDEO_CALL_01");
    if (controls.classList.contains('ui-hidden')) {
        return;
    }

    if (!window.currentPlaylist || window.currentPlaylist.length === 0) {
        return;
    }

    const currentDriveId = video.getAttribute('data-drive-id');
    const currentIndex = window.currentPlaylist.findIndex(v => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PLAYPREVVIDEO_FINDINDEX_CALL_01"), v.gdrive_id === currentDriveId));
    
    if (currentIndex > 0) {
        const prevVid = window.currentPlaylist[currentIndex - 1];
        openPlayer(prevVid.name, prevVid.gdrive_id, null, null, true);
    } else {
        showToast("This is the first video", "info");
    }
}

function setupPlayerControls() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SETUPPLAYERCONTROLS_CALL_01");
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
        prevBtn.onclick = (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SETUPPLAYERCONTROLS_ONCLICK_CALL_01"); e.stopPropagation(); playPrevVideo(); };
        centerWrapper.insertBefore(prevBtn, centerPlayBtn);
        
        const nextBtn = document.createElement('button');
        nextBtn.id = 'nextVideoBtn';
        nextBtn.className = 'btn text-white border-0 bg-transparent custom-ctrl-btn';
        nextBtn.style.pointerEvents = 'auto';
        nextBtn.innerHTML = '<i class="bi bi-skip-forward-fill display-5" style="text-shadow: 0 2px 6px rgba(0,0,0,0.8);"></i>';
        nextBtn.onclick = (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SETUPPLAYERCONTROLS_ONCLICK_CALL_02"); e.stopPropagation(); playNextVideo(); };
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

        const observer = new MutationObserver((mutations) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SETUPPLAYERCONTROLS_CALLBACK_CALL_01");
            mutations.forEach((mutation) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SETUPPLAYERCONTROLS_CALLBACK_FOREACH_CALL_01");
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


function togglePlayPause() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_TOGGLEPLAYPAUSE_CALL_01");
    if (playbackGuard.pending) {
        cancelPlaybackGuard();
        video.pause();
        if (isExternalAudioActive()) externalAudio.pause();
        setPlayerSyncing(false);
        if (centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-play"></i>';
        showControls();
        return;
    }
    if (video.paused && video.error?.code === 2 && video.getAttribute('data-drive-id')) {
        playbackGuard.retries = 0;
        playbackGuard.wantsPlay = true;
        recoverPlayback('manual network retry');
        return;
    }
    if (video.paused) { 
        if (video.readyState < 3) {
            setPlayerSyncing(true);
        }
        
        video.play().then(async () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_TOGGLEPLAYPAUSE_THEN_CALL_01");
            if (isExternalAudioActive()) {
                const started = await playExternalAudioOnce(audioSelectionToken);
                if (started) audioSyncComplete = true;
            }
            setPlayerSyncing(false);
            if(centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>'; 
            showControls(2000); 
        }).catch(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_TOGGLEPLAYPAUSE_CATCH_CALL_01");globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_TOGGLEPLAYPAUSE_CATCH_REJECT_01"); setPlayerSyncing(false); showControls(); });
    } else {
        cancelPlaybackGuard(); 
        video.pause(); 
        if(centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-play"></i>'; 
        showControls();
        clearTimeout(controlHideTimer);
    }
}

function toggleMenu(id) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_TOGGLEMENU_CALL_01");
    document.querySelectorAll('.popup-menu').forEach(x => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_TOGGLEMENU_FOREACH_CALL_01");
        if(x.id !== id) x.classList.remove('active');
    });
    const el = document.getElementById(id);
    if(el) {
        el.classList.toggle('active');
        if (!el.classList.contains('active')) showControls(); 
        else clearTimeout(controlHideTimer); 
    }
}

function cycleZoom() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CYCLEZOOM_CALL_01");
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

function toggleRotation() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_TOGGLEROTATION_CALL_01");
    setRotationState(!isRotated);
}

function setRotationState(active) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SETROTATIONSTATE_CALL_01");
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
        
        if (wrapper.requestFullscreen) wrapper.requestFullscreen().catch(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SETROTATIONSTATE_CATCH_CALL_01");globalThis.BoltDiag?.event("BOLT_JS_PLAYER_PLAYER_SETROTATIONSTATE_CATCH_REJECT_01", "debug");});
        if(zoomBtn) zoomBtn.style.display = 'inline-block';

    } else {
        wrapper.classList.remove('player-landscape');
        
        if(dialog) dialog.style.cssText = '';
        if(content) content.style.cssText = '';
        wrapper.style.cssText = ''; 
        rotator.style.cssText = ''; 
        
        if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen().catch(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SETROTATIONSTATE_CATCH_CALL_02");globalThis.BoltDiag?.event("BOLT_JS_PLAYER_PLAYER_SETROTATIONSTATE_CATCH_REJECT_02", "debug");});
        
        if(zoomBtn) zoomBtn.style.display = 'none';
        video.style.objectFit = 'contain'; 
        video.style.transform = ''; 
    }
}

function toggleOverlay(active) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_TOGGLEOVERLAY_CALL_01");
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

async function togglePiP() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_TOGGLEPIP_CALL_01");
    try {
        if (video !== document.pictureInPictureElement) await video.requestPictureInPicture();
        else await document.exitPictureInPicture();
    } catch(e) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_TOGGLEPIP_EXC_01", e); showToast('PiP not supported', 'warning'); }
}

async function loadExistingSubs(driveId) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXISTINGSUBS_CALL_01");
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
            
            setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXISTINGSUBS_SETTIMEOUT_CALL_01");
                document.querySelectorAll('#subListContainer .menu-opt').forEach(el => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXISTINGSUBS_SETTIMEOUT_FOREACH_CALL_01"), el.classList.remove('selected')));
                const firstSubEl = document.getElementById(`sub-item-${firstSub.id}`);
                if (firstSubEl) firstSubEl.classList.add('selected');

                for(let i=0; i<video.textTracks.length; i++) {
                    video.textTracks[i].mode = (video.textTracks[i].label === firstSub.name) ? 'showing' : 'hidden';
                }
                if (subOffset !== 0) {
                    setTimeout(() => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_LOADEXISTINGSUBS_SETTIMEOUT_SETTIMEOUT_CALL_01"), applySubOffsetToVisibleTracks(subOffset)), 100);
                }
                updateSubSyncDisplay();
            }, 100);
        }
    } catch (e) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_LOADEXISTINGSUBS_EXC_01", e); 
        (globalThis.BoltDiag?.event("BOLT_JS_PLAYER_PLAYER_LOADEXISTINGSUBS_ERR_01", "error"), console.error("Error fetching subs", e)); 
    }
}

function buildSubMenu(subs) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_BUILDSUBMENU_CALL_01");
    const container = document.getElementById('subListContainer');
    
    video.querySelectorAll('track').forEach(t => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_BUILDSUBMENU_FOREACH_CALL_01"), t.remove()));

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
        subs.forEach(sub => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_BUILDSUBMENU_FOREACH_CALL_02"), addSubToMenu(sub.name, sub.id)));
    }
}

function updateSubSyncDisplay() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_UPDATESUBSYNCDISPLAY_CALL_01");
    const el = document.getElementById('subSyncValue');
    if (!el) return;
    const value = Number(subOffset || 0);
    el.textContent = `SYNC ${value > 0 ? '+' : ''}${value.toFixed(1)}s`;
}

async function getPersistentSubOffset(driveId) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_GETPERSISTENTSUBOFFSET_CALL_01");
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
    } catch (e) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_GETPERSISTENTSUBOFFSET_EXC_01", e);
        (globalThis.BoltDiag?.event("BOLT_JS_PLAYER_PLAYER_GETPERSISTENTSUBOFFSET_ERR_01", "warning"), console.warn('Persistent subtitle sync unavailable, using local fallback', e));
    }

    const fallback = parseFloat(localStorage.getItem(`sub_sync_${driveId}`));
    return Number.isFinite(fallback) ? Math.round(fallback * 10) / 10 : 0;
}

function persistSubOffset(driveId, offset) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PERSISTSUBOFFSET_CALL_01");
    if (!driveId) return;
    localStorage.setItem(`sub_sync_${driveId}`, Number(offset).toFixed(1));

    clearTimeout(subtitleSyncSaveTimer);
    subtitleSyncSaveTimer = setTimeout(async () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_PERSISTSUBOFFSET_SETTIMEOUT_CALL_01");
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
        } catch (e) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_PERSISTSUBOFFSET_SETTIMEOUT_EXC_01", e);
            (globalThis.BoltDiag?.event("BOLT_JS_PLAYER_PLAYER_PERSISTSUBOFFSET_SETTIMEOUT_ERR_01", "error"), console.error('Failed to persist subtitle sync:', e));
            showToast('Subtitle sync saved locally; server save failed', 'warning');
        }
    }, 150);
}

function applySubOffsetToVisibleTracks(targetOffset, retries = 20) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_APPLYSUBOFFSETTOVISIBLETRACKS_CALL_01");
    const tracks = video.textTracks;
    let applied = false;
    for (let i = 0; i < tracks.length; i++) {
        if (tracks[i].mode === 'showing' && tracks[i].cues) {
            Array.from(tracks[i].cues).forEach(cue => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_APPLYSUBOFFSETTOVISIBLETRACKS_FOREACH_CALL_01");
                cue.startTime += targetOffset;
                cue.endTime += targetOffset;
            });
            applied = true;
        }
    }
    if (!applied && targetOffset !== 0 && retries > 0) {
        setTimeout(() => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_APPLYSUBOFFSETTOVISIBLETRACKS_SETTIMEOUT_CALL_01"), applySubOffsetToVisibleTracks(targetOffset, retries - 1)), 100);
    }
}

function adjustSubOffset(amount) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADJUSTSUBOFFSET_CALL_01");
    subOffset = Math.round((subOffset + amount) * 10) / 10;
    const tracks = video.textTracks;
    for (let i = 0; i < tracks.length; i++) {
        if (tracks[i].mode === 'showing' && tracks[i].cues) {
            Array.from(tracks[i].cues).forEach(cue => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADJUSTSUBOFFSET_FOREACH_CALL_01");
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


function toggleSubInput(mode) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_TOGGLESUBINPUT_CALL_01");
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

async function fetchSubFromUrl() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_FETCHSUBFROMURL_CALL_01");
    let url;
    try {
        url = await navigator.clipboard.readText();
        url = url.trim();
    } catch (err) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_FETCHSUBFROMURL_EXC_01", err);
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
            video.querySelectorAll('track').forEach(t => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_FETCHSUBFROMURL_FOREACH_CALL_01"), t.remove()));
            await loadExistingSubs(videoFileId);
            
            showToast("Subtitle fetched and uploaded", "success");

            setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_FETCHSUBFROMURL_SETTIMEOUT_CALL_01");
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
    } catch (e) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_FETCHSUBFROMURL_EXC_02", e);
        showToast("Network error during fetch", "danger");
    } finally {
        pasteBtn.innerHTML = originalIcon;
        pasteBtn.style.pointerEvents = 'auto';
        if (bufferingIcon) bufferingIcon.style.display = 'none';
    }
}

function addSubToMenu(name, fileId) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDSUBTOMENU_CALL_01");
    const container = document.getElementById('subListContainer');
    
    Array.from(video.querySelectorAll('track')).forEach(t => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDSUBTOMENU_FOREACH_CALL_01");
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
    
    div.onclick = function() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDSUBTOMENU_ONCLICK_CALL_01");
        for(let i=0; i<video.textTracks.length; i++) {
            video.textTracks[i].mode = (video.textTracks[i].label === name) ? 'showing' : 'hidden';
        }
        document.querySelectorAll('#subListContainer .menu-opt').forEach(el => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDSUBTOMENU_ONCLICK_FOREACH_CALL_01"), el.classList.remove('selected')));
        div.classList.add('selected');
        toggleMenu('subMenu');

        // The offset has already been loaded from the server when the subtitle
        // menu was built. A newly selected track still needs the absolute
        // video-specific offset applied to its cues.
        updateSubSyncDisplay();
        if (subOffset !== 0) {
            setTimeout(() => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDSUBTOMENU_ONCLICK_SETTIMEOUT_CALL_01"), applySubOffsetToVisibleTracks(subOffset)), 100);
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


async function deleteSubtitle(fileId, name) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_DELETESUBTITLE_CALL_01");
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
            Array.from(video.querySelectorAll('track')).forEach(t => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_DELETESUBTITLE_FOREACH_CALL_01");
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
    } catch (e) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_DELETESUBTITLE_EXC_01", e);
        btn.innerHTML = originalIcon;
        btn.style.pointerEvents = 'auto';
        showToast("Error deleting subtitle", "danger");
    }
}


function toggleSub(enable, el) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_TOGGLESUB_CALL_01");
    for(let i=0; i<video.textTracks.length; i++) video.textTracks[i].mode = 'hidden';
    if(el) {
        document.querySelectorAll('#subListContainer .menu-opt').forEach(x => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_TOGGLESUB_FOREACH_CALL_01"), x.classList.remove('selected')));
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
function resetDpadHideTimer() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_RESETDPADHIDETIMER_CALL_01");
    clearTimeout(dpadHideTimer);

    isDpadNavigationActive = true;
    lastDpadInteractionAt = Date.now();
    isHoveringControls = false;

    // Keep the controls visible immediately and reset the normal hide timer.
    showControls(DPAD_HIDE_DELAY);

    dpadHideTimer = setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_RESETDPADHIDETIMER_SETTIMEOUT_CALL_01");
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

function isPointerOverControls() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ISPOINTEROVERCONTROLS_CALL_01");
    // Android TV may synthesize :hover/mouseenter for the focused control.
    // During D-pad navigation that is not real pointer hover and must not
    // prevent the auto-hide timer from hiding the controls.
    if (isDpadNavigationActive) return false;

    try {
        return controls.matches(':hover');
    } catch (_) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_ISPOINTEROVERCONTROLS_EXC_01", _);
        return isHoveringControls;
    }
}

function attemptControlHide() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ATTEMPTCONTROLHIDE_CALL_01");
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

function scheduleControlHide(delay) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SCHEDULECONTROLHIDE_CALL_01");
    clearTimeout(controlHideTimer);
    if (video.paused) return;
    controlHideTimer = setTimeout(attemptControlHide, delay);
}

function setPlayerControlsFocusable(enabled) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SETPLAYERCONTROLSFOCUSABLE_CALL_01");
    if (!controls) return;

    controls.querySelectorAll('button, [role="button"], input, select, textarea, a, [tabindex]').forEach(el => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SETPLAYERCONTROLSFOCUSABLE_FOREACH_CALL_01");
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

function clearHiddenPlayerFocus() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CLEARHIDDENPLAYERFOCUS_CALL_01");
    const active = document.activeElement;
    if (!active) return;

    const insidePlayerControls = controls && controls.contains(active);
    const insideCenterControls = document.getElementById('centerControlsWrapper')?.contains(active);
    const insideCloseButton = closePlayerBtn?.contains(active);

    if (insidePlayerControls || insideCenterControls || insideCloseButton) {
        active.blur();
    }
}

function showControls(delay) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SHOWCONTROLS_CALL_01");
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
        requestAnimationFrame(() => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_SHOWCONTROLS_REQUESTANIMATIONFRAME_CALL_01"), centerPlayBtn.focus({ preventScroll: true })));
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

function hideControls(force = false) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_HIDECONTROLS_CALL_01");
    const isMenuOpen = document.querySelector('.popup-menu.active');
    
    if (!force && (isMenuOpen || video.paused)) return;

    // A hidden control must never retain keyboard/D-pad focus.
    // opacity/pointer-events alone do not remove it from the focus order.
    clearHiddenPlayerFocus();
    setPlayerControlsFocusable(false);

    // Close transient popup menus as part of hiding the controls. Otherwise a
    // menu option can retain its selected/focused state while the whole UI is hidden.
    document.querySelectorAll('#controls .popup-menu.active').forEach(menu => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_HIDECONTROLS_FOREACH_CALL_01");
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

wrapper.addEventListener('click', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_CLICK_CALL_01");
    const bufferingIcon = document.getElementById('bufferingIcon');
    if (bufferingIcon && bufferingIcon.style.display === 'block') {
        return;
    }

    if(!e.target.closest('button') && !e.target.closest('.popup-menu') && !e.target.closest('.progress-bg')) {
        showControls();
    }
});

if(centerPlayBtn) centerPlayBtn.addEventListener('click', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_CLICK_CALL_02"); 
    e.stopPropagation(); 
    togglePlayPause(); 
});

// PREVENT D-pad/keyboard focus on the progress bar
if (progressBg) {
    progressBg.tabIndex = -1;
}

progressBg.addEventListener('click', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_CLICK_CALL_03");
    const rect = progressBg.getBoundingClientRect();
    const pos = (e.clientX - rect.left) / rect.width;
    
    video.wasPlayingBeforeSeek = !video.paused || playbackGuard.wantsPlay;
    cancelPlaybackGuard();
    
    if (isExternalAudioActive()) {
        setPlayerSyncing(true);
        externalAudio.pause();
    } else {
        setPlayerSyncing(false);
    }

    video.pause();
    video.currentTime = pos * video.duration;
});

video.addEventListener('timeupdate', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_TIMEUPDATE_CALL_01");
    if (playbackGuard.reloading) return;
    if (!isNaN(video.duration)) {
        const pct = (video.currentTime / video.duration) * 100;
        progressFill.style.width = pct + '%';
        updateProgressBufferBar();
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

// =========================================================
// YOUTUBE-STYLE BUFFERED CHUNKS PROGRESS BAR
// =========================================================
let progressBufferLayer = null;

function ensureProgressBufferLayer() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ENSUREPROGRESSBUFFERLAYER_CALL_01");
    if (!progressBg) return null;
    if (progressBufferLayer && progressBg.contains(progressBufferLayer)) {
        return progressBufferLayer;
    }
    let existing = document.getElementById('progressBufferLayer');
    if (!existing) {
        existing = document.createElement('div');
        existing.id = 'progressBufferLayer';
        existing.className = 'progress-buffer-layer';
        if (progressFill && progressFill.parentNode === progressBg) {
            progressBg.insertBefore(existing, progressFill);
        } else {
            progressBg.prepend(existing);
        }
    }
    progressBufferLayer = existing;
    return progressBufferLayer;
}

function getMergedBufferedIntervals(timeRanges, duration) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_GETMERGEDBUFFEREDINTERVALS_CALL_01");
    const intervals = [];
    if (!timeRanges || !timeRanges.length || !Number.isFinite(duration) || duration <= 0) {
        return intervals;
    }
    for (let i = 0; i < timeRanges.length; i++) {
        try {
            const start = Math.max(0, Math.min(duration, timeRanges.start(i)));
            const end = Math.max(0, Math.min(duration, timeRanges.end(i)));
            if (end > start) {
                intervals.push([start, end]);
            }
        } catch (_) {;globalThis.BoltDiag?.event("BOLT_JS_PLAYER_PLAYER_GETMERGEDBUFFEREDINTERVALS_EXC_01", "debug");}
    }
    if (intervals.length <= 1) return intervals;
    intervals.sort((a, b) => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_GETMERGEDBUFFEREDINTERVALS_SORT_CALL_01"), a[0] - b[0]));
    const merged = [intervals[0]];
    for (let i = 1; i < intervals.length; i++) {
        const prev = merged[merged.length - 1];
        const curr = intervals[i];
        if (curr[0] <= prev[1] + 0.1) {
            prev[1] = Math.max(prev[1], curr[1]);
        } else {
            merged.push(curr);
        }
    }
    return merged;
}

function intersectBufferedIntervals(listA, listB) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_INTERSECTBUFFEREDINTERVALS_CALL_01");
    const result = [];
    let i = 0;
    let j = 0;
    while (i < listA.length && j < listB.length) {
        const start = Math.max(listA[i][0], listB[j][0]);
        const end = Math.min(listA[i][1], listB[j][1]);
        if (end > start) {
            result.push([start, end]);
        }
        if (listA[i][1] < listB[j][1]) i++;
        else j++;
    }
    return result;
}

function clearProgressBufferBar() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_CLEARPROGRESSBUFFERBAR_CALL_01");
    const layer = ensureProgressBufferLayer();
    if (layer) layer.innerHTML = '';
}

function updateProgressBufferBar() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_UPDATEPROGRESSBUFFERBAR_CALL_01");
    const layer = ensureProgressBufferLayer();
    if (!layer || !video) return;

    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) {
        if (layer.childElementCount > 0) layer.innerHTML = '';
        return;
    }

    let intervals = getMergedBufferedIntervals(video.buffered, duration);

    // When an external extracted audio track is active and loaded, intersect with
    // audio buffered ranges so the grey bar reflects truly playable buffered chunks.
    if (
        intervals.length > 0 &&
        typeof isExternalAudioActive === 'function' &&
        isExternalAudioActive() &&
        externalAudio &&
        externalAudio.buffered
    ) {
        const audioIntervals = getMergedBufferedIntervals(externalAudio.buffered, duration);
        intervals = intersectBufferedIntervals(intervals, audioIntervals);
    }

    // Reuse existing segment elements for smooth, jank-free CSS transitions
    while (layer.childElementCount > intervals.length) {
        layer.lastElementChild.remove();
    }
    for (let i = 0; i < intervals.length; i++) {
        let seg = layer.children[i];
        if (!seg) {
            seg = document.createElement('div');
            seg.className = 'progress-buffer-segment';
            layer.appendChild(seg);
        }
        const leftPct = (intervals[i][0] / duration) * 100;
        const widthPct = ((intervals[i][1] - intervals[i][0]) / duration) * 100;
        seg.style.left = `${leftPct.toFixed(3)}%`;
        seg.style.width = `${widthPct.toFixed(3)}%`;
    }
}

ensureProgressBufferLayer();

['progress', 'loadedmetadata', 'loadeddata', 'canplay', 'canplaythrough', 'seeking', 'seeked', 'waiting', 'playing', 'emptied'].forEach(ev => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_FOREACH_CALL_01");
    video.addEventListener(ev, updateProgressBufferBar);
});

['progress', 'loadeddata', 'canplay', 'canplaythrough', 'seeked', 'emptied'].forEach(ev => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_FOREACH_CALL_02");
    externalAudio.addEventListener(ev, updateProgressBufferBar);
});


function fmt(s) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_FMT_CALL_01"); 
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

volSlider.addEventListener('input', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_INPUT_CALL_01"); 
    video.volume = e.target.value; 
    if(isExternalAudioActive()) externalAudio.volume = e.target.value;
});

muteBtn.addEventListener('click', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_CLICK_CALL_04"); 
    if(isExternalAudioActive()) {
        externalAudio.muted = !externalAudio.muted;
        muteBtn.innerHTML = externalAudio.muted ? '<i class="fas fa-volume-mute"></i>' : '<i class="fas fa-volume-up"></i>';
    } else {
        video.muted = !video.muted;
        muteBtn.innerHTML = video.muted ? '<i class="fas fa-volume-mute"></i>' : '<i class="fas fa-volume-up"></i>';
    }
});

video.addEventListener('loadedmetadata', () => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_LOADEDMETADATA_CALL_01"); loadExistingSubs(); });
document.getElementById('playerModal').addEventListener('hidden.bs.modal', closePlayer);

document.getElementById('subFileInput').addEventListener('change', async function() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_CHANGE_CALL_01");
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
                video.querySelectorAll('track').forEach(t => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_CHANGE_FOREACH_CALL_01"), t.remove()));
                await loadExistingSubs(driveId); 
                
                setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_CHANGE_SETTIMEOUT_CALL_01"); 
                    const list = document.getElementById('subListContainer');
                    if(list && list.lastElementChild) {
                        list.lastElementChild.click(); 
                    }
                    
                    if(bufferingIcon) bufferingIcon.style.display = 'none';
                    if (wasPlaying) {
                        video.play().then(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_CHANGE_SETTIMEOUT_THEN_CALL_01");
                            if(centerPlayBtn) centerPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
                            if(isExternalAudioActive()) playExternalAudioOnce(audioSelectionToken);
                        }).catch(e => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_CHANGE_SETTIMEOUT_CATCH_CALL_01"), globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_CHANGE_SETTIMEOUT_CATCH_REJECT_01", e), console.log("Auto-resume blocked", e)));
                    }
                }, 200); 
            }
        } catch(e) {;globalThis.BoltDiag?.failure("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_CHANGE_EXC_01", e); 
            (globalThis.BoltDiag?.event("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_CHANGE_ERR_01", "error"), console.error("Subtitle upload error:", e));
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
function getPlayerFocusableElements() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_GETPLAYERFOCUSABLEELEMENTS_CALL_01");
    if (!controls) return [];

    const selectors = [
        'button:not([disabled])',
        'input:not([disabled]):not([type="hidden"])',
        '.menu-opt[tabindex="0"]'
    ];

    return [...controls.querySelectorAll(selectors.join(','))]
        .filter(el => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_GETPLAYERFOCUSABLEELEMENTS_FILTER_CALL_01");
            const style = window.getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return style.display !== 'none' &&
                   style.visibility !== 'hidden' &&
                   rect.width > 0 && rect.height > 0 &&
                   !el.closest('.popup-menu:not(.active)');
        });
}

function getDirectionalPlayerTarget(current, direction) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_GETDIRECTIONALPLAYERTARGET_CALL_01");
    const all = getPlayerFocusableElements();
    if (!current || !all.length) return null;

    const currentRect = current.getBoundingClientRect();
    const cx = currentRect.left + currentRect.width / 2;
    const cy = currentRect.top + currentRect.height / 2;

    const candidates = all
        .filter(el => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_GETDIRECTIONALPLAYERTARGET_FILTER_CALL_01"), el !== current))
        .map(el => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_GETDIRECTIONALPLAYERTARGET_MAP_CALL_01");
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
        .sort((a, b) => (globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_GETDIRECTIONALPLAYERTARGET_SORT_CALL_01"), a.score - b.score));

    return candidates.length ? candidates[0].el : null;
}

function movePlayerFocus(direction) {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_MOVEPLAYERFOCUS_CALL_01");
    const current = document.activeElement;
    if (!current || !controls.contains(current)) return false;

    const target = getDirectionalPlayerTarget(current, direction);
    if (!target) return false;

    target.focus({ preventScroll: true });
    return true;
}

function normalizePopupMenuFocus() {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_NORMALIZEPOPUPMENUFOCUS_CALL_01");
    document.querySelectorAll('.popup-menu .menu-opt').forEach(opt => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_NORMALIZEPOPUPMENUFOCUS_FOREACH_CALL_01");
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
document.addEventListener('keydown', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_KEYDOWN_CALL_01");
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
                .filter(el => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_KEYDOWN_FILTER_CALL_01");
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
document.addEventListener('keydown', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_KEYDOWN_CALL_02");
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
            setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_PLAYER_PLAYER_ADDEVENTLISTENER_KEYDOWN_SETTIMEOUT_CALL_01");
                if (centerPlayBtn) centerPlayBtn.focus();
            }, 50);
        } else {
            // Controls already visible hain, toh normal navigation hone dein
            resetDpadHideTimer();
        }
    }
});
// =========================================================
