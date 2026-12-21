// Torrent downloader form handling.

if(document.getElementById('torrentForm')) {
    document.getElementById('torrentForm').addEventListener('submit', (e) => {
        BoltLog.record('torrent_submit');
        e.preventDefault();
        const url = document.getElementById('torrentUrl').value.trim();
        
        if(!url) return showToast('Enter Magnet Link', 'danger');
        
        showActiveDownloads();
        socket.emit('start_download', { url: url, mode: 'torrent' });
        
        showToast('Initializing torrent metadata...', 'info');
        document.getElementById('torrentUrl').value = '';
    });
}
