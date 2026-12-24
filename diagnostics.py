"""Privacy-conscious structured diagnostics for Bolt Downloader."""
import contextvars
import json
import logging
from logging.handlers import RotatingFileHandler
import math
import os
import re
import sys
import threading
import time
import traceback
import uuid
from collections import deque

_LEVEL = {"DEBUG": logging.DEBUG, "INFO": logging.INFO, "WARNING": logging.WARNING, "ERROR": logging.ERROR, "CRITICAL": logging.CRITICAL}.get(os.getenv("BOLT_LOG_LEVEL", "INFO").upper(), logging.INFO)
_LOGGER = logging.getLogger("bolt.diagnostics")
_LOGGER.setLevel(_LEVEL)
_LOGGER.propagate = False
_REQUEST_ID = contextvars.ContextVar("bolt_request_id", default=None)
_LOCK = threading.RLock()
_CODE = re.compile(r"^BOLT_[A-Z0-9_]{1,125}$")
_SAFE_TYPE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,63}$")
_SAFE_FIELDS = {"status", "duration_ms", "buffer_seconds", "position_seconds", "attempt",
                "offset_bytes", "stall_count", "ready_state", "exit_code", "line", "suppressed",
                "drift_ms", "dropped_frames", "total_frames", "media_error_code", "track_count",
                "bytes_transferred", "total_bytes", "item_count", "failed_count", "page_count"}
_RECENT = {}
_RATE_WINDOW = deque()
_INFO_RATE_WINDOW = deque()
_INGRESS_RATE_WINDOW = deque()
_CLIENT_PREFIXES = ("BOLT_JS_", "BOLT_PLAYBACK_", "BOLT_TRANSFER_")
_CLIENT_INFO_PREFIXES = ("BOLT_PLAYBACK_", "BOLT_TRANSFER_")

def _prune_window(window, now):
    while window and now - window[0] >= 60:
        window.popleft()

_CLIENT_LOGS = os.getenv("BOLT_CLIENT_LOGS", "1") == "1"

def _setup():
    if _LOGGER.handlers:
        return
    with _LOCK:
        if _LOGGER.handlers:
            return
        fmt = logging.Formatter("%(asctime)s %(levelname)s %(message)s")
        handler = logging.StreamHandler(sys.stderr)
        handler.setFormatter(fmt)
        _LOGGER.addHandler(handler)
        try:
            disk = RotatingFileHandler(os.getenv("BOLT_LOG_FILE", "bolt_diagnostics.log"),
                                       maxBytes=5 * 1024 * 1024, backupCount=3, encoding="utf-8")
            disk.setFormatter(fmt)
            _LOGGER.addHandler(disk)
        except OSError:
            # An unwritable log directory must never stop downloads or playback.
            pass

def _number(value):
    return (isinstance(value, (int, float)) and not isinstance(value, bool) and
            math.isfinite(value) and abs(value) <= 2**53)

def event(code, level="info", error=None, error_type=None, request_id=None, playback_id=None, **fields):
    """Record an identifier and allowlisted numbers; never raw arguments or error text."""
    try:
        if not isinstance(code, str) or not _CODE.fullmatch(code):
            return
        severity = {"debug": logging.DEBUG, "info": logging.INFO,
                    "warning": logging.WARNING, "error": logging.ERROR}.get(level, logging.INFO)
        if not _LOGGER.isEnabledFor(severity):
            return
        _setup()
        record = {"code": code}
        rid = request_id or _REQUEST_ID.get()
        if isinstance(rid, str) and re.fullmatch(r"[a-f0-9]{32}", rid):
            record["request_id"] = rid
        if isinstance(playback_id, str) and re.fullmatch(r"[a-f0-9]{32}", playback_id):
            record["playback_id"] = playback_id
        for k, v in fields.items():
            if k in _SAFE_FIELDS and _number(v):
                record[k] = round(v, 3) if isinstance(v, float) else v
        if error is not None:
            error_type = type(error).__name__
            tb = getattr(error, "__traceback__", None)
            if tb:
                frames = traceback.extract_tb(tb, limit=12)
                record["stack"] = [{"file": os.path.basename(f.filename), "line": f.lineno}
                                   for f in frames]
        if isinstance(error_type, str) and _SAFE_TYPE.fullmatch(error_type):
            record["error_type"] = error_type
        # Rate-limit duplicated errors without suppressing distinct request IDs.
        if severity >= logging.WARNING:
            key = (code, record.get("error_type"), record.get("request_id"), record.get("playback_id"),
                   record.get("offset_bytes"), record.get("stall_count"), record.get("attempt"))
            now = time.monotonic()
            with _LOCK:
                prev, count = _RECENT.get(key, (0, 0))
                if now - prev < 2:
                    _RECENT[key] = (prev, count + 1)
                    return
                if count:
                    record["suppressed"] = count
                if len(_RECENT) >= 2048:
                    _RECENT.clear()
                _RECENT[key] = (now, 0)
        _LOGGER.log(severity, json.dumps(record, ensure_ascii=True, separators=(",", ":")))
    except Exception:
        # Diagnostics are intentionally non-fatal.
        pass

def trace(code):
    if _LOGGER.isEnabledFor(logging.DEBUG):
        event(code, "debug")

def exception(code, expected=False):
    error = sys.exc_info()[1]
    event(code, "debug" if expected else "error", error=error)

def bind_request(fn):
    """Propagate only a correlation ID to a streaming thread, not Flask data."""
    rid = _REQUEST_ID.get()
    def run(*args, **kwargs):
        token = _REQUEST_ID.set(rid)
        try:
            return fn(*args, **kwargs)
        finally:
            _REQUEST_ID.reset(token)
    return run

def install_http_diagnostics(app):
    """Attach request IDs, status/error codes and a constrained client log receiver."""
    from flask import g, request, Response, got_request_exception

    @app.before_request
    def _diag_before():
        g.bolt_request_id = uuid.uuid4().hex
        g.bolt_diag_token = _REQUEST_ID.set(g.bolt_request_id)
        g.bolt_diag_started = time.monotonic()

    @app.after_request
    def _diag_after(response):
        rid = getattr(g, "bolt_request_id", None)
        if rid:
            response.headers["X-Bolt-Request-ID"] = rid
        status = response.status_code
        if status >= 400:
            response.headers["X-Bolt-Error-Code"] = f"BOLT_HTTP_{status}"
        endpoint = (request.endpoint or "unknown").upper().replace(".", "_")
        endpoint = re.sub(r"[^A-Z0-9_]", "_", endpoint)[:70]
        level = "error" if status >= 500 else "warning" if status >= 400 else "debug" if endpoint.startswith(("CURL_BP_STREAM", "CURL_BP_DOWNLOAD_DRIVE")) else "info"
        if endpoint != "_BOLT_CLIENT_DIAGNOSTICS" or status >= 400:
            event(f"BOLT_HTTP_{endpoint}_{status}", level, status=status,
                  duration_ms=(time.monotonic() - getattr(g, "bolt_diag_started", time.monotonic())) * 1000)
        return response

    @app.teardown_request
    def _diag_after_teardown(_error):
        token = getattr(g, "bolt_diag_token", None)
        if token is not None:
            try:
                _REQUEST_ID.reset(token)
            except (ValueError, RuntimeError):
                _REQUEST_ID.set(None)

    def _diag_uncaught(sender, exception, **extra):
        event("BOLT_PY_HTTP_UNCAUGHT", "error", error=exception)

    got_request_exception.connect(_diag_uncaught, app, weak=False)

    @app.route("/client_diagnostics", methods=["POST"], endpoint="_bolt_client_diagnostics")
    def receive_client_diagnostics():
        if not _CLIENT_LOGS:
            return Response(status=204)
        if request.headers.get("Sec-Fetch-Site") in ("cross-site", "same-site"):
            return Response(status=403)
        if request.mimetype != "application/json":
            return Response(status=415)
        if request.content_length is not None and request.content_length > 2048:
            return Response(status=413)
        with _LOCK:
            now = time.monotonic()
            # Bound parsing of small public telemetry requests separately from
            # accepted records; reserve capacity for warning/error events.
            _prune_window(_INGRESS_RATE_WINDOW, now)
            if len(_INGRESS_RATE_WINDOW) >= 240:
                return Response(status=204)
            _INGRESS_RATE_WINDOW.append(now)
        try:
            raw = request.stream.read(2049)
            if len(raw) > 2048:
                return Response(status=413)
            data = json.loads(raw)
            if not isinstance(data, dict):
                return Response(status=400)
            code = data.get("code")
            if not isinstance(code, str) or not _CODE.fullmatch(code) or not code.startswith(_CLIENT_PREFIXES):
                return Response(status=400)
            level = data.get("level")
            if level not in ("warning", "error", "info") or (level == "info" and not code.startswith(_CLIENT_INFO_PREFIXES)):
                return Response(status=400)
            with _LOCK:
                now = time.monotonic()
                _prune_window(_RATE_WINDOW, now)
                _prune_window(_INFO_RATE_WINDOW, now)
                if len(_RATE_WINDOW) >= 120 or (level == "info" and len(_INFO_RATE_WINDOW) >= 80):
                    return Response(status=204)
                _RATE_WINDOW.append(now)
                if level == "info":
                    _INFO_RATE_WINDOW.append(now)
            fields = {k: v for k, v in data.items() if k in _SAFE_FIELDS}
            event(code, level, error_type=data.get("error_type"), request_id=data.get("request_id"), playback_id=data.get("playback_id"), **fields)
            return Response(status=204)
        except (ValueError, TypeError, OSError):
            return Response(status=400)

    app.config["BOLT_CLIENT_LOGS"] = _CLIENT_LOGS

def install_process_hooks():
    """Log uncaught script/thread exceptions, preserving normal exception behavior."""
    if getattr(sys.excepthook, "_bolt_diagnostics", False):
        return
    original = sys.excepthook
    def process_hook(exc_type, exc, tb):
        if not issubclass(exc_type, KeyboardInterrupt):
            event("BOLT_PY_PROCESS_UNCAUGHT", "error", error=exc)
        original(exc_type, exc, tb)
    process_hook._bolt_diagnostics = True
    sys.excepthook = process_hook
    if hasattr(threading, "excepthook"):
        original_thread = threading.excepthook
        def thread_hook(args):
            if not issubclass(args.exc_type, SystemExit):
                event("BOLT_PY_THREAD_UNCAUGHT", "error", error=args.exc_value)
            original_thread(args)
        threading.excepthook = thread_hook

