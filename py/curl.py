import diagnostics as _bolt_diag
import preview_guard
import youtube_support
import youtube_queue
# ============================================================================
# IMPORTS & DEPENDENCIES
# ============================================================================

from flask import Blueprint, request, render_template, jsonify, Response, stream_with_context, send_file
from flask_socketio import emit
import requests
from requests.adapters import HTTPAdapter
import os
import uuid
import time
import re
import json
import sys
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
from logging.handlers import RotatingFileHandler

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

try:
    file_handler = RotatingFileHandler('curl_bp.log', maxBytes=5 * 1024 * 1024, backupCount=3, encoding='utf-8')
    file_handler.setLevel(logging.DEBUG)
    file_handler.setFormatter(formatter)
    logger.addHandler(file_handler)
except OSError:
    _bolt_diag.exception('BOLT_PY_LEGACY_LOG_FILE_UNAVAILABLE')

def _operation_start(code):
    started = time.monotonic()
    _bolt_diag.event(code)
    return started


def _operation_end(code, started, level="info", **fields):
    _bolt_diag.event(code, level, duration_ms=(time.monotonic() - started) * 1000, **fields)


def _operation_failure(code, started, **fields):
    # HTTP failures retain only the numeric response status when available.
    # Never serialize requests, URLs, headers, file names, or exception text.
    error = sys.exc_info()[1]
    try:
        response = getattr(error, "response", None)
        if response is None:
            response = getattr(error, "resp", None)
        status = getattr(response, "status_code", None)
        if status is None:
            status = getattr(response, "status", None)
        if isinstance(status, int) and "status" not in fields:
            fields["status"] = status
    except Exception:
        pass
    _bolt_diag.event(code, "error", error=error,
                     duration_ms=(time.monotonic() - started) * 1000, **fields)

# ============================================================================
# RUNTIME FLAGS, PATHS & APPLICATION CONFIGURATION
# ============================================================================

curl_bp = Blueprint('curl', __name__)
preview_guard.install_blueprint_guard(curl_bp)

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
TOKEN_PATH = preview_guard.token_path()
SCOPES = ['https://www.googleapis.com/auth/drive']

STREAM_SETTINGS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "stream_settings.json")

DEFAULT_STREAM_SETTINGS = {
    "chunk_size_kb": 512,
    "max_range_mb": 32,
    "prefetch_queue_size": 32,
    "connect_timeout": 10,
    "read_timeout": 10,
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

def _sanitize_stream_settings(raw):
    _bolt_diag.trace("BOLT_PY_PY_CURL_SANITIZE_STREAM_SETTINGS_CALL_01")
    clean = dict(DEFAULT_STREAM_SETTINGS)
    if not isinstance(raw, dict):
        return clean
    for key, (low, high) in STREAM_SETTINGS_BOUNDS.items():
        if key in raw:
            try:
                val = int(raw[key])
                clean[key] = max(low, min(high, val))
            except (TypeError, ValueError):
                _bolt_diag.exception("BOLT_PY_PY_CURL_SANITIZE_STREAM_SETTINGS_EXC_01", expected=False)
                pass
    return clean

def _load_stream_settings():
    _bolt_diag.trace("BOLT_PY_PY_CURL_LOAD_STREAM_SETTINGS_CALL_01")
    if not os.path.exists(STREAM_SETTINGS_FILE):
        return dict(DEFAULT_STREAM_SETTINGS)
    try:
        with open(STREAM_SETTINGS_FILE, "r", encoding="utf-8") as f:
            return _sanitize_stream_settings(json.load(f))
    except Exception:
        _bolt_diag.exception("BOLT_PY_PY_CURL_LOAD_STREAM_SETTINGS_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_LOAD_STREAM_SETTINGS_ERR_01")
        logger.error("Failed to load stream_settings.json; using defaults (see structured diagnostics)")
        return dict(DEFAULT_STREAM_SETTINGS)

def _save_stream_settings(settings_dict):
    _bolt_diag.trace("BOLT_PY_PY_CURL_SAVE_STREAM_SETTINGS_CALL_01")
    with open(STREAM_SETTINGS_FILE, "w", encoding="utf-8") as f:
        json.dump(settings_dict, f, indent=2)

stream_settings = _load_stream_settings()

def get_stream_config():
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_STREAM_CONFIG_CALL_01")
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
_youtube_lock = threading.RLock()
_youtube_store_instance = None
_youtube_executor = None
_youtube_restored = False
download_history = []
subtitle_syncs = {}
subtitle_sync_lock = threading.Lock()

auto_extraction_jobs = {}
auto_extraction_lock = threading.Lock()
manual_extraction_lock = threading.Lock()


# ============================================================================
# GOOGLE DRIVE AUTHENTICATION & HISTORY
# ============================================================================

def _write_token(creds):
    # Atomic replace so concurrent stream requests never read a half-written token.json.
    _bolt_diag.trace("BOLT_PY_PY_CURL_WRITE_TOKEN_CALL_01")
    tmp_path = f"{TOKEN_PATH}.{threading.get_ident()}.tmp"
    with open(tmp_path, "w") as f:
        f.write(creds.to_json())
    os.replace(tmp_path, TOKEN_PATH)

def get_credentials():
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_CREDENTIALS_CALL_01")
    creds = None
    if os.path.exists(TOKEN_PATH):
        try:
            creds = Credentials.from_authorized_user_file(TOKEN_PATH, SCOPES)
        except Exception:
            _bolt_diag.event("BOLT_DRIVE_CREDENTIAL_LOAD_FAILED", "error")
            _bolt_diag.exception("BOLT_PY_PY_CURL_GET_CREDENTIALS_EXC_01", expected=False)
            return None
    if not creds or not creds.valid:
        if creds and creds.expired and creds.refresh_token:
            try:
                _bolt_diag.event("BOLT_DRIVE_CREDENTIAL_REFRESH_STARTED", "info")
                creds.refresh(Request())
                _write_token(creds)
                _bolt_diag.event("BOLT_DRIVE_CREDENTIAL_REFRESH_COMPLETED", "info")
            except Exception:
                _bolt_diag.event("BOLT_DRIVE_CREDENTIAL_REFRESH_FAILED", "error")
                _bolt_diag.exception("BOLT_PY_PY_CURL_GET_CREDENTIALS_EXC_02", expected=False)
                return None
        else:
            _bolt_diag.event("BOLT_DRIVE_CREDENTIAL_UNAVAILABLE", "warning")
            return None
    return creds
def get_gdrive_service():
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_GDRIVE_SERVICE_CALL_01")
    creds = get_credentials()
    if not creds: return None
    return preview_guard.drive_service(build, creds)
def load_history_from_drive():
    _bolt_diag.trace("BOLT_PY_PY_CURL_LOAD_HISTORY_FROM_DRIVE_CALL_01")
    global download_history
    diag_started = _operation_start("BOLT_DRIVE_HISTORY_LOAD_STARTED")
    service = get_gdrive_service()
    if not service:
        _operation_end("BOLT_DRIVE_HISTORY_LOAD_UNAVAILABLE", diag_started, "warning")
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
        _operation_end("BOLT_DRIVE_HISTORY_LOAD_COMPLETED", diag_started, "info", item_count=len(download_history) if isinstance(download_history, list) else 0)
    except Exception as e:
        _operation_failure("BOLT_DRIVE_HISTORY_LOAD_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_LOAD_HISTORY_FROM_DRIVE_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_LOAD_HISTORY_FROM_DRIVE_ERR_01")
        logger.error("Error loading history from Drive (see structured diagnostics)")
        download_history = []
def sync_history_to_drive():
    _bolt_diag.trace("BOLT_PY_PY_CURL_SYNC_HISTORY_TO_DRIVE_CALL_01")
    global download_history
    if preview_guard.enabled():
        return  # Keep QA playback/history changes local to this runner.
    diag_started = _operation_start("BOLT_DRIVE_HISTORY_SAVE_STARTED")
    service = get_gdrive_service()
    if not service:
        _operation_end("BOLT_DRIVE_HISTORY_SAVE_UNAVAILABLE", diag_started, "warning")
        return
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
        _operation_end("BOLT_DRIVE_HISTORY_SAVE_COMPLETED", diag_started, "info", item_count=len(download_history) if isinstance(download_history, list) else 0)
    except Exception:
        _operation_failure("BOLT_DRIVE_HISTORY_SAVE_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_SYNC_HISTORY_TO_DRIVE_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_SYNC_HISTORY_TO_DRIVE_ERR_01")
        logger.error("sync_history_to_drive failed (see structured diagnostics)")
load_history_from_drive()


# ============================================================================
# SUBTITLE SYNC PERSISTENCE
# ============================================================================

def _load_subtitle_syncs_from_drive():
    """Load per-video subtitle offsets from a small Drive-backed JSON file."""
    _bolt_diag.trace("BOLT_PY_PY_CURL_LOAD_SUBTITLE_SYNCS_FROM_DRIVE_CALL_01")
    global subtitle_syncs
    diag_started = _operation_start("BOLT_DRIVE_SUBTITLE_SYNC_LOAD_STARTED")
    service = get_gdrive_service()
    if not service:
        _operation_end("BOLT_DRIVE_SUBTITLE_SYNC_LOAD_UNAVAILABLE", diag_started, "warning")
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
            _operation_end("BOLT_DRIVE_SUBTITLE_SYNC_LOAD_COMPLETED", diag_started, "info", item_count=0)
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
        _operation_end("BOLT_DRIVE_SUBTITLE_SYNC_LOAD_COMPLETED", diag_started, "info", item_count=len(subtitle_syncs))
    except Exception:
        _operation_failure("BOLT_DRIVE_SUBTITLE_SYNC_LOAD_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_LOAD_SUBTITLE_SYNCS_FROM_DRIVE_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_LOAD_SUBTITLE_SYNCS_FROM_DRIVE_ERR_01")
        logger.error("Failed to load subtitle syncs from Drive (see structured diagnostics)")
        subtitle_syncs = {}
def _save_subtitle_syncs_to_drive():
    """Persist the complete per-video subtitle offset map to Google Drive."""
    _bolt_diag.trace("BOLT_PY_PY_CURL_SAVE_SUBTITLE_SYNCS_TO_DRIVE_CALL_01")
    if preview_guard.enabled():
        return False
    diag_started = _operation_start("BOLT_DRIVE_SUBTITLE_SYNC_SAVE_STARTED")
    service = get_gdrive_service()
    if not service:
        _operation_end("BOLT_DRIVE_SUBTITLE_SYNC_SAVE_UNAVAILABLE", diag_started, "warning")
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
        _operation_end("BOLT_DRIVE_SUBTITLE_SYNC_SAVE_COMPLETED", diag_started, "info", item_count=len(subtitle_syncs))
        return True
    except Exception:
        _operation_failure("BOLT_DRIVE_SUBTITLE_SYNC_SAVE_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_SAVE_SUBTITLE_SYNCS_TO_DRIVE_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_SAVE_SUBTITLE_SYNCS_TO_DRIVE_ERR_01")
        logger.error("Failed to save subtitle syncs to Drive (see structured diagnostics)")
        return False
    finally:
        if temp_path and os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except OSError:
                _bolt_diag.exception("BOLT_PY_PY_CURL_SAVE_SUBTITLE_SYNCS_TO_DRIVE_EXC_02", expected=False)
                pass
_load_subtitle_syncs_from_drive()

if not os.path.exists(DOWNLOAD_DIR):
    try:
        os.makedirs(DOWNLOAD_DIR)
    except Exception:
        _bolt_diag.exception("BOLT_PY_PY_CURL_MODULE_EXC_01", expected=False)
        pass
# ============================================================================
# YOUTUBE / YT-DLP CONFIGURATION & FILE METADATA
# ============================================================================

def get_ydl_opts(is_download=False, resolution=None, output_dir=None, progress_hook=None):
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_YDL_OPTS_CALL_01")
    opts = {
        "quiet": True,
        "no_warnings": True,
        "cachedir": False,
        "noplaylist": True,
        "socket_timeout": 15,
        "retries": 2,
        "extractor_retries": 1,
    }
    # Use the packaged, supported runtime when installed. No remote scripts,
    # browser impersonation, or verification workarounds are configured.
    node = shutil.which("node")
    if node:
        opts["js_runtimes"] = {"node": {"path": node}}
    if os.path.exists(COOKIES_FILE):
        opts["cookiefile"] = COOKIES_FILE
    if is_download:
        opts.update({
            "format": youtube_support.format_selector(resolution),
            "merge_output_format": "mp4/mkv",
            "outtmpl": os.path.join(output_dir, "%(title).150B [%(id)s].%(ext)s"),
        })
        if resolution == youtube_support.AUDIO_ONLY:
            opts.pop("merge_output_format", None)
            opts["postprocessors"] = [{"key":"FFmpegExtractAudio","preferredcodec":"m4a","preferredquality":"0"}]
        if progress_hook:
            opts["progress_hooks"] = [progress_hook]
    return opts

def get_file_metadata(file_id):
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_FILE_METADATA_CALL_01")
    diag_started = _operation_start("BOLT_DRIVE_METADATA_LOOKUP_STARTED")
    try:
        service = get_gdrive_service()
        if not service:
            _operation_end("BOLT_DRIVE_METADATA_LOOKUP_UNAVAILABLE", diag_started, "warning")
            return {"name": "Unknown"}
        file = service.files().get(fileId=file_id, fields="name, mimeType, size, videoMediaMetadata").execute()
        _operation_end("BOLT_DRIVE_METADATA_LOOKUP_COMPLETED", diag_started, "info")
        return file
    except Exception:
        _operation_failure("BOLT_DRIVE_METADATA_LOOKUP_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_GET_FILE_METADATA_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_GET_FILE_METADATA_ERR_01")
        logger.error("get_file_metadata failed (see structured diagnostics)")
        return {"name": "Unknown"}

# ============================================================================
# AUDIO EXTRACTION ENGINE
# ============================================================================

def _format_audio_channels(stream):
    _bolt_diag.trace("BOLT_PY_PY_CURL_FORMAT_AUDIO_CHANNELS_CALL_01")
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
        _bolt_diag.exception("BOLT_PY_PY_CURL_FORMAT_AUDIO_CHANNELS_EXC_01", expected=False)
        pass
    return ""

def probe_audio_from_url(video_url, headers=None, controller=None, convert_hq=False):
    _bolt_diag.trace("BOLT_PY_PY_CURL_PROBE_AUDIO_FROM_URL_CALL_01")
    diag_started = _operation_start("BOLT_EXTRACTION_AUDIO_PROBE_STARTED")
    if not FFMPEG_AVAILABLE or not FFPROBE_AVAILABLE:
        _bolt_diag.event("BOLT_PY_PY_CURL_PROBE_AUDIO_FROM_URL_ERR_01", "error")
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
            _operation_end("BOLT_EXTRACTION_AUDIO_PROBE_FALLBACK", diag_started, "warning", exit_code=probe.returncode, attempt=1)
            _bolt_diag.event("BOLT_PY_PY_CURL_PROBE_AUDIO_FROM_URL_ERR_02", "warning")
            logger.warning("Seekable FFprobe failed; retrying with non-seekable HTTP stream (see structured diagnostics)")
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
                _operation_end("BOLT_EXTRACTION_AUDIO_PROBE_PROCESS_FAILED", diag_started, "error", exit_code=probe.returncode, attempt=2)
                _bolt_diag.event("BOLT_PY_PY_CURL_PROBE_AUDIO_FROM_URL_ERR_03", "error")
                logger.error("Audio probe failed (see structured diagnostics)")
                return [], 0.0
        probe_data = json.loads(probe.stdout or "{}")
    except subprocess.TimeoutExpired:
        _operation_failure("BOLT_EXTRACTION_AUDIO_PROBE_TIMEOUT", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_AUDIO_FROM_URL_EXC_01", expected=False)
        _bolt_diag.event("BOLT_PY_PY_CURL_PROBE_AUDIO_FROM_URL_ERR_04", "error")
        logger.error("Audio probe timed out (see structured diagnostics)")
        return [], 0.0
    except Exception:
        _operation_failure("BOLT_EXTRACTION_AUDIO_PROBE_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_AUDIO_FROM_URL_EXC_02", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_AUDIO_FROM_URL_ERR_05")
        logger.error("Audio probe failed (see structured diagnostics)")
        return [], 0.0

    audio_streams = probe_data.get("streams", [])
    if not audio_streams:
        _bolt_diag.event("BOLT_PY_PY_CURL_PROBE_AUDIO_FROM_URL_ERR_06", "warning")
        logger.warning("No audio streams found (see structured diagnostics)")
        return [], 0.0
    try:
        total_duration = float(probe_data.get("format", {}).get("duration") or 0)
    except (TypeError, ValueError):
        _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_AUDIO_FROM_URL_EXC_03", expected=False)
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
    _operation_end("BOLT_EXTRACTION_AUDIO_PROBE_COMPLETED", diag_started, "info", item_count=len(tracks))
    return tracks, total_duration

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
    _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_CALL_01")
    diag_started = _operation_start("BOLT_EXTRACTION_AUDIO_FFMPEG_STARTED")
    if not FFMPEG_AVAILABLE or not FFPROBE_AVAILABLE:
        _bolt_diag.event("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_ERR_01", "error")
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
        _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_CANCELLED_CALL_01")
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
                _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_EXC_01", expected=False)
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
            logger.info("Manual extraction track")
            process = None
            final_return_code = 1
            final_diagnostic = ""
            for attempt_no, cmd in enumerate(cmd_attempts, 1):
                try:
                    if attempt_no > 1:
                        _operation_end("BOLT_EXTRACTION_AUDIO_FFMPEG_RETRY", diag_started, "warning", attempt=attempt_no)
                        _bolt_diag.event("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_ERR_02", "warning")
                        logger.warning("Retrying FFmpeg track (see structured diagnostics)")
                        try:
                            if os.path.exists(audio_path):
                                os.remove(audio_path)
                        except OSError:
                            _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_EXC_02", expected=False)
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
                                    _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_EXC_03", expected=False)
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
                                            _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_EXC_04", expected=False)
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
                                    _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_EXC_05", expected=False)
                                    process.kill(); process.wait(timeout=5)
                                _operation_end("BOLT_EXTRACTION_AUDIO_FFMPEG_TIMEOUT", diag_started, "error", attempt=attempt_no)
                                raise RuntimeError(f"Audio extraction timed out on track {pos+1}")
                    finally:
                        selector.close()
                    final_return_code = process.wait(timeout=10)
                    stderr_capture.seek(0)
                    final_diagnostic = stderr_capture.read().decode("utf-8", errors="replace")[-12000:].strip()
                    stderr_capture.close()
                    if final_return_code == 0 and os.path.exists(audio_path) and os.path.getsize(audio_path) > 0:
                        break
                    _operation_end("BOLT_EXTRACTION_AUDIO_FFMPEG_PROCESS_FAILED", diag_started, "error", attempt=attempt_no, exit_code=final_return_code)
                    _bolt_diag.event("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_ERR_03", "error")
                    logger.error("ffmpeg failed for track (see structured diagnostics)")
                except Exception as exc:
                    _operation_failure("BOLT_EXTRACTION_AUDIO_FFMPEG_FAILED", diag_started, attempt=attempt_no)
                    _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_EXC_06", expected=False)
                    final_return_code = 1
                    final_diagnostic = str(exc)
                    _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_ERR_04")
                    logger.error("FFmpeg attempt (see structured diagnostics)")
                finally:
                    if controller:
                        controller.process = None
                    try:
                        if 'stderr_capture' in locals() and stderr_capture:
                            stderr_capture.close()
                    except Exception:
                        _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_EXC_07", expected=False)
                        pass
            if final_return_code != 0:
                try:
                    if os.path.exists(audio_path):
                        os.remove(audio_path)
                except OSError:
                    _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_EXC_08", expected=False)
                    pass
                continue
            if os.path.exists(audio_path) and os.path.getsize(audio_path) > 0:
                extracted_files.append(audio_path)
                completed_estimated += max(int(total_duration * estimated_bitrate / 8), 1)
            else:
                _bolt_diag.event("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_ERR_05", "error")
                logger.error("ffmpeg reported success but output is missing (see structured diagnostics)")
        missed_tracks = max(0, total_tracks - len(extracted_files))
        _operation_end("BOLT_EXTRACTION_AUDIO_FFMPEG_PARTIAL" if missed_tracks
                       else "BOLT_EXTRACTION_AUDIO_FFMPEG_COMPLETED", diag_started,
                       "warning" if missed_tracks else "info",
                       item_count=len(extracted_files), failed_count=missed_tracks)
        return extracted_files
    except Exception:
        _operation_failure("BOLT_EXTRACTION_AUDIO_FFMPEG_JOB_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_EXC_09", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_AUDIO_FROM_URL_ERR_06")
        logger.error("Stream Extraction Error (see structured diagnostics)")
        return []

# ============================================================================
# AUDIO EXTRACTION TASK & DRIVE UPLOAD
# ============================================================================

def extraction_task(download_id, file_id, filename, socketio, convert_hq=False, allow_select=True):
    _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACTION_TASK_CALL_01")
    diag_started = _operation_start("BOLT_EXTRACTION_AUDIO_JOB_STARTED")
    logger.info("extraction_task started: download_id")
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
    def emit_error(message):
        _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACTION_TASK_EMIT_ERROR_CALL_01")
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
            _operation_end("BOLT_EXTRACTION_AUDIO_DRIVE_UNAVAILABLE", diag_started, "warning")
            emit_error("Google Drive authentication/service unavailable")
            return
        try:
            file_meta = service.files().get(fileId=file_id, fields="parents,name").execute()
            parents = file_meta.get("parents") or []
            folder_id = parents[0] if parents else None
        except Exception as e:
            _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACTION_TASK_EXC_01", expected=False)
            _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACTION_TASK_ERR_01")
            logger.error("extraction_task: failed to get parent (see structured diagnostics)")
            _operation_end("BOLT_EXTRACTION_AUDIO_SOURCE_LOOKUP_FAILED", diag_started, "warning")
            emit_error(f"Unable to read source file: {e}")
            return
        if not folder_id:
            _operation_end("BOLT_EXTRACTION_AUDIO_PARENT_MISSING", diag_started, "warning")
            emit_error("Parent folder not found")
            return
        if controller.is_cancelled:
            return
        creds = get_credentials()
        if not creds:
            _operation_end("BOLT_EXTRACTION_AUDIO_AUTH_UNAVAILABLE", diag_started, "warning")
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
            _operation_end("BOLT_EXTRACTION_AUDIO_NO_AUDIO_STREAMS", diag_started, "warning")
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
                    _operation_end("BOLT_EXTRACTION_AUDIO_SELECTION_TIMEOUT", diag_started, "warning")
                    emit_error("Audio track selection timed out.")
                    return
                controller.selection_event.wait(timeout=1.0)

            if controller.is_cancelled:
                return

            chosen_indices = controller.selected_audio_indices or set()
            selected_tracks = [t for t in tracks if t["index"] in chosen_indices]
            if not selected_tracks:
                _operation_end("BOLT_EXTRACTION_AUDIO_NO_SELECTION", diag_started, "warning")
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
                _operation_end("BOLT_EXTRACTION_AUDIO_AUTH_UNAVAILABLE", diag_started, "warning")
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

        _operation_end("BOLT_EXTRACTION_AUDIO_PROCESS_STARTED", diag_started, "info", item_count=len(selected_tracks))
        logger.info("Starting direct Drive stream extraction")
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
            _operation_end("BOLT_EXTRACTION_AUDIO_NO_OUTPUT", diag_started, "warning")
            emit_error("No audio track could be extracted from this video. Check curl_bp.log for the FFmpeg diagnostic.")
            return
        successful_uploads = 0
        extracted_langs = []
        for i, audio_path in enumerate(extracted_paths):
            if controller.is_cancelled:
                return
            if not os.path.exists(audio_path) or os.path.getsize(audio_path) <= 0:
                _bolt_diag.event("BOLT_PY_PY_CURL_EXTRACTION_TASK_ERR_02", "warning")
                logger.warning("Skipping missing/empty output (see structured diagnostics)")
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
                _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACTION_TASK_UPLOAD_CALLBACK_CALL_01")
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
            _operation_end("BOLT_EXTRACTION_AUDIO_NO_UPLOADS", diag_started, "warning")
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
        missed_uploads = max(0, len(selected_tracks) - successful_uploads)
        _operation_end("BOLT_EXTRACTION_AUDIO_JOB_PARTIAL" if missed_uploads
                       else "BOLT_EXTRACTION_AUDIO_JOB_COMPLETED", diag_started,
                       "warning" if missed_uploads else "info",
                       item_count=successful_uploads, failed_count=missed_uploads)
        logger.info("extraction_task completed successfully")
    except Exception as e:
        _operation_failure("BOLT_EXTRACTION_AUDIO_JOB_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACTION_TASK_EXC_02", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACTION_TASK_ERR_03")
        logger.error("extraction_task failed (see structured diagnostics)")
        emit_error(e)
    finally:
        if controller.is_cancelled:
            _operation_end("BOLT_EXTRACTION_AUDIO_JOB_CANCELLED", diag_started)
        try:
            extraction_output_dir = locals().get("extraction_output_dir")
            if extraction_output_dir and os.path.isdir(extraction_output_dir):
                shutil.rmtree(extraction_output_dir, ignore_errors=True)
        except Exception:
            _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACTION_TASK_EXC_03", expected=False)
            _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACTION_TASK_ERR_04")
            logger.error("Extraction output cleanup failed (see structured diagnostics)")
        active_downloads.pop(download_id, None)

# ============================================================================
# FILE UPLOAD, DELETE & FORMAT HELPERS
# ============================================================================

def format_bytes_val(size):
    _bolt_diag.trace("BOLT_PY_PY_CURL_FORMAT_BYTES_VAL_CALL_01")
    if not size: return "0 B"
    power = 2**10
    n = 0
    power_labels = {0 : '', 1: 'K', 2: 'M', 3: 'G', 4: 'T'}
    while size > power:
        size /= power
        n += 1
    return f"{size:.2f} {power_labels[n]}B"
def upload_file_to_drive(filepath, filename, download_id, progress_callback=None, parent_id=None, force_new_folder=False):
    _bolt_diag.trace("BOLT_PY_PY_CURL_UPLOAD_FILE_TO_DRIVE_CALL_01")
    diag_started = _operation_start("BOLT_TRANSFER_UPLOAD_STARTED")
    transferred = 0
    upload_total = 0
    service = get_gdrive_service()
    if not service:
        _operation_end("BOLT_TRANSFER_UPLOAD_UNAVAILABLE", diag_started, "error")
        _bolt_diag.event("BOLT_PY_PY_CURL_UPLOAD_FILE_TO_DRIVE_ERR_01", "error")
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
        try:
            upload_total = media.size()
        except (AttributeError, OSError, TypeError):
            pass
        drive_req = service.files().create(body=file_metadata, media_body=media, fields='id, name, size, mimeType, webViewLink')
        response = None
        while response is None:
            if download_id in active_downloads and active_downloads[download_id].is_cancelled:
                _operation_end("BOLT_TRANSFER_UPLOAD_CANCELLED", diag_started, "info", bytes_transferred=transferred, total_bytes=upload_total)
                logger.info("upload_file_to_drive: cancelled during upload")
                return None
            status, response = drive_req.next_chunk()
            if status:
                transferred = getattr(status, "resumable_progress", transferred)
            if status and progress_callback:
                progress_callback(status)
        try:
            service.permissions().create(fileId=response.get('id'), body={'type': 'anyone', 'role': 'reader'}).execute()
        except:
            _operation_end("BOLT_DRIVE_UPLOAD_PERMISSION_FAILED", diag_started, "warning")
            _bolt_diag.exception("BOLT_PY_PY_CURL_UPLOAD_FILE_TO_DRIVE_EXC_01", expected=False)
            pass
        response['folder_id'] = parent_id
        logger.info("upload_file_to_drive: uploaded")
        _operation_end("BOLT_TRANSFER_UPLOAD_COMPLETED", diag_started, "info", bytes_transferred=upload_total, total_bytes=upload_total)
        return response
    except Exception as e:
        _operation_failure("BOLT_TRANSFER_UPLOAD_FAILED", diag_started, bytes_transferred=transferred, total_bytes=upload_total)
        _bolt_diag.exception("BOLT_PY_PY_CURL_UPLOAD_FILE_TO_DRIVE_EXC_02", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_UPLOAD_FILE_TO_DRIVE_ERR_02")
        logger.error("upload_file_to_drive failed (see structured diagnostics)")
        return None
def delete_drive_file(file_id):
    _bolt_diag.trace("BOLT_PY_PY_CURL_DELETE_DRIVE_FILE_CALL_01")
    service = get_gdrive_service()
    if not service:
        _bolt_diag.event("BOLT_PY_PY_CURL_DELETE_DRIVE_FILE_ERR_01", "error")
        logger.error("delete_drive_file: service unavailable (see structured diagnostics)")
        return False
    try:
        service.files().delete(fileId=file_id).execute()
        logger.info("delete_drive_file: deleted")
        return True
    except Exception:
        _bolt_diag.exception("BOLT_PY_PY_CURL_DELETE_DRIVE_FILE_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_DELETE_DRIVE_FILE_ERR_02")
        logger.error("delete_drive_file failed (see structured diagnostics)")
        return False

# ============================================================================
# SUBTITLE / URL / FILENAME HELPERS
# ============================================================================

def srt_to_vtt(srt_content):
    _bolt_diag.trace("BOLT_PY_PY_CURL_SRT_TO_VTT_CALL_01")
    try:
        text = srt_content.decode('utf-8', errors='ignore').replace('\r\n', '\n')
        text = re.sub(r'(\d{2}:\d{2}:\d{2}),(\d{3})', r'\1.\2', text)
        return "WEBVTT\n\n" + text
    except:
        _bolt_diag.exception("BOLT_PY_PY_CURL_SRT_TO_VTT_EXC_01", expected=False)
        return "WEBVTT\n\n"
def extract_gdrive_id(url):
    _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_GDRIVE_ID_CALL_01")
    patterns = [r'/file/d/([^/]+)', r'id=([^&]+)', r'/open\?id=([^&]+)']
    for p in patterns:
        match = re.search(p, url)
        if match: return match.group(1)
    return None
def extract_filename_from_headers(response_headers):
    _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_FILENAME_FROM_HEADERS_CALL_01")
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
        _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_FILENAME_FROM_HEADERS_EXC_01", expected=False)
        pass
    return None
def extract_filename_from_url(url):
    _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_FILENAME_FROM_URL_CALL_01")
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
        _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_FILENAME_FROM_URL_EXC_01", expected=False)
        return 'download_file'
def get_smart_filename(url, response_headers=None, custom=None):
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_SMART_FILENAME_CALL_01")
    if custom and custom.strip():
        return custom.strip()
    if response_headers:
        name = extract_filename_from_headers(response_headers)
        if name: return name
    name = extract_filename_from_url(url)
    if name != 'download_file': return name
    return f"download_{datetime.now().strftime('%Y%m%d_%H%M%S')}"
def format_speed(speed):
    _bolt_diag.trace("BOLT_PY_PY_CURL_FORMAT_SPEED_CALL_01")
    if isinstance(speed, str): return speed
    if speed < 1024: return f"{speed:.1f} B/s"
    elif speed < 1024**2: return f"{speed/1024:.1f} KB/s"
    else: return f"{speed/1024**2:.1f} MB/s"
def format_time(seconds):
    _bolt_diag.trace("BOLT_PY_PY_CURL_FORMAT_TIME_CALL_01")
    if not seconds or seconds < 0: return "--"
    try:
        m, s = divmod(int(seconds), 60)
        h, m = divmod(m, 60)
        if h > 0: return f"{h:02d}:{m:02d}:{s:02d}"
        return f"{m:02d}:{s:02d}"
    except:
        _bolt_diag.exception("BOLT_PY_PY_CURL_FORMAT_TIME_EXC_01", expected=False)
        return "--"
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LOCKED_FOLDERS_FILE = os.path.join(BASE_DIR, "locked_folders.json")


# ============================================================================
# LOCKED FOLDER STORAGE
# ============================================================================

def get_locked_folders():
    """Return list of locked folder IDs from server storage."""
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_LOCKED_FOLDERS_CALL_01")
    if not os.path.exists(LOCKED_FOLDERS_FILE):
        return []
    try:
        with open(LOCKED_FOLDERS_FILE, 'r') as f:
            return json.load(f)
    except Exception:
        _bolt_diag.exception("BOLT_PY_PY_CURL_GET_LOCKED_FOLDERS_EXC_01", expected=False)
        return []
def save_locked_folders(lst):
    """Save locked folder IDs to server storage."""
    _bolt_diag.trace("BOLT_PY_PY_CURL_SAVE_LOCKED_FOLDERS_CALL_01")
    with open(LOCKED_FOLDERS_FILE, 'w') as f:
        json.dump(lst, f, indent=2)
# ============================================================================
# PAGE VIEWS & HEALTH CHECK
# ============================================================================

@curl_bp.route("/", methods=["GET"])

def index():
    _bolt_diag.trace("BOLT_PY_PY_CURL_INDEX_CALL_01")
    logger.info(f"GET / - active_view='dashboard'")
    return render_template('curl.html', active_view='dashboard')
@curl_bp.route("/direct", methods=["GET"])
def direct_view():
    _bolt_diag.trace("BOLT_PY_PY_CURL_DIRECT_VIEW_CALL_01")
    logger.info("GET /direct")
    return render_template('curl.html', active_view='direct')
@curl_bp.route("/drive", methods=["GET"])
def drive_view():
    _bolt_diag.trace("BOLT_PY_PY_CURL_DRIVE_VIEW_CALL_01")
    logger.info("GET /drive")
    return render_template('curl.html', active_view='drive')
@curl_bp.route("/youtube", methods=["GET"])
def youtube_view():
    _bolt_diag.trace("BOLT_PY_PY_CURL_YOUTUBE_VIEW_CALL_01")
    logger.info("GET /youtube")
    return render_template('curl.html', active_view='youtube')
@curl_bp.route("/torrent", methods=["GET"])
def torrent_view():
    _bolt_diag.trace("BOLT_PY_PY_CURL_TORRENT_VIEW_CALL_01")
    logger.info("GET /torrent")
    return render_template('curl.html', active_view='torrent')
@curl_bp.route("/healthz", methods=["GET"])
def healthz():
    _bolt_diag.trace("BOLT_PY_PY_CURL_HEALTHZ_CALL_01")
    logger.debug("healthz called")
    return jsonify({"status": "ok"}), 200
# ============================================================================
# YOUTUBE ROUTES & BACKGROUND DOWNLOAD
# ============================================================================

@curl_bp.route('/youtube/fetch_info', methods=['POST'])
def fetch_info():
    _bolt_diag.trace("BOLT_PY_PY_CURL_FETCH_INFO_CALL_01")
    started = _operation_start("BOLT_TRANSFER_YOUTUBE_METADATA_STARTED")
    data = request.get_json(silent=True) or {}
    try:
        url = youtube_support.normalize_youtube_url(data.get("url"))
    except (ValueError, TypeError, AttributeError):
        _operation_end("BOLT_TRANSFER_YOUTUBE_METADATA_INVALID_URL", started, "warning")
        return jsonify(success=False, error="Enter a valid single YouTube video URL.", error_code="invalid_url")
    try:
        with yt_dlp.YoutubeDL(get_ydl_opts()) as ydl:
            info = ydl.extract_info(url, download=False)
        if not info or info.get("_type") == "playlist" or info.get("is_live"):
            _operation_end("BOLT_TRANSFER_YOUTUBE_METADATA_UNAVAILABLE", started, "warning")
            return jsonify(success=False, error="Only completed, single videos are supported.", error_code="unsupported_video")
        formats = youtube_support.available_formats(info)
        duration = info.get("duration") or 0
        _operation_end("BOLT_TRANSFER_YOUTUBE_METADATA_COMPLETED", started, item_count=len(formats))
        if not formats:
            return jsonify(success=False, error="No playable video formats with audio were returned by YouTube.", error_code="format_unavailable")
        return jsonify(success=True, title=info.get("title") or "Video",
                       thumbnail=info.get("thumbnail"), duration=time.strftime("%H:%M:%S", time.gmtime(duration)),
                       formats=formats)
    except Exception as e:
        _operation_failure("BOLT_TRANSFER_YOUTUBE_METADATA_FAILED", started)
        code, message = youtube_support.public_error(e)
        return jsonify(success=False, error=message, error_code=code)


class YoutubeTransferCancelled(Exception):
    pass


def _youtube_store():
    global _youtube_store_instance
    with _youtube_lock:
        if _youtube_store_instance is None:
            _youtube_store_instance = youtube_queue.YoutubeJobStore(
                os.environ.get("BOLT_YOUTUBE_QUEUE_PATH", os.path.join("data", "youtube", "jobs.sqlite3")))
        return _youtube_store_instance


def _youtube_status(controller, speed):
    payload = {"download_id": controller.download_id, "filename": "YouTube video",
               "mode": "youtube", "phase": "downloading", "percentage": 0,
               "speed": speed, "eta": "--", "downloaded": 0, "total_size": 0}
    controller.last_status = payload
    if socketio_instance:
        socketio_instance.emit("download_progress", payload)


def _youtube_controller(download_id, url, res, paused=False):
    c = DownloadController(download_id, url, mode="youtube")
    c.youtube_resolution = res
    c.youtube_future = None
    c.is_paused = paused
    return c


def _restore_youtube_queue():
    global _youtube_restored
    # No automatic replay across restarts. Pre-upload jobs can be explicitly
    # resumed; uploading jobs are recorded separately for Drive review.
    with _youtube_lock:
        if _youtube_restored:
            return
        for job in _youtube_store().recover():
            try:
                url = youtube_support.normalize_youtube_url(job["url"])
                res = youtube_support.validate_quality(job["quality"])
            except (ValueError, TypeError):
                _youtube_store().set_state(job["id"], "failed")
                continue
            c = _youtube_controller(job["id"], url, res, paused=True)
            active_downloads[job["id"]] = c
            _youtube_status(c, "Interrupted - resume to restart")
        _youtube_restored = True


def _submit_youtube_controller(controller):
    global _youtube_executor
    with _youtube_lock:
        if controller.is_cancelled or controller.youtube_future is not None:
            return
        if _youtube_executor is None:
            _youtube_executor = youtube_queue.DownloadPool(max_workers=youtube_queue.worker_limit())
        _youtube_store().set_state(controller.download_id, "queued")
        _youtube_status(controller, "Queued")
        controller.youtube_future = _youtube_executor.submit(_youtube_task(controller))


def _pause_youtube_controller(controller):
    with _youtube_lock:
        controller.is_paused = True
        future = controller.youtube_future
        if future is not None and future.cancel():
            controller.youtube_future = None
            _youtube_store().set_state(controller.download_id, "paused")
            _youtube_status(controller, "Paused (in queue)")


def _resume_youtube_controller(controller):
    with _youtube_lock:
        if controller.is_cancelled:
            return
        controller.is_paused = False
        if controller.youtube_future is None:
            _submit_youtube_controller(controller)


def _cancel_youtube_controller(controller):
    with _youtube_lock:
        controller.is_cancelled = True
        controller.is_paused = False
        future = controller.youtube_future
        if future is None or future.cancel():
            _youtube_store().set_state(controller.download_id, "cancelled")
            active_downloads.pop(controller.download_id, None)


@curl_bp.route("/youtube/queue", methods=["GET"])
def youtube_queue_status():
    # Public status contains no source URLs or auth material.
    if preview_guard.enabled():
        return jsonify(success=True, jobs=[], concurrency=youtube_queue.worker_limit())
    try:
        return jsonify(success=True, jobs=_youtube_store().public_snapshot(), concurrency=youtube_queue.worker_limit())
    except Exception:
        _bolt_diag.exception("BOLT_YOUTUBE_QUEUE_READ_FAILED", expected=False)
        return jsonify(success=False, error="YouTube queue unavailable."), 503


@curl_bp.route('/youtube/download_and_upload', methods=['POST'])
def youtube_download_task():
    _bolt_diag.trace("BOLT_PY_PY_CURL_YOUTUBE_DOWNLOAD_TASK_CALL_01")
    data = request.get_json(silent=True) or {}
    try:
        url = youtube_support.normalize_youtube_url(data.get("url"))
        res = youtube_support.validate_quality(data.get("resolution"))
    except (ValueError, TypeError, AttributeError):
        return jsonify(success=False, error="Invalid YouTube URL or resolution.")
    download_id = "yt_" + uuid.uuid4().hex
    with _youtube_lock:
        try:
            _youtube_store().add(download_id, url, res)
        except youtube_queue.QueueFull:
            return jsonify(success=False, error="YouTube queue is full.", error_code="queue_full")
        except Exception:
            _bolt_diag.exception("BOLT_YOUTUBE_QUEUE_CREATE_FAILED", expected=False)
            return jsonify(success=False, error="YouTube queue unavailable.", error_code="queue_unavailable")
        controller = _youtube_controller(download_id, url, res)
        active_downloads[download_id] = controller
        try:
            _submit_youtube_controller(controller)
        except Exception:
            active_downloads.pop(download_id, None)
            try:
                _youtube_store().set_state(download_id, "failed")
            except Exception:
                _bolt_diag.exception("BOLT_YOUTUBE_QUEUE_STATE_WRITE_FAILED", expected=False)
            _bolt_diag.exception("BOLT_YOUTUBE_QUEUE_SUBMIT_FAILED", expected=False)
            return jsonify(success=False, error="Could not start YouTube job.", error_code="queue_unavailable")
    return jsonify(success=True, download_id=download_id)


def _youtube_task(controller):
    download_id, url, res = controller.download_id, controller.url, controller.youtube_resolution

    def notify_progress(phase, filename, percentage=0, speed="Starting", eta="--", downloaded=0, total_size=0):
        payload = {
            "download_id": download_id, "filename": filename, "mode": "youtube", "phase": phase,
            "percentage": max(0, min(100, percentage)), "speed": speed, "eta": eta,
            "downloaded": downloaded, "total_size": total_size
        }
        controller.last_status = payload
        if socketio_instance:
            socketio_instance.emit("download_progress", payload)

    def wait_for_resume():
        while controller.is_paused and not controller.is_cancelled:
            time.sleep(0.2)
        if controller.is_cancelled:
            raise YoutubeTransferCancelled()

    def task():
        keep_paused = False
        outcome = "failed"
        upload_started = False
        diag_started = _operation_start("BOLT_TRANSFER_YOUTUBE_DOWNLOAD_STARTED")
        job_dir = None
        filename = "YouTube video"
        last_emit = 0.0

        def progress_hook(status):
            nonlocal filename, last_emit
            wait_for_resume()
            info = status.get("info_dict") or {}
            filename = info.get("title") or filename
            now = time.monotonic()
            if status.get("status") == "finished":
                notify_progress("downloading", filename, percentage=100, speed="Processing media")
            elif status.get("status") == "downloading" and now - last_emit >= 0.5:
                size = status.get("total_bytes") or status.get("total_bytes_estimate") or 0
                received = status.get("downloaded_bytes") or 0
                speed = status.get("speed") or 0
                eta = status.get("eta")
                notify_progress("downloading", filename,
                                percentage=received * 100.0 / size if size else 0,
                                speed=format_speed(speed) if speed else "Downloading",
                                eta=format_time(eta) if eta is not None else "--",
                                downloaded=received, total_size=size)
                last_emit = now

        try:
            with _youtube_lock:
                if controller.is_cancelled:
                    raise YoutubeTransferCancelled()
                if controller.is_paused:
                    _youtube_store().set_state(download_id, "paused")
                    controller.youtube_future = None
                    keep_paused = True
                    notify_progress("downloading", "YouTube video", speed="Paused (in queue)")
                    return
                _youtube_store().set_state(download_id, "running")
            notify_progress("downloading", "YouTube video", speed="Fetching video")
            wait_for_resume()
            job_dir = tempfile.mkdtemp(prefix="youtube_", dir=DOWNLOAD_DIR)
            ydl_opts = get_ydl_opts(is_download=True, resolution=res, output_dir=job_dir, progress_hook=progress_hook)
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(url, download=True)
            wait_for_resume()
            filepath = youtube_support.final_media_file(job_dir, info, audio_only=(res == youtube_support.AUDIO_ONLY))
            filename = os.path.basename(filepath)
            controller.final_filename = filename
            total_size = os.path.getsize(filepath)
            if total_size <= 0:
                raise RuntimeError("Empty video output")
            _operation_end("BOLT_TRANSFER_YOUTUBE_DOWNLOAD_COMPLETED", diag_started, bytes_transferred=total_size, total_bytes=total_size)
            # Durable write BEFORE upload. A restarted upload must be reviewed rather
            # than automatically duplicated into the production Drive library.
            _youtube_store().set_state(download_id, "uploading")
            upload_started = True
            outcome = "upload_interrupted"
            notify_progress("uploading", filename, speed="Starting upload", total_size=total_size)
            upload_start_time = time.monotonic()
            last_upload_emit = 0

            def upload_callback(status):
                nonlocal last_upload_emit
                wait_for_resume()
                now = time.monotonic()
                if now - last_upload_emit >= 0.5:
                    progress_bytes = int(status.progress() * total_size)
                    speed = progress_bytes / max(now - upload_start_time, 0.1)
                    notify_progress("uploading", filename,
                                    percentage=status.progress() * 100,
                                    speed=format_speed(speed),
                                    eta=format_time((total_size - progress_bytes) / speed if speed > 0 else 0),
                                    downloaded=progress_bytes, total_size=total_size)
                    last_upload_emit = now

            drive_file = upload_file_to_drive(filepath, filename, download_id, progress_callback=upload_callback)
            if not drive_file:
                if controller.is_cancelled:
                    raise YoutubeTransferCancelled()
                _operation_end("BOLT_TRANSFER_YOUTUBE_UPLOAD_FAILED", diag_started, "error")
                if socketio_instance:
                    socketio_instance.emit("download_error", {"download_id": download_id, "error": "Google Drive upload failed."})
                return
            global download_history
            download_history.append({
                "name": filename, "size": total_size, "date": datetime.now().strftime("%Y-%m-%d %H:%M"),
                "gdrive_id": drive_file.get("id"), "gdrive_link": drive_file.get("webViewLink"),
                "folder_id": drive_file.get("folder_id"), "is_folder": False, "storage": "drive",
                "has_audio": False, "audio_langs": []
            })
            sync_history_to_drive()
            if socketio_instance:
                socketio_instance.emit("library_update")
                socketio_instance.emit("download_complete", {"download_id": download_id, "filename": filename})
            outcome = "completed"
            _operation_end("BOLT_TRANSFER_YOUTUBE_JOB_COMPLETED", diag_started, bytes_transferred=total_size)
        except Exception as e:
            if controller.is_cancelled or isinstance(e, YoutubeTransferCancelled):
                outcome = "upload_interrupted" if upload_started else "cancelled"
                _operation_end("BOLT_TRANSFER_YOUTUBE_DOWNLOAD_CANCELLED", diag_started)
            else:
                _operation_failure("BOLT_TRANSFER_YOUTUBE_JOB_FAILED", diag_started)
                code, message = youtube_support.public_error(e)
                if socketio_instance:
                    socketio_instance.emit("download_error", {"download_id": download_id, "error": message, "error_code": code})
        finally:
            if not keep_paused:
                with _youtube_lock:
                    try:
                        _youtube_store().set_state(download_id, outcome)
                    except Exception:
                        _bolt_diag.exception("BOLT_YOUTUBE_QUEUE_STATE_WRITE_FAILED", expected=False)
                    active_downloads.pop(download_id, None)
            if job_dir:
                shutil.rmtree(job_dir, ignore_errors=True)

    return task


@curl_bp.route("/detect_filename", methods=["POST"])

# ============================================================================
# FILE NAMING, DRIVE FOLDER & LIBRARY ROUTES
# ============================================================================

def detect_filename_route():
    _bolt_diag.trace("BOLT_PY_PY_CURL_DETECT_FILENAME_ROUTE_CALL_01")
    data = request.get_json()
    url = data.get('url', '')
    logger.info("detect_filename called with")
    try:
        if not url:
            _bolt_diag.event("BOLT_PY_PY_CURL_DETECT_FILENAME_ROUTE_ERR_01", "warning")
            logger.warning("detect_filename received empty url")
            _bolt_diag.event("BOLT_PY_PY_CURL_DETECT_FILENAME_ROUTE_RESPONSE_01", "warning")
            return jsonify({'success': False})
        if url.lower().startswith('magnet:'):
            logger.info("detect_filename: magnet URL detected")
            return jsonify({'success': True, 'filename': 'Torrent Download'})
        gid = extract_gdrive_id(url)
        if gid:
            meta = get_file_metadata(gid)
            name = meta.get('name')
            if name and name != "Unknown":
                logger.info("detect_filename: extracted from Drive")
                return jsonify({'success': True, 'filename': name})
        head = requests.head(url, timeout=5, allow_redirects=True)
        name = extract_filename_from_headers(head.headers)
        if not name:
            name = extract_filename_from_url(url)
        logger.info("detect_filename: final filename")
        return jsonify({'success': True, 'filename': name})
    except Exception as e:
        _bolt_diag.exception("BOLT_PY_PY_CURL_DETECT_FILENAME_ROUTE_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_DETECT_FILENAME_ROUTE_ERR_02")
        logger.error("detect_filename failed unexpectedly (see structured diagnostics)")
        _bolt_diag.event("BOLT_PY_PY_CURL_DETECT_FILENAME_ROUTE_RESPONSE_02", "warning")
        return jsonify({'success': False, 'error': str(e)})
def get_or_create_downloads_folder():
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_OR_CREATE_DOWNLOADS_FOLDER_CALL_01")
    service = get_gdrive_service()
    if not service: return None
    try:
        query = f"name='{DOWNLOADS_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false"
        results = service.files().list(q=query, fields="files(id)").execute()
        files = results.get('files', [])
        if files:
            return files[0]['id']
        else:
            if preview_guard.enabled():
                return None
            folder_metadata = {
                'name': DOWNLOADS_FOLDER_NAME,
                'mimeType': 'application/vnd.google-apps.folder'
            }
            folder = service.files().create(body=folder_metadata, fields='id').execute()
            logger.info("Created downloads folder")
            return folder.get('id')
    except Exception as e:
        _bolt_diag.exception("BOLT_PY_PY_CURL_GET_OR_CREATE_DOWNLOADS_FOLDER_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_GET_OR_CREATE_DOWNLOADS_FOLDER_ERR_01")
        logger.error("Error managing downloads folder (see structured diagnostics)")
        return None
def update_audio_tags_in_history(video_file_id, audio_langs_list):
    _bolt_diag.trace("BOLT_PY_PY_CURL_UPDATE_AUDIO_TAGS_IN_HISTORY_CALL_01")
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
    _bolt_diag.trace("BOLT_PY_PY_CURL_LIST_FILES_ROUTE_CALL_01")
    global download_history
    diag_started = _operation_start("BOLT_DRIVE_LIBRARY_LIST_STARTED")
    page = request.args.get('page', 1, type=int)
    sort_order = request.args.get('sort', 'default')
    is_locked_param = request.args.get('locked', 'true').lower() == 'true'
    items_per_page = 5
    load_history_from_drive()
    service = get_gdrive_service()
    if not service:
        _operation_end("BOLT_DRIVE_LIBRARY_LIST_UNAVAILABLE", diag_started, "warning")
        _bolt_diag.event("BOLT_PY_PY_CURL_LIST_FILES_ROUTE_ERR_01", "error")
        logger.error("list_files: service unavailable")
        return jsonify({'success': False, 'files': [], 'total_pages': 0, 'error': 'Drive library unavailable'}), 503
    root_folder_id = get_or_create_downloads_folder()
    if not root_folder_id:
        _operation_end("BOLT_DRIVE_LIBRARY_ROOT_MISSING", diag_started, "warning")
        _bolt_diag.event("BOLT_PY_PY_CURL_LIST_FILES_ROUTE_ERR_02", "error")
        logger.error("list_files: root folder not found")
        return jsonify({'success': False, 'files': [], 'total_pages': 0, 'error': 'Drive library unavailable'}), 503
    locked_folders = get_locked_folders() if is_locked_param else []
    api_pages = 0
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
                api_pages += 1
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
        _operation_failure("BOLT_DRIVE_LIBRARY_LIST_FAILED", diag_started, page_count=api_pages)
        _bolt_diag.exception("BOLT_PY_PY_CURL_LIST_FILES_ROUTE_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_LIST_FILES_ROUTE_ERR_03")
        logger.error("list_files API error (see structured diagnostics)")
        return jsonify({'success': False, 'files': [], 'total_pages': 0, 'error': 'Drive library unavailable'}), 503
    def natural_sort_key(value):
        """Sort names alphabetically while keeping numbered seasons/episodes in numeric order.

        Examples: Episode 2 < Episode 10 and Season 2 < Season 10.
        Case and leading/trailing whitespace do not affect ordering.
        """
        _bolt_diag.trace("BOLT_PY_PY_CURL_LIST_FILES_ROUTE_NATURAL_SORT_KEY_CALL_01")
        text = str(value or '').strip().casefold()
        return [(1, int(part)) if part.isdigit() else (0, part) for part in re.split(r'(\d+)', text) if part]
    def library_name_sort_key(node):
        _bolt_diag.trace("BOLT_PY_PY_CURL_LIST_FILES_ROUTE_LIBRARY_NAME_SORT_KEY_CALL_01")
        return (0 if node.get('is_folder', False) else 1, natural_sort_key(node.get('name', '')))
    def library_child_sort_key(node):
        _bolt_diag.trace("BOLT_PY_PY_CURL_LIST_FILES_ROUTE_LIBRARY_CHILD_SORT_KEY_CALL_01")
        if node.get('is_folder', False):
            return (0, natural_sort_key(node.get('name', '')))
        return (1, -int(node.get('size', 0) or 0), natural_sort_key(node.get('name', '')))
    def build_tree(item_id, processed=None):
        _bolt_diag.trace("BOLT_PY_PY_CURL_LIST_FILES_ROUTE_BUILD_TREE_CALL_01")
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
    _operation_end("BOLT_DRIVE_LIBRARY_LIST_COMPLETED", diag_started, "info", item_count=len(visible_files), page_count=api_pages)
    logger.info(f"list_files: fetched all items={len(visible_files)}, pages={total_pages}")
    return jsonify({
        'success': True,
        'files': visible_files,
        'page': 1,
        'total_pages': total_pages,
        'items_per_page': items_per_page
    })
def add_to_history(file_res):
    _bolt_diag.trace("BOLT_PY_PY_CURL_ADD_TO_HISTORY_CALL_01")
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
    _bolt_diag.trace("BOLT_PY_PY_CURL_DELETE_FILE_ROUTE_CALL_01")
    data = request.get_json()
    file_id = data.get('file_id')
    global download_history
    if not file_id:
        _bolt_diag.event("BOLT_PY_PY_CURL_DELETE_FILE_ROUTE_ERR_01", "warning")
        logger.warning("delete_file: no file_id provided")
        _bolt_diag.event("BOLT_PY_PY_CURL_DELETE_FILE_ROUTE_RESPONSE_01", "warning")
        return jsonify({'success': False, 'error': 'No File ID provided'}), 400
    service = get_gdrive_service()
    if not service:
        _bolt_diag.event("BOLT_PY_PY_CURL_DELETE_FILE_ROUTE_ERR_02", "error")
        logger.error("delete_file: service unavailable")
        _bolt_diag.event("BOLT_PY_PY_CURL_DELETE_FILE_ROUTE_RESPONSE_02", "warning")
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
            _bolt_diag.exception("BOLT_PY_PY_CURL_DELETE_FILE_ROUTE_EXC_01", expected=False)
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
                _bolt_diag.exception("BOLT_PY_PY_CURL_DELETE_FILE_ROUTE_EXC_02", expected=False)
                _bolt_diag.exception("BOLT_PY_PY_CURL_DELETE_FILE_ROUTE_ERR_03")
                logger.error("Folder cleanup check failed (see structured diagnostics)")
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
            _bolt_diag.exception("BOLT_PY_PY_CURL_DELETE_FILE_ROUTE_EXC_03", expected=False)
            _bolt_diag.exception("BOLT_PY_PY_CURL_DELETE_FILE_ROUTE_ERR_04")
            logger.error("Local cleanup error (see structured diagnostics)")
        logger.info("delete_file: deleted")
        return jsonify({'success': True})
    _bolt_diag.event("BOLT_PY_PY_CURL_DELETE_FILE_ROUTE_ERR_05", "error")
    logger.error("delete_file: Drive deletion failed (see structured diagnostics)")
    _bolt_diag.event("BOLT_PY_PY_CURL_DELETE_FILE_ROUTE_RESPONSE_03", "warning")
    return jsonify({'success': False, 'error': 'Drive deletion failed'})
@curl_bp.route("/subtitle_sync/<video_file_id>", methods=["GET"])

# ============================================================================
# SUBTITLE ROUTES & VIDEO METADATA
# ============================================================================

def get_subtitle_sync(video_file_id):
    """Return the persistent subtitle offset for one video."""
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_SUBTITLE_SYNC_CALL_01")
    try:
        with subtitle_sync_lock:
            offset = float(subtitle_syncs.get(str(video_file_id), 0.0))
        return jsonify({'success': True, 'offset': offset})
    except Exception as e:
        _bolt_diag.exception("BOLT_PY_PY_CURL_GET_SUBTITLE_SYNC_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_GET_SUBTITLE_SYNC_ERR_01")
        logger.error("get_subtitle_sync failed (see structured diagnostics)")
        _bolt_diag.event("BOLT_PY_PY_CURL_GET_SUBTITLE_SYNC_RESPONSE_01", "warning")
        return jsonify({'success': False, 'offset': 0.0, 'error': str(e)}), 500
@curl_bp.route("/subtitle_sync/<video_file_id>", methods=["POST"])
def save_subtitle_sync(video_file_id):
    """Save one video's subtitle offset so it follows the video across devices."""
    _bolt_diag.trace("BOLT_PY_PY_CURL_SAVE_SUBTITLE_SYNC_CALL_01")
    data = request.get_json(silent=True) or {}
    try:
        offset = float(data.get('offset', 0.0))
    except (TypeError, ValueError):
        _bolt_diag.exception("BOLT_PY_PY_CURL_SAVE_SUBTITLE_SYNC_EXC_01", expected=False)
        _bolt_diag.event("BOLT_PY_PY_CURL_SAVE_SUBTITLE_SYNC_RESPONSE_01", "warning")
        return jsonify({'success': False, 'error': 'Invalid subtitle offset'}), 400
    if not (-3600.0 <= offset <= 3600.0):
        _bolt_diag.event("BOLT_PY_PY_CURL_SAVE_SUBTITLE_SYNC_RESPONSE_02", "warning")
        return jsonify({'success': False, 'error': 'Subtitle offset out of range'}), 400
    offset = round(offset, 1)
    with subtitle_sync_lock:
        subtitle_syncs[str(video_file_id)] = offset
        saved = _save_subtitle_syncs_to_drive()
    if not saved:
        _bolt_diag.event("BOLT_PY_PY_CURL_SAVE_SUBTITLE_SYNC_RESPONSE_03", "warning")
        return jsonify({'success': False, 'error': 'Could not persist subtitle sync'}), 500
    logger.info("Saved subtitle sync: video")
    return jsonify({'success': True, 'offset': offset})
@curl_bp.route("/upload_sub/<video_file_id>", methods=["POST"])
def upload_sub(video_file_id):
    _bolt_diag.trace("BOLT_PY_PY_CURL_UPLOAD_SUB_CALL_01")
    logger.info("upload_sub for video_file_id")
    if 'file' not in request.files:
        _bolt_diag.event("BOLT_PY_PY_CURL_UPLOAD_SUB_ERR_01", "warning")
        logger.warning("upload_sub: no file")
        _bolt_diag.event("BOLT_PY_PY_CURL_UPLOAD_SUB_RESPONSE_01", "warning")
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
        logger.info("upload_sub: uploaded")
        return jsonify({'success': True, 'name': filename, 'file_id': drive_file.get('id')})
    except Exception as e:
        _bolt_diag.exception("BOLT_PY_PY_CURL_UPLOAD_SUB_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_UPLOAD_SUB_ERR_02")
        logger.error("upload_sub failed (see structured diagnostics)")
        _bolt_diag.event("BOLT_PY_PY_CURL_UPLOAD_SUB_RESPONSE_02", "warning")
        return jsonify({'success': False, 'error': str(e)})
@curl_bp.route("/get_subs/<file_id>", methods=["GET"])
def get_subs(file_id):
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_SUBS_CALL_01")
    diag_started = _operation_start("BOLT_DRIVE_SUBTITLE_LIST_STARTED")
    logger.info("get_subs")
    service = get_gdrive_service()
    if not service:
        _operation_end("BOLT_DRIVE_SUBTITLE_LIST_UNAVAILABLE", diag_started, "warning")
        _bolt_diag.event("BOLT_PY_PY_CURL_GET_SUBS_ERR_01", "error")
        logger.error("get_subs: service unavailable")
        return jsonify([])
    try:
        file_meta = service.files().get(fileId=file_id, fields='parents').execute()
        parents = file_meta.get('parents', [])
        if not parents:
            _operation_end("BOLT_DRIVE_SUBTITLE_LIST_COMPLETED", diag_started, "info", item_count=0)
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
        _operation_end("BOLT_DRIVE_SUBTITLE_LIST_COMPLETED", diag_started, "info", item_count=len(sub_tracks))
        logger.info(f"get_subs: found {len(sub_tracks)} subtitles")
        return jsonify(sub_tracks)
    except Exception as e:
        _operation_failure("BOLT_DRIVE_SUBTITLE_LIST_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_GET_SUBS_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_GET_SUBS_ERR_02")
        logger.error("get_subs error (see structured diagnostics)")
        return jsonify([])
@curl_bp.route("/upload_sub_url", methods=["POST"])
def upload_sub_url():
    _bolt_diag.trace("BOLT_PY_PY_CURL_UPLOAD_SUB_URL_CALL_01")
    data = request.get_json()
    url = data.get('url')
    video_file_id = data.get('video_file_id')
    logger.info("upload_sub_url")
    if not url or not video_file_id:
        _bolt_diag.event("BOLT_PY_PY_CURL_UPLOAD_SUB_URL_ERR_01", "warning")
        logger.warning("upload_sub_url: missing data")
        _bolt_diag.event("BOLT_PY_PY_CURL_UPLOAD_SUB_URL_RESPONSE_01", "warning")
        return jsonify({'success': False, 'error': 'Missing URL or Video ID'})
    service = get_gdrive_service()
    if not service:
        _bolt_diag.event("BOLT_PY_PY_CURL_UPLOAD_SUB_URL_ERR_02", "error")
        logger.error("upload_sub_url: service unavailable")
        _bolt_diag.event("BOLT_PY_PY_CURL_UPLOAD_SUB_URL_RESPONSE_02", "warning")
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
            logger.info("upload_sub_url: uploaded")
            return jsonify({'success': True, 'name': filename, 'file_id': drive_file.get('id')})
        else:
            _bolt_diag.event("BOLT_PY_PY_CURL_UPLOAD_SUB_URL_ERR_03", "error")
            logger.error("upload_sub_url: Drive upload failed")
            _bolt_diag.event("BOLT_PY_PY_CURL_UPLOAD_SUB_URL_RESPONSE_03", "warning")
            return jsonify({'success': False, 'error': 'Drive upload failed'})
    except Exception as e:
        _bolt_diag.exception("BOLT_PY_PY_CURL_UPLOAD_SUB_URL_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_UPLOAD_SUB_URL_ERR_04")
        logger.error("upload_sub_url error (see structured diagnostics)")
        _bolt_diag.event("BOLT_PY_PY_CURL_UPLOAD_SUB_URL_RESPONSE_04", "warning")
        return jsonify({'success': False, 'error': str(e)})
@curl_bp.route("/get_folder_audio/<file_id>", methods=["GET"])
def get_folder_audio(file_id):
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_FOLDER_AUDIO_CALL_01")
    diag_started = _operation_start("BOLT_DRIVE_AUDIO_LIST_STARTED")
    logger.info("get_folder_audio")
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
                _operation_failure("BOLT_DRIVE_AUDIO_PARENT_LOOKUP_FAILED", diag_started)
                _bolt_diag.exception("BOLT_PY_PY_CURL_GET_FOLDER_AUDIO_EXC_01", expected=False)
                folder_id = file_id
        else:
            folder_id = file_id
    list_failed = False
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
            list_failed = True
            _operation_failure("BOLT_DRIVE_AUDIO_LIST_FAILED", diag_started)
            _bolt_diag.exception("BOLT_PY_PY_CURL_GET_FOLDER_AUDIO_EXC_02", expected=False)
            _bolt_diag.exception("BOLT_PY_PY_CURL_GET_FOLDER_AUDIO_ERR_01")
            logger.error("Drive audio fetch error (see structured diagnostics)")
    else:
        list_failed = True
        _operation_end("BOLT_DRIVE_AUDIO_LIST_UNAVAILABLE", diag_started, "warning")
    if not list_failed:
        _operation_end("BOLT_DRIVE_AUDIO_LIST_COMPLETED", diag_started, item_count=len(audio_tracks))
    logger.info(f"get_folder_audio: found {len(audio_tracks)} audio tracks")
    return jsonify(audio_tracks)
@curl_bp.route("/delete_subtitle", methods=["POST"])
def delete_subtitle_route():
    _bolt_diag.trace("BOLT_PY_PY_CURL_DELETE_SUBTITLE_ROUTE_CALL_01")
    data = request.get_json(silent=True) or {}
    file_id = data.get('file_id')
    logger.info("delete_subtitle_route")
    if not file_id:
        _bolt_diag.event("BOLT_PY_PY_CURL_DELETE_SUBTITLE_ROUTE_ERR_01", "warning")
        logger.warning("delete_subtitle: no file_id")
        _bolt_diag.event("BOLT_PY_PY_CURL_DELETE_SUBTITLE_ROUTE_RESPONSE_01", "warning")
        return jsonify({'success': False, 'error': 'No File ID provided'}), 400
    success = delete_drive_file(file_id)
    if success:
        logger.info("delete_subtitle: deleted")
        return jsonify({'success': True})
    else:
        _bolt_diag.event("BOLT_PY_PY_CURL_DELETE_SUBTITLE_ROUTE_ERR_02", "error")
        logger.error("delete_subtitle: failed to delete (see structured diagnostics)")
        _bolt_diag.event("BOLT_PY_PY_CURL_DELETE_SUBTITLE_ROUTE_RESPONSE_02", "warning")
        return jsonify({'success': False, 'error': 'Drive deletion failed'})
@curl_bp.route("/video_meta/<file_id>", methods=["GET"])
def get_video_meta(file_id):
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_VIDEO_META_CALL_01")
    logger.info("get_video_meta")
    creds = get_credentials()
    if not creds:
        _bolt_diag.event("BOLT_PY_PY_CURL_GET_VIDEO_META_ERR_01", "error")
        logger.error("get_video_meta: unauthorized")
        _bolt_diag.event("BOLT_PY_PY_CURL_GET_VIDEO_META_RESPONSE_01", "warning")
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
        _bolt_diag.exception("BOLT_PY_PY_CURL_GET_VIDEO_META_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_GET_VIDEO_META_ERR_02")
        logger.error("get_video_meta error (see structured diagnostics)")
        _bolt_diag.event("BOLT_PY_PY_CURL_GET_VIDEO_META_RESPONSE_02", "warning")
        return jsonify({'width': 0, 'height': 0, 'error': str(e)})
@curl_bp.route('/download_drive/<file_id>')

# ============================================================================
# GOOGLE DRIVE STREAMING & HTTP RESPONSE HELPERS
# ============================================================================

def download_drive(file_id):
    _bolt_diag.trace("BOLT_PY_PY_CURL_DOWNLOAD_DRIVE_CALL_01")
    logger.info("download_drive")
    return _stream_drive_response(file_id, as_attachment=True)
@curl_bp.route("/stream_drive/<file_id>", methods=["GET", "HEAD"])
def stream_drive(file_id):
    _bolt_diag.trace("BOLT_PY_PY_CURL_STREAM_DRIVE_CALL_01")
    return _stream_drive_response(file_id, as_attachment=False)
def _drive_media_url(file_id):
    _bolt_diag.trace("BOLT_PY_PY_CURL_DRIVE_MEDIA_URL_CALL_01")
    return f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media"
def _get_stream_metadata(file_id):
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_STREAM_METADATA_CALL_01")
    cfg = get_stream_config()
    now = time.time()
    with _metadata_cache_lock:
        cached = _metadata_cache.get(file_id)
        if cached and now - cached[0] < cfg["metadata_cache_ttl"]:
            return cached[1]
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
def _stream_auth_headers():
    _bolt_diag.trace("BOLT_PY_PY_CURL_STREAM_AUTH_HEADERS_CALL_01")
    creds = get_credentials()
    if not creds or not creds.token:
        return None
    return {"Authorization": f"Bearer {creds.token}"}
def _refresh_auth_headers():
    _bolt_diag.trace("BOLT_PY_PY_CURL_REFRESH_AUTH_HEADERS_CALL_01")
    try:
        creds = Credentials.from_authorized_user_file(TOKEN_PATH, SCOPES)
        if creds and creds.refresh_token:
            creds.refresh(Request())
            _write_token(creds)
            if creds.token:
                return {"Authorization": f"Bearer {creds.token}"}
    except Exception:
        _bolt_diag.exception("BOLT_PY_PY_CURL_REFRESH_AUTH_HEADERS_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_REFRESH_AUTH_HEADERS_ERR_01")
        logger.error("stream_drive token refresh failed (see structured diagnostics)")
    return None
def _open_upstream(file_id, headers, cfg=None):
    _bolt_diag.trace("BOLT_PY_PY_CURL_OPEN_UPSTREAM_CALL_01")
    diag_started = time.monotonic()
    _bolt_diag.event("BOLT_DRIVE_UPSTREAM_CONNECT_STARTED", "debug")
    cfg = cfg or get_stream_config()
    try:
        response = _stream_session.get(
            _drive_media_url(file_id),
            headers=headers,
            stream=True,
            timeout=(cfg["connect_timeout"], cfg["read_timeout"]),
        )
        _operation_end("BOLT_DRIVE_UPSTREAM_CONNECTED", diag_started,
                       "warning" if response.status_code >= 400 else "debug", status=response.status_code)
        return response
    except requests.RequestException as e:
        _operation_failure("BOLT_DRIVE_UPSTREAM_CONNECT_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_OPEN_UPSTREAM_EXC_01", expected=False)
        _bolt_diag.event("BOLT_PY_PY_CURL_OPEN_UPSTREAM_ERR_01", "error")
        logger.error("stream_drive upstream connect failed (see structured diagnostics)")
        return None
def _parse_range_header(range_header):
    _bolt_diag.trace("BOLT_PY_PY_CURL_PARSE_RANGE_HEADER_CALL_01")
    m = re.match(r"^\s*bytes=(\d+)-(\d*)\s*$", range_header or "")
    if not m:
        return None
    start = int(m.group(1))
    end = int(m.group(2)) if m.group(2) else None
    if end is not None and end < start:
        return None
    return start, end
RETRYABLE_UPSTREAM_STATUS = (429, 500, 502, 503, 504)
def _open_initial_upstream(file_id, base_fwd, build_fwd, cfg):
    _bolt_diag.trace("BOLT_PY_PY_CURL_OPEN_INITIAL_UPSTREAM_CALL_01")
    refreshed_once = False
    attempts = 0
    while True:
        upstream = _open_upstream(file_id, build_fwd(), cfg)
        if upstream is not None and upstream.status_code == 401 and not refreshed_once:
            _bolt_diag.event("BOLT_DRIVE_UPSTREAM_AUTH_REFRESH", "warning", status=401)
            upstream.close(); refreshed_once = True
            refreshed = _refresh_auth_headers()
            if not refreshed:
                _bolt_diag.event("BOLT_PY_PY_CURL_OPEN_INITIAL_UPSTREAM_RESPONSE_01", "warning")
                return None, Response("Drive authentication unavailable", status=503)
            base_fwd.update(refreshed)
            continue
        if upstream is None or upstream.status_code in RETRYABLE_UPSTREAM_STATUS:
            attempts += 1
            if attempts < min(cfg["max_retries"], 3):
                _bolt_diag.event("BOLT_DRIVE_UPSTREAM_RETRY", "warning", attempt=attempts, status=upstream.status_code if upstream is not None else 0)
                if upstream is not None: upstream.close()
                time.sleep(min(0.5 * attempts, 2.0))
                continue
        if upstream is None or upstream.status_code in RETRYABLE_UPSTREAM_STATUS:
            _bolt_diag.event("BOLT_DRIVE_UPSTREAM_RETRIES_EXHAUSTED", "error", attempt=attempts,
                             status=upstream.status_code if upstream is not None else 0)
        return upstream, None
def _srt_response(file_id):
    _bolt_diag.trace("BOLT_PY_PY_CURL_SRT_RESPONSE_CALL_01")
    auth = _stream_auth_headers()
    if not auth:
        _bolt_diag.event("BOLT_PY_PY_CURL_SRT_RESPONSE_RESPONSE_01", "warning")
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
            _bolt_diag.event("BOLT_PY_PY_CURL_SRT_RESPONSE_RESPONSE_02", "warning")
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
        _bolt_diag.exception("BOLT_PY_PY_CURL_SRT_RESPONSE_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_SRT_RESPONSE_ERR_01")
        logger.error("stream_drive subtitle conversion failed (see structured diagnostics)")
        _bolt_diag.event("BOLT_PY_PY_CURL_SRT_RESPONSE_RESPONSE_03", "warning")
        return Response("Subtitle conversion failed", status=500)
def _parse_content_range(value):
    _bolt_diag.trace("BOLT_PY_PY_CURL_PARSE_CONTENT_RANGE_CALL_01")
    m = re.match(r"bytes\s+(\d+)-(\d+)/(\d+|\*)", value or "")
    if not m:
        return None
    total = None if m.group(3) == "*" else int(m.group(3))
    return int(m.group(1)), int(m.group(2)) + 1, total


def _put_chunk(q, chunk, stop_event):
    _bolt_diag.trace("BOLT_PY_PY_CURL_PUT_CHUNK_CALL_01")
    while not stop_event.is_set():
        try:
            q.put(chunk, timeout=1.0)
            return True
        except queue.Full:
            _bolt_diag.exception("BOLT_PY_PY_CURL_PUT_CHUNK_EXC_01", expected=True)
            continue
    return False


def _finish_reader(q, stop_event):
    _bolt_diag.trace("BOLT_PY_PY_CURL_FINISH_READER_CALL_01")
    while not stop_event.is_set():
        try:
            q.put(None, timeout=1.0)
            return
        except queue.Full:
            _bolt_diag.exception("BOLT_PY_PY_CURL_FINISH_READER_EXC_01", expected=True)
            continue


def _resumable_reader(file_id, base_headers, start, end, q, stop_event, initial, cfg, on_complete=None):
    _bolt_diag.trace("BOLT_PY_PY_CURL_RESUMABLE_READER_CALL_01")
    upstream = initial
    reader_started = time.monotonic()
    offset = start
    attempts = 0
    chunk_size = cfg["chunk_size"]
    max_retries = cfg["max_retries"]
    retry_chunks = cfg["retry_chunks"]
    try:
        while offset < end and not stop_event.is_set():
            skip = 0
            if upstream is None:
                _bolt_diag.event("BOLT_PY_STREAM_RECONNECT_ATTEMPT", "warning", attempt=attempts+1, offset_bytes=offset)
                headers = dict(base_headers)
                headers["Range"] = f"bytes={offset}-{end - 1}"
                upstream = _open_upstream(file_id, headers, cfg)
                if upstream is None:
                    attempts += 1
                    if attempts >= max_retries:
                        _bolt_diag.event("BOLT_PY_PY_CURL_RESUMABLE_READER_ERR_01", "error")
                        logger.error("stream_drive resume connect failed (see structured diagnostics)")
                        return
                    stop_event.wait(min(0.5 * attempts, 3.0))
                    continue
                if upstream.status_code == 401:
                    _bolt_diag.event("BOLT_DRIVE_STREAM_REAUTH", "warning", status=401, attempt=attempts+1, offset_bytes=offset)
                    upstream.close(); upstream = None
                    refreshed = _refresh_auth_headers()
                    if refreshed:
                        base_headers.update(refreshed)
                    attempts += 1
                    if attempts >= max_retries:
                        return
                    continue
                if upstream.status_code not in (200, 206):
                    _bolt_diag.event("BOLT_DRIVE_STREAM_RESUME_HTTP_FAILED", "warning", status=upstream.status_code, attempt=attempts+1, offset_bytes=offset)
                    _bolt_diag.event("BOLT_PY_PY_CURL_RESUMABLE_READER_ERR_02", "error")
                    logger.error("stream_drive resume status (see structured diagnostics)")
                    upstream.close(); upstream = None
                    attempts += 1
                    if attempts >= max_retries:
                        return
                    stop_event.wait(min(0.5 * attempts, 3.0))
                    continue
                if upstream.status_code == 200:
                    skip = offset
                else:
                    parsed = _parse_content_range(upstream.headers.get("Content-Range"))
                    if parsed:
                        got = parsed[0]
                        if got > offset:
                            _bolt_diag.event("BOLT_DRIVE_STREAM_RESUME_RANGE_GAP", "warning", offset_bytes=offset, attempt=attempts+1)
                            upstream.close(); upstream = None
                            attempts += 1
                            if attempts >= max_retries:
                                return
                            stop_event.wait(min(0.5 * attempts, 3.0))
                            continue
                        skip = offset - got
                _bolt_diag.event("BOLT_PY_STREAM_RECONNECTED", offset_bytes=offset, status=upstream.status_code)
            served_chunks = 0
            try:
                for chunk in upstream.iter_content(chunk_size=chunk_size):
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
                if served_chunks >= retry_chunks:
                    attempts = 0
                upstream.close(); upstream = None
                attempts += 1
                if attempts >= max_retries:
                    _bolt_diag.event("BOLT_DRIVE_STREAM_UPSTREAM_EOF", "error", offset_bytes=offset, attempt=attempts)
                    _bolt_diag.event("BOLT_PY_PY_CURL_RESUMABLE_READER_ERR_03", "error")
                    logger.error("stream_drive early EOF (see structured diagnostics)")
                    return
                stop_event.wait(min(0.5 * attempts, 3.0))
            except Exception:
                _bolt_diag.exception("BOLT_PY_PY_CURL_RESUMABLE_READER_EXC_01", expected=False)
                _bolt_diag.exception("BOLT_PY_PY_CURL_RESUMABLE_READER_ERR_04")
                logger.error("stream_drive mid-stream error (see structured diagnostics)")
                try: upstream.close()
                except Exception: _bolt_diag.exception("BOLT_PY_PY_CURL_RESUMABLE_READER_EXC_02", expected=False); pass
                upstream = None
                attempts = 1 if served_chunks >= retry_chunks else attempts + 1
                if attempts >= max_retries:
                    _bolt_diag.event("BOLT_DRIVE_STREAM_RETRIES_EXHAUSTED", "error", offset_bytes=offset, attempt=attempts)
                    _bolt_diag.event("BOLT_PY_PY_CURL_RESUMABLE_READER_ERR_05", "error")
                    logger.error("stream_drive giving up (see structured diagnostics)")
                    return
                stop_event.wait(min(0.5 * attempts, 3.0))
    finally:
        if offset < end and not stop_event.is_set():
            code, level = "BOLT_DRIVE_UPSTREAM_BODY_INCOMPLETE", "warning"
        elif stop_event.is_set():
            code, level = "BOLT_DRIVE_UPSTREAM_BODY_STOPPED", "debug"
        else:
            code, level = "BOLT_DRIVE_UPSTREAM_BODY_READ", "debug"
        _bolt_diag.event(code, level, duration_ms=(time.monotonic() - reader_started) * 1000,
                         bytes_transferred=offset-start, total_bytes=end-start, offset_bytes=offset)
        try:
            if upstream is not None: upstream.close()
        except Exception: _bolt_diag.exception("BOLT_PY_PY_CURL_RESUMABLE_READER_EXC_03", expected=False); pass
        # Publish the final read offset before potentially blocking on a full queue.
        # Consumers must not reuse a failed reader merely because its sentinel
        # has not reached the front of the queue yet.
        if on_complete is not None:
            on_complete(offset)
        _finish_reader(q, stop_event)


def _prefetch_generator(file_id, base_headers, start, end, initial, cfg, diag_event=None):
    _bolt_diag.trace("BOLT_PY_PY_CURL_PREFETCH_GENERATOR_CALL_01")
    diag_event = diag_event or _bolt_diag.event
    diag_started = time.monotonic()
    bytes_sent = 0
    body_ended = False
    q = queue.Queue(maxsize=cfg["prefetch_queue_size"])
    stop_event = threading.Event()
    threading.Thread(
        target=_bolt_diag.bind_request(_resumable_reader),
        args=(file_id, base_headers, start, end, q, stop_event, initial, cfg),
        daemon=True
    ).start()
    try:
        while True:
            item = q.get()
            if item is None:
                body_ended = True
                return
            bytes_sent += len(item)
            yield item
    finally:
        if bytes_sent >= end-start:
            code, level = "BOLT_DRIVE_STREAM_BODY_COMPLETED", "info"
        elif body_ended:
            code, level = "BOLT_DRIVE_STREAM_BODY_INCOMPLETE", "warning"
        else:
            code, level = "BOLT_DRIVE_STREAM_BODY_CONSUMER_CLOSED", "debug"
        diag_event(code, level, duration_ms=(time.monotonic() - diag_started) * 1000,
                   bytes_transferred=bytes_sent, total_bytes=end-start)
        stop_event.set()
        while True:
            try: q.get_nowait()
            except queue.Empty: _bolt_diag.exception("BOLT_PY_PY_CURL_PREFETCH_GENERATOR_EXC_01", expected=True); break


# Sequential readers keep one Drive connection open across the browser's capped
# range requests, so the next segment is already buffered instead of paying a new
# Drive round-trip (the cause of the periodic one-time stalls on large videos).
READER_IDLE_TIMEOUT = 20
READER_STALE_TIMEOUT = 600
READER_MAX_PER_FILE = 3
READER_MAX_TOTAL = 8

_drive_readers = []
_drive_readers_lock = threading.Lock()
_drive_reader_reaper_started = False


class _DriveReader:
    def __init__(self, file_id, base_headers, start, total, upstream, cfg, content_type, etag):
        _bolt_diag.trace("BOLT_PY_PY_CURL_DRIVEREADER_INIT_CALL_01")
        self.file_id = file_id
        self.pos = start
        self.total = total
        self.content_type = content_type
        self.etag = etag
        self.q = queue.Queue(maxsize=cfg["prefetch_queue_size"])
        self.stop_event = threading.Event()
        self.leftover = b""
        self.finished = False
        self.upstream_end = None
        self.in_use = True
        self.last_used = time.time()
        threading.Thread(
            target=_bolt_diag.bind_request(_resumable_reader),
            args=(file_id, dict(base_headers), start, total, self.q, self.stop_event, upstream, cfg, self._on_complete),
            daemon=True
        ).start()

    def _on_complete(self, offset):
        _bolt_diag.trace("BOLT_PY_PY_CURL_DRIVEREADER_ON_COMPLETE_CALL_01")
        self.upstream_end = offset

    @property
    def upstream_failed(self):
        _bolt_diag.trace("BOLT_PY_PY_CURL_DRIVEREADER_UPSTREAM_FAILED_CALL_01")
        return self.upstream_end is not None and self.upstream_end < self.total

    @property
    def closed(self):
        _bolt_diag.trace("BOLT_PY_PY_CURL_DRIVEREADER_CLOSED_CALL_01")
        return self.stop_event.is_set()

    def read(self, max_bytes):
        _bolt_diag.trace("BOLT_PY_PY_CURL_DRIVEREADER_READ_CALL_01")
        data = self.leftover
        while not data:
            if self.finished or self.closed:
                return b""
            try:
                item = self.q.get(timeout=1.0)
            except queue.Empty:
                _bolt_diag.exception("BOLT_PY_PY_CURL_DRIVEREADER_READ_EXC_01", expected=True)
                continue
            if item is None:
                self.finished = True
                return b""
            data = item
        if len(data) > max_bytes:
            self.leftover = data[max_bytes:]
            data = data[:max_bytes]
        else:
            self.leftover = b""
        self.pos += len(data)
        self.last_used = time.time()
        return data

    def close(self):
        _bolt_diag.trace("BOLT_PY_PY_CURL_DRIVEREADER_CLOSE_CALL_01")
        self.stop_event.set()
        self.leftover = b""
        while True:
            try: self.q.get_nowait()
            except queue.Empty: _bolt_diag.exception("BOLT_PY_PY_CURL_DRIVEREADER_CLOSE_EXC_01", expected=True); break


def _reap_drive_readers_locked():
    _bolt_diag.trace("BOLT_PY_PY_CURL_REAP_DRIVE_READERS_LOCKED_CALL_01")
    now = time.time()
    for r in _drive_readers:
        if r.closed:
            continue
        if r.in_use:
            if now - r.last_used > READER_STALE_TIMEOUT:
                r.close()
        elif r.finished or r.upstream_failed or now - r.last_used > READER_IDLE_TIMEOUT:
            if r.upstream_failed:
                _bolt_diag.event("BOLT_PY_STREAM_STALE_READER", "warning", offset_bytes=r.pos)
            r.close()
    _drive_readers[:] = [r for r in _drive_readers if not r.closed]


def _evict_drive_readers_locked(file_id):
    _bolt_diag.trace("BOLT_PY_PY_CURL_EVICT_DRIVE_READERS_LOCKED_CALL_01")
    for r in sorted(_drive_readers, key=lambda x: x.last_used):
        if r.in_use or r.closed:
            continue
        live = [x for x in _drive_readers if not x.closed]
        per_file = sum(1 for x in live if x.file_id == file_id)
        if (r.file_id == file_id and per_file > READER_MAX_PER_FILE) or len(live) > READER_MAX_TOTAL:
            r.close()
    _drive_readers[:] = [r for r in _drive_readers if not r.closed]


def _drive_reader_reaper_loop():
    _bolt_diag.trace("BOLT_PY_PY_CURL_DRIVE_READER_REAPER_LOOP_CALL_01")
    while True:
        time.sleep(5)
        with _drive_readers_lock:
            _reap_drive_readers_locked()


def _take_drive_reader(file_id, start):
    _bolt_diag.trace("BOLT_PY_PY_CURL_TAKE_DRIVE_READER_CALL_01")
    with _drive_readers_lock:
        _reap_drive_readers_locked()
        for r in _drive_readers:
            if r.file_id == file_id and r.pos == start and not (r.in_use or r.closed or r.finished or r.upstream_failed):
                r.in_use = True
                r.last_used = time.time()
                return r
    return None


def _register_drive_reader(reader):
    _bolt_diag.trace("BOLT_PY_PY_CURL_REGISTER_DRIVE_READER_CALL_01")
    global _drive_reader_reaper_started
    with _drive_readers_lock:
        _drive_readers.append(reader)
        _evict_drive_readers_locked(reader.file_id)
        start_reaper = not _drive_reader_reaper_started
        _drive_reader_reaper_started = True
    if start_reaper:
        threading.Thread(target=_drive_reader_reaper_loop, daemon=True).start()


def _release_drive_reader(reader, reusable):
    _bolt_diag.trace("BOLT_PY_PY_CURL_RELEASE_DRIVE_READER_CALL_01")
    with _drive_readers_lock:
        reader.in_use = False
        reader.last_used = time.time()
        if not reusable or reader.finished or reader.upstream_failed or reader.pos >= reader.total:
            reader.close()
        _evict_drive_readers_locked(reader.file_id)


def _drive_reader_generator(reader, length, diag_event=None):
    _bolt_diag.trace("BOLT_PY_PY_CURL_DRIVE_READER_GENERATOR_CALL_01")
    diag_event = diag_event or _bolt_diag.event
    diag_started = time.monotonic()
    bytes_sent = 0
    body_ended = False
    released = False
    try:
        remaining = length
        while remaining > 0:
            chunk = reader.read(remaining)
            if not chunk:
                body_ended = True
                _bolt_diag.event("BOLT_PY_PY_CURL_DRIVE_READER_GENERATOR_ERR_01", "warning")
                logger.warning("stream_drive reader ended early (see structured diagnostics)")
                return
            bytes_sent += len(chunk)
            remaining -= len(chunk)
            if remaining == 0:
                # Release before the final yield so the browser's next segment request finds it ready.
                _release_drive_reader(reader, reusable=True)
                released = True
            yield chunk
    finally:
        if bytes_sent >= length:
            code, level = "BOLT_DRIVE_STREAM_BODY_COMPLETED", "info"
        elif body_ended:
            code, level = "BOLT_DRIVE_STREAM_BODY_INCOMPLETE", "warning"
        else:
            code, level = "BOLT_DRIVE_STREAM_BODY_CONSUMER_CLOSED", "debug"
        diag_event(code, level, duration_ms=(time.monotonic() - diag_started) * 1000,
                   bytes_transferred=bytes_sent, total_bytes=length)
        if not released:
            _release_drive_reader(reader, reusable=False)


def _drive_reader_response(reader, start, req_end, cfg):
    _bolt_diag.trace("BOLT_PY_PY_CURL_DRIVE_READER_RESPONSE_CALL_01")
    total = reader.total
    end_incl = total - 1 if req_end is None else min(req_end, total - 1)
    if cfg["max_range_bytes"] > 0:
        end_incl = min(end_incl, start + cfg["max_range_bytes"] - 1)
    length = end_incl - start + 1
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Type": reader.content_type,
        "Content-Range": f"bytes {start}-{end_incl}/{total}",
        "Content-Length": str(length),
    }
    if reader.etag:
        headers["ETag"] = reader.etag
    return Response(_drive_reader_generator(reader, length, _bolt_diag.bind_request(_bolt_diag.event)),
                    status=206, headers=headers)


def _stream_drive_response(file_id, as_attachment=False):
    _bolt_diag.trace("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_CALL_01")
    cfg = get_stream_config()
    if request.method == "HEAD":
        meta = _get_stream_metadata(file_id)
        size = str(meta.get("size") or "")
        headers = {"Accept-Ranges": "bytes", "Content-Type": meta.get("mimeType") or "application/octet-stream"}
        if size.isdigit(): headers["Content-Length"] = size
        if as_attachment:
            raw_name = meta.get("name") or "downloaded_file"
            ascii_name = raw_name.encode("ascii", "ignore").decode("ascii").replace('"', "")
            headers["Content-Disposition"] = f'attachment; filename="{ascii_name}"'
        return Response(status=200, headers=headers)
    range_header = None if as_attachment else request.headers.get("Range")
    if_range = None if as_attachment else request.headers.get("If-Range")
    req_range = _parse_range_header(range_header)
    if req_range:
        warm = _take_drive_reader(file_id, req_range[0])
        if warm is not None:
            if not if_range or if_range == warm.etag:
                _bolt_diag.event("BOLT_PY_STREAM_WARM_BUFFER", "debug", offset_bytes=req_range[0])
                logger.debug("stream_drive warm segment")
                return _drive_reader_response(warm, req_range[0], req_range[1], cfg)
            _release_drive_reader(warm, reusable=True)
    auth = _stream_auth_headers()
    if not auth:
        _bolt_diag.event("BOLT_DRIVE_STREAM_AUTH_UNAVAILABLE", "warning")
        _bolt_diag.event("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_RESPONSE_01", "warning")
        return Response("Drive authentication unavailable", status=503)
    base_fwd = {"Authorization": auth["Authorization"], "Accept-Encoding": "identity"}

    def build_fwd():
        _bolt_diag.trace("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_BUILD_FWD_CALL_01")
        fwd = dict(base_fwd)
        # Ask Drive for an open-ended range so the same connection keeps reading ahead past this segment.
        if req_range: fwd["Range"] = f"bytes={req_range[0]}-"
        elif range_header: fwd["Range"] = range_header
        if if_range: fwd["If-Range"] = if_range
        return fwd

    _bolt_diag.event("BOLT_PY_STREAM_COLD_REQUEST", "debug", offset_bytes=req_range[0] if req_range else 0)
    upstream, error_response = _open_initial_upstream(file_id, base_fwd, build_fwd, cfg)
    if error_response is not None: return error_response
    if upstream is None: _bolt_diag.event("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_RESPONSE_02", "warning"); return Response("Drive connection failed", status=502)
    if upstream.status_code == 404:
        upstream.close(); _bolt_diag.event("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_RESPONSE_03", "warning"); return Response("File not found", status=404)
    if upstream.status_code not in (200, 206, 416):
        code = upstream.status_code; upstream.close()
        _bolt_diag.event("BOLT_DRIVE_STREAM_UPSTREAM_HTTP_FAILED", "error", status=code)
        _bolt_diag.event("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_ERR_01", "error")
        logger.error("stream_drive upstream status (see structured diagnostics)")
        _bolt_diag.event("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_RESPONSE_04", "warning")
        return Response("Drive error", status=502)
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
        _bolt_diag.event("BOLT_DRIVE_STREAM_RANGE_UNSATISFIABLE", "warning", status=416, offset_bytes=req_range[0] if req_range else 0)
        upstream.close(); _bolt_diag.event("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_RESPONSE_05", "warning"); return Response(status=416, headers=resp_headers)
    status_code = upstream.status_code
    start, end = 0, 0
    if status_code == 206:
        parsed = _parse_content_range(upstream.headers.get("Content-Range"))
        if parsed: start, end, _total = parsed
        if req_range and parsed and _total and start == req_range[0]:
            reader = _DriveReader(file_id, base_fwd, start, _total, upstream, cfg, content_type, upstream.headers.get("ETag"))
            _register_drive_reader(reader)
            return _drive_reader_response(reader, start, req_range[1], cfg)
    else:
        try: end = int(upstream.headers.get("Content-Length") or 0)
        except (TypeError, ValueError): _bolt_diag.exception("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_EXC_01", expected=False); end = 0
    if end <= start:
        if meta is None: meta = _get_stream_metadata(file_id)
        try: total = int(meta.get("size") or 0)
        except (TypeError, ValueError): _bolt_diag.exception("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_EXC_02", expected=False); total = 0
        if total > 0:
            if status_code == 206 and start: end = total
            else: start, end = 0, total
    if end <= start:
        diag_event = _bolt_diag.bind_request(_bolt_diag.event)
        def simple_passthrough():
            _bolt_diag.trace("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_SIMPLE_PASSTHROUGH_CALL_01")
            diag_started = time.monotonic()
            bytes_sent = 0
            body_ended = False
            failed = False
            try:
                for chunk in upstream.iter_content(chunk_size=cfg["chunk_size"]):
                    if chunk:
                        bytes_sent += len(chunk)
                        yield chunk
                body_ended = True
            except Exception as exc:
                failed = True
                diag_event("BOLT_DRIVE_STREAM_BODY_FAILED", "error", error=exc,
                           duration_ms=(time.monotonic() - diag_started) * 1000, bytes_transferred=bytes_sent)
                _bolt_diag.exception("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_SIMPLE_PASSTHROUGH_EXC_01", expected=False)
                _bolt_diag.exception("BOLT_PY_PY_CURL_STREAM_DRIVE_RESPONSE_SIMPLE_PASSTHROUGH_ERR_01")
            finally:
                if not failed:
                    diag_event("BOLT_DRIVE_STREAM_BODY_COMPLETED" if body_ended
                               else "BOLT_DRIVE_STREAM_BODY_CONSUMER_CLOSED",
                               "info" if body_ended else "debug",
                               duration_ms=(time.monotonic() - diag_started) * 1000, bytes_transferred=bytes_sent)
                upstream.close()
        return Response(stream_with_context(simple_passthrough()), status=status_code, headers=resp_headers)
    return Response(stream_with_context(_prefetch_generator(
        file_id, base_fwd, start, end, upstream, cfg, _bolt_diag.bind_request(_bolt_diag.event))),
        status=status_code, headers=resp_headers)

@curl_bp.route('/stream/<filename>')

# ============================================================================
# LOCAL FILE / AUDIO STREAMING
# ============================================================================

def stream_file(filename):
    _bolt_diag.trace("BOLT_PY_PY_CURL_STREAM_FILE_CALL_01")
    file_path = os.path.join(DOWNLOAD_DIR, filename)
    logger.info("stream_file")
    if not os.path.exists(file_path):
        _bolt_diag.event("BOLT_PY_PY_CURL_STREAM_FILE_ERR_01", "warning")
        logger.warning("stream_file (see structured diagnostics)")
        _bolt_diag.event("BOLT_PY_PY_CURL_STREAM_FILE_RESPONSE_01", "warning")
        return "File not found", 404
    return send_file(os.path.abspath(file_path), mimetype=mimetypes.guess_type(file_path)[0] or "application/octet-stream", conditional=True)
@curl_bp.route('/stream_local/<folder_id>/<filename>')
def stream_local_audio(folder_id, filename):
    _bolt_diag.trace("BOLT_PY_PY_CURL_STREAM_LOCAL_AUDIO_CALL_01")
    safe_folder = folder_id.replace('..', '')
    safe_filename = filename.replace('..', '')
    file_path = os.path.join(DOWNLOAD_DIR, safe_folder, safe_filename)
    logger.info("stream_local_audio")
    if not os.path.exists(file_path):
        _bolt_diag.event("BOLT_PY_PY_CURL_STREAM_LOCAL_AUDIO_ERR_01", "warning")
        logger.warning("stream_local_audio: not found (see structured diagnostics)")
        _bolt_diag.event("BOLT_PY_PY_CURL_STREAM_LOCAL_AUDIO_RESPONSE_01", "warning")
        return "Not found", 404
    return send_file(os.path.abspath(file_path), mimetype=mimetypes.guess_type(file_path)[0] or "audio/mpeg", conditional=True)

# ============================================================================
# AUTOMATIC AUDIO EXTRACTION QUEUE
# ============================================================================

def _natural_sort_key(value):
    _bolt_diag.trace("BOLT_PY_PY_CURL_NATURAL_SORT_KEY_CALL_01")
    text = str(value or '').strip().casefold()
    return [(1, int(part)) if part.isdigit() else (0, part)
            for part in re.split(r'(\d+)', text) if part]
def _get_root_extraction_queue(root_folder_id):
    """Return videos in deterministic folder order for one Library root.

    Folder order is natural/alphanumeric. A folder is completely traversed
    before moving to the next sibling folder. Videos directly inside a folder
    are processed in natural filename order.
    """
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_ROOT_EXTRACTION_QUEUE_CALL_01")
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
        _bolt_diag.trace("BOLT_PY_PY_CURL_GET_ROOT_EXTRACTION_QUEUE_IS_VIDEO_CALL_01")
        return (
            item.get("mimeType") != "application/vnd.google-apps.folder"
            and str(item.get("name", "")).lower().endswith(video_exts)
        )
    def has_audio(item, siblings):
        _bolt_diag.trace("BOLT_PY_PY_CURL_GET_ROOT_EXTRACTION_QUEUE_HAS_AUDIO_CALL_01")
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
        _bolt_diag.trace("BOLT_PY_PY_CURL_GET_ROOT_EXTRACTION_QUEUE_WALK_CALL_01")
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
    _bolt_diag.trace("BOLT_PY_PY_CURL_AUTO_EXTRACTION_WORKER_CALL_01")
    diag_started = _operation_start("BOLT_EXTRACTION_AUTO_JOB_STARTED")
    logger.info("Auto extraction started: root")
    try:
        queue = _get_root_extraction_queue(root_folder_id)
        total = len(queue)
        _operation_end("BOLT_EXTRACTION_AUTO_QUEUE_READY", diag_started, "info", item_count=total)
        logger.info("Auto extraction queue")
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
                _bolt_diag.exception("BOLT_PY_PY_CURL_AUTO_EXTRACTION_WORKER_EXC_01", expected=False)
                already_done = item.get("has_audio", False)
            if already_done:
                logger.info("Auto extraction skip")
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
        _operation_end("BOLT_EXTRACTION_AUTO_JOB_STOPPED" if stop_event.is_set()
                       else "BOLT_EXTRACTION_AUTO_QUEUE_DRAINED", diag_started, item_count=total)
    except Exception as e:
        _operation_failure("BOLT_EXTRACTION_AUTO_JOB_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_AUTO_EXTRACTION_WORKER_EXC_02", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_AUTO_EXTRACTION_WORKER_ERR_01")
        logger.error("Auto extraction worker failed for root (see structured diagnostics)")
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
    _bolt_diag.trace("BOLT_PY_PY_CURL_START_AUTO_EXTRACT_FOLDER_CALL_01")
    data = request.get_json(silent=True) or {}
    root_folder_id = data.get("root_folder_id")
    root_folder_name = data.get("root_folder_name") or "Library folder"
    convert_hq = bool(data.get("convert_hq", False))
    if not root_folder_id:
        _bolt_diag.event("BOLT_PY_PY_CURL_START_AUTO_EXTRACT_FOLDER_RESPONSE_01", "warning")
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
    _bolt_diag.trace("BOLT_PY_PY_CURL_STOP_AUTO_EXTRACT_FOLDER_CALL_01")
    data = request.get_json(silent=True) or {}
    root_folder_id = data.get("root_folder_id")
    if not root_folder_id:
        _bolt_diag.event("BOLT_PY_PY_CURL_STOP_AUTO_EXTRACT_FOLDER_RESPONSE_01", "warning")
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
    _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_AUDIO_MANUAL_CALL_01")
    data = request.get_json(silent=True) or {}
    file_id = data.get('file_id')
    filename = data.get('filename')
    convert_hq = data.get('convert_hq', False)
    logger.info("extract_audio_manual")
    if not file_id or not filename:
        _bolt_diag.event("BOLT_PY_PY_CURL_EXTRACT_AUDIO_MANUAL_ERR_01", "warning")
        logger.warning("extract_audio_manual: missing parameters")
        _bolt_diag.event("BOLT_PY_PY_CURL_EXTRACT_AUDIO_MANUAL_RESPONSE_01", "warning")
        return jsonify({'success': False, 'error': 'Missing file ID or name'})
    with manual_extraction_lock:
        for existing_id, existing_controller in list(active_downloads.items()):
            if (
                getattr(existing_controller, "mode", None) == "extract"
                and getattr(existing_controller, "file_id", None) == file_id
                and not getattr(existing_controller, "is_cancelled", False)
            ):
                _bolt_diag.event("BOLT_PY_PY_CURL_EXTRACT_AUDIO_MANUAL_ERR_02", "warning")
                logger.warning("extract_audio_manual: already running (see structured diagnostics)")
                return jsonify({
                    'success': True,
                    'already_running': True,
                    'download_id': existing_id
                })
        download_id = f"ext_{uuid.uuid4().hex[:8]}"
    threading.Thread(target=extraction_task, args=(download_id, file_id, filename, socketio_instance, convert_hq), daemon=True).start()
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

def _normalize_subtitle_lang(raw_lang, raw_title, sub_idx):
    _bolt_diag.trace("BOLT_PY_PY_CURL_NORMALIZE_SUBTITLE_LANG_CALL_01")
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

def probe_subtitles_from_url(video_url, headers=None, controller=None, source_size=0):
    _bolt_diag.trace("BOLT_PY_PY_CURL_PROBE_SUBTITLES_FROM_URL_CALL_01")
    diag_started = _operation_start("BOLT_EXTRACTION_SUBTITLE_PROBE_STARTED")
    if not FFMPEG_AVAILABLE or not FFPROBE_AVAILABLE:
        _bolt_diag.event("BOLT_PY_PY_CURL_PROBE_SUBTITLES_FROM_URL_ERR_01", "error")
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
                _operation_end("BOLT_EXTRACTION_SUBTITLE_PROBE_PROCESS_FAILED", diag_started, "error", exit_code=probe.returncode, attempt=2)
                _bolt_diag.event("BOLT_PY_PY_CURL_PROBE_SUBTITLES_FROM_URL_ERR_02", "error")
                logger.error("Subtitle probe failed (see structured diagnostics)")
                return [], 0.0, 0
        probe_data = json.loads(probe.stdout or "{}")
        sub_streams = probe_data.get("streams", [])
        if not sub_streams:
            return [], 0.0, 0
        try:
            total_duration = float(probe_data.get("format", {}).get("duration") or 0)
        except (TypeError, ValueError):
            _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_SUBTITLES_FROM_URL_EXC_01", expected=False)
            total_duration = 0.0
        try:
            video_size_bytes = int(source_size or 0)
        except (TypeError, ValueError):
            _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_SUBTITLES_FROM_URL_EXC_02", expected=False)
            video_size_bytes = 0
        if video_size_bytes <= 0:
            try:
                video_size_bytes = int(probe_data.get("format", {}).get("size") or 0)
            except (TypeError, ValueError):
                _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_SUBTITLES_FROM_URL_EXC_03", expected=False)
                video_size_bytes = 0
        if video_size_bytes <= 0 and total_duration > 0:
            try:
                bit_rate = int(probe_data.get("format", {}).get("bit_rate") or 0)
                if bit_rate > 0:
                    video_size_bytes = int((bit_rate / 8.0) * total_duration)
            except (TypeError, ValueError):
                _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_SUBTITLES_FROM_URL_EXC_04", expected=False)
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
        _operation_end("BOLT_EXTRACTION_SUBTITLE_PROBE_COMPLETED", diag_started, "info", item_count=len(tracks))
        return tracks, total_duration, video_size_bytes
    except Exception:
        _operation_failure("BOLT_EXTRACTION_SUBTITLE_PROBE_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_SUBTITLES_FROM_URL_EXC_05", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_SUBTITLES_FROM_URL_ERR_03")
        logger.error("probe_subtitles_from_url failed (see structured diagnostics)")
        return [], 0.0, 0

def extract_subtitles_from_url(video_url, selected_tracks, total_duration=0.0, video_size_bytes=0,
                               socketio=None, download_id=None, headers=None,
                               controller=None, output_dir=None):
    _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_CALL_01")
    diag_started = _operation_start("BOLT_EXTRACTION_SUBTITLE_FFMPEG_STARTED")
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
    def cancelled():
        _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_CANCELLED_CALL_01")
        return bool(controller and controller.is_cancelled)
    try:
        output_paths = []
        map_args = []
        for track in selected_tracks:
            sub_path = os.path.join(target_dir, track["filename"])
            if os.path.exists(sub_path):
                try: os.remove(sub_path)
                except OSError: _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_EXC_01", expected=False); pass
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
                            except OSError: _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_EXC_02", expected=False); pass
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
                                _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_EXC_03", expected=False)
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
                                        _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_EXC_04", expected=False)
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
                                _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_EXC_05", expected=False)
                                process.kill(); process.wait(timeout=5)
                            _operation_end("BOLT_EXTRACTION_SUBTITLE_FFMPEG_TIMEOUT", diag_started, "error", attempt=attempt_no)
                            raise RuntimeError("Subtitle extraction timed out")
                finally:
                    selector.close()
                final_return_code = process.wait(timeout=10)
                if final_return_code == 0 and any(os.path.exists(p) and os.path.getsize(p) > 0 for p in output_paths):
                    break
                stderr_capture.seek(0)
                diag = stderr_capture.read().decode("utf-8", errors="replace")[-8000:].strip()
                _operation_end("BOLT_EXTRACTION_SUBTITLE_FFMPEG_PROCESS_FAILED", diag_started, "error", attempt=attempt_no, exit_code=final_return_code)
                _bolt_diag.event("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_ERR_01", "error")
                logger.error("Subtitle ffmpeg attempt (see structured diagnostics)")
            except Exception:
                _operation_failure("BOLT_EXTRACTION_SUBTITLE_FFMPEG_FAILED", diag_started, attempt=attempt_no)
                _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_EXC_06", expected=False)
                _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_ERR_02")
                logger.error("Subtitle ffmpeg attempt (see structured diagnostics)")
            finally:
                if controller:
                    controller.process = None
                if stderr_capture:
                    try: stderr_capture.close()
                    except Exception: _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_EXC_07", expected=False); pass

        extracted_paths = [p for p in output_paths if os.path.exists(p) and os.path.getsize(p) > 0]
        missed_tracks = max(0, len(selected_tracks) - len(extracted_paths))
        _operation_end("BOLT_EXTRACTION_SUBTITLE_FFMPEG_PARTIAL" if missed_tracks
                       else "BOLT_EXTRACTION_SUBTITLE_FFMPEG_COMPLETED", diag_started,
                       "warning" if missed_tracks else "info",
                       item_count=len(extracted_paths), failed_count=missed_tracks)
        return extracted_paths
    except Exception:
        _operation_failure("BOLT_EXTRACTION_SUBTITLE_FFMPEG_JOB_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_EXC_08", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_SUBTITLES_FROM_URL_ERR_03")
        logger.error("extract_subtitles_from_url failed (see structured diagnostics)")
        return []

def subtitle_extraction_task(download_id, file_id, filename, socketio):
    _bolt_diag.trace("BOLT_PY_PY_CURL_SUBTITLE_EXTRACTION_TASK_CALL_01")
    diag_started = _operation_start("BOLT_EXTRACTION_SUBTITLE_JOB_STARTED")
    logger.info("subtitle_extraction_task started: download_id")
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

    def emit_error(message):
        _bolt_diag.trace("BOLT_PY_PY_CURL_SUBTITLE_EXTRACTION_TASK_EMIT_ERROR_CALL_01")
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
            _operation_end("BOLT_EXTRACTION_SUBTITLE_DRIVE_UNAVAILABLE", diag_started, "warning")
            emit_error("Google Drive service unavailable")
            return
        file_meta = service.files().get(fileId=file_id, fields="parents,name,size").execute()
        parents = file_meta.get("parents") or []
        folder_id = parents[0] if parents else None
        source_size = int(file_meta.get("size") or 0)
        if not folder_id:
            _operation_end("BOLT_EXTRACTION_SUBTITLE_PARENT_MISSING", diag_started, "warning")
            emit_error("Parent folder not found")
            return
        if controller.is_cancelled:
            return
        creds = get_credentials()
        if not creds:
            _operation_end("BOLT_EXTRACTION_SUBTITLE_AUTH_UNAVAILABLE", diag_started, "warning")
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
            _operation_end("BOLT_EXTRACTION_SUBTITLE_NO_TEXT_STREAMS", diag_started, "warning")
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
                _operation_end("BOLT_EXTRACTION_SUBTITLE_SELECTION_TIMEOUT", diag_started, "warning")
                emit_error("Subtitle selection timed out.")
                return
            controller.selection_event.wait(timeout=1.0)

        if controller.is_cancelled:
            return

        chosen_indices = controller.selected_sub_indices or set()
        selected_tracks = [t for t in tracks if t["index"] in chosen_indices]
        if not selected_tracks:
            _operation_end("BOLT_EXTRACTION_SUBTITLE_NO_SELECTION", diag_started, "warning")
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
            _operation_end("BOLT_EXTRACTION_SUBTITLE_AUTH_UNAVAILABLE", diag_started, "warning")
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
            _operation_end("BOLT_EXTRACTION_SUBTITLE_NO_OUTPUT", diag_started, "warning")
            emit_error("Failed to extract selected subtitles.")
            return

        upload_service = get_gdrive_service()
        if not upload_service:
            _operation_end("BOLT_EXTRACTION_SUBTITLE_UPLOAD_UNAVAILABLE", diag_started, "warning")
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
            _bolt_diag.exception("BOLT_PY_PY_CURL_SUBTITLE_EXTRACTION_TASK_EXC_01", expected=False)
            _bolt_diag.exception("BOLT_PY_PY_CURL_SUBTITLE_EXTRACTION_TASK_ERR_01")
            logger.error("Failed checking existing subtitles in folder (see structured diagnostics)")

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
                    logger.info("Updated existing subtitle")
                except Exception:
                    _bolt_diag.exception("BOLT_PY_PY_CURL_SUBTITLE_EXTRACTION_TASK_EXC_02", expected=False)
                    _bolt_diag.exception("BOLT_PY_PY_CURL_SUBTITLE_EXTRACTION_TASK_ERR_02")
                    logger.error("Updating existing subtitle (see structured diagnostics)")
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
            _operation_end("BOLT_EXTRACTION_SUBTITLE_NO_UPLOADS", diag_started, "warning")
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
        missed_uploads = max(0, len(selected_tracks) - uploaded_count)
        _operation_end("BOLT_EXTRACTION_SUBTITLE_JOB_PARTIAL" if missed_uploads
                       else "BOLT_EXTRACTION_SUBTITLE_JOB_COMPLETED", diag_started,
                       "warning" if missed_uploads else "info",
                       item_count=uploaded_count, failed_count=missed_uploads)
        logger.info("subtitle_extraction_task completed")
    except Exception as e:
        _operation_failure("BOLT_EXTRACTION_SUBTITLE_JOB_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_SUBTITLE_EXTRACTION_TASK_EXC_03", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_SUBTITLE_EXTRACTION_TASK_ERR_03")
        logger.error("subtitle_extraction_task failed (see structured diagnostics)")
        emit_error(e)
    finally:
        if controller.is_cancelled:
            _operation_end("BOLT_EXTRACTION_SUBTITLE_JOB_CANCELLED", diag_started)
        if extraction_output_dir and os.path.isdir(extraction_output_dir):
            shutil.rmtree(extraction_output_dir, ignore_errors=True)
        active_downloads.pop(download_id, None)

@curl_bp.route("/extract_subs_manual", methods=["POST"])
def extract_subs_manual():
    _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_SUBS_MANUAL_CALL_01")
    data = request.get_json(silent=True) or {}
    file_id = data.get("file_id")
    filename = data.get("filename")
    if not file_id or not filename:
        _bolt_diag.event("BOLT_PY_PY_CURL_EXTRACT_SUBS_MANUAL_RESPONSE_01", "warning")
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
    threading.Thread(
        target=subtitle_extraction_task,
        args=(download_id, file_id, filename, socketio_instance),
        daemon=True
    ).start()
    return jsonify({"success": True, "download_id": download_id})

def safe_zip_name(name: str) -> str:
    _bolt_diag.trace("BOLT_PY_PY_CURL_SAFE_ZIP_NAME_CALL_01")
    name = (name or "").strip()
    name = re.sub(r'[<>:"/\|?*\x00- ]', "_", name)
    name = re.sub(r"\s+", " ", name).strip()
    return (name[:150]) or "download"
def _safe_extract_member_path(dest_root: str, member_name: str) -> str:
    _bolt_diag.trace("BOLT_PY_PY_CURL_SAFE_EXTRACT_MEMBER_PATH_CALL_01")
    dest_abs = os.path.abspath(dest_root)
    rel = member_name.replace("\\", "/").lstrip("/")
    target = os.path.abspath(os.path.join(dest_abs, rel))
    if not (target == dest_abs or target.startswith(dest_abs + os.sep)):
        safe_base = os.path.basename(rel) or "file"
        target = os.path.join(dest_abs, safe_base)
    return target

def extract_all_zips(zip_path: str, extract_root: str, controller=None, socketio=None,
                     download_id=None, display_name=None) -> list:
    """
    Recursively extract a ZIP and any nested ZIPs in chunks while emitting live
    unzipping progress (percentage, speed, ETA, extracted/total uncompressed size).
    Returns a list of all non-ZIP file paths (flat).
    """
    _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_ALL_ZIPS_CALL_01")
    diag_started = _operation_start("BOLT_EXTRACTION_ZIP_UNPACK_STARTED")
    logger.info("extract_all_zips: starting extraction")
    all_files = []
    title = display_name or os.path.splitext(os.path.basename(zip_path))[0]
    start_time = time.time()
    last_emit = 0.0
    prev_emit_time = start_time
    prev_extracted_bytes = 0
    extracted_bytes = 0
    total_unzip_bytes = 0
    chunk_size = 512 * 1024

    def emit_unzip_progress(force=False):
        _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_ALL_ZIPS_EMIT_UNZIP_PROGRESS_CALL_01")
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

    def extract_one(current_zip_path, current_root):
        _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_ALL_ZIPS_EXTRACT_ONE_CALL_01")
        nonlocal all_files, extracted_bytes, total_unzip_bytes
        logger.info("extract_one: extracting")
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
            logger.info("extract_one: found nested ZIP")
            nested_root = os.path.join(
                os.path.dirname(nz),
                f"_extracted_{os.path.splitext(os.path.basename(nz))[0]}"
            )
            os.makedirs(nested_root, exist_ok=True)
            extract_one(nz, nested_root)

    extract_one(zip_path, extract_root)
    if controller and controller.is_cancelled:
        _operation_end("BOLT_EXTRACTION_ZIP_UNPACK_CANCELLED", diag_started, "info", bytes_transferred=extracted_bytes)
        return []
    emit_unzip_progress(force=True)
    _operation_end("BOLT_EXTRACTION_ZIP_UNPACK_COMPLETED", diag_started, "info", bytes_transferred=extracted_bytes, item_count=len(all_files))
    logger.info(f"extract_all_zips: finished, found {len(all_files)} non-ZIP files")
    return all_files

def ensure_drive_folder(service, root_parent_id: str, relative_folder_path: str, cache: dict):
    """Create nested Drive folders for a relative path and return the final folder id."""
    _bolt_diag.trace("BOLT_PY_PY_CURL_ENSURE_DRIVE_FOLDER_CALL_01")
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
    _bolt_diag.trace("BOLT_PY_PY_CURL_ZIP_EXTRACTION_URL_TASK_CALL_01")
    diag_started = _operation_start("BOLT_EXTRACTION_ZIP_JOB_STARTED")
    zip_phase = "download"
    download_id = controller.download_id
    url = controller.url
    current_run_id = controller.active_run_id
    controller.mode = 'zip'
    logger.info("ZIP extraction started: download_id")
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
                _bolt_diag.exception("BOLT_PY_PY_CURL_ZIP_EXTRACTION_URL_TASK_EXC_01", expected=False)
                controller.determine_filename()
        raw_filename = controller.final_filename or 'download.zip'
        name_part, ext_part = os.path.splitext(raw_filename)
        if ext_part.lower() != '.zip':
            ext_part = '.zip'
        if len(name_part) > 150:
            name_part = name_part[:150]
        filename = name_part + ext_part
        controller.final_filename = filename
        logger.info("ZIP: final filename")
        main_folder_name = safe_zip_name(name_part)
        logger.info("ZIP: main folder")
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
        logger.info("ZIP: downloading")
        _bolt_diag.event("BOLT_TRANSFER_ZIP_DOWNLOAD_STARTED", "info", offset_bytes=resume_byte_pos)
        with controller.session.get(url, headers=dl_headers, stream=True, timeout=30) as r:
            _operation_end("BOLT_TRANSFER_ZIP_HTTP_RESPONSE", diag_started, "debug", status=r.status_code, offset_bytes=resume_byte_pos)
            r.raise_for_status()
            file_mode = 'ab' if r.status_code == 206 else 'wb'
            if resume_byte_pos > 0 and r.status_code != 206:
                _bolt_diag.event("BOLT_TRANSFER_ZIP_RESUME_RESET", "warning", status=r.status_code,
                                 offset_bytes=resume_byte_pos)
            if r.status_code != 206:
                resume_byte_pos = 0
            total_size = int(r.headers.get('content-length', 0)) + resume_byte_pos
            downloaded = resume_byte_pos
            start_time = time.time()
            last_emit = 0
            with open(zip_path, file_mode, buffering=1024 * 1024) as f:
                for chunk in r.iter_content(chunk_size=1024 * 1024):
                    if controller.is_cancelled:
                        _operation_end("BOLT_TRANSFER_ZIP_DOWNLOAD_CANCELLED", diag_started, "info", bytes_transferred=downloaded, total_bytes=total_size)
                        logger.info("ZIP: download cancelled by user")
                        return
                    if controller.is_paused or controller.active_run_id != current_run_id:
                        _operation_end("BOLT_TRANSFER_ZIP_DOWNLOAD_INTERRUPTED", diag_started, "info", bytes_transferred=downloaded, total_bytes=total_size)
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
        _operation_end("BOLT_TRANSFER_ZIP_DOWNLOAD_COMPLETED", diag_started, "info", bytes_transferred=downloaded, total_bytes=total_size)
        if not os.path.exists(zip_path) or os.path.getsize(zip_path) == 0:
            _operation_end("BOLT_EXTRACTION_ZIP_INPUT_EMPTY", diag_started, "error")
            raise Exception('Downloaded ZIP file not found or empty')
        if not zipfile.is_zipfile(zip_path):
            _operation_end("BOLT_EXTRACTION_ZIP_INPUT_INVALID", diag_started, "error")
            raise Exception('Downloaded file is not a valid ZIP archive')
        zip_phase = "extract"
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
        logger.info("ZIP: found")
        service = get_gdrive_service()
        if not service:
            raise Exception('Google Drive service unavailable')
        root_parent_id = get_or_create_downloads_folder()
        if not root_parent_id:
            raise Exception('Could not get/create root downloads folder')
        logger.info("ZIP: root folder ID")
        main_folder_meta = {
            'name': main_folder_name,
            'mimeType': 'application/vnd.google-apps.folder',
            'parents': [root_parent_id]
        }
        main_folder_id = service.files().create(body=main_folder_meta, fields='id').execute()['id']
        logger.info("ZIP: created main folder")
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
                logger.info("ZIP: created subfolder for '")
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
        zip_phase = "upload"
        _bolt_diag.event("BOLT_TRANSFER_ZIP_UPLOAD_STARTED",
                         total_bytes=total_upload_size, item_count=len(extracted_paths))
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
                logger.debug("ZIP: uploading")
                def upload_callback(status):
                    _bolt_diag.trace("BOLT_PY_PY_CURL_ZIP_EXTRACTION_URL_TASK_UPLOAD_CALLBACK_CALL_01")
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
                    logger.debug("ZIP: uploaded")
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
                    _bolt_diag.event("BOLT_PY_PY_CURL_ZIP_EXTRACTION_URL_TASK_ERR_01", "error")
                    logger.error("ZIP: upload failed (see structured diagnostics)")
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
        logger.info("ZIP: added main folder to history")
        download_history.extend(uploaded_items)
        sync_history_to_drive()
        logger.info(f"ZIP: history updated with {len(uploaded_items)} files")
        if socketio:
            socketio.emit('library_update')
            socketio.emit('download_complete', {
                'download_id': download_id,
                'filename': main_folder_name
            })
        missed_uploads = max(0, len(extracted_paths) - len(uploaded_items))
        _operation_end("BOLT_TRANSFER_ZIP_UPLOAD_PARTIAL" if missed_uploads
                       else "BOLT_EXTRACTION_ZIP_JOB_COMPLETED",
                       diag_started, "warning" if missed_uploads else "info",
                       item_count=len(uploaded_items), failed_count=missed_uploads)
        logger.info("ZIP extraction completed successfully")
    except zipfile.BadZipFile as e:
        _operation_failure("BOLT_EXTRACTION_ZIP_INVALID_ARCHIVE", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_ZIP_EXTRACTION_URL_TASK_EXC_02", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_ZIP_EXTRACTION_URL_TASK_ERR_02")
        logger.error("ZIP: BadZipFile exception (see structured diagnostics)")
        if socketio and not getattr(controller, 'is_cancelled', False):
            socketio.emit('download_error', {
                'download_id': download_id,
                'error': 'Invalid ZIP file'
            })
    except Exception as e:
        failure_code = {
            "download": "BOLT_TRANSFER_ZIP_DOWNLOAD_FAILED",
            "extract": "BOLT_EXTRACTION_ZIP_UNPACK_FAILED",
            "upload": "BOLT_TRANSFER_ZIP_UPLOAD_FAILED",
        }[zip_phase]
        _operation_failure(failure_code, diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_ZIP_EXTRACTION_URL_TASK_EXC_03", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_ZIP_EXTRACTION_URL_TASK_ERR_03")
        logger.error("ZIP: general exception (see structured diagnostics)")
        if socketio and not getattr(controller, 'is_cancelled', False):
            socketio.emit('download_error', {
                'download_id': download_id,
                'error': str(e)
            })
    finally:
        if controller.is_cancelled:
            _operation_end("BOLT_EXTRACTION_ZIP_JOB_CANCELLED", diag_started)
        elif controller.is_paused or controller.active_run_id != current_run_id:
            _operation_end("BOLT_EXTRACTION_ZIP_JOB_INTERRUPTED", diag_started)
        if not getattr(controller, 'is_paused', False):
            if zip_path and os.path.exists(zip_path):
                try: os.remove(zip_path)
                except OSError: _bolt_diag.exception("BOLT_PY_PY_CURL_ZIP_EXTRACTION_URL_TASK_EXC_04", expected=False); pass
            if extract_root and os.path.isdir(extract_root):
                shutil.rmtree(extract_root, ignore_errors=True)
            active_downloads.pop(download_id, None)

# ============================================================================
# DOWNLOAD CONTROLLER
# ============================================================================

class DownloadController:
    def __init__(self, download_id, url, filename_mode='original', custom_filename=None, mode='direct'):
        _bolt_diag.trace("BOLT_PY_PY_CURL_DOWNLOADCONTROLLER_INIT_CALL_01")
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
        _bolt_diag.trace("BOLT_PY_PY_CURL_DOWNLOADCONTROLLER_DETERMINE_FILENAME_CALL_01")
        if self.final_filename: return self.final_filename
        self.final_filename = get_smart_filename(self.url, response_headers, self.custom_filename)
        return self.final_filename

# ============================================================================
# TORRENT & SMART DOWNLOAD TASKS
# ============================================================================

def _extract_magnet_display_name(url):
    _bolt_diag.trace("BOLT_PY_PY_CURL_EXTRACT_MAGNET_DISPLAY_NAME_CALL_01")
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
        _bolt_diag.exception("BOLT_PY_PY_CURL_EXTRACT_MAGNET_DISPLAY_NAME_EXC_01", expected=False)
        pass
    return "Fetching Torrent Metadata..."

def _parse_aria2_torrent_files(info_output, root_name=""):
    _bolt_diag.trace("BOLT_PY_PY_CURL_PARSE_ARIA2_TORRENT_FILES_CALL_01")
    files = []
    if not info_output:
        return files
    lines = info_output.splitlines()
    in_files = False
    current_idx = None
    path_parts = []
    size_bytes = 0
    size_str = ""

    def flush():
        _bolt_diag.trace("BOLT_PY_PY_CURL_PARSE_ARIA2_TORRENT_FILES_FLUSH_CALL_01")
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
                        _bolt_diag.exception("BOLT_PY_PY_CURL_PARSE_ARIA2_TORRENT_FILES_EXC_01", expected=False)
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

def torrent_download_task(download_id, magnet_url, socketio):
    _bolt_diag.trace("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_CALL_01")
    diag_started = _operation_start("BOLT_TRANSFER_TORRENT_JOB_STARTED")
    def _fmt_bytes(size):
        _bolt_diag.trace("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_FMT_BYTES_CALL_01")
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
        _operation_end("BOLT_TRANSFER_TORRENT_TOOL_UNAVAILABLE", diag_started, "error")
        _bolt_diag.event("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_ERR_01", "error")
        logger.error("torrent_download_task: aria2c not installed")
        if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Aria2 not installed"})
        active_downloads.pop(download_id, None)
        return
    controller = active_downloads.get(download_id)
    if not controller:
        _operation_end("BOLT_TRANSFER_TORRENT_CONTROLLER_MISSING", diag_started, "error")
        _bolt_diag.event("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_ERR_02", "error")
        logger.error("torrent_download_task: controller not found (see structured diagnostics)")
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

    transfer_phase = "metadata"
    try:
        magnet_url = magnet_url.strip().strip("'").strip('"')
        initial_title = detected_filename or _extract_magnet_display_name(magnet_url)
        logger.info("torrent_download_task: starting")

        torrent_file_path = None
        if is_resuming and os.path.isdir(task_meta_dir):
            existing_torrents = glob.glob(os.path.join(task_meta_dir, "*.torrent"))
            if existing_torrents:
                torrent_file_path = existing_torrents[0]

        if not torrent_file_path:
            _bolt_diag.event("BOLT_TRANSFER_TORRENT_METADATA_STARTED", "info")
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
                    _operation_end("BOLT_TRANSFER_TORRENT_METADATA_HTTP_FAILED", diag_started, "warning")
                    _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_01", expected=False)
                    _bolt_diag.event("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_ERR_03", "warning")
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
                            _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_02", expected=False)
                            meta_proc.kill(); meta_proc.wait(timeout=5)
                        shutil.rmtree(task_meta_dir, ignore_errors=True)
                        active_downloads.pop(download_id, None)
                        return
                    if time.time() > meta_deadline:
                        meta_proc.terminate()
                        try: meta_proc.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_03", expected=False)
                            meta_proc.kill(); meta_proc.wait(timeout=5)
                        _operation_end("BOLT_TRANSFER_TORRENT_METADATA_TIMEOUT", diag_started, "error")
                        _bolt_diag.event("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_ERR_04", "error")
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
                    except: _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_04", expected=False); total_size_bytes = 0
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
                _operation_end("BOLT_TRANSFER_TORRENT_METADATA_READY", diag_started, "info", item_count=len(torrent_files), total_bytes=total_size_bytes)
                logger.info("torrent_download_task: metadata saved")
            except Exception as e:
                _operation_failure("BOLT_TRANSFER_TORRENT_METADATA_FAILED", diag_started)
                _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_05", expected=False)
                _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_ERR_05")
                logger.error("torrent_download_task: metadata parsing error (see structured diagnostics)")
        else:
            _operation_end("BOLT_TRANSFER_TORRENT_METADATA_MISSING", diag_started, "error")
            _bolt_diag.event("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_ERR_06", "error")
            logger.error("torrent_download_task: no torrent file found")
            if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Could not retrieve torrent metadata."})
            shutil.rmtree(task_meta_dir, ignore_errors=True)
            active_downloads.pop(download_id, None)
            return

        if controller.is_cancelled:
            if txt_path and os.path.exists(txt_path):
                try: os.remove(txt_path)
                except: _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_06", expected=False); pass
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
                    _operation_end("BOLT_TRANSFER_TORRENT_CONFIRM_TIMEOUT", diag_started, "warning")
                    if socketio:
                        socketio.emit("download_error", {"download_id": download_id, "error": "Torrent file selection timed out."})
                    return
                controller.selection_event.wait(timeout=1.0)

            if controller.is_cancelled:
                return

            chosen_indices = controller.selected_torrent_indices or set()
            selected_files = [f_item for f_item in torrent_files if f_item["index"] in chosen_indices]
            if not selected_files:
                _operation_end("BOLT_TRANSFER_TORRENT_NO_SELECTION", diag_started, "warning")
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

        transfer_phase = "download"
        torrent_download_started = time.monotonic()
        _bolt_diag.event("BOLT_TRANSFER_TORRENT_DOWNLOAD_STARTED",
                         item_count=len(selected_files), total_bytes=selected_total_bytes)
        process = subprocess.Popen(cmd_download, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
        controller.process = process
        logger.info("torrent_download_task: download started")
        for line in process.stdout:
            if controller.is_cancelled:
                process.terminate()
                break
            if controller.is_paused:
                process.terminate()
                try: process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_07", expected=False)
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
                            except: _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_08", expected=False); pass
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
                    _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_09", expected=False)
                    pass
        process.wait()
        if process.returncode != 0 and not controller.is_paused and not controller.is_cancelled:
            _operation_end("BOLT_TRANSFER_TORRENT_ARIA2_FAILED", torrent_download_started, "error",
                           exit_code=process.returncode, total_bytes=selected_total_bytes)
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
                except: _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_10", expected=False); pass
            active_downloads.pop(download_id, None)
            return

        final_path = os.path.join(DOWNLOAD_DIR, detected_filename)
        display_title = os.path.splitext(detected_filename)[0]
        if not os.path.exists(final_path):
            _operation_end("BOLT_TRANSFER_TORRENT_OUTPUT_MISSING", diag_started, "error")
            _bolt_diag.event("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_ERR_07", "error")
            logger.error("torrent_download_task: downloaded file missing (see structured diagnostics)")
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
            logger.info("torrent_download_task: created torrent folder")
        else:
            actual_upload_size = os.path.getsize(final_path)
        _operation_end("BOLT_TRANSFER_TORRENT_DOWNLOAD_COMPLETED" if process.returncode == 0
                       else "BOLT_TRANSFER_TORRENT_OUTPUT_AFTER_FAILED_DOWNLOAD",
                       torrent_download_started, "info" if process.returncode == 0 else "warning",
                       bytes_transferred=actual_upload_size, total_bytes=selected_total_bytes,
                       exit_code=process.returncode)
        transfer_phase = "upload"
        _bolt_diag.event("BOLT_TRANSFER_TORRENT_UPLOAD_STARTED", total_bytes=actual_upload_size,
                         item_count=len(file_list) if is_folder else 1)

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
                def folder_upload_callback(status):
                    _bolt_diag.trace("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_FOLDER_UPLOAD_CALLBACK_CALL_01")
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
            def file_upload_callback(status):
                _bolt_diag.trace("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_FILE_UPLOAD_CALLBACK_CALL_01")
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
                    logger.info("torrent_download_task: uploaded single file")
            expected_uploads = len(file_list) if is_folder else 1
            completed_uploads = len(uploaded_items) if is_folder else int(bool(drive_main_item))
            missed_uploads = max(0, expected_uploads - completed_uploads)
            _operation_end("BOLT_TRANSFER_TORRENT_UPLOAD_PARTIAL" if missed_uploads
                           else "BOLT_TRANSFER_TORRENT_UPLOAD_COMPLETED",
                           diag_started, "warning" if missed_uploads else "info",
                           item_count=completed_uploads, failed_count=missed_uploads)
            if os.path.exists(final_path):
                if os.path.isdir(final_path): shutil.rmtree(final_path)
                else: os.remove(final_path)
            if socketio:
                socketio.emit('library_update')
                socketio.emit("download_complete", {"download_id": download_id, "filename": display_title})
            logger.info("torrent_download_task: completed")
        else:
            if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Upload failed or cancelled"})
            if os.path.exists(final_path):
                if os.path.isdir(final_path): shutil.rmtree(final_path)
                else: os.remove(final_path)
        active_downloads.pop(download_id, None)
    except Exception as e:
        # Stable phase-specific failures; the caught exception is recorded by type.
        failure_code = {
            "metadata": "BOLT_TRANSFER_TORRENT_METADATA_FAILED",
            "download": "BOLT_TRANSFER_TORRENT_DOWNLOAD_FAILED",
            "upload": "BOLT_TRANSFER_TORRENT_UPLOAD_FAILED",
        }[transfer_phase]
        _operation_failure(failure_code, diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_11", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_ERR_08")
        logger.error("torrent_download_task: error (see structured diagnostics)")
        if socketio: socketio.emit("download_error", {"download_id": download_id, "error": str(e)})
        shutil.rmtree(task_meta_dir, ignore_errors=True)
        active_downloads.pop(download_id, None)
    finally:
        if controller.is_cancelled:
            _operation_end("BOLT_TRANSFER_TORRENT_JOB_CANCELLED", diag_started)
        elif controller.is_paused:
            _operation_end("BOLT_TRANSFER_TORRENT_JOB_PAUSED", diag_started)
        if not getattr(controller, "is_paused", False):
            if txt_path and os.path.exists(txt_path):
                try: os.remove(txt_path)
                except: _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_12", expected=False); pass
            if final_path and os.path.exists(final_path):
                try:
                    if os.path.isdir(final_path): shutil.rmtree(final_path)
                    else: os.remove(final_path)
                except: _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_13", expected=False); pass
            if os.path.exists(task_meta_dir):
                try: shutil.rmtree(task_meta_dir, ignore_errors=True)
                except: _bolt_diag.exception("BOLT_PY_PY_CURL_TORRENT_DOWNLOAD_TASK_EXC_14", expected=False); pass
def probe_direct_url(controller):
    _bolt_diag.trace("BOLT_PY_PY_CURL_PROBE_DIRECT_URL_CALL_01")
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
            _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_DIRECT_URL_EXC_01", expected=False)
            total_size = 0
        content_type = str(meta.get("mimeType") or "")
    else:
        resp_headers = {}
        try:
            head = controller.session.head(url, timeout=12, allow_redirects=True)
            if head.status_code < 400:
                resp_headers = head.headers
        except Exception:
            _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_DIRECT_URL_EXC_02", expected=False)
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
                _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_DIRECT_URL_EXC_03", expected=False)
                pass
        if not filename:
            filename = get_smart_filename(url, resp_headers, controller.custom_filename)
        content_type = str(resp_headers.get("content-type") or "").split(";")[0].strip()
        cr = resp_headers.get("content-range") or ""
        m_cr = re.search(r"/(\d+)$", cr)
        if m_cr:
            try: total_size = int(m_cr.group(1))
            except ValueError: _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_DIRECT_URL_EXC_04", expected=False); total_size = 0
        elif resp_headers.get("content-length"):
            try: total_size = int(resp_headers.get("content-length") or 0)
            except ValueError: _bolt_diag.exception("BOLT_PY_PY_CURL_PROBE_DIRECT_URL_EXC_05", expected=False); total_size = 0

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

def direct_download_task(controller, socketio):
    _bolt_diag.trace("BOLT_PY_PY_CURL_DIRECT_DOWNLOAD_TASK_CALL_01")
    diag_started = _operation_start("BOLT_TRANSFER_DIRECT_PREPARE_STARTED")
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
            _operation_end("BOLT_TRANSFER_DIRECT_PREPARE_CANCELLED", diag_started, "info")
            active_downloads.pop(download_id, None)
            return

        file_info = probe_direct_url(controller)
        if controller.is_cancelled:
            _operation_end("BOLT_TRANSFER_DIRECT_PREPARE_CANCELLED", diag_started, "info")
            active_downloads.pop(download_id, None)
            return

        _operation_end("BOLT_TRANSFER_DIRECT_PROBE_COMPLETED", diag_started, "info", total_bytes=file_info["size_bytes"])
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
                _operation_end("BOLT_TRANSFER_DIRECT_PREPARE_CANCELLED", diag_started, "info")
                active_downloads.pop(download_id, None)
                return
            if time.time() > wait_deadline:
                _operation_end("BOLT_TRANSFER_DIRECT_CONFIRM_TIMEOUT", diag_started, "warning")
                if socketio:
                    socketio.emit("download_error", {"download_id": download_id, "error": "Download confirmation timed out."})
                active_downloads.pop(download_id, None)
                return
            controller.selection_event.wait(timeout=1.0)

        if controller.is_cancelled:
            _operation_end("BOLT_TRANSFER_DIRECT_PREPARE_CANCELLED", diag_started, "info")
            active_downloads.pop(download_id, None)
            return

        _operation_end("BOLT_TRANSFER_DIRECT_CONFIRMED", diag_started, "info")
        controller.direct_selection_confirmed = True
        use_zip = bool(getattr(controller, "extract_zip", False))
        if use_zip:
            controller.mode = "zip"
            zip_extraction_url_task(controller, socketio)
        else:
            controller.mode = "direct"
            download_with_smart_filename(controller, socketio)
    except Exception as e:
        _operation_failure("BOLT_TRANSFER_DIRECT_PREPARE_FAILED", diag_started)
        _bolt_diag.exception("BOLT_PY_PY_CURL_DIRECT_DOWNLOAD_TASK_EXC_01", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_DIRECT_DOWNLOAD_TASK_ERR_01")
        logger.error("direct_download_task failed (see structured diagnostics)")
        if socketio and not controller.is_cancelled:
            socketio.emit("download_error", {"download_id": download_id, "error": str(e)})
        active_downloads.pop(download_id, None)

def download_with_smart_filename(controller, socketio_instance):
    _bolt_diag.trace("BOLT_PY_PY_CURL_DOWNLOAD_WITH_SMART_FILENAME_CALL_01")
    diag_started = _operation_start("BOLT_TRANSFER_DIRECT_DOWNLOAD_STARTED")
    downloaded = total_size = 0
    download_id = controller.download_id
    url = controller.url
    current_run_id = controller.active_run_id
    logger.info("download_with_smart_filename")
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
                _bolt_diag.exception("BOLT_PY_PY_CURL_DOWNLOAD_WITH_SMART_FILENAME_EXC_01", expected=False)
                controller.determine_filename()
        filename = controller.final_filename
        filepath = os.path.join(DOWNLOAD_DIR, filename)
        controller.local_filepath = filepath
        if controller.is_cancelled:
            _operation_end("BOLT_TRANSFER_DIRECT_DOWNLOAD_CANCELLED", diag_started)
            return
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
            _operation_end("BOLT_TRANSFER_DIRECT_HTTP_RESPONSE", diag_started, "debug", status=response.status_code, offset_bytes=resume_byte_pos)
            response.raise_for_status()
            file_mode = "ab" if response.status_code == 206 else "wb"
            if resume_byte_pos > 0 and response.status_code != 206:
                _bolt_diag.event("BOLT_TRANSFER_DIRECT_RESUME_RESET", "warning", status=response.status_code,
                                 offset_bytes=resume_byte_pos)
            if response.status_code != 206: resume_byte_pos = 0
            total_size = int(response.headers.get('content-length', 0)) + resume_byte_pos
            downloaded = resume_byte_pos
            with open(filepath, file_mode, buffering=1024*1024) as f:
                start_time = time.time()
                last_emit = 0
                for chunk in response.iter_content(chunk_size=1024*1024):
                    if controller.is_cancelled: break
                    if controller.is_paused or controller.active_run_id != current_run_id:
                        _operation_end("BOLT_TRANSFER_DIRECT_DOWNLOAD_INTERRUPTED", diag_started,
                                       bytes_transferred=downloaded, total_bytes=total_size)
                        return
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
            _operation_end("BOLT_TRANSFER_DIRECT_DOWNLOAD_CANCELLED", diag_started, "info", bytes_transferred=downloaded, total_bytes=total_size)
            if os.path.exists(filepath): os.remove(filepath)
            active_downloads.pop(download_id, None)
            return
        if not controller.is_paused and controller.active_run_id == current_run_id:
            _operation_end("BOLT_TRANSFER_DIRECT_DOWNLOAD_INCOMPLETE" if total_size and downloaded < total_size
                           else "BOLT_TRANSFER_DIRECT_DOWNLOAD_COMPLETED",
                           diag_started, "warning" if total_size and downloaded < total_size else "info",
                           bytes_transferred=downloaded, total_bytes=total_size)
        else:
            _operation_end("BOLT_TRANSFER_DIRECT_DOWNLOAD_INTERRUPTED", diag_started,
                           bytes_transferred=downloaded, total_bytes=total_size)
        if not controller.is_paused and controller.active_run_id == current_run_id:
            if socketio_instance:
                socketio_instance.emit("download_progress", {
                    "download_id": download_id, "filename": filename, "phase": "uploading",
                    "percentage": 0, "speed": "Starting upload...", "eta": "--", "downloaded": 0, "total_size": total_size
                })
            upload_start_time = time.time()
            last_upload_emit = 0
            def upload_callback(status):
                _bolt_diag.trace("BOLT_PY_PY_CURL_DOWNLOAD_WITH_SMART_FILENAME_UPLOAD_CALLBACK_CALL_01")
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
                _bolt_diag.event("BOLT_TRANSFER_DIRECT_UPLOAD_STARTED", "info", total_bytes=total_size)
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
                    _operation_end("BOLT_TRANSFER_DIRECT_JOB_COMPLETED", diag_started, "info", bytes_transferred=downloaded, total_bytes=total_size)
                    logger.info("download_with_smart_filename: completed")
                else:
                    raise Exception("Upload failed or cancelled.")
                active_downloads.pop(download_id, None)
            except Exception as e:
                _operation_failure("BOLT_TRANSFER_DIRECT_UPLOAD_FAILED", diag_started)
                _bolt_diag.exception("BOLT_PY_PY_CURL_DOWNLOAD_WITH_SMART_FILENAME_EXC_02", expected=False)
                _bolt_diag.exception("BOLT_PY_PY_CURL_DOWNLOAD_WITH_SMART_FILENAME_ERR_01")
                logger.error("download_with_smart_filename: upload error (see structured diagnostics)")
                if socketio_instance:
                    socketio_instance.emit("download_error", {"download_id": download_id, "error": f"Error: {str(e)}"})
                if os.path.exists(filepath): os.remove(filepath)
    except Exception as e:
        _operation_failure("BOLT_TRANSFER_DIRECT_DOWNLOAD_FAILED", diag_started, bytes_transferred=downloaded, total_bytes=total_size)
        _bolt_diag.exception("BOLT_PY_PY_CURL_DOWNLOAD_WITH_SMART_FILENAME_EXC_03", expected=False)
        _bolt_diag.exception("BOLT_PY_PY_CURL_DOWNLOAD_WITH_SMART_FILENAME_ERR_02")
        logger.error("download_with_smart_filename: error (see structured diagnostics)")
        if not controller.is_paused and not controller.is_cancelled:
            if socketio_instance:
                socketio_instance.emit("download_error", {"download_id": download_id, "error": str(e)})

# ============================================================================
# SYSTEM STATS, SOCKET EVENTS & LOCK API
# ============================================================================

def background_system_stats(socketio):
    _bolt_diag.trace("BOLT_PY_PY_CURL_BACKGROUND_SYSTEM_STATS_CALL_01")
    while True:
        try:
            mem = psutil.virtual_memory()
            socketio.emit('server_stats', {"ram": mem.percent})
            time.sleep(2)
        except:
            _bolt_diag.exception("BOLT_PY_PY_CURL_BACKGROUND_SYSTEM_STATS_EXC_01", expected=False)
            _bolt_diag.exception("BOLT_PY_PY_CURL_BACKGROUND_SYSTEM_STATS_ERR_01")
            logger.error("background_system_stats error (see structured diagnostics)")
            time.sleep(5)
def register_socket_events(socketio):
    _bolt_diag.trace("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_CALL_01")
    global socketio_instance
    socketio_instance = socketio
    threading.Thread(target=background_system_stats, args=(socketio,), daemon=True).start()
    @socketio.on('connect')
    def handle_connect():
        _bolt_diag.trace("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CONNECT_CALL_01")
        logger.info("Socket connected")
    @socketio.on('request_active_downloads')
    def handle_request_active_downloads():
        _bolt_diag.trace("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_REQUEST_ACTIVE_DOWNLOADS_CALL_01")
        logger.info("request_active_downloads")
        if active_downloads:
            for did, c in list(active_downloads.items()):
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
    if preview_guard.enabled():
        # Register only connect/read-only status handlers in the QA server.
        return
    try:
        _restore_youtube_queue()
    except Exception:
        _bolt_diag.exception("BOLT_YOUTUBE_QUEUE_RESTORE_FAILED", expected=False)
    @socketio.on('start_download')
    def handle_start(data):
        _bolt_diag.trace("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_START_CALL_01")
        did = str(uuid.uuid4())
        url = data.get('url', '').strip()
        mode = data.get('mode', 'direct')
        extract_zip = bool(data.get('extract_zip', False))
        logger.info("start_download")
        if url.lower().startswith('magnet:') or url.lower().endswith('.torrent'):
            mode = 'torrent'
        else:
            mode = 'direct'
        c = DownloadController(did, url, data.get('filename_mode'), data.get('custom_filename'), mode)
        c.initial_extract_zip = extract_zip
        active_downloads[did] = c
        if mode == 'torrent':
            threading.Thread(target=torrent_download_task, args=(did, url, socketio), daemon=True).start()
        else:
            threading.Thread(target=direct_download_task, args=(c, socketio), daemon=True).start()
    @socketio.on('pause_download')
    def handle_pause(data):
        _bolt_diag.trace("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_PAUSE_CALL_01")
        did = data.get('download_id')
        logger.info("pause_download")
        if did in active_downloads:
            c = active_downloads[did]
            if c.mode == 'youtube':
                try:
                    _pause_youtube_controller(c)
                except Exception:
                    _bolt_diag.exception("BOLT_YOUTUBE_QUEUE_PAUSE_FAILED", expected=False)
            else:
                c.is_paused = True
            emit('download_paused', {'download_id': did, 'silent': False})
    @socketio.on('resume_download')
    def handle_resume(data):
        _bolt_diag.trace("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_RESUME_CALL_01")
        did = data.get('download_id')
        logger.info("resume_download")
        if did in active_downloads:
            c = active_downloads[did]
            if c.mode == 'youtube':
                try:
                    _resume_youtube_controller(c)
                except Exception:
                    _bolt_diag.exception("BOLT_YOUTUBE_QUEUE_RESUME_FAILED", expected=False)
                    emit("download_error", {"download_id": did, "error": "Could not resume YouTube job."})
                return
            c.is_paused = False
            c.active_run_id = str(uuid.uuid4())
            if c.mode == 'torrent':
                threading.Thread(target=torrent_download_task, args=(did, c.url, socketio), daemon=True).start()
            elif c.mode == 'zip':
                threading.Thread(target=zip_extraction_url_task, args=(c, socketio), daemon=True).start()
            else:
                threading.Thread(target=download_with_smart_filename, args=(c, socketio), daemon=True).start()
    @socketio.on('cancel_download')
    def handle_cancel(data):
        _bolt_diag.trace("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CANCEL_CALL_01")
        did = data.get('download_id')
        logger.info("cancel_download")
        if did in active_downloads:
            c = active_downloads[did]
            if c.mode == 'youtube':
                try:
                    _cancel_youtube_controller(c)
                except Exception:
                    _bolt_diag.exception("BOLT_YOUTUBE_QUEUE_CANCEL_FAILED", expected=False)
                return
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
                    _bolt_diag.exception("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CANCEL_EXC_01", expected=False)
                    _bolt_diag.exception("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CANCEL_ERR_01")
                    logger.error("Cleanup error for cancelled paused torrent (see structured diagnostics)")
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
                    _bolt_diag.exception("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CANCEL_EXC_02", expected=False)
                    _bolt_diag.exception("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CANCEL_ERR_02")
                    logger.error("Cleanup error for cancelled paused direct/zip (see structured diagnostics)")
                active_downloads.pop(did, None)
    @socketio.on('confirm_direct_download')
    def handle_confirm_direct_download(data):
        _bolt_diag.trace("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CONFIRM_DIRECT_DOWNLOAD_CALL_01")
        did = data.get('download_id')
        extract_zip = bool(data.get('extract_zip', False))
        custom_name = (data.get('custom_filename') or '').strip()
        logger.info("confirm_direct_download")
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
    def handle_confirm_sub_extraction(data):
        _bolt_diag.trace("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CONFIRM_SUB_EXTRACTION_CALL_01")
        did = data.get('download_id')
        selected = data.get('selected_indices') or []
        logger.info("confirm_sub_extraction")
        c = active_downloads.get(did)
        if c and getattr(c, 'mode', None) == 'extract_sub':
            valid_indices = set()
            for item in selected:
                try:
                    valid_indices.add(int(item))
                except (TypeError, ValueError):
                    _bolt_diag.exception("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CONFIRM_SUB_EXTRACTION_EXC_01", expected=False)
                    pass
            c.selected_sub_indices = valid_indices
            ev = getattr(c, 'selection_event', None)
            if ev:
                ev.set()
    @socketio.on('confirm_audio_extraction')
    def handle_confirm_audio_extraction(data):
        _bolt_diag.trace("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CONFIRM_AUDIO_EXTRACTION_CALL_01")
        did = data.get('download_id')
        selected = data.get('selected_indices') or []
        logger.info("confirm_audio_extraction")
        c = active_downloads.get(did)
        if c and getattr(c, 'mode', None) == 'extract':
            valid_indices = set()
            for item in selected:
                try:
                    valid_indices.add(int(item))
                except (TypeError, ValueError):
                    _bolt_diag.exception("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CONFIRM_AUDIO_EXTRACTION_EXC_01", expected=False)
                    pass
            c.selected_audio_indices = valid_indices
            ev = getattr(c, 'selection_event', None)
            if ev:
                ev.set()
    @socketio.on('confirm_torrent_download')
    def handle_confirm_torrent_download(data):
        _bolt_diag.trace("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CONFIRM_TORRENT_DOWNLOAD_CALL_01")
        did = data.get('download_id')
        selected = data.get('selected_indices') or []
        logger.info("confirm_torrent_download")
        c = active_downloads.get(did)
        if c and getattr(c, 'mode', None) == 'torrent':
            valid_indices = set()
            for item in selected:
                try:
                    valid_indices.add(int(item))
                except (TypeError, ValueError):
                    _bolt_diag.exception("BOLT_PY_PY_CURL_REGISTER_SOCKET_EVENTS_HANDLE_CONFIRM_TORRENT_DOWNLOAD_EXC_01", expected=False)
                    pass
            c.selected_torrent_indices = valid_indices
            ev = getattr(c, 'selection_event', None)
            if ev:
                ev.set()
@curl_bp.route('/get_locks', methods=['GET'])
def get_locks():
    """Return the current list of locked folder IDs."""
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_LOCKS_CALL_01")
    return jsonify(get_locked_folders())
@curl_bp.route('/toggle_lock', methods=['POST'])
def toggle_lock():
    """Toggle lock status for a folder and return updated list."""
    _bolt_diag.trace("BOLT_PY_PY_CURL_TOGGLE_LOCK_CALL_01")
    data = request.get_json()
    folder_id = data.get('folder_id')
    if not folder_id:
        _bolt_diag.event("BOLT_PY_PY_CURL_TOGGLE_LOCK_RESPONSE_01", "warning")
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
def get_stream_settings_route():
    _bolt_diag.trace("BOLT_PY_PY_CURL_GET_STREAM_SETTINGS_ROUTE_CALL_01")
    with _stream_settings_lock:
        current = dict(stream_settings)
    return jsonify({
        'success': True,
        'settings': current,
        'defaults': DEFAULT_STREAM_SETTINGS,
        'bounds': STREAM_SETTINGS_BOUNDS
    })

@curl_bp.route('/stream_settings', methods=['POST'])
def save_stream_settings_route():
    _bolt_diag.trace("BOLT_PY_PY_CURL_SAVE_STREAM_SETTINGS_ROUTE_CALL_01")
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
            _bolt_diag.exception("BOLT_PY_PY_CURL_SAVE_STREAM_SETTINGS_ROUTE_EXC_01", expected=False)
            _bolt_diag.exception("BOLT_PY_PY_CURL_SAVE_STREAM_SETTINGS_ROUTE_ERR_01")
            logger.error("Failed saving stream_settings.json (see structured diagnostics)")
            _bolt_diag.event("BOLT_PY_PY_CURL_SAVE_STREAM_SETTINGS_ROUTE_RESPONSE_01", "warning")
            return jsonify({'success': False, 'error': str(e)}), 500
    return jsonify({'success': True, 'settings': updated})
