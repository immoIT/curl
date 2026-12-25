const test = require("node:test");
const assert = require("node:assert/strict");
const {videoId,videoDetailsRequest,init,SCOPE} = require("../static/youtube_metadata.js");
const ID = "abcdefghijk";
test("single YouTube video URL validation", () => {
  for (const value of [ID,"https://youtu.be/"+ID+"?si=fixture","https://www.youtube.com/watch?v="+ID,"https://youtube.com/shorts/"+ID]) assert.equal(videoId(value),ID);
  for (const value of ["https://youtube.com.evil/watch?v="+ID,"https://youtube.com/playlist?list=x","http://youtu.be/"+ID,"https://me@youtube.com/watch?v="+ID,"https://youtu.be/"+ID+"/x","https://youtube.com:444/watch?v="+ID]) assert.equal(videoId(value),null);
});
test("read-only API request cannot send token to Bolt", () => {
  const r = videoDetailsRequest(ID,"fixture-token");
  assert.equal(new URL(r.url).origin,"https://youtube.googleapis.com");
  assert.equal(new URL(r.url).searchParams.get("id"),ID);
  assert.equal(new URL(r.url).searchParams.get("part"),"snippet,contentDetails");
  assert.equal(r.options.headers.Authorization,"Bearer fixture-token");
  assert.equal(r.options.credentials,"omit");
  assert.equal(r.options.redirect,"error");
  assert.ok(!r.url.includes("fixture-token"));
});
function fixture() {
  const elements = {};
  ["client-id","connect","disconnect","fetch","status","details","details-form","video-url","title","channel","duration","original"].forEach(id => elements[id] = {value:"",textContent:"",disabled:false,hidden:true,listeners:{},addEventListener(name,fn){this.listeners[name]=fn},removeAttribute(name){delete this[name]}});
  elements["client-id"].value = "12345-example.apps.googleusercontent.com";
  elements["video-url"].value = ID;
  let config, prompt, requests = [];
  const oauth = {initTokenClient(c){config=c;return {requestAccessToken(p){prompt=p}}},hasGrantedAllScopes(res,scope){return scope===SCOPE && res.scope===SCOPE}};
  init({getElementById:id=>elements[id]},()=>oauth,async(url,opts)=>{requests.push({url,opts});return {ok:true,status:200,json:async()=>({items:[{id:ID,snippet:{title:"Fixture <safe>",channelTitle:"Creator"},contentDetails:{duration:"PT1M"}}]})}});
  return {elements,requests,connect(){elements.connect.listeners.click();return {config,prompt}},async fetch(){await elements["details-form"].listeners.submit({preventDefault(){}})},disconnect(){elements.disconnect.listeners.click()}};
}
test("connect requires read-only consent; details clear on disconnect", async () => {
  const f=fixture();
  const {config,prompt}=f.connect();
  assert.equal(config.scope,SCOPE);
  assert.equal(config.include_granted_scopes,false);
  assert.equal(prompt.prompt,"consent");
  config.callback({access_token:"fixture-token",scope:SCOPE,expires_in:3600});
  await f.fetch();
  assert.equal(f.requests.length,1);
  assert.equal(f.elements.title.textContent,"Fixture <safe>");
  assert.equal(f.elements.details.hidden,false);
  f.disconnect();
  assert.equal(f.elements.details.hidden,true);
  assert.equal(f.elements.title.textContent,"");
  await f.fetch();
  assert.equal(f.requests.length,1);
});
test("denied or stale authorization cannot activate fetch", async () => {
  const f=fixture();
  let {config}=f.connect();
  config.callback({access_token:"fixture-token",scope:"wrong",expires_in:3600});
  assert.equal(f.elements.fetch.disabled,true);
  ({config}=f.connect()); f.disconnect();
  config.callback({access_token:"fixture-token",scope:SCOPE,expires_in:3600});
  assert.equal(f.elements.fetch.disabled,true);
  await f.fetch();
  assert.equal(f.requests.length,0);
});
