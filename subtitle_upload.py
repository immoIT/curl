"""Drive subtitle uploads: bounded text, exact video folder, inherited permissions."""
import io
import re
from pathlib import PurePosixPath

MAX_SUBTITLE_BYTES = 8 * 1024 * 1024
SUPPORTED_EXTENSIONS = {".srt", ".vtt", ".ass", ".ssa"}
FOLDER_ID = re.compile(r"^[A-Za-z0-9_-]{1,250}$")

class SubtitleInputError(ValueError):
    pass

class SubtitleParentError(ValueError):
    pass

def checked_subtitle(file):
    name = file.filename or ""
    # Preserve ordinary Unicode filenames but reject any path component.
    if not name.strip() or len(name.encode("utf-8")) > 240 or name != name.strip():
        raise SubtitleInputError("Invalid subtitle filename")
    if "/" in name or "\\" in name or ":" in name or any(ord(c) < 32 or ord(c) == 127 for c in name):
        raise SubtitleInputError("Invalid subtitle filename")
    ext = PurePosixPath(name).suffix.lower()
    if ext not in SUPPORTED_EXTENSIONS:
        raise SubtitleInputError("Supported subtitles: SRT, VTT, ASS and SSA")
    payload = file.stream.read(MAX_SUBTITLE_BYTES + 1)
    if not payload or len(payload) > MAX_SUBTITLE_BYTES:
        raise SubtitleInputError("Subtitle is empty or exceeds 8 MiB")
    try:
        text = payload.decode("utf-16" if payload.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig")
    except UnicodeError:
        # Legacy subtitle editors often save Windows-1252 text.
        text = payload.decode("cp1252", errors="replace")
    if any(ord(c) < 32 and c not in "\r\n\t" for c in text):
        raise SubtitleInputError("Subtitle must contain supported text")
    # Require the defining structure and at least one actual cue.
    if ext == ".srt":
        valid = re.search(r"(?m)^\s*\d{1,3}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{1,3}:\d{2}:\d{2}[,.]\d{3}", text)
    elif ext == ".vtt":
        valid = (re.match(r"^WEBVTT(?:[ \t][^\r\n]*)?(?:\r?\n|$)", text)
                 and re.search(r"(?m)^\s*(?:\d{1,3}:)?\d{2}:\d{2}\.\d{3}\s*-->\s*(?:\d{1,3}:)?\d{2}:\d{2}\.\d{3}", text))
    else:
        valid = (re.search(r"(?mi)^\s*\[Events\]\s*$", text)
                 and re.search(r"(?mi)^\s*Dialogue:\s*[^\r\n]+", text))
    if not valid:
        raise SubtitleInputError("Subtitle content does not match its file format")
    return name, payload, "text/vtt" if ext == ".vtt" else "text/plain"

def existing_parent(service, video_file_id):
    if not FOLDER_ID.fullmatch(video_file_id):
        raise SubtitleParentError("Invalid video file ID")
    meta = service.files().get(fileId=video_file_id, fields="parents,trashed").execute()
    parents = meta.get("parents") or []
    # Never guess a root or a Downloads fallback if Drive metadata is ambiguous.
    if meta.get("trashed") or len(parents) != 1 or not FOLDER_ID.fullmatch(str(parents[0])):
        raise SubtitleParentError("Video folder could not be determined")
    return parents[0]

def upload_subtitle(service, video_file_id, file, media_factory):
    name, payload, mime = checked_subtitle(file)
    parent_id = existing_parent(service, video_file_id)
    # File bytes stay in a bounded buffer. No client-controlled filesystem path
    # and no Google Drive permissions write: inherit the video's folder ACL.
    media = media_factory(io.BytesIO(payload), mimetype=mime, resumable=False)
    created = service.files().create(
        body={"name": name, "parents": [parent_id]},
        media_body=media, fields="id,name"
    ).execute()
    if not created or not created.get("id"):
        raise RuntimeError("Drive subtitle upload not confirmed")
    return {"success": True, "name": created.get("name") or name, "file_id": created["id"]}

def list_subtitles(service, video_file_id):
    parent_id = existing_parent(service, video_file_id)
    tracks = {}
    token = None
    seen = set()
    while True:
        params = {"q": f"'{parent_id}' in parents and trashed = false",
                  "fields": "nextPageToken, files(id, name, mimeType)", "pageSize": 1000}
        if token:
            params["pageToken"] = token
        result = service.files().list(**params).execute()
        for file in result.get("files", []):
            name = file.get("name", "")
            fid = file.get("id")
            if name and fid and (PurePosixPath(name.lower()).suffix in SUPPORTED_EXTENSIONS
                                 or "text/vtt" in file.get("mimeType", "")):
                tracks[fid] = {"name": name, "id": fid}
        token = result.get("nextPageToken")
        if not token:
            return list(tracks.values())
        if token in seen:
            raise RuntimeError("Drive subtitle pagination repeated")
        seen.add(token)
