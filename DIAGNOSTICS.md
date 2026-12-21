# Bolt playback and application logs

## Freeze ko kaise track karein

1. Updated project ko ek saath deploy karein. Existing Google credentials aur server secrets ko alag rakhein. Archive mein credentials, old logs, downloads aur Git history include nahi hain.
2. Page reload ke baad Library se video play karein. Playback aur network logging automatic hai. Function-level details ke liye **Settings → Diagnostics → Trace JavaScript functions** enable karein.
3. Freeze ke baad, page refresh karne se pehle **Settings → Diagnostics → Export browser logs** tap karein. JSON mein video ka `waiting` event aur uski `play` ID dekhein. First playback, seek aur audio switch par bhi waiting aa sakti hai.
4. Same `play` ID server logs mein search karein. Har HTTP request ki apni `rid` hai. Worker ke `origin_headers` aur Flask ke `http_headers` ka request ID same hai. Console output ko live dekhne ke liye Docker host par yeh command use karein.

```bash
sudo docker logs --since 30m -f curl_container 2>&1 | grep -E 'stream_|drive_|player kind|prefetch_wait'
```

Local Python / Termux par project folder se run karein.

```bash
tail -f curl_bp.log
```

Specific playback ke liye example ID ko JSON ki actual ID se replace karein.

```bash
grep -F 'play=0123456789abcdef' curl_bp.log*
```

| Signal | Interpretation |
| --- | --- |
| `drive_slow_read` or `prefetch_wait` | A Drive body read or the server queue took at least 500 ms. This can happen without a timeout. |
| `drive_retry reason=drive_timeout` | A Drive connection or read timed out. Check the next offset and eventual outcome. |
| `early_eof` | Drive stopped before the window was complete. The next request starts at the first missing byte. |
| `drive_exhausted`, `stream_failed` | Retries ran out or validation failed. Compare expected, fetched, yielded, missing and offset. |
| `stream_closed reason=consumer_closed` | The downstream consumer closed the response. A seek, tab close or proxy disconnect can cause this. |
| `waiting` with `seeking=0` and near-zero `buffer_s` | Video is short of playable data. Check Drive timing and the network path for the same play ID. |
| `kind=audio` and near-zero `audio_buffer_s` | External audio may be waiting even if video has data. A value of -1 indicates inactive external audio. |
| `playing` with `wait_ms` | Time between a waiting event and playback resuming on that track. |
| `stalled` or increasing `dropped` | Check time, buffer, ready state and error code. These alone cannot establish a Drive timeout. |
| `stream_complete` | All bytes were yielded to the HTTP server. Browser receipt and decoding must be verified separately. |

## What changed

The server resolves one browser byte range, including open-ended and suffix ranges. It uses the upstream total size to compute the browser headers. Drive fetch size applies internally. A value of zero disables the internal limit. Each subsequent window must start at the expected offset and match known file size and ETag. Multi-range requests receive 416. A full upstream 200, including a failed If-Range check, is served as a full response. Existing stream settings are preserved.

Partial responses up to 8 MiB are assembled before headers go out. This can add startup or seek latency and uses up to 8 MiB of payload memory per staged request. Exhausted timeouts return 504 and incomplete reads return 502. Larger responses stream progressively through the configured queue. The first chunk is checked before sending headers. Once headers have gone out a later failure aborts the body, logs the missing bytes and leaves recovery to the media client. The server cannot change an already-sent status.

## Coverage and retention

- HTTP routes, Socket.IO actions, background tasks, authentication, metadata, downloads, uploads, extraction, library, subtitles, player and settings write timing or outcome logs. Server function entry and exit go to the debug file. Set `BOLT_TRACE_FUNCTIONS=0` before startup to reduce disk traffic.
- The server file defaults to `curl_bp.log` in the working directory. Override with `BOLT_LOG_PATH`. Each file rotates at 5 MiB with three backups. In Docker the file is inside the container at `/app/curl_bp.log`. Copy logs before replacing a container. Console and Docker logs have separate retention. Server timestamps are UTC. Browser `at_ms` uses epoch milliseconds from the client clock.
- Playback events and a 15-second playing sample reach the server through Socket.IO when connected. Only allowlisted event names and bounded numeric values are accepted, up to 50 events per connection per 10-second window. Offline events stay in the browser until evicted or refreshed.
- Browser export keeps up to 1,000 recent events and 1,000 function or download-progress entries in separate rolling lists. JavaScript trace is optional and persists on that browser. Disable after diagnosis to reduce console traffic. It records function names without arguments.
- Server formatting masks common credentials and URLs. Older application log messages may include filenames or file IDs. Review any logs before sharing. No public log viewer is exposed.
- Deployment prints stage numbers and elapsed seconds. Stage numbers match the comments in `deploy.sh`. The Worker logs origin status, request ID and time to headers. Redeploy the Worker to activate that part.

## Offline checks

From the project root with the application dependencies installed, run the regression tests.

```bash
python -m unittest discover -s tests -v
```

The suite imports the app from an empty working directory and mocks Drive. It does not need Google credentials. Coverage includes byte integrity across windows, timeouts, resumed reads, auth refresh, malformed upstream headers, client closure, redaction and Socket.IO metrics.
