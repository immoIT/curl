// Run: node --test tests/playback_diagnostics.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../static/js/core/diagnostics.js'), 'utf8');
const player = fs.readFileSync(path.join(__dirname, '../static/js/player/player.js'), 'utf8');

function client() {
    const sent = [], logs = [], listeners = [];
    const ctx = {
        BOLT_CLIENT_LOGS: true,
        crypto: {getRandomValues: arr => arr.fill(1)},
        localStorage: {getItem: () => null},
        console: Object.fromEntries(['debug','info','warn','error'].map(k => [k, (...args) => logs.push(args)])),
        fetch: async (url, opts) => {
            sent.push({url, payload: JSON.parse(opts.body)});
            return {ok: true, status: 204};
        },
        addEventListener: (type, callback, capture = false) => listeners.push({type,callback,capture})
    };
    vm.createContext(ctx);
    vm.runInContext(source,ctx);
    return {ctx, sent, logs, listeners};
}

test('playback and transfer info preserve capacity for typed faults and milestones', () => {
    const {ctx, sent}=client();
    const d=ctx.BoltDiag;
    d.beginPlayback();
    ['DRIVE_OPENED','EXTERNAL_AUDIO_READY','EXTERNAL_AUDIO_LOADING','EXTERNAL_AUDIO_TRACKS_LOADED']
        .forEach(code => d.event('BOLT_PLAYBACK_'+code,'info'));
    for(const code of ['VIDEO_PLAYING','EXTERNAL_AUDIO_PLAY_STARTED','AV_SYNC_COMPLETE']) {
        d.event('BOLT_PLAYBACK_'+code,'info');
    }
    assert.equal(sent.length,6);
    assert(sent.some(row=>row.payload.code==='BOLT_PLAYBACK_AV_SYNC_COMPLETE'));
    assert(!sent.some(row=>row.payload.code==='BOLT_PLAYBACK_EXTERNAL_AUDIO_TRACKS_LOADED'));
    vm.runInContext(`
        const err = new Error('secret https://private.invalid/token=123');
        err.name = 'AbortError';
        BoltDiag.warning('BOLT_PLAYBACK_EXTERNAL_AUDIO_PLAY_INTERRUPTED', err, {
            duration_ms: 2.5, drift_ms: -322.2, media_error_code: 2,
            filename: 'DO NOT LOG', raw_url: 'https://secret.invalid'
        });
    `,ctx);
    const payload=sent[6].payload;
    assert.equal(payload.error_type,'AbortError');
    assert.equal(payload.playback_id,'01'.repeat(16));
    assert.equal(payload.drift_ms,-322.2);
    assert.equal(payload.media_error_code,2);
    assert(!JSON.stringify(payload).includes('secret'));
    assert(!JSON.stringify(payload).includes('DO NOT LOG'));
    for(let i=0;i<8;i++) d.event('BOLT_PLAYBACK_TEST_WARNING_'+i,'warning');
    assert.equal(sent.length,12);
});

test('transfer lifecycle info is shipped without attaching playback correlation', () => {
    const {ctx,sent}=client();
    ctx.BoltDiag.beginPlayback();
    ctx.BoltDiag.event('BOLT_TRANSFER_DIRECT_STARTED','info',{filename:'private'});
    assert.equal(sent.length,1);
    assert.equal(sent[0].payload.code,'BOLT_TRANSFER_DIRECT_STARTED');
    assert(!('playback_id' in sent[0].payload));
    assert(!('filename' in sent[0].payload));
});

test('static resource errors use fixed codes, do not duplicate player or runtime errors', () => {
    const {ctx,sent,listeners}=client();
    const capture=listeners.find(l=>l.type==='error'&&l.capture).callback;
    const runtime=listeners.find(l=>l.type==='error'&&!l.capture).callback;
    const target={tagName:'SCRIPT',src:'https://secret.invalid/tokenabc'};
    capture({target});
    runtime({target});
    capture({target:{tagName:'VIDEO'}});
    assert.equal(sent.length,1);
    assert.equal(sent[0].payload.code,'BOLT_JS_RESOURCE_SCRIPT_LOAD_FAILED');
    assert(!JSON.stringify(sent).includes('secret'));
    vm.runInContext("this.runtimeError = new TypeError('private error')",ctx);
    runtime({error:ctx.runtimeError,lineno:123});
    assert.equal(sent.length,2);
    assert.equal(sent[1].payload.code,'BOLT_JS_UNCAUGHT');
    assert.equal(sent[1].payload.error_type,'TypeError');
});

function observer() {
    let now=0;
    let quality={totalVideoFrames:30,droppedVideoFrames:0};
    const video={currentTime:1,paused:false,seeking:false,ended:false,readyState:4,playbackRate:1,getVideoPlaybackQuality:()=>quality};
    const playbackGuard={open:true,pending:false,reloading:false,wantsPlay:true};
    const document={hidden:false};
    const events=[];
    const ctx={video,playbackGuard,document,performance:{now:()=>now},playableReserve:()=>8,
        BoltDiag:{event:(code,level,fields)=>events.push({code,level,fields})}};
    vm.createContext(ctx);
    const helpers = player.slice(player.indexOf('// Observational diagnostics only'),player.indexOf('function cancelPlaybackGuard'));
    vm.runInContext(helpers+`
        this.api={
            resetPlaybackTelemetry, setPlaying:()=>{playbackTelemetry.hasPlayed=true;},
            observePlaybackFrameQuality, observeVideoWaitStart, observeVideoWaitEnd, observeSyncOverlay,
            state:()=>playbackTelemetry
        };
    `,ctx);
    ctx.api.setPlaying();
    return {api:ctx.api, video, playbackGuard, document, events,
        setNow:value=>{now=value;},setQuality:value=>{quality=value;}};
}

test('rendering counter detects frame drops and gaps only while active playback advances', () => {
    const s=observer();
    s.api.observePlaybackFrameQuality();
    s.setNow(500);s.video.currentTime=1.5;
    s.setQuality({totalVideoFrames:44,droppedVideoFrames:3});
    s.api.observePlaybackFrameQuality();
    assert.equal(s.events.at(-1).code,'BOLT_PLAYBACK_RENDER_FRAME_DROPS');
    assert.equal(s.events.at(-1).fields.dropped_frames,3);
    s.setNow(1000);s.video.currentTime=2;
    s.api.observePlaybackFrameQuality();
    assert.equal(s.events.at(-1).code,'BOLT_PLAYBACK_RENDER_FRAME_GAP');
    const count=s.events.length;
    s.video.paused=true;s.setNow(1200);s.api.observePlaybackFrameQuality();
    assert.equal(s.api.state().frames,null);
    assert.equal(s.events.length,count);
});

test('short native waiting event and brief visible sync overlay are separate observations', () => {
    const s=observer();
    s.setNow(100);s.api.observeVideoWaitStart();
    s.setNow(300);s.api.observeVideoWaitEnd();
    assert.equal(s.events.at(-1).code,'BOLT_PLAYBACK_SHORT_VIDEO_WAIT');
    assert.equal(s.events.at(-1).fields.duration_ms,200);
    s.setNow(450);s.api.observeSyncOverlay(true);
    s.setNow(520);s.api.observeSyncOverlay(false);
    assert.equal(s.events.at(-1).code,'BOLT_PLAYBACK_SHORT_SYNC_OVERLAY');
    assert.equal(s.events.at(-1).fields.duration_ms,70);
});

test('intentional seek, hidden page and recovery do not manufacture short waits', () => {
    const s=observer();
    s.video.seeking=true;
    s.api.observeVideoWaitStart();s.setNow(500);s.api.observeVideoWaitEnd();
    s.video.seeking=false;s.document.hidden=true;
    s.api.observePlaybackFrameQuality();s.api.observeVideoWaitStart();s.api.observeVideoWaitEnd();
    s.document.hidden=false;s.playbackGuard.pending=true;
    s.api.observePlaybackFrameQuality();s.api.observeVideoWaitStart();s.api.observeVideoWaitEnd();
    assert.equal(s.events.length,0);
});
