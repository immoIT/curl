# Telegram Bolt Server controller

This is a dedicated Cloudflare Worker, `tg-control.bsr-builds.workers.dev`, independent of the existing `tg` Bolt server.
It receives authenticated Telegram webhooks and controls **only** the repository's `server.yml` workflow.
It does not deploy the VPS or automatically start a session merely by being deployed.

## Telegram control buttons
Deployment creates or reuses a single styled welcome message. Start, Stop, and Status are authenticated inline callbacks; Server Link opens the stable URL directly. Results and periodic session updates edit the same message’s inline buttons, with disabled result labels and no chat reply text. Only /start can reopen the welcome panel; other typed text does nothing.

- **Start Server**: start a new five-hour manual QA session with the existing tg Worker, public-no-login, production-full-access.
- **Stop Server**: disable recovery and request cancellation of active Bolt Server workflow runs.
- **Server Status**: Worker health, GitHub run status, and remaining time for bot-managed sessions.
- **Server Link**: stable server URL only.

There is at most **one** automatic recovery in an explicitly started session. A completed failed run, or three consecutive confirmed offline responses after a healthy run, can trigger it if at least 15 minutes remain. A manual stop or expiry does not restart the server. No new run after the original five-hour deadline; the runner and proxy also enforce that absolute deadline. Uncertain dispatch responses are reconciled via run name, never blindly duplicated. This is for development/testing, not continuous hosted runner usage.

## Configure securely

1. Create a **dedicated** bot in [@BotFather](https://t.me/BotFather) using `/newbot`. Keep its token private. Send `/start` to that bot.
2. Find your numeric Telegram ID from your own bot's update using the helper below (before setting its webhook). It accepts the token privately and prints only matching private chat IDs.
3. Create a [fine-grained GitHub personal access token](https://github.com/settings/personal-access-tokens/new) with access **only** to `immoIT/curl` and repository permission **Actions: Read and write**. No broad admin token is needed. Follow organization approval rules if applicable.
4. In [repository Actions secrets](https://github.com/immoIT/curl/settings/secrets/actions), add these:
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_ADMIN_ID`
   - `BOLT_GITHUB_TOKEN`
   The existing `CLOUDFLARE_API_TOKEN` is reused. If account discovery needs help, set the optional repository variable `CLOUDFLARE_ACCOUNT_ID` to the existing bsr-builds account ID. Never put tokens in repository files or chat.
5. Manually run [Telegram Controller](https://github.com/immoIT/curl/actions/workflows/telegram-controller.yml) on main. The deployment verifies the account and bot, refuses to overwrite an unrelated Worker or an unrelated webhook, deploys `tg-control`, verifies controller health, and registers the webhook and commands. If an existing bot webhook belongs to another app, use a new dedicated bot.
6. Open the bot’s private chat, tap **Server Status**, then tap **Start Server** when you are ready. The bot accepts commands only from the configured private administrator ID, not from groups or other users.

### Obtain your Telegram ID privately (run locally, not in GitHub Actions)

```python
import getpass, json, urllib.request
token = getpass.getpass("Telegram bot token: ")
url = "https://api.telegram.org/bot" + token + "/getUpdates"
try:
    with urllib.request.urlopen(url, timeout=15) as r:
        data = json.load(r)
    for update in data.get("result", []):
        m = update.get("message", {})
        if m.get("chat", {}).get("type") == "private":
            print("Private chat ID:", m["chat"]["id"])
except Exception:
    print("Unable to read updates. Check token and existing webhook.")
```

The bot control itself is private, but the selected tg Worker remains public and full-access as before. Do not share the stable server URL with people who should not access the real Drive library.

Reference: [Telegram Bot API](https://core.telegram.org/bots/api), [GitHub workflow dispatch](https://docs.github.com/en/rest/actions/workflows), [GitHub Actions usage terms](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features), [Cloudflare Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/).

## New account control
The existing bot can open a separate new-account panel via **New Account (mitv97321)** or /newbolt. Each account has separate durable storage, GitHub API token and Worker URL. Configure the original controller repository's encrypted BOLT_NEW_GITHUB_TOKEN with Actions read/write access only to mitv97321-glitch/curl. New-account dispatch uses the isolated library until its own production access is explicitly configured; old controls remain unchanged.
