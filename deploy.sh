#!/bin/bash

set -Eeuo pipefail


# ============================================================
# 0. CONFIGURATION
# ============================================================

WORKER_NAME="${WORKER_NAME:-az-curl-v2}"
APP_PORT="${APP_PORT:-5000}"
GATEKEEPER_PORT="${GATEKEEPER_PORT:-10000}"

APP_DIR="$HOME/curl"
DATA_DIR="$HOME/curl-data"
GATEKEEPER_DIR="$HOME/gatekeeper"

APP_CONTAINER="curl_container"
GATEKEEPER_CONTAINER="gatekeeper-v2"
CLOUDFLARED_CONTAINER="cloudflared3"

DEPLOY_ENV="/tmp/curl-deploy.env"
ARCHIVE="/tmp/curl.tar.gz"

echo ""
echo "============================================================"
echo "                CURL DEPLOYMENT START"
echo "============================================================"
echo ""
echo "WORKER_NAME       = $WORKER_NAME"
echo "APP_PORT          = $APP_PORT"
echo "GATEKEEPER_PORT   = $GATEKEEPER_PORT"
echo ""


# ============================================================
# 1. LOAD DEPLOYMENT SECRETS
# ============================================================

if [ ! -f "$DEPLOY_ENV" ]; then
    echo "ERROR: $DEPLOY_ENV not found."
    exit 1
fi

chmod 600 "$DEPLOY_ENV"

set -a
source "$DEPLOY_ENV"
set +a


# ============================================================
# 2. DECODE SECRETS
# ============================================================

if [ -z "${SECRET_KEY_B64:-}" ]; then
    echo "ERROR: SECRET_KEY_B64 missing."
    exit 1
fi

if [ -z "${WORKER_SECRET_B64:-}" ]; then
    echo "ERROR: WORKER_SECRET_B64 missing."
    exit 1
fi

if [ -z "${CLOUDFLARE_API_TOKEN_B64:-}" ]; then
    echo "ERROR: CLOUDFLARE_API_TOKEN_B64 missing."
    exit 1
fi

if [ -z "${GOOGLE_TOKEN_JSON_B64:-}" ]; then
    echo "ERROR: GOOGLE_TOKEN_JSON_B64 missing."
    exit 1
fi

if [ -z "${GOOGLE_CLIENT_SECRETS_JSON_B64:-}" ]; then
    echo "ERROR: GOOGLE_CLIENT_SECRETS_JSON_B64 missing."
    exit 1
fi


SECRET_KEY="$(printf '%s' "$SECRET_KEY_B64" | base64 -d)"
WORKER_SECRET="$(printf '%s' "$WORKER_SECRET_B64" | base64 -d)"
CLOUDFLARE_API_TOKEN="$(printf '%s' "$CLOUDFLARE_API_TOKEN_B64" | base64 -d)"


# ============================================================
# 3. CREATE PERSISTENT DATA DIRECTORY
# ============================================================

echo "Creating persistent data directory..."

mkdir -p "$DATA_DIR"

chmod 700 "$DATA_DIR"


# ============================================================
# 4. PRESERVE / CREATE GOOGLE TOKEN
# ============================================================

echo "Preparing Google Drive credentials..."

if [ ! -s "$DATA_DIR/token.json" ]; then

    echo "No persistent token.json found."
    echo "Creating token.json from GitHub Secret..."

    printf '%s' "$GOOGLE_TOKEN_JSON_B64" \
        | base64 -d \
        > "$DATA_DIR/token.json"

else

    echo "Existing persistent token.json found."
    echo "Keeping existing Google OAuth token."

fi


# ============================================================
# 5. PRESERVE / CREATE CLIENT SECRETS
# ============================================================

if [ ! -s "$DATA_DIR/client_secrets.json" ]; then

    echo "No persistent client_secrets.json found."
    echo "Creating from GitHub Secret..."

    printf '%s' "$GOOGLE_CLIENT_SECRETS_JSON_B64" \
        | base64 -d \
        > "$DATA_DIR/client_secrets.json"

else

    echo "Existing persistent client_secrets.json found."
    echo "Keeping existing client secrets."

fi


chmod 600 \
    "$DATA_DIR/token.json" \
    "$DATA_DIR/client_secrets.json"


echo "Google credentials ready."


# ============================================================
# 6. UPDATE APPLICATION SOURCE
# ============================================================

echo ""
echo "Updating application source..."

mkdir -p "$APP_DIR"

if [ ! -f "$ARCHIVE" ]; then
    echo "ERROR: $ARCHIVE not found."
    exit 1
fi


# IMPORTANT:
# token.json/client_secrets.json are NOT stored inside
# application source directory anymore.
#
# Therefore it is safe to replace application files.

find "$APP_DIR" -mindepth 1 -maxdepth 1 \
    ! -name '.git' \
    -exec rm -rf {} +


tar -xzf "$ARCHIVE" -C "$APP_DIR"


echo "Application source updated."


# ============================================================
# 7. VERIFY GOOGLE FILES
# ============================================================

echo ""
echo "Checking persistent Google files..."

ls -lah \
    "$DATA_DIR/token.json" \
    "$DATA_DIR/client_secrets.json"


# ============================================================
# 8. CHECK DOCKER
# ============================================================

if ! command -v docker >/dev/null 2>&1; then
    echo "ERROR: Docker is not installed."
    exit 1
fi


# ============================================================
# 9. STOP OLD APP CONTAINER
# ============================================================

echo ""
echo "Stopping old application container..."

sudo docker rm -f "$APP_CONTAINER" 2>/dev/null || true


# ============================================================
# 10. BUILD DOCKER IMAGE
# ============================================================

echo ""
echo "Building Docker image..."

cd "$APP_DIR"

sudo docker build \
    --no-cache \
    -t curl-app .


# ============================================================
# 11. START APPLICATION CONTAINER
# ============================================================

echo ""
echo "Starting application container..."

sudo docker run -d \
    --name "$APP_CONTAINER" \
    -e "PORT=$APP_PORT" \
    -e "SECRET_KEY=$SECRET_KEY" \
    -p "$APP_PORT:$APP_PORT" \
    -v "$DATA_DIR/token.json:/app/token.json" \
    -v "$DATA_DIR/client_secrets.json:/app/client_secrets.json" \
    curl-app


# ============================================================
# 12. WAIT FOR APPLICATION
# ============================================================

echo ""
echo "Waiting for application..."

sleep 5


# ============================================================
# 13. VERIFY GOOGLE FILES INSIDE CONTAINER
# ============================================================

echo ""
echo "Verifying Google files inside Docker..."

sudo docker exec "$APP_CONTAINER" \
    ls -lah \
    /app/token.json \
    /app/client_secrets.json


# ============================================================
# 14. CREATE GATEKEEPER DIRECTORY
# ============================================================

echo ""
echo "Setting up Nginx gatekeeper..."

mkdir -p "$GATEKEEPER_DIR"


# ============================================================
# 15. CREATE 403 PAGE
# ============================================================

cat > "$GATEKEEPER_DIR/403.html" <<'EOF'
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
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

            text-shadow:
                0 0 20px rgba(239,68,68,0.4);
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


# ============================================================
# 16. CREATE NGINX CONFIG
# ============================================================

cat > "$GATEKEEPER_DIR/default.conf" <<EOF
server {

    listen $GATEKEEPER_PORT;

    server_name _;


    # ========================================================
    # CUSTOM 403 PAGE
    # ========================================================

    error_page 403 /403.html;

    location = /403.html {

        root /usr/share/nginx/html;

        internal;
    }


    # ========================================================
    # APPLICATION
    # ========================================================

    location / {

        # Worker secret check
        if (\$http_x_worker_secret != "$WORKER_SECRET") {

            return 403;
        }


        # Forward traffic to Flask/Gunicorn
        proxy_pass http://127.0.0.1:$APP_PORT;


        # Standard proxy headers
        proxy_set_header Host \$host;

        proxy_set_header X-Real-IP \$remote_addr;

        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;

        proxy_set_header X-Forwarded-Proto \$scheme;


        # WebSocket / Socket.IO support
        proxy_http_version 1.1;

        proxy_set_header Upgrade \$http_upgrade;

        proxy_set_header Connection "upgrade";


        # Longer timeout for downloads
        proxy_connect_timeout 60s;

        proxy_send_timeout 3600s;

        proxy_read_timeout 3600s;
    }
}
EOF


# ============================================================
# 17. STOP OLD NGINX
# ============================================================

echo ""
echo "Restarting Nginx gatekeeper..."

sudo docker rm -f "$GATEKEEPER_CONTAINER" 2>/dev/null || true


# ============================================================
# 18. START NGINX
# ============================================================

sudo docker run -d \
    --network host \
    --name "$GATEKEEPER_CONTAINER" \
    -v "$GATEKEEPER_DIR/default.conf:/etc/nginx/conf.d/default.conf:ro" \
    -v "$GATEKEEPER_DIR/403.html:/usr/share/nginx/html/403.html:ro" \
    nginx:alpine


# ============================================================
# 19. WAIT FOR NGINX
# ============================================================

sleep 3


# ============================================================
# 20. VERIFY PORTS
# ============================================================

echo ""
echo "Checking application and gatekeeper..."

if ! sudo ss -ltn | grep -q ":$APP_PORT "; then

    echo "WARNING: Application port $APP_PORT not detected."

fi


if ! sudo ss -ltn | grep -q ":$GATEKEEPER_PORT "; then

    echo "ERROR: Gatekeeper port $GATEKEEPER_PORT not detected."

    sudo docker logs "$GATEKEEPER_CONTAINER" --tail 50

    exit 1

fi


# ============================================================
# 21. START CLOUDFLARE QUICK TUNNEL
# ============================================================

echo ""
echo "Starting NEW Cloudflare Quick Tunnel..."


sudo docker rm -f "$CLOUDFLARED_CONTAINER" 2>/dev/null || true


sudo docker run -d \
    --network host \
    --name "$CLOUDFLARED_CONTAINER" \
    cloudflare/cloudflared:latest \
    tunnel \
    --no-autoupdate \
    --protocol http2 \
    --url "http://127.0.0.1:$GATEKEEPER_PORT"


# ============================================================
# 22. WAIT FOR TUNNEL
# ============================================================

echo ""
echo "Waiting for Cloudflare tunnel..."

sleep 8


# ============================================================
# 23. GET TUNNEL URL
# ============================================================

TUNNEL_URL="$(
    sudo docker logs "$CLOUDFLARED_CONTAINER" 2>&1 \
    | grep -oE 'https://[^[:space:]]+trycloudflare\.com' \
    | tail -n 1 \
    | tr -d '\r'
)"


if [ -z "$TUNNEL_URL" ]; then

    echo ""
    echo "ERROR: Could not detect Cloudflare Tunnel URL."

    echo ""
    echo "Cloudflared logs:"
    sudo docker logs "$CLOUDFLARED_CONTAINER" --tail 100

    exit 1

fi


echo ""
echo "Tunnel URL:"
echo "$TUNNEL_URL"


# ============================================================
# 24. CHECK WRANGLER
# ============================================================

echo ""
echo "Checking Node.js..."

if ! command -v node >/dev/null 2>&1; then

    echo "Node.js not found."

    echo "Installing Node.js 22..."

    curl -fsSL https://deb.nodesource.com/setup_22.x \
        | sudo -E bash -

    sudo apt-get install -y nodejs

fi


echo "Node version:"
node -v

echo "npm version:"
npm -v


# ============================================================
# 25. CREATE WORKER DIRECTORY
# ============================================================

WORKER_DIR="$HOME/worker"

mkdir -p "$WORKER_DIR/src"

cd "$WORKER_DIR"


# ============================================================
# 26. CREATE WORKER PACKAGE.JSON
# ============================================================

cat > package.json <<'EOF'
{
  "name": "curl-worker",
  "private": true,
  "version": "1.0.0"
}
EOF


# ============================================================
# 27. CREATE WRANGLER CONFIG
# ============================================================

cat > wrangler.toml <<EOF
name = "$WORKER_NAME"

main = "src/index.js"

compatibility_date = "2025-01-01"

workers_dev = true
EOF


# ============================================================
# 28. CREATE WORKER SOURCE
# ============================================================

TUNNEL_HOST="${TUNNEL_URL#https://}"
TUNNEL_HOST="${TUNNEL_HOST%/}"


cat > src/index.js <<EOF
export default {

  async fetch(request) {

    const incomingUrl = new URL(request.url);

    const targetUrl = new URL(request.url);

    targetUrl.protocol = "https:";
    targetUrl.hostname = "$TUNNEL_HOST";


    const headers = new Headers(request.headers);

    headers.set(
      "X-Worker-Secret",
      "$WORKER_SECRET"
    );


    const newRequest = new Request(
      targetUrl,
      {
        method: request.method,
        headers: headers,
        body:
          request.method === "GET" ||
          request.method === "HEAD"
            ? undefined
            : request.body,

        redirect: "follow"
      }
    );


    return fetch(newRequest);
  }

};
EOF


# ============================================================
# 29. DEPLOY WORKER
# ============================================================

echo ""
echo "Deploying Cloudflare Worker..."
echo "Worker name: $WORKER_NAME"


set +e

DEPLOY_OUTPUT="$(
    CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" \
    npx --yes wrangler@latest deploy \
        --name "$WORKER_NAME" \
        2>&1
)"

DEPLOY_STATUS=$?

set -e


echo ""
echo "Wrangler output:"
echo "------------------------------------------------------------"
echo "$DEPLOY_OUTPUT"
echo "------------------------------------------------------------"


if [ "$DEPLOY_STATUS" -ne 0 ]; then

    echo ""
    echo "ERROR: Cloudflare Worker deployment failed."

    exit "$DEPLOY_STATUS"

fi


# ============================================================
# 30. SET WORKER SECRET
# ============================================================

echo ""
echo "Setting Worker secret..."


printf '%s' "$WORKER_SECRET" \
    | CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" \
      npx --yes wrangler@latest secret put WORKER_SECRET \
      --name "$WORKER_NAME"


# ============================================================
# 31. DETECT WORKER URL
# ============================================================

WORKER_URL="$(
    printf '%s\n' "$DEPLOY_OUTPUT" \
    | grep -oE 'https://[^[:space:]]+workers\.dev' \
    | tail -n 1 \
    | tr -d '\r'
)


# ============================================================
# 32. FALLBACK WORKER URL DETECTION
# ============================================================

if [ -z "$WORKER_URL" ]; then

    echo ""
    echo "Worker URL not found directly in deploy output."

    echo "Trying Wrangler deployment information..."


    set +e

    DEPLOYMENTS_OUTPUT="$(
        CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" \
        npx --yes wrangler@latest deployments list \
            --name "$WORKER_NAME" \
            2>&1
    )"