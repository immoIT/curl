"""Preflight and register the dedicated Telegram controller, without logging secrets."""
import json
import os
import re
import secrets
import subprocess
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, build_opener, HTTPRedirectHandler

from bolt_deploy_worker import find_account, call, APIError

CONTROLLER = "tg-control"
OWNER = "immoIT/curl:telegram-controller"
WEBHOOK = "https://tg-control.bsr-builds.workers.dev/telegram"
GITHUB = "https://api.github.com/repos/immoIT/curl/actions/workflows/server.yml"

class SetupError(RuntimeError):
    pass

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def request_json(url, method="GET", headers=None, body=None):
    try:
        req = Request(url, method=method, headers=headers or {},
                      data=None if body is None else json.dumps(body).encode())
        with build_opener(NoRedirect).open(req, timeout=25) as r:
            return json.load(r)
    except HTTPError as exc:
        raise SetupError(f"Remote API returned HTTP {exc.code}") from None
    except (ValueError, OSError) as exc:
        raise SetupError(f"Remote API request failed ({type(exc).__name__})") from None

def telegram(token, action, data=None):
    result = request_json("https://api.telegram.org/bot"+token+"/"+action,
                          "POST", {"Content-Type":"application/json"}, data or {})
    if result.get("ok") is not True:
        raise SetupError(f"Telegram {action} failed; verify bot token and settings")
    return result.get("result")

def check_webhook(token):
    info = telegram(token,"getWebhookInfo")
    if not isinstance(info,dict) or info.get("url") not in ("",WEBHOOK):
        raise SetupError("Bot already has a different webhook. Use a new dedicated bot or remove that webhook yourself.")

def check_worker(account, token):
    scripts=call("GET",f"/accounts/{account}/workers/scripts",token).get("result",[])
    if not isinstance(scripts,list):
        raise SetupError("Unexpected Worker listing")
    if any(s.get("id")==CONTROLLER for s in scripts):
        settings=call("GET",f"/accounts/{account}/workers/scripts/{CONTROLLER}/settings",token).get("result",{})
        if not any(b.get("name")=="BOLT_CONTROLLER_OWNER" and b.get("type")=="plain_text" and b.get("text")==OWNER
                   for b in settings.get("bindings",[])):
            raise SetupError("tg-control already exists and is unrelated; refusing overwrite.")

def prepare(path):
    bot=os.environ.get("TELEGRAM_BOT_TOKEN","")
    admin=os.environ.get("TELEGRAM_ADMIN_ID","")
    github=os.environ.get("BOLT_GITHUB_TOKEN","")
    cf=os.environ.get("CLOUDFLARE_API_TOKEN","")
    if not re.fullmatch(r"\d+:[A-Za-z0-9_-]{20,}",bot):
        raise SetupError("TELEGRAM_BOT_TOKEN is missing or invalid")
    if not re.fullmatch(r"[1-9][0-9]{4,19}",admin) or int(admin) > 2**53-1:
        raise SetupError("TELEGRAM_ADMIN_ID must be the owner's numeric private Telegram user ID")
    if not github or not cf:
        raise SetupError("BOLT_GITHUB_TOKEN and CLOUDFLARE_API_TOKEN are required")
    # Read only the requested workflow before any deployment.
    gh=request_json(GITHUB, headers={"Authorization":"Bearer "+github,"Accept":"application/vnd.github+json",
                                    "X-GitHub-Api-Version":"2026-03-10","User-Agent":"Bolt-Telegram-Controller"})
    if gh.get("name")!="Bolt Server" or gh.get("state")!="active":
        raise SetupError("GitHub token could not verify the active Bolt Server workflow")
    bot_user=telegram(bot,"getMe")
    if not bot_user.get("is_bot"):
        raise SetupError("Telegram token did not identify a bot")
    check_webhook(bot)
    account=find_account(cf,os.environ.get("CLOUDFLARE_ACCOUNT_ID",""))
    check_worker(account,cf)
    secret=secrets.token_urlsafe(32)
    print("::add-mask::"+secret,file=sys.stderr)
    data={"TELEGRAM_BOT_TOKEN":bot,"TELEGRAM_ADMIN_ID":admin,"BOLT_GITHUB_TOKEN":github,"TELEGRAM_WEBHOOK_SECRET":secret}
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,"w") as f:
        json.dump(data,f)
    print(account) # captured by the workflow; never prints token values.

def register(path):
    data=json.loads(Path(path).read_text())
    token=data["TELEGRAM_BOT_TOKEN"]
    check_webhook(token)
    result=telegram(token,"setWebhook",{"url":WEBHOOK,"secret_token":data["TELEGRAM_WEBHOOK_SECRET"],"allowed_updates":["message","callback_query"],
                                      "max_connections":1,"drop_pending_updates":False})
    if result is not True or telegram(token,"getWebhookInfo").get("url")!=WEBHOOK:
        raise SetupError("Telegram webhook could not be confirmed")
    telegram(token,"setMyCommands",{"commands":[]})
    admin_id=int(data["TELEGRAM_ADMIN_ID"])
    chat=telegram(token,"getChat",{"chat_id":admin_id})
    if chat.get("type")!="private" or chat.get("id")!=admin_id:
        raise SetupError("Configured Telegram admin chat could not be verified")
    # Remove the previous keyboard under the composer before delivering inline controls.
    telegram(token,"sendMessage",{"chat_id":admin_id,
         "text":"Control panel moved into the chat.",
         "reply_markup":{"remove_keyboard":True}})
    buttons=[[{"text":"Start Server","callback_data":"bolt:start","style":"success"},
              {"text":"Stop Server","callback_data":"bolt:stop","style":"danger"}],
             [{"text":"Server Status","callback_data":"bolt:status","style":"primary"},
              {"text":"Server Link","callback_data":"bolt:link"}]]
    keyboard={"inline_keyboard":buttons}
    message=telegram(token,"sendMessage",{"chat_id":admin_id,
         "text":"BOLT SERVER CONTROL\n\nChoose an action below.\nMaximum session: 5 hours. One bounded recovery.",
         "reply_markup":keyboard})
    if message.get("chat",{}).get("id")!=admin_id:
        raise SetupError("Telegram control panel delivery could not be confirmed")
    print("Telegram live button panel delivered")
    print("Telegram controller webhook and commands configured")
    # Use a negative synthetic update ID, outside the normal Telegram update sequence.
    # This checks the authenticated Worker-to-Durable-Object command path, not message delivery.
    admin=int(data["TELEGRAM_ADMIN_ID"])
    body={"update_id":-(secrets.randbelow(2**48-1)+1),"message":{"text":"Open control panel",
          "chat":{"id":admin,"type":"private"},"from":{"id":admin}}}
    # Use the same curl client as the successful deploy health probe.
    # Pass authorization via stdin, not shell arguments or log output. Curl does not follow redirects.
    settings={"url":WEBHOOK,"request":"POST","data-binary":json.dumps(body),
              "write-out":"\\n%{http_code}","max-time":"25"}
    config="\n".join(k+" = "+json.dumps(v) for k,v in settings.items())
    config+="\nheader = "+json.dumps("Content-Type: application/json")
    config+="\nheader = "+json.dumps("X-Telegram-Bot-Api-Secret-Token: "+data["TELEGRAM_WEBHOOK_SECRET"])
    result=subprocess.run(["curl","--silent","--config","-"],input=config,text=True,capture_output=True,timeout=30)
    raw,_,status=result.stdout.rpartition("\n")
    if result.returncode or status.strip()!="200":
        raise SetupError("Authenticated controller inline panel smoke test HTTP "+(status.strip() if re.fullmatch(r"\d{3}",status.strip()) else "unavailable"))
    try:
        probe=json.loads(raw)
    except ValueError:
        raise SetupError("Authenticated controller inline panel smoke test returned invalid JSON") from None
    reply_method_ok=probe.get("method")=="sendMessage"
    reply_chat_ok=str(probe.get("chat_id"))==str(admin)
    reply_status_ok="BOLT SERVER CONTROL" in probe.get("text","")
    keyboard=probe.get("reply_markup",{}).get("inline_keyboard",[])
    reply_menu_ok=keyboard==buttons
    if not all((reply_method_ok,reply_chat_ok,reply_status_ok,reply_menu_ok)):
        print("Authenticated smoke test checks:",
              "method",reply_method_ok,"chat",reply_chat_ok,
              "status",reply_status_ok,"menu",reply_menu_ok)
        raise SetupError("Authenticated controller inline panel smoke test failed")
    print("Authenticated controller inline panel smoke test passed")

if __name__=="__main__":
    try:
        action,path=sys.argv[1:]
        if action=="prepare": prepare(path)
        elif action=="register": register(path)
        else: raise SetupError("Unknown deployment action")
    except (SetupError,APIError) as exc:
        print("::error::"+str(exc),file=sys.stderr); sys.exit(1)
    except Exception as exc:
        print("::error::Controller setup failed ("+type(exc).__name__+")",file=sys.stderr); sys.exit(1)
