/* ------------------------------------------------------------
 * FIXED AUTO-HIDE (TV-safe)
 * - TV/D-pad par ':hover' ko IGNORE karta hai (focus se hover match
 *   hone par bhi auto-hide kaam karega)
 * - Real pointer (mouse/trackpad) devices par hi hover respected
 * - Video paused ho to hide nahi karta
 * ------------------------------------------------------------ */
const CONTROL_HIDE_RETRY_MS = 800;

// Detect if this device has a REAL pointer (mouse/trackpad).
// TVs / remotes / pure touch -> false. Is case mein ':hover' bharosemand
// nahi hai kyunki D-pad focus usse match karwa deta hai.
const playerHoverSupported = (() => {
    try {
        return window.matchMedia('(hover: hover) and (pointer: fine)').matches;
    } catch (_) {
        return false;
    }
})();

function isPointerOverControls() {
    // TV / remote / touch: hover state ko kabhi bhi auto-hide
    // ko block karne mat do.
    if (!playerHoverSupported) return false;
    if (isHoveringControls) return true;
    try {
        return controls.matches(':hover');
    } catch (_) {
        return false;
    }
}

function attemptControlHide() {
    const isMenuOpen = document.querySelector('.popup-menu.active');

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

function showControls(delay) {
    if (isSkeletonVisible) return;

    const bufferingIcon = document.getElementById('bufferingIcon');
    if (bufferingIcon && bufferingIcon.style.display === 'block') {
        return;
    }

    const autoHideTime = (typeof delay === 'number') ? delay : 5000;

    controls.classList.remove('ui-hidden');
    videoTitle.classList.remove('ui-hidden');
    if (centerPlayBtn) centerPlayBtn.classList.remove('ui-hidden');
    if (closePlayerBtn) closePlayerBtn.classList.remove('ui-hidden');

    wrapper.style.cursor = "default";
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