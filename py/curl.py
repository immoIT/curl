# ============================================================================
# IMPORTS & DEPENDENCIES
# ============================================================================

from flask import Blueprint, request, render_template, jsonify, Response
from flask_socketio import emit
import requests
from requests.adapters import HTTPAdapter
import os
import uuid
import time
import re
import json
import mimetypes
import psutil
import threading
import queue
import tempfile
import yt_dlp
import io
import shutil
import subprocess
import glob
import zipfile
import selectors
from datetime import datetime, timedelta
from urllib.parse import urlparse, unquote, parse_qs

from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build
from googleapiclient.http import MediaFileUpload, MediaIoBaseDownload
from googleapiclient.errors import HttpError
import logging
from .diagnostics import (
    elapsed, install_http, logger, playback_report, socket_event, trace, traced, worker_thread,
)

# ============================================================================
# RUNTIME FLAGS, PATHS & APPLICATION CONFIGURATION
# ============================================================================

curl_bp = Blueprint('curl', __name__)
install_http(curl_bp)

socketio_instance = None

ARIA2_AVAILABLE = shutil.which("aria2c") is not None

FFMPEG_AVAILABLE = shutil.which("ffmpeg") is not None
FFPROBE_AVAILABLE = shutil.which("ffprobe") is not None

VIDEO_EXTENSIONS = ('.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.flv', '.3gp', '.wmv', '.ts')
DOWNLOAD_DIR = "downloads"
COOKIES_FILE = "cookies.txt"
HISTORY_FILENAME = "bolt_history.json"
SUBTITLE_SYNC_FILENAME = "bolt_subtitle_sync.json"
DOWNLOADS_FOLDER_NAME = "downloads"
TOKEN_PATH = 'token.json'
SCOPES = ['https://www.googleapis.com/auth/drive']

STREAM_SETTINGS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "stream_settings.json")

DEFAULT_STREAM_SETTINGS = {
    "chunk_size_kb": 256,
    "max_range_mb": 8,
    "prefetch_queue_size": 16,
    "connect_timeout": 10,
    "read_timeout": 15,
    "max_retries": 5,
    "retry_chunks": 4,
    "metadata_cache_ttl": 300,
    "metadata_cache_max": 200,
}

STREAM_SETTINGS_BOUNDS = {
    "chunk_size_kb": (64, 2048),
    "max_range_mb": (0, 64),
    "prefetch_queue_size": (4, 64),
    "connect_timeout": (3, 60),
    "read_timeout": (5, 120),
    "max_retries": (1, 20),
    "retry_chunks": (1, 20),
    "metadata_cache_ttl": (30, 3600),
    "metadata_cache_max": (50, 1000),
}

_stream_settings_lock = threading.Lock()

@traced
def _sanitize_stream_settings(raw):
    clean = dict(DEFAULT_STREAM_SETTINGS)
    if not isinstance(raw, dict):
        return clean
    for key, (low, high) in STREAM_SETTINGS_BOUNDS.items():
        if key in raw:
            try:
                val = int(raw[key])
                clean[key] = max(low, min(high, val))
            except (TypeError, ValueError):
                pass
    return clean

@traced
def _load_stream_settings():
    if not os.path.exists(STREAM_SETTINGS_FILE):
        return dict(DEFAULT_STREAM_SETTINGS)
    try:
        with open(STREAM_SETTINGS_FILE, "r", encoding="utf-8") as f:
            return _sanitize_stream_settings(json.load(f))
    except Exception:
        logger.exception("Failed to load stream_settings.json; using defaults")
        return dict(DEFAULT_STREAM_SETTINGS)

@traced
def _save_stream_settings(settings_dict):
    with open(STREAM_SETTINGS_FILE, "w", encoding="utf-8") as f:
        json.dump(settings_dict, f, indent=2)

stream_settings = _load_stream_settings()

@traced
def get_stream_config():
    with _stream_settings_lock:
        s = dict(stream_settings)
    return {
        "chunk_size": s["chunk_size_kb"] * 1024,
        "max_range_bytes": s["max_range_mb"] * 1024 * 1024,
        "prefetch_queue_size": s["prefetch_queue_size"],
        "connect_timeout": s["connect_timeout"],
        "read_timeout": s["read_timeout"],
        "max_retries": s["max_retries"],
        "retry_chunks": s["retry_chunks"],
        "metadata_cache_ttl": s["metadata_cache_ttl"],
        "metadata_cache_max": s["metadata_cache_max"],
    }

# ============================================================================
# STREAMING, CACHE & DOWNLOAD STATE
# ============================================================================

_metadata_cache = {}
_metadata_cache_lock = threading.Lock()

_stream_session = requests.Session()
_stream_adapter = HTTPAdapter(pool_connections=20, pool_maxsize=32)
_stream_session.mount("https://", _stream_adapter)

active_downloads = {}
download_history = []
subtitle_syncs = {}
subtitle_sync_lock = threading.Lock()

auto_extraction_jobs = {}
auto_extraction_lock = threading.Lock()
manual_extraction_lock = threading.Lock()


# ============================================================================
# GOOGLE DRIVE AUTHENTICATION & HISTORY
# ============================================================================

@traced
def get_credentials():
    creds = None
    if os.path.exists(TOKEN_PATH):
        try:
            creds = Credentials.from_authorized_user_file(TOKEN_PATH, SCOPES)
        except Exception as exc:
            logger.warning("credential_read_failed type=%s", type(exc).__name__)
            return None
    if not creds or not creds.valid:
        if creds and creds.expired and creds.refresh_token:
            try:
                creds.refresh(Request())
                with open(TOKEN_PATH, 'w') as token:
                    token.write(creds.to_json())
            except Exception as exc:
                logger.warning("credential_refresh_failed type=%s", type(exc).__name__)
                return None
        else:
            return None
    return creds
@traced
def get_gdrive_service():
    creds = get_credentials()
    if not creds: return None
    return build('drive', 'v3', credentials=creds)
@traced
def load_history_from_drive():
    global download_history
    service = get_gdrive_service()
    if not service:
        download_history = []
        return
    try:
        results = service.files().list(q=f"name='{HISTORY_FILENAME}' and trashed=false", fields="files(id)").execute()
        files = results.get('files', [])
        if files:
            file_id = files[0]['id']
            drive_req = service.files().get_media(fileId=file_id)
            fh = io.BytesIO()
            downloader = MediaIoBaseDownload(fh, drive_req)
            done = False
            while done is False:
                status, done = downloader.next_chunk()
            fh.seek(0)
            content = fh.read().decode('utf-8')
            if content.strip():
                download_history = json.loads(content)
            else:
                download_history = []
        else:
            download_history = []
    except Exception as e:
        logger.exception("Error loading history from Drive")
        download_history = []
@traced
def sync_history_to_drive():
    global download_history
    service = get_gdrive_service()
    if not service: return
    try:
        with open("temp_history.json", "w") as f:
            json.dump(download_history, f, indent=4)
        media = MediaFileUpload("temp_history.json", mimetype='application/json')
        results = service.files().list(q=f"name='{HISTORY_FILENAME}' and trashed=false", fields="files(id)").execute()
        files = results.get('files', [])
        if files:
            service.files().update(fileId=files[0]['id'], media_body=media).execute()
        else:
            service.files().create(body={'name': HISTORY_FILENAME}, media_body=media).execute()
        if os.path.exists("temp_history.json"):
            os.remove("temp_history.json")
    except Exception:
        logger.exception("sync_history_to_drive failed")
load_history_from_drive()


# ============================================================================
# SUBTITLE SYNC PERSISTENCE
# ============================================================================

@traced
def _load_subtitle_syncs_from_drive():
    """Load per-video subtitle offsets from a small Drive-backed JSON file."""
    global subtitle_syncs
    service = get_gdrive_service()
    if not service:
        subtitle_syncs = {}
        return
    try:
        results = service.files().list(
            q=f"name='{SUBTITLE_SYNC_FILENAME}' and trashed=false",
            fields="files(id)",
            pageSize=10
        ).execute()
        files = results.get('files', [])
        if not files:
            subtitle_syncs = {}
            return
        file_id = files[0]['id']
        fh = io.BytesIO()
        downloader = MediaIoBaseDownload(fh, service.files().get_media(fileId=file_id))
        done = False
        while not done:
            _, done = downloader.next_chunk()
        fh.seek(0)
        raw = fh.read().decode('utf-8')
        data = json.loads(raw) if raw.strip() else {}
        subtitle_syncs = {str(k): float(v) for k, v in data.items()} if isinstance(data, dict) else {}
    except Exception:
        logger.exception("Failed to load subtitle syncs from Drive")
        subtitle_syncs = {}
@traced
def _save_subtitle_syncs_to_drive():
    """Persist the complete per-video subtitle offset map to Google Drive."""
    service = get_gdrive_service()
    if not service:
        return False
    temp_path = None
    try:
        temp_path = os.path.join(DOWNLOAD_DIR, f".subtitle_sync_{uuid.uuid4().hex}.json")
        with open(temp_path, 'w', encoding='utf-8') as f:
            json.dump(subtitle_syncs, f, indent=2, sort_keys=True)
        media = MediaFileUpload(temp_path, mimetype='application/json')
        results = service.files().list(
            q=f"name='{SUBTITLE_SYNC_FILENAME}' and trashed=false",
            fields="files(id)",
            pageSize=10
        ).execute()
        files = results.get('files', [])
        if files:
            service.files().update(fileId=files[0]['id'], media_body=media).execute()
        else:
            service.files().create(body={'name': SUBTITLE_SYNC_FILENAME}, media_body=media).execute()
        return True
    except Exception:
        logger.exception("Failed to save subtitle syncs to Drive")
        return False
    finally:
        if temp_path and os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except OSError:
                pass
_load_subtitle_syncs_from_drive()

if not os.path.exists(DOWNLOAD_DIR):
    try:
        os.makedirs(DOWNLOAD_DIR)
    except Exception:
        pass
VIDEO_FORMATS = {"360p": "134", "480p": "135", "720p": "136", "1080p": "137"}


# ============================================================================
# YOUTUBE / YT-DLP CONFIGURATION & FILE METADATA
# ============================================================================

@traced
def get_ydl_opts(is_download=False, res_id=None):
    opts = {
        "quiet": True,
        "no_warnings": True,
        "source_address": "0.0.0.0",
        "cachedir": False,
        "headers": {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}
    }
    if os.path.exists(COOKIES_FILE):
        opts['cookiefile'] = COOKIES_FILE
    if is_download:
        opts.update({
            "format": f"{res_id}+bestaudio/best",
            "merge_output_format": "mp4",
            "outtmpl": os.path.join(DOWNLOAD_DIR, "%(title)s - %(format_note)s.%(ext)s"),
        })
    return opts
@traced
def get_file_metadata(file_id):
    try:
        service = get_gdrive_service()
        if not service: return {"name": "Unknown"}
        file = service.files().get(fileId=file_id, fields="name, mimeType, size, videoMediaMetadata").execute()
        return file
    except Exception:
        logger.exception(f"get_file_metadata failed for file_id={file_id}")
        return {"name": "Unknown"}

# ============================================================================
# AUDIO EXTRACTION ENGINE
# ============================================================================

@traced
def _format_audio_channels(stream):
    layout = str(stream.get("channel_layout") or "").strip()
    if layout:
        m = re.search(r"(\d+\.\d+)", layout)
        if m:
            return m.group(1)
        if layout.lower() == "stereo":
            return "2.0"
        if layout.lower() == "mono":
            return "1.0"
        return layout.upper()
    ch = stream.get("channels")
    try:
        ch_int = int(ch)
        if ch_int == 1:
            return "1.0"
        if ch_int == 2:
            return "2.0"
        if ch_int == 6:
            return "5.1"
        if ch_int == 8:
            return "7.1"
        if ch_int > 0:
            return f"{ch_int}ch"
    except (TypeError, ValueError):
        pass
    return ""

@traced
def probe_audio_from_url(video_url, headers=None, controller=None, convert_hq=False):
    if not FFMPEG_AVAILABLE or not FFPROBE_AVAILABLE:
        logger.error("Audio probe unavailable: ffmpeg/ffprobe missing")
        return [], 0.0
    final_headers_args = []
    if headers:
        header_str = "".join(f"{k}: {v}\r\n" for k, v in headers.items())
        if header_str:
            final_headers_args = ["-headers", header_str]
    http_options_seekable = [
        "-seekable", "1",
        "-reconnect", "1",
        "-reconnect_streamed", "1",
        "-reconnect_on_network_error", "1",
        "-reconnect_on_http_error", "429,500,502,503,504",
        "-reconnect_delay_max", "10",
    ]
    http_options_streamed = [
        "-seekable", "0",
        "-reconnect", "1",
        "-reconnect_streamed", "1",
        "-reconnect_on_network_error", "1",
        "-reconnect_on_http_error", "429,500,502,503,504",
        "-reconnect_delay_max", "10",
    ]
    if controller and controller.is_cancelled:
        return [], 0.0
    try:
        probe_cmd = [
            "ffprobe", "-v", "error",
            "-rw_timeout", "90000000",
            "-analyzeduration", "20M", "-probesize", "20M",
            *http_options_seekable,
            *final_headers_args,
            "-print_format", "json", "-show_format", "-show_streams",
            "-select_streams", "a", video_url
        ]
        probe = subprocess.run(
            probe_cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=90
        )
        if probe.returncode != 0:
            first_error = probe.stderr[-4000:]
            logger.warning(
                "Seekable FFprobe failed; retrying with non-seekable HTTP stream for %s: %s",
                video_url, first_error
            )
            probe_cmd = [
                "ffprobe", "-v", "error",
                "-rw_timeout", "90000000",
                "-analyzeduration", "20M", "-probesize", "20M",
                *http_options_streamed, *final_headers_args,
                "-print_format", "json", "-show_format", "-show_streams",
                "-select_streams", "a", video_url
            ]
            probe = subprocess.run(
                probe_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, timeout=90
            )
            if probe.returncode != 0:
                logger.error("Audio probe failed for %s: %s",
                             video_url, probe.stderr[-4000:])
                return [], 0.0
        probe_data = json.loads(probe.stdout or "{}")
    except subprocess.TimeoutExpired:
        logger.error("Audio probe timed out for %s", video_url)
        return [], 0.0
    except Exception:
        logger.exception("Audio probe failed for %s", video_url)
        return [], 0.0

    audio_streams = probe_data.get("streams", [])
    if not audio_streams:
        logger.warning("No audio streams found for %s", video_url)
        return [], 0.0
    try:
        total_duration = float(probe_data.get("format", {}).get("duration") or 0)
    except (TypeError, ValueError):
        total_duration = 0.0

    HQ_CODECS = {"ac3", "eac3", "dts", "truehd"}
    ext_map = {
        "aac": ".m4a", "mp3": ".mp3", "opus": ".ogg",
        "flac": ".flac", "vorbis": ".ogg", "ac3": ".ac3",
        "eac3": ".eac3", "dts": ".dts", "truehd": ".thd"
    }
    copy_codecs = set(ext_map)

    tracks = []
    used_langs = set()
    for i, stream in enumerate(audio_streams):
        codec = str(stream.get("codec_name", "unknown")).lower()
        tags = stream.get("tags") or {}
        raw_lang = str(tags.get("language") or f"track{i+1}").strip()
        safe_lang = re.sub(r"[^A-Za-z0-9_-]+", "_", raw_lang)[:40] or f"track{i+1}"
        raw_title = str(tags.get("title") or "").strip()

        if convert_hq and codec in HQ_CODECS:
            extension = ".m4a"
            codec_args = ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]
        elif codec in copy_codecs:
            extension = ext_map[codec]
            codec_args = ["-c:a", "copy"]
        else:
            extension = ".m4a"
            codec_args = ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]

        candidate_lang = safe_lang
        counter = 2
        while candidate_lang.lower() in used_langs:
            candidate_lang = f"{safe_lang}{counter}"
            counter += 1
        used_langs.add(candidate_lang.lower())

        tracks.append({
            "index": i,
            "lang": safe_lang.upper(),
            "safe_lang": safe_lang,
            "title": raw_title,
            "codec": codec.upper(),
            "channels": _format_audio_channels(stream),
            "extension": extension,
            "codec_args": codec_args,
            "filename": f"audio-track-{candidate_lang}{extension}",
        })
    return tracks, total_duration

@traced
def extract_audio_from_url(video_url, socketio=None, download_id=None, headers=None,
                         convert_hq=False, controller=None, output_dir=None,
                         selected_tracks=None, total_duration=None):
    """Extract audio streams directly from a remote media URL.

    The source remains remote: FFmpeg uses authenticated HTTP range streaming
    with reconnects and falls back to non-seekable HTTP streaming. No full
    local source copy is downloaded.

    When selected_tracks is provided, only those pre-probed tracks are extracted.
    Otherwise, all audio streams are probed and extracted.
    """
    if not FFMPEG_AVAILABLE or not FFPROBE_AVAILABLE:
        logger.error("Audio extraction unavailable: ffmpeg/ffprobe missing")
        return []
    target_dir = output_dir if output_dir else DOWNLOAD_DIR
    os.makedirs(target_dir, exist_ok=True)
    final_headers_args = []
    if headers:
        header_str = "".join(f"{k}: {v}\r\n" for k, v in headers.items())
        if header_str:
            final_headers_args = ["-headers", header_str]
    http_options_seekable = [
        "-seekable", "1",
        "-reconnect", "1",
        "-reconnect_streamed", "1",
        "-reconnect_on_network_error", "1",
        "-reconnect_on_http_error", "429,500,502,503,504",
        "-reconnect_delay_max", "10",
    ]
    http_options_streamed = [
        "-seekable", "0",
        "-reconnect", "1",
        "-reconnect_streamed", "1",
        "-reconnect_on_network_error", "1",
        "-reconnect_on_http_error", "429,500,502,503,504",
        "-reconnect_delay_max", "10",
    ]
    @traced
    def cancelled():
        return bool(controller and controller.is_cancelled)
    try:
        if selected_tracks is None:
            tracks_to_extract, probed_duration = probe_audio_from_url(
                video_url, headers=headers, controller=controller, convert_hq=convert_hq
            )
            if total_duration is None:
                total_duration = probed_duration
        else:
            tracks_to_extract = list(selected_tracks)
            total_duration = float(total_duration or 0.0)

        if not tracks_to_extract:
            return []

        extracted_files = []
        estimated_bitrate = 192000
        total_tracks = len(tracks_to_extract)
        total_estimated_size = max(
            1, int(total_duration * (estimated_bitrate / 8)) * total_tracks
        )
        completed_estimated = 0
        for pos, track in enumerate(tracks_to_extract):
            if cancelled():
                return []
            stream_idx = track["index"]
            codec = track["codec"].lower()
            lang = track["safe_lang"]
            codec_args = track["codec_args"]
            audio_filename = track["filename"]
            audio_path = os.path.join(target_dir, audio_filename)
            try:
                if os.path.exists(audio_path):
                    os.remove(audio_path)
            except OSError:
                pass
            cmd_attempts = [
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
                 "-rw_timeout", "180000000", *http_options_seekable, *final_headers_args,
                 "-i", video_url, "-map", f"0:a:{stream_idx}", "-vn", *codec_args,
                 "-progress", "pipe:1", "-nostats", audio_path],
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
                 "-rw_timeout", "180000000", *http_options_streamed, *final_headers_args,
                 "-i", video_url, "-map", f"0:a:{stream_idx}", "-vn", *codec_args,
                 "-progress", "pipe:1", "-nostats", audio_path],
            ]
            logger.info(
                "Manual extraction track %s/%s (stream 0:a:%s): %s codec=%s lang=%s",
                pos + 1, total_tracks, stream_idx, video_url, codec, lang
            )
            process = None
            final_return_code = 1
            final_diagnostic = ""
            for attempt_no, cmd in enumerate(cmd_attempts, 1):
                try:
                    if attempt_no > 1:
                        logger.warning(
                            "Retrying FFmpeg track %s/%s using non-seekable HTTP streaming",
                            pos + 1, total_tracks
                        )
                        try:
                            if os.path.exists(audio_path):
                                os.remove(audio_path)
                        except OSError:
                            pass
                    stderr_capture = tempfile.TemporaryFile(mode="w+b")
                    process = subprocess.Popen(
                        cmd, stdout=subprocess.PIPE, stderr=stderr_capture,
                        stdin=subprocess.DEVNULL, text=True, bufsize=1
                    )
                    if controller:
                        controller.process = process
                    last_emit = 0.0
                    start_time = time.time()
                    last_progress_time = start_time
                    selector = selectors.DefaultSelector()
                    selector.register(process.stdout, selectors.EVENT_READ)
                    current_seconds = 0.0
                    try:
                        while True:
                            if cancelled():
                                process.terminate()
                                try:
                                    process.wait(timeout=5)
                                except subprocess.TimeoutExpired:
                                    process.kill(); process.wait(timeout=5)
                                return []
                            events = selector.select(timeout=1.0)
                            now = time.time()
                            if events:
                                for key, _ in events:
                                    line = key.fileobj.readline()
                                    if not line:
                                        continue
                                    last_progress_time = now
                                    line = line.strip()
                                    if line.startswith("out_time_ms="):
                                        try:
                                            current_seconds = max(0.0, int(line.split("=", 1)[1]) / 1_000_000)
                                        except (ValueError, IndexError):
                                            continue
                                        track_pct = min(current_seconds / total_duration * 100, 100) if total_duration > 0 else 0.0
                                        overall_pct = ((pos + track_pct / 100.0) / total_tracks * 100)
                                        if socketio and download_id and now - last_emit >= 0.8:
                                            elapsed = max(now - start_time, 0.1)
                                            track_estimated = max(int(total_duration * estimated_bitrate / 8), 1)
                                            est_done = min(total_estimated_size, completed_estimated + int(track_estimated * track_pct / 100))
                                            speed = max(est_done - completed_estimated, 0) / elapsed
                                            remaining = max(total_estimated_size - est_done, 0)
                                            eta = remaining / speed if speed > 0 else 0
                                            status = {
                                                "download_id": download_id,
                                                "filename": f"Extracting audio {pos+1}/{total_tracks}: {audio_filename}",
                                                "source_filename": getattr(controller, "source_filename", ""),
                                                "file_id": getattr(controller, "file_id", ""),
                                                "mode": "extract", "phase": "extracting",
                                                "percentage": min(overall_pct, 99.9),
                                                "speed": format_speed(speed), "eta": format_time(eta),
                                                "downloaded": est_done, "total_size": total_estimated_size
                                            }
                                            if controller: controller.last_status = status
                                            socketio.emit("download_progress", status)
                                            last_emit = now
                            if process.poll() is not None:
                                break
                            if now - last_progress_time > 180:
                                process.terminate()
                                try: process.wait(timeout=5)
                                except subprocess.TimeoutExpired:
                                    process.kill(); process.wait(timeout=5)
                                raise RuntimeError(f"Audio extraction timed out on track {pos+1}")
                    finally:
                        selector.close()
                    final_return_code = process.wait(timeout=10)
                    stderr_capture.seek(0)
                    final_diagnostic = stderr_capture.read().decode("utf-8", errors="replace")[-12000:].strip()
                    stderr_capture.close()
                    if final_return_code == 0 and os.path.exists(audio_path) and os.path.getsize(audio_path) > 0:
                        break
                    logger.error(
                        "ffmpeg failed for track %s attempt %s: rc=%s\nFFmpeg diagnostic:\n%s",
                        pos + 1, attempt_no, final_return_code, final_diagnostic or "(no diagnostic)"
                    )
                except Exception as exc:
                    final_return_code = 1
                    final_diagnostic = str(exc)
                    logger.exception("FFmpeg attempt %s failed for track %s", attempt_no, pos + 1)
                finally:
                    if controller:
                        controller.process = None
                    try:
                        if 'stderr_capture' in locals() and stderr_capture:
                            stderr_capture.close()
                    except Exception:
                        pass
            if final_return_code != 0:
                try:
                    if os.path.exists(audio_path):
                        os.remove(audio_path)
                except OSError:
                    pass
                continue
            if os.path.exists(audio_path) and os.path.getsize(audio_path) > 0:
                extracted_files.append(audio_path)
                completed_estimated += max(int(total_duration * estimated_bitrate / 8), 1)
            else:
                logger.error("ffmpeg reported success but output is missing: %s", audio_path)
        return extracted_files
    except Exception:
        logger.exception("Stream Extraction Error for %s", video_url)
        return []

# ============================================================================
# AUDIO EXTRACTION TASK & DRIVE UPLOAD
# ============================================================================

@traced
def extraction_task(download_id, file_id, filename, socketio, convert_hq=False, allow_select=True):
    logger.info(
        "extraction_task started: download_id=%s file_id=%s filename=%s allow_select=%s",
        download_id, file_id, filename, allow_select
    )
    controller = DownloadController(download_id, f"drive://{file_id}", mode="extract")
    controller.file_id = file_id
    controller.source_filename = filename
    controller.selection_event = threading.Event()
    controller.selected_audio_indices = None
    controller.available_audio_tracks = []
    controller.last_status = {
        "download_id": download_id, "filename": filename,
        "source_filename": filename, "file_id": file_id,
        "mode": "extract", "phase": "probing", "percentage": 0,
        "speed": "Fetching audio...", "eta": "--", "downloaded": 0, "total_size": 0
    }
    active_downloads[download_id] = controller
    @traced
    def emit_error(message):
        if socketio and not controller.is_cancelled:
            socketio.emit("download_error", {
                "download_id": download_id, "filename": filename,
                "file_id": file_id, "mode": "extract", "error": str(message)
            })
    try:
        if socketio:
            socketio.emit("download_progress", controller.last_status)
        service = get_gdrive_service()
        if not service:
            emit_error("Google Drive authentication/service unavailable")
            return
        try:
            file_meta = service.files().get(fileId=file_id, fields="parents,name").execute()
            parents = file_meta.get("parents") or []
            folder_id = parents[0] if parents else None
        except Exception as e:
            logger.exception("extraction_task: failed to get parent for %s", file_id)
            emit_error(f"Unable to read source file: {e}")
            return
        if not folder_id:
            emit_error("Parent folder not found")
            return
        if controller.is_cancelled:
            return
        creds = get_credentials()
        if not creds:
            emit_error("Google Drive authentication failed")
            return
        source_url = f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media"
        source_headers = {
            "Authorization": f"Bearer {creds.token}",
            "User-Agent": "BoltDownloader/1.0",
        }
        tracks, total_duration = probe_audio_from_url(
            source_url, headers=source_headers, controller=controller, convert_hq=convert_hq
        )
        if controller.is_cancelled:
            return
        if not tracks:
            emit_error("No audio streams found in this video. Check curl_bp.log for the FFprobe diagnostic.")
            return

        selected_tracks = tracks
        if allow_select and len(tracks) > 1:
            controller.available_audio_tracks = tracks
            ui_tracks = [
                {
                    "index": t["index"],
                    "lang": t["lang"],
                    "title": t["title"],
                    "codec": t["codec"],
                    "channels": t["channels"],
                    "filename": t["filename"],
                }
                for t in tracks
            ]
            select_status = {
                "download_id": download_id, "filename": filename,
                "source_filename": filename, "file_id": file_id,
                "mode": "extract", "phase": "select_audio", "percentage": 0,
                "speed": f"{len(ui_tracks)} found", "eta": "Select",
                "downloaded": "0", "total_size": str(len(ui_tracks)),
                "audio_tracks": ui_tracks
            }
            controller.last_status = select_status
            if socketio:
                socketio.emit("download_progress", select_status)

            wait_deadline = time.time() + 900
            while not controller.selection_event.is_set():
                if controller.is_cancelled:
                    return
                if time.time() > wait_deadline:
                    emit_error("Audio track selection timed out.")
                    return
                controller.selection_event.wait(timeout=1.0)

            if controller.is_cancelled:
                return

            chosen_indices = controller.selected_audio_indices or set()
            selected_tracks = [t for t in tracks if t["index"] in chosen_indices]
            if not selected_tracks:
                emit_error("No audio tracks selected.")
                return

            # Re-normalize filenames for the selected subset cleanly
            used_selected_langs = set()
            normalized_selected = []
            for t in selected_tracks:
                base_lang = t["safe_lang"]
                cand_lang = base_lang
                cnt = 2
                while cand_lang.lower() in used_selected_langs:
                    cand_lang = f"{base_lang}{cnt}"
                    cnt += 1
                used_selected_langs.add(cand_lang.lower())
                t_copy = dict(t)
                t_copy["filename"] = f"audio-track-{cand_lang}{t['extension']}"
                normalized_selected.append(t_copy)
            selected_tracks = normalized_selected

            creds = get_credentials()
            if not creds:
                emit_error("Google Drive authentication failed")
                return
            source_headers["Authorization"] = f"Bearer {creds.token}"

        starting_status = {
            "download_id": download_id, "filename": filename,
            "source_filename": filename, "file_id": file_id,
            "mode": "extract", "phase": "extracting", "percentage": 0,
            "speed": "Starting...", "eta": "--", "downloaded": 0, "total_size": 0
        }
        controller.last_status = starting_status
        if socketio:
            socketio.emit("download_progress", starting_status)

        logger.info("Starting direct Drive stream extraction for %s (%s track(s))", file_id, len(selected_tracks))
        extraction_output_dir = os.path.join(DOWNLOAD_DIR, f"extract_{download_id}")
        os.makedirs(extraction_output_dir, exist_ok=True)
        extracted_paths = extract_audio_from_url(
            source_url, socketio, download_id, headers=source_headers,
            convert_hq=convert_hq, controller=controller, output_dir=extraction_output_dir,
            selected_tracks=selected_tracks, total_duration=total_duration
        )
        if controller.is_cancelled:
            return
        if not extracted_paths:
            emit_error("No audio track could be extracted from this video. Check curl_bp.log for the FFmpeg diagnostic.")
            return
        successful_uploads = 0
        extracted_langs = []
        for i, audio_path in enumerate(extracted_paths):
            if controller.is_cancelled:
                return
            if not os.path.exists(audio_path) or os.path.getsize(audio_path) <= 0:
                logger.warning("Skipping missing/empty output: %s", audio_path)
                continue
            original_a_name = os.path.basename(audio_path)
            a_size = os.path.getsize(audio_path)
            name_part, extension = os.path.splitext(original_a_name)
            a_name = f"{name_part}-{file_id}{extension}"
            lang_match = re.search(r"audio-track-([a-z0-9]+)", original_a_name, re.I)
            lang_tag = lang_match.group(1).upper() if lang_match else f"TRK{i+1}"
            extracted_langs.append(lang_tag)
            upload_start_time = time.time()
            last_upload_emit = 0.0
            @traced
            def upload_callback(upload_status):
                nonlocal last_upload_emit
                now = time.time()
                if now - last_upload_emit < 0.5:
                    return
                pct = max(0.0, min(1.0, upload_status.progress()))
                u_bytes = int(pct * a_size)
                elapsed = max(now - upload_start_time, 0.1)
                up_speed = u_bytes / elapsed
                eta_val = (a_size - u_bytes) / up_speed if up_speed > 0 else 0
                status_payload = {
                    "download_id": download_id, "filename": a_name,
                    "source_filename": filename, "file_id": file_id,
                    "mode": "extract", "phase": "uploading",
                    "percentage": pct * 100, "speed": format_speed(up_speed),
                    "eta": format_time(eta_val), "downloaded": u_bytes, "total_size": a_size
                }
                controller.last_status = status_payload
                if socketio:
                    socketio.emit("download_progress", status_payload)
                last_upload_emit = now
            res = upload_file_to_drive(
                audio_path, a_name, download_id, upload_callback, parent_id=folder_id
            )
            if not res:
                raise RuntimeError(f"Upload failed for {a_name}")
            successful_uploads += 1
            download_history.append({
                "name": a_name, "size": a_size,
                "date": datetime.now().strftime("%Y-%m-%d %H:%M"),
                "gdrive_id": res.get("id"), "gdrive_link": res.get("webViewLink"),
                "folder_id": folder_id, "storage": "drive", "lang": lang_tag,
                "parent_video_id": file_id
            })
        if successful_uploads == 0:
            emit_error("Audio was extracted but no track could be uploaded")
            return
        for entry in download_history:
            if entry.get("gdrive_id") == file_id:
                entry["has_audio"] = True
                current_langs = set(entry.get("audio_langs", []))
                current_langs.update(extracted_langs)
                entry["audio_langs"] = list(current_langs)
                break
        sync_history_to_drive()
        if socketio:
            socketio.emit("download_progress", {
                "download_id": download_id, "filename": filename,
                "source_filename": filename, "file_id": file_id,
                "mode": "extract", "phase": "finalizing", "percentage": 99.9,
                "speed": "", "eta": "--", "downloaded": 0, "total_size": 0
            })
            socketio.emit("download_complete", {
                "download_id": download_id, "filename": filename,
                "file_id": file_id, "mode": "extract"
            })
            socketio.emit("library_update")
        logger.info("extraction_task completed successfully for %s", file_id)
    except Exception as e:
        logger.exception("extraction_task failed for %s", file_id)
        emit_error(e)
    finally:
        try:
            extraction_output_dir = locals().get("extraction_output_dir")
            if extraction_output_dir and os.path.isdir(extraction_output_dir):
                shutil.rmtree(extraction_output_dir, ignore_errors=True)
        except Exception:
            logger.exception("Extraction output cleanup failed for %s", file_id)
        active_downloads.pop(download_id, None)

# ============================================================================
# FILE UPLOAD, DELETE & FORMAT HELPERS
# ============================================================================

@traced
def format_bytes_val(size):
    if not size: return "0 B"
    power = 2**10
    n = 0
    power_labels = {0 : '', 1: 'K', 2: 'M', 3: 'G', 4: 'T'}
    while size > power:
        size /= power
        n += 1
    return f"{size:.2f} {power_labels[n]}B"
@traced
def upload_file_to_drive(filepath, filename, download_id, progress_callback=None, parent_id=None, force_new_folder=False):
    service = get_gdrive_service()
    if not service:
        logger.error("upload_file_to_drive: service unavailable")
        return None
    if not parent_id:
        parent_id = get_or_create_downloads_folder()
    try:
        if force_new_folder:
            safe_name = os.path.splitext(filename)[0]
            folder_metadata = {
                'name': safe_name,
                'mimeType': 'application/vnd.google-apps.folder',
                'parents': [parent_id]
            }
            folder = service.files().create(body=folder_metadata, fields='id').execute()
            parent_id = folder.get('id')
        file_metadata = {'name': filename, 'parents': [parent_id]}
        guessed_mime, _ = mimetypes.guess_type(filepath)
        if not guessed_mime:
            ext = os.path.splitext(filepath)[1].lower()
            if ext in ('.srt', '.vtt', '.ass', '.ssa', '.sub'):
                guessed_mime = 'text/vtt' if ext == '.vtt' else 'text/plain'
            else:
                guessed_mime = 'application/octet-stream'
        media = MediaFileUpload(filepath, mimetype=guessed_mime, resumable=True, chunksize=2*1024*1024)
        drive_req = service.files().create(body=file_metadata, media_body=media, fields='id, name, size, mimeType, webViewLink')
        response = None
        while response is None:
            if download_id in active_downloads and active_downloads[download_id].is_cancelled:
                logger.info(f"upload_file_to_drive: cancelled during upload of {filename}")
                return None
            status, response = drive_req.next_chunk()
            if status and progress_callback:
                progress_callback(status)
        try:
            service.permissions().create(fileId=response.get('id'), body={'type': 'anyone', 'role': 'reader'}).execute()
        except:
            pass
        response['folder_id'] = parent_id
        logger.info(f"upload_file_to_drive: uploaded {filename} (id={response.get('id')}) to folder {parent_id}")
        return response
    except Exception as e:
        logger.exception(f"upload_file_to_drive failed for {filename}")
        return None
@traced
def delete_drive_file(file_id):
    service = get_gdrive_service()
    if not service:
        logger.error(f"delete_drive_file: service unavailable for {file_id}")
        return False
    try:
        service.files().delete(fileId=file_id).execute()
        logger.info(f"delete_drive_file: deleted {file_id}")
        return True
    except Exception:
        logger.exception(f"delete_drive_file failed for {file_id}")
        return False

# ============================================================================
# SUBTITLE / URL / FILENAME HELPERS
# ============================================================================

@traced
def srt_to_vtt(srt_content):
    try:
        text = srt_content.decode('utf-8', errors='ignore').replace('\r\n', '\n')
        text = re.sub(r'(\d{2}:\d{2}:\d{2}),(\d{3})', r'\1.\2', text)
        return "WEBVTT\n\n" + text
    except:
        return "WEBVTT\n\n"
@traced
def extract_gdrive_id(url):
    patterns = [r'/file/d/([^/]+)', r'id=([^&]+)', r'/open\?id=([^&]+)']
    for p in patterns:
        match = re.search(p, url)
        if match: return match.group(1)
    return None
@traced
def extract_filename_from_headers(response_headers):
    try:
        content_disposition = response_headers.get('content-disposition', '')
        if content_disposition:
            filename_match = re.search(r'filename[*]?=([^;]+)', content_disposition)
            if filename_match:
                filename = filename_match.group(1).strip('\"\' ')
                filename = unquote(filename)
                if filename.startswith("UTF-8''"):
                    filename = filename[7:]
                    filename = unquote(filename)
                return filename
    except:
        pass
    return None
@traced
def extract_filename_from_url(url):
    try:
        parsed = urlparse(url)
        path = parsed.path
        filename = os.path.basename(unquote(path))
        if not filename or filename == '/':
            query = parse_qs(parsed.query)
            if 'filename' in query: filename = query['filename'][0]
            elif 'file' in query: filename = query['file'][0]
        if filename:
            if '.' not in filename: filename += '.download'
        else:
            filename = 'download_file'
        return filename
    except:
        return 'download_file'
@traced
def get_smart_filename(url, response_headers=None, custom=None):
    if custom and custom.strip():
        return custom.strip()
    if response_headers:
        name = extract_filename_from_headers(response_headers)
        if name: return name
    name = extract_filename_from_url(url)
    if name != 'download_file': return name
    return f"download_{datetime.now().strftime('%Y%m%d_%H%M%S')}"
@traced
def format_speed(speed):
    if isinstance(speed, str): return speed
    if speed < 1024: return f"{speed:.1f} B/s"
    elif speed < 1024**2: return f"{speed/1024:.1f} KB/s"
    else: return f"{speed/1024**2:.1f} MB/s"
@traced
def format_time(seconds):
    if not seconds or seconds < 0: return "--"
    try:
        m, s = divmod(int(seconds), 60)
        h, m = divmod(m, 60)
        if h > 0: return f"{h:02d}:{m:02d}:{s:02d}"
        return f"{m:02d}:{s:02d}"
    except:
        return "--"
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LOCKED_FOLDERS_FILE = os.path.join(BASE_DIR, "locked_folders.json")


# ============================================================================
# LOCKED FOLDER STORAGE
# ============================================================================

@traced
def get_locked_folders():
    """Return list of locked folder IDs from server storage."""
    if not os.path.exists(LOCKED_FOLDERS_FILE):
        return []
    try:
        with open(LOCKED_FOLDERS_FILE, 'r') as f:
            return json.load(f)
    except Exception:
        return []
@traced
def save_locked_folders(lst):
    """Save locked folder IDs to server storage."""
    with open(LOCKED_FOLDERS_FILE, 'w') as f:
        json.dump(lst, f, indent=2)
# ============================================================================
# PAGE VIEWS & HEALTH CHECK
# ============================================================================

@curl_bp.route("/", methods=["GET"])

@traced
def index():
    logger.info(f"GET / - active_view='dashboard'")
    return render_template('curl.html', active_view='dashboard')
@curl_bp.route("/direct", methods=["GET"])
@traced
def direct_view():
    logger.info("GET /direct")
    return render_template('curl.html', active_view='direct')
@curl_bp.route("/drive", methods=["GET"])
@traced
def drive_view():
    logger.info("GET /drive")
    return render_template('curl.html', active_view='drive')
@curl_bp.route("/youtube", methods=["GET"])
@traced
def youtube_view():
    logger.info("GET /youtube")
    return render_template('curl.html', active_view='youtube')
@curl_bp.route("/torrent", methods=["GET"])
@traced
def torrent_view():
    logger.info("GET /torrent")
    return render_template('curl.html', active_view='torrent')
@curl_bp.route("/healthz", methods=["GET"])
@traced
def healthz():
    logger.debug("healthz called")
    return jsonify({"status": "ok"}), 200
# ============================================================================
# YOUTUBE ROUTES & BACKGROUND DOWNLOAD
# ============================================================================

@curl_bp.route('/youtube/fetch_info', methods=['POST'])

@traced
def fetch_info():
    data = request.get_json()
    url = data.get('url')
    logger.info(f"youtube/fetch_info: url={url}")
    try:
        with yt_dlp.YoutubeDL(get_ydl_opts()) as ydl:
            info = ydl.extract_info(url, download=False)
            duration = info.get("duration", 0)
            audio_formats = [f for f in info.get("formats", []) if f.get("acodec") != "none" and f.get("abr")]
            best_audio = max(audio_formats, key=lambda x: x["abr"], default=None)
            audio_size = (best_audio["abr"] * 1000 * duration) / 8 if best_audio else 0
            available = []
            for res, vid_id in VIDEO_FORMATS.items():
                v_fmt = next((f for f in info.get("formats", []) if f.get("format_id") == vid_id), None)
                if v_fmt:
                    v_size = v_fmt.get("filesize") or v_fmt.get("filesize_approx") or 0
                    if v_size > 0:
                        total_mb = round((v_size + audio_size) / (1024 * 1024), 2)
                        available.append({"res": res, "size": f"{total_mb} MB"})
            logger.info(f"youtube/fetch_info success: {info.get('title')}")
            return jsonify({
                'success': True,
                'title': info.get("title"),
                'thumbnail': info.get("thumbnail"),
                'duration': time.strftime('%H:%M:%S', time.gmtime(duration)),
                'formats': available
            })
    except Exception as e:
        logger.exception(f"youtube/fetch_info failed for {url}")
        return jsonify({'success': False, 'error': str(e)})
@curl_bp.route('/youtube/download_and_upload', methods=['POST'])
@traced
def youtube_download_task():
    data = request.get_json()
    url = data.get('url')
    res = data.get('resolution')
    if not url or not res:
        logger.warning("youtube_download_task: missing url or resolution")
        return jsonify(success=False, error="Invalid request")
    download_id = f"yt_{int(time.time())}"
    logger.info(f"youtube_download_task: download_id={download_id}, url={url}, res={res}")
    active_downloads[download_id] = DownloadController(download_id, url)
    @traced
    def task():
        filepath = None
        try:
            ydl_opts = get_ydl_opts(is_download=True, res_id=VIDEO_FORMATS[res])
            if active_downloads[download_id].is_cancelled: return
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(url, download=True)
                filepath = ydl.prepare_filename(info)
                filename = os.path.basename(filepath)
            total_size = os.path.getsize(filepath)
            if active_downloads[download_id].is_cancelled:
                if os.path.exists(filepath): os.remove(filepath)
                return
            if socketio_instance:
                socketio_instance.emit("download_progress", {
                    "download_id": download_id, "filename": filename, "mode": "direct", "phase": "uploading",
                    "percentage": 0, "speed": "Starting upload...", "eta": "--", "downloaded": 0, "total_size": total_size
                })
            upload_start_time = time.time()
            last_upload_emit = 0
            @traced
            def upload_callback(status):
                nonlocal last_upload_emit
                now = time.time()
                if now - last_upload_emit >= 0.5:
                    progress_bytes = int(status.progress() * total_size)
                    elapsed = now - upload_start_time
                    up_speed = progress_bytes / max(elapsed, 0.1)
                    status_payload = {
                        "download_id": download_id,
                        "filename": filename,
                        "phase": "uploading",
                        "percentage": status.progress() * 100,
                        "speed": format_speed(up_speed),
                        "eta": format_time((total_size - progress_bytes) / up_speed if up_speed > 0 else 0),
                        "downloaded": progress_bytes,
                        "total_size": total_size
                    }
                    if socketio_instance:
                        socketio_instance.emit("download_progress", status_payload)
                    last_upload_emit = now
            drive_file = upload_file_to_drive(filepath, filename, download_id, progress_callback=upload_callback)
            if drive_file:
                global download_history
                parent_folder_id = drive_file.get('folder_id')
                new_entry = {
                    "name": filename,
                    "size": total_size,
                    "date": datetime.now().strftime("%Y-%m-%d %H:%M"),
                    "gdrive_id": drive_file.get("id"),
                    "gdrive_link": drive_file.get("webViewLink"),
                    "folder_id": parent_folder_id,
                    "is_folder": False,
                    "storage": "drive",
                    "has_audio": False,
                    "audio_langs": []
                }
                download_history.append(new_entry)
                sync_history_to_drive()
                if os.path.exists(filepath): os.remove(filepath)
                if socketio_instance:
                    socketio_instance.emit('library_update')
                    socketio_instance.emit("download_complete", {"download_id": download_id, "filename": filename})
                logger.info(f"youtube_download_task completed: {filename}")
            else:
                 if socketio_instance:
                    socketio_instance.emit("download_error", {"download_id": download_id, "error": "Upload cancelled or failed"})
                 logger.error(f"youtube_download_task upload failed for {filename}")
            active_downloads.pop(download_id, None)
        except Exception as e:
            logger.exception(f"youtube_download_task error for {download_id}")
            if filepath and os.path.exists(filepath): os.remove(filepath)
            if socketio_instance:
                socketio_instance.emit("download_error", {"download_id": download_id, "error": str(e)})
            active_downloads.pop(download_id, None)
    worker_thread(target=task, daemon=True).start()
    return jsonify(success=True)
@curl_bp.route("/detect_filename", methods=["POST"])

# ============================================================================
# FILE NAMING, DRIVE FOLDER & LIBRARY ROUTES
# ============================================================================

@traced
def detect_filename_route():
    data = request.get_json()
    url = data.get('url', '')
    logger.info(f"detect_filename called with url={url}")
    try:
        if not url:
            logger.warning("detect_filename received empty url")
            return jsonify({'success': False})
        if url.lower().startswith('magnet:'):
            logger.info("detect_filename: magnet URL detected")
            return jsonify({'success': True, 'filename': 'Torrent Download'})
        gid = extract_gdrive_id(url)
        if gid:
            meta = get_file_metadata(gid)
            name = meta.get('name')
            if name and name != "Unknown":
                logger.info(f"detect_filename: extracted from Drive: {name}")
                return jsonify({'success': True, 'filename': name})
        head = requests.head(url, timeout=5, allow_redirects=True)
        name = extract_filename_from_headers(head.headers)
        if not name:
            name = extract_filename_from_url(url)
        logger.info(f"detect_filename: final filename = {name}")
        return jsonify({'success': True, 'filename': name})
    except Exception as e:
        logger.exception("detect_filename failed unexpectedly")
        return jsonify({'success': False, 'error': str(e)})
@traced
def get_or_create_downloads_folder():
    service = get_gdrive_service()
    if not service: return None
    try:
        query = f"name='{DOWNLOADS_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false"
        results = service.files().list(q=query, fields="files(id)").execute()
        files = results.get('files', [])
        if files:
            return files[0]['id']
        else:
            folder_metadata = {
                'name': DOWNLOADS_FOLDER_NAME,
                'mimeType': 'application/vnd.google-apps.folder'
            }
            folder = service.files().create(body=folder_metadata, fields='id').execute()
            logger.info(f"Created downloads folder: {folder.get('id')}")
            return folder.get('id')
    except Exception as e:
        logger.exception("Error managing downloads folder")
        return None
@traced
def update_audio_tags_in_history(video_file_id, audio_langs_list):
    global download_history
    updated = False
    for entry in download_history:
        if entry.get('gdrive_id') == video_file_id:
            entry['has_audio'] = True
            if 'audio_langs' not in entry:
                entry['audio_langs'] = []
            current_langs = set(entry['audio_langs'])
            for lang in audio_langs_list:
                current_langs.add(lang.upper())
            entry['audio_langs'] = list(current_langs)
            updated = True
            break
    if updated:
        sync_history_to_drive()
        return True
    return False
@curl_bp.route("/list_files", methods=["GET"])
@traced
def list_files_route():
    global download_history
    page = request.args.get('page', 1, type=int)
    sort_order = request.args.get('sort', 'default')
    is_locked_param = request.args.get('locked', 'true').lower() == 'true'
    items_per_page = 5
    load_history_from_drive()
    service = get_gdrive_service()
    if not service:
        logger.error("list_files: service unavailable")
        return jsonify({'files': [], 'total_pages': 0})
    root_folder_id = get_or_create_downloads_folder()
    if not root_folder_id:
        logger.error("list_files: root folder not found")
        return jsonify({'files': [], 'total_pages': 0})
    locked_folders = get_locked_folders() if is_locked_param else []
    try:
        all_items = []
        folders_to_query = [root_folder_id]
        while folders_to_query:
            batch = folders_to_query[:15]
            folders_to_query = folders_to_query[15:]
            parent_queries = " or ".join([f"'{fid}' in parents" for fid in batch])
            q_string = f"({parent_queries}) and trashed = false"
            page_token = None
            while True:
                results = service.files().list(
                    q=q_string,
                    fields="nextPageToken, files(id, name, mimeType, parents, size, webViewLink, createdTime)",
                    pageToken=page_token,
                    pageSize=1000
                ).execute()
                items = results.get('files', [])
                all_items.extend(items)
                new_folders = [item['id'] for item in items if item.get('mimeType') == 'application/vnd.google-apps.folder']
                folders_to_query.extend(new_folders)
                page_token = results.get('nextPageToken')
                if not page_token:
                    break
        item_map = {item['id']: item for item in all_items}
        history_map = {h['gdrive_id']: h for h in download_history}
    except Exception as e:
        logger.exception("list_files API error")
        return jsonify({'files': [], 'total_pages': 0})
    @traced
    def natural_sort_key(value):
        """Sort names alphabetically while keeping numbered seasons/episodes in numeric order.

        Examples: Episode 2 < Episode 10 and Season 2 < Season 10.
        Case and leading/trailing whitespace do not affect ordering.
        """
        text = str(value or '').strip().casefold()
        return [(1, int(part)) if part.isdigit() else (0, part) for part in re.split(r'(\d+)', text) if part]
    @traced
    def library_name_sort_key(node):
        return (0 if node.get('is_folder', False) else 1, natural_sort_key(node.get('name', '')))
    @traced
    def library_child_sort_key(node):
        if node.get('is_folder', False):
            return (0, natural_sort_key(node.get('name', '')))
        return (1, -int(node.get('size', 0) or 0), natural_sort_key(node.get('name', '')))
    @traced
    def build_tree(item_id, processed=None):
        if processed is None: processed = set()
        if item_id in processed or item_id not in item_map: return None
        item = item_map[item_id]
        processed.add(item_id)
        is_folder = item.get('mimeType') == 'application/vnd.google-apps.folder'
        h_meta = history_map.get(item_id, {})
        has_audio = h_meta.get('has_audio', False)
        has_subs = False
        audio_langs_data = []
        parent_search_id = item.get('parents', [None])[0] if not is_folder else item_id
        if parent_search_id:
            for c_id, c_item in item_map.items():
                if parent_search_id in c_item.get('parents', []):
                    c_name = c_item.get('name', '').lower()
                    if "audio-track-" in c_name:
                        if not is_folder and item_id in c_item.get('name', ''):
                            match = re.search(r"audio-track-([a-z0-9]+)", c_name, re.I)
                            lang_val = match.group(1).upper() if match else "AUDIO"
                            audio_langs_data.append({"id": c_id, "lang": lang_val})
                    if c_name.endswith(('.srt', '.vtt', '.ass', '.ssa')):
                        has_subs = True
        node = {
            "name": item.get('name'),
            "gdrive_id": item.get('id'),
            "size": int(item.get('size', 0)) if item.get('size') else 0,
            "is_folder": is_folder,
            "has_audio": len(audio_langs_data) > 0,
            "has_subs": has_subs,
            "audio_langs_data": audio_langs_data,
            "createdTime": item.get('createdTime', ''),
            "children": []
        }
        if is_folder:
            child_items = []
            for child_id, child_item in item_map.items():
                if item_id in child_item.get('parents', []):
                    if 'audio-track-' in child_item.get('name', ''):
                        continue
                    if child_id in locked_folders:
                        continue
                    child_node = build_tree(child_id, processed)
                    if child_node: child_items.append(child_node)
            node["children"] = sorted(child_items, key=library_child_sort_key)
        return node
    visible_files = []
    for item_id, item in item_map.items():
        if root_folder_id in item.get('parents', []):
            if "audio-track-" not in item.get('name', ''):
                if item_id in locked_folders:
                    continue
                tree = build_tree(item_id)
                if tree: visible_files.append(tree)
    if sort_order == 'uploaded':
        visible_files = sorted(visible_files, key=lambda x: (x.get('is_folder', False), x.get('createdTime', '')), reverse=True)
    else:
        visible_files = sorted(visible_files, key=library_name_sort_key)
    total_items = len(visible_files)
    total_pages = (total_items + items_per_page - 1) // items_per_page if total_items > 0 else 1
    if page < 1: page = 1
    if page > total_pages: page = total_pages
    logger.info(f"list_files: fetched all items={len(visible_files)}, pages={total_pages}")
    return jsonify({
        'files': visible_files,
        'page': 1,
        'total_pages': total_pages,
        'items_per_page': items_per_page
    })
@traced
def add_to_history(file_res):
    global download_history
    entry = {
        "name": file_res.get('name'),
        "gdrive_id": file_res.get('id'),
        "size": int(file_res.get('size', 0)),
        "date": datetime.now().strftime("%Y-%m-%d %H:%M"),
        "folder_id": file_res.get('folder_id'),
        "is_folder": file_res.get('mimeType') == 'application/vnd.google-apps.folder',
        "has_audio": False,
        "audio_langs": [],
        "storage": "drive"
    }
    download_history.append(entry)
    sync_history_to_drive()
@curl_bp.route("/delete_file", methods=["POST"])
@traced
def delete_file_route():
    data = request.get_json()
    file_id = data.get('file_id')
    global download_history
    if not file_id:
        logger.warning("delete_file: no file_id provided")
        return jsonify({'success': False, 'error': 'No File ID provided'}), 400
    service = get_gdrive_service()
    if not service:
        logger.error("delete_file: service unavailable")
        return jsonify({'success': False, 'error': 'Drive service not available'}), 500
    target_file = next((f for f in download_history if f.get('gdrive_id') == file_id), None)
    folder_id = None
    if target_file:
        folder_id = target_file.get('folder_id')
    else:
        try:
            file_meta = service.files().get(fileId=file_id, fields="parents").execute()
            folder_id = file_meta.get('parents', [None])[0]
        except Exception:
            pass
    root_downloads_id = get_or_create_downloads_folder()
    drive_success = delete_drive_file(file_id)
    if drive_success:
        download_history = [f for f in download_history if f.get('gdrive_id') != file_id]
        if folder_id and folder_id != root_downloads_id:
            try:
                query = f"'{folder_id}' in parents and trashed = false"
                results = service.files().list(q=query, fields="files(id)").execute()
                remaining_files = [f for f in results.get('files', []) if f['id'] != file_id]
                if not remaining_files:
                    delete_drive_file(folder_id)
                    download_history = [f for f in download_history if f.get('gdrive_id') != folder_id]
            except Exception as e:
                logger.exception("Folder cleanup check failed")
        sync_history_to_drive()
        try:
            filename = target_file.get('name', '') if target_file else ''
            if folder_id and folder_id != root_downloads_id:
                local_folder_path = os.path.join(DOWNLOAD_DIR, folder_id)
                local_file_path = os.path.join(local_folder_path, filename)
                if os.path.exists(local_file_path):
                    os.remove(local_file_path)
                if os.path.exists(local_folder_path) and not os.listdir(local_folder_path):
                    os.rmdir(local_folder_path)
            elif filename:
                local_path = os.path.join(DOWNLOAD_DIR, filename)
                if os.path.exists(local_path):
                    os.remove(local_path)
        except Exception as e:
            logger.exception("Local cleanup error")
        logger.info(f"delete_file: deleted {file_id}")
        return jsonify({'success': True})
    logger.error(f"delete_file: Drive deletion failed for {file_id}")
    return jsonify({'success': False, 'error': 'Drive deletion failed'})
@curl_bp.route("/subtitle_sync/<video_file_id>", methods=["GET"])

# ============================================================================
# SUBTITLE ROUTES & VIDEO METADATA
# ============================================================================

@traced
def get_subtitle_sync(video_file_id):
    """Return the persistent subtitle offset for one video."""
    try:
        with subtitle_sync_lock:
            offset = float(subtitle_syncs.get(str(video_file_id), 0.0))
        return jsonify({'success': True, 'offset': offset})
    except Exception as e:
        logger.exception("get_subtitle_sync failed for %s", video_file_id)
        return jsonify({'success': False, 'offset': 0.0, 'error': str(e)}), 500
@curl_bp.route("/subtitle_sync/<video_file_id>", methods=["POST"])
@traced
def save_subtitle_sync(video_file_id):
    """Save one video's subtitle offset so it follows the video across devices."""
    data = request.get_json(silent=True) or {}
    try:
        offset = float(data.get('offset', 0.0))
    except (TypeError, ValueError):
        return jsonify({'success': False, 'error': 'Invalid subtitle offset'}), 400
    if not (-3600.0 <= offset <= 3600.0):
        return jsonify({'success': False, 'error': 'Subtitle offset out of range'}), 400
    offset = round(offset, 1)
    with subtitle_sync_lock:
        subtitle_syncs[str(video_file_id)] = offset
        saved = _save_subtitle_syncs_to_drive()
    if not saved:
        return jsonify({'success': False, 'error': 'Could not persist subtitle sync'}), 500
    logger.info("Saved subtitle sync: video=%s offset=%ss", video_file_id, offset)
    return jsonify({'success': True, 'offset': offset})
@curl_bp.route("/upload_sub/<video_file_id>", methods=["POST"])
@traced
def upload_sub(video_file_id):
    logger.info(f"upload_sub for video_file_id={video_file_id}")
    if 'file' not in request.files:
        logger.warning("upload_sub: no file")
        return jsonify({'success': False, 'error': 'No file'})
    file = request.files['file']
    service = get_gdrive_service()
    video_meta = service.files().get(fileId=video_file_id, fields='parents').execute()
    parent_id = video_meta.get('parents', [None])[0]
    filename = file.filename
    save_path = os.path.join(DOWNLOAD_DIR, filename)
    file.save(save_path)
    try:
        drive_file = upload_file_to_drive(save_path, filename, "sub_upload", parent_id=parent_id)
        if os.path.exists(save_path): os.remove(save_path)
        logger.info(f"upload_sub: uploaded {filename} (id={drive_file.get('id')})")
        return jsonify({'success': True, 'name': filename, 'file_id': drive_file.get('id')})
    except Exception as e:
        logger.exception(f"upload_sub failed for {filename}")
        return jsonify({'success': False, 'error': str(e)})
@curl_bp.route("/get_subs/<file_id>", methods=["GET"])
@traced
def get_subs(file_id):
    logger.info(f"get_subs for file_id={file_id}")
    service = get_gdrive_service()
    if not service:
        logger.error("get_subs: service unavailable")
        return jsonify([])
    try:
        file_meta = service.files().get(fileId=file_id, fields='parents').execute()
        parents = file_meta.get('parents', [])
        if not parents:
            return jsonify([])
        parent_id = parents[0]
        results = service.files().list(
            q=f"'{parent_id}' in parents and trashed = false",
            fields="files(id, name, mimeType)"
        ).execute()
        files = results.get('files', [])
        sub_tracks = []
        sub_exts = ('.srt', '.vtt', '.ass', '.ssa')
        for f in files:
            name = f.get('name', '').lower()
            if name.endswith(sub_exts) or "text/vtt" in f.get('mimeType', ''):
                sub_tracks.append({"name": f['name'], "id": f['id']})
        logger.info(f"get_subs: found {len(sub_tracks)} subtitles")
        return jsonify(sub_tracks)
    except Exception as e:
        logger.exception(f"get_subs error for {file_id}")
        return jsonify([])
@curl_bp.route("/upload_sub_url", methods=["POST"])
@traced
def upload_sub_url():
    data = request.get_json()
    url = data.get('url')
    video_file_id = data.get('video_file_id')
    logger.info(f"upload_sub_url: url={url}, video_file_id={video_file_id}")
    if not url or not video_file_id:
        logger.warning("upload_sub_url: missing data")
        return jsonify({'success': False, 'error': 'Missing URL or Video ID'})
    service = get_gdrive_service()
    if not service:
        logger.error("upload_sub_url: service unavailable")
        return jsonify({'success': False, 'error': 'Auth failed'})
    try:
        video_meta = service.files().get(fileId=video_file_id, fields='parents').execute()
        parent_id = video_meta.get('parents', [None])[0]
        r = requests.get(url, timeout=10)
        filename = extract_filename_from_url(url)
        if not filename.endswith(('.srt', '.vtt', '.ass')):
            filename += ".srt"
        save_path = os.path.join(DOWNLOAD_DIR, filename)
        with open(save_path, 'wb') as f:
            f.write(r.content)
        drive_file = upload_file_to_drive(save_path, filename, "sub_url_upload", parent_id=parent_id)
        if os.path.exists(save_path): os.remove(save_path)
        if drive_file:
            logger.info(f"upload_sub_url: uploaded {filename} (id={drive_file.get('id')})")
            return jsonify({'success': True, 'name': filename, 'file_id': drive_file.get('id')})
        else:
            logger.error("upload_sub_url: Drive upload failed")
            return jsonify({'success': False, 'error': 'Drive upload failed'})
    except Exception as e:
        logger.exception(f"upload_sub_url error for {url}")
        return jsonify({'success': False, 'error': str(e)})
@curl_bp.route("/get_folder_audio/<file_id>", methods=["GET"])
@traced
def get_folder_audio(file_id):
    logger.info(f"get_folder_audio for file_id={file_id}")
    target_entry = next((f for f in download_history if f.get('gdrive_id') == file_id), None)
    if target_entry:
        folder_id = target_entry.get('folder_id') or target_entry.get('gdrive_id')
    else:
        folder_id = None
        service = get_gdrive_service()
        if service:
            try:
                meta = service.files().get(fileId=file_id, fields="parents").execute()
                folder_id = meta.get("parents", [file_id])[0]
            except Exception:
                folder_id = file_id
        else:
            folder_id = file_id
    audio_tracks = []
    service = get_gdrive_service()
    if service:
        try:
            results = service.files().list(
                q=f"'{folder_id}' in parents and trashed = false",
                fields="files(id, name, mimeType)"
            ).execute()
            for f in results.get('files', []):
                name = f.get("name", "").lower()
                if name.startswith("audio-track-") and f['id'] != file_id:
                    audio_tracks.append({
                        "name": f['name'],
                        "id": f['id'],
                        "source": "drive"
                    })
        except Exception as e:
            logger.exception("Drive audio fetch error")
    logger.info(f"get_folder_audio: found {len(audio_tracks)} audio tracks")
    return jsonify(audio_tracks)
@curl_bp.route("/delete_subtitle", methods=["POST"])
@traced
def delete_subtitle_route():
    data = request.get_json(silent=True) or {}
    file_id = data.get('file_id')
    logger.info(f"delete_subtitle_route: file_id={file_id}")
    if not file_id:
        logger.warning("delete_subtitle: no file_id")
        return jsonify({'success': False, 'error': 'No File ID provided'}), 400
    success = delete_drive_file(file_id)
    if success:
        logger.info(f"delete_subtitle: deleted {file_id}")
        return jsonify({'success': True})
    else:
        logger.error(f"delete_subtitle: failed to delete {file_id}")
        return jsonify({'success': False, 'error': 'Drive deletion failed'})
@curl_bp.route("/video_meta/<file_id>", methods=["GET"])
@traced
def get_video_meta(file_id):
    logger.info(f"get_video_meta for {file_id}")
    creds = get_credentials()
    if not creds:
        logger.error("get_video_meta: unauthorized")
        return jsonify({'error': 'Unauthorized'}), 401
    try:
        meta = get_file_metadata(file_id)
        video_meta = meta.get('videoMediaMetadata', {})
        width = video_meta.get('width', 0)
        height = video_meta.get('height', 0)
        source = 'gdrive_metadata'
        logger.info(f"get_video_meta: {width}x{height} from {source}")
        return jsonify({'width': width, 'height': height, 'source': source})
    except Exception as e:
        logger.exception(f"get_video_meta error for {file_id}")
        return jsonify({'width': 0, 'height': 0, 'error': str(e)})
@curl_bp.route('/download_drive/<file_id>')

# ============================================================================
# GOOGLE DRIVE STREAMING & HTTP RESPONSE HELPERS
# ============================================================================

@traced
def download_drive(file_id):
    logger.info(f"download_drive: file_id={file_id}")
    return _stream_drive_response(file_id, as_attachment=True)
@curl_bp.route("/stream_drive/<file_id>", methods=["GET", "HEAD"])
@traced
def stream_drive(file_id):
    return _stream_drive_response(file_id, as_attachment=False)
@traced
def _drive_media_url(file_id):
    return f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media"
@traced
def _get_stream_metadata(file_id):
    cfg = get_stream_config()
    now = time.time()
    with _metadata_cache_lock:
        cached = _metadata_cache.get(file_id)
        if cached and now - cached[0] < cfg["metadata_cache_ttl"]:
            logger.debug("metadata_cache_hit")
            return cached[1]
    logger.debug("metadata_cache_miss")
    meta = get_file_metadata(file_id)
    with _metadata_cache_lock:
        max_entries = cfg["metadata_cache_max"]
        if len(_metadata_cache) >= max_entries:
            for key, _ in sorted(
                _metadata_cache.items(),
                key=lambda kv: kv[1][0]
            )[:max(1, max_entries // 2)]:
                _metadata_cache.pop(key, None)
        _metadata_cache[file_id] = (now, meta)
    return meta
@traced
def _stream_auth_headers():
    creds = get_credentials()
    if not creds or not creds.token:
        return None
    return {"Authorization": f"Bearer {creds.token}"}
@traced
def _refresh_auth_headers():
    try:
        creds = Credentials.from_authorized_user_file(TOKEN_PATH, SCOPES)
        if creds and creds.refresh_token:
            creds.refresh(Request())
            with open(TOKEN_PATH, "w") as f:
                f.write(creds.to_json())
            if creds.token:
                return {"Authorization": f"Bearer {creds.token}"}
    except Exception:
        logger.exception("stream_drive token refresh failed")
    return None
@traced
def _srt_response(file_id):
    auth = _stream_auth_headers()
    if not auth:
        return Response("Drive authentication unavailable", status=503)
    headers = {
        "Authorization": auth["Authorization"],
        "Accept-Encoding": "identity",
    }
    try:
        r = _stream_session.get(
            _drive_media_url(file_id),
            headers=headers,
            timeout=30
        )
        if r.status_code != 200:
            return Response("Subtitle fetch failed", status=502)
        vtt = srt_to_vtt(r.content)
        return Response(
            vtt,
            status=200,
            headers={
                "Content-Type": "text/vtt",
                "Cache-Control": "no-cache",
            },
        )
    except Exception:
        logger.exception(
            "stream_drive subtitle conversion failed for %s",
            file_id
        )
        return Response("Subtitle conversion failed", status=500)

# All byte intervals inside the server use an exclusive end. Only Drive requests
# are windowed. The browser sees one response covering its original interval.
_STAGE_LIMIT = 8 * 1024**2
_RANGE = re.compile(r"bytes=([0-9]{0,20})-([0-9]{0,20})", re.I)
_CONTENT_RANGE = re.compile(r"bytes\s+([0-9]{1,20})-([0-9]{1,20})/([0-9]{1,20}|\*)", re.I)


class DriveFailure(IOError):
    def __init__(self, reason, status=502):
        super().__init__(reason)
        self.status = status


def _drive_error(exc):
    # requests wraps urllib3 read timeouts as ConnectionError during iter_content.
    if isinstance(exc, (requests.Timeout, TimeoutError)) or "timed out" in str(exc).lower():
        return DriveFailure("drive_timeout", 504)
    return DriveFailure(type(exc).__name__)


def _open_upstream(file_id, headers, cfg):
    return _stream_session.get(
        _drive_media_url(file_id), headers=headers, stream=True,
        timeout=(cfg["connect_timeout"], cfg["read_timeout"]),
    )


def _invalid_range(total=None):
    headers = {"Accept-Ranges": "bytes"}
    if total is not None:
        headers["Content-Range"] = f"bytes */{total}"
    return Response(status=416, headers=headers)


def _media_size(file_id):
    size = str(_get_stream_metadata(file_id).get("size", ""))
    return int(size) if size.isdigit() else None


class _DriveTransfer:
    def __init__(self, file_id, auth, cfg):
        self.file_id = file_id
        self.headers = {**auth, "Accept-Encoding": "identity"}
        self.cfg = cfg
        self.stop = threading.Event()
        self.started = time.monotonic()
        self.etag = None
        self.total = None
        self.retries = 0
        self.failures = 0
        self.refreshed = False
        self.sent = 0
        self.offset = self.start = 0
        self.end = None
        self.ids = trace.get()

    def window(self, start, end):
        limit = self.cfg["max_range_bytes"]
        if limit:
            end = min(start + limit, end) if end is not None else start + limit
        return f"bytes={start}-{end - 1 if end is not None else ''}"

    def retry(self, error):
        if self.stop.is_set():
            return
        self.failures += 1
        if self.failures > self.cfg["max_retries"]:
            logger.error("drive_exhausted reason=%s offset=%s retries=%s", error, self.offset, self.retries)
            raise error
        self.retries += 1
        delay = min(.25 * self.failures, 2)
        logger.warning("drive_retry reason=%s offset=%s attempt=%s delay_s=%s",
                       error, self.offset, self.failures, delay)
        self.stop.wait(delay)

    def open(self, requested, if_range=None):
        while not self.stop.is_set():
            headers = dict(self.headers)
            if requested:
                headers["Range"] = requested
            if if_range:
                headers["If-Range"] = if_range
            started = time.monotonic()
            try:
                response = _open_upstream(self.file_id, headers, self.cfg)
                if response is None:
                    raise requests.ConnectionError()
            except (requests.RequestException, OSError) as exc:
                self.retry(_drive_error(exc))
                continue
            code = response.status_code
            logger.info("drive_open range=%s status=%s ms=%s", requested, code, elapsed(started))
            if code in (200, 206, 416, 404):
                return response
            response.close()
            if code == 401:
                if not self.refreshed:
                    self.refreshed = True
                    auth = _refresh_auth_headers()
                    if auth:
                        self.headers.update(auth)
                        logger.info("drive_auth_refreshed")
                        continue
                raise DriveFailure("drive_auth", 503)
            if code in (408, 429) or 500 <= code <= 599:
                self.retry(DriveFailure(f"drive_http_{code}", 504 if code in (408, 504) else 502))
                continue
            raise DriveFailure(f"drive_http_{code}")
        raise DriveFailure("cancelled")

    def validate(self, response, initial=False, suffix=None):
        h = response.headers
        if h.get("Content-Encoding", "identity").lower() != "identity":
            raise DriveFailure("encoded_range")
        if not initial and self.etag and h.get("ETag") != self.etag:
            raise DriveFailure("etag_changed")
        length = h.get("Content-Length")
        if length is not None and not re.fullmatch(r"[0-9]{1,20}", str(length)):
            raise DriveFailure("bad_length")
        if response.status_code == 200 and initial:
            # A failed If-Range validator (or Drive ignoring Range) means full body.
            self.start = self.offset = 0
            self.total = self.end = int(length) if length is not None else _media_size(self.file_id)
            return self.end
        if response.status_code != 206:
            raise DriveFailure(f"resume_http_{response.status_code}")
        match = _CONTENT_RANGE.fullmatch(h.get("Content-Range", "").strip())
        if not match:
            raise DriveFailure("bad_content_range")
        left, right, size = match.groups()
        left, right = int(left), int(right) + 1
        total = int(size) if size != "*" else self.total
        if total is None:
            total = _media_size(self.file_id)
        if total is None or not (left < right <= total):
            raise DriveFailure("bad_total")
        if self.total is not None and self.total != total:
            raise DriveFailure("size_changed")
        if length is not None and int(length) != right - left:
            raise DriveFailure("length_mismatch")
        self.total = total
        if initial:
            if suffix is not None:
                self.start = self.offset = max(0, total - suffix)
            self.end = min(total, self.end) if self.end is not None else total
        if left != self.offset or right > self.end:
            raise DriveFailure("wrong_offset")
        return right

    def read(self, response, boundary):
        """Only failed windows consume retries. Resume at the exact next byte."""
        try:
            while not self.stop.is_set() and (self.end is None or self.offset < self.end):
                if response is None:
                    validator = self.etag if self.etag and not self.etag.startswith("W/") else None
                    response = self.open(self.window(self.offset, self.end), validator)
                    boundary = self.validate(response)
                count = 0
                failure = None
                started = time.monotonic()
                try:
                    previous = time.monotonic()
                    for chunk in response.iter_content(chunk_size=self.cfg["chunk_size"]):
                        read_ms = elapsed(previous)
                        if read_ms >= 500:
                            logger.warning("drive_slow_read ms=%s offset=%s", read_ms, self.offset)
                        if self.stop.is_set():
                            return
                        if not chunk:
                            continue
                        if boundary is not None and len(chunk) > boundary - self.offset:
                            raise DriveFailure("body_overrun")
                        count += 1
                        self.offset += len(chunk)
                        if count >= self.cfg["retry_chunks"]:
                            self.failures = 0
                        yield chunk
                        previous = time.monotonic()
                        if self.offset == boundary:
                            break
                    if boundary is None:
                        self.end = self.offset
                        return
                    if self.offset != boundary:
                        failure = DriveFailure("early_eof")
                except DriveFailure:
                    raise
                except (requests.RequestException, OSError) as exc:
                    failure = _drive_error(exc)
                finally:
                    response.close()
                    response = None
                logger.debug("drive_window offset=%s boundary=%s chunks=%s ms=%s",
                             self.offset, boundary, count, elapsed(started))
                if failure:
                    if boundary is None:
                        raise failure
                    self.retry(failure)
                else:
                    self.failures = 0
        finally:
            if response is not None:
                response.close()

    def prefetch(self, source):
        pending = queue.Queue(maxsize=self.cfg["prefetch_queue_size"])

        def put(item):
            while not self.stop.is_set():
                try:
                    pending.put(item, timeout=.2)
                    return True
                except queue.Full:
                    continue
            return False

        def reader():
            try:
                for chunk in source:
                    if not put(chunk):
                        return
                put(None)
            except Exception as exc:
                put(exc if isinstance(exc, DriveFailure) else _drive_error(exc))
            finally:
                source.close()

        worker_thread(target=reader).start()
        try:
            while True:
                started = time.monotonic()
                item = pending.get()
                delay = elapsed(started)
                if delay >= 500:
                    token = trace.set(self.ids)
                    try:
                        logger.warning("prefetch_wait ms=%s queued=%s offset=%s", delay, pending.qsize(), self.offset)
                    finally:
                        trace.reset(token)
                if isinstance(item, DriveFailure):
                    raise item
                if item is None:
                    return
                yield item
        finally:
            self.stop.set()

    def summary(self, event, reason="-"):
        # The Flask request has already ended while WSGI consumes the body.
        token = trace.set(self.ids)
        try:
            self._log_summary(event, reason)
        finally:
            trace.reset(token)

    def _log_summary(self, event, reason):
        expected = self.end - self.start if self.end is not None else None
        level = logging.ERROR if event == "stream_failed" else logging.INFO
        logger.log(level, "%s reason=%s expected=%s fetched=%s yielded=%s missing=%s retries=%s ms=%s offset=%s",
                   event, reason, expected, self.offset - self.start, self.sent,
                   expected - self.sent if expected is not None else None, self.retries, elapsed(self.started), self.offset)

    def body(self, source):
        # WSGI headers are committed at this point. Propagate errors so the server
        # aborts the transport instead of finishing a truncated response normally.
        try:
            for chunk in source:
                self.sent += len(chunk)
                yield chunk
            if self.end is not None and self.sent != self.end - self.start:
                raise DriveFailure("incomplete_body")
            self.summary("stream_complete")
        except GeneratorExit:
            self.summary("stream_closed", "consumer_closed")
            raise
        except Exception as exc:
            self.summary("stream_failed", exc if isinstance(exc, DriveFailure) else type(exc).__name__)
            raise
        finally:
            self.stop.set()
            source.close()


@traced
def _stream_drive_response(file_id, as_attachment=False):
    cfg = get_stream_config()
    if request.method == "HEAD":
        meta = _get_stream_metadata(file_id)
        result = Response(status=200, headers={"Accept-Ranges": "bytes",
                          "Content-Type": meta.get("mimeType") or "application/octet-stream"})
        size = str(meta.get("size", ""))
        if size.isdigit():
            result.content_length = int(size)
        else:
            result.automatically_set_content_length = False
        return result
    auth = _stream_auth_headers()
    if not auth:
        logger.warning("drive_auth_unavailable")
        return Response("Drive authentication unavailable", status=503)
    transfer = _DriveTransfer(file_id, auth, cfg)
    requested = request.headers.get("Range") if not as_attachment else None
    first = suffix = None
    if requested is not None:
        match = _RANGE.fullmatch(requested.strip())
        if not match or not any(match.groups()):
            return _invalid_range(_media_size(file_id))
        left, right = match.groups()
        if left:
            transfer.start = transfer.offset = int(left)
            if right:
                transfer.end = int(right) + 1
                if transfer.end <= transfer.start:
                    return _invalid_range(_media_size(file_id))
            first = transfer.window(transfer.start, transfer.end)
        else:
            suffix = int(right)
            if not suffix:
                return _invalid_range(_media_size(file_id))
            first = f"bytes=-{suffix}"
            if 0 < cfg["max_range_bytes"] < suffix:
                transfer.total = _media_size(file_id)
                if transfer.total:
                    first = transfer.window(max(0, transfer.total - suffix), transfer.total)
    logger.info("stream_start range=%s kind=%s settings=%s", requested, request.args.get("kind")
                if request.args.get("kind") in ("video", "audio", "subtitle") else "other", cfg)
    upstream = source = None
    try:
        upstream = transfer.open(first, request.headers.get("If-Range") if first else None)
        code = upstream.status_code
        if code == 404:
            return Response("File not found", status=404)
        if code == 416:
            match = re.fullmatch(r"bytes \*/([0-9]{1,20})", upstream.headers.get("Content-Range", ""))
            return _invalid_range(int(match[1]) if match else _media_size(file_id))
        if code == 206 and not first:
            raise DriveFailure("unexpected_partial")
        content_type = upstream.headers.get("Content-Type") or "application/octet-stream"
        mime = content_type.split(";")[0].strip().lower()
        meta = {}
        if as_attachment or not mime.startswith(("video/", "audio/")):
            meta = _get_stream_metadata(file_id)
            if not as_attachment and (meta.get("name") or "").lower().endswith(".srt"):
                upstream.close()
                upstream = None
                return _srt_response(file_id)
            if mime == "application/octet-stream":
                content_type = meta.get("mimeType") or content_type
        transfer.etag = upstream.headers.get("ETag")
        boundary = transfer.validate(upstream, initial=True, suffix=suffix)
        headers = {"Accept-Ranges": "bytes", "Content-Type": content_type, "X-Accel-Buffering": "no"}
        for name in ("ETag", "Last-Modified"):
            if upstream.headers.get(name):
                headers[name] = upstream.headers[name]
        if as_attachment:
            name = (meta.get("name") or "downloaded_file").encode("ascii", "ignore").decode()
            headers["Content-Disposition"] = 'attachment; filename="' + re.sub(r'["\r\n]', '', name) + '"'
        length = transfer.end - transfer.start if transfer.end is not None else None
        if length is not None:
            headers["Content-Length"] = str(length)
        if code == 206:
            headers["Content-Range"] = f"bytes {transfer.start}-{transfer.end - 1}/{transfer.total}"
        logger.info("stream_plan status=%s start=%s expected=%s total=%s", code, transfer.start, length, transfer.total)
        if length == 0:
            return Response(b"", status=code, headers=headers)
        source = transfer.read(upstream, boundary)
        upstream = None
        if code == 206 and length <= _STAGE_LIMIT:
            # Keep the common bounded range atomic without buffering whole movies.
            chunks = list(source)
            if transfer.offset != transfer.end:
                raise DriveFailure("staging_incomplete")
            source = (part for part in chunks)
        else:
            source = transfer.prefetch(source)
            first_chunk = next(source, None)
            if first_chunk is None:
                if length is not None:
                    raise DriveFailure("empty_body")
                return Response(b"", status=code, headers=headers)
            source = _prepend(first_chunk, source)
        logger.info("stream_ready ms=%s", elapsed(transfer.started))
        response = Response(transfer.body(source), status=code, headers=headers)
        response.call_on_close(transfer.stop.set)
        return response
    except Exception as exc:
        if not isinstance(exc, DriveFailure):
            logger.exception("drive_response_error type=%s", type(exc).__name__)
            exc = _drive_error(exc)
        transfer.stop.set()
        if source is not None:
            source.close()
        transfer.summary("stream_failed", exc)
        return Response("Drive stream unavailable", status=exc.status, headers={"Cache-Control": "no-store"})
    finally:
        if upstream is not None:
            upstream.close()


def _prepend(first, rest):
    try:
        yield first
        yield from rest
    finally:
        rest.close()


@curl_bp.route('/stream/<filename>')

# ============================================================================
# LOCAL FILE / AUDIO STREAMING
# ============================================================================

@traced
def stream_file(filename):
    file_path = os.path.join(DOWNLOAD_DIR, filename)
    logger.info(f"stream_file: {filename}")
    if not os.path.exists(file_path):
        logger.warning(f"stream_file: {filename} not found")
        return "File not found", 404
    return Response(open(file_path, "rb"), mimetype=mimetypes.guess_type(file_path)[0])
@curl_bp.route('/stream_local/<folder_id>/<filename>')
@traced
def stream_local_audio(folder_id, filename):
    safe_folder = folder_id.replace('..', '')
    safe_filename = filename.replace('..', '')
    file_path = os.path.join(DOWNLOAD_DIR, safe_folder, safe_filename)
    logger.info(f"stream_local_audio: {safe_folder}/{safe_filename}")
    if not os.path.exists(file_path):
        logger.warning(f"stream_local_audio: not found {file_path}")
        return "Not found", 404
    size = os.path.getsize(file_path)
    range_header = request.headers.get('Range', None)
    if range_header:
        byte_match = re.search(r'bytes=(\d+)-(\d*)', range_header)
        start = int(byte_match.group(1))
        end = int(byte_match.group(2)) if byte_match.group(2) else size - 1
        length = end - start + 1
        with open(file_path, 'rb') as f:
            f.seek(start)
            data = f.read(length)
        rv = Response(data, 206, mimetype="audio/mpeg", direct_passthrough=True)
        rv.headers.add('Content-Range', f'bytes {start}-{end}/{size}')
        rv.headers.add('Accept-Ranges', 'bytes')
        rv.headers.add('Content-Length', str(length))
        return rv
    return Response(open(file_path, "rb"), mimetype="audio/mpeg")

# ============================================================================
# AUTOMATIC AUDIO EXTRACTION QUEUE
# ============================================================================

@traced
def _natural_sort_key(value):
    text = str(value or '').strip().casefold()
    return [(1, int(part)) if part.isdigit() else (0, part)
            for part in re.split(r'(\d+)', text) if part]
@traced
def _get_root_extraction_queue(root_folder_id):
    """Return videos in deterministic folder order for one Library root.

    Folder order is natural/alphanumeric. A folder is completely traversed
    before moving to the next sibling folder. Videos directly inside a folder
    are processed in natural filename order.
    """
    service = get_gdrive_service()
    if not service:
        raise RuntimeError("Google Drive service unavailable")
    item_map = {}
    pending = [root_folder_id]
    while pending:
        batch = pending[:20]
        pending = pending[20:]
        parent_query = " or ".join([f"'{fid}' in parents" for fid in batch])
        page_token = None
        while True:
            result = service.files().list(
                q=f"({parent_query}) and trashed=false",
                fields="nextPageToken, files(id,name,mimeType,parents,size)",
                pageSize=1000,
                pageToken=page_token
            ).execute()
            items = result.get("files", [])
            for item in items:
                item_map[item["id"]] = item
                if item.get("mimeType") == "application/vnd.google-apps.folder":
                    pending.append(item["id"])
            page_token = result.get("nextPageToken")
            if not page_token:
                break
    children = {}
    for item in item_map.values():
        for parent in item.get("parents", []):
            children.setdefault(parent, []).append(item)
    video_exts = VIDEO_EXTENSIONS
    @traced
    def is_video(item):
        return (
            item.get("mimeType") != "application/vnd.google-apps.folder"
            and str(item.get("name", "")).lower().endswith(video_exts)
        )
    @traced
    def has_audio(item, siblings):
        file_id = item.get("id")
        for sibling in siblings:
            if sibling.get("mimeType") == "application/vnd.google-apps.folder":
                continue
            name = str(sibling.get("name", "")).lower()
            if "audio-track-" in name and file_id and file_id.lower() in name:
                return True
        return False
    queue = []
    visited = set()
    @traced
    def walk(folder_id):
        if folder_id in visited:
            return
        visited.add(folder_id)
        siblings = children.get(folder_id, [])
        folders = sorted(
            [x for x in siblings if x.get("mimeType") == "application/vnd.google-apps.folder"],
            key=lambda x: _natural_sort_key(x.get("name", ""))
        )
        files = sorted(
            [x for x in siblings if x.get("mimeType") != "application/vnd.google-apps.folder"],
            key=lambda x: _natural_sort_key(x.get("name", ""))
        )
        for item in files:
            if is_video(item):
                queue.append({
                    "file_id": item["id"],
                    "filename": item.get("name", "Unknown"),
                    "parent_id": folder_id,
                    "has_audio": has_audio(item, siblings)
                })
        for folder in folders:
            walk(folder["id"])
    walk(root_folder_id)
    return queue
@traced
def _auto_extraction_worker(root_folder_id, root_folder_name, convert_hq, stop_event):
    logger.info(
        "Auto extraction started: root=%s name=%s",
        root_folder_id, root_folder_name
    )
    try:
        queue = _get_root_extraction_queue(root_folder_id)
        total = len(queue)
        logger.info("Auto extraction queue for %s contains %s video(s)", root_folder_name, total)
        for index, item in enumerate(queue, start=1):
            if stop_event.is_set():
                logger.info("Auto extraction stopped before item %s/%s", index, total)
                break
            try:
                service = get_gdrive_service()
                siblings = service.files().list(
                    q=f"'{item['parent_id']}' in parents and trashed=false",
                    fields="files(id,name,mimeType)",
                    pageSize=1000
                ).execute().get("files", [])
                already_done = any(
                    x.get("mimeType") != "application/vnd.google-apps.folder"
                    and "audio-track-" in str(x.get("name", "")).lower()
                    and item["file_id"].lower() in str(x.get("name", "")).lower()
                    for x in siblings
                )
            except Exception:
                already_done = item.get("has_audio", False)
            if already_done:
                logger.info(
                    "Auto extraction skip %s (%s/%s): audio already exists",
                    item["filename"], index, total
                )
                continue
            if socketio_instance:
                socketio_instance.emit("auto_extraction_progress", {
                    "root_folder_id": root_folder_id,
                    "root_folder_name": root_folder_name,
                    "current": index,
                    "total": total,
                    "filename": item["filename"],
                    "status": "extracting"
                })
            download_id = f"auto_ext_{uuid.uuid4().hex[:8]}"
            extraction_task(
                download_id,
                item["file_id"],
                item["filename"],
                socketio_instance,
                convert_hq,
                allow_select=False
            )
        if socketio_instance:
            socketio_instance.emit("auto_extraction_progress", {
                "root_folder_id": root_folder_id,
                "root_folder_name": root_folder_name,
                "current": total,
                "total": total,
                "filename": "",
                "status": "stopped" if stop_event.is_set() else "complete"
            })
    except Exception as e:
        logger.exception("Auto extraction worker failed for root %s", root_folder_id)
        if socketio_instance:
            socketio_instance.emit("auto_extraction_progress", {
                "root_folder_id": root_folder_id,
                "root_folder_name": root_folder_name,
                "current": 0,
                "total": 0,
                "filename": "",
                "status": "error",
                "error": str(e)
            })
    finally:
        with auto_extraction_lock:
            auto_extraction_jobs.pop(root_folder_id, None)
@curl_bp.route("/auto_extract_folder/start", methods=["POST"])
@traced
def start_auto_extract_folder():
    data = request.get_json(silent=True) or {}
    root_folder_id = data.get("root_folder_id")
    root_folder_name = data.get("root_folder_name") or "Library folder"
    convert_hq = bool(data.get("convert_hq", False))
    if not root_folder_id:
        return jsonify({"success": False, "error": "Missing root folder ID"}), 400
    with auto_extraction_lock:
        existing = auto_extraction_jobs.get(root_folder_id)
        if existing:
            return jsonify({"success": True, "already_running": True})
        stop_event = threading.Event()
        auto_extraction_jobs[root_folder_id] = stop_event
    worker_thread(
        target=_auto_extraction_worker,
        args=(root_folder_id, root_folder_name, convert_hq, stop_event),
        daemon=True,
        name=f"auto-extract-{root_folder_id[:8]}"
    ).start()
    return jsonify({"success": True, "already_running": False})
@curl_bp.route("/auto_extract_folder/stop", methods=["POST"])
@traced
def stop_auto_extract_folder():
    data = request.get_json(silent=True) or {}
    root_folder_id = data.get("root_folder_id")
    if not root_folder_id:
        return jsonify({"success": False, "error": "Missing root folder ID"}), 400
    with auto_extraction_lock:
        job = auto_extraction_jobs.get(root_folder_id)
        if job:
            job.set()
    return jsonify({"success": True, "running": bool(job)})
@curl_bp.route("/extract_audio_manual", methods=["POST"])

# ============================================================================
# MANUAL EXTRACTION, ZIP & FOLDER UTILITIES
# ============================================================================

@traced
def extract_audio_manual():
    data = request.get_json(silent=True) or {}
    file_id = data.get('file_id')
    filename = data.get('filename')
    convert_hq = data.get('convert_hq', False)
    logger.info(f"extract_audio_manual: file_id={file_id}, filename={filename}, convert_hq={convert_hq}")
    if not file_id or not filename:
        logger.warning("extract_audio_manual: missing parameters")
        return jsonify({'success': False, 'error': 'Missing file ID or name'})
    with manual_extraction_lock:
        for existing_id, existing_controller in list(active_downloads.items()):
            if (
                getattr(existing_controller, "mode", None) == "extract"
                and getattr(existing_controller, "file_id", None) == file_id
                and not getattr(existing_controller, "is_cancelled", False)
            ):
                logger.warning(
                    "extract_audio_manual: already running file_id=%s download_id=%s",
                    file_id, existing_id
                )
                return jsonify({
                    'success': True,
                    'already_running': True,
                    'download_id': existing_id
                })
        download_id = f"ext_{uuid.uuid4().hex[:8]}"
    worker_thread(target=extraction_task, args=(download_id, file_id, filename, socketio_instance, convert_hq), daemon=True).start()
    return jsonify({'success': True, 'download_id': download_id})

TEXT_SUBTITLE_CODECS = {
    "subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text",
    "tx3g", "ttml", "sami", "microdvd", "jacosub", "mpl2",
    "pjs", "realtext", "stl", "subviewer", "subviewer1", "vplayer"
}

SUBTITLE_LANG_MAP = {
    "en": "ENG", "eng": "ENG", "english": "ENG",
    "hi": "HIN", "hin": "HIN", "hindi": "HIN",
    "es": "SPA", "spa": "SPA", "spanish": "SPA", "espanol": "SPA", "español": "SPA", "castilian": "SPA",
    "fr": "FRE", "fre": "FRE", "fra": "FRE", "french": "FRE", "francais": "FRE", "français": "FRE",
    "de": "GER", "ger": "GER", "deu": "GER", "german": "GER", "deutsch": "GER",
    "it": "ITA", "ita": "ITA", "italian": "ITA", "italiano": "ITA",
    "pt": "POR", "por": "POR", "portuguese": "POR", "portugues": "POR", "português": "POR",
    "ru": "RUS", "rus": "RUS", "russian": "RUS",
    "ja": "JPN", "jpn": "JPN", "japanese": "JPN",
    "ko": "KOR", "kor": "KOR", "korean": "KOR",
    "zh": "CHI", "chi": "CHI", "zho": "CHI", "chinese": "CHI", "mandarin": "CHI", "cantonese": "CHI",
    "ar": "ARA", "ara": "ARA", "arabic": "ARA",
    "tr": "TUR", "tur": "TUR", "turkish": "TUR",
    "nl": "DUT", "dut": "DUT", "nld": "DUT", "dutch": "DUT",
    "pl": "POL", "pol": "POL", "polish": "POL",
    "sv": "SWE", "swe": "SWE", "swedish": "SWE",
    "no": "NOR", "nor": "NOR", "nob": "NOR", "nno": "NOR", "norwegian": "NOR",
    "da": "DAN", "dan": "DAN", "danish": "DAN",
    "fi": "FIN", "fin": "FIN", "finnish": "FIN",
    "el": "GRE", "gre": "GRE", "ell": "GRE", "greek": "GRE",
    "he": "HEB", "heb": "HEB", "hebrew": "HEB",
    "th": "THA", "tha": "THA", "thai": "THA",
    "vi": "VIE", "vie": "VIE", "vietnamese": "VIE",
    "id": "IND", "ind": "IND", "indonesian": "IND",
    "ms": "MAY", "may": "MAY", "msa": "MAY", "malay": "MAY",
    "ta": "TAM", "tam": "TAM", "tamil": "TAM",
    "te": "TEL", "tel": "TEL", "telugu": "TEL",
    "ml": "MAL", "mal": "MAL", "malayalam": "MAL",
    "kn": "KAN", "kan": "KAN", "kannada": "KAN",
    "mr": "MAR", "mar": "MAR", "marathi": "MAR",
    "gu": "GUJ", "guj": "GUJ", "gujarati": "GUJ",
    "pa": "PAN", "pan": "PAN", "punjabi": "PAN",
    "bn": "BEN", "ben": "BEN", "bengali": "BEN", "bangla": "BEN",
    "ur": "URD", "urd": "URD", "urdu": "URD",
    "uk": "UKR", "ukr": "UKR", "ukrainian": "UKR",
    "cs": "CZE", "cze": "CZE", "ces": "CZE", "czech": "CZE",
    "ro": "RUM", "rum": "RUM", "ron": "RUM", "romanian": "RUM",
    "hu": "HUN", "hun": "HUN", "hungarian": "HUN",
    "hr": "HRV", "hrv": "HRV", "croatian": "HRV",
    "bg": "BUL", "bul": "BUL", "bulgarian": "BUL",
    "fa": "PER", "per": "PER", "fas": "PER", "persian": "PER", "farsi": "PER",
    "fil": "FIL", "tl": "FIL", "tgl": "FIL", "filipino": "FIL", "tagalog": "FIL",
}

@traced
def _normalize_subtitle_lang(raw_lang, raw_title, sub_idx):
    lang_clean = str(raw_lang or "").strip().lower()
    if lang_clean and lang_clean not in ("und", "unknown", "none"):
        primary = re.split(r"[-_\s/]+", lang_clean)[0]
        if lang_clean in SUBTITLE_LANG_MAP:
            return SUBTITLE_LANG_MAP[lang_clean]
        if primary in SUBTITLE_LANG_MAP:
            return SUBTITLE_LANG_MAP[primary]
        letters = re.sub(r"[^a-zA-Z]+", "", primary)
        if letters:
            return letters[:3].upper()
    title_clean = str(raw_title or "").strip().lower()
    if title_clean:
        for token in re.split(r"[^a-zA-Zñç]+", title_clean):
            if token in SUBTITLE_LANG_MAP:
                return SUBTITLE_LANG_MAP[token]
    return f"SUB{sub_idx + 1}"

@traced
def probe_subtitles_from_url(video_url, headers=None, controller=None, source_size=0):
    if not FFMPEG_AVAILABLE or not FFPROBE_AVAILABLE:
        logger.error("Subtitle probe unavailable: ffmpeg/ffprobe missing")
        return [], 0.0, 0
    final_headers_args = []
    if headers:
        header_str = "".join(f"{k}: {v}\r\n" for k, v in headers.items())
        if header_str:
            final_headers_args = ["-headers", header_str]
    http_options_seekable = [
        "-seekable", "1",
        "-reconnect", "1",
        "-reconnect_streamed", "1",
        "-reconnect_on_network_error", "1",
        "-reconnect_on_http_error", "429,500,502,503,504",
        "-reconnect_delay_max", "10",
    ]
    http_options_streamed = [
        "-seekable", "0",
        "-reconnect", "1",
        "-reconnect_streamed", "1",
        "-reconnect_on_network_error", "1",
        "-reconnect_on_http_error", "429,500,502,503,504",
        "-reconnect_delay_max", "10",
    ]
    if controller and controller.is_cancelled:
        return [], 0.0, 0
    try:
        probe_cmd = [
            "ffprobe", "-v", "error",
            "-rw_timeout", "90000000",
            "-analyzeduration", "20M", "-probesize", "20M",
            *http_options_seekable,
            *final_headers_args,
            "-print_format", "json", "-show_format", "-show_streams",
            "-select_streams", "s", video_url
        ]
        probe = subprocess.run(probe_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=90)
        if probe.returncode != 0:
            probe_cmd = [
                "ffprobe", "-v", "error",
                "-rw_timeout", "90000000",
                "-analyzeduration", "20M", "-probesize", "20M",
                *http_options_streamed,
                *final_headers_args,
                "-print_format", "json", "-show_format", "-show_streams",
                "-select_streams", "s", video_url
            ]
            probe = subprocess.run(probe_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=90)
            if probe.returncode != 0:
                logger.error("Subtitle probe failed for %s: %s", video_url, probe.stderr[-4000:])
                return [], 0.0, 0
        probe_data = json.loads(probe.stdout or "{}")
        sub_streams = probe_data.get("streams", [])
        if not sub_streams:
            return [], 0.0, 0
        try:
            total_duration = float(probe_data.get("format", {}).get("duration") or 0)
        except (TypeError, ValueError):
            total_duration = 0.0
        try:
            video_size_bytes = int(source_size or 0)
        except (TypeError, ValueError):
            video_size_bytes = 0
        if video_size_bytes <= 0:
            try:
                video_size_bytes = int(probe_data.get("format", {}).get("size") or 0)
            except (TypeError, ValueError):
                video_size_bytes = 0
        if video_size_bytes <= 0 and total_duration > 0:
            try:
                bit_rate = int(probe_data.get("format", {}).get("bit_rate") or 0)
                if bit_rate > 0:
                    video_size_bytes = int((bit_rate / 8.0) * total_duration)
            except (TypeError, ValueError):
                video_size_bytes = 0

        tracks = []
        used_names = set()
        for sub_idx, stream in enumerate(sub_streams):
            codec = str(stream.get("codec_name", "")).lower()
            if codec not in TEXT_SUBTITLE_CODECS:
                logger.info("Skipping non-text subtitle stream #%s (codec=%s)", sub_idx, codec)
                continue
            tags = stream.get("tags") or {}
            raw_lang = tags.get("language") or ""
            raw_title = str(tags.get("title") or "").strip()
            lang_code = _normalize_subtitle_lang(raw_lang, raw_title, sub_idx)
            candidate = lang_code
            counter = 2
            while candidate.upper() in used_names:
                candidate = f"{lang_code}_{counter}"
                counter += 1
            used_names.add(candidate.upper())
            tracks.append({
                "index": sub_idx,
                "lang": lang_code,
                "title": raw_title,
                "codec": codec.upper(),
                "filename": f"{candidate.upper()}.srt"
            })
        return tracks, total_duration, video_size_bytes
    except Exception:
        logger.exception("probe_subtitles_from_url failed for %s", video_url)
        return [], 0.0, 0

@traced
def extract_subtitles_from_url(video_url, selected_tracks, total_duration=0.0, video_size_bytes=0,
                               socketio=None, download_id=None, headers=None,
                               controller=None, output_dir=None):
    if not FFMPEG_AVAILABLE or not selected_tracks:
        return []
    target_dir = output_dir if output_dir else DOWNLOAD_DIR
    os.makedirs(target_dir, exist_ok=True)
    final_headers_args = []
    if headers:
        header_str = "".join(f"{k}: {v}\r\n" for k, v in headers.items())
        if header_str:
            final_headers_args = ["-headers", header_str]
    http_options_seekable = [
        "-seekable", "1",
        "-reconnect", "1",
        "-reconnect_streamed", "1",
        "-reconnect_on_network_error", "1",
        "-reconnect_on_http_error", "429,500,502,503,504",
        "-reconnect_delay_max", "10",
    ]
    http_options_streamed = [
        "-seekable", "0",
        "-reconnect", "1",
        "-reconnect_streamed", "1",
        "-reconnect_on_network_error", "1",
        "-reconnect_on_http_error", "429,500,502,503,504",
        "-reconnect_delay_max", "10",
    ]
    @traced
    def cancelled():
        return bool(controller and controller.is_cancelled)
    try:
        output_paths = []
        map_args = []
        for track in selected_tracks:
            sub_path = os.path.join(target_dir, track["filename"])
            if os.path.exists(sub_path):
                try: os.remove(sub_path)
                except OSError: pass
            output_paths.append(sub_path)
            map_args.extend(["-map", f"0:s:{track['index']}", "-vn", "-an", "-dn", "-c:s", "srt", sub_path])

        total_tracks = len(output_paths)
        clean_title = getattr(controller, "source_filename", "") or "Subtitle Extraction"

        cmd_attempts = [
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
             "-progress", "pipe:1", "-nostats",
             "-rw_timeout", "180000000", *http_options_seekable, *final_headers_args,
             "-i", video_url, *map_args],
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
             "-progress", "pipe:1", "-nostats",
             "-rw_timeout", "180000000", *http_options_streamed, *final_headers_args,
             "-i", video_url, *map_args],
        ]

        final_return_code = 1
        for attempt_no, cmd in enumerate(cmd_attempts, 1):
            stderr_capture = None
            try:
                if attempt_no > 1:
                    for p in output_paths:
                        if os.path.exists(p):
                            try: os.remove(p)
                            except OSError: pass
                stderr_capture = tempfile.TemporaryFile(mode="w+b")
                process = subprocess.Popen(
                    cmd, stdout=subprocess.PIPE, stderr=stderr_capture,
                    stdin=subprocess.DEVNULL, text=True, bufsize=1
                )
                if controller:
                    controller.process = process
                last_emit = 0.0
                start_time = time.time()
                last_progress_time = start_time
                prev_emit_time = start_time
                prev_bytes_read = 0
                selector = selectors.DefaultSelector()
                selector.register(process.stdout, selectors.EVENT_READ)
                try:
                    while True:
                        if cancelled():
                            process.terminate()
                            try: process.wait(timeout=5)
                            except subprocess.TimeoutExpired:
                                process.kill(); process.wait(timeout=5)
                            return []
                        events = selector.select(timeout=1.0)
                        now = time.time()
                        if events:
                            for key, _ in events:
                                line = key.fileobj.readline()
                                if not line:
                                    continue
                                last_progress_time = now
                                line = line.strip()
                                if line.startswith("out_time_ms="):
                                    try:
                                        current_seconds = max(0.0, int(line.split("=", 1)[1]) / 1_000_000)
                                    except (ValueError, IndexError):
                                        continue
                                    pct = min(current_seconds / total_duration * 100, 99.9) if total_duration > 0 else 0.0
                                    if total_duration > 0:
                                        converted_tracks = min(total_tracks, int((pct / 100.0) * total_tracks) + 1)
                                    else:
                                        ready_count = sum(1 for p in output_paths if os.path.exists(p) and os.path.getsize(p) > 0)
                                        converted_tracks = min(total_tracks, max(1, ready_count))
                                    if socketio and download_id and now - last_emit >= 0.8:
                                        elapsed = max(now - start_time, 0.1)
                                        rate = current_seconds / elapsed
                                        eta = (total_duration - current_seconds) / rate if (rate > 0 and total_duration > current_seconds) else 0
                                        if video_size_bytes > 0 and total_duration > 0:
                                            est_bytes_read = int(video_size_bytes * min(current_seconds / total_duration, 1.0))
                                            dt = max(now - prev_emit_time, 0.1)
                                            dbytes = max(0, est_bytes_read - prev_bytes_read)
                                            inst_speed = dbytes / dt
                                            avg_speed = est_bytes_read / elapsed
                                            speed_bps = (0.6 * inst_speed + 0.4 * avg_speed) if dbytes > 0 else avg_speed
                                            speed_str = format_speed(speed_bps)
                                            prev_emit_time = now
                                            prev_bytes_read = est_bytes_read
                                        else:
                                            cur_out_bytes = sum(os.path.getsize(p) for p in output_paths if os.path.exists(p))
                                            speed_str = format_speed(cur_out_bytes / elapsed)
                                        status = {
                                            "download_id": download_id,
                                            "filename": clean_title,
                                            "source_filename": getattr(controller, "source_filename", ""),
                                            "file_id": getattr(controller, "file_id", ""),
                                            "mode": "extract_sub", "phase": "extracting",
                                            "percentage": pct,
                                            "speed": speed_str,
                                            "eta": format_time(eta),
                                            "downloaded": str(converted_tracks),
                                            "total_size": str(total_tracks)
                                        }
                                        if controller: controller.last_status = status
                                        socketio.emit("download_progress", status)
                                        last_emit = now
                        if process.poll() is not None:
                            break
                        if now - last_progress_time > 180:
                            process.terminate()
                            try: process.wait(timeout=5)
                            except subprocess.TimeoutExpired:
                                process.kill(); process.wait(timeout=5)
                            raise RuntimeError("Subtitle extraction timed out")
                finally:
                    selector.close()
                final_return_code = process.wait(timeout=10)
                if final_return_code == 0 and any(os.path.exists(p) and os.path.getsize(p) > 0 for p in output_paths):
                    break
                stderr_capture.seek(0)
                diag = stderr_capture.read().decode("utf-8", errors="replace")[-8000:].strip()
                logger.error("Subtitle ffmpeg attempt %s failed (rc=%s): %s", attempt_no, final_return_code, diag)
            except Exception:
                logger.exception("Subtitle ffmpeg attempt %s failed", attempt_no)
            finally:
                if controller:
                    controller.process = None
                if stderr_capture:
                    try: stderr_capture.close()
                    except Exception: pass

        return [p for p in output_paths if os.path.exists(p) and os.path.getsize(p) > 0]
    except Exception:
        logger.exception("extract_subtitles_from_url failed for %s", video_url)
        return []

@traced
def subtitle_extraction_task(download_id, file_id, filename, socketio):
    logger.info("subtitle_extraction_task started: download_id=%s file_id=%s filename=%s", download_id, file_id, filename)
    controller = DownloadController(download_id, f"drive://{file_id}", mode="extract_sub")
    controller.file_id = file_id
    controller.source_filename = filename
    controller.selection_event = threading.Event()
    controller.selected_sub_indices = None
    controller.available_subtitles = []
    controller.last_status = {
        "download_id": download_id, "filename": filename,
        "source_filename": filename, "file_id": file_id,
        "mode": "extract_sub", "phase": "probing", "percentage": 0,
        "speed": "Fetching subtitles...", "eta": "--", "downloaded": "0", "total_size": "0"
    }
    active_downloads[download_id] = controller

    @traced
    def emit_error(message):
        if socketio and not controller.is_cancelled:
            socketio.emit("download_error", {
                "download_id": download_id, "filename": filename,
                "file_id": file_id, "mode": "extract_sub", "error": str(message)
            })

    extraction_output_dir = None
    try:
        if socketio:
            socketio.emit("download_progress", controller.last_status)
        service = get_gdrive_service()
        if not service:
            emit_error("Google Drive service unavailable")
            return
        file_meta = service.files().get(fileId=file_id, fields="parents,name,size").execute()
        parents = file_meta.get("parents") or []
        folder_id = parents[0] if parents else None
        source_size = int(file_meta.get("size") or 0)
        if not folder_id:
            emit_error("Parent folder not found")
            return
        if controller.is_cancelled:
            return
        creds = get_credentials()
        if not creds:
            emit_error("Google Drive authentication failed")
            return
        source_url = f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media"
        source_headers = {
            "Authorization": f"Bearer {creds.token}",
            "User-Agent": "BoltDownloader/1.0",
        }
        tracks, total_duration, video_size_bytes = probe_subtitles_from_url(
            source_url, headers=source_headers, controller=controller, source_size=source_size
        )
        if controller.is_cancelled:
            return
        if not tracks:
            emit_error("No text subtitles found in this video (or subtitles are image-based PGS/VobSub).")
            return

        controller.available_subtitles = tracks
        select_status = {
            "download_id": download_id, "filename": filename,
            "source_filename": filename, "file_id": file_id,
            "mode": "extract_sub", "phase": "select_subs", "percentage": 0,
            "speed": f"{len(tracks)} found", "eta": "Select",
            "downloaded": "0", "total_size": str(len(tracks)),
            "subtitles": tracks
        }
        controller.last_status = select_status
        if socketio:
            socketio.emit("download_progress", select_status)

        wait_deadline = time.time() + 900
        while not controller.selection_event.is_set():
            if controller.is_cancelled:
                return
            if time.time() > wait_deadline:
                emit_error("Subtitle selection timed out.")
                return
            controller.selection_event.wait(timeout=1.0)

        if controller.is_cancelled:
            return

        chosen_indices = controller.selected_sub_indices or set()
        selected_tracks = [t for t in tracks if t["index"] in chosen_indices]
        if not selected_tracks:
            emit_error("No subtitles selected.")
            return

        # Re-normalize chosen filenames so if user picks only 1 English track out of 2, it becomes ENG.srt cleanly
        used_final_names = set()
        normalized_selected = []
        for t in selected_tracks:
            lang_code = t["lang"].upper()
            cand = lang_code
            cnt = 2
            while cand in used_final_names:
                cand = f"{lang_code}_{cnt}"
                cnt += 1
            used_final_names.add(cand)
            t_copy = dict(t)
            t_copy["filename"] = f"{cand}.srt"
            normalized_selected.append(t_copy)
        selected_tracks = normalized_selected

        creds = get_credentials()
        if not creds:
            emit_error("Google Drive authentication failed")
            return
        source_headers["Authorization"] = f"Bearer {creds.token}"

        starting_status = {
            "download_id": download_id, "filename": filename,
            "source_filename": filename, "file_id": file_id,
            "mode": "extract_sub", "phase": "extracting", "percentage": 0,
            "speed": "0.0 B/s", "eta": "--",
            "downloaded": "0", "total_size": str(len(selected_tracks))
        }
        controller.last_status = starting_status
        if socketio:
            socketio.emit("download_progress", starting_status)

        extraction_output_dir = os.path.join(DOWNLOAD_DIR, f"sub_extract_{download_id}")
        os.makedirs(extraction_output_dir, exist_ok=True)
        extracted_paths = extract_subtitles_from_url(
            source_url, selected_tracks,
            total_duration=total_duration, video_size_bytes=video_size_bytes,
            socketio=socketio, download_id=download_id,
            headers=source_headers, controller=controller,
            output_dir=extraction_output_dir
        )
        if controller.is_cancelled:
            return
        if not extracted_paths:
            emit_error("Failed to extract selected subtitles.")
            return

        upload_service = get_gdrive_service()
        if not upload_service:
            emit_error("Google Drive service unavailable during upload")
            return

        existing_by_name = {}
        try:
            existing_res = upload_service.files().list(
                q=f"'{folder_id}' in parents and trashed=false",
                fields="files(id, name)",
                pageSize=1000
            ).execute()
            for f_item in existing_res.get("files", []):
                existing_by_name[str(f_item.get("name", "")).lower()] = f_item.get("id")
        except Exception:
            logger.exception("Failed checking existing subtitles in folder %s", folder_id)

        uploaded_count = 0
        total_subs = len(extracted_paths)
        upload_start_time = time.time()
        uploaded_bytes = 0
        for idx, sub_path in enumerate(extracted_paths, 1):
            if controller.is_cancelled:
                return
            sub_name = os.path.basename(sub_path)
            sub_size = os.path.getsize(sub_path)
            if socketio:
                elapsed_up = max(time.time() - upload_start_time, 0.1)
                up_speed = (uploaded_bytes + sub_size) / elapsed_up
                status_payload = {
                    "download_id": download_id, "filename": filename,
                    "source_filename": filename, "file_id": file_id,
                    "mode": "extract_sub", "phase": "uploading",
                    "percentage": (idx / total_subs) * 100,
                    "speed": format_speed(up_speed), "eta": "--",
                    "downloaded": str(idx), "total_size": str(total_subs)
                }
                controller.last_status = status_payload
                socketio.emit("download_progress", status_payload)

            existing_id = existing_by_name.get(sub_name.lower())
            res = None
            if existing_id:
                try:
                    media = MediaFileUpload(sub_path, mimetype="text/plain", resumable=True, chunksize=2*1024*1024)
                    res = upload_service.files().update(
                        fileId=existing_id,
                        body={"name": sub_name},
                        media_body=media,
                        fields="id, name, size, mimeType, webViewLink"
                    ).execute()
                    res["folder_id"] = folder_id
                    logger.info("Updated existing subtitle %s (id=%s) in folder %s", sub_name, existing_id, folder_id)
                except Exception:
                    logger.exception("Updating existing subtitle %s failed; creating new file", sub_name)
                    res = None

            if not res:
                res = upload_file_to_drive(sub_path, sub_name, download_id, parent_id=folder_id)

            uploaded_bytes += sub_size
            if res and res.get("id"):
                uploaded_count += 1
                if not any(h.get("gdrive_id") == res.get("id") for h in download_history):
                    download_history.append({
                        "name": sub_name, "size": sub_size,
                        "date": datetime.now().strftime("%Y-%m-%d %H:%M"),
                        "gdrive_id": res.get("id"), "gdrive_link": res.get("webViewLink", ""),
                        "folder_id": folder_id, "is_folder": False, "storage": "drive",
                        "parent_video_id": file_id
                    })

        if uploaded_count == 0:
            emit_error("Subtitles were extracted but could not be uploaded.")
            return

        sync_history_to_drive()
        time.sleep(0.5)
        if socketio:
            socketio.emit("download_complete", {
                "download_id": download_id, "filename": filename,
                "file_id": file_id, "mode": "extract_sub"
            })
            socketio.emit("library_update")
        logger.info("subtitle_extraction_task completed for %s (%s file(s))", file_id, uploaded_count)
    except Exception as e:
        logger.exception("subtitle_extraction_task failed for %s", file_id)
        emit_error(e)
    finally:
        if extraction_output_dir and os.path.isdir(extraction_output_dir):
            shutil.rmtree(extraction_output_dir, ignore_errors=True)
        active_downloads.pop(download_id, None)

@curl_bp.route("/extract_subs_manual", methods=["POST"])
@traced
def extract_subs_manual():
    data = request.get_json(silent=True) or {}
    file_id = data.get("file_id")
    filename = data.get("filename")
    if not file_id or not filename:
        return jsonify({"success": False, "error": "Missing file ID or name"})
    with manual_extraction_lock:
        for existing_id, existing_controller in list(active_downloads.items()):
            if (
                getattr(existing_controller, "mode", None) == "extract_sub"
                and getattr(existing_controller, "file_id", None) == file_id
                and not getattr(existing_controller, "is_cancelled", False)
            ):
                return jsonify({"success": True, "already_running": True, "download_id": existing_id})
        download_id = f"sub_{uuid.uuid4().hex[:8]}"
    worker_thread(
        target=subtitle_extraction_task,
        args=(download_id, file_id, filename, socketio_instance),
        daemon=True
    ).start()
    return jsonify({"success": True, "download_id": download_id})

@traced
def safe_zip_name(name: str) -> str:
    name = (name or "").strip()
    name = re.sub(r'[<>:"/\|?*\x00- ]', "_", name)
    name = re.sub(r"\s+", " ", name).strip()
    return (name[:150]) or "download"
@traced
def _safe_extract_member_path(dest_root: str, member_name: str) -> str:
    dest_abs = os.path.abspath(dest_root)
    rel = member_name.replace("\\", "/").lstrip("/")
    target = os.path.abspath(os.path.join(dest_abs, rel))
    if not (target == dest_abs or target.startswith(dest_abs + os.sep)):
        safe_base = os.path.basename(rel) or "file"
        target = os.path.join(dest_abs, safe_base)
    return target

@traced
def extract_all_zips(zip_path: str, extract_root: str, controller=None, socketio=None,
                     download_id=None, display_name=None) -> list:
    """
    Recursively extract a ZIP and any nested ZIPs in chunks while emitting live
    unzipping progress (percentage, speed, ETA, extracted/total uncompressed size).
    Returns a list of all non-ZIP file paths (flat).
    """
    logger.info(f"extract_all_zips: starting extraction of {zip_path} into {extract_root}")
    all_files = []
    title = display_name or os.path.splitext(os.path.basename(zip_path))[0]
    start_time = time.time()
    last_emit = 0.0
    prev_emit_time = start_time
    prev_extracted_bytes = 0
    extracted_bytes = 0
    total_unzip_bytes = 0
    chunk_size = 512 * 1024

    @traced
    def emit_unzip_progress(force=False):
        nonlocal last_emit, prev_emit_time, prev_extracted_bytes
        if not socketio or not download_id:
            return
        now = time.time()
        if not force and (now - last_emit) < 0.35:
            return
        elapsed = max(now - start_time, 0.1)
        dt = max(now - prev_emit_time, 0.1)
        dbytes = max(0, extracted_bytes - prev_extracted_bytes)
        inst_speed = dbytes / dt
        avg_speed = extracted_bytes / elapsed
        speed_bps = (0.65 * inst_speed + 0.35 * avg_speed) if dbytes > 0 else avg_speed
        total_ref = max(total_unzip_bytes, extracted_bytes, 1)
        pct = min((extracted_bytes / total_ref) * 100.0, 99.9) if not force else 100.0
        remaining = max(0, total_ref - extracted_bytes)
        eta = (remaining / speed_bps) if speed_bps > 0 else 0
        payload = {
            "download_id": download_id,
            "filename": title,
            "source_filename": title,
            "mode": "zip",
            "phase": "unzipping",
            "percentage": pct,
            "speed": format_speed(speed_bps),
            "eta": format_time(eta),
            "downloaded": extracted_bytes,
            "total_size": total_ref,
        }
        if controller:
            controller.last_status = payload
        socketio.emit("download_progress", payload)
        last_emit = now
        prev_emit_time = now
        prev_extracted_bytes = extracted_bytes

    @traced
    def extract_one(current_zip_path, current_root):
        nonlocal all_files, extracted_bytes, total_unzip_bytes
        logger.info(f"extract_one: extracting {current_zip_path} into {current_root}")
        nested_zips = []
        with zipfile.ZipFile(current_zip_path, 'r') as zf:
            infos = [info for info in zf.infolist() if not info.is_dir()]
            archive_uncompressed = sum(max(0, int(info.file_size or 0)) for info in infos)
            total_unzip_bytes += archive_uncompressed
            if total_unzip_bytes > 0:
                emit_unzip_progress(force=False)
            for info in infos:
                if controller and controller.is_cancelled:
                    return
                target_path = _safe_extract_member_path(current_root, info.filename)
                parent_dir = os.path.dirname(target_path)
                if parent_dir:
                    os.makedirs(parent_dir, exist_ok=True)
                with zf.open(info, 'r') as src, open(target_path, 'wb') as dst:
                    while True:
                        if controller and controller.is_cancelled:
                            return
                        buf = src.read(chunk_size)
                        if not buf:
                            break
                        dst.write(buf)
                        extracted_bytes += len(buf)
                        emit_unzip_progress(force=False)
                if target_path.lower().endswith('.zip'):
                    nested_zips.append(target_path)
                else:
                    all_files.append(target_path)
        for nz in nested_zips:
            if controller and controller.is_cancelled:
                return
            logger.info(f"extract_one: found nested ZIP: {nz}")
            nested_root = os.path.join(
                os.path.dirname(nz),
                f"_extracted_{os.path.splitext(os.path.basename(nz))[0]}"
            )
            os.makedirs(nested_root, exist_ok=True)
            extract_one(nz, nested_root)

    extract_one(zip_path, extract_root)
    if controller and controller.is_cancelled:
        return []
    emit_unzip_progress(force=True)
    logger.info(f"extract_all_zips: finished, found {len(all_files)} non-ZIP files")
    return all_files

@traced
def ensure_drive_folder(service, root_parent_id: str, relative_folder_path: str, cache: dict):
    """Create nested Drive folders for a relative path and return the final folder id."""
    if not relative_folder_path or relative_folder_path in ('.', os.sep):
        return root_parent_id
    current_parent = root_parent_id
    current_key = ''
    parts = [p for p in relative_folder_path.split(os.sep) if p and p not in ('.', '..')]
    for part in parts:
        current_key = os.path.join(current_key, part) if current_key else part
        if current_key in cache:
            current_parent = cache[current_key]
            continue
        safe_part = part.replace("'", "\'")
        query = (
            f"name='{safe_part}' and mimeType='application/vnd.google-apps.folder' and "
            f"'{current_parent}' in parents and trashed=false"
        )
        results = service.files().list(q=query, fields='files(id, name)').execute()
        items = results.get('files', [])
        if items:
            folder_id = items[0]['id']
        else:
            meta = {
                'name': part,
                'mimeType': 'application/vnd.google-apps.folder',
                'parents': [current_parent]
            }
            folder_id = service.files().create(body=meta, fields='id').execute()['id']
        cache[current_key] = folder_id
        current_parent = folder_id
    return current_parent

@traced
def zip_extraction_url_task(controller, socketio=None):
    download_id = controller.download_id
    url = controller.url
    current_run_id = controller.active_run_id
    controller.mode = 'zip'
    logger.info(f"ZIP extraction started: download_id={download_id}, url={url}")
    zip_path = None
    extract_root = None
    try:
        gid = extract_gdrive_id(url)
        if gid:
            creds = get_credentials()
            if creds:
                url = f"https://www.googleapis.com/drive/v3/files/{gid}?alt=media"
                controller.url = url
                controller.session.headers.update({"Authorization": f"Bearer {creds.token}"})
                if not controller.final_filename:
                    meta = get_file_metadata(gid)
                    controller.final_filename = meta.get('name')
        if not controller.final_filename:
            try:
                head = controller.session.head(url, timeout=10, allow_redirects=True)
                controller.determine_filename(head.headers)
            except:
                controller.determine_filename()
        raw_filename = controller.final_filename or 'download.zip'
        name_part, ext_part = os.path.splitext(raw_filename)
        if ext_part.lower() != '.zip':
            ext_part = '.zip'
        if len(name_part) > 150:
            name_part = name_part[:150]
        filename = name_part + ext_part
        controller.final_filename = filename
        logger.info(f"ZIP: final filename = {filename}")
        main_folder_name = safe_zip_name(name_part)
        logger.info(f"ZIP: main folder name = {main_folder_name}")
        zip_path = os.path.join(DOWNLOAD_DIR, filename)
        controller.local_filepath = zip_path
        extract_root = os.path.join(DOWNLOAD_DIR, f'extracted_{download_id}')
        os.makedirs(extract_root, exist_ok=True)
        resume_byte_pos = os.path.getsize(zip_path) if os.path.exists(zip_path) else 0
        dl_headers = {}
        if resume_byte_pos > 0:
            dl_headers['Range'] = f"bytes={resume_byte_pos}-"
        init_dl_status = {
            'download_id': download_id,
            'filename': filename,
            'mode': 'zip',
            'phase': 'downloading',
            'percentage': 0,
            'speed': 'Connecting...',
            'eta': '--',
            'downloaded': resume_byte_pos,
            'total_size': getattr(controller, 'probed_size', 0) or 0,
        }
        controller.last_status = init_dl_status
        if socketio:
            socketio.emit('download_progress', init_dl_status)
        logger.info(f"ZIP: downloading from {url} (resume_byte_pos={resume_byte_pos})")
        with controller.session.get(url, headers=dl_headers, stream=True, timeout=30) as r:
            r.raise_for_status()
            file_mode = 'ab' if r.status_code == 206 else 'wb'
            if r.status_code != 206:
                resume_byte_pos = 0
            total_size = int(r.headers.get('content-length', 0)) + resume_byte_pos
            downloaded = resume_byte_pos
            start_time = time.time()
            last_emit = 0
            with open(zip_path, file_mode, buffering=1024 * 1024) as f:
                for chunk in r.iter_content(chunk_size=1024 * 1024):
                    if controller.is_cancelled:
                        logger.info("ZIP: download cancelled by user")
                        return
                    if controller.is_paused or controller.active_run_id != current_run_id:
                        return
                    if not chunk:
                        continue
                    f.write(chunk)
                    downloaded += len(chunk)
                    now = time.time()
                    if now - last_emit >= 0.5:
                        speed = (downloaded - resume_byte_pos) / max(now - start_time, 0.1)
                        pct = (downloaded / total_size * 100) if total_size else 0
                        dl_status = {
                            'download_id': download_id,
                            'filename': filename,
                            'mode': 'zip',
                            'phase': 'downloading',
                            'percentage': pct,
                            'speed': format_speed(speed),
                            'eta': format_time((total_size - downloaded) / speed if speed > 0 and total_size else 0),
                            'downloaded': downloaded,
                            'total_size': total_size,
                        }
                        controller.last_status = dl_status
                        if socketio:
                            socketio.emit('download_progress', dl_status)
                        last_emit = now
        logger.info(f"ZIP: download finished. size={downloaded}")
        if controller.is_cancelled or controller.is_paused or controller.active_run_id != current_run_id:
            return
        if not os.path.exists(zip_path) or os.path.getsize(zip_path) == 0:
            raise Exception('Downloaded ZIP file not found or empty')
        if not zipfile.is_zipfile(zip_path):
            raise Exception('Downloaded file is not a valid ZIP archive')
        unzip_init_status = {
            'download_id': download_id,
            'filename': main_folder_name,
            'source_filename': main_folder_name,
            'mode': 'zip',
            'phase': 'unzipping',
            'percentage': 0,
            'speed': 'Starting...',
            'eta': '--',
            'downloaded': 0,
            'total_size': 0,
        }
        controller.last_status = unzip_init_status
        if socketio:
            socketio.emit('download_progress', unzip_init_status)
        logger.info("ZIP: starting recursive extraction")
        extracted_paths = extract_all_zips(
            zip_path,
            extract_root,
            controller=controller,
            socketio=socketio,
            download_id=download_id,
            display_name=main_folder_name,
        )
        if controller.is_cancelled:
            return
        logger.info(f"ZIP: extraction returned {len(extracted_paths)} non-ZIP files")
        if not extracted_paths:
            raise Exception('No files found after recursive extraction')
        from collections import defaultdict
        groups = defaultdict(list)
        video_basenames = set()
        video_exts = tuple(ext.lower() for ext in VIDEO_EXTENSIONS)
        for path in extracted_paths:
            basename = os.path.splitext(os.path.basename(path))[0]
            groups[basename].append(path)
            if path.lower().endswith(video_exts):
                video_basenames.add(basename)
        logger.info(f"ZIP: found {len(video_basenames)} video basenames: {video_basenames}")
        service = get_gdrive_service()
        if not service:
            raise Exception('Google Drive service unavailable')
        root_parent_id = get_or_create_downloads_folder()
        if not root_parent_id:
            raise Exception('Could not get/create root downloads folder')
        logger.info(f"ZIP: root folder ID = {root_parent_id}")
        main_folder_meta = {
            'name': main_folder_name,
            'mimeType': 'application/vnd.google-apps.folder',
            'parents': [root_parent_id]
        }
        main_folder_id = service.files().create(body=main_folder_meta, fields='id').execute()['id']
        logger.info(f"ZIP: created main folder {main_folder_name} (id={main_folder_id})")
        upload_plan = []
        if len(video_basenames) <= 1:
            upload_plan.append((main_folder_id, extracted_paths))
            logger.info("ZIP: single video or no video: all files to main folder")
        else:
            for vbase in video_basenames:
                subfolder_meta = {
                    'name': vbase,
                    'mimeType': 'application/vnd.google-apps.folder',
                    'parents': [main_folder_id]
                }
                subfolder_id = service.files().create(body=subfolder_meta, fields='id').execute()['id']
                logger.info(f"ZIP: created subfolder for '{vbase}' (id={subfolder_id})")
                upload_plan.append((subfolder_id, groups[vbase]))
            non_video_groups = [g for g in groups if g not in video_basenames]
            if non_video_groups:
                remaining_files = []
                for g in non_video_groups:
                    remaining_files.extend(groups[g])
                upload_plan.append((main_folder_id, remaining_files))
                logger.info(f"ZIP: {len(remaining_files)} non-video files to main folder")
        uploaded_items = []
        total_upload_size = sum(os.path.getsize(p) for p in extracted_paths)
        uploaded_done = 0
        upload_start_time = time.time()
        last_upload_emit = 0
        for target_folder_id, file_list in upload_plan:
            for local_file in file_list:
                if controller.is_cancelled:
                    logger.info("ZIP: upload cancelled")
                    break
                file_name = os.path.basename(local_file)
                file_size = os.path.getsize(local_file)
                logger.debug(f"ZIP: uploading {file_name} to {target_folder_id}")
                @traced
                def upload_callback(status):
                    nonlocal last_upload_emit
                    now = time.time()
                    if now - last_upload_emit < 0.5:
                        return
                    current_total = uploaded_done + getattr(status, 'resumable_progress', 0)
                    speed = current_total / max(now - upload_start_time, 0.1)
                    pct = int((current_total / total_upload_size) * 100) if total_upload_size else 0
                    up_status = {
                        'download_id': download_id,
                        'filename': main_folder_name,
                        'mode': 'zip',
                        'phase': 'uploading',
                        'percentage': pct,
                        'speed': format_speed(speed),
                        'eta': format_time((total_upload_size - current_total) / speed if speed > 0 and total_upload_size else 0),
                        'downloaded': current_total,
                        'total_size': total_upload_size,
                    }
                    controller.last_status = up_status
                    if socketio:
                        socketio.emit('download_progress', up_status)
                    last_upload_emit = now
                drive_res = upload_file_to_drive(
                    local_file,
                    file_name,
                    download_id,
                    progress_callback=upload_callback,
                    parent_id=target_folder_id,
                    force_new_folder=False
                )
                if drive_res:
                    logger.debug(f"ZIP: uploaded {file_name} -> Drive ID: {drive_res.get('id')}")
                    uploaded_items.append({
                        'name': file_name,
                        'size': file_size,
                        'date': datetime.now().strftime('%Y-%m-%d %H:%M'),
                        'gdrive_id': drive_res.get('id'),
                        'gdrive_link': drive_res.get('webViewLink', ''),
                        'folder_id': target_folder_id,
                        'is_folder': False,
                        'storage': 'drive',
                        'has_audio': False,
                        'audio_langs': [],
                    })
                else:
                    logger.error(f"ZIP: upload failed for {file_name}")
                uploaded_done += file_size
        if controller.is_cancelled:
            logger.info("ZIP: upload cancelled; exiting")
            return
        download_history.append({
            'name': main_folder_name,
            'size': total_upload_size,
            'date': datetime.now().strftime('%Y-%m-%d %H:%M'),
            'gdrive_id': main_folder_id,
            'gdrive_link': '',
            'folder_id': root_parent_id,
            'is_folder': True,
            'storage': 'drive',
            'has_audio': False,
            'audio_langs': [],
            'source': 'zip'
        })
        logger.info(f"ZIP: added main folder to history: {main_folder_name}")
        download_history.extend(uploaded_items)
        sync_history_to_drive()
        logger.info(f"ZIP: history updated with {len(uploaded_items)} files")
        if socketio:
            socketio.emit('library_update')
            socketio.emit('download_complete', {
                'download_id': download_id,
                'filename': main_folder_name
            })
        logger.info(f"ZIP extraction completed successfully for {download_id}")
    except zipfile.BadZipFile as e:
        logger.exception("ZIP: BadZipFile exception")
        if socketio and not getattr(controller, 'is_cancelled', False):
            socketio.emit('download_error', {
                'download_id': download_id,
                'error': 'Invalid ZIP file'
            })
    except Exception as e:
        logger.exception(f"ZIP: general exception for {download_id}")
        if socketio and not getattr(controller, 'is_cancelled', False):
            socketio.emit('download_error', {
                'download_id': download_id,
                'error': str(e)
            })
    finally:
        if not getattr(controller, 'is_paused', False):
            if zip_path and os.path.exists(zip_path):
                try: os.remove(zip_path)
                except OSError: pass
            if extract_root and os.path.isdir(extract_root):
                shutil.rmtree(extract_root, ignore_errors=True)
            active_downloads.pop(download_id, None)

# ============================================================================
# DOWNLOAD CONTROLLER
# ============================================================================

class DownloadController:
    @traced
    def __init__(self, download_id, url, filename_mode='original', custom_filename=None, mode='direct'):
        self.download_id = download_id
        self.url = url
        self.filename_mode = filename_mode
        self.custom_filename = custom_filename
        self.final_filename = None
        self.is_paused = False
        self.is_cancelled = False
        self.active_run_id = str(uuid.uuid4())
        self.session = requests.Session()
        self.last_status = None
        self.mode = mode
        adapter = requests.adapters.HTTPAdapter(pool_connections=10, pool_maxsize=20, max_retries=3)
        self.session.mount('http://', adapter)
        self.session.mount('https://', adapter)
        self.session.headers.update({'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'})
    @traced
    def determine_filename(self, response_headers=None):
        if self.final_filename: return self.final_filename
        self.final_filename = get_smart_filename(self.url, response_headers, self.custom_filename)
        return self.final_filename

# ============================================================================
# TORRENT & SMART DOWNLOAD TASKS
# ============================================================================

@traced
def _extract_magnet_display_name(url):
    try:
        if url.lower().startswith("magnet:"):
            qs = parse_qs(urlparse(url).query)
            dn = qs.get("dn")
            if dn and dn[0].strip():
                return unquote(dn[0]).strip()
        else:
            name = os.path.basename(unquote(urlparse(url).path))
            if name:
                return name
    except Exception:
        pass
    return "Fetching Torrent Metadata..."

@traced
def _parse_aria2_torrent_files(info_output, root_name=""):
    files = []
    if not info_output:
        return files
    lines = info_output.splitlines()
    in_files = False
    current_idx = None
    path_parts = []
    size_bytes = 0
    size_str = ""

    @traced
    def flush():
        nonlocal current_idx, path_parts, size_bytes, size_str
        if current_idx is None:
            return
        raw_path = "".join(path_parts).strip()
        clean_path = raw_path.lstrip("./\\").replace("\\", "/")
        while clean_path.startswith("/"):
            clean_path = clean_path[1:]
        rel_path = clean_path
        if root_name:
            prefix = root_name.strip("/\\").replace("\\", "/") + "/"
            if rel_path.startswith(prefix):
                rel_path = rel_path[len(prefix):]
        base_name = os.path.basename(clean_path) or clean_path or f"file_{current_idx}"
        ext = os.path.splitext(base_name)[1].lstrip(".").upper() or "FILE"
        files.append({
            "index": current_idx,
            "path": clean_path,
            "rel_path": rel_path or base_name,
            "name": base_name,
            "ext": ext[:8],
            "size_bytes": size_bytes,
            "size_str": size_str or format_bytes_val(size_bytes),
        })
        current_idx = None
        path_parts = []
        size_bytes = 0
        size_str = ""

    for line in lines:
        stripped = line.strip()
        if not in_files:
            if stripped.startswith("===") and "+" in stripped:
                in_files = True
            continue
        if stripped.startswith("---") and "+" in stripped:
            flush()
            continue
        m_start = re.match(r"^\s*(\d+)\|(.*)$", line)
        if m_start:
            flush()
            current_idx = int(m_start.group(1))
            path_parts = [m_start.group(2).strip()]
            continue
        if current_idx is not None:
            m_cont = re.match(r"^\s*\|(.*)$", line)
            if m_cont:
                val = m_cont.group(1).strip()
                m_sz = re.match(r"^([0-9.,]+\s*[KMGTPE]?i?B)\s*\(([0-9,]+)\)$", val, re.I)
                if m_sz:
                    try:
                        size_bytes = int(m_sz.group(2).replace(",", ""))
                    except ValueError:
                        size_bytes = 0
                    size_str = format_bytes_val(size_bytes) if size_bytes > 0 else m_sz.group(1).strip()
                else:
                    m_sz_only = re.match(r"^([0-9.,]+\s*[KMGTPE]?i?B)$", val, re.I)
                    if m_sz_only:
                        size_str = m_sz_only.group(1).strip()
                    else:
                        path_parts.append(val)
    flush()
    return files

@traced
def torrent_download_task(download_id, magnet_url, socketio):
    @traced
    def _fmt_bytes(size):
        if not size: return "0 B"
        power = 2**10
        n = 0
        power_labels = {0 : '', 1: 'K', 2: 'M', 3: 'G', 4: 'T'}
        val = float(size)
        while val >= power and n < 4:
            val /= power
            n += 1
        return f"{val:.2f} {power_labels[n]}B" if n > 0 else f"{int(val)} B"

    if not ARIA2_AVAILABLE:
        logger.error("torrent_download_task: aria2c not installed")
        if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Aria2 not installed"})
        active_downloads.pop(download_id, None)
        return
    controller = active_downloads.get(download_id)
    if not controller:
        logger.error(f"torrent_download_task: controller not found for {download_id}")
        return

    task_meta_dir = os.path.join(DOWNLOAD_DIR, f".meta_{download_id}")
    txt_path = getattr(controller, "torrent_txt_path", None)
    final_path = None
    detected_filename = getattr(controller, "final_filename", None)
    is_resuming = bool(getattr(controller, "torrent_selection_confirmed", False))

    if not hasattr(controller, "selection_event") or controller.selection_event is None:
        controller.selection_event = threading.Event()
    if not hasattr(controller, "selected_torrent_indices"):
        controller.selected_torrent_indices = None
    if not hasattr(controller, "available_torrent_files"):
        controller.available_torrent_files = []

    try:
        magnet_url = magnet_url.strip().strip("'").strip('"')
        initial_title = detected_filename or _extract_magnet_display_name(magnet_url)
        logger.info(f"torrent_download_task: starting for {magnet_url} (resuming={is_resuming})")

        torrent_file_path = None
        if is_resuming and os.path.isdir(task_meta_dir):
            existing_torrents = glob.glob(os.path.join(task_meta_dir, "*.torrent"))
            if existing_torrents:
                torrent_file_path = existing_torrents[0]

        if not torrent_file_path:
            probe_status = {
                "download_id": download_id,
                "filename": initial_title,
                "phase": "probing",
                "mode": "torrent",
                "percentage": 0,
                "speed": "Fetching metadata...",
                "eta": "--",
                "downloaded": "0",
                "total_size": "0",
                "seeds": 0,
                "leechers": 0
            }
            controller.last_status = probe_status
            if socketio:
                socketio.emit("download_progress", probe_status)

            if os.path.exists(task_meta_dir):
                shutil.rmtree(task_meta_dir, ignore_errors=True)
            os.makedirs(task_meta_dir, exist_ok=True)

            if controller.is_cancelled:
                shutil.rmtree(task_meta_dir, ignore_errors=True)
                active_downloads.pop(download_id, None)
                return

            if magnet_url.lower().startswith(("http://", "https://")):
                try:
                    r_tor = requests.get(magnet_url, timeout=30)
                    r_tor.raise_for_status()
                    dl_tor_path = os.path.join(task_meta_dir, "source.torrent")
                    with open(dl_tor_path, "wb") as tf:
                        tf.write(r_tor.content)
                    torrent_file_path = dl_tor_path
                except Exception:
                    logger.warning("Direct .torrent HTTP fetch failed; falling back to aria2c metadata fetch")

            if not torrent_file_path:
                cmd_meta = [
                    "aria2c", "--bt-metadata-only=true", "--bt-save-metadata=true",
                    "--dir=" + task_meta_dir, "--log-level=error", magnet_url
                ]
                meta_proc = subprocess.Popen(cmd_meta, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                controller.process = meta_proc
                meta_deadline = time.time() + 90
                while meta_proc.poll() is None:
                    if controller.is_cancelled:
                        meta_proc.terminate()
                        try: meta_proc.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            meta_proc.kill(); meta_proc.wait(timeout=5)
                        shutil.rmtree(task_meta_dir, ignore_errors=True)
                        active_downloads.pop(download_id, None)
                        return
                    if time.time() > meta_deadline:
                        meta_proc.terminate()
                        try: meta_proc.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            meta_proc.kill(); meta_proc.wait(timeout=5)
                        logger.error("torrent_download_task: metadata fetch timeout")
                        if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Timeout fetching metadata."})
                        shutil.rmtree(task_meta_dir, ignore_errors=True)
                        active_downloads.pop(download_id, None)
                        return
                    time.sleep(0.4)
                controller.process = None

                list_of_torrents = glob.glob(os.path.join(task_meta_dir, "*.torrent"))
                torrent_file_path = list_of_torrents[0] if list_of_torrents else None

        if controller.is_cancelled:
            shutil.rmtree(task_meta_dir, ignore_errors=True)
            active_downloads.pop(download_id, None)
            return

        detected_filename = detected_filename or "Unknown Torrent"
        detected_size_str = "Unknown"
        total_size_bytes = getattr(controller, "total_bytes", 0) or 0
        torrent_files = getattr(controller, "available_torrent_files", None) or []

        if torrent_file_path:
            try:
                info_output = subprocess.check_output(["aria2c", "--show-files", torrent_file_path], text=True)
                name_match = re.search(r"Name:\s*(.+)", info_output)
                if name_match: detected_filename = name_match.group(1).strip()
                size_match = re.search(r"Total Length:\s*([^(]+)\(([^)]+)\)", info_output)
                if size_match:
                    detected_size_str = size_match.group(1).strip()
                    try: total_size_bytes = int(size_match.group(2).replace(',', '').strip())
                    except: total_size_bytes = 0
                else:
                    simple_size_match = re.search(r"Total Length:\s*(.+)", info_output)
                    if simple_size_match: detected_size_str = simple_size_match.group(1).strip()
                parsed_files = _parse_aria2_torrent_files(info_output, detected_filename)
                if parsed_files:
                    torrent_files = parsed_files
                    controller.available_torrent_files = parsed_files
                controller.final_filename = detected_filename
                controller.total_bytes = total_size_bytes
                txt_filename = f"{detected_filename}_meta.txt"
                txt_path = os.path.join(DOWNLOAD_DIR, txt_filename)
                controller.torrent_txt_path = txt_path
                with open(txt_path, "w", encoding="utf-8") as f:
                    f.write(f"Name: {detected_filename}\nSize: {detected_size_str}\nBytes: {total_size_bytes}\nAdded: {datetime.now()}\n{'-'*50}\n{info_output}")
                logger.info(f"torrent_download_task: metadata saved for {detected_filename} ({len(torrent_files)} file(s))")
            except Exception as e:
                logger.exception("torrent_download_task: metadata parsing error")
        else:
            logger.error("torrent_download_task: no torrent file found")
            if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Could not retrieve torrent metadata."})
            shutil.rmtree(task_meta_dir, ignore_errors=True)
            active_downloads.pop(download_id, None)
            return

        if controller.is_cancelled:
            if txt_path and os.path.exists(txt_path):
                try: os.remove(txt_path)
                except: pass
            shutil.rmtree(task_meta_dir, ignore_errors=True)
            active_downloads.pop(download_id, None)
            return

        selected_files = list(torrent_files)
        if not is_resuming and len(torrent_files) > 1:
            select_status = {
                "download_id": download_id,
                "filename": detected_filename,
                "phase": "select_torrent",
                "mode": "torrent",
                "percentage": 0,
                "speed": f"{len(torrent_files)} files",
                "eta": "Select",
                "downloaded": "0",
                "total_size": str(len(torrent_files)),
                "torrent_files": torrent_files,
                "seeds": 0,
                "leechers": 0
            }
            controller.last_status = select_status
            if socketio:
                socketio.emit("download_progress", select_status)

            wait_deadline = time.time() + 900
            while not controller.selection_event.is_set():
                if controller.is_cancelled:
                    return
                if time.time() > wait_deadline:
                    if socketio:
                        socketio.emit("download_error", {"download_id": download_id, "error": "Torrent file selection timed out."})
                    return
                controller.selection_event.wait(timeout=1.0)

            if controller.is_cancelled:
                return

            chosen_indices = controller.selected_torrent_indices or set()
            selected_files = [f_item for f_item in torrent_files if f_item["index"] in chosen_indices]
            if not selected_files:
                if socketio:
                    socketio.emit("download_error", {"download_id": download_id, "error": "No torrent files selected."})
                return
            controller.torrent_selection_confirmed = True
        elif is_resuming and controller.selected_torrent_indices:
            selected_files = [f_item for f_item in torrent_files if f_item["index"] in controller.selected_torrent_indices]
            if not selected_files:
                selected_files = list(torrent_files)
        else:
            controller.torrent_selection_confirmed = True
            if torrent_files:
                controller.selected_torrent_indices = {f_item["index"] for f_item in torrent_files}

        selected_total_bytes = sum(int(f_item.get("size_bytes") or 0) for f_item in selected_files) or total_size_bytes
        starting_status = {
            "download_id": download_id,
            "filename": detected_filename,
            "phase": "downloading",
            "mode": "torrent",
            "percentage": 0,
            "speed": "Connecting...",
            "eta": "--",
            "downloaded": "0 B",
            "total_size": _fmt_bytes(selected_total_bytes) if selected_total_bytes > 0 else detected_size_str,
            "seeds": 0,
            "leechers": 0
        }
        controller.last_status = starting_status
        if socketio:
            socketio.emit("download_progress", starting_status)

        source_arg = torrent_file_path
        cmd_download = [
            "aria2c",
            "--dir=" + DOWNLOAD_DIR,
            "--seed-time=0",
            "--summary-interval=1",
            "--max-connection-per-server=16",
            "--file-allocation=none",
            "--continue=true"
        ]
        if selected_files and len(torrent_files) > 1 and len(selected_files) < len(torrent_files):
            idx_csv = ",".join(str(i) for i in sorted({f_item["index"] for f_item in selected_files}))
            cmd_download.append(f"--select-file={idx_csv}")
        cmd_download.append(source_arg)

        process = subprocess.Popen(cmd_download, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
        controller.process = process
        logger.info(f"torrent_download_task: download started for {detected_filename} ({len(selected_files)}/{len(torrent_files) or 1} file(s))")
        for line in process.stdout:
            if controller.is_cancelled:
                process.terminate()
                break
            if controller.is_paused:
                process.terminate()
                try: process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                return
            clean_line = line.strip()
            if clean_line.startswith("[#") and clean_line.endswith("]"):
                try:
                    content = clean_line[1:-1]
                    parts = content.split()
                    pct = 0
                    downloaded = "0B"
                    total = "0B"
                    speed = "0B/s"
                    eta = "--"
                    cn = 0
                    sd = 0
                    for part in parts:
                        if "/" in part and "(" in part and ")" in part:
                            try:
                                size_part, pct_part = part.split("(")
                                downloaded, total = size_part.split("/")
                                pct = int(pct_part.replace("%)", "").replace("%", ""))
                            except: pass
                        elif part.startswith("CN:"):
                            cn = int(part.replace("CN:", ""))
                        elif part.startswith("SD:"):
                            sd = int(part.replace("SD:", ""))
                        elif part.startswith("DL:"):
                            speed = part.replace("DL:", "") + "/s"
                        elif part.startswith("ETA:"):
                            eta = part.replace("ETA:", "")
                    status_data = {
                        "download_id": download_id,
                        "filename": detected_filename,
                        "phase": "downloading",
                        "mode": "torrent",
                        "percentage": pct,
                        "speed": speed,
                        "eta": eta,
                        "downloaded": downloaded,
                        "total_size": total,
                        "seeds": sd,
                        "leechers": max(0, cn - sd)
                    }
                    controller.last_status = status_data
                    if socketio: socketio.emit("download_progress", status_data)
                except Exception:
                    pass
        process.wait()
        controller.process = None

        if controller.is_paused:
            return

        shutil.rmtree(task_meta_dir, ignore_errors=True)
        if controller.is_cancelled:
            if detected_filename:
                p = os.path.join(DOWNLOAD_DIR, detected_filename)
                if os.path.exists(p):
                    if os.path.isdir(p): shutil.rmtree(p)
                    else: os.remove(p)
            if txt_path and os.path.exists(txt_path):
                try: os.remove(txt_path)
                except: pass
            active_downloads.pop(download_id, None)
            return

        final_path = os.path.join(DOWNLOAD_DIR, detected_filename)
        display_title = os.path.splitext(detected_filename)[0]
        if not os.path.exists(final_path):
            logger.error(f"torrent_download_task: downloaded file missing {final_path}")
            if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "File missing after download"})
            active_downloads.pop(download_id, None)
            return

        is_folder = os.path.isdir(final_path)
        file_list = []
        uploaded_items = []
        drive_main_item = None
        root_downloads_id = get_or_create_downloads_folder()
        service = get_gdrive_service()
        main_torrent_folder_id = root_downloads_id

        if is_folder:
            selected_norm_paths = None
            if selected_files and len(torrent_files) > 1 and len(selected_files) < len(torrent_files):
                selected_norm_paths = {
                    f_item["path"].replace("\\", "/").lstrip("/").lower()
                    for f_item in selected_files
                }
            all_disk_files = []
            for root, dirs, files in os.walk(final_path):
                dirs.sort()
                files.sort()
                for file in files:
                    full_p = os.path.join(root, file)
                    all_disk_files.append(full_p)
                    if selected_norm_paths is not None:
                        rel_from_dl = os.path.relpath(full_p, DOWNLOAD_DIR).replace("\\", "/").lstrip("/").lower()
                        if rel_from_dl in selected_norm_paths:
                            file_list.append(full_p)
                    else:
                        file_list.append(full_p)
            if not file_list and all_disk_files:
                file_list = all_disk_files
            actual_upload_size = sum(os.path.getsize(f) for f in file_list)

            folder_metadata = {
                'name': detected_filename,
                'mimeType': 'application/vnd.google-apps.folder',
                'parents': [root_downloads_id]
            }
            main_folder = service.files().create(body=folder_metadata, fields='id').execute()
            main_torrent_folder_id = main_folder.get('id')
            logger.info(f"torrent_download_task: created torrent folder {detected_filename} (id={main_torrent_folder_id})")
        else:
            actual_upload_size = os.path.getsize(final_path)

        if socketio: socketio.emit("download_progress", {
            "download_id": download_id, "filename": display_title, "phase": "uploading", "mode": "torrent",
            "percentage": 0, "speed": "Preparing Upload...", "eta": "--", "downloaded": "0 B", "total_size": _fmt_bytes(actual_upload_size)
        })
        uploaded_accumulated = 0
        upload_start_time = time.time()
        last_upload_emit = 0
        if is_folder:
            folder_cache = {}
            for idx, file_path in enumerate(file_list):
                if controller.is_cancelled: break
                file_name = os.path.basename(file_path)
                file_size = os.path.getsize(file_path)
                rel_dir = os.path.relpath(os.path.dirname(file_path), final_path)
                target_parent_id = ensure_drive_folder(service, main_torrent_folder_id, rel_dir, folder_cache)
                is_video_file = file_name.lower().endswith(VIDEO_EXTENSIONS)
                @traced
                def folder_upload_callback(status):
                    nonlocal last_upload_emit
                    now = time.time()
                    if now - last_upload_emit >= 0.5:
                        current_total = uploaded_accumulated + status.resumable_progress
                        elapsed = now - upload_start_time
                        speed = current_total / max(elapsed, 0.1)
                        socketio.emit("download_progress", {
                            "download_id": download_id, "filename": display_title, "phase": "uploading", "mode": "torrent",
                            "percentage": int((current_total / actual_upload_size) * 100) if actual_upload_size > 0 else 0,
                            "speed": format_speed(speed),
                            "eta": format_time((actual_upload_size - current_total) / speed if speed > 0 else 0),
                            "downloaded": _fmt_bytes(current_total), "total_size": _fmt_bytes(actual_upload_size)
                        })
                        last_upload_emit = now
                drive_file = upload_file_to_drive(
                    file_path,
                    file_name,
                    download_id,
                    folder_upload_callback,
                    parent_id=target_parent_id,
                    force_new_folder=is_video_file
                )
                if drive_file:
                    uploaded_items.append({
                        "name": file_name,
                        "size": file_size,
                        "date": datetime.now().strftime("%Y-%m-%d %H:%M"),
                        "gdrive_id": drive_file.get("id"),
                        "gdrive_link": drive_file.get("webViewLink"),
                        "folder_id": drive_file.get("folder_id"),
                        "is_folder": False,
                        "storage": "drive",
                        "has_audio": False,
                        "audio_langs": []
                    })
                uploaded_accumulated += file_size
        else:
            @traced
            def file_upload_callback(status):
                nonlocal last_upload_emit
                now = time.time()
                if now - last_upload_emit >= 0.5:
                    u_bytes = int(status.progress() * actual_upload_size)
                    elapsed = now - upload_start_time
                    speed = u_bytes / max(elapsed, 0.1)
                    socketio.emit("download_progress", {
                        "download_id": download_id, "filename": display_title, "phase": "uploading", "mode": "torrent",
                        "percentage": int(status.progress() * 100), "speed": format_speed(speed),
                        "eta": format_time((actual_upload_size - u_bytes) / speed if speed > 0 else 0),
                        "downloaded": _fmt_bytes(u_bytes), "total_size": _fmt_bytes(actual_upload_size)
                    })
                    last_upload_emit = now
            drive_main_item = upload_file_to_drive(
                final_path,
                detected_filename,
                download_id,
                file_upload_callback,
                parent_id=root_downloads_id,
                force_new_folder=True
            )
        if not controller.is_cancelled:
            global download_history
            if is_folder:
                if uploaded_items:
                    download_history.extend(uploaded_items)
                    sync_history_to_drive()
                    logger.info(f"torrent_download_task: uploaded {len(uploaded_items)} files")
            else:
                if drive_main_item:
                    new_entry = {
                        "name": detected_filename,
                        "size": actual_upload_size,
                        "date": datetime.now().strftime("%Y-%m-%d %H:%M"),
                        "gdrive_id": drive_main_item.get("id"),
                        "gdrive_link": drive_main_item.get("webViewLink"),
                        "folder_id": drive_main_item.get("folder_id"),
                        "is_folder": False,
                        "storage": "drive",
                        "has_audio": False,
                        "audio_langs": []
                    }
                    download_history.append(new_entry)
                    sync_history_to_drive()
                    logger.info(f"torrent_download_task: uploaded single file {detected_filename}")
            if os.path.exists(final_path):
                if os.path.isdir(final_path): shutil.rmtree(final_path)
                else: os.remove(final_path)
            if socketio:
                socketio.emit('library_update')
                socketio.emit("download_complete", {"download_id": download_id, "filename": display_title})
            logger.info(f"torrent_download_task: completed {download_id}")
        else:
            if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Upload failed or cancelled"})
            if os.path.exists(final_path):
                if os.path.isdir(final_path): shutil.rmtree(final_path)
                else: os.remove(final_path)
        active_downloads.pop(download_id, None)
    except Exception as e:
        logger.exception(f"torrent_download_task: error for {download_id}")
        if socketio: socketio.emit("download_error", {"download_id": download_id, "error": str(e)})
        shutil.rmtree(task_meta_dir, ignore_errors=True)
        active_downloads.pop(download_id, None)
    finally:
        if not getattr(controller, "is_paused", False):
            if txt_path and os.path.exists(txt_path):
                try: os.remove(txt_path)
                except: pass
            if final_path and os.path.exists(final_path):
                try:
                    if os.path.isdir(final_path): shutil.rmtree(final_path)
                    else: os.remove(final_path)
                except: pass
            if os.path.exists(task_meta_dir):
                try: shutil.rmtree(task_meta_dir, ignore_errors=True)
                except: pass
@traced
def probe_direct_url(controller):
    url = controller.url
    filename = controller.custom_filename.strip() if (controller.custom_filename and controller.custom_filename.strip()) else None
    total_size = 0
    content_type = ""
    gid = extract_gdrive_id(url)
    if gid:
        creds = get_credentials()
        if creds:
            controller.session.headers.update({"Authorization": f"Bearer {creds.token}"})
        meta = get_file_metadata(gid)
        if not filename and meta.get("name") and meta.get("name") != "Unknown":
            filename = meta.get("name")
        try:
            total_size = int(meta.get("size") or 0)
        except (TypeError, ValueError):
            total_size = 0
        content_type = str(meta.get("mimeType") or "")
    else:
        resp_headers = {}
        try:
            head = controller.session.head(url, timeout=12, allow_redirects=True)
            if head.status_code < 400:
                resp_headers = head.headers
        except Exception:
            resp_headers = {}
        if not resp_headers or not resp_headers.get("content-length"):
            try:
                with controller.session.get(url, headers={"Range": "bytes=0-0"}, stream=True, timeout=12, allow_redirects=True) as r:
                    if r.status_code < 400:
                        if not resp_headers:
                            resp_headers = r.headers
                        else:
                            for hk in ("content-disposition", "content-type", "content-range", "content-length"):
                                if hk not in resp_headers and hk in r.headers:
                                    resp_headers[hk] = r.headers[hk]
            except Exception:
                pass
        if not filename:
            filename = get_smart_filename(url, resp_headers, controller.custom_filename)
        content_type = str(resp_headers.get("content-type") or "").split(";")[0].strip()
        cr = resp_headers.get("content-range") or ""
        m_cr = re.search(r"/(\d+)$", cr)
        if m_cr:
            try: total_size = int(m_cr.group(1))
            except ValueError: total_size = 0
        elif resp_headers.get("content-length"):
            try: total_size = int(resp_headers.get("content-length") or 0)
            except ValueError: total_size = 0

    if not filename:
        filename = get_smart_filename(url, None, controller.custom_filename)
    ext = os.path.splitext(filename)[1].lstrip(".").upper() or "FILE"
    is_zip = filename.lower().endswith(".zip") or ("zip" in content_type.lower())
    return {
        "name": filename,
        "ext": ext[:8],
        "size_bytes": total_size,
        "size_str": format_bytes_val(total_size) if total_size > 0 else "Unknown size",
        "is_zip": is_zip,
        "content_type": content_type,
    }

@traced
def direct_download_task(controller, socketio):
    download_id = controller.download_id
    if not hasattr(controller, "selection_event") or controller.selection_event is None:
        controller.selection_event = threading.Event()
    controller.direct_selection_confirmed = False
    try:
        initial_name = (
            controller.custom_filename.strip()
            if (controller.custom_filename and controller.custom_filename.strip())
            else extract_filename_from_url(controller.url)
        )
        if not initial_name or initial_name == "download_file":
            initial_name = "Fetching file info..."

        probe_status = {
            "download_id": download_id,
            "filename": initial_name,
            "mode": "direct",
            "phase": "probing",
            "percentage": 0,
            "speed": "Fetching info...",
            "eta": "--",
            "downloaded": 0,
            "total_size": 0,
        }
        controller.last_status = probe_status
        if socketio:
            socketio.emit("download_progress", probe_status)

        if controller.is_cancelled:
            active_downloads.pop(download_id, None)
            return

        file_info = probe_direct_url(controller)
        if controller.is_cancelled:
            active_downloads.pop(download_id, None)
            return

        controller.final_filename = file_info["name"]
        controller.probed_size = file_info["size_bytes"]
        default_extract_zip = bool(getattr(controller, "initial_extract_zip", False))

        select_status = {
            "download_id": download_id,
            "filename": file_info["name"],
            "mode": "direct",
            "phase": "select_direct",
            "percentage": 0,
            "speed": file_info["size_str"],
            "eta": "Ready",
            "downloaded": 0,
            "total_size": file_info["size_bytes"],
            "file_info": file_info,
            "default_extract_zip": default_extract_zip,
        }
        controller.last_status = select_status
        if socketio:
            socketio.emit("download_progress", select_status)

        wait_deadline = time.time() + 900
        while not controller.selection_event.is_set():
            if controller.is_cancelled:
                active_downloads.pop(download_id, None)
                return
            if time.time() > wait_deadline:
                if socketio:
                    socketio.emit("download_error", {"download_id": download_id, "error": "Download confirmation timed out."})
                active_downloads.pop(download_id, None)
                return
            controller.selection_event.wait(timeout=1.0)

        if controller.is_cancelled:
            active_downloads.pop(download_id, None)
            return

        controller.direct_selection_confirmed = True
        use_zip = bool(getattr(controller, "extract_zip", False))
        if use_zip:
            controller.mode = "zip"
            zip_extraction_url_task(controller, socketio)
        else:
            controller.mode = "direct"
            download_with_smart_filename(controller, socketio)
    except Exception as e:
        logger.exception("direct_download_task failed for %s", download_id)
        if socketio and not controller.is_cancelled:
            socketio.emit("download_error", {"download_id": download_id, "error": str(e)})
        active_downloads.pop(download_id, None)

@traced
def download_with_smart_filename(controller, socketio_instance):
    download_id = controller.download_id
    url = controller.url
    current_run_id = controller.active_run_id
    logger.info(f"download_with_smart_filename: id={download_id}, url={url}")
    try:
        gid = extract_gdrive_id(url)
        if gid:
            creds = get_credentials()
            if creds:
                url = f"https://www.googleapis.com/drive/v3/files/{gid}?alt=media"
                controller.session.headers.update({"Authorization": f"Bearer {creds.token}"})
                if not controller.final_filename:
                    meta = get_file_metadata(gid)
                    controller.final_filename = meta.get('name')
        if not controller.final_filename:
            try:
                head = controller.session.head(url, timeout=10, allow_redirects=True)
                controller.determine_filename(head.headers)
            except:
                controller.determine_filename()
        filename = controller.final_filename
        filepath = os.path.join(DOWNLOAD_DIR, filename)
        controller.local_filepath = filepath
        if controller.is_cancelled: return
        resume_byte_pos = os.path.getsize(filepath) if os.path.exists(filepath) else 0
        init_dl_status = {
            "download_id": download_id, "filename": filename, "mode": "direct", "phase": "downloading",
            "percentage": 0, "speed": "Connecting...", "eta": "--",
            "downloaded": resume_byte_pos, "total_size": getattr(controller, "probed_size", 0) or 0
        }
        controller.last_status = init_dl_status
        if socketio_instance: socketio_instance.emit("download_progress", init_dl_status)
        headers = {}
        if resume_byte_pos > 0: headers["Range"] = f"bytes={resume_byte_pos}-"
        with controller.session.get(url, headers=headers, stream=True, timeout=20) as response:
            response.raise_for_status()
            file_mode = "ab" if response.status_code == 206 else "wb"
            if response.status_code != 206: resume_byte_pos = 0
            total_size = int(response.headers.get('content-length', 0)) + resume_byte_pos
            downloaded = resume_byte_pos
            with open(filepath, file_mode, buffering=1024*1024) as f:
                start_time = time.time()
                last_emit = 0
                for chunk in response.iter_content(chunk_size=1024*1024):
                    if controller.is_cancelled: break
                    if controller.is_paused or controller.active_run_id != current_run_id: return
                    if chunk:
                        f.write(chunk)
                        downloaded += len(chunk)
                        now = time.time()
                        if now - last_emit >= 0.5:
                            speed = (downloaded - resume_byte_pos) / max(now - start_time, 0.1)
                            pct = (downloaded / total_size * 100) if total_size else 0
                            status = {
                                "download_id": download_id, "filename": filename, "mode": "direct", "phase": "downloading",
                                "percentage": pct, "speed": format_speed(speed),
                                "eta": format_time((total_size - downloaded) / speed if speed > 0 else 0),
                                "downloaded": downloaded, "total_size": total_size
                            }
                            controller.last_status = status
                            if socketio_instance: socketio_instance.emit("download_progress", status)
                            last_emit = now
        if controller.is_cancelled:
            if os.path.exists(filepath): os.remove(filepath)
            active_downloads.pop(download_id, None)
            return
        if not controller.is_paused and controller.active_run_id == current_run_id:
            if socketio_instance:
                socketio_instance.emit("download_progress", {
                    "download_id": download_id, "filename": filename, "phase": "uploading",
                    "percentage": 0, "speed": "Starting upload...", "eta": "--", "downloaded": 0, "total_size": total_size
                })
            upload_start_time = time.time()
            last_upload_emit = 0
            @traced
            def upload_callback(status):
                nonlocal last_upload_emit
                now = time.time()
                if now - last_upload_emit >= 0.5:
                    progress_bytes = status.resumable_progress
                    elapsed = now - upload_start_time
                    up_speed = progress_bytes / max(elapsed, 0.1)
                    status_payload = {
                        "download_id": download_id, "filename": filename, "mode": "direct", "phase": "uploading",
                        "percentage": status.progress() * 100, "speed": format_speed(up_speed),
                        "eta": format_time((status.total_size - progress_bytes) / up_speed if up_speed > 0 else 0),
                        "downloaded": progress_bytes, "total_size": status.total_size
                    }
                    controller.last_status = status_payload
                    if socketio_instance: socketio_instance.emit("download_progress", status_payload)
                    last_upload_emit = now
            try:
                drive_file = upload_file_to_drive(filepath, filename, download_id, progress_callback=upload_callback, force_new_folder=True)
                if drive_file:
                    parent_folder_id = drive_file.get('folder_id')
                    global download_history
                    new_entry = {
                        'name': filename,
                        'size': total_size,
                        'date': datetime.now().strftime('%Y-%m-%d %H:%M'),
                        'gdrive_id': drive_file.get('id'),
                        'gdrive_link': drive_file.get('webViewLink'),
                        'folder_id': parent_folder_id,
                        'is_folder': False,
                        'storage': 'drive',
                        'has_audio': False,
                        'audio_langs': []
                    }
                    download_history.append(new_entry)
                    sync_history_to_drive()
                    if os.path.exists(filepath): os.remove(filepath)
                    if socketio_instance:
                        socketio_instance.emit('library_update')
                        socketio_instance.emit("download_complete", {"download_id": download_id, "filename": filename})
                    logger.info(f"download_with_smart_filename: completed {filename}")
                else:
                    raise Exception("Upload failed or cancelled.")
                active_downloads.pop(download_id, None)
            except Exception as e:
                logger.exception(f"download_with_smart_filename: upload error for {download_id}")
                if socketio_instance:
                    socketio_instance.emit("download_error", {"download_id": download_id, "error": f"Error: {str(e)}"})
                if os.path.exists(filepath): os.remove(filepath)
    except Exception as e:
        logger.exception(f"download_with_smart_filename: error for {download_id}")
        if not controller.is_paused and not controller.is_cancelled:
            if socketio_instance:
                socketio_instance.emit("download_error", {"download_id": download_id, "error": str(e)})

# ============================================================================
# SYSTEM STATS, SOCKET EVENTS & LOCK API
# ============================================================================

@traced
def background_system_stats(socketio):
    while True:
        try:
            mem = psutil.virtual_memory()
            socketio.emit('server_stats', {"ram": mem.percent})
            time.sleep(2)
        except:
            logger.exception("background_system_stats error")
            time.sleep(5)
@traced
def register_socket_events(socketio):
    global socketio_instance
    socketio_instance = socketio
    socketio.on_event('playback_diagnostic', playback_report)
    worker_thread(target=background_system_stats, args=(socketio,), daemon=True).start()
    @socketio.on('connect')
    @socket_event
    def handle_connect(auth=None):
        logger.info("socket_connected")
    @socketio.on('disconnect')
    @socket_event
    def handle_disconnect(reason=None):
        logger.info("socket_disconnected")
    @socketio.on('request_active_downloads')
    @socket_event
    def handle_request_active_downloads():
        logger.info("active_downloads_requested count=%s", len(active_downloads))
        if active_downloads:
            for did, c in active_downloads.items():
                if not c.is_cancelled:
                    status = c.last_status
                    if not status:
                        status = {
                            "download_id": did,
                            "filename": getattr(c, 'final_filename', None) or "Paused...",
                            "phase": "downloading",
                            "mode": getattr(c, 'mode', 'direct'),
                            "file_id": getattr(c, 'file_id', None),
                            "source_filename": getattr(c, 'source_filename', None),
                            "percentage": 0,
                            "speed": "Paused",
                            "eta": "--",
                            "downloaded": 0,
                            "total_size": 0
                        }
                    emit('download_progress', status)
                    if getattr(c, 'is_paused', False):
                        emit('download_paused', {'download_id': did, 'silent': True})
    @socketio.on('start_download')
    @socket_event
    def handle_start(data):
        did = str(uuid.uuid4())
        url = data.get('url', '').strip()
        mode = data.get('mode', 'direct')
        extract_zip = bool(data.get('extract_zip', False))
        logger.info(f"start_download: id={did}, mode={mode}, url={url}, extract_zip={extract_zip}")
        if url.lower().startswith('magnet:') or url.lower().endswith('.torrent'):
            mode = 'torrent'
        else:
            mode = 'direct'
        c = DownloadController(did, url, data.get('filename_mode'), data.get('custom_filename'), mode)
        c.initial_extract_zip = extract_zip
        active_downloads[did] = c
        if mode == 'torrent':
            worker_thread(target=torrent_download_task, args=(did, url, socketio), daemon=True).start()
        else:
            worker_thread(target=direct_download_task, args=(c, socketio), daemon=True).start()
    @socketio.on('pause_download')
    @socket_event
    def handle_pause(data):
        did = data.get('download_id')
        logger.info(f"pause_download: {did}")
        if did in active_downloads:
            active_downloads[did].is_paused = True
            emit('download_paused', {'download_id': did, 'silent': False})
    @socketio.on('resume_download')
    @socket_event
    def handle_resume(data):
        did = data.get('download_id')
        logger.info(f"resume_download: {did}")
        if did in active_downloads:
            c = active_downloads[did]
            c.is_paused = False
            c.active_run_id = str(uuid.uuid4())
            if c.mode == 'torrent':
                worker_thread(target=torrent_download_task, args=(did, c.url, socketio), daemon=True).start()
            elif c.mode == 'zip':
                worker_thread(target=zip_extraction_url_task, args=(c, socketio), daemon=True).start()
            else:
                worker_thread(target=download_with_smart_filename, args=(c, socketio), daemon=True).start()
    @socketio.on('cancel_download')
    @socket_event
    def handle_cancel(data):
        did = data.get('download_id')
        logger.info(f"cancel_download: {did}")
        if did in active_downloads:
            c = active_downloads[did]
            was_paused = bool(getattr(c, 'is_paused', False))
            c.is_cancelled = True
            c.is_paused = False
            ev = getattr(c, 'selection_event', None)
            if ev:
                ev.set()
            if was_paused and getattr(c, 'mode', None) == 'torrent':
                try:
                    meta_dir = os.path.join(DOWNLOAD_DIR, f".meta_{did}")
                    if os.path.exists(meta_dir):
                        shutil.rmtree(meta_dir, ignore_errors=True)
                    t_txt = getattr(c, 'torrent_txt_path', None)
                    if t_txt and os.path.exists(t_txt):
                        os.remove(t_txt)
                    t_name = getattr(c, 'final_filename', None)
                    if t_name:
                        t_path = os.path.join(DOWNLOAD_DIR, t_name)
                        if os.path.exists(t_path):
                            if os.path.isdir(t_path): shutil.rmtree(t_path, ignore_errors=True)
                            else: os.remove(t_path)
                except Exception:
                    logger.exception("Cleanup error for cancelled paused torrent %s", did)
                active_downloads.pop(did, None)
            elif was_paused and getattr(c, 'mode', None) in ('direct', 'zip'):
                try:
                    lp = getattr(c, 'local_filepath', None)
                    if lp and os.path.exists(lp):
                        os.remove(lp)
                    er = os.path.join(DOWNLOAD_DIR, f"extracted_{did}")
                    if os.path.isdir(er):
                        shutil.rmtree(er, ignore_errors=True)
                except Exception:
                    logger.exception("Cleanup error for cancelled paused direct/zip %s", did)
                active_downloads.pop(did, None)
    @socketio.on('confirm_direct_download')
    @socket_event
    def handle_confirm_direct_download(data):
        did = data.get('download_id')
        extract_zip = bool(data.get('extract_zip', False))
        custom_name = (data.get('custom_filename') or '').strip()
        logger.info(f"confirm_direct_download: {did}, extract_zip={extract_zip}, custom_name={custom_name}")
        c = active_downloads.get(did)
        if c and getattr(c, 'mode', None) in ('direct', 'zip'):
            c.extract_zip = extract_zip
            if custom_name:
                safe_custom = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', custom_name).strip()
                if safe_custom:
                    c.final_filename = safe_custom
            ev = getattr(c, 'selection_event', None)
            if ev:
                ev.set()
    @socketio.on('confirm_sub_extraction')
    @socket_event
    def handle_confirm_sub_extraction(data):
        did = data.get('download_id')
        selected = data.get('selected_indices') or []
        logger.info(f"confirm_sub_extraction: {did}, selected={selected}")
        c = active_downloads.get(did)
        if c and getattr(c, 'mode', None) == 'extract_sub':
            valid_indices = set()
            for item in selected:
                try:
                    valid_indices.add(int(item))
                except (TypeError, ValueError):
                    pass
            c.selected_sub_indices = valid_indices
            ev = getattr(c, 'selection_event', None)
            if ev:
                ev.set()
    @socketio.on('confirm_audio_extraction')
    @socket_event
    def handle_confirm_audio_extraction(data):
        did = data.get('download_id')
        selected = data.get('selected_indices') or []
        logger.info(f"confirm_audio_extraction: {did}, selected={selected}")
        c = active_downloads.get(did)
        if c and getattr(c, 'mode', None) == 'extract':
            valid_indices = set()
            for item in selected:
                try:
                    valid_indices.add(int(item))
                except (TypeError, ValueError):
                    pass
            c.selected_audio_indices = valid_indices
            ev = getattr(c, 'selection_event', None)
            if ev:
                ev.set()
    @socketio.on('confirm_torrent_download')
    @socket_event
    def handle_confirm_torrent_download(data):
        did = data.get('download_id')
        selected = data.get('selected_indices') or []
        logger.info(f"confirm_torrent_download: {did}, selected={selected}")
        c = active_downloads.get(did)
        if c and getattr(c, 'mode', None) == 'torrent':
            valid_indices = set()
            for item in selected:
                try:
                    valid_indices.add(int(item))
                except (TypeError, ValueError):
                    pass
            c.selected_torrent_indices = valid_indices
            ev = getattr(c, 'selection_event', None)
            if ev:
                ev.set()
@curl_bp.route('/get_locks', methods=['GET'])
@traced
def get_locks():
    """Return the current list of locked folder IDs."""
    return jsonify(get_locked_folders())
@curl_bp.route('/toggle_lock', methods=['POST'])
@traced
def toggle_lock():
    """Toggle lock status for a folder and return updated list."""
    data = request.get_json()
    folder_id = data.get('folder_id')
    if not folder_id:
        return jsonify({'success': False, 'error': 'Missing folder_id'}), 400
    locks = get_locked_folders()
    if folder_id in locks:
        locks.remove(folder_id)
    else:
        locks.append(folder_id)
    save_locked_folders(locks)
    return jsonify({'success': True, 'locked_folders': locks})

# ============================================================================
# STREAMING SETTINGS API
# ============================================================================

@curl_bp.route('/stream_settings', methods=['GET'])
@traced
def get_stream_settings_route():
    with _stream_settings_lock:
        current = dict(stream_settings)
    return jsonify({
        'success': True,
        'settings': current,
        'defaults': DEFAULT_STREAM_SETTINGS,
        'bounds': STREAM_SETTINGS_BOUNDS
    })

@curl_bp.route('/stream_settings', methods=['POST'])
@traced
def save_stream_settings_route():
    global stream_settings
    data = request.get_json(silent=True) or {}
    if data.get('reset'):
        updated = dict(DEFAULT_STREAM_SETTINGS)
    else:
        with _stream_settings_lock:
            merged = dict(stream_settings)
        merged.update(data)
        updated = _sanitize_stream_settings(merged)
    with _stream_settings_lock:
        stream_settings = updated
        try:
            _save_stream_settings(stream_settings)
        except Exception as e:
            logger.exception("Failed saving stream_settings.json")
            return jsonify({'success': False, 'error': str(e)}), 500
    logger.info("stream_settings_saved settings=%s", updated)
    return jsonify({'success': True, 'settings': updated})
