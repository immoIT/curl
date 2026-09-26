# Audio Extraction Fix

## Fixed
- Google Drive media URLs are no longer passed directly to FFmpeg for manual/auto audio extraction.
- The source video is downloaded through the authenticated Google Drive API into a seekable temporary file with resumable chunks and retries.
- FFmpeg EAC3/AC3/DTS/TrueHD conversion continues to AAC when `convert_hq` is enabled.
- FFmpeg stderr is captured to a temporary file instead of being discarded, so failures such as `rc=234` now include the real diagnostic in `curl_bp.log`.
- Partial/failed source and extraction files are cleaned up after the extraction task.
- Source download progress is emitted through the existing Socket.IO `download_progress` event with phase `preparing`.
- Existing extraction cancellation, sequential auto-extraction, upload flow, and library update behavior are preserved.

## Expected flow

Google Drive -> authenticated resumable download -> local seekable MKV -> FFmpeg/FFprobe -> extracted audio -> Google Drive upload

## Note
`token.json`, `client_secrets.json`, `.git`, and runtime log/history files are intentionally excluded from the fixed distribution ZIP. Put your own Google Drive credentials back on the server before running it.
