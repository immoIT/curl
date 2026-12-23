// Touch swipe behavior plus library sorting and last-played tracking.

function attachSwipeListeners() {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_SWIPE_ATTACHSWIPELISTENERS_CALL_01");
    document.querySelectorAll('.root-folder-swipe').forEach(container => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_SWIPE_ATTACHSWIPELISTENERS_FOREACH_CALL_01");
        const content = container.querySelector('.swipe-content');

        let startX = 0;
        let currentX = 0;
        let isDragging = false;

        const maxSwipe = 80;
        const swipeThreshold = 60;

        content.addEventListener('touchstart', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_SWIPE_ATTACHSWIPELISTENERS_FOREACH_ADDEVENTLISTENER_TOUCHSTART_CALL_01");
            const folderId = container.dataset.id;
            const children = document.getElementById(`children-${folderId}`);

            if (children && !children.classList.contains('d-none')) {
                isDragging = false;
                return;
            }

            startX = e.touches[0].clientX;
            currentX = 0;
            isDragging = true;
            content.style.transition = 'none';
        }, { passive: true });

        content.addEventListener('touchmove', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_SWIPE_ATTACHSWIPELISTENERS_FOREACH_ADDEVENTLISTENER_TOUCHMOVE_CALL_01");
            if (!isDragging) return;

            currentX = e.touches[0].clientX - startX;

            let translate = Math.max(-maxSwipe, Math.min(currentX, maxSwipe));
            content.style.transform = `translateX(${translate}px)`;

            if (translate < -10) {
                container.classList.add('is-swiping');
                container.classList.remove('is-swiping-right');
            } else if (translate > 10) {
                container.classList.add('is-swiping-right');
                container.classList.remove('is-swiping');
            } else {
                container.classList.remove('is-swiping', 'is-swiping-right');
            }
        }, { passive: true });

        content.addEventListener('touchend', () => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_SWIPE_ATTACHSWIPELISTENERS_FOREACH_ADDEVENTLISTENER_TOUCHEND_CALL_01");
            if (!isDragging) return;

            isDragging = false;
            content.style.transition = 'transform .25s ease';

            if (currentX <= -swipeThreshold) {
                content.style.transform = `translateX(-${maxSwipe}px)`;
                container.classList.add('is-swiping');
                container.classList.remove('is-swiping-right');
            } else if (currentX >= swipeThreshold) {
                content.style.transform = `translateX(${maxSwipe}px)`;
                container.classList.add('is-swiping-right');
                container.classList.remove('is-swiping');
            } else {
                content.style.transform = 'translateX(0)';
                setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_SWIPE_ATTACHSWIPELISTENERS_FOREACH_ADDEVENTLISTENER_TOUCHEND_SETTIMEOUT_CALL_01");
                    container.classList.remove('is-swiping', 'is-swiping-right');
                }, 250);
            }
        });
    });
}

function toggleLibrarySort() {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_SWIPE_TOGGLELIBRARYSORT_CALL_01");
    const btn = document.getElementById('sortToggleBtn');
    if (!btn) return;
    
    if (currentSortOrder === 'default') {
        currentSortOrder = 'uploaded';
        btn.innerHTML = '<i class="bi bi-clock-history fs-6" title="Sorted by Latest"></i>';
    } else {
        currentSortOrder = 'default';
        btn.innerHTML = '<i class="bi bi-sort-alpha-down fs-6" title="Sorted by Name (A-Z)"></i>';
    }
    
    loadSavedFiles(1); 
}

function syncLastPlayedTracking(filename, driveId, audioId = null, audioLang = null) {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_SWIPE_SYNCLASTPLAYEDTRACKING_CALL_01");
    if (!filename) return;
    
    const prevDriveId = localStorage.getItem('bolt_last_played_id');

    localStorage.setItem('bolt_last_played_title', filename);
    if (driveId) localStorage.setItem('bolt_last_played_id', driveId);
    else localStorage.removeItem('bolt_last_played_id');

    if (audioId) {
        localStorage.setItem('bolt_last_played_audio_id', audioId);
        localStorage.setItem('bolt_last_played_audio_lang', audioLang || '');
    } else if (audioLang) {
        // During Next/Previous navigation the exact track ID is not known
        // until the next video's audio list loads, but the language preference
        // must still follow the playlist.
        localStorage.removeItem('bolt_last_played_audio_id');
        localStorage.setItem('bolt_last_played_audio_lang', audioLang);
    } else if (driveId !== prevDriveId) {
        localStorage.removeItem('bolt_last_played_audio_id');
        localStorage.removeItem('bolt_last_played_audio_lang');
    }

    renderLastPlayedSidebar();
}

function renderLastPlayedSidebar() {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_SWIPE_RENDERLASTPLAYEDSIDEBAR_CALL_01");
    const section = document.getElementById('lastPlayedSidebarSection');
    const titleEl = document.getElementById('lastPlayedVideoTitle');
    const wrapper = document.getElementById('lastPlayedActionWrapper');
    
    const savedTitle = localStorage.getItem('bolt_last_played_title');
    const savedId = localStorage.getItem('bolt_last_played_id');
    const savedAudioId = localStorage.getItem('bolt_last_played_audio_id') || null;
    const savedAudioLang = localStorage.getItem('bolt_last_played_audio_lang') || null;
    
    if (!savedTitle || !section || !titleEl || !wrapper) return;
    
    titleEl.innerText = savedTitle;
    section.classList.remove('d-none');
    
    wrapper.onclick = (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_SWIPE_RENDERLASTPLAYEDSIDEBAR_ONCLICK_CALL_01");
        e.preventDefault();
        openPlayer(savedTitle, savedId, savedAudioId, savedAudioLang);
    };
}

function setupLastPlayedSidebar() {;globalThis.BoltDiag?.trace("BOLT_JS_LIBRARY_SWIPE_SETUPLASTPLAYEDSIDEBAR_CALL_01");
    renderLastPlayedSidebar();
}
