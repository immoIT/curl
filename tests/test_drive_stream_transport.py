"""No-network regression tests for Drive cold connections and SSL retries."""
import ast
import ssl
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import requests
import urllib3
import drive_stream_transport as transport


SOURCE = Path(__file__).resolve().parents[1] / "py" / "curl.py"


def upstream_fixture():
    tree = ast.parse(SOURCE.read_text())
    names = {"_operation_end", "_operation_failure", "_drive_media_url",
             "_open_upstream", "_open_initial_upstream"}
    subset = ast.Module(body=[n for n in tree.body if isinstance(n, ast.FunctionDef)
                              and n.name in names], type_ignores=[])
    diag = Mock()
    ns = dict(_bolt_diag=diag, time=Mock(monotonic=time.monotonic), sys=sys,
              requests=requests, drive_stream_transport=transport, logger=Mock(),
              RETRYABLE_UPSTREAM_STATUS=(429, 500, 502, 503, 504))
    exec(compile(subset, str(SOURCE), "exec"), ns)
    return ns, diag


def mock_session(status=206):
    session = Mock()
    session.get.return_value = Mock(status_code=status, headers={"Content-Length": "32"})
    return session


class DriveStreamTransportTests(unittest.TestCase):
    def test_cold_requests_are_isolated_and_keep_live_reader_open(self):
        one, two = mock_session(), mock_session()
        headers = {"Authorization": "Bearer mock", "Range": "bytes=42-"}
        with patch.object(transport.requests, "Session", side_effect=[one, two]):
            first = transport.open_drive_media("https://example.invalid", headers, (10, 10))
            second = transport.open_drive_media("https://example.invalid", headers, (10, 10))
            first.close()
            first.close()  # idempotent; a different live reader is untouched
            one.close.assert_called_once()
            one.get.return_value.close.assert_called_once()
            two.close.assert_not_called()
            second.close()
            two.close.assert_called_once()
        self.assertNotIn("Connection", headers)
        for session in (one, two):
            call = session.get.call_args.kwargs
            self.assertEqual(call["headers"]["Connection"], "close")
            self.assertEqual(call["headers"]["Range"], "bytes=42-")
            self.assertTrue(call["verify"])
            self.assertTrue(call["stream"])
            self.assertEqual(call["timeout"], (10, 10))
            self.assertEqual(session.mount.call_args.args[1].max_retries.total, 0)

    def test_ssl_retry_uses_fresh_session_and_preserves_range(self):
        broken, healthy = mock_session(), mock_session()
        wrapped = requests.exceptions.SSLError(urllib3.exceptions.SSLError(
            ssl.SSLEOFError(8, "private-url-or-token")))
        broken.get.side_effect = wrapped
        ns, diag = upstream_fixture()
        fwd = {"Authorization": "Bearer mock", "Range": "bytes=42-"}
        cfg = dict(connect_timeout=10, read_timeout=10, max_retries=5)
        with patch.object(transport.requests, "Session", side_effect=[broken, healthy]):
            upstream, failure = ns["_open_initial_upstream"]("test", fwd, lambda: dict(fwd), cfg)
        self.assertIsNone(failure)
        self.assertEqual(upstream.status_code, 206)
        broken.close.assert_called_once()
        healthy.close.assert_not_called()
        self.assertEqual(broken.get.call_args.kwargs["headers"], healthy.get.call_args.kwargs["headers"])
        self.assertTrue(healthy.get.call_args.kwargs["verify"])
        upstream.close()
        healthy.close.assert_called_once()
        events = [c.args[0] for c in diag.event.call_args_list]
        self.assertIn("BOLT_DRIVE_UPSTREAM_CONNECT_FAILED", events)
        self.assertIn("BOLT_DRIVE_UPSTREAM_TLS_UNEXPECTED_EOF_WHILE_READING", events)
        self.assertIn("BOLT_DRIVE_UPSTREAM_RETRY_RECOVERED", events)
        self.assertNotIn("private-url-or-token", str(events))

    def test_http_retry_closes_failed_session_and_keeps_successful_session(self):
        first, second = mock_session(503), mock_session(206)
        ns, _ = upstream_fixture()
        cfg = dict(connect_timeout=10, read_timeout=10, max_retries=5)
        with patch.object(transport.requests, "Session", side_effect=[first, second]):
            upstream, failure = ns["_open_initial_upstream"]("test", {}, dict, cfg)
        self.assertIsNone(failure)
        first.close.assert_called_once()
        first.get.return_value.close.assert_called_once()
        second.close.assert_not_called()
        upstream.close()
        second.close.assert_called_once()

    def test_tls_categories_are_allowlisted(self):
        e = ssl.SSLError(1, "private string")
        e.reason = "WRONG_VERSION_NUMBER"
        self.assertEqual(transport.tls_error_category(requests.exceptions.SSLError(e)), "WRONG_VERSION_NUMBER")
        e.reason = "private_url_or_token"
        self.assertEqual(transport.tls_error_category(requests.exceptions.SSLError(e)), "OTHER")
        cert = ssl.SSLCertVerificationError(1, "private certificate text")
        self.assertEqual(transport.tls_error_category(requests.exceptions.SSLError(cert)), "CERTIFICATE_VERIFY_FAILED")

    def test_subtitle_context_closes_session(self):
        session = mock_session(200)
        with patch.object(transport.requests, "Session", return_value=session):
            with transport.open_drive_media("https://example.invalid", {}, 30, stream=False) as response:
                self.assertEqual(response.status_code, 200)
            session.close.assert_called_once()
            session.get.return_value.close.assert_called_once()
        self.assertFalse(session.get.call_args.kwargs["stream"])

    def test_close_always_releases_session_even_if_response_close_raises(self):
        session = mock_session()
        session.get.return_value.close.side_effect = RuntimeError("mock close failure")
        with patch.object(transport.requests, "Session", return_value=session):
            response = transport.open_drive_media("https://example.invalid", {}, (10, 10))
        with self.assertRaises(RuntimeError):
            response.close()
        session.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
