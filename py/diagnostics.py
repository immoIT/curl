"""Bounded application diagnostics. Never serialize request bodies or function arguments."""
import functools
import json
import logging
import os
import re
import threading
import time
import uuid
from contextvars import ContextVar
from logging.handlers import RotatingFileHandler

from flask import g, request

trace = ContextVar("bolt_trace", default=("-", "-"))
TRACE_FUNCTIONS = os.getenv("BOLT_TRACE_FUNCTIONS", "1") == "1"
LOG_PATH = os.getenv("BOLT_LOG_PATH", "curl_bp.log")
_URL = re.compile(r"(?i)(?:https?://|magnet:\?|ftp://)\S+")
_SECRET = re.compile(r"""(?i)\b(authorization|cookie|access_token|refresh_token|client_secret|password|token|api_key|secret_key)["']?\s*[:=]\s*[^\r\n]*""")
_BEARER = re.compile(r"(?i)\bbearer\s+\S+")


class SafeFormatter(logging.Formatter):
    converter = time.gmtime

    def format(self, record):
        record.rid, record.play = trace.get()
        line = super().format(record)
        line = _SECRET.sub(r"\1=[hidden]", _BEARER.sub("Bearer [hidden]", _URL.sub("[url]", line)))
        return line.replace("\r", "\\r").replace("\n", "\\n")[:6000]


def configure():
    log = logging.getLogger("curl_bp")
    if log.handlers:
        return log
    log.setLevel(logging.DEBUG)
    log.propagate = False
    fmt = SafeFormatter("%(asctime)sZ %(levelname)s rid=%(rid)s play=%(play)s %(funcName)s %(message)s")
    console = logging.StreamHandler()
    console.setFormatter(fmt)
    console.setLevel(logging.INFO)
    log.addHandler(console)
    try:
        disk = RotatingFileHandler(LOG_PATH, maxBytes=5 * 1024**2, backupCount=3, encoding="utf-8")
        disk.setFormatter(fmt)
        disk.setLevel(logging.DEBUG)
        log.addHandler(disk)
    except OSError:
        log.warning("log_file_unavailable console_only=true")
    return log


logger = configure()


def identifier(value):
    return value if isinstance(value, str) and re.fullmatch(r"[0-9a-f]{16,32}", value) else "-"


def elapsed(start):
    return round((time.monotonic() - start) * 1000)


def install_http(bp):
    @bp.before_app_request
    def start():
        play = identifier(request.args.get("play") or request.headers.get("X-Playback-ID"))
        g.trace_token = trace.set((uuid.uuid4().hex[:16], play))
        g.started = time.monotonic()
        logger.debug("http_start method=%s endpoint=%s", request.method, request.endpoint)

    @bp.after_app_request
    def headers(response):
        if hasattr(g, "started"):
            response.headers["X-Request-ID"] = trace.get()[0]
            level = logging.WARNING if response.status_code >= 400 else logging.INFO
            if request.endpoint in ("static", "curl.healthz") and response.status_code < 400:
                level = logging.DEBUG
            logger.log(level, "http_headers method=%s endpoint=%s status=%s ms=%s",
                       request.method, request.endpoint, response.status_code, elapsed(g.started))
        return response

    @bp.teardown_app_request
    def finish(error):
        token = g.pop("trace_token", None)
        if token:
            if error:
                logger.error("http_error type=%s", type(error).__name__)
            trace.reset(token)


def traced(fn):
    """Trace function boundaries, including short helpers, without logging their values."""
    if not TRACE_FUNCTIONS:
        return fn

    @functools.wraps(fn)
    def call(*args, **kwargs):
        started = time.monotonic()
        logger.debug("call_start name=%s", fn.__qualname__)
        try:
            return fn(*args, **kwargs)
        except Exception as exc:
            logger.error("call_error name=%s type=%s", fn.__qualname__, type(exc).__name__)
            raise
        finally:
            logger.debug("call_end name=%s ms=%s", fn.__qualname__, elapsed(started))
    return call


def socket_event(fn):
    @functools.wraps(fn)
    def receive(*args, **kwargs):
        token = trace.set((uuid.uuid4().hex[:16], "-"))
        started = time.monotonic()
        try:
            logger.info("socket_start name=%s", fn.__name__)
            return fn(*args, **kwargs)
        except Exception as exc:
            logger.error("socket_error name=%s type=%s", fn.__name__, type(exc).__name__)
            raise
        finally:
            logger.info("socket_end name=%s ms=%s", fn.__name__, elapsed(started))
            trace.reset(token)
    return receive


def worker_thread(*, target, args=(), daemon=True, name=None):
    """Propagate IDs only. A worker must never inherit the live Flask request."""
    parent = trace.get()

    def run():
        token = trace.set(parent)
        started = time.monotonic()
        try:
            logger.debug("worker_start name=%s", target.__qualname__)
            target(*args)
        finally:
            logger.debug("worker_end name=%s ms=%s", target.__qualname__, elapsed(started))
            trace.reset(token)
    return threading.Thread(target=run, daemon=daemon, name=name)


# Browser reports are untrusted. Only accept fixed event names and finite, bounded numbers.
MEDIA_EVENTS = frozenset("open close waiting playing stalled seeking seeked pause ended error sample loadedmetadata canplay ratechange".split())
MEDIA_FIELDS = frozenset("at_ms time_s buffer_s audio_buffer_s ready network error_code paused seeking rate wait_ms dropped audio_time_s".split())
_report_lock = threading.Lock()
_report_budget = {}


def _allowed(sid):
    now = int(time.monotonic() // 10)
    with _report_lock:
        if len(_report_budget) >= 2048 and sid not in _report_budget:
            for key, (window, _) in list(_report_budget.items()):
                if window != now:
                    del _report_budget[key]
            if len(_report_budget) >= 2048:
                return False
        window, count = _report_budget.get(sid, (now, 0))
        count = count if window == now else 0
        if count >= 50:
            return False
        _report_budget[sid] = (now, count + 1)
        return True


def playback_report(data=None, *extra):
    if not isinstance(data, dict) or not _allowed(request.sid):
        return
    play = identifier(data.get("play"))
    kind, event = data.get("kind"), data.get("event")
    if play == "-" or kind not in ("audio", "video") or not isinstance(event, str) or event not in MEDIA_EVENTS:
        return
    fields = {key: data[key] for key in MEDIA_FIELDS
              if type(data.get(key)) in (int, float) and -1 <= data[key] <= 10**14}
    token = trace.set(("-", play))
    try:
        logger.info("player kind=%s event=%s metrics=%s", kind, event, json.dumps(fields, sort_keys=True))
    finally:
        trace.reset(token)
