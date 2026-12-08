
# ============================================================================
# IMPORTS & DEPENDENCIES
# ============================================================================

from flask import Blueprint, request, render_template, jsonify, Response, stream_with_context
from flask_socketio import emit
import requests
from requests.adapters import HTTPAdapter
import os
import uuid
import time
import random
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

# ============================================================================
# LOGGING & FLASK BLUEPRINT SETUP
# ============================================================================

logger = logging.getLogger('curl_bp')

logger.setLevel(logging.DEBUG)

console = logging.StreamHandler()
console.setLevel(logging.INFO)
formatter = logging.Formatter('%(asctime)s - %(name)s - %(levelname)s - %(message)s')
console.setFormatter(formatter)
logger.addHandler(console)

file_handler = logging.FileHandler('curl_bp.log')
file_handler.setLevel(logging.DEBUG)
file_handler.setFormatter(formatter)
logger.addHandler(file_handler)

# ============================================================================
# RUNTIME FLAGS, PATHS & APPLICATION CONFIGURATION
# ============================================================================

curl_bp = Blueprint('curl', __name__)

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

STREAM_CHUNK_SIZE = 1024 * 1024
STREAM_CONNECT_TIMEOUT = 10
STREAM_READ_TIMEOUT = 15
STREAM_MAX_RETRIES = 8
STREAM_INITIAL_RETRIES = 5
STREAM_RETRY_CHUNKS = 1
PREFETCH_QUEUE_SIZE = 16
METADATA_CACHE_TTL = 300
METADATA_CACHE_MAX = 200

RETRYABLE_DRIVE_REASONS = {
    "userRateLimitExceeded",
    "rateLimitExceeded",
    "sharingRateLimitExceeded",
    "backendError",
    "internalError",
}

# ============================================================================
# STREAMING, CACHE & DOWNLOAD STATE
# ============================================================================

_metadata_cache = {}
_metadata_cache_lock = threading.Lock()

_stream_session = requests.Session()
_stream_adapter = HTTPAdapter(pool_connections=24, pool_maxsize=48)
_stream_session.mount("https://", _stream_adapter)

_rate_limit_lock = threading.Lock()
_rate_limit_until = 0.0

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

def get_credentials():
    creds = None
    if os.path.exists(TOKEN_PATH):
        try:
            creds = Credentials.from_authorized_user_file(TOKEN_PATH, SCOPES)
        except Exception:
            return None
    if not creds or not creds.valid:
        if creds and creds.expired and creds.refresh_token:
            try:
                creds.refresh(Request())
                with open(TOKEN_PATH, 'w') as token:
                    token.write(creds.to_json())
            except Exception:
                return None
        else:
            return None
    return creds
def get_gdrive_service():
    creds = get_credentials()
    if not creds: return None
    return build('drive', 'v3', credentials=creds)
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
def get_file_metadata(file_id):
    try:
        service = get_gdrive_service()
        if not service: return {"name": "Unknown"}
        file = service.files().get(
            fileId=file_id,
            fields="name, mimeType, size, videoMediaMetadata"
        ).execute(num_retries=4)
        return file
    except Exception:
        logger.exception(f"get_file_metadata failed for file_id={file_id}")
        return {"name": "Unknown"}

# ============================================================================
# AUDIO EXTRACTION ENGINE
# ============================================================================

def extract_audio_from_url(video_url, socketio=None, download_id=None, headers=None,
                         convert_hq=False, controller=None, output_dir=None):
    """Extract every audio stream directly from a remote media URL.

    The source remains remote: FFmpeg uses authenticated HTTP range streaming
    with reconnects and falls back to non-seekable HTTP streaming. No full
    local source copy is downloaded.

    The old implementation used ffmpeg's stderr as the progress/control pipe.
    A blocking stderr.readline() could leave a manual extraction looking frozen
    when ffmpeg/HTTP stopped producing a newline.  This version uses ffmpeg's
    machine-readable -progress pipe:1 output and extracts one track at a time,
    so one bad output cannot stall all tracks.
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
    def cancelled():
        return bool(controller and controller.is_cancelled)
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
        if cancelled():
            return []
        try:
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
                    return []
            probe_data = json.loads(probe.stdout or "{}")
        except subprocess.TimeoutExpired:
            logger.error("Audio probe timed out for %s", video_url)
            return []
        except Exception:
            logger.exception("Audio probe failed for %s", video_url)
            return []
        audio_streams = probe_data.get("streams", [])
        if not audio_streams:
            logger.warning("No audio streams found for %s", video_url)
            return []
        try:
            total_duration = float(
                probe_data.get("format", {}).get("duration") or 0
            )
        except (TypeError, ValueError):
            total_duration = 0
        HQ_CODECS = {"ac3", "eac3", "dts", "truehd"}
        ext_map = {
            "aac": ".m4a", "mp3": ".mp3", "opus": ".ogg",
            "flac": ".flac", "vorbis": ".ogg", "ac3": ".ac3",
            "eac3": ".eac3", "dts": ".dts", "truehd": ".thd"
        }
        extracted_files = []
        estimated_bitrate = 192000
        total_estimated_size = max(
            1, int(total_duration * (estimated_bitrate / 8)) * len(audio_streams)
        )
        completed_estimated = 0
        for i, stream in enumerate(audio_streams):
            if cancelled():
                return []
            codec = str(stream.get("codec_name", "unknown")).lower()
            tags = stream.get("tags") or {}
            lang = str(tags.get("language") or f"track{i+1}").strip()
            lang = re.sub(r"[^A-Za-z0-9_-]+", "_", lang)[:40] or f"track{i+1}"
            copy_codecs = set(ext_map)
            if convert_hq and codec in HQ_CODECS:
                extension = ".m4a"
                codec_args = ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]
            elif codec in copy_codecs:
                extension = ext_map[codec]
                codec_args = ["-c:a", "copy"]
            else:
                extension = ".m4a"
                codec_args = ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]
            audio_filename = f"audio-track-{lang}{extension}"
            audio_path = os.path.join(target_dir, audio_filename)
            try:
                if os.path.exists(audio_path):
                    os.remove(audio_path)
            except OSError:
                pass
            common_cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
                "-rw_timeout", "180000000",
                *final_headers_args,
                "-i", video_url,
                "-map", f"0:a:{i}", "-vn",
                *codec_args,
                "-progress", "pipe:1", "-nostats",
                audio_path
            ]
            cmd_attempts = [
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
                 "-rw_timeout", "180000000", *http_options_seekable, *final_headers_args,
                 "-i", video_url, "-map", f"0:a:{i}", "-vn", *codec_args,
                 "-progress", "pipe:1", "-nostats", audio_path],
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
                 "-rw_timeout", "180000000", *http_options_streamed, *final_headers_args,
                 "-i", video_url, "-map", f"0:a:{i}", "-vn", *codec_args,
                 "-progress", "pipe:1", "-nostats", audio_path],
            ]
            logger.info(
                "Manual extraction track %s/%s: %s codec=%s lang=%s",
                i + 1, len(audio_streams), video_url, codec, lang
            )
            process = None
            final_return_code = 1
            final_diagnostic = ""
            for attempt_no, cmd in enumerate(cmd_attempts, 1):
                try:
                    if attempt_no > 1:
                        logger.warning(
                            "Retrying FFmpeg track %s/%s using non-seekable HTTP streaming",
                            i + 1, len(audio_streams)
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
                                        overall_pct = ((i + track_pct / 100.0) / len(audio_streams) * 100)
                                        if socketio and download_id and now - last_emit >= 0.8:
                                            elapsed = max(now - start_time, 0.1)
                                            track_estimated = max(int(total_duration * estimated_bitrate / 8), 1)
                                            est_done = min(total_estimated_size, completed_estimated + int(track_estimated * track_pct / 100))
                                            speed = max(est_done - completed_estimated, 0) / elapsed
                                            remaining = max(total_estimated_size - est_done, 0)
                                            eta = remaining / speed if speed > 0 else 0
                                            status = {
                                                "download_id": download_id,
                                                "filename": f"Extracting audio {i+1}/{len(audio_streams)}: {audio_filename}",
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
                                raise RuntimeError(f"Audio extraction timed out on track {i+1}")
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
                        i + 1, attempt_no, final_return_code, final_diagnostic or "(no diagnostic)"
                    )
                except Exception as exc:
                    final_return_code = 1
                    final_diagnostic = str(exc)
                    logger.exception("FFmpeg attempt %s failed for track %s", attempt_no, i + 1)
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

def extraction_task(download_id, file_id, filename, socketio, convert_hq=False):
    logger.info(
        "extraction_task started: download_id=%s file_id=%s filename=%s",
        download_id, file_id, filename
    )
    controller = DownloadController(download_id, f"drive://{file_id}", mode="extract")
    controller.file_id = file_id
    controller.source_filename = filename
    controller.last_status = {
        "download_id": download_id, "filename": filename,
        "source_filename": filename, "file_id": file_id,
        "mode": "extract", "phase": "extracting", "percentage": 0,
        "speed": "Starting...", "eta": "--", "downloaded": 0, "total_size": 0
    }
    active_downloads[download_id] = controller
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
        logger.info("Starting direct Drive stream extraction for %s", file_id)
        extraction_output_dir = os.path.join(DOWNLOAD_DIR, f"extract_{download_id}")
        os.makedirs(extraction_output_dir, exist_ok=True)
        extracted_paths = extract_audio_from_url(
            source_url, socketio, download_id, headers=source_headers,
            convert_hq=convert_hq, controller=controller, output_dir=extraction_output_dir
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

def format_bytes_val(size):
    if not size: return "0 B"
    power = 2**10
    n = 0
    power_labels = {0 : '', 1: 'K', 2: 'M', 3: 'G', 4: 'T'}
    while size > power:
        size /= power
        n += 1
    return f"{size:.2f} {power_labels[n]}B"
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
        media = MediaFileUpload(filepath, resumable=True, chunksize=2*1024*1024)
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

def srt_to_vtt(srt_content):
    try:
        text = srt_content.decode('utf-8', errors='ignore').replace('\r\n', '\n')
        text = re.sub(r'(\d{2}:\d{2}:\d{2}),(\d{3})', r'\1.\2', text)
        return "WEBVTT\n\n" + text
    except:
        return "WEBVTT\n\n"
def extract_gdrive_id(url):
    patterns = [r'/file/d/([^/]+)', r'id=([^&]+)', r'/open\?id=([^&]+)']
    for p in patterns:
        match = re.search(p, url)
        if match: return match.group(1)
    return None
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
def get_smart_filename(url, response_headers=None, custom=None):
    if custom and custom.strip():
        return custom.strip()
    if response_headers:
        name = extract_filename_from_headers(response_headers)
        if name: return name
    name = extract_filename_from_url(url)
    if name != 'download_file': return name
    return f"download_{datetime.now().strftime('%Y%m%d_%H%M%S')}"
def format_speed(speed):
    if isinstance(speed, str): return speed
    if speed < 1024: return f"{speed:.1f} B/s"
    elif speed < 1024**2: return f"{speed/1024:.1f} KB/s"
    else: return f"{speed/1024**2:.1f} MB/s"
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

def get_locked_folders():
    """Return list of locked folder IDs from server storage."""
    if not os.path.exists(LOCKED_FOLDERS_FILE):
        return []
    try:
        with open(LOCKED_FOLDERS_FILE, 'r') as f:
            return json.load(f)
    except Exception:
        return []
def save_locked_folders(lst):
    """Save locked folder IDs to server storage."""
    with open(LOCKED_FOLDERS_FILE, 'w') as f:
        json.dump(lst, f, indent=2)
# ============================================================================
# PAGE VIEWS & HEALTH CHECK
# ============================================================================

@curl_bp.route("/", methods=["GET"])

def index():
    logger.info(f"GET / - active_view='dashboard'")
    return render_template('curl.html', active_view='dashboard')
@curl_bp.route("/direct", methods=["GET"])
def direct_view():
    logger.info("GET /direct")
    return render_template('curl.html', active_view='direct')
@curl_bp.route("/drive", methods=["GET"])
def drive_view():
    logger.info("GET /drive")
    return render_template('curl.html', active_view='drive')
@curl_bp.route("/youtube", methods=["GET"])
def youtube_view():
    logger.info("GET /youtube")
    return render_template('curl.html', active_view='youtube')
@curl_bp.route("/torrent", methods=["GET"])
def torrent_view():
    logger.info("GET /torrent")
    return render_template('curl.html', active_view='torrent')
@curl_bp.route("/healthz", methods=["GET"])
def healthz():
    logger.debug("healthz called")
    return jsonify({"status": "ok"}), 200
# ============================================================================
# YOUTUBE ROUTES & BACKGROUND DOWNLOAD
# ============================================================================

@curl_bp.route('/youtube/fetch_info', methods=['POST'])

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
                    "download_id": download_id, "filename": filename, "phase": "uploading",
                    "percentage": 0, "speed": "Starting upload...", "eta": "--", "downloaded": 0, "total_size": total_size
                })
            upload_start_time = time.time()
            last_upload_emit = 0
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
    threading.Thread(target=task, daemon=True).start()
    return jsonify(success=True)
@curl_bp.route("/detect_filename", methods=["POST"])

# ============================================================================
# FILE NAMING, DRIVE FOLDER & LIBRARY ROUTES
# ============================================================================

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
    def natural_sort_key(value):
        """Sort names alphabetically while keeping numbered seasons/episodes in numeric order.

        Examples: Episode 2 < Episode 10 and Season 2 < Season 10.
        Case and leading/trailing whitespace do not affect ordering.
        """
        text = str(value or '').strip().casefold()
        return [(1, int(part)) if part.isdigit() else (0, part) for part in re.split(r'(\d+)', text) if part]
    def library_name_sort_key(node):
        return (0 if node.get('is_folder', False) else 1, natural_sort_key(node.get('name', '')))
    def library_child_sort_key(node):
        if node.get('is_folder', False):
            return (0, natural_sort_key(node.get('name', '')))
        return (1, -int(node.get('size', 0) or 0), natural_sort_key(node.get('name', '')))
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
                    if c_name.endswith(('.srt', '.vtt', '.ass')):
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

def download_drive(file_id):
    logger.info(f"download_drive: file_id={file_id}")
    return _stream_drive_response(file_id, as_attachment=True)
@curl_bp.route("/stream_drive/<file_id>", methods=["GET", "HEAD"])
def stream_drive(file_id):
    return _stream_drive_response(file_id, as_attachment=False)
def _drive_media_url(file_id):
    return f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media"
def _get_stream_metadata(file_id):
    now = time.time()
    with _metadata_cache_lock:
        cached = _metadata_cache.get(file_id)
        if cached and now - cached[0] < METADATA_CACHE_TTL:
            return cached[1]
    meta = get_file_metadata(file_id)
    with _metadata_cache_lock:
        if len(_metadata_cache) >= METADATA_CACHE_MAX:
            for key, _ in sorted(
                _metadata_cache.items(),
                key=lambda kv: kv[1][0]
            )[:METADATA_CACHE_MAX // 2]:
                _metadata_cache.pop(key, None)
        _metadata_cache[file_id] = (now, meta)
    return meta
def _stream_auth_headers():
    creds = get_credentials()
    if not creds or not creds.token:
        return None
    return {"Authorization": f"Bearer {creds.token}"}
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
def _parse_retry_after(header_value):
    if not header_value:
        return None
    try:
        seconds = float(str(header_value).strip())
        return max(0.25, min(seconds, 8.0))
    except (TypeError, ValueError):
        return None


def _classify_drive_error(upstream):
    """Return (is_retryable, is_rate_limited, retry_after_sec, reason)."""
    status = upstream.status_code
    retry_after = _parse_retry_after(upstream.headers.get("Retry-After"))
    reason = ""

    try:
        raw = next(upstream.iter_content(chunk_size=4096), b"")
        if raw:
            payload = json.loads(raw.decode("utf-8", errors="ignore"))
            err = payload.get("error", {}) if isinstance(payload, dict) else {}
            errors = err.get("errors") or []
            if errors and isinstance(errors[0], dict):
                reason = str(errors[0].get("reason") or "")
    except Exception:
        pass

    if status == 429:
        return True, True, retry_after, reason or "rateLimitExceeded"

    if status == 403:
        if reason in RETRYABLE_DRIVE_REASONS:
            is_rl = "RateLimit" in reason
            return True, is_rl, retry_after, reason
        return False, False, 0.0, reason or "forbidden"

    if status in (500, 502, 503, 504):
        return True, False, retry_after, reason or f"http_{status}"

    return False, False, 0.0, reason or f"http_{status}"


def _compute_backoff_delay(attempt, is_rate_limited=False, retry_after=None):
    if is_rate_limited:
        base = min(0.5 * (2 ** max(0, attempt - 1)), 5.0)
        jitter = random.uniform(0.1, 0.45)
        delay = base + jitter
        return max(delay, retry_after) if retry_after else delay
    base = min(0.2 * (2 ** max(0, attempt - 1)), 3.0)
    return base + random.uniform(0.05, 0.25)


def _register_rate_limit(delay):
    global _rate_limit_until
    target = time.monotonic() + max(0.1, delay)
    with _rate_limit_lock:
        if target > _rate_limit_until:
            _rate_limit_until = target


def _wait_for_rate_limit(stop_event=None):
    with _rate_limit_lock:
        remaining = _rate_limit_until - time.monotonic()
    if remaining <= 0:
        return
    if stop_event is not None:
        stop_event.wait(remaining)
    else:
        time.sleep(remaining)


def _open_upstream(file_id, headers):
    try:
        return _stream_session.get(
            _drive_media_url(file_id),
            headers=headers,
            stream=True,
            timeout=(STREAM_CONNECT_TIMEOUT, STREAM_READ_TIMEOUT),
        )
    except requests.RequestException as e:
        logger.error(
            "stream_drive upstream connect failed for %s: %s",
            file_id,
            e
        )
        return None


def _open_upstream_with_retry(file_id, base_headers, extra_headers=None, max_attempts=STREAM_INITIAL_RETRIES):
    last_error = (502, False, 0.0, "connect_failed")
    for attempt in range(1, max_attempts + 1):
        _wait_for_rate_limit()
        headers = dict(base_headers)
        if extra_headers:
            headers.update(extra_headers)

        upstream = _open_upstream(file_id, headers)
        if upstream is None:
            last_error = (502, False, 0.0, "connect_failed")
            if attempt < max_attempts:
                time.sleep(_compute_backoff_delay(attempt, is_rate_limited=False))
            continue

        if upstream.status_code == 401:
            upstream.close()
            refreshed = _refresh_auth_headers()
            if not refreshed:
                return None, (503, False, 0.0, "auth_unavailable")
            base_headers.update(refreshed)
            last_error = (401, False, 0.0, "unauthorized")
            continue

        if upstream.status_code in (200, 206, 404, 416):
            return upstream, None

        is_retryable, is_rate_limited, retry_after, reason = _classify_drive_error(upstream)
        status_code = upstream.status_code
        upstream.close()
        last_error = (status_code, is_rate_limited, retry_after, reason)

        if not is_retryable or attempt >= max_attempts:
            logger.error(
                "stream_drive upstream failed for %s (status=%s, reason=%s, attempt=%d/%d)",
                file_id, status_code, reason, attempt, max_attempts
            )
            return None, last_error

        delay = _compute_backoff_delay(attempt, is_rate_limited=is_rate_limited, retry_after=retry_after)
        if is_rate_limited:
            _register_rate_limit(delay)
        logger.warning(
            "stream_drive rate-limit/transient status %s (%s) for %s; retrying in %.2fs (%d/%d)",
            status_code, reason, file_id, delay, attempt, max_attempts
        )
        time.sleep(delay)

    return None, last_error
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
def _parse_content_range(value):
    m = re.match(r"bytes\s+(\d+)-(\d+)/(\d+|\*)", value or "")
    if not m:
        return None
    total = None if m.group(3) == "*" else int(m.group(3))
    return int(m.group(1)), int(m.group(2)) + 1, total


def _put_chunk(q, chunk, stop_event):
    while not stop_event.is_set():
        try:
            q.put(chunk, timeout=1.0)
            return True
        except queue.Full:
            continue
    return False


def _finish_reader(q, stop_event):
    while not stop_event.is_set():
        try:
            q.put(None, timeout=1.0)
            return
        except queue.Full:
            continue


def _resumable_reader(file_id, base_headers, start, end, q, stop_event, initial):
    upstream = initial
    offset = start
    attempts = 0
    try:
        while offset < end and not stop_event.is_set():
            skip = 0
            if upstream is None:
                _wait_for_rate_limit(stop_event)
                if stop_event.is_set():
                    return
                headers = dict(base_headers)
                headers["Range"] = f"bytes={offset}-{end - 1}"
                upstream = _open_upstream(file_id, headers)
                if upstream is None:
                    attempts += 1
                    if attempts >= STREAM_MAX_RETRIES:
                        logger.error("stream_drive resume connect failed for %s at %d", file_id, offset)
                        return
                    stop_event.wait(_compute_backoff_delay(attempts, is_rate_limited=False))
                    continue
                if upstream.status_code == 401:
                    upstream.close(); upstream = None
                    refreshed = _refresh_auth_headers()
                    if refreshed:
                        base_headers.update(refreshed)
                    attempts += 1
                    if attempts >= STREAM_MAX_RETRIES:
                        return
                    continue
                if upstream.status_code not in (200, 206):
                    is_retryable, is_rate_limited, retry_after, reason = _classify_drive_error(upstream)
                    status_code = upstream.status_code
                    upstream.close(); upstream = None
                    attempts += 1
                    if not is_retryable or attempts >= STREAM_MAX_RETRIES:
                        logger.error(
                            "stream_drive resume abort status=%s reason=%s for %s at %d",
                            status_code, reason, file_id, offset
                        )
                        return
                    delay = _compute_backoff_delay(attempts, is_rate_limited=is_rate_limited, retry_after=retry_after)
                    if is_rate_limited:
                        _register_rate_limit(delay)
                    logger.warning(
                        "stream_drive mid-stream %s (%s) for %s at %d; resuming in %.2fs (%d/%d)",
                        status_code, reason, file_id, offset, delay, attempts, STREAM_MAX_RETRIES
                    )
                    stop_event.wait(delay)
                    continue
                if upstream.status_code == 200:
                    skip = offset
                else:
                    parsed = _parse_content_range(upstream.headers.get("Content-Range"))
                    if parsed:
                        got = parsed[0]
                        if got > offset:
                            upstream.close(); upstream = None
                            attempts += 1
                            if attempts >= STREAM_MAX_RETRIES:
                                return
                            stop_event.wait(_compute_backoff_delay(attempts))
                            continue
                        skip = offset - got
            served_chunks = 0
            try:
                for chunk in upstream.iter_content(chunk_size=STREAM_CHUNK_SIZE):
                    if stop_event.is_set():
                        return
                    if not chunk:
                        continue
                    if skip:
                        if skip >= len(chunk):
                            skip -= len(chunk); continue
                        chunk = chunk[skip:]; skip = 0
                    if offset + len(chunk) > end:
                        chunk = chunk[:end - offset]
                    if not chunk:
                        break
                    offset += len(chunk); served_chunks += 1
                    if not _put_chunk(q, chunk, stop_event):
                        return
                    if offset >= end:
                        return
                if served_chunks >= STREAM_RETRY_CHUNKS:
                    attempts = 0
                upstream.close(); upstream = None
                attempts += 1
                if attempts >= STREAM_MAX_RETRIES:
                    logger.error("stream_drive early EOF for %s at %d", file_id, offset)
                    return
                stop_event.wait(_compute_backoff_delay(attempts))
            except Exception:
                logger.exception("stream_drive mid-stream error for %s at offset %d, reconnecting", file_id, offset)
                try: upstream.close()
                except Exception: pass
                upstream = None
                attempts = 1 if served_chunks >= STREAM_RETRY_CHUNKS else attempts + 1
                if attempts >= STREAM_MAX_RETRIES:
                    logger.error("stream_drive giving up for %s at offset %d", file_id, offset)
                    return
                stop_event.wait(_compute_backoff_delay(attempts))
    finally:
        try:
            if upstream is not None: upstream.close()
        except Exception: pass
        _finish_reader(q, stop_event)


def _prefetch_generator(file_id, base_headers, start, end, initial):
    q = queue.Queue(maxsize=PREFETCH_QUEUE_SIZE)
    stop_event = threading.Event()
    threading.Thread(target=_resumable_reader, args=(file_id, base_headers, start, end, q, stop_event, initial), daemon=True).start()
    try:
        while True:
            item = q.get()
            if item is None:
                return
            yield item
    finally:
        stop_event.set()
        while True:
            try: q.get_nowait()
            except queue.Empty: break


def _stream_drive_response(file_id, as_attachment=False):
    if request.method == "HEAD" and not as_attachment:
        meta = _get_stream_metadata(file_id)
        size = str(meta.get("size") or "")
        headers = {"Accept-Ranges": "bytes", "Content-Type": meta.get("mimeType") or "application/octet-stream"}
        if size.isdigit(): headers["Content-Length"] = size
        return Response(status=200, headers=headers)
    auth = _stream_auth_headers()
    if not auth:
        return Response("Drive authentication unavailable", status=503)
    base_fwd = {"Authorization": auth["Authorization"], "Accept-Encoding": "identity"}
    extra_fwd = {}
    range_header = request.headers.get("Range")
    if range_header and not as_attachment:
        extra_fwd["Range"] = range_header
    if_range = request.headers.get("If-Range")
    if if_range and not as_attachment:
        extra_fwd["If-Range"] = if_range

    upstream, err_info = _open_upstream_with_retry(file_id, base_fwd, extra_headers=extra_fwd)
    if upstream is None:
        status_code, is_rate_limited, retry_after, _reason = err_info
        if status_code == 503:
            return Response("Drive authentication unavailable", status=503)
        if is_rate_limited or status_code == 429:
            ra = str(max(1, int(round(retry_after or 2))))
            return Response(
                "Google Drive rate limit exceeded",
                status=429,
                headers={"Retry-After": ra},
            )
        return Response("Drive connection failed", status=502)

    if upstream.status_code == 404:
        upstream.close(); return Response("File not found", status=404)
    ctype = (upstream.headers.get("Content-Type") or "").split(";")[0].strip().lower()
    meta = None
    if not (ctype.startswith("video/") or ctype.startswith("audio/")):
        meta = _get_stream_metadata(file_id)
        if (meta.get("name") or "").lower().endswith(".srt"):
            upstream.close(); return _srt_response(file_id)
    content_type = upstream.headers.get("Content-Type")
    if not content_type or content_type.split(";")[0].strip().lower() == "application/octet-stream":
        if meta is None: meta = _get_stream_metadata(file_id)
        content_type = meta.get("mimeType") or "application/octet-stream"
    resp_headers = {"Accept-Ranges": "bytes", "Content-Type": content_type}
    for h in ("Content-Length", "Content-Range", "ETag"):
        v = upstream.headers.get(h)
        if v: resp_headers[h] = v
    if as_attachment:
        if meta is None: meta = _get_stream_metadata(file_id)
        raw_name = meta.get("name") or "downloaded_file"
        ascii_name = raw_name.encode("ascii", "ignore").decode("ascii").replace('"', "")
        resp_headers["Content-Disposition"] = f'attachment; filename="{ascii_name}"'
    if upstream.status_code == 416:
        upstream.close(); return Response(status=416, headers=resp_headers)
    status_code = upstream.status_code
    start, end = 0, 0
    if status_code == 206:
        parsed = _parse_content_range(upstream.headers.get("Content-Range"))
        if parsed: start, end, _total = parsed
    else:
        try: end = int(upstream.headers.get("Content-Length") or 0)
        except (TypeError, ValueError): end = 0
    if end <= start:
        if meta is None: meta = _get_stream_metadata(file_id)
        try: total = int(meta.get("size") or 0)
        except (TypeError, ValueError): total = 0
        if total > 0:
            if status_code == 206 and start: end = total
            else: start, end = 0, total
    if end <= start:
        def simple_passthrough():
            try:
                for chunk in upstream.iter_content(chunk_size=STREAM_CHUNK_SIZE):
                    if chunk: yield chunk
            except Exception: logger.exception("stream_drive mid-stream error for %s", file_id)
            finally: upstream.close()
        return Response(stream_with_context(simple_passthrough()), status=status_code, headers=resp_headers)
    return Response(stream_with_context(_prefetch_generator(file_id, base_fwd, start, end, upstream)), status=status_code, headers=resp_headers)

@curl_bp.route('/stream/<filename>')

# ============================================================================
# LOCAL FILE / AUDIO STREAMING
# ============================================================================

def stream_file(filename):
    file_path = os.path.join(DOWNLOAD_DIR, filename)
    logger.info(f"stream_file: {filename}")
    if not os.path.exists(file_path):
        logger.warning(f"stream_file: {filename} not found")
        return "File not found", 404
    return Response(open(file_path, "rb"), mimetype=mimetypes.guess_type(file_path)[0])
@curl_bp.route('/stream_local/<folder_id>/<filename>')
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

def _natural_sort_key(value):
    text = str(value or '').strip().casefold()
    return [(1, int(part)) if part.isdigit() else (0, part)
            for part in re.split(r'(\d+)', text) if part]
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
    def is_video(item):
        return (
            item.get("mimeType") != "application/vnd.google-apps.folder"
            and str(item.get("name", "")).lower().endswith(video_exts)
        )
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
                convert_hq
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
    threading.Thread(
        target=_auto_extraction_worker,
        args=(root_folder_id, root_folder_name, convert_hq, stop_event),
        daemon=True,
        name=f"auto-extract-{root_folder_id[:8]}"
    ).start()
    return jsonify({"success": True, "already_running": False})
@curl_bp.route("/auto_extract_folder/stop", methods=["POST"])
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
    threading.Thread(target=extraction_task, args=(download_id, file_id, filename, socketio_instance, convert_hq), daemon=True).start()
    return jsonify({'success': True, 'download_id': download_id})
def safe_zip_name(name: str) -> str:
    name = (name or "").strip()
    name = re.sub(r'[<>:"/\|?*\x00- ]', "_", name)
    name = re.sub(r"\s+", " ", name).strip()
    return (name[:150]) or "download"
def extract_all_zips(zip_path: str, extract_root: str) -> list:
    """
    Recursively extract a ZIP and any nested ZIPs.
    Returns a list of all non‑ZIP file paths (flat).
    """
    logger.info(f"extract_all_zips: starting extraction of {zip_path} into {extract_root}")
    all_files = []
    def extract_one(zip_path, current_root):
        nonlocal all_files
        logger.info(f"extract_one: extracting {zip_path} into {current_root}")
        with zipfile.ZipFile(zip_path, 'r') as zf:
            zf.extractall(current_root)
        for root, dirs, files in os.walk(current_root):
            for file in files:
                full_path = os.path.join(root, file)
                if file.lower().endswith('.zip'):
                    logger.info(f"extract_one: found nested ZIP: {full_path}")
                    nested_root = os.path.join(current_root, f"_extracted_{os.path.splitext(file)[0]}")
                    os.makedirs(nested_root, exist_ok=True)
                    extract_one(full_path, nested_root)
                else:
                    all_files.append(full_path)
    extract_one(zip_path, extract_root)
    logger.info(f"extract_all_zips: finished, found {len(all_files)} non‑ZIP files")
    return all_files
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
def zip_extraction_url_task(controller, socketio=None):
    download_id = controller.download_id
    url = controller.url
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
        extract_root = os.path.join(DOWNLOAD_DIR, f'extracted_{download_id}')
        os.makedirs(extract_root, exist_ok=True)
        if socketio:
            socketio.emit('download_progress', {
                'download_id': download_id,
                'filename': filename,
                'phase': 'downloading',
                'percentage': 0,
                'speed': '--',
                'eta': '--',
                'downloaded': 0,
                'total_size': 0,
            })
        logger.info(f"ZIP: downloading from {url}")
        with controller.session.get(url, stream=True, timeout=30) as r:
            r.raise_for_status()
            total_size = int(r.headers.get('content-length', 0))
            downloaded = 0
            start_time = time.time()
            last_emit = 0
            with open(zip_path, 'wb') as f:
                for chunk in r.iter_content(chunk_size=1024 * 1024):
                    if controller.is_cancelled:
                        logger.info("ZIP: download cancelled by user")
                        return
                    if not chunk:
                        continue
                    f.write(chunk)
                    downloaded += len(chunk)
                    now = time.time()
                    if now - last_emit >= 0.5:
                        speed = downloaded / max(now - start_time, 0.1)
                        pct = (downloaded / total_size * 100) if total_size else 0
                        if socketio:
                            socketio.emit('download_progress', {
                                'download_id': download_id,
                                'filename': filename,
                                'phase': 'downloading',
                                'percentage': pct,
                                'speed': format_speed(speed),
                                'eta': format_time((total_size - downloaded) / speed if speed > 0 and total_size else 0),
                                'downloaded': downloaded,
                                'total_size': total_size,
                            })
                        last_emit = now
        logger.info(f"ZIP: download finished. size={downloaded}")
        if controller.is_cancelled:
            logger.info("ZIP: cancelled after download")
            return
        if not os.path.exists(zip_path) or os.path.getsize(zip_path) == 0:
            raise Exception('Downloaded ZIP file not found or empty')
        if not zipfile.is_zipfile(zip_path):
            raise Exception('Downloaded file is not a valid ZIP archive')
        if socketio:
            socketio.emit('download_progress', {
                'download_id': download_id,
                'filename': main_folder_name,
                'phase': 'unzipping',
                'percentage': 0,
                'speed': 'Extracting...',
                'eta': '--'
            })
        logger.info("ZIP: starting recursive extraction")
        extracted_paths = extract_all_zips(zip_path, extract_root)
        logger.info(f"ZIP: extraction returned {len(extracted_paths)} non‑ZIP files")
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
                logger.info(f"ZIP: {len(remaining_files)} non‑video files to main folder")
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
                def upload_callback(status):
                    nonlocal last_upload_emit
                    now = time.time()
                    if now - last_upload_emit < 0.5:
                        return
                    current_total = uploaded_done + getattr(status, 'resumable_progress', 0)
                    speed = current_total / max(now - upload_start_time, 0.1)
                    pct = int((current_total / total_upload_size) * 100) if total_upload_size else 0
                    if socketio:
                        socketio.emit('download_progress', {
                            'download_id': download_id,
                            'filename': main_folder_name,
                            'phase': 'uploading',
                            'percentage': pct,
                            'speed': format_speed(speed),
                            'eta': format_time((total_upload_size - current_total) / speed if speed > 0 and total_upload_size else 0),
                            'downloaded': current_total,
                            'total_size': total_upload_size,
                        })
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
        logger.info(f"ZIP: cleanup skipped – keeping {zip_path} and {extract_root} for inspection")
        active_downloads.pop(download_id, None)

# ============================================================================
# DOWNLOAD CONTROLLER
# ============================================================================

class DownloadController:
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
    def determine_filename(self, response_headers=None):
        if self.final_filename: return self.final_filename
        self.final_filename = get_smart_filename(self.url, response_headers, self.custom_filename)
        return self.final_filename

# ============================================================================
# TORRENT & SMART DOWNLOAD TASKS
# ============================================================================

def torrent_download_task(download_id, magnet_url, socketio):
    def format_bytes_val(size):
        if not size: return "0 B"
        power = 2**10
        n = 0
        power_labels = {0 : '', 1: 'K', 2: 'M', 3: 'G', 4: 'T'}
        while size > power:
            size /= power
            n += 1
        return f"{size:.2f} {power_labels[n]}B"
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
    txt_path = None
    final_path = None
    detected_filename = None
    try:
        magnet_url = magnet_url.strip().strip("'").strip('"')
        logger.info(f"torrent_download_task: starting for {magnet_url}")
        if os.path.exists(task_meta_dir):
            shutil.rmtree(task_meta_dir)
        os.makedirs(task_meta_dir, exist_ok=True)
        cmd_meta = ["aria2c", "--bt-metadata-only=true", "--bt-save-metadata=true", "--dir=" + task_meta_dir, "--log-level=error", magnet_url]
        if controller.is_cancelled:
            shutil.rmtree(task_meta_dir, ignore_errors=True)
            active_downloads.pop(download_id, None)
            return
        try:
            subprocess.run(cmd_meta, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=90)
        except subprocess.TimeoutError:
            logger.error("torrent_download_task: metadata fetch timeout")
            if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Timeout fetching metadata."})
            shutil.rmtree(task_meta_dir, ignore_errors=True)
            active_downloads.pop(download_id, None)
            return
        if controller.is_cancelled:
            shutil.rmtree(task_meta_dir, ignore_errors=True)
            active_downloads.pop(download_id, None)
            return
        list_of_torrents = glob.glob(os.path.join(task_meta_dir, "*.torrent"))
        detected_filename = "Unknown Torrent"
        detected_size_str = "Unknown"
        total_size_bytes = 0
        torrent_file_path = list_of_torrents[0] if list_of_torrents else None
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
                controller.final_filename = detected_filename
                controller.total_bytes = total_size_bytes
                txt_filename = f"{detected_filename}_meta.txt"
                txt_path = os.path.join(DOWNLOAD_DIR, txt_filename)
                with open(txt_path, "w", encoding="utf-8") as f:
                    f.write(f"Name: {detected_filename}\nSize: {detected_size_str}\nBytes: {total_size_bytes}\nAdded: {datetime.now()}\n{'-'*50}\n{info_output}")
                logger.info(f"torrent_download_task: metadata saved for {detected_filename}")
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
        source_arg = torrent_file_path
        cmd_download = ["aria2c", "--dir=" + DOWNLOAD_DIR, "--seed-time=0", "--summary-interval=1", "--max-connection-per-server=16", "--file-allocation=none", "--continue=true", source_arg]
        process = subprocess.Popen(cmd_download, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
        controller.process = process
        logger.info(f"torrent_download_task: download started for {detected_filename}")
        for line in process.stdout:
            if controller.is_cancelled:
                process.terminate()
                break
            if controller.is_paused:
                process.terminate()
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
            folder_metadata = {
                'name': detected_filename,
                'mimeType': 'application/vnd.google-apps.folder',
                'parents': [root_downloads_id]
            }
            main_folder = service.files().create(body=folder_metadata, fields='id').execute()
            main_torrent_folder_id = main_folder.get('id')
            logger.info(f"torrent_download_task: created torrent folder {detected_filename} (id={main_torrent_folder_id})")
        if is_folder:
            VIDEO_EXTENSIONS = ('.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.flv', '.3gp', '.wmv', '.ts')
            for root, dirs, files in os.walk(final_path):
                for file in files:
                    if file.lower().endswith(VIDEO_EXTENSIONS):
                        file_list.append(os.path.join(root, file))
            if not file_list:
                for root, dirs, files in os.walk(final_path):
                    for file in files:
                        file_list.append(os.path.join(root, file))
            actual_upload_size = sum(os.path.getsize(f) for f in file_list)
        else:
            actual_upload_size = os.path.getsize(final_path)
        if socketio: socketio.emit("download_progress", {
            "download_id": download_id, "filename": display_title, "phase": "uploading", "mode": "torrent",
            "percentage": 0, "speed": "Preparing Upload...", "eta": "--", "total_size": format_bytes_val(actual_upload_size)
        })
        uploaded_accumulated = 0
        upload_start_time = time.time()
        last_upload_emit = 0
        if is_folder:
            for idx, file_path in enumerate(file_list):
                if controller.is_cancelled: break
                file_name = os.path.basename(file_path)
                file_size = os.path.getsize(file_path)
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
                            "downloaded": format_bytes_val(current_total), "total_size": format_bytes_val(actual_upload_size)
                        })
                        last_upload_emit = now
                drive_file = upload_file_to_drive(
                    file_path,
                    file_name,
                    download_id,
                    folder_upload_callback,
                    parent_id=main_torrent_folder_id,
                    force_new_folder=True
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
                        "downloaded": format_bytes_val(u_bytes), "total_size": format_bytes_val(actual_upload_size)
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
        if controller.is_cancelled: return
        resume_byte_pos = os.path.getsize(filepath) if os.path.exists(filepath) else 0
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
                                "download_id": download_id, "filename": filename, "phase": "downloading",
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
            def upload_callback(status):
                nonlocal last_upload_emit
                now = time.time()
                if now - last_upload_emit >= 0.5:
                    progress_bytes = status.resumable_progress
                    elapsed = now - upload_start_time
                    up_speed = progress_bytes / max(elapsed, 0.1)
                    status_payload = {
                        "download_id": download_id, "filename": filename, "phase": "uploading",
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

def background_system_stats(socketio):
    while True:
        try:
            mem = psutil.virtual_memory()
            socketio.emit('server_stats', {"ram": mem.percent})
            time.sleep(2)
        except:
            logger.exception("background_system_stats error")
            time.sleep(5)
def register_socket_events(socketio):
    global socketio_instance
    socketio_instance = socketio
    threading.Thread(target=background_system_stats, args=(socketio,), daemon=True).start()
    @socketio.on('connect')
    def handle_connect():
        logger.info(f"Socket connected: {request.sid}")
    @socketio.on('request_active_downloads')
    def handle_request_active_downloads():
        logger.info(f"request_active_downloads from {request.sid}")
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
    def handle_start(data):
        did = str(uuid.uuid4())
        url = data.get('url', '').strip()
        mode = data.get('mode', 'direct')
        extract_zip = data.get('extract_zip', False)
        logger.info(f"start_download: id={did}, mode={mode}, url={url}, extract_zip={extract_zip}")
        if url.lower().startswith('magnet:') or url.lower().endswith('.torrent'):
            mode = 'torrent'
        elif extract_zip:
            mode = 'zip'
        c = DownloadController(did, url, data.get('filename_mode'), data.get('custom_filename'), mode)
        active_downloads[did] = c
        if mode == 'torrent':
            threading.Thread(target=torrent_download_task, args=(did, url, socketio), daemon=True).start()
        else:
            emit('download_progress', {
                'download_id': did, 'filename': 'Starting...', 'phase': 'downloading', 'percentage': 0,
                'speed': '0 B/s', 'eta': '--', 'downloaded': 0, 'total_size': 0
            })
            if extract_zip:
                threading.Thread(target=zip_extraction_url_task, args=(c, socketio)).start()
            else:
                threading.Thread(target=download_with_smart_filename, args=(c, socketio)).start()
    @socketio.on('pause_download')
    def handle_pause(data):
        did = data.get('download_id')
        logger.info(f"pause_download: {did}")
        if did in active_downloads:
            active_downloads[did].is_paused = True
            emit('download_paused', {'download_id': did, 'silent': False})
    @socketio.on('resume_download')
    def handle_resume(data):
        did = data.get('download_id')
        logger.info(f"resume_download: {did}")
        if did in active_downloads:
            c = active_downloads[did]
            c.is_paused = False
            c.active_run_id = str(uuid.uuid4())
            if c.mode == 'torrent':
                threading.Thread(target=torrent_download_task, args=(did, c.url, socketio), daemon=True).start()
            else:
                threading.Thread(target=download_with_smart_filename, args=(c, socketio)).start()
    @socketio.on('cancel_download')
    def handle_cancel(data):
        did = data.get('download_id')
        logger.info(f"cancel_download: {did}")
        if did in active_downloads:
            active_downloads[did].is_cancelled = True
@curl_bp.route('/get_locks', methods=['GET'])
def get_locks():
    """Return the current list of locked folder IDs."""
    return jsonify(get_locked_folders())
@curl_bp.route('/toggle_lock', methods=['POST'])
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
