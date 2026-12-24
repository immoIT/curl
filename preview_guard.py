"""Application-side read-only guard for the manually started GitHub QA server.

The OAuth credential is still a production credential. The guard prevents this
app's Drive mutation requests and transfer jobs in preview mode; it is not a
replacement for a separately scoped read-only Google credential.
"""
import os


def enabled():
    return os.getenv("BOLT_PREVIEW_READ_ONLY", "0") == "1"


def token_path():
    return os.environ.get("BOLT_TOKEN_PATH") or "token.json"


def read_only_request(http, postproc, uri, method="GET", body=None, headers=None,
                      methodId=None, resumable=None):
    # googleapiclient invokes requestBuilder before sending a Drive API call.
    # Fail closed on every non-read HTTP method, including permission changes.
    if method.upper() not in ("GET", "HEAD"):
        raise PermissionError("Drive mutations are disabled in the QA preview")
    from googleapiclient.http import HttpRequest
    return HttpRequest(http, postproc, uri, method=method, body=body, headers=headers,
                       methodId=methodId, resumable=resumable)


def drive_service(build, credentials):
    if enabled():
        return build("drive", "v3", credentials=credentials, requestBuilder=read_only_request)
    return build("drive", "v3", credentials=credentials)


def install_blueprint_guard(blueprint):
    from flask import jsonify, request

    @blueprint.before_request
    def restrict_preview_routes():
        if not enabled():
            return None
        # The only non-read blueprint endpoint permitted is the preview's
        # local, disposable streaming settings. Diagnostics are an app route.
        read_endpoints = {
            "curl.index", "curl.direct_view", "curl.drive_view", "curl.youtube_view",
            "curl.torrent_view", "curl.healthz", "curl.list_files_route",
            "curl.get_subtitle_sync", "curl.get_subs", "curl.get_folder_audio",
            "curl.get_video_meta", "curl.stream_drive", "curl.get_locks",
            "curl.get_stream_settings_route",
        }
        if request.method in ("GET", "HEAD", "OPTIONS") and request.endpoint in read_endpoints:
            return None
        if request.endpoint == "curl.save_stream_settings_route" and request.method in ("POST", "OPTIONS"):
            return None
        return jsonify(success=False, error="Read-only QA preview: library browsing and playback only."), 403

    @blueprint.app_context_processor
    def preview_context():
        return {"bolt_preview_read_only": enabled()}
