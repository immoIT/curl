// Keep recent browser events in memory only. Do not record arguments, input values or URLs.
window.BoltLog = (() => {
    const events = [], calls = [];
    const waits = new Map();
    let play = '', media = null, sound = null, audioActive = () => false;
    let detailed = false;
    try { detailed = localStorage.getItem('boltTrace') === '1'; } catch (_) {}

    function record(event, fields = {}, ring = events) {
        const row = {at_ms: Date.now(), play, event, ...fields};
        ring.push(row);
        if (ring.length > 1000) ring.splice(0, 100);
        if (detailed) console.debug('[Bolt]', row);
        return row;
    }

    function call(name) {
        if (detailed) record('call', {name}, calls);
    }

    async function http(url, options = {}) {
        const start = performance.now();
        // App fetch calls use local relative URLs. Keep only the static route name.
        const route = String(url).split(/[?#]/)[0].split('/')[1];
        const headers = new Headers(options.headers);
        const id = play;
        if (id && new URL(url, location.href).origin === location.origin) headers.set('X-Playback-ID', id);
        try {
            const result = await fetch(url, {...options, headers});
            record('http', {route, play: id, status: result.status, rid: result.headers.get('X-Request-ID'),
                ms: Math.round(performance.now() - start)});
            return result;
        } catch (err) {
            record('http_error', {route, play: id, ms: Math.round(performance.now() - start)});
            throw err;
        }
    }

    const seconds = n => Number.isFinite(n) ? Math.round(n * 1000) / 1000 : -1;
    function buffer(el) {
        const t = el.currentTime, ranges = el.buffered;
        for (let i = 0; i < ranges.length; i++) {
            if (ranges.start(i) <= t && t <= ranges.end(i)) return seconds(ranges.end(i) - t);
        }
        return 0;
    }

    function report(kind, event) {
        if (!play || !media) return;
        const active = audioActive();
        if (kind === 'audio' && !active) return;
        const el = kind === 'audio' ? sound : media;
        const now = performance.now();
        if (event === 'waiting' && !waits.has(kind)) waits.set(kind, now);
        const metrics = record(event, {
            kind, time_s: seconds(media.currentTime), buffer_s: buffer(media),
            audio_time_s: active ? seconds(sound.currentTime) : -1,
            audio_buffer_s: active ? buffer(sound) : -1,
            ready: el.readyState, network: el.networkState, error_code: el.error?.code || 0,
            paused: Number(el.paused), seeking: Number(el.seeking), rate: seconds(el.playbackRate),
            wait_ms: waits.has(kind) ? Math.round(now - waits.get(kind)) : 0,
            dropped: media.getVideoPlaybackQuality?.().droppedVideoFrames ?? -1
        });
        if (['playing', 'seeking', 'ended', 'error', 'pause'].includes(event)) waits.delete(kind);
        // Never queue reports during a disconnect. The local export remains available.
        if (window.socket?.connected) window.socket.emit('playback_diagnostic', metrics);
    }

    function watch(video, audio, active) {
        media = video;
        sound = audio;
        audioActive = active;
        for (const [kind, el] of [['video', video], ['audio', audio]]) {
            for (const event of ['waiting', 'playing', 'stalled', 'seeking', 'seeked', 'pause',
                'ended', 'error', 'loadedmetadata', 'canplay', 'ratechange']) {
                el.addEventListener(event, () => report(kind, event));
            }
        }
        setInterval(() => {
            if (play && !media.paused && !media.ended) report('video', 'sample');
        }, 15000);
    }

    function close() {
        if (play) report('video', 'close');
        waits.clear();
        play = '';
    }

    function begin() {
        close();
        play = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
        record('session_start');
        return play;
    }

    function opened() {
        report('video', 'open');
    }

    function stream(id, kind) {
        return '/stream_drive/' + encodeURIComponent(id) + '?play=' + play + '&kind=' + kind;
    }

    function socketEvents(client) {
        const log = (event, direction) => {
            if (event !== 'playback_diagnostic' && event !== 'server_stats') {
                record('socket', {name: event, direction}, event === 'download_progress' ? calls : events);
            }
        };
        client.onAny(event => log(event, 'in'));
        client.onAnyOutgoing(event => log(event, 'out'));
        for (const event of ['connect', 'disconnect', 'connect_error']) client.on(event, () => log(event, 'in'));
    }

    window.addEventListener('error', e => record('script_error', {line: e.lineno, column: e.colno,
        module: e.filename?.split('?')[0].split('/').pop()?.match(/^[\w.-]+\.js$/)?.[0] || 'inline'}));
    window.addEventListener('unhandledrejection', () => record('promise_error'));
    const toggle = document.getElementById('traceFunctions');
    if (toggle) {
        toggle.checked = detailed;
        toggle.addEventListener('change', () => {
            detailed = toggle.checked;
            try { localStorage.setItem('boltTrace', detailed ? '1' : '0'); } catch (_) {}
            record('trace', {enabled: detailed});
        });
    }
    function snapshot() {
        return [...events, ...calls].sort((a, b) => a.at_ms - b.at_ms);
    }
    document.getElementById('exportDiagnostics')?.addEventListener('click', () => {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([JSON.stringify(snapshot(), null, 2)], {type: 'application/json'}));
        link.download = 'bolt-diagnostics-' + Date.now() + '.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    });
    return {record, call, http, watch, begin, opened, close, stream, socketEvents, snapshot};
})();
