"""YouTube metadata helpers: no network calls, cookies, or client workarounds."""
import math
import os
import re
from urllib.parse import parse_qs, urlparse

_VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}\Z")
_RESOLUTION = re.compile(r"([1-9][0-9]{1,3})p\Z")
_MEDIA_EXTENSIONS = {".mp4", ".mkv", ".webm", ".mov", ".m4v", ".avi", ".flv", ".ts", ".m4a", ".mp3", ".opus", ".ogg", ".wav", ".flac"}


def normalize_youtube_url(value):
    if not isinstance(value, str):
        raise ValueError("Enter a valid YouTube video URL.")
    value = value.strip()
    if not value or len(value) > 4096 or any(ord(ch) < 32 for ch in value):
        raise ValueError("Enter a valid YouTube video URL.")
    try:
        parsed = urlparse(value)
        host = (parsed.hostname or "").lower()
        port = parsed.port
    except ValueError:
        raise ValueError("Enter a valid YouTube video URL.") from None
    if parsed.scheme not in ("http", "https") or parsed.username or parsed.password or port is not None:
        raise ValueError("Enter a valid YouTube video URL.")
    segments = parsed.path.strip("/").split("/")
    if host in ("youtu.be", "www.youtu.be") and len(segments) == 1:
        video_id = segments[0]
    elif host in ("youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"):
        if parsed.path == "/watch":
            video_id = parse_qs(parsed.query).get("v", [""])[0]
        elif len(segments) == 2 and segments[0] in ("shorts", "live", "embed"):
            video_id = segments[1]
        else:
            video_id = ""
    else:
        video_id = ""
    if not _VIDEO_ID.fullmatch(video_id):
        raise ValueError("Enter a single YouTube video URL, not a playlist or channel.")
    return "https://www.youtube.com/watch?v=" + video_id


def resolution_height(resolution):
    match = _RESOLUTION.fullmatch(str(resolution))
    height = int(match.group(1)) if match else 0
    if not 100 <= height <= 4320:
        raise ValueError("Select an available video quality after fetching again.")
    return height


AUDIO_ONLY = "Audio Only"


def validate_quality(resolution):
    if resolution == AUDIO_ONLY:
        return resolution
    resolution_height(resolution)
    return resolution


def format_selector(resolution):
    if resolution == AUDIO_ONLY:
        return "ba[ext=m4a]/ba/b"
    height = resolution_height(resolution)
    return (f"bv[height={height}][ext=mp4]+ba[ext=m4a]/"
            f"b[height={height}][ext=mp4]/"
            f"bv[height={height}]+ba/b[height={height}]")


def _number(value):
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return 0
    return value if math.isfinite(value) and value > 0 else 0


def _size(fmt, duration):
    exact = _number(fmt.get("filesize"))
    if exact:
        return exact, False
    approx = _number(fmt.get("filesize_approx"))
    if approx:
        return approx, True
    bitrate = _number(fmt.get("tbr")) or _number(fmt.get("vbr")) or _number(fmt.get("abr"))
    return (bitrate * 1000 * duration / 8, True) if bitrate and duration else (0, False)


def available_formats(info):
    """Match the download selector, preserving unknown-size video choices."""
    duration = _number(info.get("duration"))
    formats = [f for f in (info.get("formats") or []) if isinstance(f, dict)
               and f.get("url") and not f.get("has_drm")]
    def has_video(f):
        return f.get("vcodec") not in (None, "none", "")
    def has_audio(f):
        return f.get("acodec") not in (None, "none", "")
    def best(items):
        return items[-1] if items else None
    audios = [f for f in formats if not has_video(f) and has_audio(f)]
    heights = sorted({int(f["height"]) for f in formats if has_video(f)
                      and isinstance(f.get("height"), int) and 100 <= f["height"] <= 4320})
    result = []
    for height in heights:
        video = [f for f in formats if has_video(f) and f.get("height") == height]
        separate = [f for f in video if not has_audio(f)]
        combined = [f for f in video if has_audio(f)]
        mp4_video = best([f for f in separate if f.get("ext") == "mp4"])
        m4a_audio = best([f for f in audios if f.get("ext") == "m4a"])
        mp4_combined = best([f for f in combined if f.get("ext") == "mp4"])
        if mp4_video is not None and m4a_audio is not None:
            selected = [mp4_video, m4a_audio]
        elif mp4_combined is not None:
            selected = [mp4_combined]
        elif separate and audios:
            selected = [separate[-1], audios[-1]]
        elif combined:
            selected = [combined[-1]]
        else:
            continue
        sizes = [_size(f, duration) for f in selected]
        total = sum(size for size, _ in sizes)
        size_label = (("~" if any(approx for _, approx in sizes) else "") +
                      f"{total / (1024 * 1024):.2f} MB") if all(size for size, _ in sizes) else "Unknown size"
        result.append({"res": f"{height}p", "size": size_label})
    if audios or any(has_audio(f) and has_video(f) for f in formats):
        # Combined streams can be converted to audio; do not label the combined
        # file size as audio size. Only estimate from source audio bitrate.
        chosen = best([f for f in audios if f.get("ext") == "m4a"]) or best(audios)
        if chosen and chosen.get("ext") == "m4a":
            size, approx = _size(chosen, duration)
        else:
            chosen = chosen or best([f for f in formats if has_audio(f) and has_video(f)])
            abr = _number(chosen.get("abr"))
            size, approx = (abr * 1000 * duration / 8, True) if abr and duration else (0, False)
        label = (("~" if approx else "") + f"{size / (1024 * 1024):.2f} MB") if size else "Unknown size"
        result.append({"res": AUDIO_ONLY, "size": label})
    return result


def public_error(error):
    message = str(error).lower()
    if "not a bot" in message or "sign in to confirm" in message:
        return ("verification_required", "YouTube requires sign-in verification from this server. Source access was refused.")
    if "private video" in message or "age-restricted" in message or "members-only" in message:
        return ("access_restricted", "This video is restricted or requires authorized access.")
    if "requested format" in message or "no video formats" in message:
        return ("format_unavailable", "No matching video quality is available. Fetch the video formats again.")
    if "unavailable" in message or "removed" in message:
        return ("video_unavailable", "This video is unavailable.")
    if "timeout" in message or "timed out" in message:
        return ("upstream_timeout", "YouTube did not respond. Try again later.")
    if "403" in message or "429" in message or "forbidden" in message:
        return ("upstream_rejected", "YouTube refused the request. Try again only when source access is available.")
    return ("youtube_error", "YouTube request failed. Check the server diagnostics.")


def final_media_file(directory, info, audio_only=False):
    root = os.path.realpath(directory)
    extensions = {".m4a"} if audio_only else _MEDIA_EXTENSIONS - {".m4a", ".mp3", ".opus", ".ogg", ".wav", ".flac"}
    candidates = []
    for path in [info.get("filepath")] + [
            f.get("filepath") for f in (info.get("requested_downloads") or []) if isinstance(f, dict)]:
        if not isinstance(path, str):
            continue
        real = os.path.realpath(path)
        if (os.path.commonpath([root, real]) == root and os.path.isfile(real)
                and os.path.splitext(real)[1].lower() in extensions):
            candidates.append(real)
    files = sorted(set(candidates))
    if len(files) == 1:
        return files[0]
    if not files:
        files = [os.path.join(root, name) for name in os.listdir(root)
                 if os.path.isfile(os.path.join(root, name)) and not os.path.islink(os.path.join(root, name))
                 and os.path.splitext(name)[1].lower() in extensions
                 and not re.search(r"\.f[^.]+\.[^.]+$", name)]
    if len(files) != 1:
        raise RuntimeError("Could not identify the completed video output")
    return files[0]
