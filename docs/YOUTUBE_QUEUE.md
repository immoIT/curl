# Bolt YouTube queue and format handling

This implementation keeps Bolt's existing Flask/Socket.IO API, Drive library, and user interface. It is original code inspired by the durable job and format concepts of MeTube, not a copy of its implementation.

- The YouTube queue stores canonical video URLs, selected quality, status and timestamps in a local SQLite database. It contains no credentials, cookies or remote signed media URLs.
- The default concurrent YouTube transfer limit is 2. Set BOLT_YOUTUBE_CONCURRENCY to a value from 1 to 4 to override it. Up to 64 nonterminal entries are accepted. Pending, paused, running and interrupted jobs count toward this limit.
- Download and upload use one bounded worker slot; queue, pause and cancel status are emitted through existing socket events. The separate /youtube/queue endpoint shows recent job states without source URLs.
- A restart restores pre-upload interrupted jobs as paused. Press Resume to start the download from the beginning. Completed jobs are not replayed. A job that was uploading is marked upload_interrupted and must be reviewed in the Drive library before manually resubmitting; this avoids duplicate files.
- Production deployment mounts a named Docker volume at /app/data/youtube, so records survive ordinary container replacement on that host. A GitHub Actions TG runner's volume survives only on the same runner; the next independent session uses fresh local state, not the production queue. No private queue state is synced into the shared Drive library.
- Available source qualities are returned dynamically and exact video heights are preserved. Audio Only selects an available audio source and produces M4A via FFmpeg. Combined-source file sizes are never presented as exact audio sizes.
- Inputs are limited to canonical single YouTube URLs; reject credentials, explicit ports, malformed URLs, playlist-only URLs and unrecognized hosts. No new extraction providers, credential exports, or access-control workarounds.
- Only use media you are authorized to download. Source verification refusals remain explicit errors, independent of scheduling and conversion.

Tests use mocked transfers and a local synthetic audio fixture, not protected media or live Drive uploads.
