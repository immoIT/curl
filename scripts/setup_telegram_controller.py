"""Preflight and register the dedicated Telegram controller, without logging secrets."""
import json
import os
import re
import secrets
import subprocess
import sys
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, build_opener, HTTPRedirectHandler

from bolt_deploy_worker import find_account, call, APIError

CONTROLLER = "tg-control"
OWNER = "immoIT/curl:telegram-controller"
WEBHOOK = "https://tg-control.bsr-builds.workers.dev/telegram"
GITHUB = "https://api.github.com/repos/immoIT/curl/actions/workflows/server.yml"
GITHUB_NEW = "https://api.github.com/repos/mitv97321-glitch/curl/actions/workflows/server.yml"

class SetupError(RuntimeError):
    pass

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def request_json(url, method="GET", headers=None, body=None, allow_not_modified=False):
    try:
        req = Request(url, method=method, headers=headers or {},
                      data=None if body is None else json.dumps(body).encode())
        with build_opener(NoRedirect).open(req, timeout=25) as r:
            return json.load(r)
    except HTTPError as exc:
        if allow_not_modified and exc.code==400:
            try:
                description=str(json.load(exc).get("description","")).lower()
                if "message is not modified" in description:
                    return {"ok":True,"result":True}
                if "message to edit not found" in description:
                    return {"ok":True,"result":None}
            except (ValueError, OSError):
                pass
        raise SetupError(f"Remote API returned HTTP {exc.code}") from None
    except (ValueError, OSError) as exc:
        raise SetupError(f"Remote API request failed ({type(exc).__name__})") from None

def telegram(token, action, data=None):
    try:
        result = request_json("https://api.telegram.org/bot"+token+"/"+action,
                              "POST", {"Content-Type":"application/json"}, data or {},
                              allow_not_modified=action=="editMessageText")
    except SetupError as exc:
        raise SetupError("Telegram "+action+": "+str(exc)) from None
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
    github_new=os.environ.get("BOLT_NEW_GITHUB_TOKEN","")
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
    if not github_new:
        raise SetupError("New account repository-scoped BOLT_NEW_GITHUB_TOKEN is required")
    new_gh=request_json(GITHUB_NEW, headers={"Authorization":"Bearer "+github_new,"Accept":"application/vnd.github+json",
                                     "X-GitHub-Api-Version":"2026-03-10","User-Agent":"Bolt-Telegram-Controller"})
    if new_gh.get("name")!="Bolt Server" or new_gh.get("state")!="active":
        raise SetupError("New account token could not verify the active Bolt Server workflow")
    bot_user=telegram(bot,"getMe")
    if not bot_user.get("is_bot"):
        raise SetupError("Telegram token did not identify a bot")
    check_webhook(bot)
    account=find_account(cf,os.environ.get("CLOUDFLARE_ACCOUNT_ID",""))
    check_worker(account,cf)
    secret=secrets.token_urlsafe(32)
    print("::add-mask::"+secret,file=sys.stderr)
    data={"TELEGRAM_BOT_TOKEN":bot,"TELEGRAM_ADMIN_ID":admin,"BOLT_GITHUB_TOKEN":github,"BOLT_NEW_GITHUB_TOKEN":github_new,"TELEGRAM_WEBHOOK_SECRET":secret}
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,"w") as f:
        json.dump(data,f)
    print(account) # captured by the workflow; never prints token values.

def controller_request(data,url,body,wait_for_propagation=False):
    # Use the same curl client as the successful deploy health probe.
    # Pass authorization via stdin, not shell arguments or log output. Curl does not follow redirects.
    settings={"url":url,"request":"POST","data-binary":json.dumps(body),
              "write-out":"\\n%{http_code}","max-time":"25"}
    config="\n".join(k+" = "+json.dumps(v) for k,v in settings.items())
    config+="\nheader = "+json.dumps("Content-Type: application/json")
    config+="\nheader = "+json.dumps("X-Telegram-Bot-Api-Secret-Token: "+data["TELEGRAM_WEBHOOK_SECRET"])
    # Only the read-only /panel get may wait for a freshly deployed secret to propagate.
    if wait_for_propagation and not (url.endswith("/panel") and body.get("action")=="get"):
        raise SetupError("Only read-only panel lookup can wait for propagation")
    for attempt in range(6 if wait_for_propagation else 1):
        result=subprocess.run(["curl","--silent","--config","-"],input=config,text=True,capture_output=True,timeout=30)
        raw,_,status=result.stdout.rpartition("\n")
        if result.returncode or status.strip()!="403" or not wait_for_propagation or attempt==5:
            break
        time.sleep(5)
    if result.returncode or status.strip()!="200":
        raise SetupError("Authenticated controller request HTTP "+(status.strip() if re.fullmatch(r"\d{3}",status.strip()) else "unavailable"))
    try:
        return json.loads(raw)
    except ValueError:
        raise SetupError("Authenticated controller request returned invalid JSON") from None

def register(path):
    data=json.loads(Path(path).read_text())
    token=data["TELEGRAM_BOT_TOKEN"]
    check_webhook(token)
    admin_id=int(data["TELEGRAM_ADMIN_ID"])
    panel_url=WEBHOOK.rsplit("/",1)[0]+"/panel"
    current=controller_request(data,panel_url,{"action":"get","admin_id":admin_id},wait_for_propagation=True)
    result=telegram(token,"setWebhook",{"url":WEBHOOK,"secret_token":data["TELEGRAM_WEBHOOK_SECRET"],"allowed_updates":["message","callback_query"],
                                      "max_connections":1,"drop_pending_updates":False})
    if result is not True or telegram(token,"getWebhookInfo").get("url")!=WEBHOOK:
        raise SetupError("Telegram webhook could not be confirmed")
    telegram(token,"setMyCommands",{"commands":[]})
    chat=telegram(token,"getChat",{"chat_id":admin_id})
    if chat.get("type")!="private" or chat.get("id")!=admin_id:
        raise SetupError("Configured Telegram admin chat could not be verified")
    buttons=[[{"text":"Start Server","callback_data":"bolt:start","style":"success"}],
             [{"text":"Stop Server","callback_data":"bolt:stop","style":"danger"}],
             [{"text":"Server Status","callback_data":"bolt:status","style":"primary"}],
             [{"text":"Server Link","callback_data":"bolt:link"}],
             [{"text":"New Account (mitv97321)","callback_data":"bolt2:open","style":"primary"}]]
    keyboard={"inline_keyboard":buttons}
    previous_panel_id=current.get("message_id")
    # A previous panel can be invisible after a user clears history for themselves.
    # Deliver the replacement before retiring the proven former bot panel.
    message=telegram(token,"sendMessage",{"chat_id":admin_id,
        "text":"─"*48,
        "reply_markup":keyboard})
    if message.get("chat",{}).get("id")!=admin_id or not isinstance(message.get("message_id"),int):
        raise SetupError("Control panel delivery could not be confirmed")
    panel_id=message["message_id"]
    result=controller_request(data,panel_url,{"action":"set","admin_id":admin_id,"message_id":panel_id})
    if result.get("message_id")!=panel_id:
        raise SetupError("Control panel registration failed")
    if isinstance(previous_panel_id,int) and previous_panel_id>0 and previous_panel_id!=panel_id:
        try:
            telegram(token,"deleteMessage",{"chat_id":admin_id,"message_id":previous_panel_id})
        except SetupError:
            try:
                telegram(token,"editMessageReplyMarkup",{"chat_id":admin_id,"message_id":previous_panel_id,
                    "reply_markup":{"inline_keyboard":[]}})
            except SetupError:
                print("Previous menu unavailable; new panel is registered")
    print("Telegram menu panel registered")
    print("Telegram controller webhook and commands configured")
    # Synthetic status callback is authenticated and read-only, never sent to Telegram.
    body={"update_id":-(secrets.randbelow(2**48-1)+1),"callback_query":{
        "id":"deployment-smoke","data":"bolt:status","from":{"id":admin_id},
        "message":{"message_id":panel_id,"chat":{"id":admin_id,"type":"private"}}}}
    probe=controller_request(data,WEBHOOK,body)
    reply_method_ok=probe.get("method")=="editMessageReplyMarkup"
    reply_chat_ok=str(probe.get("chat_id"))==str(admin_id)
    reply_message_ok=probe.get("message_id")==panel_id
    rows=probe.get("reply_markup",{}).get("inline_keyboard",[])
    reply_menu_ok=rows[-2:]==[[{"text":"Refresh Status","callback_data":"bolt:status","style":"primary"}],
                              [{"text":"Back","callback_data":"bolt:home","style":"primary"}]]
    labels=[button.get("text","") for row in rows[:-2] for button in row]
    reply_status_ok=any(label.startswith("Worker:") for label in labels) and any(label.startswith("Actions:") for label in labels)
    if not all((reply_method_ok,reply_chat_ok,reply_message_ok,reply_menu_ok,reply_status_ok)) or "text" in probe:
        raise SetupError("Authenticated live-panel status smoke test failed")
    print("Authenticated live-panel status smoke test passed")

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
