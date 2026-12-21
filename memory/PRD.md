# Bolt Downloader – PRD / Work Log

## Original problem (Dec 2026)
"jab library mei se video play karte hai to starting mei smooth play hoti hai phir ek bar stuck hoti hai phir smooth play hoti hai esko deeply check karo kya reason hai and fix karo"
User: stall at random time, in browser, only big/long videos, files stream from Google Drive; check streaming settings too.

## Architecture
Flask + Flask-SocketIO (py/curl.py), gunicorn gthread in Docker, nginx gatekeeper, Cloudflare quick tunnel + Worker. Videos stream via /stream_drive/<id> proxying Google Drive.

## Root cause found
- Every browser range request was capped at 8MB and each segment opened a NEW Google Drive request (full Drive round-trip each time). Big HD files => reconnect every few seconds; one slow reconnect drained browser buffer => one-time stall at random time.
- gunicorn had only 4 threads shared by Socket.IO polling, video, external audio, subtitles, APIs.
- nginx buffered streams to disk on a box doing heavy download I/O.

## Implemented (2026-12-21)
- _DriveReader: persistent sequential Drive connection with read-ahead; next segment served instantly (tested: 120MB file 15 Drive requests/22.6s wait -> 1 request/1.5s).
- Cold-path retry for transient Drive errors; atomic token.json writes.
- New defaults: chunk 512KB, max range 32MB, prefetch queue 32 (16MB read-ahead), read timeout 10s; presets updated in settings UI.
- Dockerfile gunicorn threads 4 -> 64; deploy.sh nginx streaming location with proxy_buffering off + proper Connection upgrade map.

## Backlog
- P2: skip warm reader whose upstream died while idle (rare truncated 206; browser retries)
- P2: HEAD /download_drive served from metadata
- P2: external audio track drift auto-correction during playback
