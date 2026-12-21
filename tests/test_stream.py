"""Offline regression tests. Import the application in an empty directory, never with real credentials."""
import io
import logging
import os
import tempfile
import unittest
from unittest.mock import patch

from flask import Flask
import requests

with tempfile.TemporaryDirectory() as empty:
    original = os.getcwd()
    try:
        os.chdir(empty)
        with patch.dict(os.environ, BOLT_LOG_PATH=os.devnull):
            from py import curl as app
            from py.diagnostics import SafeFormatter
    finally:
        os.chdir(original)

MiB = 1024 ** 2
DATA = bytes(range(251)) * 40000
PLAY = "0123456789abcdef"


class Upstream:
    def __init__(self, start=0, end=None, code=206, short=None, timeout=False, etag='"v1"'):
        self.status_code = code
        self.end = min(len(DATA), end if end is not None else len(DATA))
        self.start, self.short, self.timeout = start, short, timeout
        self.headers = {"Content-Type": "video/mp4", "Content-Length": str(self.end-start), "ETag": etag}
        if code == 206:
            self.headers["Content-Range"] = f"bytes {start}-{self.end-1}/{len(DATA)}"
        self.closed = False

    def iter_content(self, chunk_size):
        end = min(self.end, self.start + self.short) if self.short is not None else self.end
        for i in range(self.start, end, chunk_size):
            yield DATA[i:min(i+chunk_size, end)]
        if self.timeout:
            raise requests.ConnectionError("Read timed out. Bearer PRIVATE_MARKER")

    def close(self):
        self.closed = True


class Streaming(unittest.TestCase):
    def setUp(self):
        flask = Flask(__name__)
        flask.register_blueprint(app.curl_bp)
        self.client = flask.test_client()
        self.calls = []
        self.output = io.StringIO()
        handler = logging.StreamHandler(self.output)
        handler.setFormatter(SafeFormatter("rid=%(rid)s play=%(play)s %(message)s"))
        app.logger.addHandler(handler)
        self.addCleanup(app.logger.removeHandler, handler)
        self.patch(patch.dict(app.stream_settings, max_range_mb=1, chunk_size_kb=256, max_retries=1,
                              prefetch_queue_size=4))
        self.patch(patch.object(app, "_stream_auth_headers", return_value={"Authorization":"Bearer PRIVATE_MARKER"}))
        self.patch(patch.object(app, "_get_stream_metadata", return_value={"size": str(len(DATA)), "name":"test.mp4"}))
        self.open = self.patch(patch.object(app, "_open_upstream", side_effect=self.drive))

    def patch(self, p):
        self.addCleanup(p.stop)
        return p.start()

    def drive(self, file_id, headers, cfg):
        requested = headers.get("Range")
        self.calls.append(requested)
        if not requested:
            return Upstream(code=200)
        a, b = requested[6:].split("-")
        start = int(a) if a else len(DATA) - int(b)
        end = int(b)+1 if a and b else len(DATA)
        if start >= len(DATA):
            item = Upstream(code=416)
            item.headers["Content-Range"] = f"bytes */{len(DATA)}"
            return item
        return Upstream(start, end)

    def get(self, requested=None, **kw):
        return self.client.get("/stream_drive/demo?play="+PLAY+"&kind=video",
                               headers={"Range":requested} if requested else {}, **kw)

    def check_bytes(self, r, a, b):
        self.assertEqual(r.status_code, 206)
        self.assertEqual(r.headers["Content-Range"], f"bytes {a}-{b-1}/{len(DATA)}")
        self.assertEqual(r.content_length, b-a)
        self.assertEqual(r.data, DATA[a:b])
        self.assertIn(f"rid={r.headers['X-Request-ID']} play={PLAY} stream_complete", self.output.getvalue())
        r.close()

    def test_open_ended(self):
        self.check_bytes(self.get("bytes=17-"), 17, len(DATA))
        self.assertEqual(self.calls[0], f"bytes=17-{16+MiB}")
        self.assertEqual(len(self.calls), 10)
        self.assertNotIn("drive_retry", self.output.getvalue())

    def test_explicit(self):
        self.check_bytes(self.get("bytes=1023-3300000"), 1023, 3300001)
        self.assertEqual(len(self.calls), 4)

    def test_one_byte(self):
        self.check_bytes(self.get("bytes=0-0"), 0, 1)

    def test_suffix(self):
        self.check_bytes(self.get("bytes=-1024"), len(DATA)-1024, len(DATA))
        self.check_bytes(self.get("bytes=-2097152"), len(DATA)-2*MiB, len(DATA))

    def test_past_end(self):
        self.check_bytes(self.get("bytes=10000000-99999999"), 10000000, len(DATA))

    def test_no_limit(self):
        app.stream_settings["max_range_mb"] = 0
        self.check_bytes(self.get("bytes=512-"), 512, len(DATA))
        self.assertEqual(self.calls, ["bytes=512-"])

    def test_unsatisfiable(self):
        for value in ("bytes=99999999-", "bytes=9-2", "bytes=-0", "bytes=0-1,4-8", "bytes=-"):
            r = self.get(value)
            self.assertEqual(r.status_code, 416)
            self.assertEqual(r.headers["Content-Range"], f"bytes */{len(DATA)}")
            self.assertEqual(r.data, b"")
            self.assertEqual(r.content_length, 0)

    def test_head(self):
        r = self.client.head("/stream_drive/demo")
        self.assertEqual(r.content_length, len(DATA))
        self.assertEqual(r.data, b"")
        self.open.assert_not_called()

    def test_full_and_download(self):
        for r in (self.get(), self.client.get("/download_drive/demo")):
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.data, DATA)
            r.close()
        self.assertIn("attachment", r.headers["Content-Disposition"])

    def test_if_range_changed(self):
        self.open.side_effect = [Upstream(code=200)]
        r = self.client.get("/stream_drive/demo", headers={"Range":"bytes=5-300", "If-Range":'"stale"'})
        self.assertEqual(self.open.call_args.args[1]["If-Range"], '"stale"')
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.data, DATA)

    def test_short_successful_drive_windows(self):
        self.open.side_effect = [Upstream(i, i+20) for i in range(0, 100, 20)]
        self.check_bytes(self.get("bytes=0-99"), 0, 100)
        self.assertNotIn("drive_retry", self.output.getvalue())

    def test_resume_exact_byte(self):
        first = Upstream(7, 900000, short=252123, timeout=True)
        self.open.side_effect = [first, Upstream(252130, 900000)]
        self.check_bytes(self.get("bytes=7-899999"), 7, 900000)
        self.assertEqual(self.open.call_args.args[1]["Range"], "bytes=252130-899999")
        self.assertIn("drive_retry reason=drive_timeout", self.output.getvalue())
        self.assertTrue(first.closed)

    def test_8_mib_truncated_256_kib(self):
        app.stream_settings["max_range_mb"] = 8
        self.open.side_effect = [Upstream(0, 8*MiB, short=262144), requests.ReadTimeout()]
        r = self.get("bytes=0-8388607")
        self.assertEqual(r.status_code, 504)
        self.assertNotIn("Content-Range", r.headers)
        self.assertEqual(r.content_length, len(r.data))
        self.assertIn("stream_failed reason=drive_timeout expected=8388608 fetched=262144 yielded=0 missing=8388608", self.output.getvalue())
        self.assertNotIn("stream_complete", self.output.getvalue())

    def test_large_interrupted(self):
        self.open.side_effect = [Upstream(0, MiB, short=262144, timeout=True), None]
        r = self.get("bytes=0-")
        self.assertEqual(r.content_length, len(DATA))
        with self.assertRaises(app.DriveFailure):
            _ = r.data
        self.assertIn("yielded=262144 missing=9777856", self.output.getvalue())
        self.assertNotIn("stream_complete", self.output.getvalue())
        r.close()

    def test_bad_range_or_entity(self):
        for second in (Upstream(9, 50), Upstream(10, 50, etag='"v2"'), Upstream(code=200)):
            self.open.side_effect = [Upstream(0,10), second]
            self.assertEqual(self.get("bytes=0-49").status_code, 502)
            self.assertTrue(second.closed)
        first = Upstream(0, 50)
        del first.headers["Content-Range"]
        self.open.side_effect = [first]
        self.assertEqual(self.get("bytes=0-49").status_code, 502)
        self.assertTrue(first.closed)

    def test_auth_refresh(self):
        self.open.side_effect = [Upstream(0, 10), Upstream(code=401), Upstream(10, 50)]
        with patch.object(app, "_refresh_auth_headers", return_value={"Authorization": "Bearer PRIVATE_MARKER"}):
            self.check_bytes(self.get("bytes=0-49"), 0, 50)
        self.assertNotIn("PRIVATE_MARKER", self.output.getvalue())

    def test_disconnect(self):
        r = self.get("bytes=0-")
        r.close()
        self.assertIn("stream_closed reason=consumer_closed", self.output.getvalue())
        self.assertNotIn("stream_failed", self.output.getvalue())

    def test_mask(self):
        app.logger.warning("https://some.url/PRIVATE_MARKER\nAuthorization: Bearer PRIVATE_MARKER")
        self.assertNotIn("PRIVATE_MARKER", self.output.getvalue())

    def test_client_metrics_allowlist(self):
        from flask import request
        with Flask("client").test_request_context():
            request.sid = "test"
            for value in (None, {}, {"play":PLAY, "event":[]}, {"play":PLAY, "kind":"audio",
                    "event":"waiting", "buffer_s":0, "url":"PRIVATE_MARKER", "time_s":float("nan")}):
                app.playback_report(value)
        self.assertIn('event=waiting metrics={"buffer_s": 0}', self.output.getvalue())
        self.assertNotIn("PRIVATE_MARKER", self.output.getvalue())

    def test_extreme_settings(self):
        app.stream_settings.update(max_range_mb=64, chunk_size_kb=2048, prefetch_queue_size=64)
        self.check_bytes(self.get("bytes=0-"), 0, len(DATA))
        self.assertEqual(self.calls, ["bytes=0-67108863"])

    def test_retry_503(self):
        self.open.side_effect = [Upstream(code=503), Upstream(0, 20)]
        self.check_bytes(self.get("bytes=0-19"), 0, 20)
        self.assertIn("drive_retry reason=drive_http_503", self.output.getvalue())

    def test_initial_failure(self):
        self.open.side_effect = [requests.ConnectTimeout(), requests.ConnectTimeout()]
        self.assertEqual(self.get("bytes=0-1").status_code, 504)
        self.assertIn("drive_exhausted reason=drive_timeout", self.output.getvalue())

    def test_non_timeout_early_eof(self):
        self.open.side_effect = [Upstream(0, 50, short=12), Upstream(12, 50, short=0)]
        r = self.get("bytes=0-49")
        self.assertEqual(r.status_code, 502)
        self.assertIn("stream_failed reason=early_eof", self.output.getvalue())
        self.assertNotIn("Content-Range", r.headers)

    def test_socket(self):
        from flask_socketio import SocketIO
        flask = Flask("events")
        sio = SocketIO(flask, async_mode="threading")
        with patch.object(app, "worker_thread"), patch.object(app, "socketio_instance", None):
            app.register_socket_events(sio)
            client = sio.test_client(flask)
            self.assertTrue(client.is_connected())
            client.emit("playback_diagnostic", {"play":PLAY, "kind":"video", "event":"waiting", "buffer_s":0})
            client.disconnect()
            log = self.output.getvalue()
            self.assertIn("play="+PLAY+" player kind=video event=waiting",log)
            self.assertIn("socket_disconnected",log)
            self.assertNotIn("socket_error",log)
