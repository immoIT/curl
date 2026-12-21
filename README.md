# ⚡ Bolt Downloader — Automated Deployment

Bolt Downloader is a Flask + Socket.IO downloader application with direct URL and Google Drive support.

See [Playback diagnostics](DIAGNOSTICS.md) for browser log export, server logging, range handling and offline tests.

## Deployment architecture

```text
Internet
   │
   ▼
Cloudflare Worker (workers.dev URL returned by Wrangler)
   │  X-Worker-Secret
   ▼
Cloudflare Quick Tunnel (trycloudflare.com)
   │
   ▼
Nginx Gatekeeper :10000
   │
   ▼
Docker app :5000 (host loopback only)
```

The application is not published directly on the public interface. Nginx validates `X-Worker-Secret` before proxying to the Flask app.

## GitHub Actions deployment

Every push to `main` runs `.github/workflows/deploy.yml` and updates the server automatically.

### GitHub Variables

| Variable | Example |
|---|---|
| `WORKER_NAME` | `curl-v2` |
| `APP_PORT` | `5000` |
| `GATEKEEPER_PORT` | `10000` |

### GitHub Secrets

| Secret | Purpose |
|---|---|
| `SERVER_HOST` | Server hostname/IP |
| `SERVER_USER` | SSH user |
| `SERVER_SSH_KEY` | SSH private key used by Actions |
| `SECRET_KEY` | Flask secret key |
| `WORKER_SECRET` | Shared Worker → Nginx secret |
| `CLOUDFLARE_API_TOKEN` | Wrangler deployment token |
| `GOOGLE_TOKEN_JSON` | Google OAuth token JSON contents |
| `GOOGLE_CLIENT_SECRETS_JSON` | Google OAuth client JSON contents |

Do **not** commit Google OAuth files or Cloudflare credentials to Git.

## Automatic Worker URL

The deployment does not construct or hardcode a `workers.dev` URL. After `wrangler deploy`, it reads the URL returned by Wrangler:

```bash
WORKER_URL=$(printf '%s\n' "$DEPLOY_OUTPUT" \
  | grep -oE 'https://[^[:space:]]+\.workers\.dev' \
  | tail -n1)
```

That detected URL is printed as the final Worker URL and is also used for the deployment health check.

## Server bootstrap

On the first deployment, the GitHub Action installs Git/Docker when needed, clones the repository, and then runs `deploy.sh`. Subsequent deployments fetch `origin/main`, reset to it, rebuild the image, restart the app/gatekeeper/tunnel, and redeploy the Worker against the newly generated Quick Tunnel URL.

## Local development

```bash
pip install -r requirements.txt
python app.py
```

The Flask development server listens on port `5000`.
