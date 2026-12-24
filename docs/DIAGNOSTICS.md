# Bolt diagnostics

All three production Python scripts, 17 application JavaScript modules, the two inline template scripts, and the deployment shell script now have diagnostic coverage. A searchable code-to-source index is in [diagnostic-codes.json](diagnostic-codes.json).

## Where to find logs

- Backend and browser diagnostic records: stderr/container logs and `bolt_diagnostics.log` (5 MiB, three rotated backups). Legacy `curl_bp.log` is rotated too.
- Browser console: DevTools → Console, filter for `[Bolt]`. Browser errors and important playback and transfer events also go to the same-origin `/client_diagnostics` endpoint, capped at 12 sends/minute per browser and 120 accepted events/minute per server process. The browser allows at most six informational events per minute (three routine events plus three milestone slots); the receiver allows at most 80 informational records per minute. Warnings and errors have reserved capacity. Browser console records remain available even when remote shipping reaches its cap. No external logging services.
- Deployment: `[BOLT_SH_DEPLOY_ERROR]` includes line and exit code, not shell commands.
- See the X-Bolt-Request-ID and X-Bolt-Error-Code response headers for HTTP correlation. A random playback_id correlates multiple stalls in one browser player session.

## Debug mode

Default: INFO and higher; per-function traces are OFF to keep normal playback lightweight.

- Backend: set `BOLT_LOG_LEVEL=DEBUG` before startup (or in deployment environment). Set `BOLT_LOG_FILE` for an alternate log path.
- Browser console: run `BoltDiag.setDebug(true)` for detailed function traces and buffer measurements; disable with `BoltDiag.setDebug(false)`.
- Set `BOLT_CLIENT_LOGS=0` before startup to keep browser diagnostics local only.

## Playback and streaming codes

| Code | Meaning |
| --- | --- |
| BOLT_PLAYBACK_STALL_DETECTED | Actual playback underrun / frozen playhead detected. |
| BOLT_PLAYBACK_RECONNECT_ATTEMPT | Recovery retries reopening the affected media source. |
| BOLT_PLAYBACK_RECOVERED | Playback resumed at the existing timestamp. |
| BOLT_PLAYBACK_RECOVERY_EXHAUSTED | Buffer/retry budget exhausted. |
| BOLT_PLAYBACK_RECOVERY_FAILED | Unexpected recovery exception. |
| BOLT_PLAYBACK_RESERVE_CHECK / BOLT_PLAYBACK_RESERVE_LIMIT | Actual buffer reserve measured or native browser preload limit reached (DEBUG). |
| BOLT_PLAYBACK_AUDIO_RESYNC | External audio alignment correction (DEBUG). |
| BOLT_PLAYBACK_RENDER_FRAME_DROPS / RENDER_FRAME_GAP | Observed dropped frames or unusual frame presentation gap (possible short rendering glitch). |
| BOLT_PLAYBACK_SHORT_VIDEO_WAIT / SHORT_SYNC_OVERLAY | Short native wait or brief video-dimming sync overlay, with duration. |
| BOLT_PLAYBACK_EXTERNAL_AUDIO_PLAY_INTERRUPTED / PLAY_FAILED | Active external audio play attempt interrupted or failed, including safe exception type. |
| BOLT_PLAYBACK_EXTERNAL_AUDIO_UNDERRUN / EXTERNAL_AUDIO_MEDIA_ERROR | External audio buffer underrun or native media error code. |
| BOLT_PLAYBACK_AV_HARD_RESYNC / AV_RATE_CORRECTION / AV_DRIFT_ALIGNED | A/V alignment corrections and measured drift in milliseconds. |
| BOLT_PLAYBACK_AV_SYNC_COMPLETE / AV_SYNC_FAILED_FALLBACK_NATIVE | Sync completion or fallback after external track startup failure. |
| BOLT_JS_RESOURCE_*_LOAD_FAILED | Missing script, style/link, image or track resource; no URL logged. |
| BOLT_PY_STREAM_RECONNECT_ATTEMPT / BOLT_PY_STREAM_RECONNECTED | Upstream Google Drive reconnect attempt / successful reconnect, with offset and status. |
| BOLT_PY_STREAM_STALE_READER | Failed reader was removed. |
| BOLT_PY_STREAM_WARM_BUFFER / BOLT_PY_STREAM_COLD_REQUEST | Range request reused a reader or needed a cold request (DEBUG). |
| BOLT_JS_HTTP_<status> / BOLT_HTTP_<endpoint>_<status> | HTTP response status (client/server). |
| BOLT_JS_UNCAUGHT / BOLT_JS_UNHANDLED_REJECTION | Unhandled browser exceptions or Promise rejections. |

## Drive, transfers and extraction

| Family / example code | Meaning |
| --- | --- |
| BOLT_DRIVE_CREDENTIAL_* | Credentials unavailable, failed loading, or refresh lifecycle (no tokens). |
| BOLT_DRIVE_LIBRARY_LIST_* / METADATA_LOOKUP_* / AUDIO_LIST_* / SUBTITLE_LIST_* | Drive requests, completion counts/page counts and failures. |
| BOLT_DRIVE_HISTORY_* / SUBTITLE_SYNC_* | Drive history and subtitle-offset reads/writes. |
| BOLT_DRIVE_UPSTREAM_* / BOLT_DRIVE_STREAM_* | Upstream HTTP connection/retry/failure, 416 range rejection and actual response-body completion/incomplete/consumer-close events, with byte counts. Consumer close can be normal on seeks or player closure. |
| BOLT_TRANSFER_DIRECT_* / BOLT_TRANSFER_YOUTUBE_* | Source probing/confirmation, download lifecycle, upload and failure. |
| BOLT_TRANSFER_TORRENT_* | Torrent metadata, selection, aria2, pause/cancel, download, and upload lifecycle. |
| BOLT_TRANSFER_UPLOAD_* | Upload start, completion, cancellation or failure with safe byte counts. |
| BOLT_TRANSFER_ZIP_* / BOLT_EXTRACTION_ZIP_* | ZIP download, unpacking, errors and subsequent upload. |
| BOLT_EXTRACTION_AUDIO_* / BOLT_EXTRACTION_SUBTITLE_* / BOLT_EXTRACTION_AUTO_* | ffprobe/FFmpeg, track selection, timeouts, extraction results and auto-extraction queue lifecycle. |

The new operation logs use numeric fields such as `duration_ms`, `bytes_transferred`, `total_bytes`, `item_count`, `failed_count`, `page_count`, `status` and `exit_code` where known. Failures attach the exception type when available. A stream-body complete event means the server delivered the expected byte count to its response generator, not necessarily that every byte reached the decoder. The browser observed states and server operation states are separate.

## Transfer UI lifecycle

`BOLT_TRANSFER_UI_<kind>_<phase>` codes distinguish direct, torrent, YouTube, ZIP and extraction workflows and include request/confirmation, download, upload, extraction, completion, cancellation, pause and error observations. These are browser-observed states; the backend operation events are authoritative for completed work. Dynamic code names use fixed allowlisted phase/kind values, never user-supplied strings.

## Transfer and playback investigation

Filter logs without displaying unrelated requests:

```sh
docker logs -f curl_container 2>&1 | grep -E 'BOLT_(PLAYBACK|DRIVE|TRANSFER|EXTRACTION|PY_STREAM)_'
```

An HTTP 206 response says a partial media response was opened; it does not prove uninterrupted playback or that the entire streamed body was delivered. The HTTP duration measures the Flask request up to response creation, not playback or complete body transfer.

Short frame presentation gaps, frame-drop hints, native buffering, and UI syncing-overlay transitions are useful for investigating a blink. They do not prove that a black frame was shown: browsers do not expose every compositor/rendering fault to JavaScript. Confirm visual symptoms separately. A stall remains a distinct playback underrun/frozen-playhead event.

Generated CALL codes trace function entry, EXC codes mark caught exceptions, RESPONSE codes mark Python error returns, ERR codes identify existing explicit error logs, and REJECT codes identify Promise rejection handlers. Expected queue timeouts and deliberately ignored errors log at DEBUG.

The new structured records retain codes, allowlisted numeric metrics (including frame counts, A/V drift, byte/count totals and durations), request/playback IDs, exception type, and Python source locations only. They do not record request bodies, URLs, credentials, raw exception messages, filenames of user media, or local variable values. Legacy transfer and Drive messages in the touched paths were also sanitized to remove obvious raw URLs, identifiers, filenames and exception text. Other legacy messages outside those paths remain separate. The logger is non-fatal and bounded; it does not change JS fetch responses, exception propagation, media positions, or HTTP response bodies.

## Validation

Run:
```sh
node --test tests/*.test.cjs
python -m unittest discover -s tests -p 'test_*.py'
```

The tests use simulated browser/Drive/HTTP interfaces; production deployment and actual Google Drive playback are separate verification steps.
