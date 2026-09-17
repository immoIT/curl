#!/bin/bash

set -e

# ============================================================
# CURL DEPLOYMENT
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
echo ""

# ============================================================
# 1. CHECK ENVIRONMENT FILE
# ============================================================

if [ ! -f "$DEPLOY_ENV" ]; then
    echo "ERROR: $DEPLOY_ENV not found."
    exit 1
fi

chmod 600 "$DEPLOY_ENV"

source "$DEPLOY_ENV"

# ============================================================
# 2. CHECK REQUIRED SECRETS
# ============================================================

for VAR in \
    SECRET_KEY_B64 \
    WORKER_SECRET_B64 \
    CLOUDFLARE_API_TOKEN_B64 \
    GOOGLE_TOKEN_JSON_B64 \
    GOOGLE_CLIENT_SECRETS_JSON_B64
do

    if [ -z "${!VAR:-}" ]; then
        echo "ERROR: $VAR is missing."
        exit 1
    fi

done

# ============================================================
# 3. DECODE APPLICATION SECRET
# ============================================================

SECRET_KEY="$(
    printf '%s' "$SECRET_KEY_B64" |
    base64 -d
)"

# ============================================================
# 4. DECODE WORKER SECRET
# ============================================================

WORKER_SECRET="$(
    printf '%s' "$WORKER_SECRET_B64" |
    base64 -d
)"

# ============================================================
# 5. DECODE CLOUDFLARE TOKEN
# ============================================================

CLOUDFLARE_API_TOKEN="$(
    printf '%s' "$CLOUDFLARE_API_TOKEN_B64" |
    base64 -d
)"

export CLOUDFLARE_API_TOKEN

# ============================================================
# 6. PROJECT DIRECTORY
# ============================================================

mkdir -p ~/curl

cd ~/curl

# ============================================================
# 7. UPDATE APPLICATION FILES
# ============================================================

echo ""
echo "=========================================="
echo "       UPDATING APPLICATION FILES"
echo "=========================================="

rm -rf ~/curl/*

tar -xzf /tmp/curl-deployment.tar.gz \
    -C ~/curl

# Git archive can contain hidden .github etc.
# Remove deployment archive leftovers if any.

rm -f ~/curl/token.json
rm -f ~/curl/client_secrets.json

echo "Application files updated."

# ============================================================
# 8. GOOGLE DRIVE CREDENTIALS
#
# IMPORTANT:
#
# token.json is persisted on the SERVER.
#
# If it already exists:
#   keep existing token
#
# If it does not exist:
#   create it from GitHub Secret
#
# This allows Google token refreshes to survive deployments.
# ============================================================

echo ""
echo "=========================================="
echo "       CONFIGURING GOOGLE DRIVE"
echo "=========================================="

GOOGLE_TOKEN_PATH="$HOME/curl/token.json"
GOOGLE_CLIENT_PATH="$HOME/curl/client_secrets.json"

# ------------------------------------------------------------
# token.json
# ------------------------------------------------------------

if [ -s "$GOOGLE_TOKEN_PATH" ]; then

    echo "Existing token.json found."
    echo "Keeping existing Google token."

else

    echo "Creating token.json from GitHub Secret..."

    printf '%s' "$GOOGLE_TOKEN_JSON_B64" |
        base64 -d > "$GOOGLE_TOKEN_PATH"

fi

# ------------------------------------------------------------
# client_secrets.json
# ------------------------------------------------------------

echo "Creating client_secrets.json..."

printf '%s' "$GOOGLE_CLIENT_SECRETS_JSON_B64" |
    base64 -d > "$GOOGLE_CLIENT_PATH"

chmod 600 "$GOOGLE_TOKEN_PATH"
chmod 600 "$GOOGLE_CLIENT_PATH"

# ------------------------------------------------------------
# VALIDATE FILES
# ------------------------------------------------------------

if [ ! -s "$GOOGLE_TOKEN_PATH" ]; then
    echo "ERROR: token.json is missing or empty."
    exit 1
fi

if [ ! -s "$GOOGLE_CLIENT_PATH" ]; then
    echo "ERROR: client_secrets.json is missing or empty."
    exit 1
fi

echo "Google Drive credentials ready."

# ============================================================
# 9. REMOVE OLD APPLICATION CONTAINER
# ============================================================

echo ""
echo "=========================================="
echo "       BUILDING CURL APPLICATION"
echo "=========================================="

sudo docker rm -f curl_container 2>/dev/null || true

# ============================================================
# 10. BUILD DOCKER IMAGE
# ============================================================

sudo docker build \
    --no-cache \
    -t curl-app .

# ============================================================
# 11. START APPLICATION
# ============================================================

echo ""
echo "Starting application on port $APP_PORT..."

sudo docker run -d \
    --name curl_container \
    -e PORT="$APP_PORT" \
    -e SECRET_KEY="$SECRET_KEY" \
    -v "$GOOGLE_TOKEN_PATH:/app/token.json" \
    -v "$GOOGLE_CLIENT_PATH:/app/client_secrets.json" \
    -p "$APP_PORT:$APP_PORT" \
    curl-app

sleep 4

# ============================================================
# 12. CHECK APPLICATION
# ============================================================

if ! sudo docker ps \
    --format '{{.Names}}' |
    grep -qx 'curl_container'
then

    echo ""
    echo "ERROR: curl_container failed."

    sudo docker logs curl_container 2>&1 |
        tail -n 100

    exit 1
fi

echo ""
echo "Application started successfully."
echo "Application: $APP_PORT"

# ============================================================
# 13. NGINX GATEKEEPER
# ============================================================

echo ""
echo "=========================================="
echo "       CONFIGURING NGINX"
echo "=========================================="

mkdir -p ~/gatekeeper

# ============================================================
# 14. 403 PAGE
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
    box-shadow: 0 10px 25px rgba(0,0,0,0.5);
    border-top: 5px solid #ef4444;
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
# 15. NGINX CONFIG
# ============================================================

cat > ~/gatekeeper/default.conf <<EOF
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

        proxy_read_timeout 3600;

        proxy_send_timeout 3600;
    }
}
EOF

chmod 600 ~/gatekeeper/default.conf

# ============================================================
# 16. START NGINX
# ============================================================

sudo docker rm -f gatekeeper-v2 2>/dev/null || true

sudo docker run -d \
    --network host \
    --name gatekeeper-v2 \
    -v ~/gatekeeper/default.conf:/etc/nginx/conf.d/default.conf:ro \
    -v ~/gatekeeper/403.html:/usr/share/nginx/html/403.html:ro \
    nginx:alpine

sleep 3

if ! sudo docker ps \
    --format '{{.Names}}' |
    grep -qx 'gatekeeper-v2'
then

    echo ""
    echo "ERROR: Nginx failed."

    sudo docker logs gatekeeper-v2 2>&1 |
        tail -n 100

    exit 1
fi

echo ""
echo "Nginx started successfully."
echo "Gatekeeper: $GATEKEEPER_PORT"

# ============================================================
# 17. CLOUDFLARE QUICK TUNNEL
# ============================================================

echo ""
echo "=========================================="
echo "       STARTING CLOUDFLARE TUNNEL"
echo "=========================================="

sudo docker rm -f cloudflared3 2>/dev/null || true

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
# 18. GET TUNNEL URL
# ============================================================

TUNNEL_URL="$(
    sudo docker logs cloudflared3 2>&1 |
    grep -oE 'https://[^[:space:]]+trycloudflare\.com' |
    tail -n 1
)"

if [ -z "$TUNNEL_URL" ]; then

    echo ""
    echo "ERROR: Could not retrieve Cloudflare Tunnel URL."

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
# 19. PREPARE CLOUDFLARE WORKER
# ============================================================

echo ""
echo "=========================================="
echo "       PREPARING CLOUDFLARE WORKER"
echo "=========================================="

mkdir -p ~/worker/src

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
# 20. WRANGLER CONFIG
# ============================================================

cat > ~/worker/wrangler.toml <<EOF
name = "${WORKER_NAME}"

main = "src/index.js"

compatibility_date = "2025-01-01"

workers_dev = true
EOF

chmod 600 ~/worker/wrangler.toml

echo "Worker configuration created."

# ============================================================
# 21. DEPLOY WORKER
# ============================================================

cd ~/worker

echo ""
echo "=========================================="
echo "       DEPLOYING CLOUDFLARE WORKER"
echo "=========================================="

echo ""
echo "Worker name: $WORKER_NAME"
echo ""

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

    exit "$DEPLOY_STATUS"
fi

echo "Worker deployed successfully."

# ============================================================
# 22. SET WORKER SECRET
# ============================================================

echo ""
echo "Setting Worker secret..."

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
echo "Worker secret configured."

# ============================================================
# 23. DETECT WORKER URL
# ============================================================

echo ""
echo "Detecting Worker URL..."

WORKER_URL="$(
    printf '%s\n' "$DEPLOY_OUTPUT" |
    grep -oE 'https://[^[:space:]]+workers\.dev' |
    tail -n 1
)"

# ============================================================
# 24. FALLBACK URL DETECTION
# ============================================================

if [ -z "$WORKER_URL" ]; then

    echo "Worker URL not found in deploy output."

    echo "Trying deployments list..."

    set +e

    DEPLOYMENTS_OUTPUT="$(
        npx --yes wrangler@latest deployments list \
            --name "$WORKER_NAME" \
            2>&1
    )"

    set -e

    WORKER_URL="$(
        printf '%s\n' "$DEPLOYMENTS_OUTPUT" |
        grep -oE 'https://[^[:space:]]+workers\.dev' |
        head -n 1
    )

fi

# ============================================================
# 25. CHECK WORKER URL
# ============================================================

if [ -z "$WORKER_URL" ]; then

    echo ""
    echo "ERROR: Worker URL could not be detected."

    exit 1
fi

# ============================================================
# 26. FINAL STATUS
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
echo "Worker:"
echo "$WORKER_NAME"

echo ""
echo "Worker URL:"
echo "$WORKER_URL"

echo ""
echo "Google Drive:"
echo "token.json mounted into /app/token.json"
echo "client_secrets.json mounted into /app/client_secrets.json"

echo ""
echo "=========================================="
echo "       ALL SERVICES RUNNING"
echo "=========================================="

# ============================================================
# 27. CLEAN ENVIRONMENT
# ============================================================

unset SECRET_KEY
unset WORKER_SECRET
unset CLOUDFLARE_API_TOKEN

rm -f "$DEPLOY_ENV"

echo ""
echo "Temporary deployment secrets removed."
echo "Deployment finished successfully."