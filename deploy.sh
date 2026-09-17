#!/bin/bash

set -e

# ============================================================
# CURL DEPLOYMENT SCRIPT
# ============================================================

# ============================================================
# CONFIG
# ============================================================

WORKER_NAME="${WORKER_NAME:-curl-v2}"
APP_PORT="${APP_PORT:-5000}"
GATEKEEPER_PORT="${GATEKEEPER_PORT:-10000}"

DEPLOY_ENV="/tmp/curl-deploy.env"

echo ""
echo "=========================================="
echo "          CURL DEPLOYMENT"
echo "=========================================="
echo ""

echo "Worker Name      : $WORKER_NAME"
echo "Application Port : $APP_PORT"
echo "Gatekeeper Port  : $GATEKEEPER_PORT"

# ============================================================
# CLEANUP
# ============================================================

cleanup() {
    rm -f "$DEPLOY_ENV"
}

trap cleanup EXIT

# ============================================================
# 1. CHECK DEPLOYMENT SECRETS
# ============================================================

if [ ! -f "$DEPLOY_ENV" ]; then
    echo "ERROR: $DEPLOY_ENV does not exist."
    exit 1
fi

chmod 600 "$DEPLOY_ENV"

source "$DEPLOY_ENV"

# ============================================================
# 2. DECODE SECRETS
# ============================================================

SECRET_KEY="$(
    printf '%s' "$SECRET_KEY_B64" |
    base64 -d
)"

WORKER_SECRET="$(
    printf '%s' "$WORKER_SECRET_B64" |
    base64 -d
)"

CLOUDFLARE_API_TOKEN="$(
    printf '%s' "$CLOUDFLARE_API_TOKEN_B64" |
    base64 -d
)"

# ============================================================
# 3. VALIDATE SECRETS
# ============================================================

if [ -z "$SECRET_KEY" ]; then
    echo "ERROR: SECRET_KEY is empty."
    exit 1
fi

if [ -z "$WORKER_SECRET" ]; then
    echo "ERROR: WORKER_SECRET is empty."
    exit 1
fi

if [ -z "$CLOUDFLARE_API_TOKEN" ]; then
    echo "ERROR: CLOUDFLARE_API_TOKEN is empty."
    exit 1
fi

# ============================================================
# 4. CREATE GOOGLE TOKEN.JSON
# ============================================================

echo ""
echo "Preparing Google credentials..."

if [ -z "${GOOGLE_TOKEN_JSON_B64:-}" ]; then
    echo "ERROR: GOOGLE_TOKEN_JSON is missing."
    exit 1
fi

printf '%s' "$GOOGLE_TOKEN_JSON_B64" |
    base64 -d > ~/curl/token.json

chmod 600 ~/curl/token.json

# ============================================================
# 5. CREATE CLIENT_SECRETS.JSON
# ============================================================

if [ -n "${GOOGLE_CLIENT_SECRETS_JSON_B64:-}" ]; then

    printf '%s' "$GOOGLE_CLIENT_SECRETS_JSON_B64" |
        base64 -d > ~/curl/client_secrets.json

    chmod 600 ~/curl/client_secrets.json

fi

echo "Google credentials prepared."

# ============================================================
# 6. GO TO PROJECT
# ============================================================

cd ~/curl

echo ""
echo "Project directory:"
pwd

# ============================================================
# 7. REMOVE OLD APP CONTAINER
# ============================================================

echo ""
echo "Removing old application container..."

sudo docker rm -f curl_container 2>/dev/null || true

# ============================================================
# 8. BUILD APPLICATION IMAGE
# ============================================================

echo ""
echo "=========================================="
echo "       BUILDING CURL DOCKER IMAGE"
echo "=========================================="

sudo docker build \
    --no-cache \
    -t curl-app .

# ============================================================
# 9. START APPLICATION
# ============================================================

echo ""
echo "=========================================="
echo "       STARTING CURL APPLICATION"
echo "=========================================="

sudo docker run -d \
    --name curl_container \
    -e PORT="$APP_PORT" \
    -e SECRET_KEY="$SECRET_KEY" \
    -p "$APP_PORT:$APP_PORT" \
    curl-app

echo ""
echo "Application started on port $APP_PORT."

sleep 3

# ============================================================
# 10. CHECK APPLICATION CONTAINER
# ============================================================

if ! sudo docker ps --format '{{.Names}}' |
    grep -qx 'curl_container'; then

    echo "ERROR: curl_container failed to start."

    sudo docker logs curl_container 2>&1 | tail -n 100

    exit 1
fi

# ============================================================
# 11. PREPARE NGINX DIRECTORY
# ============================================================

echo ""
echo "=========================================="
echo "       CONFIGURING NGINX GATEKEEPER"
echo "=========================================="

mkdir -p ~/gatekeeper

chmod 700 ~/gatekeeper

# ============================================================
# 12. CREATE 403 PAGE
# ============================================================

cat > ~/gatekeeper/403.html <<'EOF'
<!DOCTYPE html>
<html lang="en">

<head>

<meta charset="UTF-8">

<meta
    name="viewport"
    content="width=device-width, initial-scale=1.0"
>

<title>403 - Forbidden</title>

<style>

body {
    margin: 0;
    padding: 0;

    font-family:
        'Segoe UI',
        Tahoma,
        Geneva,
        Verdana,
        sans-serif;

    background-color: #0f172a;

    color: #f8fafc;

    display: flex;

    align-items: center;

    justify-content: center;

    height: 100vh;

    text-align: center;
}

.container {

    background: #1e293b;

    padding: 50px;

    border-radius: 12px;

    box-shadow:
        0 10px 25px rgba(0,0,0,0.5);

    border-top:
        5px solid #ef4444;
}

h1 {

    font-size: 100px;

    margin: 0;

    color: #ef4444;
}

h2 {

    font-size: 28px;

    margin: 10px 0 0;

    font-weight: 500;

    color: #94a3b8;
}

</style>

</head>

<body>

<div class="container">

<h1>403</h1>

<h2>Forbidden</h2>

</div>

</body>

</html>
EOF

chmod 600 ~/gatekeeper/403.html

# ============================================================
# 13. CREATE NGINX CONFIG
# ============================================================

cat > ~/gatekeeper/default.conf <<EOF
server {

    listen ${GATEKEEPER_PORT};

    server_name _;

    # ==========================================
    # CUSTOM 403 PAGE
    # ==========================================

    error_page 403 /403.html;

    location = /403.html {

        root /usr/share/nginx/html;

        internal;
    }

    # ==========================================
    # APPLICATION
    # ==========================================

    location / {

        # ======================================
        # WORKER SECRET CHECK
        # ======================================

        if (\$http_x_worker_secret != "${WORKER_SECRET}") {

            return 403;
        }

        # ======================================
        # PROXY TO CURL APP
        # ======================================

        proxy_pass http://127.0.0.1:${APP_PORT};

        proxy_http_version 1.1;

        proxy_set_header Host \$host;

        proxy_set_header X-Real-IP \$remote_addr;

        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;

        proxy_set_header X-Forwarded-Proto \$scheme;

        # ======================================
        # WEBSOCKET / SOCKET.IO
        # ======================================

        proxy_set_header Upgrade \$http_upgrade;

        proxy_set_header Connection "upgrade";

        proxy_read_timeout 3600;

        proxy_send_timeout 3600;
    }
}
EOF

chmod 600 ~/gatekeeper/default.conf

# ============================================================
# 14. REMOVE OLD NGINX CONTAINER
# ============================================================

echo ""
echo "Removing old Nginx container..."

sudo docker rm -f gatekeeper-v2 2>/dev/null || true

# ============================================================
# 15. START NGINX
# ============================================================

echo ""
echo "Starting Nginx on port $GATEKEEPER_PORT..."

sudo docker run -d \
    --network host \
    --name gatekeeper-v2 \
    -v ~/gatekeeper/default.conf:/etc/nginx/conf.d/default.conf:ro \
    -v ~/gatekeeper/403.html:/usr/share/nginx/html/403.html:ro \
    nginx:alpine

sleep 2

# ============================================================
# 16. CHECK NGINX
# ============================================================

if ! sudo docker ps --format '{{.Names}}' |
    grep -qx 'gatekeeper-v2'; then

    echo "ERROR: Nginx failed to start."

    sudo docker logs gatekeeper-v2 2>&1 | tail -n 100

    exit 1
fi

echo "Nginx started successfully."

# ============================================================
# 17. REMOVE OLD QUICK TUNNEL
# ============================================================

echo ""
echo "Removing old Quick Tunnel container..."

sudo docker rm -f cloudflared3 2>/dev/null || true

# ============================================================
# 18. START NEW CLOUDFLARE QUICK TUNNEL
# ============================================================

echo ""
echo "=========================================="
echo "       STARTING CLOUDFLARE TUNNEL"
echo "=========================================="

sudo docker run -d \
    --network host \
    --name cloudflared3 \
    cloudflare/cloudflared:latest \
    tunnel \
    --no-autoupdate \
    --protocol http2 \
    --url "http://127.0.0.1:${GATEKEEPER_PORT}"

echo ""
echo "Waiting for tunnel..."

sleep 8

# ============================================================
# 19. GET TUNNEL URL
# ============================================================

TUNNEL_URL="$(
    sudo docker logs cloudflared3 2>&1 |
    grep -oE 'https://[^[:space:]]+trycloudflare\.com' |
    tail -n 1
)"

if [ -z "$TUNNEL_URL" ]; then

    echo ""
    echo "ERROR: Cloudflare Tunnel URL not found."

    echo ""
    echo "Cloudflared logs:"

    sudo docker logs cloudflared3 2>&1 |
        tail -n 100

    exit 1
fi

TUNNEL_HOST="$(
    printf '%s' "$TUNNEL_URL" |
    sed 's#^https://##'
)"

echo ""
echo "Tunnel URL:"
echo "$TUNNEL_URL"

# ============================================================
# 20. PREPARE CLOUDFLARE WORKER
# ============================================================

echo ""
echo "=========================================="
echo "       PREPARING CLOUDFLARE WORKER"
echo "=========================================="

mkdir -p ~/worker/src

chmod 700 ~/worker
chmod 700 ~/worker/src

# ============================================================
# 21. CREATE WORKER SOURCE
# ============================================================

cat > ~/worker/src/index.js <<EOF
export default {

  async fetch(request, env) {

    const url = new URL(request.url);

    url.hostname = "${TUNNEL_HOST}";

    url.protocol = "https:";

    const newRequest = new Request(url, request);

    newRequest.headers.set(
      "X-Worker-Secret",
      env.WORKER_SECRET
    );

    return fetch(newRequest);
  },

};
EOF

chmod 600 ~/worker/src/index.js

# ============================================================
# 22. CREATE WRANGLER CONFIG
# ============================================================

cat > ~/worker/wrangler.toml <<EOF
name = "${WORKER_NAME}"
main = "src/index.js"
compatibility_date = "2026-09-18"
workers_dev = true
EOF

chmod 600 ~/worker/wrangler.toml

# ============================================================
# 23. DEPLOY WORKER
# ============================================================

cd ~/worker

echo ""
echo "=========================================="
echo "       DEPLOYING CLOUDFLARE WORKER"
echo "=========================================="

export CLOUDFLARE_API_TOKEN

DEPLOY_OUTPUT="$(
    npx --yes wrangler@latest deploy \
        --name "$WORKER_NAME" \
        2>&1
)"

echo "$DEPLOY_OUTPUT"

# ============================================================
# 24. CHECK WRANGLER DEPLOY
# ============================================================

if printf '%s\n' "$DEPLOY_OUTPUT" |
    grep -qiE 'Error|Failed|Authentication failed'; then

    echo ""
    echo "ERROR: Wrangler deployment failed."

    exit 1
fi

# ============================================================
# 25. SET WORKER SECRET
# ============================================================

echo ""
echo "Setting Worker secret..."

printf '%s' "$WORKER_SECRET" |
    npx --yes wrangler@latest secret put \
        WORKER_SECRET \
        --name "$WORKER_NAME"

# ============================================================
# 26. AUTOMATICALLY DETECT WORKER URL
# ============================================================

WORKER_URL="$(
    printf '%s\n' "$DEPLOY_OUTPUT" |
    grep -oE 'https://[^[:space:]]+workers\.dev' |
    tail -n 1
)"

# Fallback: get URL from Wrangler if output format changes
if [ -z "$WORKER_URL" ]; then

    WORKER_URL="$(
        npx --yes wrangler@latest deployments list \
            --name "$WORKER_NAME" 2>/dev/null |
        grep -oE 'https://[^[:space:]]+workers\.dev' |
        head -n 1
    )"

fi

if [ -z "$WORKER_URL" ]; then

    echo ""
    echo "ERROR: Worker URL could not be detected."

    echo ""
    echo "Wrangler deployment output:"

    printf '%s\n' "$DEPLOY_OUTPUT"

    exit 1
fi

# ============================================================
# 27. FINAL STATUS
# ============================================================

echo ""
echo "=========================================="
echo "       DEPLOYMENT SUCCESSFUL"
echo "=========================================="

echo ""
echo "Application:"
echo "127.0.0.1:${APP_PORT}"

echo ""
echo "Gatekeeper:"
echo "127.0.0.1:${GATEKEEPER_PORT}"

echo ""
echo "Quick Tunnel:"
echo "$TUNNEL_URL"

echo ""
echo "Worker:"
echo "$WORKER_URL"

echo ""
echo "Worker Name:"
echo "$WORKER_NAME"

echo ""
echo "=========================================="

# ============================================================
# 28. CLEAN ENVIRONMENT
# ============================================================

unset SECRET_KEY
unset WORKER_SECRET
unset CLOUDFLARE_API_TOKEN

echo ""
echo "Temporary deployment secrets cleaned."

echo "Deployment finished."