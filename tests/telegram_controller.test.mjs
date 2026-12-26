import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{BoltController,adminMessage,canRecover} from '../telegram-controller/controller.mjs';

const env={TELEGRAM_ADMIN_ID:"123456789",TELEGRAM_WEBHOOK_SECRET:"fixture-secret",TELEGRAM_BOT_TOKEN:"fixture",BOLT_GITHUB_TOKEN:"fixture"};
const msg=(id,text,from=123456789,type="private")=>({update_id:id,message:{message_id:id+10000,text,chat:{id:from,type},from:{id:from}}});
const BUTTON={"Start Server":"bolt:confirm-start","Stop Server":"bolt:confirm-stop","Server Status":"bolt:status","Server Link":"bolt:link","Start Menu":"bolt:start","Stop Menu":"bolt:stop","Back":"bolt:home"};
const callback=(id,label,from=123456789,type="private",chatId=123456789)=>({update_id:id,callback_query:{id:String(id)+"-callback",data:BUTTON[label]||label,from:{id:from},message:{message_id:55,chat:{id:chatId,type}}}});
const labels=p=>p.reply_markup.inline_keyboard.flat().filter(b=>b.disabled).map(b=>b.text).join("\n");
const linkButton=p=>p.reply_markup.inline_keyboard.flat().find(b=>b.text==="Open Website");
const request=(m)=>new Request('https://controller.internal/update',{method:'POST',body:JSON.stringify(m)});
function storage(){
 const m=new Map();return {alarm:null,async get(k){return structuredClone(m.get(k))},async put(k,v){m.set(k,structuredClone(v))},async delete(k){m.delete(k)},async getAlarm(){return this.alarm},async setAlarm(t){this.alarm=t},async deleteAlarm(){this.alarm=null}};
}
function mock(){
 let runs=[],dispatches=[],cancels=[],notices=[],acks=[],welcomes=[],menus=[],deletes=[],welcomeEdits=[],healthCode=200,unknown=false,failDispatch=false;
 const id=()=>1000+dispatches.length;
 globalThis.fetch=async(url,init={})=>{
   const u=new URL(url);
   assert.equal(init.redirect,"manual","Worker must never follow redirects");
   if(u.hostname==='api.telegram.org'){
      const body=JSON.parse(init.body);
      if(u.pathname.endsWith('/answerCallbackQuery')){acks.push(body.callback_query_id);return Response.json({ok:true});}
      if(u.pathname.endsWith('/sendMessage')){
          if(body.text==="─".repeat(48)){menus.push(body);return Response.json({ok:true,result:{message_id:54+menus.length}});}
          welcomes.push(body);return Response.json({ok:true,result:{message_id:80+welcomes.length}});
      }
      if(u.pathname.endsWith('/deleteMessage')){deletes.push(body.message_id);return Response.json({ok:true,result:true});}
      if(u.pathname.endsWith('/editMessageText')){welcomeEdits.push(body);return Response.json({ok:true});}
      if(u.pathname.endsWith('/editMessageReplyMarkup')){notices.push(labels(body));return Response.json({ok:true});}
      assert.fail("Unexpected Telegram API call");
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
 return {state,controller,runs,dispatches,cancels,notices,acks,welcomes,menus,deletes,welcomeEdits,health(c){healthCode=c},unknown(v){unknown=v},loseDispatch(){failDispatch=true},
    async command(n,t){
      const panel=await state.get("panel_id")||55;
      const cb=(id,label)=>{const update=callback(id,label); update.callback_query.message.message_id=panel;return update;};
      if(t==="Start Server"||t==="Stop Server") await controller.fetch(request(cb(n+100000,t==="Start Server"?"Start Menu":"Stop Menu")));
      return controller.fetch(request(BUTTON[t]?cb(n,t):msg(n,t)))
    },session(){return state.get("session")}};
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
 assert.equal(data.method,"editMessageReplyMarkup");
 assert.equal(data.message_id,55);assert.equal("text" in data,false);
 assert.equal(data.chat_id,env.TELEGRAM_ADMIN_ID);
 assert.match(labels(data),/Worker: online/);
 assert.match(labels(data),/Actions: in_progress/);
 assert.equal(m.notices.length,0);
 assert.deepEqual(m.acks,["8-callback"]);
 assert.equal(await (await call(8)).text(),"OK");
 assert.deepEqual(m.acks,["8-callback"]);
 assert.equal(await (await call(9,999999999)).text(),"OK");
 assert.equal(m.dispatches.length,0);
});
test('alarm notifications still use outbound Telegram API',async()=>{
 const m=mock(); const response=await m.command(1,"Start Server");
 assert.equal((await response.json()).method,"editMessageReplyMarkup");
 assert.equal(m.notices.length,0);
 m.runs[0].status="in_progress"; await m.controller.alarm();
 assert.match(m.notices[0],/Worker: online/);
 assert.equal(m.welcomes.length,0);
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
 assert.match(labels(answer),/Unable to confirm action/);
 assert.equal(calls,1);
 assert.equal(m.dispatches.length,0);
});

test('full-width native button rows, no title/subtitle; plain text cannot execute',async()=>{
 const m=mock();
 assert.equal(await (await m.command(101,"/start")).text(),"OK");
 assert.equal(m.welcomes.length,1);
 const open=m.welcomes[0];
 assert.match(open.text,/<b>Welcome to Bolt Server<\/b>/);
 assert.equal(open.parse_mode,"HTML");
 assert.equal(m.dispatches.length,0);
 assert.equal("reply_markup" in open,false);
 assert.deepEqual(m.menus[0].reply_markup.inline_keyboard,[
  [{text:"Start Server",callback_data:"bolt:start",style:"success"}],
  [{text:"Stop Server",callback_data:"bolt:stop",style:"danger"}],
  [{text:"Server Status",callback_data:"bolt:status",style:"primary"}],
  [{text:"Server Link",callback_data:"bolt:link"}],
    [{text:"New Account (mitv97321)",callback_data:"bolt2:open",style:"primary"}]
 ]);
 assert.equal("keyboard" in m.menus[0].reply_markup,false);
 assert.equal(adminMessage(msg(111,"Start Server"),env),"ignore");
 assert.equal(adminMessage(msg(112,"Stop Server"),env),"ignore");
 assert.equal(adminMessage(callback(113,"bolt:invalid"),env),null);
 assert.equal(adminMessage(callback(114,"Start Server",123456789,"private",999999999),env),null);
 const result=await (await m.command(102,"Start Server")).json();
 assert.match(labels(result),/Start requested/);
 assert.equal(m.dispatches.length,1);
 const status=await (await m.command(103,"Server Status")).json();
 assert.match(labels(status),/Worker: online/);
 const link=await (await m.command(104,"Server Link")).json();
 assert.equal(linkButton(link).url,"https://tg.bsr-builds.workers.dev");
 await m.command(105,"Stop Server");
 assert.deepEqual(m.cancels,[1001]);
 assert.equal(adminMessage(callback(106,"Start Server",999999999),env),null);
 assert.equal(adminMessage(callback(107,"Stop Server",123456789,"group"),env),null);
 assert.equal(adminMessage(msg(108,"/startserver"),env),"ignore");
 assert.equal(adminMessage(msg(109,"/stopserver"),env),"ignore");
 assert.equal(adminMessage(msg(110,"/status"),env),"ignore");
});

test('Telegram responses only contain the public server URL, not GitHub Actions run URLs',async()=>{
 const m=mock();
 const start=await (await m.command(201,"Start Server")).json();
 assert.doesNotMatch(JSON.stringify(start),/github\.com\/.*\/actions\/runs\//);
 m.runs[0].status="in_progress";
 const status=await (await m.command(202,"Server Status")).json();
 assert.match(labels(status),/Actions: in_progress/);
 assert.doesNotMatch(JSON.stringify(status),/github\.com\/.*\/actions\/runs\//);
 const link=await (await m.command(203,"Server Link")).json();
 assert.equal(linkButton(link).url,"https://tg.bsr-builds.workers.dev");assert.equal("text" in link,false);
 await m.controller.alarm();
 assert(m.notices.every(text=>!text.includes("github.com/")));
});

test('Server Link does not require GitHub access',async()=>{
 const m=mock();
 globalThis.fetch=async(url)=>{const u=new URL(url); assert.equal(u.hostname,"api.telegram.org"); assert(u.pathname.endsWith("/answerCallbackQuery")); return Response.json({ok:true});};
 const link=await (await m.command(204,"Server Link")).json();
 assert.equal(linkButton(link).url,"https://tg.bsr-builds.workers.dev");assert.equal("text" in link,false);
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

test('each start publishes a fresh menu; only the previous bot panel is retired',async()=>{
 const m=mock();
 assert.equal(await (await m.command(400,"hello")).text(),"OK");
 assert.equal(m.welcomes.length,0);
 await m.command(401,"/start");
 await m.command(402,"/start");
 assert.equal(m.welcomes.length,2);
 assert.equal(m.menus.length,2);
 assert.equal(m.welcomeEdits.length,0);
 assert.deepEqual(m.deletes,[55]);
 const action=await (await m.command(403,"Server Status")).json();
 assert.equal(action.method,"editMessageReplyMarkup");
 assert.equal(action.message_id,56);
 assert.equal("text" in action,false);
 assert(action.reply_markup.inline_keyboard[0][0].disabled);
 assert.equal(m.welcomes.length,2);
 assert.equal(m.menus.length,2);
});
test('an old panel cannot change server state and its buttons are removed',async()=>{
 const m=mock();await m.state.put("panel_id",77);
 const action=await (await m.controller.fetch(request(callback(404,"Start Server")))).json();
 assert.equal(action.method,"editMessageReplyMarkup");
 assert.deepEqual(action.reply_markup.inline_keyboard,[]);
 assert.equal(m.dispatches.length,0);
 assert.equal(await m.state.get("panel_id"),77);
});
test('panel registration needs the exact secret and valid administrator',async()=>{
 const m=mock(),environment={...env,CONTROLLER:{idFromName:()=>1,get:()=>({fetch:(url,init)=>m.controller.fetch(new Request(url,init))})}};
 const call=(secret,admin_id,action,message_id)=>worker.fetch(new Request("https://tg-control.bsr-builds.workers.dev/panel",{method:"POST",headers:{"X-Telegram-Bot-Api-Secret-Token":secret},body:JSON.stringify({admin_id,action,message_id})}),environment);
 assert.equal((await call("wrong",env.TELEGRAM_ADMIN_ID,"set",111)).status,403);
 assert.equal((await call("fixture-secret","555","set",111)).status,400);
 assert.equal((await call("fixture-secret",env.TELEGRAM_ADMIN_ID,"set",-1)).status,400);
 const set=await (await call("fixture-secret",env.TELEGRAM_ADMIN_ID,"set",55)).json();
 assert.equal(set.message_id,55);
 const get=await (await call("fixture-secret",env.TELEGRAM_ADMIN_ID,"get")).json();
 assert.equal(get.message_id,55);
});

test('stale cancelled session permits a fresh explicitly confirmed start',async()=>{
 const m=mock();await m.command(500,"Start Server");
 const first=await m.session();
 m.runs[0].status="completed";m.runs[0].conclusion="cancelled";
 m.health(503);
 const res=await (await m.command(501,"Start Server")).json();
 assert.match(labels(res),/Start requested/);
 assert.equal(m.dispatches.length,2);
 assert.notEqual((await m.session()).id,first.id);
});
test('menu navigation does not mutate workflow; confirmation is required',async()=>{
 const m=mock();
 let data=await (await m.command(600,"Start Menu")).json();
 assert.equal(m.dispatches.length,0);
 assert(data.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==="bolt:confirm-start"));
 await m.command(601,"Back");
 await m.controller.fetch(request(callback(602,"Start Server")));
 assert.equal(m.dispatches.length,0);
 await m.command(603,"Start Server");
 assert.equal(m.dispatches.length,1);
 await m.command(604,"Stop Menu");assert.equal(m.cancels.length,0);
 await m.command(605,"Stop Server");assert.equal(m.cancels.length,1);
});
test('welcome and start command are deleted after five seconds without disturbing panel or monitor',async()=>{
 const m=mock();await m.command(700,"/start");
 assert(m.state.alarm-Date.now()<=5000);
 const queue=await m.state.get("cleanup_messages");
 assert.deepEqual(queue.map(x=>x.id),[10700,81]);
 assert(queue.every(x=>x.due>Date.now()));
 await m.command(701,"Start Server");
 const monitor=await m.state.get("monitor_due");
 await m.state.put("cleanup_messages",queue.map(x=>({...x,due:Date.now()-1})));
 await m.controller.alarm();
 assert.deepEqual(m.deletes,[10700,81]);
 assert.equal(await m.state.get("panel_id"),55);
 assert.equal((await m.state.get("cleanup_messages")).length,0);
 assert.equal(m.state.alarm,monitor);
 assert.equal(m.dispatches.length,1);
});
test('cleanup retains other start messages until their own deadlines and never deletes the panel',async()=>{
 const m=mock();await m.command(710,"/start");await m.command(711,"/start");
 const q=await m.state.get("cleanup_messages");
 q[0].due=Date.now()-1;q[1].due=Date.now()-1;
 q.push({id:56,due:Date.now()-1,retries:0});
 await m.state.put("cleanup_messages",q);
 await m.controller.alarm();
 assert.deepEqual(m.deletes,[55,10710,81]);
 assert.deepEqual((await m.state.get("cleanup_messages")).map(x=>x.id),[10711,82]);
 assert.equal(await m.state.get("panel_id"),56);
});
test('main menu remains uncluttered during monitor refresh',async()=>{
 const m=mock();await m.command(800,"Start Server");await m.command(801,"Back");
 m.runs[0].status="in_progress";await m.controller.alarm();
 assert.equal(m.notices.length,0);
});

test('synthetic deployment callbacks cannot change state',async()=>{
 const m=mock();await m.command(900,"Start Menu");
 await m.controller.fetch(request(callback(-901,"Start Server")));
 assert.equal(m.dispatches.length,0);
});

test('cleared chat does not depend on editing a hidden panel',async()=>{
 const m=mock();await m.state.put("panel_id",999);
 await m.command(1000,"/start");
 assert.equal(m.menus.length,1);
 assert.equal(await m.state.get("panel_id"),55);
 assert.deepEqual(m.deletes,[999]);
 assert.equal(m.welcomeEdits.length,0);
 assert.equal(m.menus[0].reply_markup.inline_keyboard.every(row=>row.length===1),true);
 assert.equal(m.menus[0].text,"─".repeat(48));
});
