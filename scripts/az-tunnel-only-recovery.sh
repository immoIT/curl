#!/usr/bin/env bash
# One-time production tunnel-only recovery. Never rebuild/prune/stop containers or change Drive.
set -euo pipefail
umask 077
[[ "$GITHUB_REPOSITORY" == immoIT/curl && "$GITHUB_REF" == refs/heads/recovery/az-tunnel-only-20261229 && "$GITHUB_RUN_ATTEMPT" == 1 ]]
[[ "$WORKER_NAME" == az-curl-v2 && -n "$SERVER_HOST" && -n "$SERVER_USER" && -n "$SERVER_SSH_KEY" && -n "$WORKER_SECRET" && -n "$CLOUDFLARE_API_TOKEN" ]]
[[ "$GITHUB_RUN_ID" =~ ^[0-9]+$ ]]
public="https://az-curl-v2.bsr-builds.workers.dev"
health_ok() { python3 -c 'import json,sys; assert json.load(sys.stdin).get("status") == "ok"'; }
if curl -A 'BoltServerAndroid/1.7' -fsS --max-time 12 "$public/healthz" 2>/dev/null | health_ok 2>/dev/null; then
    echo "Production already healthy; no recovery changes made."
    exit 0
fi
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
printf '%s\n' "$SERVER_SSH_KEY" > "$work/key"
chmod 600 "$work/key"
ssh-keyscan -H "$SERVER_HOST" > "$work/known_hosts" 2>/dev/null
ssh_opts=(-i "$work/key" -o "UserKnownHostsFile=$work/known_hosts" -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=15)
remote="$SERVER_USER@$SERVER_HOST"
echo "Checking existing application and gateway without changing either."
ssh "${ssh_opts[@]}" "$remote" 'set -e
  test "$(sudo docker inspect -f "{{.State.Running}}" curl_container)" = true
  test "$(sudo docker inspect -f "{{.State.Running}}" gatekeeper-v2)" = true
  curl -A "BoltServerAndroid/1.7" -fsS --max-time 15 http://127.0.0.1:5000/healthz | python3 -c '\''import json,sys; assert json.load(sys.stdin).get("status") == "ok"'\''
  sudo docker image inspect cloudflare/cloudflared:latest >/dev/null
' >/dev/null
mkdir -p "$work/worker/src"
scp -q "${ssh_opts[@]}" "$remote:~/worker/src/index.js" "$work/worker/src/index.js"
scp -q "${ssh_opts[@]}" "$remote:~/worker/wrangler.toml" "$work/worker/wrangler.toml"
python3 - "$work/worker" <<'PY'
import pathlib, re, sys, tomllib
p=pathlib.Path(sys.argv[1])
config=tomllib.loads((p/'wrangler.toml').read_text())
assert config.get('name')=='az-curl-v2' and config.get('main')=='src/index.js'
src=(p/'src/index.js').read_text()
assert len(re.findall(r'url\.hostname\s*=\s*"([a-z0-9-]+\.trycloudflare\.com)"',src))==1
assert 'env.WORKER_SECRET' in src and '"X-Worker-Secret"' in src
PY
echo "Starting one additional quick tunnel; existing containers untouched."
new_name="cloudflared-recovery-$GITHUB_RUN_ID"
new_host="$(ssh "${ssh_opts[@]}" "$remote" bash -s -- "$new_name" <<'REMOTE'
set -euo pipefail
name="$1"
[[ "$name" =~ ^cloudflared-recovery-[0-9]+$ ]]
if sudo docker inspect "$name" >/dev/null 2>&1; then exit 1; fi
sudo docker run -d --pull=never --network host --name "$name" cloudflare/cloudflared:latest \
    tunnel --no-autoupdate --protocol http2 --url http://127.0.0.1:10000 >/dev/null
for i in $(seq 1 30); do
  host="$(sudo docker logs "$name" 2>&1 | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -n1 | sed 's#^https://##' || true)"
  if [[ "$host" =~ ^[a-z0-9-]+\.trycloudflare\.com$ ]]; then
    test "$(sudo docker inspect -f '{{.State.Running}}' "$name")" = true
    printf '%s' "$host"
    exit 0
  fi
  sleep 2
done
exit 1
REMOTE
)"
[[ "$new_host" =~ ^[a-z0-9-]+\.trycloudflare\.com$ ]]
# GitHub's masking command does not expose the hostname in published output.
printf '::add-mask::%s\n' "$new_host"
echo "Waiting for DNS and authenticated gateway health before Worker cutover."
# Two independent recursive resolvers; no credentials passed to DNS lookups.
python3 - "$new_host" <<'PY'
import json,sys,time,urllib.parse,urllib.request
name=sys.argv[1]
urls=['https://cloudflare-dns.com/dns-query','https://dns.google/resolve']
for _ in range(24):
    try:
        good=[]
        for url in urls:
            req=urllib.request.Request(url+'?'+urllib.parse.urlencode({'name':name,'type':'A'}), headers={'Accept':'application/dns-json'})
            with urllib.request.urlopen(req, timeout=8) as res:
                d=json.load(res)
            good.append(d.get('Status')==0 and any(a.get('type')==1 for a in d.get('Answer',[])))
        if all(good): break
    except Exception: pass
    time.sleep(5)
else:
    sys.exit("New Quick Tunnel DNS did not resolve. Worker unchanged.")
PY
gateway_ok=0
for i in $(seq 1 12); do
    if curl -A 'BoltServerAndroid/1.7' -fsS --max-time 15 -H "X-Worker-Secret: $WORKER_SECRET" "https://$new_host/healthz" 2>/dev/null | health_ok 2>/dev/null; then
        gateway_ok=1; break
    fi
    sleep 5
done
[[ "$gateway_ok" == 1 ]] || { echo "New gateway health not verified. Worker unchanged."; exit 1; }
echo "New tunnel DNS and local authenticated gateway health verified."
# Change precisely one origin assignment in the existing source. Preserve headers, config and existing secret binding.
python3 - "$work/worker/src/index.js" "$new_host" <<'PY'
import pathlib,re,sys
p=pathlib.Path(sys.argv[1])
host=sys.argv[2]
assert re.fullmatch(r'[a-z0-9-]+\.trycloudflare\.com',host)
s=p.read_text()
updated,count=re.subn(r'(url\.hostname\s*=\s*")[a-z0-9-]+\.trycloudflare\.com(")',lambda m:m[1]+host+m[2],s)
assert count==1 and updated!=s
p.write_text(updated)
PY
echo "Refreshing only az-curl-v2 Worker origin."
(cd "$work/worker" && npx --yes wrangler@latest deploy --name az-curl-v2 --keep-vars > "$work/wrangler.log" 2>&1) || { echo "Worker deploy command failed; consult Cloudflare dashboard. No second attempt."; exit 1; }
echo "Checking production route and Socket.IO after cutover."
live=0
for i in $(seq 1 15); do
    if curl -A 'BoltServerAndroid/1.7' -fsS --max-time 12 "$public/healthz" 2>/dev/null | health_ok 2>/dev/null &&
       curl -A 'BoltServerAndroid/1.7' -fsS --max-time 12 "$public/socket.io/?EIO=4&transport=polling" 2>/dev/null | python3 -c 'import json,sys; s=sys.stdin.read(); assert s.startswith("0"); assert json.loads(s[1:]).get("sid")' 2>/dev/null; then
      live=1; break
    fi
    sleep 5
done
[[ "$live" == 1 ]] || { echo "Worker deployment succeeded but public health or socket handshake was not confirmed. No restart or repeat deploy."; exit 1; }
code="$(curl -A 'BoltServerAndroid/1.7' -sS --max-time 20 -o "$work/no-file.json" -w '%{http_code}' -F 'probe=no_file' "$public/upload_sub_native/fake-id")"
[[ "$code" == 400 ]]
python3 - "$work/no-file.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
assert d.get('success') is False and d.get('error')=='No file'
PY
echo "Production health 200, Socket.IO handshake verified, subtitle no-file guard 400. No actual upload."
# No Docker cleanup here. Leave both tunnels untouched as instructed.
