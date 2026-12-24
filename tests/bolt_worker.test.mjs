import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../scripts/bolt_worker.mjs';

test('Worker preserves range, query, POST and upgrade, and expires', async () => {
    const env = {BOLT_EXPIRES_AT_MS:String(Date.now()+60000), BOLT_ORIGIN_HOST:'fixture.trycloudflare.com', BOLT_ORIGIN_SECRET:'fixture-secret'};
    const originalFetch = globalThis.fetch;
    let received;
    try {
        globalThis.fetch = async r => { received = r; return new Response('fixture', {status:206}); };
        let resp = await worker.fetch(new Request('https://tg.bsr-builds.workers.dev/stream?x=2', {headers:{Range:'bytes=0-6','X-Bolt-Worker-Secret':'spoof'}}), env);
        assert.equal(resp.status,206);
        assert.equal(received.url,'https://fixture.trycloudflare.com/stream?x=2');
        assert.equal(received.headers.get('Range'),'bytes=0-6');
        assert.equal(received.headers.get('X-Bolt-Worker-Secret'),'fixture-secret');
        assert.equal(received.redirect,'manual');
        await worker.fetch(new Request('https://tg.bsr-builds.workers.dev/operation', {method:'POST',body:'fixture'}), env);
        assert.equal(await received.text(),'fixture');
        await worker.fetch(new Request('https://tg.bsr-builds.workers.dev/socket.io/', {headers:{Upgrade:'websocket'}}), env);
        assert.equal(received.headers.get('Upgrade'),'websocket');
        resp = await worker.fetch(new Request('https://tg.bsr-builds.workers.dev/'), {...env,BOLT_EXPIRES_AT_MS:'0'});
        assert.equal(resp.status,503);
        resp = await worker.fetch(new Request('https://tg.bsr-builds.workers.dev/'), {...env,BOLT_ORIGIN_HOST:'example.org'});
        assert.equal(resp.status,503);
        globalThis.fetch = async () => { throw Error('offline'); };
        resp = await worker.fetch(new Request('https://tg.bsr-builds.workers.dev/'), env);
        assert.equal(resp.status,503);
    } finally { globalThis.fetch = originalFetch; }
});
