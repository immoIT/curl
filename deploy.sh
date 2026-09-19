#!/bin/bash

set -e

# ============================================================
# CURL DEPLOYMENT SCRIPT
# ============================================================

# ============================================================
# 0. CONFIGURATION
# ============================================================

WORKER_NAME="${WORKER_NAME:-curl-v2}"
APP_PORT="${APP_PORT:-5000}"
GATEKEEPER_PORT="${GATEKEEPER_PORT:-10000}"

DEPLOY_ENV="/tmp/curl-deploy.env"
SECRETS_DIR="$(mktemp -d)"
chmod 700 "$SECRETS_DIR"

echo ""
echo "=========================================="
echo "          CURL DEPLOYMENT"
echo "=========================================="
echo ""

echo "Worker Name      : $WORKER_NAME"
echo "Application Port : $APP_PORT"
echo "Gatekeeper Port  : $GATEKEEPER_PORT"
echo ""

# ============================================================
# CLEANUP
# ============================================================

cleanup() {
    rm -f "$DEPLOY_ENV"
    rm -rf "$SECRETS_DIR"
}

trap cleanup EXIT

# ============================================================
# 1. CHECK DEPLOYMENT ENVIRONMENT
# ============================================================

if [ ! -f "$DEPLOY_ENV" ]; then
    echo "ERROR: $DEPLOY_ENV not found."
    echo "GitHub Actions must upload the deployment secrets first."
    exit 1
fi

chmod 600 "$DEPLOY_ENV"

# ============================================================
# 2. LOAD DEPLOYMENT SECRETS
# ============================================================

echo "Loading deployment secrets..."

source "$DEPLOY_ENV"

# ============================================================
# 3. DECODE SECRETS
# ============================================================

if [ -z "${SECRET_KEY_B64:-}" ]; then
    echo "ERROR: SECRET_KEY_B64 is missing."
    exit 1
fi

if [ -z "${WORKER_SECRET_B64:-}" ]; then
    echo "ERROR: WORKER_SECRET_B64 is missing."
    exit 1
fi

if [ -z "${CLOUDFLARE_API_TOKEN_B64:-}" ]; then
    echo "ERROR: CLOUDFLARE_API_TOKEN_B64 is missing."
    exit 1
fi

if [ -z "${GOOGLE_TOKEN_JSON_B64:-}" ]; then
    echo "ERROR: GOOGLE_TOKEN_JSON_B64 is missing."
    exit 1
fi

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
# 4. PROJECT DIRECTORY
# ============================================================

cd ~/curl

echo ""
echo "Project directory:"
pwd

# ============================================================
# 5. PREPARE GOOGLE CREDENTIALS IN SCRATCHPAD
# ============================================================

echo ""
echo "Decoding Google credentials to temporary buffer..."

printf '%s' "$GOOGLE_TOKEN_JSON_B64" |
    base64 -d > "$SECRETS_DIR/token.json"

chmod 600 "$SECRETS_DIR/token.json"

# ============================================================
# 6. PREPARE GOOGLE CLIENT SECRETS IN SCRATCHPAD
# ============================================================

if [ -n "${GOOGLE_CLIENT_SECRETS_JSON_B64:-}" ]; then

    printf '%s' "$GOOGLE_CLIENT_SECRETS_JSON_B64" |
        base64 -d > "$SECRETS_DIR/client_secrets.json"

    chmod 600 "$SECRETS_DIR/client_secrets.json"

fi

# Remove old files from project directory if they still exist
rm -f ~/curl/token.json ~/curl/client_secrets.json

echo "Google credentials prepared in temporary buffer."

# ============================================================
# 7. REMOVE OLD APPLICATION CONTAINER
# ============================================================

echo ""
echo "=========================================="
echo "       REBUILDING CURL APPLICATION"
echo "=========================================="

echo ""
echo "Removing old application container..."

sudo docker rm -f curl_container 2>/dev/null || true

# ============================================================
# 8. BUILD DOCKER IMAGE
# ============================================================

echo ""
echo "Docker disk usage before build:"
sudo docker system df || true

# Remove unused images before building. Running containers keep their
# required images alive, so this does not remove active services.
sudo docker image prune -af || true

echo "Building curl-app..."

sudo docker build \
    --pull \
    -t curl-app .

# ============================================================
# 9. CREATE CONTAINER, INJECT SECRETS, AND START
# ============================================================

echo ""
echo "Creating application container..."

sudo docker create \
    --name curl_container \
    -e PORT="$APP_PORT" \
    -e SECRET_KEY="$SECRET_KEY" \
    -p "$APP_PORT:$APP_PORT" \
    curl-app

# Resolve the container's working directory (defaults to /app if unset)
CONTAINER_WORKDIR="$(sudo docker inspect --format '{{.Config.WorkingDir}}' curl_container 2>/dev/null || echo "")"
TARGET_DIR="${CONTAINER_WORKDIR:-/app}"

echo "Injecting credentials into curl_container:${TARGET_DIR%/}/..."

sudo docker cp "$SECRETS_DIR/token.json" "curl_container:${TARGET_DIR%/}/token.json"

if [ -f "$SECRETS_DIR/client_secrets.json" ]; then
    sudo docker cp "$SECRETS_DIR/client_secrets.json" "curl_container:${TARGET_DIR%/}/client_secrets.json"
fi

# Immediately purge credentials from the host machine
rm -rf "$SECRETS_DIR"
echo "Host credentials wiped. Secrets exist exclusively inside the container."

echo "Starting application on port $APP_PORT..."
sudo docker start curl_container

sleep 3

# ============================================================
# 10. CHECK APPLICATION
# ============================================================

if ! sudo docker ps \
    --format '{{.Names}}' |
    grep -qx 'curl_container'
then

    echo ""
    echo "ERROR: curl_container failed to start."

    echo ""
    echo "Application logs:"
    sudo docker logs curl_container 2>&1 |
        tail -n 100

    exit 1
fi

echo ""
echo "Application started successfully."
echo "Application port: $APP_PORT"

# ============================================================
# 11. PREPARE NGINX GATEKEEPER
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
    # CURL APPLICATION
    # ==========================================

    location / {

        # ======================================
        # WORKER SECRET
        # ======================================

        if (\$http_x_worker_secret != "${WORKER_SECRET}") {

            return 403;
        }

        # ======================================
        # PROXY TO APPLICATION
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
# 14. REMOVE OLD NGINX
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

sleep 3

# ============================================================
# 16. CHECK NGINX
# ============================================================

if ! sudo docker ps \
    --format '{{.Names}}' |
    grep -qx 'gatekeeper-v2'
then

    echo ""
    echo "ERROR: Nginx failed to start."

    echo ""
    echo "Nginx logs:"
    sudo docker logs gatekeeper-v2 2>&1 |
        tail -n 100

    exit 1
fi

echo ""
echo "Nginx started successfully."
echo "Gatekeeper port: $GATEKEEPER_PORT"

# ============================================================
# 17. REMOVE OLD QUICK TUNNEL CONTAINER
# ============================================================

echo ""
echo "Removing old Quick Tunnel container..."

sudo docker rm -f cloudflared3 2>/dev/null || true

# ============================================================
# 18. START CLOUDFLARE QUICK TUNNEL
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
echo "Waiting for Cloudflare Quick Tunnel URL..."

# cloudflared creates the Quick Tunnel asynchronously. Do not use a
# fixed sleep here because the URL can take more or less time to appear.
TUNNEL_URL=""

for attempt in $(seq 1 30); do

    TUNNEL_URL="$(
        sudo docker logs cloudflared3 2>&1 |
        grep -oE 'https://[^[:space:]]+\.trycloudflare\.com' |
        tail -n 1 || true
    )"

    if [ -n "$TUNNEL_URL" ]; then
        break
    fi

    # Fail early if cloudflared has already stopped.
    if ! sudo docker ps         --format '{{.Names}}' |
        grep -qx 'cloudflared3'
    then
        echo ""
        echo "ERROR: cloudflared3 stopped before a tunnel URL was created."

        echo ""
        echo "Cloudflared logs:"
        sudo docker logs cloudflared3 2>&1 |
            tail -n 100

        exit 1
    fi

    echo "Waiting for tunnel URL... ($attempt/30)"
    sleep 2
done

# ============================================================
# 19. GET TUNNEL URL
# ============================================================

if [ -z "$TUNNEL_URL" ]; then

    echo ""
    echo "ERROR: Could not retrieve Cloudflare Tunnel URL after 60 seconds."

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
# 20. PREPARE WORKER DIRECTORY
# ============================================================

echo ""
echo "=========================================="
echo "       PREPARING CLOUDFLARE WORKER"
echo "=========================================="

mkdir -p ~/worker/src

chmod 700 ~/worker
chmod 700 ~/worker/src

cd ~/worker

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

compatibility_date = "2026-09-01"

workers_dev = true
EOF

chmod 600 ~/worker/wrangler.toml

echo ""
echo "Worker configuration created."

# ============================================================
# 23. VERIFY CLOUDFLARE TOKEN
# ============================================================

if [ -z "$CLOUDFLARE_API_TOKEN" ]; then

    echo ""
    echo "ERROR: CLOUDFLARE_API_TOKEN is empty."

    exit 1
fi

export CLOUDFLARE_API_TOKEN

# ============================================================
# 24. DEPLOY CLOUDFLARE WORKER
# ============================================================

echo ""
echo "=========================================="
echo "       DEPLOYING CLOUDFLARE WORKER"
echo "=========================================="

echo ""
echo "Worker name: $WORKER_NAME"
echo ""

# IMPORTANT:
# set +e prevents Bash from hiding the actual Wrangler error.

set +e

DEPLOY_OUTPUT="$(
    npx --yes wrangler@latest deploy \
        --name "$WORKER_NAME" \
        2>&1
)"

DEPLOY_STATUS=$?

set -e

echo ""
echo "========== WRANGLER OUTPUT =========="
echo "$DEPLOY_OUTPUT"
echo "========== END WRANGLER OUTPUT ======"
echo ""

if [ "$DEPLOY_STATUS" -ne 0 ]; then

    echo "ERROR: Cloudflare Worker deployment failed."
    echo "Wrangler exit code: $DEPLOY_STATUS"

    exit "$DEPLOY_STATUS"
fi

echo "Worker deployment command completed successfully."

# ============================================================
# 25. SET WORKER SECRET
# ============================================================

echo ""
echo "=========================================="
echo "       SETTING WORKER SECRET"
echo "=========================================="

set +e

printf '%s' "$WORKER_SECRET" |
    npx --yes wrangler@latest secret put \
        WORKER_SECRET \
        --name "$WORKER_NAME"

SECRET_STATUS=$?

set -e

if [ "$SECRET_STATUS" -ne 0 ]; then

    echo ""
    echo "ERROR: Failed to set Worker secret."

    exit "$SECRET_STATUS"
fi

echo ""
echo "Worker secret configured successfully."

# ============================================================
# 26. AUTOMATICALLY DETECT WORKER URL
# ============================================================

echo ""
echo "Detecting Worker URL..."

WORKER_URL="$(
    printf '%s\n' "$DEPLOY_OUTPUT" |
    grep -oE 'https://[^[:space:]]+workers\.dev' |
    tail -n 1
)"

# ============================================================
# 27. FALLBACK WORKER URL DETECTION
# ============================================================

if [ -z "$WORKER_URL" ]; then

    echo "Worker URL not found in deploy output."

    echo "Trying Wrangler deployments list..."

    set +e

    DEPLOYMENTS_OUTPUT="$(
        npx --yes wrangler@latest deployments list \
            --name "$WORKER_NAME" \
            2>&1
    )"

    DEPLOYMENTS_STATUS=$?

    set -e

    if [ "$DEPLOYMENTS_STATUS" -eq 0 ]; then

        WORKER_URL="$(
            printf '%s\n' "$DEPLOYMENTS_OUTPUT" |
            grep -oE 'https://[^[:space:]]+workers\.dev' |
            head -n 1
        )"

    fi
fi

# ============================================================
# 28. FINAL WORKER URL CHECK
# ============================================================

if [ -z "$WORKER_URL" ]; then

    echo ""
    echo "ERROR: Worker URL could not be detected."

    echo ""
    echo "Worker name:"
    echo "$WORKER_NAME"

    echo ""
    echo "Wrangler deployment output:"
    echo "$DEPLOY_OUTPUT"

    exit 1
fi

# ============================================================
# 29. FINAL STATUS
# ============================================================

echo ""
echo "=========================================="
echo "       DEPLOYMENT SUCCESSFUL"
echo "=========================================="

echo ""
echo "Application:"
echo "http://127.0.0.1:${APP_PORT}"

echo ""
echo "Gatekeeper:"
echo "http://127.0.0.1:${GATEKEEPER_PORT}"

echo ""
echo "Quick Tunnel:"
echo "$TUNNEL_URL"

echo ""
echo "Worker Name:"
echo "$WORKER_NAME"

echo ""
echo "Worker URL:"
echo "$WORKER_URL"

echo ""
echo "=========================================="
echo "       ALL SERVICES RUNNING"
echo "=========================================="
echo ""

# ============================================================
# 31. CLEAN SECRET VARIABLES
# ============================================================

unset SECRET_KEY
unset WORKER_SECRET
unset CLOUDFLARE_API_TOKEN

echo "Temporary secrets cleaned."

# ============================================================
# 32. REMOVE TEMP ENVIRONMENT FILE
# ============================================================

# Using the cleanup function that was set earlier, we don't strictly need these, but they are fine to run.
rm -f "$DEPLOY_ENV"
rm -rf "$SECRETS_DIR"

echo "Deployment environment and temp files removed."

echo ""
# ============================================================
# 30. DOCKER DISK CLEANUP
# ============================================================

echo ""
echo "=========================================="
echo "       CLEANING DOCKER STORAGE"
echo "=========================================="

echo ""
echo "Docker disk usage before cleanup:"
sudo docker system df || true

# The currently running containers keep their images alive.
# Remove unused images so previous application releases do not
# accumulate on the server.
sudo docker image prune -af

# Keep recent build cache for faster deployments, but remove
# cache that has not been used for 24 hours.
sudo docker builder prune -af --filter "until=24h" || true

echo ""
echo "Docker disk usage after cleanup:"
sudo docker system df || true

echo "Deployment finished successfully."
