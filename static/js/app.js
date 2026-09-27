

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
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = src;
            script.async = false;
            script.onload = resolve;
            script.onerror = () => reject(new Error('Failed to load ' + src));
            document.head.appendChild(script);
        });
    }

    async function boot() {
        try {
            for (const src of modules) {
                await loadScript(src);
            }

            
            
            if (typeof setupSubtitleUpload === 'function') {
                setupSubtitleUpload();
            }
            if (typeof setupLastPlayedSidebar === 'function') {
                setupLastPlayedSidebar();
            }

            
            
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
