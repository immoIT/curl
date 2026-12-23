# Bolt diagnostics

All three production Python scripts, 17 application JavaScript modules, the two inline template scripts, and the deployment shell script now have diagnostic coverage. A searchable code-to-source index is in [diagnostic-codes.json](diagnostic-codes.json).

## Where to find logs

- Backend and browser diagnostic records: stderr/container logs and `bolt_diagnostics.log` (5 MiB, three rotated backups). Legacy `curl_bp.log` is rotated too.
- Browser console: DevTools → Console, filter for `[Bolt]`. Browser errors and important playback events also go to the same-origin `/client_diagnostics` endpoint, capped at 12 sends/minute per browser and 120/minute per server process. No external logging services.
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
| BOLT_PY_STREAM_RECONNECT_ATTEMPT / BOLT_PY_STREAM_RECONNECTED | Upstream Google Drive reconnect attempt / successful reconnect, with offset and status. |
| BOLT_PY_STREAM_STALE_READER | Failed reader was removed. |
| BOLT_PY_STREAM_WARM_BUFFER / BOLT_PY_STREAM_COLD_REQUEST | Range request reused a reader or needed a cold request (DEBUG). |
| BOLT_JS_HTTP_<status> / BOLT_HTTP_<endpoint>_<status> | HTTP response status (client/server). |
| BOLT_JS_UNCAUGHT / BOLT_JS_UNHANDLED_REJECTION | Unhandled browser exceptions or Promise rejections. |

Generated CALL codes trace function entry, EXC codes mark caught exceptions, RESPONSE codes mark Python error returns, ERR codes identify existing explicit error logs, and REJECT codes identify Promise rejection handlers. Expected queue timeouts and deliberately ignored errors log at DEBUG.

The new structured records retain codes, numeric metrics, request/playback IDs, exception type, and Python source locations only. They do not record request bodies, URLs, credentials, raw exception messages, filenames of user media, or local variable values. Existing legacy logs are separate and may still contain their original detail. The logger is non-fatal and bounded; it does not change JS fetch responses, exception propagation, media positions, or HTTP response bodies.

## Validation

Run:
```sh
node --test tests/diagnostics.test.cjs tests/playback_guard.test.cjs
python -m unittest discover -s tests -p 'test_*.py'
```

The tests use simulated browser/Drive/HTTP interfaces; production deployment and actual Google Drive playback are separate verification steps.
