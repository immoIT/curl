import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{BoltNewController} from '../telegram-controller/controller.mjs';
import {adminMessage} from '../telegram-controller/new-controller.mjs';

const admin=123456789;
const secret='fixture-webhook-secret';
const env={TELEGRAM_ADMIN_ID:String(admin),TELEGRAM_WEBHOOK_SECRET:secret,TELEGRAM_BOT_TOKEN:'mockbot',
  BOLT_GITHUB_TOKEN:'old-only-token',BOLT_NEW_GITHUB_TOKEN:'new-only-token'};
const text=(n,t,who=admin)=>({update_id:n,message:{message_id:n+100,text:t,chat:{id:who,type:'private'},from:{id:who}}});
const callback=(n,data,who=admin)=>({update_id:n,callback_query:{id:'c-'+n,data,from:{id:who},message:{message_id:55,chat:{id:who,type:'private'}}}});
const req=(update,key=secret)=>new Request('https://tg-control.bsr-builds.workers.dev/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':key},body:JSON.stringify(update)});
function state(){const m=new Map();return {alarm:null,async get(k){return structuredClone(m.get(k))},async put(k,v){m.set(k,structuredClone(v))},async delete(k){m.delete(k)},async getAlarm(){return this.alarm},async setAlarm(t){this.alarm=t},async deleteAlarm(){this.alarm=null}}}
test('old and new panel callbacks route to separate storage only after exact authentication',async()=>{
 const calls=[];
 const binding=name=>({idFromName:x=>x,get:()=>({fetch:async(url,init)=>{calls.push({name,update:JSON.parse(init.body)});return new Response(name)}})});
 const configured={...env,CONTROLLER:binding('old'),NEW_CONTROLLER:binding('new')};
 assert.equal((await worker.fetch(req(callback(1,'bolt:status')),configured)).status,200);
 assert.equal((await worker.fetch(req(callback(2,'bolt2:status')),configured)).status,200);
 assert.equal((await worker.fetch(req(text(3,'/newbolt')),configured)).status,200);
 assert.equal((await worker.fetch(req(callback(4,'bolt2:open')),configured)).status,200);
 assert.equal((await worker.fetch(req(callback(5,'bolt2:status',444444444)),configured)).status,200);
 assert.equal((await worker.fetch(req(callback(6,'bolt2:status'),'wrong'),configured)).status,403);
 assert.deepEqual(calls.map(x=>x.name),['old','new','new','new']);
 assert.equal(adminMessage(text(7,'/start'),env),'ignore');
 assert.equal(adminMessage(callback(8,'bolt:confirm-start'),env),null);
});
test('new account dispatch uses only its scoped token and isolated worker; no old account API',async()=>{
 const calls=[];
 globalThis.fetch=async(url,init={})=>{
   const u=new URL(url);
   if(u.hostname==='api.telegram.org')return Response.json({ok:true,result:{message_id:55}});
   if(u.hostname==='tg-mitv97321.mitv97321.workers.dev')return Response.json({status:'ok'});
   assert.equal(u.hostname,'api.github.com');
   assert.ok(u.pathname.startsWith('/repos/mitv97321-glitch/curl/actions/'));
   assert.equal(init.headers.Authorization,'Bearer '+env.BOLT_NEW_GITHUB_TOKEN);
   if(u.pathname.endsWith('/dispatches')){
     const body=JSON.parse(init.body);
     assert.equal(body.inputs.library_mode,'production-full-access');
     assert.equal(body.inputs.access_mode,'private-key');
     assert.equal(body.inputs.url_mode,'worker-tg');
     calls.push(body);return Response.json({workflow_run_id:999});
   }
   return Response.json({total_count:0,workflow_runs:[]});
 };
 const storage=state();
 const ctrl=new BoltNewController({storage},env);
 const dispatch=update=>ctrl.fetch(new Request('https://controller.internal/update',{method:'POST',body:JSON.stringify(update)}));
 await dispatch(callback(10,'bolt2:start'));
 await dispatch(callback(11,'bolt2:confirm-start'));
 assert.equal(calls.length,1);
 const session=await storage.get('session');
 assert.equal(session.runId,999);
});

// Only a Telegram-authenticated administrator gets the separate Mini App session.
import {createHmac} from 'node:crypto';
test('existing bot verifies only signed, fresh admin Mini App data',async()=>{
 const now=Math.floor(Date.now()/1000);
 const sign=(id,date)=>{
  const fields=new URLSearchParams({auth_date:String(date),user:JSON.stringify({id})});
  const key=createHmac('sha256','WebAppData').update(env.TELEGRAM_BOT_TOKEN).digest();
  fields.set('hash',createHmac('sha256',key).update([...fields].map(([k,v])=>k+'='+v).sort().join('\n')).digest('hex'));
  return fields.toString();
 };
 const verify=raw=>worker.fetch(new Request('https://tg-control.bsr-builds.workers.dev/miniapp/verify-bolt-server',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:raw})}),env);
 assert.equal((await verify(sign(admin,now))).status,204);
 assert.equal((await verify(sign(987654321,now))).status,403);
 assert.equal((await verify(sign(admin,now-301))).status,403);
 assert.equal((await verify(sign(admin,now).replace('123456789','987654321'))).status,403);
 assert.equal((await verify('')).status,403);
});
