const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../static/js/core/diagnostics.js'),'utf8');
function setup({remote=true,respond}={}) {
 const logs=[],requests=[],listeners={},store={};
 const ctx={BOLT_CLIENT_LOGS:remote,crypto:{getRandomValues:arr=>{arr.fill(10);return arr;}},console:Object.fromEntries(['debug','info','warn','error'].map(k=>[k,(...args)=>logs.push([k,args])])),
  localStorage:{getItem:k=>store[k],setItem:(k,v)=>store[k]=v},
  addEventListener:(k,fn)=>listeners[k]=fn,
  fetch:async (...args)=>{requests.push(args);if(args[0]==='/client_diagnostics')return {ok:true,status:204};return respond?respond(...args):{ok:true,status:200};}};
 vm.createContext(ctx);vm.runInContext(source,ctx);return {ctx,logs,requests,listeners,store};
}
test('function traces default off and can be enabled',()=>{
 const {ctx,logs,requests}=setup();ctx.BoltDiag.trace('BOLT_JS_TEST_CALL');assert.equal(logs.length,0);
 ctx.BoltDiag.setDebug(true);ctx.BoltDiag.trace('BOLT_JS_TEST_CALL');assert.equal(logs.length,1);assert.equal(requests.length,0);
});
test('browser forwards only safe fields and error type, never private messages',()=>{
 const {ctx,requests}=setup();
 vm.runInContext('BoltDiag.failure("BOLT_JS_TEST_ERR",new Error("secret-password"),{url:"https://secret.com",buffer_seconds:12,token:"PRIVATE"})',ctx);
 const body=JSON.parse(requests[0][1].body);
 assert.equal(body.error_type,'Error');assert.equal(body.buffer_seconds,12);
 assert(!JSON.stringify(body).includes('secret'));assert(!('token' in body));assert(!('url' in body));
});
test('HTTP error response identity preserved and request ID correlated',async()=>{
 const response={ok:false,status:503,headers:{get:()=> 'b'.repeat(32)}};
 const {ctx,requests}=setup({respond:()=>response});
 assert.equal(await ctx.fetch('/stream_drive/private-id'),response);
 const body=JSON.parse(requests[1][1].body);assert.equal(body.code,'BOLT_JS_HTTP_503');assert.equal(body.request_id,'b'.repeat(32));assert(!JSON.stringify(body).includes('private-id'));
});
test('fetch rejection preserved, diagnostic transport does not recurse',async()=>{
 const cause=new Error('private');const {ctx,requests}=setup({respond:()=>{throw cause;}});
 await assert.rejects(ctx.fetch('/api'),e=>e===cause);
 assert.equal(requests.filter(r=>r[0]==='/client_diagnostics').length,1);
});
test('disabling client shipping keeps browser log only',()=>{
 const {ctx,requests,logs}=setup({remote:false});ctx.BoltDiag.event('BOLT_PLAYBACK_STALL_DETECTED','warning',{stall_count:1});
 assert.equal(logs.length,1);assert.equal(requests.length,0);
});
test('browser remote sends are capped at 12 per minute',()=>{
 const {ctx,requests}=setup();for(let i=0;i<40;i++)ctx.BoltDiag.event('BOLT_JS_TEST_CODE_'+i,'error');
 assert.equal(requests.length,12);
});


test('three distinct stalls retain distinct counts and one playback correlation ID',()=>{
 const {ctx,requests}=setup();ctx.BoltDiag.beginPlayback();
 for(let i=1;i<=3;i++)ctx.BoltDiag.event('BOLT_PLAYBACK_STALL_DETECTED','warning',{stall_count:i});
 const rows=requests.map(r=>JSON.parse(r[1].body));assert.equal(rows.length,3);
 assert.deepEqual(rows.map(x=>x.stall_count),[1,2,3]);assert.equal(new Set(rows.map(x=>x.playback_id)).size,1);assert.equal(rows[0].playback_id.length,32);
});
