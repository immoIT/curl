# ==========================================
# curl.py - SECTIONS 1 TO 10
# ==========================================

from flask import Blueprint, request, render_template, jsonify, Response, stream_with_context
from flask_socketio import emit
import requests
import os
import uuid
import time
import re
import json
import mimetypes
import psutil
import threading
import tempfile
import yt_dlp
import io
import shutil
import subprocess
import glob
import zipfile
from datetime import datetime, timedelta
from urllib.parse import urlparse, unquote, parse_qs
from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build
from googleapiclient.http import MediaFileUpload, MediaIoBaseDownload

curl_bp = Blueprint('curl', __name__)

socketio_instance = None

# ==========================================
# 1. SYSTEM & DEPENDENCY CHECKS
# ==========================================
try:
    import cv2
    OPENCV_AVAILABLE = True
except ImportError:
    cv2 = None
    OPENCV_AVAILABLE = False

ARIA2_AVAILABLE = shutil.which("aria2c") is not None
FFMPEG_AVAILABLE = shutil.which("ffmpeg") is not None
FFPROBE_AVAILABLE = shutil.which("ffprobe") is not None

VIDEO_EXTENSIONS = ('.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.flv', '.3gp', '.wmv', '.ts')
DOWNLOAD_DIR = "downloads"
COOKIES_FILE = "cookies.txt"
HISTORY_FILENAME = "bolt_history.json"
TOKEN_PATH = 'token.json'
SCOPES = ['https://www.googleapis.com/auth/drive']

active_downloads = {}
download_history = []

# ==========================================
# 2. GOOGLE DRIVE AUTHENTICATION
# ==========================================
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

# ==========================================
# 3. HISTORY MANAGEMENT
# ==========================================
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
            download_history = json.load(fh)
        else:
            download_history = []
    except Exception:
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
        pass

load_history_from_drive()

# ==========================================
# 4. UTILITY FUNCTIONS
# ==========================================

if not os.path.exists(DOWNLOAD_DIR):
    try:
        os.makedirs(DOWNLOAD_DIR)
    except Exception:
        pass

VIDEO_FORMATS = {"360p": "134", "480p": "135", "720p": "136", "1080p": "137"}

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
        file = service.files().get(fileId=file_id, fields="name, mimeType, size, videoMediaMetadata").execute()
        return file
    except Exception:
        return {"name": "Unknown"}

# --- UPDATED: Local Extraction with Progress (All Tracks + m4a Fix) ---
def extract_audio_silent(video_path, socketio=None, download_id=None, total_size=0):
    if not FFMPEG_AVAILABLE or not FFPROBE_AVAILABLE: return []
    extracted_files = []
    
    try:
        # 1. Get Duration & Stream Info
        try:
            cmd_dur = ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", video_path]
            duration_output = subprocess.check_output(cmd_dur).decode('utf-8').strip()
            total_duration = float(duration_output)
        except:
            total_duration = 0

        probe_cmd = ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_streams", "-select_streams", "a", video_path]
        try:
            probe_output = subprocess.check_output(probe_cmd).decode('utf-8')
            probe_data = json.loads(probe_output)
            audio_streams = probe_data.get('streams', [])
        except:
            return []

        if not audio_streams: return []

        # 2. Build ONE Command for ALL Tracks (Single Pass)
        # Start command: ffmpeg -i video.mp4 -vn (no video)
        cmd = ["ffmpeg", "-y", "-i", video_path, "-vn"]
        
        base_name = os.path.splitext(os.path.basename(video_path))[0]
        
        for i, stream in enumerate(audio_streams):
            extension = ".m4a"
            lang = stream.get('tags', {}).get('language', f'Track-{i+1}')
            
            # Sanitize language tag for filename
            lang = "".join([c for c in lang if c.isalnum() or c in ('-', '_')])
            
            audio_filename = f"audio-track-{lang}{extension}"
            audio_path = os.path.join(DOWNLOAD_DIR, audio_filename)
            
            # Append output mapping for this track to the SAME command
            # -map 0:a:0 -> Output 1, -map 0:a:1 -> Output 2, etc.
            cmd.extend([
                "-map", f"0:a:{i}", 
                "-c:a", "aac",       # Convert to AAC
                "-b:a", "192k",      # 192k Bitrate
                audio_path
            ])
            extracted_files.append(audio_path)

        # 3. Run FFmpeg ONCE
        process = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
        
        last_emit = 0
        while True:
            line = process.stderr.readline()
            if not line and process.poll() is not None: break
            
            if line and socketio and download_id and total_duration > 0:
                if "time=" in line:
                    now = time.time()
                    if now - last_emit >= 0.5:
                        try:
                            time_match = re.search(r"time=(\d+):(\d+):(\d+)\.(\d+)", line)
                            if time_match:
                                h, m, s, ms = map(int, time_match.groups())
                                current_sec = h*3600 + m*60 + s + ms/100.0
                                
                                percent = (current_sec / total_duration) * 100
                                percent = min(max(percent, 0), 99)
                                
                                processed_fake = int(total_size * (percent / 100)) if total_size else 0
                                
                                socketio.emit("download_progress", {
                                    "download_id": download_id,
                                    "filename": f"Extracting {len(audio_streams)} Audio Tracks", # Updated Filename
                                    "phase": "extracting",
                                    "percentage": percent,
                                    "speed": "Multi-Track Processing...",
                                    "eta": "--",
                                    "downloaded": processed_fake,
                                    "total_size": total_size
                                })
                                last_emit = now
                        except: pass

        process.wait()
        
        # Return only files that were successfully created
        return [f for f in extracted_files if os.path.exists(f) and os.path.getsize(f) > 0]

    except Exception as e:
        print(f"Extraction Error: {e}")
        return []



# --- UPDATED: URL Streaming Extraction (Robust + m4a Fix) ---
def extract_audio_from_url(video_url, socketio=None, download_id=None, headers=None):
    if not FFMPEG_AVAILABLE or not FFPROBE_AVAILABLE: return []
    
    # 1. Resolve Redirects & Prepare Headers
    final_url = video_url
    final_headers_args = []
    
    if headers:
        header_str = ""
        for k, v in headers.items():
            header_str += f"{k}: {v}\r\n"
        if header_str:
            final_headers_args = ["-headers", header_str]
    
    try:
        req_headers = headers if headers else {}
        with requests.get(video_url, headers=req_headers, stream=True, allow_redirects=True, timeout=10) as r:
            final_url = r.url
    except:
        pass 

    extracted_files = []
    try:
        # 2. Probe Duration
        total_duration = 0
        try:
            cmd_dur = ["ffprobe", "-v", "error"] + final_headers_args + ["-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", final_url]
            duration_output = subprocess.check_output(cmd_dur).decode('utf-8').strip()
            total_duration = float(duration_output)
        except: pass

        # 3. Get Audio Streams
        probe_cmd = ["ffprobe", "-v", "quiet"] + final_headers_args + ["-print_format", "json", "-show_streams", "-select_streams", "a", final_url]
        try:
            probe_output = subprocess.check_output(probe_cmd).decode('utf-8')
            probe_data = json.loads(probe_output)
            audio_streams = probe_data.get('streams', [])
        except:
            return [] 

        if not audio_streams: return []

        # 4. Build Multi-Output Command
        # Start the command with input
        cmd = ["ffmpeg", "-y"] + final_headers_args + ["-i", final_url, "-vn"]
        
        for i, stream in enumerate(audio_streams):
            # Force .m4a extension
            extension = ".m4a"
            lang = stream.get('tags', {}).get('language', f'Track{i+1}')
            
            audio_filename = f"audio-track-{lang}{extension}"
            audio_path = os.path.join(DOWNLOAD_DIR, audio_filename)
            
            # UPDATED MAPPING: Map stream -> Encode AAC -> Output File
            cmd.extend([
                "-map", f"0:a:{i}", 
                "-c:a", "aac",       # Encode to AAC
                "-b:a", "192k",      # Bitrate
                audio_path
            ])
            extracted_files.append(audio_path)

        # 5. Run FFmpeg
        process = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
        
        last_emit = 0
        while True:
            line = process.stderr.readline()
            if not line and process.poll() is not None: break
            
            if line and socketio and download_id and total_duration > 0:
                if "time=" in line:
                    now = time.time()
                    if now - last_emit >= 0.5:
                        try:
                            time_match = re.search(r"time=(\d+):(\d+):(\d+)\.(\d+)", line)
                            if time_match:
                                h, m, s, ms = map(int, time_match.groups())
                                current_sec = h*3600 + m*60 + s + ms/100.0
                                percent = (current_sec / total_duration) * 100
                                percent = min(max(percent, 0), 99)
                                
                                socketio.emit("download_progress", {
                                    "download_id": download_id,
                                    "filename": f"Extracting {len(audio_streams)} Audio Tracks",
                                    "phase": "extracting",
                                    "percentage": percent,
                                    "speed": "Streaming & Converting...",
                                    "eta": "--",
                                    "downloaded": "Processing", 
                                    "total_size": "Unknown"
                                })
                                last_emit = now
                        except: pass
        
        process.wait()
        # Filter out 0 byte files
        return [f for f in extracted_files if os.path.exists(f) and os.path.getsize(f) > 0]

    except Exception as e:
        print(f"Stream Error: {e}")
        return []


def upload_file_to_drive(filepath, filename, download_id, progress_callback=None, parent_id=None):
    service = get_gdrive_service()
    if not service: return None
    try:
        if not parent_id:
            safe_name = os.path.splitext(filename)[0]
            folder_name = f"{safe_name}_{uuid.uuid4().hex[:6]}"
            folder_metadata = {'name': folder_name, 'mimeType': 'application/vnd.google-apps.folder'}
            folder = service.files().create(body=folder_metadata, fields='id').execute()
            parent_id = folder.get('id')
        file_metadata = {'name': filename, 'parents': [parent_id]}
        media = MediaFileUpload(filepath, resumable=True, chunksize=2*1024*1024)
        
        drive_req = service.files().create(body=file_metadata, media_body=media, fields='id, webViewLink, webContentLink')
        response = None
        while response is None:
            if download_id in active_downloads and active_downloads[download_id].is_cancelled:
                return None
            status, response = drive_req.next_chunk()
            if status and progress_callback:
                progress_callback(status)
        try:
            service.permissions().create(fileId=response.get('id'), body={'type': 'anyone', 'role': 'reader'}).execute()
        except: pass
        response['folder_id'] = parent_id
        return response
    except Exception:
        return None

def delete_drive_file(file_id):
    service = get_gdrive_service()
    if not service: return False
    try:
        service.files().delete(fileId=file_id).execute()
        return True
    except Exception:
        return False

def srt_to_vtt(srt_content):
    try:
        text = srt_content.decode('utf-8', errors='ignore').replace('\r\n', '\n')
        text = re.sub(r'(\d{2}:\d{2}:\d{2}),(\d{3})', r'\1.\2', text)
        return "WEBVTT\n\n" + text
    except: return "WEBVTT\n\n"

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
    except: pass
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
    except: return "--"

# ==========================================
# 5. PAGE ROUTES
# ==========================================
@curl_bp.route("/", methods=["GET"])
def index():
    return render_template('curl.html', active_view='dashboard')

@curl_bp.route("/direct", methods=["GET"])
def direct_view():
    return render_template('curl.html', active_view='direct')

@curl_bp.route("/drive", methods=["GET"])
def drive_view():
    return render_template('curl.html', active_view='drive')

@curl_bp.route("/youtube", methods=["GET"])
def youtube_view():
    return render_template('curl.html', active_view='youtube')

@curl_bp.route("/torrent", methods=["GET"])
def torrent_view():
    return render_template('curl.html', active_view='torrent')

@curl_bp.route("/healthz", methods=["GET"])
def healthz():
    return jsonify({"status": "ok"}), 200

# ==========================================
# 6. YOUTUBE LOGIC
# ==========================================
@curl_bp.route('/youtube/fetch_info', methods=['POST'])
def fetch_info():
    data = request.get_json()
    url = data.get('url')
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
            return jsonify({
                'success': True, 
                'title': info.get("title"), 
                'thumbnail': info.get("thumbnail"), 
                'duration': time.strftime('%H:%M:%S', time.gmtime(duration)), 
                'formats': available
            })
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)})

@curl_bp.route('/youtube/download_and_upload', methods=['POST'])
def youtube_download_task():
    data = request.get_json()
    url = data.get('url')
    res = data.get('resolution')
    if not url or not res: 
        return jsonify(success=False, error="Invalid request")
    download_id = f"yt_{int(time.time())}"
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
            
            # --- PHASE: EXTRACTION ---
            extracted_audio_paths = []
            if filename.lower().endswith(VIDEO_EXTENSIONS):
                if socketio_instance:
                    socketio_instance.emit("download_progress", {
                        "download_id": download_id, "filename": filename, "phase": "extracting",
                        "percentage": 100, "speed": "Processing Audio...", "eta": "--", 
                        "downloaded": total_size, "total_size": total_size
                    })
                extracted_audio_paths = extract_audio_silent(filepath)
            
            # --- PHASE: UPLOAD MAIN FILE ---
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
                    "storage": "drive",
                    "has_audio": False  # Default to False until proven otherwise
                }
                
                # --- PHASE: UPLOAD EXTRACTED AUDIO (Updated Logic) ---
                if extracted_audio_paths:
                    successful_uploads = 0
                    for audio_path in extracted_audio_paths:
                        # Skip 0 byte files (though helper already filtered them)
                        if os.path.getsize(audio_path) == 0:
                            if os.path.exists(audio_path): os.remove(audio_path)
                            continue
                            
                        a_name = os.path.basename(audio_path)
                        res = upload_file_to_drive(audio_path, a_name, "silent_upload", progress_callback=None, parent_id=parent_folder_id)
                        
                        if res: successful_uploads += 1
                        if os.path.exists(audio_path): os.remove(audio_path)
                    
                    # Only mark as True if at least one audio file uploaded successfully
                    if successful_uploads > 0:
                        new_entry['has_audio'] = True
                
                download_history.append(new_entry)
                sync_history_to_drive()
                if os.path.exists(filepath): os.remove(filepath)
                if socketio_instance:
                    socketio_instance.emit('library_update')
                    socketio_instance.emit("download_complete", {"download_id": download_id, "filename": filename})
            else:
                 if socketio_instance:
                    socketio_instance.emit("download_error", {"download_id": download_id, "error": "Upload cancelled or failed"})
            active_downloads.pop(download_id, None)
        except Exception as e:
            if filepath and os.path.exists(filepath): os.remove(filepath)
            if socketio_instance:
                socketio_instance.emit("download_error", {"download_id": download_id, "error": str(e)})
            active_downloads.pop(download_id, None)
    threading.Thread(target=task, daemon=True).start()
    return jsonify(success=True)

# ==========================================
# 7. FILENAME & METADATA DETECTION
# ==========================================
@curl_bp.route("/detect_filename", methods=["POST"])
def detect_filename_route():
    data = request.get_json()
    url = data.get('url', '')
    if not url: return jsonify({'success': False})
    if url.lower().startswith('magnet:'):
        return jsonify({'success': True, 'filename': 'Torrent Download'})
    gid = extract_gdrive_id(url)
    if gid:
        meta = get_file_metadata(gid)
        name = meta.get('name')
        if name and name != "Unknown": return jsonify({'success': True, 'filename': name})
    try:
        head = requests.head(url, timeout=5, allow_redirects=True)
        name = extract_filename_from_headers(head.headers)
        if not name: name = extract_filename_from_url(url)
        return jsonify({'success': True, 'filename': name})
    except:
        return jsonify({'success': True, 'filename': get_smart_filename(url)})

# ==========================================
# 8. FILE MANAGEMENT
# ==========================================
@curl_bp.route("/list_files", methods=["GET"])
def list_files_route():
    visible_files = [f for f in download_history if not f['name'].startswith('audio-track-') and not '_audio_' in f['name']]
    return jsonify({'files': list(reversed(visible_files))})

@curl_bp.route("/delete_file", methods=["POST"])
def delete_file_route():
    data = request.get_json()
    file_id = data.get('file_id') 
    global download_history
    if not file_id: return jsonify({'success': False, 'error': 'No File ID provided'}), 400
    target_file = next((f for f in download_history if f.get('gdrive_id') == file_id), None)
    if target_file:
        folder_id = target_file.get('folder_id')
        if folder_id: delete_drive_file(folder_id)
        else: delete_drive_file(file_id)
        try:
            path = os.path.join(DOWNLOAD_DIR, target_file['name'])
            if os.path.exists(path): 
                if os.path.isdir(path): shutil.rmtree(path)
                else: os.remove(path)
            meta_path = os.path.join(DOWNLOAD_DIR, f"{target_file['name']}_meta.txt")
            if os.path.exists(meta_path): os.remove(meta_path)
        except Exception: pass
        if folder_id: download_history = [f for f in download_history if f.get('folder_id') != folder_id]
        else: download_history = [f for f in download_history if f.get('gdrive_id') != file_id]
        sync_history_to_drive() 
        return jsonify({'success': True})
    return jsonify({'success': False, 'error': 'File not found'})

# ==========================================
# 9. SUBTITLES & AUDIO
# ==========================================
@curl_bp.route("/upload_sub", methods=["POST"])
def upload_sub():
    if 'file' not in request.files: return jsonify({'success': False, 'error': 'No file'})
    file = request.files['file']
    if file.filename == '': return jsonify({'success': False, 'error': 'No file'})
    filename = file.filename
    save_path = os.path.join(DOWNLOAD_DIR, filename)
    file.save(save_path)
    try:
        drive_file = upload_file_to_drive(save_path, filename, "sub_upload")
        if os.path.exists(save_path): os.remove(save_path)
        if drive_file:
            return jsonify({'success': True, 'name': filename, 'file_id': drive_file.get('id')})
        return jsonify({'success': False, 'error': 'Upload failed'})
    except Exception as e:
        if os.path.exists(save_path): os.remove(save_path)
        return jsonify({'success': False, 'error': str(e)})

@curl_bp.route("/get_subs", methods=["GET"])
def get_subs():
    return jsonify([])

@curl_bp.route("/upload_sub_url", methods=["POST"])
def upload_sub_url():
    data = request.get_json()
    url = data.get('url')
    if not url: return jsonify({'success': False, 'error': 'No URL'})
    try:
        r = requests.get(url, timeout=10)
        filename = extract_filename_from_url(url)
        if not filename.endswith(('.srt', '.vtt', '.ass')):
            filename += ".srt"
        save_path = os.path.join(DOWNLOAD_DIR, filename)
        with open(save_path, 'wb') as f:
            f.write(r.content)
        drive_file = upload_file_to_drive(save_path, filename, "sub_url_upload")
        if os.path.exists(save_path): os.remove(save_path)
        if drive_file:
            return jsonify({'success': True, 'name': filename, 'file_id': drive_file.get('id')})
        return jsonify({'success': False, 'error': 'Drive upload failed'})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)})

@curl_bp.route("/get_folder_audio/<file_id>", methods=["GET"])
def get_folder_audio(file_id):
    service = get_gdrive_service()
    if not service: return jsonify([])
    try:
        file_meta = service.files().get(fileId=file_id, fields='parents').execute()
        parents = file_meta.get('parents', [])
        if not parents: return jsonify([])
        
        parent_id = parents[0]
        # Query ko behtar kiya gaya hai taaki sirf audio files aur extracted tracks mile
        query = f"'{parent_id}' in parents and trashed = false"
        results = service.files().list(q=query, fields="files(id, name, mimeType)").execute()
        files = results.get('files', [])
        
        audio_tracks = []
        for f in files:
            # Check if it's an audio file or an extracted track from FFmpeg
            is_audio_mime = "audio" in f.get('mimeType', '').lower()
            is_extracted_track = "audio-track-" in f.get('name', '').lower()
            
            if (is_audio_mime or is_extracted_track) and f['id'] != file_id:
                audio_tracks.append({"name": f['name'], "id": f['id']})
        
        return jsonify(audio_tracks)
    except Exception as e:
        print(f"Error in get_folder_audio: {e}")
        return jsonify([])


# ==========================================
# 10. MEDIA STREAMING & METADATA
# ==========================================
@curl_bp.route("/video_meta/<file_id>", methods=["GET"])
def get_video_meta(file_id):
    creds = get_credentials()
    if not creds: return jsonify({'error': 'Unauthorized'}), 401
    stream_url = f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media"
    headers = {"Authorization": f"Bearer {creds.token}"}
    try:
        tmp_path = None
        if OPENCV_AVAILABLE:
            with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as tmp_file:
                tmp_path = tmp_file.name
                with requests.get(stream_url, headers=headers, stream=True) as r:
                    for chunk in r.iter_content(chunk_size=4096):
                        tmp_file.write(chunk)
                        if tmp_file.tell() > 10 * 1024 * 1024: break
        width, height = 0, 0
        source = 'metadata'
        if OPENCV_AVAILABLE and tmp_path:
            try:
                cap = cv2.VideoCapture(tmp_path)
                if cap.isOpened():
                    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
                    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
                    cap.release()
                    source = 'opencv_probe'
            except: pass
        if tmp_path and os.path.exists(tmp_path): os.remove(tmp_path)
        if width == 0 or height == 0:
            meta = get_file_metadata(file_id)
            video_meta = meta.get('videoMediaMetadata', {})
            width = video_meta.get('width', 0)
            height = video_meta.get('height', 0)
            source = 'metadata_fallback'
        return jsonify({'width': width, 'height': height, 'source': source})
    except Exception as e:
        return jsonify({'width': 0, 'height': 0, 'error': str(e)})

@curl_bp.route('/download_drive/<file_id>')
def download_drive(file_id):
    return stream_drive_content(file_id, as_attachment=True)

@curl_bp.route('/stream_drive/<file_id>')
def stream_drive(file_id):
    return stream_drive_content(file_id, as_attachment=False)

def stream_drive_content(file_id, as_attachment=False):
    creds = get_credentials()
    if not creds: return "Credentials error", 401
    meta = get_file_metadata(file_id)
    raw_name = meta.get('name', 'downloaded_file')
    filename = raw_name.lower()
    url = f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media"
    headers = {"Authorization": f"Bearer {creds.token}"}
    range_header = request.headers.get('Range', None)
    if not as_attachment and range_header: headers['Range'] = range_header
    req = requests.get(url, headers=headers, stream=True)
    if not as_attachment and filename.endswith('.srt'):
        return Response(srt_to_vtt(req.content), content_type="text/vtt")
    content_type = req.headers.get("Content-Type")
    if filename.endswith('.vtt'): content_type = "text/vtt"
    excluded_headers = ['content-encoding', 'transfer-encoding', 'connection', 'authorization', 'content-disposition']
    if not as_attachment and filename.endswith('.srt'): excluded_headers.append('content-length')
    response_headers = [(n, v) for (n, v) in req.headers.items() if n.lower() not in excluded_headers]
    ascii_name = raw_name.replace('"', '')
    disposition = 'attachment' if as_attachment else 'inline'
    response_headers.append(('Content-Disposition', f'{disposition}; filename="{ascii_name}"'))
    return Response(stream_with_context(req.iter_content(chunk_size=65536)), status=req.status_code, headers=response_headers, content_type=content_type)

@curl_bp.route('/stream/<filename>')
def stream_file(filename):
    file_path = os.path.join(DOWNLOAD_DIR, filename)
    if not os.path.exists(file_path): return "File not found", 404
    return Response(open(file_path, "rb"), mimetype=mimetypes.guess_type(file_path)[0])

# ==========================================
# 11. MANUAL EXTRACTION TASK (Continued)
# ==========================================

# --- UPDATED: Direct Library Extraction (Streaming) ---
def extraction_task(download_id, file_id, filename, socketio):
    controller = DownloadController(download_id, f"drive://{file_id}", mode='extract')
    active_downloads[download_id] = controller
    
    target_entry = next((f for f in download_history if f.get('gdrive_id') == file_id), None)
    folder_id = target_entry.get('folder_id') if target_entry else None

    try:
        # Phase 1: Connect
        if socketio:
            socketio.emit("download_progress", {
                "download_id": download_id, "filename": filename, "phase": "extracting",
                "percentage": 0, "speed": "Connecting to Drive...", "eta": "--", 
                "downloaded": 0, "total_size": "Stream"
            })

        creds = get_credentials()
        if not creds:
            if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Auth Failed"})
            return

        headers = {"Authorization": f"Bearer {creds.token}"}
        drive_url = f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media"
        
        # Phase 2: Stream Extract (No Download)
        # Note: extract_audio_from_url now filters out 0-byte files internally
        extracted_paths = extract_audio_from_url(drive_url, socketio, download_id, headers=headers)
        
        if not extracted_paths:
            if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Extraction failed or 0 bytes found"})
            return

        # Phase 3: Upload Extracts
        total_extracts = len(extracted_paths)
        successful_uploads = 0 # Counter for valid uploads

        for i, audio_path in enumerate(extracted_paths):
            if controller.is_cancelled: break
            
            # Double check size just in case
            if os.path.getsize(audio_path) == 0:
                try: os.remove(audio_path)
                except: pass
                continue

            a_name = os.path.basename(audio_path)
            a_size = os.path.getsize(audio_path)
            
            if socketio:
                socketio.emit("download_progress", {
                    "download_id": download_id, "filename": a_name, "phase": "uploading",
                    "percentage": ((i) / total_extracts) * 100, "speed": f"Uploading {i+1}/{total_extracts}", 
                    "eta": "--", "downloaded": 0, "total_size": a_size
                })

            res = upload_file_to_drive(audio_path, a_name, download_id, parent_id=folder_id)
            
            if res:
                successful_uploads += 1
                download_history.append({
                    "name": a_name, "size": a_size, "date": datetime.now().strftime("%Y-%m-%d %H:%M"),
                    "gdrive_id": res.get("id"), "gdrive_link": res.get("webViewLink"),
                    "folder_id": folder_id, "storage": "drive"
                })
            
            if os.path.exists(audio_path): os.remove(audio_path)

        # UPDATED LOGIC: Only show tick mark if we actually uploaded valid audio
        if target_entry and successful_uploads > 0: 
            target_entry['has_audio'] = True
            
        sync_history_to_drive()
        
        if socketio:
            socketio.emit("download_complete", {"download_id": download_id, "filename": filename})
            socketio.emit("library_update")

    except Exception as e:
        if socketio: socketio.emit("download_error", {"download_id": download_id, "error": str(e)})
    finally:
        active_downloads.pop(download_id, None)

@curl_bp.route("/extract_audio_manual", methods=["POST"])
def extract_audio_manual():
    data = request.get_json()
    file_id = data.get('file_id')
    filename = data.get('filename')
    
    if not file_id or not filename:
        return jsonify({'success': False, 'error': 'Missing file ID or name'})
    
    download_id = f"ext_{uuid.uuid4().hex[:6]}"
    threading.Thread(target=extraction_task, args=(download_id, file_id, filename, socketio_instance), daemon=True).start()
    return jsonify({'success': True, 'download_id': download_id})

# ==========================================
# 12. DOWNLOAD CONTROLLER & TASKS
# ==========================================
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

# --- UPDATED: Torrent Logic (DL -> Upload -> Extract -> Delete) ---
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
        if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Aria2 not installed"})
        active_downloads.pop(download_id, None)
        return

    controller = active_downloads.get(download_id)
    if not controller: return
    
    meta_dir = os.path.join(DOWNLOAD_DIR, ".meta")
    txt_path = None
    final_path = None 
    original_folder_path = None 
    detected_filename = None

    try:
        magnet_url = magnet_url.strip().strip("'").strip('"')
        os.makedirs(meta_dir, exist_ok=True)
        cmd_meta = ["aria2c", "--bt-metadata-only=true", "--bt-save-metadata=true", "--dir=" + meta_dir, "--log-level=error", magnet_url]
        
        if controller.is_cancelled: 
            active_downloads.pop(download_id, None)
            return
            
        try:
            subprocess.run(cmd_meta, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=90)
        except subprocess.TimeoutError:
            if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Timeout fetching metadata."})
            active_downloads.pop(download_id, None)
            return
            
        if controller.is_cancelled:
            active_downloads.pop(download_id, None)
            return

        list_of_torrents = glob.glob(os.path.join(meta_dir, "*.torrent"))
        detected_filename = "Unknown Torrent"
        detected_size_str = "Unknown"
        total_size_bytes = 0
        torrent_file_path = max(list_of_torrents, key=os.path.getctime) if list_of_torrents else None
        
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
            except Exception: pass

        if controller.is_cancelled:
            if txt_path and os.path.exists(txt_path): 
                try: os.remove(txt_path)
                except: pass
            active_downloads.pop(download_id, None)
            return

        source_arg = torrent_file_path if torrent_file_path else magnet_url
        cmd_download = ["aria2c", "--dir=" + DOWNLOAD_DIR, "--seed-time=0", "--summary-interval=1", "--max-connection-per-server=16", "--file-allocation=none", "--continue=true", source_arg]
        process = subprocess.Popen(cmd_download, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
        controller.process = process 
        
        for line in process.stdout:
            if controller.is_cancelled:
                process.terminate()
                break
            if controller.is_paused:
                process.terminate()
                return 
            if "(" in line and "%)" in line:
                try:
                    pct_match = re.search(r'\((\d+)%\)', line)
                    spd_match = re.search(r'(?:SPD|DL):([^ ]+)', line) 
                    if pct_match:
                        pct = int(pct_match.group(1))
                        raw_speed = spd_match.group(1) if spd_match else "0B"
                        status_data = {
                            "download_id": download_id, "filename": detected_filename, "phase": "downloading", "mode": "torrent",
                            "percentage": pct, "speed": raw_speed + "/s", "eta": "--",
                            "downloaded": 0, "total_size": detected_size_str, "seeds": 0, "leechers": 0
                        }
                        controller.last_status = status_data
                        if socketio: socketio.emit("download_progress", status_data)
                except: pass
        process.wait()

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
        upload_name = detected_filename
        actual_upload_size = 0

        if os.path.isdir(final_path):
            original_folder_path = final_path 
            zip_filename = final_path + ".zip"
            upload_name = upload_name + ".zip"
            
            shutil.make_archive(final_path, 'zip', final_path)
            final_path = zip_filename
            
            if os.path.exists(original_folder_path):
                shutil.rmtree(original_folder_path)
                original_folder_path = None 

        if os.path.exists(final_path): actual_upload_size = os.path.getsize(final_path)

        if socketio: socketio.emit("download_progress", {
            "download_id": download_id, "filename": upload_name, "phase": "uploading", "mode": "torrent", 
            "percentage": 0, "speed": "Starting upload...", "eta": "--", "total_size": format_bytes_val(actual_upload_size)
        })
        
        upload_start_time = time.time()
        last_upload_emit = 0
        
        def upload_callback(status):
            nonlocal last_upload_emit
            now = time.time()
            if now - last_upload_emit >= 0.5:
                u_bytes = int(status.progress() * actual_upload_size)
                elapsed = now - upload_start_time
                speed = u_bytes / max(elapsed, 0.1)
                socketio.emit("download_progress", {
                    "download_id": download_id, "filename": upload_name, "phase": "uploading", "mode": "torrent",
                    "percentage": int(status.progress() * 100), "speed": format_speed(speed),
                    "eta": format_time((actual_upload_size - u_bytes) / speed if speed > 0 else 0),
                    "downloaded": format_bytes_val(u_bytes), "total_size": format_bytes_val(actual_upload_size)
                })
                last_upload_emit = now

        drive_file = upload_file_to_drive(final_path, upload_name, download_id, upload_callback)
        
        if drive_file:
            global download_history
            parent_folder_id = drive_file.get('folder_id')
            new_entry = { 
                "name": upload_name, "size": actual_upload_size, "date": datetime.now().strftime("%Y-%m-%d %H:%M"), 
                "gdrive_id": drive_file.get("id"), "gdrive_link": drive_file.get("webViewLink"), 
                "folder_id": parent_folder_id, "storage": "drive", "has_audio": False 
            }
            download_history.append(new_entry)
            
            extracted_audio_paths = []
            if final_path.lower().endswith(VIDEO_EXTENSIONS):
                if socketio:
                    socketio.emit("download_progress", {
                        "download_id": download_id, "filename": upload_name, "phase": "extracting",
                        "percentage": 100, "speed": "Processing Audio...", "eta": "--",
                        "downloaded": actual_upload_size, "total_size": format_bytes_val(actual_upload_size)
                    })
                
                # Using the updated silent extraction logic
                extracted_audio_paths = extract_audio_silent(final_path, socketio, download_id, actual_upload_size)
                
                if extracted_audio_paths:
                    target_entry = next((f for f in download_history if f.get('gdrive_id') == drive_file.get("id")), None)
                    
                    successful_audio_uploads = 0
                    total_extracts = len(extracted_audio_paths)
                    
                    for i, audio_path in enumerate(extracted_audio_paths):
                        # Skip 0 byte files
                        if os.path.getsize(audio_path) == 0:
                            try: os.remove(audio_path)
                            except: pass
                            continue

                        a_name = os.path.basename(audio_path)
                        a_size = os.path.getsize(audio_path)
                        
                        if socketio:
                            socketio.emit("download_progress", {
                                "download_id": download_id, "filename": a_name, "phase": "uploading",
                                "percentage": ((i+1) / total_extracts) * 100, "speed": f"Uploading Audio {i+1}/{total_extracts}",
                                "eta": "--", "downloaded": 0, "total_size": format_bytes_val(a_size)
                            })

                        res = upload_file_to_drive(audio_path, a_name, "silent_upload", progress_callback=None, parent_id=parent_folder_id)
                        
                        if os.path.exists(audio_path): os.remove(audio_path)
                        
                        if res:
                            successful_audio_uploads += 1
                            audio_entry = {
                                "name": a_name, "size": a_size, "date": datetime.now().strftime("%Y-%m-%d %H:%M"),
                                "gdrive_id": res.get("id"), "gdrive_link": res.get("webViewLink"),
                                "folder_id": parent_folder_id, "storage": "drive"
                            }
                            download_history.append(audio_entry)

                    # Update tick mark logic
                    if target_entry and successful_audio_uploads > 0:
                        target_entry['has_audio'] = True

            sync_history_to_drive()
            
            if os.path.exists(final_path): 
                if os.path.isdir(final_path): shutil.rmtree(final_path)
                else: os.remove(final_path)

            if socketio: 
                socketio.emit('library_update')
                socketio.emit("download_complete", {"download_id": download_id, "filename": upload_name})
        else:
            if socketio: socketio.emit("download_error", {"download_id": download_id, "error": "Main File Upload failed"})
            if os.path.exists(final_path): os.remove(final_path)
            
        active_downloads.pop(download_id, None)

    except Exception as e:
        if socketio: socketio.emit("download_error", {"download_id": download_id, "error": str(e)})
        active_downloads.pop(download_id, None)
    finally:
        if original_folder_path and os.path.exists(original_folder_path):
            try: shutil.rmtree(original_folder_path)
            except: pass
        if final_path and os.path.exists(final_path):
            try:
                if os.path.isdir(final_path): shutil.rmtree(final_path)
                else: os.remove(final_path)
            except: pass
        if txt_path and os.path.exists(txt_path):
            try: os.remove(txt_path)
            except: pass

# --- UPDATED: Direct Download Logic (DL -> Upload -> Extract -> Delete) ---
def download_with_smart_filename(controller, socketio_instance):
    download_id = controller.download_id
    url = controller.url
    current_run_id = controller.active_run_id
    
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
            except: controller.determine_filename()
            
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
                drive_file = upload_file_to_drive(filepath, filename, download_id, progress_callback=upload_callback)
                
                if drive_file:
                    parent_folder_id = drive_file.get('folder_id')
                    global download_history
                    new_entry = {
                        'name': filename, 'size': total_size, 'date': datetime.now().strftime('%Y-%m-%d %H:%M'),
                        'gdrive_id': drive_file.get('id'), 'gdrive_link': drive_file.get('webViewLink'),
                        'folder_id': parent_folder_id, 'storage': 'drive', 'has_audio': False
                    }
                    download_history.append(new_entry)

                    extracted_audio_paths = []
                    if filename.lower().endswith(VIDEO_EXTENSIONS):
                        if socketio_instance:
                            socketio_instance.emit("download_progress", {
                                "download_id": download_id, "filename": filename, "phase": "extracting",
                                "percentage": 0, "speed": "Starting Extract...", "eta": "--", 
                                "downloaded": 0, "total_size": total_size
                            })
                        
                        extracted_audio_paths = extract_audio_silent(filepath, socketio_instance, download_id, total_size)
                        
                        if extracted_audio_paths:
                            target_entry = next((f for f in download_history if f.get('gdrive_id') == drive_file.get("id")), None)
                            
                            successful_audio_count = 0
                            total_extracts = len(extracted_audio_paths)
                            
                            for i, audio_path in enumerate(extracted_audio_paths):
                                # Skip 0 byte files
                                if os.path.getsize(audio_path) == 0:
                                    try: os.remove(audio_path)
                                    except: pass
                                    continue

                                a_name = os.path.basename(audio_path)
                                a_size = os.path.getsize(audio_path)
                                
                                if socketio_instance:
                                    socketio_instance.emit("download_progress", {
                                        "download_id": download_id, "filename": a_name, "phase": "uploading",
                                        "percentage": ((i+1) / total_extracts) * 100, "speed": f"Uploading Audio {i+1}/{total_extracts}", 
                                        "eta": "--", "downloaded": 0, "total_size": a_size
                                    })
                                
                                res = upload_file_to_drive(audio_path, a_name, "silent_upload", progress_callback=None, parent_id=parent_folder_id)
                                
                                if os.path.exists(audio_path): os.remove(audio_path)
                                
                                if res:
                                    successful_audio_count += 1
                                    audio_entry = {
                                        "name": a_name, "size": a_size, "date": datetime.now().strftime("%Y-%m-%d %H:%M"),
                                        "gdrive_id": res.get("id"), "gdrive_link": res.get("webViewLink"),
                                        "folder_id": parent_folder_id, "storage": "drive"
                                    }
                                    download_history.append(audio_entry)
                            
                            # Only set Flag if uploads succeeded
                            if target_entry and successful_audio_count > 0:
                                target_entry['has_audio'] = True

                    sync_history_to_drive() 
                    
                    if os.path.exists(filepath): os.remove(filepath)
                    
                    if socketio_instance:
                        socketio_instance.emit('library_update') 
                        socketio_instance.emit("download_complete", {"download_id": download_id, "filename": filename})
                
                else: 
                    raise Exception("Upload failed or cancelled.")
                    
                active_downloads.pop(download_id, None)

            except Exception as e:
                if socketio_instance:
                    socketio_instance.emit("download_error", {"download_id": download_id, "error": f"Error: {str(e)}"})
                if os.path.exists(filepath): os.remove(filepath)
                
    except Exception as e:
        if not controller.is_paused and not controller.is_cancelled:
            if socketio_instance:
                socketio_instance.emit("download_error", {"download_id": download_id, "error": str(e)})

# ==========================================
# 13. BACKGROUND TASKS
# ==========================================
def background_system_stats(socketio):
    while True:
        try:
            mem = psutil.virtual_memory()
            socketio.emit('server_stats', {"ram": mem.percent})
            time.sleep(2) 
        except: time.sleep(5)

def background_cleanup_task():
    while True:
        try:
            time.sleep(3600)  
            now = datetime.now()
            global download_history
            kept_files = []
            files_deleted = 0
            for file_entry in download_history:
                try:
                    entry_date = datetime.strptime(file_entry['date'], "%Y-%m-%d %H:%M")
                    age_seconds = (now - entry_date).total_seconds()
                    if age_seconds > 86400: 
                        if file_entry.get('gdrive_id'): delete_drive_file(file_entry['gdrive_id'])
                        files_deleted += 1
                    else: kept_files.append(file_entry)
                except: kept_files.append(file_entry)
            if files_deleted > 0:
                download_history = kept_files
                sync_history_to_drive() 
        except Exception: time.sleep(60)

# ==========================================
# 14. SOCKET EVENTS
# ==========================================
def register_socket_events(socketio):
    global socketio_instance
    socketio_instance = socketio
    threading.Thread(target=background_system_stats, args=(socketio,), daemon=True).start()
    threading.Thread(target=background_cleanup_task, daemon=True).start()
    @socketio.on('connect')
    def handle_connect():
        if active_downloads:
            for did, c in active_downloads.items():
                if not c.is_cancelled:
                    if c.last_status: emit('download_progress', c.last_status)
                    elif c.is_paused: emit('download_paused', {'download_id': did})
    @socketio.on('start_download')
    def handle_start(data):
        did = str(uuid.uuid4())
        url = data.get('url', '').strip()
        mode = data.get('mode', 'direct')
        if url.lower().startswith('magnet:') or url.lower().endswith('.torrent'): mode = 'torrent'
        c = DownloadController(did, url, data.get('filename_mode'), data.get('custom_filename'), mode)
        active_downloads[did] = c
        if mode == 'torrent':
             threading.Thread(target=torrent_download_task, args=(did, url, socketio), daemon=True).start()
        else:
            emit('download_progress', {
                'download_id': did, 'filename': 'Starting...', 'phase': 'downloading', 'percentage': 0,
                'speed': '0 B/s', 'eta': '--', 'downloaded': 0, 'total_size': 0
            })
            threading.Thread(target=download_with_smart_filename, args=(c, socketio)).start()
    @socketio.on('pause_download')
    def handle_pause(data):
        if data['download_id'] in active_downloads:
            active_downloads[data['download_id']].is_paused = True
            active_downloads[data['download_id']].active_run_id = str(uuid.uuid4())
            emit('download_paused', {'download_id': data['download_id']})
    @socketio.on('resume_download')
    def handle_resume(data):
        if data['download_id'] in active_downloads:
            c = active_downloads[data['download_id']]
            c.is_paused = False
            c.active_run_id = str(uuid.uuid4())
            if c.mode == 'torrent': pass 
            else: threading.Thread(target=download_with_smart_filename, args=(c, socketio)).start()
    @socketio.on('cancel_download')
    def handle_cancel(data):
        did = data['download_id']
        if did in active_downloads:
            c = active_downloads[did]
            c.is_cancelled = True
            if hasattr(c, 'process') and c.process: c.process.terminate()
            if c.is_paused:
                if c.final_filename:
                    try: 
                        p = os.path.join(DOWNLOAD_DIR, c.final_filename)
                        if os.path.exists(p): 
                            if os.path.isdir(p): shutil.rmtree(p)
                            else: os.remove(p)
                    except: pass
                active_downloads.pop(did, None)
