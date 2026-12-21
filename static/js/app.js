/*
 * Bolt frontend entry point.
 *
 * Replace the old monolithic curl.js script with this file. It loads the
 * refactored modules in dependency order while preserving the original
 * classic-script/global function behavior.
 */

(function () {
    const modules = [
        '/static/js/core/state.js',
        '/static/js/core/dom.js',
        '/static/js/core/utils.js',
        '/static/js/theme/theme.js',
        '/static/js/downloaders/direct.js',
        '/static/js/downloaders/torrent.js',
        '/static/js/downloaders/youtube.js',
        '/static/js/sockets/download-ui.js',
        '/static/js/sockets/download-control.js',
        '/static/js/library/library.js',
        '/static/js/library/folder.js',
        '/static/js/library/delete.js',
        '/static/js/library/swipe.js',
        '/static/js/player/player.js',
        '/static/js/navigation/navigation.js',
        '/static/js/sockets/socket.js'
    ];

    function loadScript(src) {
        BoltLog.call('app.loadScript');
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = src + '?v=range2';
            script.async = false;
            script.onload = resolve;
            script.onerror = () => reject(new Error('Failed to load ' + src));
            document.head.appendChild(script);
        });
    }

    async function boot() {
        BoltLog.call('app.boot');
        try {
            for (const src of modules) {
                const start = performance.now();
                try {
                    await loadScript(src);
                    BoltLog.record('module_loaded', {src, ms: Math.round(performance.now() - start)});
                } catch (err) {
                    BoltLog.record('module_failed', {src});
                    throw err;
                }
            }

            // library.js contains the original subtitle input setup as a callable
            // initializer so it also works when modules are loaded dynamically
            // after DOMContentLoaded.
            if (typeof setupSubtitleUpload === 'function') {
                setupSubtitleUpload();
            }
            if (typeof setupLastPlayedSidebar === 'function') {
                setupLastPlayedSidebar();
            }

            // Publish the functions used by inline onclick handlers in the
            // existing templates. This keeps the refactor compatible with
            // dynamically rendered library/download/player controls.
            const publicHandlers = [
                'pasteText', 'debounceDirectUrl', 'enableEditMode', 'validateAndConvert',
                'copyGDriveLink', 'debounceConvertGDrive', 'fetchYoutubeInfo',
                'switchView', 'showActiveDownloads', 'hideActiveDownloads',
                'pauseDownload', 'resumeDownload', 'cancelDownload',
                'loadSavedFiles', 'toggleFolder', 'toggleFolderLock', 'triggerUnlockCaptcha',
                'verifyCaptcha', 'extractAudio', 'extractZip', 'toggleAutoExtraction', 'triggerSubtitleUpload',
                'deleteFile', 'confirmDeleteAudio', 'toggleLibrarySort',
                'openPlayer', 'closePlayer', 'cycleAudio', 'cycleSpeed', 'cycleZoom',
                'toggleMenu', 'toggleOverlay', 'toggleRotation', 'togglePiP', 'manualSnapSync',
                'adjustSubOffset', 'toggleSub', 'toggleSubInput', 'fetchSubFromUrl',
                'deleteSubtitle', 'togglePlayPause', 'playNextVideo', 'playPrevVideo'
            ];
            publicHandlers.forEach((name) => {
                if (typeof globalThis[name] === 'function') {
                    window[name] = globalThis[name];
                }
            });

            // Render the library once all library dependencies are loaded.
            if (typeof loadSavedFiles === 'function') {
                loadSavedFiles();
            }
        } catch (error) {
            console.error('[Bolt] Module loading failed:', error);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
})();
