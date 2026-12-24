// Torrent downloader form handling.

if(document.getElementById('torrentForm')) {
    document.getElementById('torrentForm').addEventListener('submit', (e) => {;globalThis.BoltDiag?.trace("BOLT_JS_DOWNLOADERS_TORRENT_ADDEVENTLISTENER_SUBMIT_CALL_01");
        e.preventDefault();
        const url = document.getElementById('torrentUrl').value.trim();
        
        if(!url) return showToast('Enter Magnet Link', 'danger');
        
        showActiveDownloads();
        globalThis.BoltDiag?.event('BOLT_TRANSFER_UI_TORRENT_REQUESTED', 'info');
        socket.emit('start_download', { url: url, mode: 'torrent' });
        
        showToast('Initializing torrent metadata...', 'info');
        document.getElementById('torrentUrl').value = '';
    });
}
