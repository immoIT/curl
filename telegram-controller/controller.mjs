import {verifyMiniRequest} from "./mini-verify.mjs";
/*
 * Private Telegram controller for a single, explicitly started Bolt QA session.
 * No endless restarts, no production deployment, no arbitrary GitHub commands.
 */
import newControllerWorker, {BoltController as NewControllerBase} from "./new-controller.mjs";

const REPO = "immoIT/curl";
const WORKFLOW = "server.yml";
const API = "https://api.github.com/repos/" + REPO + "/actions";
const WORKER = "https://tg.bsr-builds.workers.dev";
const MAX_MS = 5 * 60 * 60 * 1000;
const INTERVAL = 2 * 60 * 1000;
const MIN_RECOVERY_MS = 15 * 60 * 1000;
const WAIT_DISPATCH_MS = 10 * 60 * 1000;
const ACTIVE = new Set(["queued", "in_progress", "requested", "waiting", "pending"]);
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const MENU_BUTTONS=Object.freeze({
    "bolt:start":"startmenu",
    "bolt:stop":"stopmenu",
    "bolt:status":"status",
    "bolt:link":"link",
    "bolt:confirm-start":"startserver",
    "bolt:confirm-stop":"stopserver",
    "bolt:home":"home"
});
const WELCOME="<b>Welcome to Bolt Server</b>\n<i>Live control panel</i>\n\n<b>Session limit:</b> 5 hours\n<b>Auto-recovery:</b> One retry\n\nSelect an option below.";
// Inline buttons require a nonempty anchor message. A thin visual divider
// replaces the heading and expands the client-controlled message bubble.
const PANEL_TEXT="─".repeat(48);
const button=(text,callback_data,style)=>({text,callback_data,...(style?{style}:{})});
const CONTROLS=[
    [button("Start Server","bolt:start","success")],
    [button("Stop Server","bolt:stop","danger")],
    [button("Server Status","bolt:status","primary")],
    [button("Server Link","bolt:link")],
    [button("New Account (mitv97321)","bolt2:open","primary")]
];
const BACK=button("Back","bolt:home","primary");
const MENU={inline_keyboard:CONTROLS};
function panelMarkup(result="",view="status") {
    if (view==="home") return MENU;
    const rows=[];
    for (const line of result.split("\n")) {
        const value=line.trim();
        if (!value || value===WORKER) continue;
        const words=value.split(/\s+/); let label="";
        for (const word of words) {
            if (label && (label+" "+word).length>48) { rows.push(label); label=word; }
            else label+=(label?" ":"")+word;
        }
        if(label) rows.push(label);
    }
    const resultRows=rows.slice(0,10).map(text=>{
        const style=/^Worker: online|^Start requested|^Server stopped/i.test(text)?"success":/^Worker: offline|^error|^GitHub.*rejected|^Session expired/i.test(text)?"danger":/^Actions:/i.test(text)?"primary":null;
        return [{text,disabled:{},...(style?{style}:{})}];
    });
    const option=view==="start"?button("Confirm Start","bolt:confirm-start","success"):
        view==="stop"?button("Confirm Stop","bolt:confirm-stop","danger"):
        view==="link"?{text:"Open Website",url:WORKER,style:"primary"}:
        button("Refresh Status","bolt:status","primary");
    return {inline_keyboard:[...resultRows,[option],[BACK]]};
}

class GitHubError extends Error {
    constructor(status) { super("GitHub API HTTP " + status); this.status = status; }
}
const safeId = x => Number.isSafeInteger(x) && x > 0;
function eqSecret(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    let different = 0;
    for (let i = 0; i < a.length; i++) different |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return different === 0;
}
function adminRejectReason(update, env) {
    const cb=update?.callback_query;
    const m=cb?cb.message:update?.message;
    if (!m) return "no_message";
    if (m.chat?.type!=="private") return "not_private";
    if (!env.TELEGRAM_ADMIN_ID) return "admin_not_configured";
    if (String((cb?cb.from:m.from)?.id)!==String(env.TELEGRAM_ADMIN_ID)) return "sender_mismatch";
    if (String(m.chat?.id)!==String(env.TELEGRAM_ADMIN_ID)) return "chat_mismatch";
    if (!Number.isSafeInteger(update.update_id)) return "invalid_update_id";
    if (cb) {
        if (typeof cb.id!=="string" || !cb.id || cb.id.length>256 || !safeId(m.message_id)) return "invalid_callback";
        if (typeof cb.data!=="string" || !Object.prototype.hasOwnProperty.call(MENU_BUTTONS,cb.data)) return "unknown_button";
    } else if (typeof m.text!=="string") return "no_text";
    return null;
}
function adminMessage(update, env) {
    if (adminRejectReason(update,env)) return null;
    // Only callbacks from the live panel execute actions. /start opens the welcome panel; other text is ignored.
    return update.callback_query?MENU_BUTTONS[update.callback_query.data]: /^\/start(?:@[A-Za-z0-9_]+)?(?:\s.*)?$/i.test(update.message.text.trim())?"welcome":"ignore";
}
async function acknowledgeCallback(env, id) {
    try {
        const r=await timedFetch("https://api.telegram.org/bot"+env.TELEGRAM_BOT_TOKEN+"/answerCallbackQuery",{
            method:"POST",headers:{"Content-Type":"application/json"},
            body:JSON.stringify({callback_query_id:id})
        },3000);
        if (!r.ok) console.warn("BOLT_TG_CALLBACK_ACK_HTTP_ERROR",r.status);
    } catch (_) { console.warn("BOLT_TG_CALLBACK_ACK_TRANSPORT_ERROR"); }
}
async function timedFetch(url, init={}, timeoutMs=12000) {
    // Older Workers compatibility dates reject the "error" mode before making a request.
    // Manual mode plus explicit failure preserves the no-redirect credential boundary.
    const response=await fetch(url,{...init,signal:AbortSignal.timeout(timeoutMs),redirect:"manual"});
    if ([301,302,303,307,308].includes(response.status)) throw new Error("Upstream redirect rejected");
    return response;
}
async function github(env, path, method="GET", body) {
    const res = await timedFetch(API + path, {
        method, headers: {Authorization:"Bearer "+env.BOLT_GITHUB_TOKEN, Accept:"application/vnd.github+json",
            "Content-Type":"application/json", "User-Agent":"Bolt-Telegram-Controller", "X-GitHub-Api-Version":"2026-03-10"},
        ...(body === undefined ? {} : {body:JSON.stringify(body)})
    });
    if (!res.ok) throw new GitHubError(res.status);
    if (res.status === 204 || res.status === 202) return null;
    return res.json();
}
async function listRuns(env) {
    const result = await github(env, "/workflows/"+WORKFLOW+"/runs?event=workflow_dispatch&per_page=50");
    if (!Array.isArray(result?.workflow_runs)) throw Error("Invalid workflow listing");
    return result.workflow_runs;
}
async function activeRuns(env) {
    // Inspect all relevant active statuses instead of relying on recent history.
    const found = new Map();
    const results = await Promise.all(["in_progress","queued","waiting","pending","requested"].map(status =>
        github(env, "/workflows/"+WORKFLOW+"/runs?status="+status+"&per_page=100")));
    for (const result of results) {
        if (!Array.isArray(result?.workflow_runs) || result.total_count > 100) throw Error("Cannot determine active runs safely");
        for (const r of result.workflow_runs) if (safeId(r.id) && ACTIVE.has(r.status)) found.set(r.id,r);
    }
    return [...found.values()];
}
async function health() {
    try {
        const r = await timedFetch(WORKER+"/healthz", {headers:{"Cache-Control":"no-cache"}});
        if (r.ok) {
            const b = await r.json().catch(()=>null);
            return b?.status === "ok" ? "online" : "unknown";
        }
        // An explicit gateway/Worker outage is different from an inaccessible probe.
        return [502,503,522,523,530].includes(r.status) ? "offline" : "unknown";
    } catch (_) { return "unknown"; }
}
async function telegramApi(env,method,body) {
    try {
        const r=await timedFetch("https://api.telegram.org/bot"+env.TELEGRAM_BOT_TOKEN+"/"+method,{
            method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)
        });
        const data=await r.json().catch(()=>null);
        if (r.ok && data?.ok===true) return {ok:true,result:data.result};
        const description=String(data?.description||"").toLowerCase();
        if (r.status===400 && description.includes("message is not modified")) return {ok:true};
        if (r.status===400 && (description.includes("message to edit not found")||description.includes("message to delete not found"))) return {ok:false,missing:true};
        console.warn("BOLT_TG_PANEL_HTTP_ERROR",r.status);
        return {ok:false};
    } catch (_) { console.warn("BOLT_TG_PANEL_TRANSPORT_ERROR"); return {ok:false}; }
}
function remaining(s, now=Date.now()) {
    const m = Math.max(0, Math.ceil((s.deadline-now)/60000));
    return Math.floor(m/60)+"h "+m%60+"m";
}
function canRecover(s, now=Date.now()) {
    return s.attempts < 2 && !s.stopping && !s.recoveryBlocked && s.deadline-now >= MIN_RECOVERY_MS;
}
function exactExpiry(s) {
    return new Date(s.deadline).toLocaleString("en-IN",{timeZone:"Asia/Kolkata",dateStyle:"medium",timeStyle:"short"})+" IST";
}
export default {
    async fetch(request, env) {
        const path = new URL(request.url).pathname;
        if (path === "/miniapp/verify-bolt-server") return verifyMiniRequest(request,env);
        if (request.method === "GET" && path === "/healthz") return Response.json({status:"ok",service:"bolt-telegram-controller"});
        if (request.method!=="POST" || !["/telegram","/panel"].includes(path)) return new Response("Not found",{status:404});
        if (!eqSecret(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.TELEGRAM_WEBHOOK_SECRET)) { console.warn("BOLT_TG_WEBHOOK_AUTH_FAILED"); return new Response("Forbidden",{status:403}); }
        let update;
        try { update=await request.json(); } catch (_) { return new Response("Bad request",{status:400}); }
        // Distinct callbacks and commands are handed to the new controller only.
        // Its own admin/secret checks and durable state are independent.
        if (path==="/telegram" && (typeof update?.callback_query?.data==="string" && update.callback_query.data.startsWith("bolt2:") ||
            typeof update?.message?.text==="string" && /^\/newbolt(?:@[A-Za-z0-9_]+)?(?:\s.*)?$/i.test(update.message.text.trim()))) {
            if (!env.NEW_CONTROLLER || !env.BOLT_NEW_GITHUB_TOKEN) return new Response("New account is not configured",{status:503});
            return newControllerWorker.fetch(new Request(request.url,{method:"POST",headers:request.headers,body:JSON.stringify(update)}),
                {...env,CONTROLLER:env.NEW_CONTROLLER,BOLT_GITHUB_TOKEN:env.BOLT_NEW_GITHUB_TOKEN});
        }
        if (path==="/panel") {
            if (String(update.admin_id)!==String(env.TELEGRAM_ADMIN_ID) ||
                !["get","set"].includes(update.action) || (update.action==="set" && !safeId(update.message_id)))
                return new Response("Bad request",{status:400});
            const object=env.CONTROLLER.get(env.CONTROLLER.idFromName("bolt-controller"));
            return object.fetch("https://controller.internal/panel",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(update)});
        }
        if (!adminMessage(update,env)) { console.warn("BOLT_TG_WEBHOOK_IGNORED",adminRejectReason(update,env)); return new Response("OK"); } // no response to other Telegram users
        console.info("BOLT_TG_WEBHOOK_ACCEPTED");
        const object = env.CONTROLLER.get(env.CONTROLLER.idFromName("bolt-controller"));
        return object.fetch("https://controller.internal/update",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(update)});
    }
};

export class BoltController {
    constructor(state, env) {
        this.storage=state.storage;
        this.env=env;
        this.queue=Promise.resolve();
        this.webhookReply=null;
    }
    serial(fn) {
        const work=this.queue.then(fn);
        this.queue=work.catch(()=>{});
        return work;
    }
    async updatePanel(text) {
        const id=await this.storage.get("panel_id");
        const view=await this.storage.get("panel_view")||"home";
        if (!safeId(id)||view==="home"||view==="link") return false;
        const markup=panelMarkup(text,view);
        await this.storage.put("panel_markup",markup);
        const result=await telegramApi(this.env,"editMessageReplyMarkup",{
            chat_id:this.env.TELEGRAM_ADMIN_ID,message_id:id,reply_markup:markup
        });
        if (result.missing) await this.storage.delete("panel_id");
        return result.ok;
    }
    async reschedule() {
        const cleanup=await this.storage.get("cleanup_messages")||[];
        const times=[await this.storage.get("welcome_due"),await this.storage.get("monitor_due"),...cleanup.map(x=>x.due)].filter(Number.isFinite);
        if (times.length) await this.storage.setAlarm(Math.max(Date.now()+1,Math.min(...times)));
        else await this.storage.deleteAlarm();
    }
    async queueCleanup(ids,due) {
        const list=await this.storage.get("cleanup_messages")||[];
        const panel=await this.storage.get("panel_id");
        for (const id of ids) if(safeId(id)&&id!==panel&&!list.some(x=>x.id===id)) list.push({id,due,retries:0});
        await this.storage.put("cleanup_messages",list);
        await this.reschedule();
    }
    async cleanupMessages() {
        const list=await this.storage.get("cleanup_messages")||[];
        const panel=await this.storage.get("panel_id");
        const now=Date.now(),pending=[];
        let handled=false;
        for(const x of list) {
            if(!safeId(x.id)||x.id===panel) continue;
            if(x.due>now){pending.push(x);continue;}
            handled=true;
            const result=await telegramApi(this.env,"deleteMessage",{chat_id:this.env.TELEGRAM_ADMIN_ID,message_id:x.id});
            if(!result.ok&&!result.missing&&x.retries<2) pending.push({...x,due:Date.now()+5000,retries:x.retries+1});
        }
        await this.storage.put("cleanup_messages",pending);
        return handled;
    }
    async welcome(commandId) {
        const previous=await this.storage.get("panel_id");
        const now=Date.now();
        // Preserve the pre-existing session alarm during migration.
        const s=await this.storage.get("session");
        if(s&&!s.ended&&!Number.isFinite(await this.storage.get("monitor_due"))) {
            const existing=await this.storage.getAlarm();
            await this.storage.put("monitor_due",Math.min(existing||now+INTERVAL,s.deadline));
        }
        const greeting=await telegramApi(this.env,"sendMessage",{chat_id:this.env.TELEGRAM_ADMIN_ID,
            text:WELCOME,parse_mode:"HTML",link_preview_options:{is_disabled:true}});
        // Only the verified admin's /start command and this bot's greeting are temporary.
        await this.queueCleanup([commandId,greeting.ok?greeting.result?.message_id:null],Date.now()+5000);
        // A user can clear chat history for themselves without the bot knowing.
        // Editing a previously hidden message may succeed but still show no buttons.
        // Always deliver a fresh persistent menu below the temporary welcome.
        const body={chat_id:this.env.TELEGRAM_ADMIN_ID,text:PANEL_TEXT,reply_markup:MENU};
        const result=await telegramApi(this.env,"sendMessage",body);
        if (!result.ok||!safeId(result.result?.message_id)) return new Response("OK");
        const id=result.result.message_id;
        await this.storage.put("panel_id",id);
        await this.storage.put("panel_view","home");
        await this.storage.put("panel_markup",MENU);
        // Only retire the previous registered bot panel after the fresh one exists.
        if(safeId(previous)&&previous!==id) {
            const removed=await telegramApi(this.env,"deleteMessage",{chat_id:this.env.TELEGRAM_ADMIN_ID,message_id:previous});
            if(!removed.ok&&!removed.missing)
                await telegramApi(this.env,"editMessageReplyMarkup",{chat_id:this.env.TELEGRAM_ADMIN_ID,
                    message_id:previous,reply_markup:{inline_keyboard:[]}});
        }
        // A prior release might have scheduled an edit of the old welcome text.
        await this.storage.delete("welcome_due");
        await this.storage.delete("welcome_retries");
        await this.reschedule();
        return new Response("OK");
    }
    async reply(text) {
        if (this.webhookReply !== null) { this.webhookReply.push(text); return true; }
        return this.updatePanel(text);
    }
    fetch(request) {
        return this.serial(async()=>{
            const update=await request.json();
            if (new URL(request.url).pathname==="/panel") {
                if (String(update.admin_id)!==String(this.env.TELEGRAM_ADMIN_ID)) return new Response("Forbidden",{status:403});
                if (update.action==="set" && safeId(update.message_id)) {
                    await this.storage.put("panel_id",update.message_id);
                    await this.storage.put("panel_view","home");
                    await this.storage.put("panel_markup",MENU);
                }
                else if (update.action!=="get") return new Response("Bad request",{status:400});
                return Response.json({message_id:(await this.storage.get("panel_id"))||null});
            }
            const command=adminMessage(update,this.env);
            if (!command || command==="ignore" || (update.update_id<0&&command!=="status")) return new Response("OK");
            const recent=await this.storage.get("updates")||[];
            if (recent.includes(update.update_id)) return new Response("OK");
            await this.storage.put("updates",[...recent.slice(-63),update.update_id]);
            if (command==="welcome") return this.welcome(update.message.message_id);
            const cb=update.callback_query;
            if (update.update_id>=0) await acknowledgeCallback(this.env,cb.id);
            const id=cb.message.message_id;
            const current=await this.storage.get("panel_id");
            if (safeId(current) && current!==id) {
                // Stale panels should not run commands. Remove their buttons without a new chat message.
                return Response.json({method:"editMessageReplyMarkup",chat_id:this.env.TELEGRAM_ADMIN_ID,
                    message_id:id,reply_markup:{inline_keyboard:[]}});
            }
            if (!safeId(current)) await this.storage.put("panel_id",id);
            const view=command==="home"?"home":command==="startmenu"?"start":command==="stopmenu"?"stop":command==="link"?"link":"status";
            // Only an option visible in its current submenu may mutate server state.
            const previousView=await this.storage.get("panel_view")||"home";
            if ((command==="startserver"&&previousView!=="start")||(command==="stopserver"&&previousView!=="stop"))
                return new Response("OK");
            const synthetic=update.update_id<0;
            if(synthetic&&command!=="status") return new Response("OK");
            if(!synthetic) await this.storage.put("panel_view",view);
            this.webhookReply=[];
            let reply;
            try {
                if (command==="startserver") await this.start();
                else if (command==="stopserver") await this.stop();
                else if (["status","startmenu","stopmenu"].includes(command)) await this.status(false);
            } catch (e) {
                console.warn("BOLT_TG_COMMAND_ERROR",e instanceof GitHubError?"github_http_"+e.status: e instanceof TypeError?"type_error":e?.name==="TimeoutError"?"timeout":"other");
                await this.reply(e instanceof GitHubError?"GitHub API error: HTTP "+e.status:"Unable to confirm action. Refresh status.");
            } finally {
                reply=this.webhookReply.join("\n");
                this.webhookReply=null;
            }
            const markup=panelMarkup(reply,view);
            if(!synthetic) await this.storage.put("panel_markup",markup);
            return Response.json({method:"editMessageReplyMarkup",chat_id:this.env.TELEGRAM_ADMIN_ID,
                message_id:id,reply_markup:markup});
        });
    }
    async save(s) { await this.storage.put("session",s); }
    async schedule(s) {
        await this.storage.put("monitor_due",Math.min(Date.now()+INTERVAL,s.deadline));
        await this.reschedule();
    }
    async finish(s, text) {
        s.ended=true;
        await this.save(s);
        await this.storage.delete("monitor_due");
        await this.reschedule();
        if (text) await this.reply(text);
    }
    async start() {
        const old=await this.storage.get("session");
        // The saved deadline alone is not proof that a server is still running.
        const active=await activeRuns(this.env);
        if (active.length) {
            await this.reply(old&&!old.ended&&old.stopping?"Server stopping. Refresh status.":"Session already running\nActions: "+active[0].status);
            return;
        }
        if (old&&!old.ended) {
            const run=await this.resolveRun(old);
            if (run&&ACTIVE.has(run.status)) {
                await this.reply("Session already running\nActions: "+run.status);
                return;
            }
            if (!run&&!old.stopping&&Date.now()-old.dispatchAt<=WAIT_DISPATCH_MS) {
                await this.reply("Checking previous start request");
                return;
            }
            if (run&&run.status!=="completed") {
                await this.reply("Previous run status unknown. Refresh status.");
                return;
            }
            // Confirmed terminal run or expired unmatched dispatch: retire stale state.
            await this.finish(old);
        }
        const now=Date.now();
        const s={id:crypto.randomUUID().replace(/-/g,""),deadline:now+MAX_MS,
            attempts:0,ended:false,stopping:false,runId:null,requestKey:null,
            dispatchAt:0,onlineSeen:false,badCount:0,recoveryPending:false,monitorErrors:0};
        await this.dispatch(s,false);
    }
    async dispatch(s, recovery) {
        if (s.ended || s.stopping || s.attempts>=2 || s.deadline-Date.now()<60000) {
            await this.finish(s,"Session ended. No restart.");
            return;
        }
        s.attempts++;
        s.runId=null;
        s.requestKey=s.id+"-"+s.attempts;
        s.dispatchAt=Date.now();
        s.onlineSeen=false;
        s.badCount=0;
        s.recoveryPending=false;
        await this.save(s);
        await this.schedule(s);
        try {
            const result=await github(this.env,"/workflows/"+WORKFLOW+"/dispatches","POST",{ref:"main",inputs:{
                url_mode:"worker-tg",access_mode:"public-no-login",library_mode:"production-full-access",preview_minutes:"300",
                controller_session_id:s.requestKey,session_deadline_epoch:String(Math.floor(s.deadline/1000))
            }});
            if (safeId(result?.workflow_run_id)) s.runId=result.workflow_run_id;
            await this.save(s);
            await this.reply((recovery?"Recovery requested (1 retry)":"Start requested")+
                "\nExpires: "+exactExpiry(s)+"\n"+WORKER);
        } catch (e) {
            if (e instanceof GitHubError && e.status>=400 && e.status<500 && ![408,429].includes(e.status)) {
                await this.finish(s,"GitHub rejected the run (HTTP "+e.status+"). Use Server Status or check the Actions token.");
            } else {
                // The server may have accepted a request whose response was lost.
                // Reconcile by run-name; never dispatch blindly again.
                await this.reply("Checking start request");
            }
        }
    }
    async resolveRun(s) {
        if (s.runId) return github(this.env,"/runs/"+s.runId);
        const rows=await listRuns(this.env);
        const result=rows.find(r=>r.display_title==="Bolt Server QA "+s.requestKey && r.head_branch==="main" && safeId(r.id));
        if (result) {
            s.runId=result.id;
            await this.save(s);
        }
        return result || null;
    }
    async stop() {
        let s=await this.storage.get("session");
        if (s && !s.ended) {
            s.stopping=true;
            await this.save(s);
        }
        const active=await activeRuns(this.env);
        let accepted=0, errors=0;
        for (const r of active) {
            try { await github(this.env,"/runs/"+r.id+"/cancel","POST"); accepted++; }
            catch (_) { errors++; }
        }
        if (s && !s.ended) {
            // Stop recovery before the cancellation request, never restart a stopped session.
            if (s.runId || s.requestKey) await this.schedule(s);
            else await this.finish(s);
        } else {
            await this.storage.delete("monitor_due");
            await this.reschedule();
        }
        await this.reply(accepted ? "Stop requested for "+accepted+" Bolt run(s)."+(errors?" Some cancellations failed; use Server Status.":" Use Server Status to confirm stopped.") :
            (errors?"Stop failed. Check status.":"Server not active. Recovery disabled."));
    }
    async status(linksOnly) {
        if (linksOnly) { await this.reply(WORKER); return; }
        const [runs,h]=await Promise.all([listRuns(this.env),health()]);
        const latest=runs.find(r=>ACTIVE.has(r.status)) || runs[0];
        const s=await this.storage.get("session");
        const managedActive=s&&!s.ended&&latest&&ACTIVE.has(latest.status)&&!s.stopping;
        const out="Worker: "+h+"\nActions: "+(latest?latest.status+(latest.conclusion?"/"+latest.conclusion:""):"no run")+
                (managedActive?"\nRemaining: "+remaining(s)+"\nExpires: "+exactExpiry(s)+"\nRecovery: "+(s.attempts>1?"used":"available"):"")+"\n"+WORKER;
        await this.reply(out);
    }
    async alarm() {
        return this.serial(async()=>{
            const cleanupHandled=await this.cleanupMessages();
            const due=await this.storage.get("welcome_due");
            const monitor=await this.storage.get("monitor_due");
            if (Number.isFinite(due)&&due<=Date.now()) {
                const id=await this.storage.get("panel_id");
                if(safeId(id)) {
                    const markup=await this.storage.get("panel_markup")||MENU;
                    const result=await telegramApi(this.env,"editMessageText",{
                        chat_id:this.env.TELEGRAM_ADMIN_ID,message_id:id,text:PANEL_TEXT,reply_markup:markup
                    });
                    if(result.missing) await this.storage.delete("panel_id");
                    const retries=await this.storage.get("welcome_retries")||0;
                    if(!result.ok&&!result.missing&&retries<2) {
                        await this.storage.put("welcome_retries",retries+1);
                        await this.storage.put("welcome_due",Date.now()+5000);
                    } else {
                        await this.storage.delete("welcome_due");
                        await this.storage.delete("welcome_retries");
                    }
                } else await this.storage.delete("welcome_due");
                if(!Number.isFinite(monitor)||monitor>Date.now()) {await this.reschedule();return;}
            }
            if(cleanupHandled&&(!Number.isFinite(monitor)||monitor>Date.now())) {await this.reschedule();return;}
            const s=await this.storage.get("session");
            if (!s || s.ended) {await this.storage.delete("monitor_due");await this.reschedule();return;}
            if (Date.now()>=s.deadline) {
                s.stopping=true;
                await this.save(s);
                // Hard deadline also enforced in the runner and Worker proxy.
                try {
                    const r=await this.resolveRun(s);
                    if (r && ACTIVE.has(r.status)) await github(this.env,"/runs/"+r.id+"/cancel","POST");
                } catch (_) { /* never restart or extend deadline */ }
                await this.finish(s,"Session expired (5 hours). No restart.");
                return;
            }
            try {
                const r=await this.resolveRun(s);
                s.monitorErrors=0;
                if (!r) {
                    if (Date.now()-s.dispatchAt>WAIT_DISPATCH_MS) {
                        await this.finish(s,"Start not confirmed. No duplicate.");
                        return;
                    }
                    await this.save(s); await this.schedule(s); return;
                }
                if (s.stopping) {
                    if (r.status==="completed") { await this.finish(s,"Server stopped"); return; }
                    if (ACTIVE.has(r.status)) await github(this.env,"/runs/"+r.id+"/cancel","POST").catch(()=>{});
                    await this.save(s); await this.schedule(s); return;
                }
                if (r.status==="completed") {
                    if ((FAILED.has(r.conclusion)||s.recoveryPending) && canRecover(s)) {
                        const active=await activeRuns(this.env);
                        if (active.length) {
                            await this.finish(s,"Another run active. No recovery.");
                            return;
                        }
                        await this.dispatch(s,true);
                        return;
                    }
                    await this.finish(s,"Bolt run ended: "+(r.conclusion||"completed")+". No further recovery.");
                    return;
                }
                if (s.recoveryPending) {
                    // A previous offline recovery requested cancellation; wait for completion.
                    await this.save(s); await this.schedule(s); return;
                }
                let panelStatus=null;
                if (r.status==="in_progress") {
                    const h=await health();
                    panelStatus=h;
                    if (h==="online") {
                        s.onlineSeen=true;
                        s.badCount=0;
                    } else if (h==="offline" && s.onlineSeen) {
                        s.badCount++;
                        // Require three confirmed unhealthy responses, not a single network error.
                        if (s.badCount>=3 && canRecover(s)) {
                            s.recoveryPending=true;
                            await this.save(s);
                            try {
                                await github(this.env,"/runs/"+r.id+"/cancel","POST");
                                await this.reply("Worker offline. Recovery requested.");
                            } catch (_) {
                                s.recoveryPending=false;
                                s.recoveryBlocked=true;
                                s.badCount=0;
                                await this.reply("Cancel failed. Recovery disabled.");
                            }
                        }
                    } else {
                        s.badCount=0; // uncertain health cannot trigger restart
                    }
                }
                await this.save(s);
                await this.schedule(s);
                if (!s.recoveryPending && !s.recoveryBlocked) {
                    await this.reply("Worker: "+(panelStatus||"starting")+"\nActions: "+r.status+
                        "\nRemaining: "+remaining(s)+"\nExpires: "+exactExpiry(s)+
                        "\nRecovery: "+(s.attempts>1?"used":"available"));
                }
            } catch (_) {
                s.monitorErrors=(s.monitorErrors||0)+1;
                if (s.monitorErrors===3) await this.reply("Actions status unknown. No restart.");
                await this.save(s);
                await this.schedule(s);
            }
        });
    }
}
export {adminMessage,canRecover,eqSecret,health};

// Separate durable-object class/binding, no old session or state migration.
export class BoltNewController extends NewControllerBase {
    constructor(state,env) {super(state,{...env,BOLT_GITHUB_TOKEN:env.BOLT_NEW_GITHUB_TOKEN});}
}
