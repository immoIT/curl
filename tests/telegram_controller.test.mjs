import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{BoltController,adminMessage,canRecover} from '../telegram-controller/controller.mjs';

const env={TELEGRAM_ADMIN_ID:"123456789",TELEGRAM_WEBHOOK_SECRET:"fixture-secret",TELEGRAM_BOT_TOKEN:"fixture",BOLT_GITHUB_TOKEN:"fixture"};
const msg=(id,text,from=123456789,type="private")=>({update_id:id,message:{text,chat:{id:from,type},from:{id:from}}});
const BUTTON={"Start Server":"bolt:start","Stop Server":"bolt:stop","Server Status":"bolt:status","Server Link":"bolt:link"};
const callback=(id,label,from=123456789,type="private",chatId=123456789)=>({update_id:id,callback_query:{id:String(id)+"-callback",data:BUTTON[label]||label,from:{id:from},message:{message_id:55,chat:{id:chatId,type}}}});
const request=(m)=>new Request('https://controller.internal/update',{method:'POST',body:JSON.stringify(m)});
function storage(){
 const m=new Map();return {alarm:null,async get(k){return structuredClone(m.get(k))},async put(k,v){m.set(k,structuredClone(v))},async setAlarm(t){this.alarm=t},async deleteAlarm(){this.alarm=null}};
}
function mock(){
 let runs=[],dispatches=[],cancels=[],notices=[],acks=[],healthCode=200,unknown=false,failDispatch=false;
 const id=()=>1000+dispatches.length;
 globalThis.fetch=async(url,init={})=>{
   const u=new URL(url);
   assert.equal(init.redirect,"manual","Worker must never follow redirects");
   if(u.hostname==='api.telegram.org'){
      const body=JSON.parse(init.body);
      if(u.pathname.endsWith('/answerCallbackQuery')){acks.push(body.callback_query_id);return Response.json({ok:true});}
      notices.push(body.text);return Response.json({ok:true});
   }
   if(u.hostname==='tg.bsr-builds.workers.dev'){
       if(unknown) throw Error("fixture network failure");
       return healthCode===200?Response.json({status:"ok"}):new Response("offline",{status:healthCode});
   }
   if(u.hostname!=='api.github.com')throw Error("Unexpected host");
   if(u.pathname.endsWith('/workflows/server.yml/dispatches')){
     const body=JSON.parse(init.body); dispatches.push(body);
     const run={id:id(),status:"queued",display_title:"Bolt Server QA "+body.inputs.controller_session_id,head_branch:"main"};
     runs.unshift(run);
     if(failDispatch){failDispatch=false;throw Error("fixture lost response");}
     return Response.json({workflow_run_id:run.id});
   }
   if(u.pathname.endsWith('/workflows/server.yml/runs')){
       const f=u.searchParams.get("status"); const rows=runs.filter(r=>!f||r.status===f);
       return Response.json({total_count:rows.length,workflow_runs:rows});
   }
   const cancel=u.pathname.match(/\/runs\/(\d+)\/cancel$/);
   if(cancel){cancels.push(Number(cancel[1]));return new Response(null,{status:202});}
   const get=u.pathname.match(/\/runs\/(\d+)$/);
   if(get){const r=runs.find(x=>x.id===Number(get[1]));return r?Response.json(r):new Response(null,{status:404});}
   throw Error("Unexpected path "+u.pathname);
 };
 const state=storage(),controller=new BoltController({storage:state},env);
 return {state,controller,runs,dispatches,cancels,notices,acks,health(c){healthCode=c},unknown(v){unknown=v},loseDispatch(){failDispatch=true},
    command(n,t){return controller.fetch(request(BUTTON[t]?callback(n,t):msg(n,t)))},session(){return state.get("session")}};
}
test('webhook secret and private admin binding',async()=>{
 assert.equal(adminMessage(callback(1,"Start Server"),env),"startserver");
 assert.equal(adminMessage(callback(1,"Start Server",999999999),env),null);
 assert.equal(adminMessage(callback(1,"Start Server",123456789,"group"),env),null);
 const call=token=>worker.fetch(new Request("https://tg-control.bsr-builds.workers.dev/telegram",{method:"POST",headers:{"X-Telegram-Bot-Api-Secret-Token":token},body:JSON.stringify(callback(1,"Server Status"))}),{...env,CONTROLLER:{idFromName:()=>1,get:()=>({fetch:async()=>new Response("forwarded")})}});
 assert.equal((await call("wrong")).status,403);
 assert.equal(await (await call("fixture-secret")).text(),"forwarded");
});
test('start is idempotent; one failure recovery retains the original deadline',async()=>{
 const m=mock(); await m.command(1,"Start Server"); await m.command(1,"Start Server"); await m.command(2,"Start Server");
 assert.equal(m.dispatches.length,1);
 const first=await m.session();assert(first.deadline-Date.now()<=5*3600*1000);
 assert.equal(m.dispatches[0].inputs.library_mode,"production-full-access");
 m.runs[0].status="completed";m.runs[0].conclusion="failure";await m.controller.alarm();
 assert.equal(m.dispatches.length,2);assert.equal((await m.session()).deadline,first.deadline);
 assert.equal(m.dispatches[1].inputs.session_deadline_epoch,m.dispatches[0].inputs.session_deadline_epoch);
 m.runs[0].status="completed";m.runs[0].conclusion="failure";await m.controller.alarm();
 assert.equal(m.dispatches.length,2);assert.equal((await m.session()).ended,true);assert.equal(m.state.alarm,null);
});
test('existing active run is not duplicated or cancelled by start',async()=>{
 const m=mock();m.runs.unshift({id:55,status:"in_progress"});await m.command(1,"Start Server");
 assert.equal(m.dispatches.length,0);assert.equal(m.cancels.length,0);
});
test('manual stop disables recovery before cancellation',async()=>{
 const m=mock();await m.command(1,"Start Server");m.runs[0].status="in_progress";await m.command(2,"Stop Server");
 assert.equal((await m.session()).stopping,true);assert.deepEqual(m.cancels,[1001]);
 m.runs[0].status="completed";m.runs[0].conclusion="cancelled";await m.controller.alarm();
 assert.equal(m.dispatches.length,1);assert.equal((await m.session()).ended,true);
});
test('three confirmed offline checks trigger a single bounded recovery; unknown resets counter',async()=>{
 const m=mock();await m.command(1,"Start Server");m.runs[0].status="in_progress";await m.controller.alarm();
 assert.equal((await m.session()).onlineSeen,true);
 m.health(503);await m.controller.alarm();m.unknown(true);await m.controller.alarm();
 assert.equal((await m.session()).badCount,0);m.unknown(false);
 await m.controller.alarm();await m.controller.alarm();assert.equal(m.cancels.length,0);
 await m.controller.alarm();assert.deepEqual(m.cancels,[1001]);assert.equal((await m.session()).recoveryPending,true);
 m.runs[0].status="completed";m.runs[0].conclusion="cancelled";await m.controller.alarm();assert.equal(m.dispatches.length,2);
});
test('deadline cannot restart and timed-out remaining time is insufficient',async()=>{
 assert.equal(canRecover({attempts:1,deadline:Date.now()+60_000}),false);
 const m=mock();await m.command(1,"Start Server");const s=await m.session();s.deadline=Date.now()-1;await m.state.put("session",s);
 m.runs[0].status="in_progress";await m.controller.alarm();
 assert.equal(m.dispatches.length,1);assert.deepEqual(m.cancels,[1001]);assert.equal((await m.session()).ended,true);
});
test('lost dispatch response is reconciled rather than repeated',async()=>{
 const m=mock();m.loseDispatch();await m.command(1,"Start Server");
 assert.equal((await m.session()).runId,null);await m.controller.alarm();
 assert.equal((await m.session()).runId,1001);assert.equal(m.dispatches.length,1);
});

test('authenticated webhook returns Telegram reply directly and keeps dedupe',async()=>{
 const m=mock();
 m.runs.unshift({id:55,status:"in_progress"});
 const environment={...env,CONTROLLER:{idFromName:()=>1,get:()=>({fetch:(url,init)=>m.controller.fetch(new Request(url,init))})}};
 const call=(id,from=123456789)=>worker.fetch(new Request("https://tg-control.bsr-builds.workers.dev/telegram",{method:"POST",headers:{"X-Telegram-Bot-Api-Secret-Token":"fixture-secret"},body:JSON.stringify(callback(id,"Server Status",from))}),environment);
 const response=await call(8);
 assert.equal(response.status,200);
 const data=await response.json();
 assert.equal(data.method,"sendMessage");
 assert.equal(data.chat_id,env.TELEGRAM_ADMIN_ID);
 assert.match(data.text,/Worker: online/);
 assert.match(data.text,/Actions: in_progress/);
 assert.equal(m.notices.length,0);
 assert.deepEqual(m.acks,["8-callback"]);
 assert.equal(await (await call(8)).text(),"OK");
 assert.deepEqual(m.acks,["8-callback"]);
 assert.equal(await (await call(9,999999999)).text(),"OK");
 assert.equal(m.dispatches.length,0);
});
test('alarm notifications still use outbound Telegram API',async()=>{
 const m=mock(); const response=await m.command(1,"Start Server");
 assert.equal((await response.json()).method,"sendMessage");
 assert.equal(m.notices.length,0);
 m.runs[0].status="in_progress"; await m.controller.alarm();
 assert.match(m.notices[0],/Bolt Worker online/);
});

test('API redirects fail closed and do not leak credentials',async()=>{
 const m=mock();
 let calls=0;
 globalThis.fetch=async(url,init={})=>{
    const u=new URL(url);
    assert.equal(init.redirect,"manual");
    if(u.hostname==="api.telegram.org" && u.pathname.endsWith("/answerCallbackQuery"))return Response.json({ok:true});
    if(u.hostname==="api.github.com"){calls++;return new Response(null,{status:302,headers:{Location:"https://untrusted.invalid/"}});}
    if(u.hostname==="tg.bsr-builds.workers.dev")return Response.json({status:"ok"});
    assert.fail("Unexpected redirect or external request");
 };
 let r=await m.command(20,"Server Status");let answer=await r.json();
 assert.match(answer.text,/Command could not be confirmed/);
 assert.equal(calls,1);
 assert.equal(m.dispatches.length,0);
});

test('colored inline 2x2 buttons; plain text cannot execute',async()=>{
 const m=mock();
 const open=await (await m.command(101,"/start")).json();
 assert.match(open.text,/BOLT SERVER CONTROL/);
 assert.equal(m.dispatches.length,0);
 assert.deepEqual(open.reply_markup.inline_keyboard,[
  [{text:"Start Server",callback_data:"bolt:start",style:"success"},{text:"Stop Server",callback_data:"bolt:stop",style:"danger"}],
  [{text:"Server Status",callback_data:"bolt:status",style:"primary"},{text:"Server Link",callback_data:"bolt:link"}]
 ]);
 assert.equal("keyboard" in open.reply_markup,false);
 assert.equal(adminMessage(msg(111,"Start Server"),env),"help");
 assert.equal(adminMessage(msg(112,"Stop Server"),env),"help");
 assert.equal(adminMessage(callback(113,"bolt:invalid"),env),null);
 assert.equal(adminMessage(callback(114,"Start Server",123456789,"private",999999999),env),null);
 const result=await (await m.command(102,"Start Server")).json();
 assert.match(result.text,/Bolt Server run requested/);
 assert.equal(m.dispatches.length,1);
 const status=await (await m.command(103,"Server Status")).json();
 assert.match(status.text,/Worker: online/);
 const link=await (await m.command(104,"Server Link")).json();
 assert.match(link.text,/tg\.bsr-builds\.workers\.dev/);
 await m.command(105,"Stop Server");
 assert.deepEqual(m.cancels,[1001]);
 assert.equal(adminMessage(callback(106,"Start Server",999999999),env),null);
 assert.equal(adminMessage(callback(107,"Stop Server",123456789,"group"),env),null);
 assert.equal(adminMessage(msg(108,"/startserver"),env),"help");
 assert.equal(adminMessage(msg(109,"/stopserver"),env),"help");
 assert.equal(adminMessage(msg(110,"/status"),env),"help");
});

test('Telegram responses only contain the public server URL, not GitHub Actions run URLs',async()=>{
 const m=mock();
 const start=await (await m.command(201,"Start Server")).json();
 assert.doesNotMatch(start.text,/github\.com\/.*\/actions\/runs\//);
 m.runs[0].status="in_progress";
 const status=await (await m.command(202,"Server Status")).json();
 assert.match(status.text,/Actions: in_progress/);
 assert.doesNotMatch(status.text,/github\.com\/.*\/actions\/runs\//);
 const link=await (await m.command(203,"Server Link")).json();
 assert.equal(link.text,"https://tg.bsr-builds.workers.dev");
 await m.controller.alarm();
 assert(m.notices.every(text=>!text.includes("github.com/")));
});

test('Server Link does not require GitHub access',async()=>{
 const m=mock();
 globalThis.fetch=async(url)=>{const u=new URL(url); assert.equal(u.hostname,"api.telegram.org"); assert(u.pathname.endsWith("/answerCallbackQuery")); return Response.json({ok:true});};
 const link=await (await m.command(204,"Server Link")).json();
 assert.equal(link.text,"https://tg.bsr-builds.workers.dev");
});

test('forged callback and typed action never dispatch',async()=>{
 const m=mock();
 await m.controller.fetch(request(callback(301,"Start Server",999999999)));
 await m.controller.fetch(request(callback(302,"Start Server",123456789,"private",999999999)));
 await m.controller.fetch(request(msg(303,"Start Server")));
 await m.controller.fetch(request(callback(304,"bolt:unknown")));
 assert.equal(m.dispatches.length,0);
 assert.equal(m.acks.length,0);
});
