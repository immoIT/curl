#!/usr/bin/env bash
set -euo pipefail

APP_NAME="curl-app"
APP_CONTAINER="curl_container"
GATEKEEPER_CONTAINER="gatekeeper-v2"
TUNNEL_CONTAINER="cloudflared3"
APP_PORT="${APP_PORT:-5000}"
GATEKEEPER_PORT="${GATEKEEPER_PORT:-10000}"
WORKER_NAME="${WORKER_NAME:-curl-v2}"

: "${SECRET_KEY:?SECRET_KEY is required}"
: "${WORKER_SECRET:?WORKER_SECRET is required}"
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required}"
: "${GOOGLE_TOKEN_JSON:?GOOGLE_TOKEN_JSON is required}"
: "${GOOGLE_CLIENT_SECRETS_JSON:?GOOGLE_CLIENT_SECRETS_JSON is required}"

SUDO=""
if command -v sudo >/dev/null 2>&1; then SUDO=sudo; fi

mkdir -p "$HOME/curl/secrets" "$HOME/curl/downloads" "$HOME/curl/data" "$HOME/gatekeeper" "$HOME/worker-deploy"

if ! [[ "$WORKER_SECRET" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "ERROR: WORKER_SECRET must contain only letters, numbers, dot, underscore, or hyphen."
  exit 1
fi
printf '%s' "$GOOGLE_TOKEN_JSON" > "$HOME/curl/secrets/token.json"
printf '%s' "$GOOGLE_CLIENT_SECRETS_JSON" > "$HOME/curl/secrets/client_secrets.json"
chmod 700 "$HOME/curl/secrets"
chmod 600 "$HOME/curl/secrets/token.json" "$HOME/curl/secrets/client_secrets.json"

# App listens only on host loopback:5000. Nginx owns public host port 10000.
$SUDO docker rm -f "$APP_CONTAINER" "$GATEKEEPER_CONTAINER" "$TUNNEL_CONTAINER" >/dev/null 2>&1 || true

$SUDO docker build --pull -t "$APP_NAME:latest" .

$SUDO docker run -d \
  --name "$APP_CONTAINER" \
  --restart unless-stopped \
  -p "127.0.0.1:${APP_PORT}:5000" \
  -e "PORT=5000" \
  -e "SECRET_KEY=$SECRET_KEY" \
  -v "$HOME/curl/downloads:/app/downloads" \
  -v "$HOME/curl/data:/app/data" \
  -v "$HOME/curl/secrets/token.json:/app/token.json:ro" \
  -v "$HOME/curl/secrets/client_secrets.json:/app/client_secrets.json:ro" \
  "$APP_NAME:latest"

cat > "$HOME/gatekeeper/403.html" <<'HTML'
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>403 - Forbidden</title>
  <style>
    body { margin:0; padding:0; font-family:Segoe UI,Tahoma,Geneva,Verdana,sans-serif; background:#0f172a; color:#f8fafc; display:flex; align-items:center; justify-content:center; height:100vh; text-align:center; }
    .container { background:#1e293b; padding:50px; border-radius:12px; box-shadow:0 10px 25px rgba(0,0,0,.5); border-top:5px solid #ef4444; }
    h1 { font-size:100px; margin:0; color:#ef4444; }
    h2 { font-size:28px; margin:10px 0 0; font-weight:500; color:#94a3b8; }
  </style>
</head>
<body><div class="container"><h1>403</h1><h2>Forbidden</h2></div></body>
</html>
HTML

cat > "$HOME/gatekeeper/default.conf" <<NGINX
server {
    listen ${GATEKEEPER_PORT};
    server_name _;

    error_page 403 /403.html;
    location = /403.html {
        root /usr/share/nginx/html;
        internal;
    }

    location / {
        if (\$http_x_worker_secret != "${WORKER_SECRET}") {
            return 403;
        }

        proxy_pass http://127.0.0.1:${APP_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 86400;
    }
}
NGINX

$SUDO docker run -d \
  --name "$GATEKEEPER_CONTAINER" \
  --restart unless-stopped \
  --network host \
  -v "$HOME/gatekeeper/default.conf:/etc/nginx/conf.d/default.conf:ro" \
  -v "$HOME/gatekeeper/403.html:/usr/share/nginx/html/403.html:ro" \
  nginx:alpine

# Quick Tunnel exposes only the gatekeeper; the app itself remains on loopback.
$SUDO docker run -d \
  --name "$TUNNEL_CONTAINER" \
  --restart unless-stopped \
  --network host \
  cloudflare/cloudflared:latest \
  tunnel --no-autoupdate --protocol http2 --url "http://127.0.0.1:${GATEKEEPER_PORT}"

TUNNEL_URL=""
for _ in $(seq 1 30); do
  TUNNEL_URL="$($SUDO docker logs "$TUNNEL_CONTAINER" 2>&1 | grep -oE 'https://[^[:space:]]+\.trycloudflare\.com' | tail -n1 || true)"
  [ -n "$TUNNEL_URL" ] && break
  sleep 2
done

if [ -z "$TUNNEL_URL" ]; then
  echo "ERROR: Cloudflare Quick Tunnel URL was not detected."
  $SUDO docker logs "$TUNNEL_CONTAINER" || true
  exit 1
fi

echo "Tunnel URL: $TUNNEL_URL"

# Deploy Worker from a temporary directory. The Worker target is the fresh tunnel URL.
rm -rf "$HOME/worker-deploy"
mkdir -p "$HOME/worker-deploy"
cat > "$HOME/worker-deploy/index.js" <<WORKER
export default {
  async fetch(request) {
    const url = new URL(request.url)
    url.hostname = "$(printf '%s' "$TUNNEL_URL" | sed 's#^https://##')"
    url.protocol = "https:"

    const headers = new Headers(request.headers)
    headers.set("X-Worker-Secret", atob("$(printf '%s' "$WORKER_SECRET" | base64 -w0)"))

    return fetch(new Request(url, {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      redirect: "manual"
    }))
  }
}
WORKER

cat > "$HOME/worker-deploy/wrangler.toml" <<TOML
name = "${WORKER_NAME}"
main = "index.js"
compatibility_date = "2026-09-17"
workers_dev = true
TOML

cd "$HOME/worker-deploy"
DEPLOY_OUTPUT="$(CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" npx --yes wrangler@latest deploy --name "$WORKER_NAME" 2>&1 | tee /tmp/curl-wrangler-deploy.log)"

WORKER_URL="$(printf '%s\n' "$DEPLOY_OUTPUT" | grep -oE 'https://[^[:space:]]+\.workers\.dev' | tail -n1 || true)"
if [ -z "$WORKER_URL" ]; then
  echo "ERROR: Cloudflare Worker URL could not be detected from Wrangler output."
  echo "$DEPLOY_OUTPUT"
  exit 1
fi

# Basic health check through the Worker URL. A 403 means the Worker reached the gatekeeper,
# which is still a valid connectivity signal; unexpected network errors fail the deployment.
HTTP_CODE="$(curl -k -L -sS -o /dev/null -w '%{http_code}' --max-time 20 "$WORKER_URL" || true)"
case "$HTTP_CODE" in
  2??|3??|403) ;;
  *) echo "ERROR: Worker health check failed with HTTP $HTTP_CODE"; exit 1;;
esac

$SUDO docker image prune -f >/dev/null 2>&1 || true

echo "========================================"
echo "DEPLOYMENT COMPLETE"
echo "Tunnel URL : $TUNNEL_URL"
echo "Worker URL : $WORKER_URL"
echo "HTTP check : $HTTP_CODE"
echo "========================================"
