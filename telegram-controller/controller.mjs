/*
 * Private Telegram controller for a single, explicitly started Bolt QA session.
 * No endless restarts, no production deployment, no arbitrary GitHub commands.
 */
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
    "bolt:start":"startserver",
    "bolt:stop":"stopserver",
    "bolt:status":"status",
    "bolt:link":"link"
});
const MENU=Object.freeze({
    inline_keyboard:[
        [{text:"Start Server",callback_data:"bolt:start",style:"success"},
         {text:"Stop Server",callback_data:"bolt:stop",style:"danger"}],
        [{text:"Server Status",callback_data:"bolt:status",style:"primary"},
         {text:"Server Link",callback_data:"bolt:link"}]
    ]
});
const HELP = "BOLT SERVER CONTROL\n\nStart Server: start a new 5-hour QA session.\nStop Server: stop the current run and disable recovery.\nServer Status: check health, run status and remaining time.\nServer Link: get the server URL.\n\nOne automatic recovery per session; no restart after expiry.";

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
        if (typeof cb.id!=="string" || !cb.id || cb.id.length>256) return "invalid_callback";
        if (typeof cb.data!=="string" || !Object.prototype.hasOwnProperty.call(MENU_BUTTONS,cb.data)) return "unknown_button";
    } else if (typeof m.text!=="string") return "no_text";
    return null;
}
function adminMessage(update, env) {
    if (adminRejectReason(update,env)) return null;
    // Only native inline button callbacks can execute server actions. Typed text opens the panel.
    return update.callback_query?MENU_BUTTONS[update.callback_query.data]:"help";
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
async function notify(env, text) {
    // Telegram API paths contain the bot token: never log request URLs or errors.
    try {
        const r = await timedFetch("https://api.telegram.org/bot"+env.TELEGRAM_BOT_TOKEN+"/sendMessage", {
            method:"POST", headers:{"Content-Type":"application/json"},
            body:JSON.stringify({chat_id:env.TELEGRAM_ADMIN_ID,text,link_preview_options:{is_disabled:true},reply_markup:MENU})
        });
        if (!r.ok) { console.warn("BOLT_TG_NOTIFY_HTTP_ERROR", r.status); return false; }
        const ok=(await r.json()).ok === true;
        if (!ok) console.warn("BOLT_TG_NOTIFY_REJECTED");
        return ok;
    } catch (_) { console.warn("BOLT_TG_NOTIFY_TRANSPORT_ERROR"); return false; }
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
        if (request.method === "GET" && path === "/healthz") return Response.json({status:"ok",service:"bolt-telegram-controller"});
        if (request.method !== "POST" || path !== "/telegram") return new Response("Not found",{status:404});
        if (!eqSecret(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.TELEGRAM_WEBHOOK_SECRET)) { console.warn("BOLT_TG_WEBHOOK_AUTH_FAILED"); return new Response("Forbidden",{status:403}); }
        let update;
        try { update=await request.json(); } catch (_) { return new Response("Bad request",{status:400}); }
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
    async reply(text) {
        // A Telegram webhook can return a Bot API method directly, avoiding a second outbound request.
        if (this.webhookReply !== null) { this.webhookReply.push(text); return true; }
        return notify(this.env,text);
    }
    fetch(request) {
        return this.serial(async()=>{
            const update=await request.json();
            const command=adminMessage(update,this.env);
            if (!command) { console.warn("BOLT_TG_CONTROLLER_IGNORED",adminRejectReason(update,this.env)); return new Response("OK"); }
            const recent=await this.storage.get("updates") || [];
            if (recent.includes(update.update_id)) return new Response("OK");
            await this.storage.put("updates",[...recent.slice(-63),update.update_id]);
            if (update.callback_query) await acknowledgeCallback(this.env,update.callback_query.id);
            this.webhookReply=[];
            let reply;
            try {
                if (command==="startserver") await this.start();
                else if (command==="stopserver") await this.stop();
                else if (command==="status" || command==="link") await this.status(command==="link");
                else await this.reply(HELP);
            } catch (e) {
                console.warn("BOLT_TG_COMMAND_ERROR",e instanceof GitHubError?"github_http_"+e.status: e instanceof TypeError?"type_error":e?.name==="TimeoutError"?"timeout":"other");
                await this.reply(e instanceof GitHubError ? "GitHub API error: HTTP "+e.status+". Check controller token permissions." : "Command could not be confirmed. Use Server Status before retrying.");
            } finally {
                reply=this.webhookReply.join("\n");
                this.webhookReply=null;
            }
            // A single method result in the webhook response lets Telegram deliver the command reply.
            // Duplicated updates still cannot dispatch a second workflow.
            if (reply) {
                console.info("BOLT_TG_WEBHOOK_REPLY_READY");
                return Response.json({method:"sendMessage",chat_id:this.env.TELEGRAM_ADMIN_ID,text:reply,link_preview_options:{is_disabled:true},reply_markup:MENU});
            }
            console.warn("BOLT_TG_WEBHOOK_NO_REPLY");
            return new Response("OK");
        });
    }
    async save(s) { await this.storage.put("session",s); }
    async schedule(s) {
        await this.storage.setAlarm(Math.min(Date.now()+INTERVAL,s.deadline));
    }
    async finish(s, text) {
        s.ended=true;
        await this.save(s);
        await this.storage.deleteAlarm();
        if (text) await this.reply(text);
    }
    async start() {
        const old=await this.storage.get("session");
        if (old && !old.ended && Date.now()<old.deadline) {
            await this.reply("A QA session already exists. Use Server Status or Stop Server.");
            return;
        }
        const active=await activeRuns(this.env);
        if (active.length) {
            await this.reply("A Bolt Server run is already active. Use Stop Server first if you want to replace it.");
            return;
        }
        const now=Date.now();
        const s={id:crypto.randomUUID().replace(/-/g,""),deadline:now+MAX_MS,
            attempts:0,ended:false,stopping:false,runId:null,requestKey:null,
            dispatchAt:0,onlineSeen:false,badCount:0,recoveryPending:false,monitorErrors:0};
        await this.dispatch(s,false);
    }
    async dispatch(s, recovery) {
        if (s.ended || s.stopping || s.attempts>=2 || s.deadline-Date.now()<60000) {
            await this.finish(s,"Session has ended; no automatic restart.");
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
            await this.reply((recovery?"Recovery requested (one retry).":"Bolt Server run requested.")+
                "\nExpires: "+exactExpiry(s)+"\n"+WORKER);
        } catch (e) {
            if (e instanceof GitHubError && e.status>=400 && e.status<500 && ![408,429].includes(e.status)) {
                await this.finish(s,"GitHub rejected the run (HTTP "+e.status+"). Use Server Status or check the Actions token.");
            } else {
                // The server may have accepted a request whose response was lost.
                // Reconcile by run-name; never dispatch blindly again.
                await this.reply("Run request uncertain; checking GitHub before any further action.");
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
            await this.storage.deleteAlarm();
        }
        await this.reply(accepted ? "Stop requested for "+accepted+" Bolt run(s)."+(errors?" Some cancellations failed; use Server Status.":" Use Server Status to confirm stopped.") :
            (errors?"Could not cancel the active Bolt run. Use /status.":"No active Bolt Server run. Auto-recovery disabled."));
    }
    async status(linksOnly) {
        if (linksOnly) { await this.reply(WORKER); return; }
        const [runs,h]=await Promise.all([listRuns(this.env),health()]);
        const latest=runs.find(r=>ACTIVE.has(r.status)) || runs[0];
        const s=await this.storage.get("session");
        const out="Worker: "+h+"\nActions: "+(latest?latest.status+(latest.conclusion?"/"+latest.conclusion:""):"no run")+
                (s&&!s.ended?"\nRemaining: "+remaining(s)+"\nExpires: "+exactExpiry(s)+"\nRecovery: "+(s.attempts>1?"used":"available"):"")+"\n"+WORKER;
        await this.reply(out);
    }
    async alarm() {
        return this.serial(async()=>{
            const s=await this.storage.get("session");
            if (!s || s.ended) return;
            if (Date.now()>=s.deadline) {
                s.stopping=true;
                await this.save(s);
                // Hard deadline also enforced in the runner and Worker proxy.
                try {
                    const r=await this.resolveRun(s);
                    if (r && ACTIVE.has(r.status)) await github(this.env,"/runs/"+r.id+"/cancel","POST");
                } catch (_) { /* never restart or extend deadline */ }
                await this.finish(s,"QA session expired (5 hours max). No restart. Start Server begins a new manual session.");
                return;
            }
            try {
                const r=await this.resolveRun(s);
                s.monitorErrors=0;
                if (!r) {
                    if (Date.now()-s.dispatchAt>WAIT_DISPATCH_MS) {
                        await this.finish(s,"Could not confirm the requested run. No duplicate was started. Use Server Status.");
                        return;
                    }
                    await this.save(s); await this.schedule(s); return;
                }
                if (s.stopping) {
                    if (r.status==="completed") { await this.finish(s,"Bolt session stopped."); return; }
                    if (ACTIVE.has(r.status)) await github(this.env,"/runs/"+r.id+"/cancel","POST").catch(()=>{});
                    await this.save(s); await this.schedule(s); return;
                }
                if (r.status==="completed") {
                    if ((FAILED.has(r.conclusion)||s.recoveryPending) && canRecover(s)) {
                        const active=await activeRuns(this.env);
                        if (active.length) {
                            await this.finish(s,"Another Bolt run is active; automatic recovery not started.");
                            return;
                        }
                        await this.dispatch(s,true);
                        return;
                    }
                    await this.finish(s,"Bolt run ended: "+(r.conclusion||"completed")+". No more automatic recovery.");
                    return;
                }
                if (s.recoveryPending) {
                    // A previous offline recovery requested cancellation; wait for completion.
                    await this.save(s); await this.schedule(s); return;
                }
                if (r.status==="in_progress") {
                    const h=await health();
                    if (h==="online") {
                        if (!s.onlineSeen) await this.reply("Bolt Worker online.\n"+WORKER);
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
                                await this.reply("Confirmed Worker outage. Stopping failed run for one bounded recovery.");
                            } catch (_) {
                                s.recoveryPending=false;
                                s.recoveryBlocked=true;
                                s.badCount=0;
                                await this.reply("Could not cancel offline run; automatic recovery disabled.");
                            }
                        }
                    } else {
                        s.badCount=0; // uncertain health cannot trigger restart
                    }
                }
                await this.save(s);
                await this.schedule(s);
            } catch (_) {
                s.monitorErrors=(s.monitorErrors||0)+1;
                if (s.monitorErrors===3) await this.reply("Unable to verify Actions status; no automatic restart on uncertain status.");
                await this.save(s);
                await this.schedule(s);
            }
        });
    }
}
export {adminMessage,canRecover,eqSecret,health};
