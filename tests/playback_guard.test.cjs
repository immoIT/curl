// Run: node --test tests/playback_guard.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const js = fs.readFileSync(path.join(__dirname, '../static/js/player/player.js'), 'utf8');
const core = js.slice(js.indexOf('const playbackGuard ='),js.indexOf('function loadExternalAudioTracks'));
const range = pairs => ({ length:pairs.length, start:i=>pairs[i][0], end:i=>pairs[i][1] });
class Media extends EventTarget {
 constructor() { super(); this._time=60; this.duration=180; this.buffered=range([[0,90]]); this.readyState=4; this.paused=true; this.seeking=false; this.ended=false; this.error=null; this.playbackRate=1;this.muted=false;this.src='/stream_drive/test';this.plays=0;this.loads=0;this.pauses=0;this.seeks=[]; }
 get currentTime(){return this._time;}
 set currentTime(v){this._time=v;this.seeks.push(v);this.seeking=true;queueMicrotask(()=>{this.seeking=false;this.dispatchEvent(new Event('seeked'));});}
 getAttribute(key){return key==='src'?this.src:key==='data-drive-id'?'test':null;}
 play(){this.paused=false;this.plays++;return Promise.resolve();}
 pause(){this.paused=true;this.pauses++;}
 load(){this.loads++;this._time=0;this.error=null;this.readyState=4;this.buffered=range([[0,180]]);queueMicrotask(()=>this.dispatchEvent(new Event('loadedmetadata')));}
}
function setup(){
 let now=0,active=false,open=true,hook=()=>{},ticker,loading=false,toasts=[];
 const video=new Media(),externalAudio=new Media();
 const c={video,externalAudio,performance:{now:()=>now},document:{hidden:false,getElementById:()=>({classList:{contains:()=>open}})},isExternalAudioActive:()=>active,clearWaitingSyncTimer:()=>{},setPlayerSyncing:x=>loading=x,showControls:()=>{},showToast:x=>toasts.push(x),snapSync:()=>{externalAudio.currentTime=video.currentTime},playExternalAudioOnce:async()=>{await externalAudio.play();return true;},audioSelectionToken:0,audioSyncComplete:true,console,setTimeout,clearTimeout,setInterval:f=>{ticker=f}};
 vm.createContext(c);vm.runInContext(core+'\nthis.api={playbackGuard,contiguousBufferedAhead,playableReserve,waitForPlayableReserve,playWithReserve,recoverPlayback,cancelPlaybackGuard};',c);
 c.api.playbackGuard.open=true;
 c.sleepPlayback=async ms=>{now+=ms;hook(now);await Promise.resolve();};
 return {video,externalAudio,api:c.api,setActive:x=>active=x,close:()=>{open=false;c.api.playbackGuard.open=false},hook:f=>hook=f,tick:ms=>{now+=ms;ticker();},get loading(){return loading;},toasts};
}
test('playable reserve does not bridge separate buffered gaps',()=>{
 const s=setup();s.video.buffered=range([[0,62],[63,100]]);assert.equal(s.api.playableReserve(),2);
 s.setActive(true);s.externalAudio.buffered=range([]);assert.equal(s.api.playableReserve(),0);
 s.externalAudio.buffered=range([[0,61]]);assert.equal(s.api.playableReserve(),1);
});
test('startup waits for real reserve, then starts at exact timestamp',async()=>{
 const s=setup();s.video.buffered=range([[0,61]]);s.hook(now=>{if(now>=450)s.video.buffered=range([[0,90]]);});
 assert.equal(await s.api.playWithReserve(12,1500),true);assert.equal(s.video.plays,1);assert.equal(s.video.currentTime,60);assert.equal(s.video.seeks.length,0);
});
test('three underruns rebuild progressively larger reserves without skipping video',async()=>{
 const s=setup();s.video.paused=false;s.api.playbackGuard.wantsPlay=true;
 for(let n=1;n<=3;n++){s.video.readyState=2;s.video.buffered=range([[0,60]]);s.hook(()=>{s.video.readyState=4;s.video.buffered=range([[0,100]]);});
 assert.equal(await s.api.recoverPlayback('video waiting'),true);assert.equal(s.video.currentTime,60);assert.equal(s.video.loads,0);}
 assert.equal(s.api.playbackGuard.stalls,3);assert.equal(s.video.seeks.length,0);
});
test('network errors reload the exact position and preserve playback rate',async()=>{
 const s=setup();s.video.error={code:2};s.video.readyState=0;s.video.buffered=range([]);s.video.paused=false;s.video.playbackRate=1.5;s.api.playbackGuard.wantsPlay=true;
 assert.equal(await s.api.recoverPlayback('network error'),true);
 assert.equal(s.video.loads,1);assert.equal(s.video.currentTime,60);assert.equal(s.video.playbackRate,1.5);assert.deepEqual(s.video.seeks,[60]);
});
test('manual pause / close cancels an outstanding recovery',async()=>{
 const s=setup();s.video.readyState=2;s.video.buffered=range([]);s.video.paused=false;s.api.playbackGuard.wantsPlay=true;
 s.hook(()=>s.api.cancelPlaybackGuard());assert.equal(await s.api.recoverPlayback('waiting'),false);assert.equal(s.video.plays,0);assert.equal(s.video.loads,0);
});
test('native browser buffer limits fall back after bounded wait',async()=>{
 const s=setup();s.video.buffered=range([[0,62]]);s.video.readyState=3;assert.equal(await s.api.playWithReserve(20,450),true);assert.equal(s.video.plays,1);
});
test('healthy moving playback is never intentionally paused by watchdog',()=>{
 const s=setup();s.video.paused=false;s.video.buffered=range([[0,60.5]]);s.api.playbackGuard.wantsPlay=true;
 for(let i=0;i<10;i++){s.video._time+=.5;s.tick(500);}assert.equal(s.video.pauses,0);
});
test('external audio underrun waits for both tracks before restarting',async()=>{
 const s=setup();s.setActive(true);s.video.paused=false;s.externalAudio.readyState=2;s.externalAudio.buffered=range([]);s.api.playbackGuard.wantsPlay=true;
 s.hook(()=>{s.externalAudio.readyState=4;s.externalAudio.buffered=range([[0,100]]);});
 assert.equal(await s.api.recoverPlayback('audio underrun'),true);assert.equal(s.video.currentTime,60);assert.equal(s.externalAudio.plays,1);
});
