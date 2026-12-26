"""Dedicated upstream HTTP sessions for Drive media requests.

A live sequential reader may keep consuming its *own* response, but a cold
request or retry never borrows a socket from another reader or an idle pool.
"""
import ssl

import requests
from requests.adapters import HTTPAdapter


class DriveMediaResponse:
    """Own the HTTP session for exactly as long as the streaming response."""

    def __init__(self, response, session):
        self._response = response
        self._session = session
        self._closed = False

    def __getattr__(self, name):
        return getattr(self._response, name)

    def close(self):
        if self._closed:
            return
        self._closed = True
        try:
            self._response.close()
        finally:
            self._session.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


def open_drive_media(url, headers, timeout, *, stream=True):
    """Open a fresh verified HTTPS connection; the caller must close it."""
    session = requests.Session()
    try:
        session.mount("https://", HTTPAdapter(pool_connections=1, pool_maxsize=1, max_retries=0))
        fwd = dict(headers)
        fwd["Connection"] = "close"
        response = session.get(url, headers=fwd, stream=stream, timeout=timeout, verify=True)
        return DriveMediaResponse(response, session)
    except BaseException:
        session.close()
        raise


# Emit only predefined OpenSSL reason categories, never exception messages,
# URLs, credentials, response bodies, certificate text or hostnames.
_TLS_REASONS = frozenset({
    "CERTIFICATE_VERIFY_FAILED", "UNEXPECTED_EOF_WHILE_READING",
    "SSLV3_ALERT_HANDSHAKE_FAILURE", "TLSV1_ALERT_INTERNAL_ERROR",
    "TLSV1_ALERT_PROTOCOL_VERSION", "WRONG_VERSION_NUMBER",
    "DECRYPTION_FAILED_OR_BAD_RECORD_MAC", "TLSV1_ALERT_DECODE_ERROR",
    "TLSV1_ALERT_UNKNOWN_CA", "SSLV3_ALERT_BAD_CERTIFICATE",
    "TLSV1_ALERT_ACCESS_DENIED", "NO_SHARED_CIPHER",
})


def tls_error_category(error):
    """Extract a safe TLS category from requests/urllib3/OpenSSL wrappers."""
    pending, seen = [error], set()
    fallback = "OTHER"
    while pending and len(seen) < 32:
        item = pending.pop()
        if not isinstance(item, BaseException) or id(item) in seen:
            continue
        seen.add(id(item))
        if isinstance(item, ssl.SSLCertVerificationError):
            return "CERTIFICATE_VERIFY_FAILED"
        if isinstance(item, ssl.SSLEOFError):
            fallback = "UNEXPECTED_EOF_WHILE_READING"
        if isinstance(item, ssl.SSLError):
            reason = getattr(item, "reason", None)
            if isinstance(reason, str) and reason in _TLS_REASONS:
                return reason
        pending.extend((getattr(item, "__cause__", None),
                        getattr(item, "__context__", None),
                        getattr(item, "reason", None),
                        *getattr(item, "args", ())))
    return fallback
