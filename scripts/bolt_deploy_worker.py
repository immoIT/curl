"""Deploy only the dedicated tg Worker in the verified bsr-builds account."""
import json
import os
import re
import secrets
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

API = "https://api.cloudflare.com/client/v4"
NAME = "tg"
SUBDOMAIN = "bsr-builds"
OWNER = "immoIT/curl:bolt-server"

class APIError(RuntimeError):
    pass

def call(method, path, token, body=None, content_type=None):
    headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}
    if content_type:
        headers["Content-Type"] = content_type
    req = Request(API + path, data=body, headers=headers, method=method)
    try:
        with urlopen(req, timeout=35) as res:
            payload = json.load(res)
    except HTTPError as exc:
        # Do not print request headers or any Cloudflare response body.
        try:
            errors = json.load(exc).get("errors", [])
            codes = [e.get("code") for e in errors if isinstance(e.get("code"), int)]
        except (ValueError, AttributeError, TypeError):
            codes = []
        raise APIError(f"Cloudflare {method} failed (HTTP {exc.code}, codes {codes})") from None
    if not isinstance(payload, dict) or payload.get("success") is not True:
        raise APIError(f"Cloudflare {method} returned an unsuccessful response")
    return payload

def find_account(token, explicit=""):
    if explicit:
        if not re.fullmatch(r"[a-f0-9]{32}", explicit):
            raise APIError("Invalid CLOUDFLARE_ACCOUNT_ID")
        account_ids = [explicit]
    else:
        account_ids = []
        for page in range(1, 21):
            result = call("GET", f"/accounts?page={page}&per_page=50", token)
            accounts = result.get("result", [])
            account_ids.extend(a["id"] for a in accounts if re.fullmatch(r"[a-f0-9]{32}", a.get("id", "")))
            if page >= result.get("result_info", {}).get("total_pages", 1):
                break
        else:
            raise APIError("Too many Cloudflare accounts; configure CLOUDFLARE_ACCOUNT_ID")
    matches = []
    for account_id in account_ids:
        try:
            payload = call("GET", f"/accounts/{account_id}/workers/subdomain", token)
            if payload.get("result", {}).get("subdomain") == SUBDOMAIN:
                matches.append(account_id)
        except APIError:
            if explicit:
                raise
    if len(matches) != 1:
        raise APIError("Could not verify the unique bsr-builds Workers account; set CLOUDFLARE_ACCOUNT_ID")
    return matches[0]

def ensure_owned(account, token):
    scripts = call("GET", f"/accounts/{account}/workers/scripts", token).get("result", [])
    if not isinstance(scripts, list):
        raise APIError("Unexpected Workers script listing")
    if not any(s.get("id") == NAME for s in scripts):
        return
    settings = call("GET", f"/accounts/{account}/workers/scripts/{NAME}/settings", token).get("result", {})
    bindings = settings.get("bindings", [])
    if not any(b.get("name") == "BOLT_QA_OWNER" and b.get("type") == "plain_text" and b.get("text") == OWNER for b in bindings):
        raise APIError("Worker tg already exists and is not owned by this workflow; refusing overwrite")

def multipart(metadata, code):
    boundary = "bolt-" + secrets.token_hex(24)
    parts = [
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\nContent-Type: application/json\r\n\r\n".encode(),
        json.dumps(metadata).encode(),
        f"\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"worker.mjs\"; filename=\"worker.mjs\"\r\nContent-Type: application/javascript+module\r\n\r\n".encode(),
        code,
        f"\r\n--{boundary}--\r\n".encode(),
    ]
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"

def deploy():
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "")
    origin = os.environ.get("BOLT_ORIGIN_HOST", "")
    secret = os.environ.get("BOLT_ORIGIN_SECRET", "")
    expiry = os.environ.get("BOLT_EXPIRES_AT_MS", "")
    if not token:
        raise APIError("CLOUDFLARE_API_TOKEN is missing")
    if not re.fullmatch(r"[a-z0-9-]+\.trycloudflare\.com", origin):
        raise APIError("Invalid Quick Tunnel hostname")
    if not re.fullmatch(r"[0-9a-f]{64}", secret) or not re.fullmatch(r"[0-9]{13}", expiry):
        raise APIError("Invalid session secret or expiration")
    account = find_account(token, os.environ.get("CLOUDFLARE_ACCOUNT_ID", ""))
    ensure_owned(account, token)
    bindings = [
        {"name":"BOLT_QA_OWNER","type":"plain_text","text":OWNER},
        {"name":"BOLT_ORIGIN_HOST","type":"plain_text","text":origin},
        {"name":"BOLT_EXPIRES_AT_MS","type":"plain_text","text":expiry},
        {"name":"BOLT_ORIGIN_SECRET","type":"secret_text","text":secret},
    ]
    metadata = {"main_module":"worker.mjs","compatibility_date":"2026-09-01","bindings":bindings}
    code = Path(__file__).with_name("bolt_worker.mjs").read_bytes()
    body, content_type = multipart(metadata, code)
    path = f"/accounts/{account}/workers/scripts/{NAME}"
    call("PUT", path, token, body, content_type)
    enabled = call("POST", path + "/subdomain", token,
                   json.dumps({"enabled": True, "previews_enabled": False}).encode(), "application/json")
    if enabled.get("result", {}).get("enabled") is not True:
        raise APIError("Worker workers.dev route was not enabled")
    print(f"https://{NAME}.{SUBDOMAIN}.workers.dev")

if __name__ == "__main__":
    try:
        deploy()
    except (APIError, OSError, ValueError, KeyError) as exc:
        # API errors are sanitized. Unexpected errors expose only their class.
        print(f"::error::{exc if isinstance(exc, APIError) else type(exc).__name__}", file=sys.stderr)
        sys.exit(1)
