#!/usr/bin/env bash
# Start a gated Quick Tunnel and publish its current origin through Worker tg.
set -euo pipefail
umask 077
work="$RUNNER_TEMP/bolt-worker-session"
mkdir -p "$work"
tunnel_pid=""
cleanup() {
    if [[ -n "$tunnel_pid" ]]; then
        kill "$tunnel_pid" >/dev/null 2>&1 || true
        wait "$tunnel_pid" >/dev/null 2>&1 || true
    fi
    docker rm -f bolt-worker-gate >/dev/null 2>&1 || true
    rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# The browser is public as requested, but the underlying tunnel is not.
# Use a new origin key per run, never the production Worker secret.
BOLT_ORIGIN_SECRET="$(openssl rand -hex 32)"
export BOLT_ORIGIN_SECRET
echo "::add-mask::$BOLT_ORIGIN_SECRET"
cat > "$work/default.conf" <<EOF
map \$http_upgrade \$connection_upgrade {
    default upgrade;
    '' close;
}
server {
    listen 127.0.0.1:5001;
    server_name _;
    access_log off;
    client_max_body_size 0;
    location / {
        if (\$http_x_bolt_worker_secret != "$BOLT_ORIGIN_SECRET") { return 403; }
        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Bolt-Worker-Secret "";
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$connection_upgrade;
        proxy_set_header X-Forwarded-Proto https;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_max_temp_file_size 0;
        proxy_read_timeout 3600;
        proxy_send_timeout 3600;
    }
}
EOF
docker run -d --name bolt-worker-gate --network host \
  --mount "type=bind,source=$work/default.conf,target=/etc/nginx/conf.d/default.conf,readonly" nginx:alpine >/dev/null
for attempt in $(seq 1 20); do
    if curl -fsS --max-time 3 -H "X-Bolt-Worker-Secret: $BOLT_ORIGIN_SECRET" http://127.0.0.1:5001/healthz >/dev/null; then break; fi
    sleep 1
done
curl -fsS --max-time 5 -H "X-Bolt-Worker-Secret: $BOLT_ORIGIN_SECRET" http://127.0.0.1:5001/healthz >/dev/null
[[ "$(curl -sS --max-time 5 -o /dev/null -w "%{http_code}" http://127.0.0.1:5001/healthz)" == 403 ]]
echo "Worker origin gate verified"

# Limit both the background tunnel and the Worker routing deadline.
now="$(date +%s)"
requested_end=$((now + PREVIEW_MINUTES * 60))
job_end=$((BOLT_QA_STARTED_AT + 300 * 60))
deadline="$requested_end"
if (( job_end < deadline )); then deadline="$job_end"; fi
if [[ -n "${BOLT_SESSION_DEADLINE_EPOCH:-}" ]]; then
    if [[ ! "$BOLT_SESSION_DEADLINE_EPOCH" =~ ^[1-9][0-9]{9}$ ]]; then
        echo "::error::Invalid controller deadline"; exit 1
    fi
    if (( BOLT_SESSION_DEADLINE_EPOCH < deadline )); then deadline="$BOLT_SESSION_DEADLINE_EPOCH"; fi
fi
remaining=$((deadline - now))
if (( remaining < 60 )); then echo "::error::Not enough QA time remaining"; exit 1; fi
export BOLT_EXPIRES_AT_MS=$((deadline * 1000))
# Separate the connector's local readiness from public DNS propagation.
# A runner's resolver may still return NXDOMAIN even after cloudflared connects.
stop_tunnel() {
    if [[ -n "$tunnel_pid" ]]; then
        kill "$tunnel_pid" >/dev/null 2>&1 || true
        wait "$tunnel_pid" >/dev/null 2>&1 || true
        tunnel_pid=""
    fi
}
start_tunnel() {
    local remaining_now allocated
    remaining_now=$((deadline - $(date +%s)))
    if (( remaining_now < 60 )); then return 1; fi
    tunnel_url=""
    : > "$work/tunnel.log"
    timeout "$remaining_now" cloudflared tunnel --metrics 127.0.0.1:20241 \
        --url http://127.0.0.1:5001 > "$work/tunnel.log" 2>&1 &
    tunnel_pid="$!"
    for attempt in $(seq 1 40); do
        if ! kill -0 "$tunnel_pid" 2>/dev/null; then return 1; fi
        allocated="$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "$work/tunnel.log" | tail -1 || true)"
        if [[ -n "$allocated" ]] && curl -fsS --max-time 3 http://127.0.0.1:20241/ready >/dev/null 2>&1; then
            tunnel_url="$allocated"
            return 0
        fi
        sleep 2
    done
    return 1
}
# A public probe is useful, but direct runner DNS is not the final Worker test.
# If reachable, require proof that the origin header is enforced.
# Exit 0: authenticated healthy + unauthenticated 403; 1: unsafe; 2: unreachable.
probe_origin() {
    local unauth_status
    if ! curl -fsS --max-time 8 "$@" \
        -H "X-Bolt-Worker-Secret: $BOLT_ORIGIN_SECRET" "$tunnel_url/healthz" 2>/dev/null |
        python3 -c 'import json,sys; assert json.load(sys.stdin).get("status")=="ok"' 2>/dev/null; then
        return 2
    fi
    if ! unauth_status="$(curl -sS --max-time 8 "$@" -o /dev/null -w "%{http_code}" "$tunnel_url/healthz" 2>/dev/null)"; then
        return 2
    fi
    if [[ "$unauth_status" != 403 ]]; then
        if [[ "$unauth_status" =~ ^2[0-9]{2}$ ]]; then return 1; fi
        return 2
    fi
    return 0
}

ready=false
direct_verified=false
for allocation in 1 2; do
    if ! start_tunnel; then
        stop_tunnel
        echo "::warning::Quick Tunnel connector did not become ready (attempt $allocation of 2)"
        continue
    fi
    ready=true
    echo "Quick Tunnel connector ready (attempt $allocation)"
    for attempt in $(seq 1 6); do
        if probe_origin; then
            direct_verified=true
            break
        else
            result=$?
            if [[ "$result" == 1 ]]; then echo "::error::Origin gate not enforced"; exit 1; fi
        fi
        # Cloudflare DoH avoids stale negative caching on the runner's resolver.
        # Normal TLS verification remains enabled; no hard-coded IP or DNS changes.
        if probe_origin --doh-url https://cloudflare-dns.com/dns-query; then
            direct_verified=true
            break
        else
            result=$?
            if [[ "$result" == 1 ]]; then echo "::error::Origin gate not enforced"; exit 1; fi
        fi
        sleep 3
    done
    if [[ "$direct_verified" == true ]]; then break; fi
    if [[ "$allocation" == 1 ]]; then
        echo "::warning::Quick Tunnel public DNS/origin not reachable; retrying one allocation within the same session"
        stop_tunnel
        ready=false
    fi
done
if [[ "$ready" != true || -z "$tunnel_url" ]]; then
    echo "::error::Quick Tunnel connector did not establish a ready connection"
    exit 1
fi
if [[ "$direct_verified" == true ]]; then
    echo "Quick Tunnel origin verified"
else
    echo "::warning::Runner could not verify public Quick Tunnel DNS/origin; using the end-to-end Worker health check instead"
fi
export BOLT_ORIGIN_HOST="$(printf '%s' "$tunnel_url" | sed 's#^https://##')"
worker_url="$(python3 scripts/bolt_deploy_worker.py)"
[[ "$worker_url" == "https://tg.bsr-builds.workers.dev" ]]
# Confirm the stable Worker actually reaches this runner before announcing it.
verified=false
probe_worker() {
    curl -fsS --max-time 10 "$@" "$worker_url/healthz" 2>/dev/null |
        python3 -c 'import json,sys; assert json.load(sys.stdin).get("status")=="ok"' 2>/dev/null
}
for attempt in $(seq 1 30); do
    if ! kill -0 "$tunnel_pid" 2>/dev/null; then
        echo "::error::Quick Tunnel stopped before Worker verification"
        exit 1
    fi
    if probe_worker || probe_worker --doh-url https://cloudflare-dns.com/dns-query; then
        verified=true
        break
    fi
    sleep 4
done
if [[ "$verified" != true ]]; then
    echo "::error::tg Worker deployed but end-to-end health verification failed (DNS/origin unreachable)"
    exit 1
fi
echo "Worker tg verified: $worker_url"
echo "The Worker is public. Cancel this workflow when QA is finished."
echo "The Worker remains at the same name but routes only while this run is available."
{
    echo "### Bolt Server Worker"
    echo "$worker_url"
    echo "Maximum session duration: 5 hours, including build."
} >> "$GITHUB_STEP_SUMMARY"
set +e
wait "$tunnel_pid"
result=$?
set -e
if [[ "$result" -ne 0 && "$result" -ne 124 ]]; then exit "$result"; fi
