const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../static/js/sockets/socket.js'), 'utf8');

function setup() {
    const records = [], updates = [], handlers = {};
    const ctx = {
        socket: null, io: () => ({on: (name, callback) => { handlers[name] = callback; }}),
        cancelledIds: new Set(),
        BoltDiag: {trace() {}, event: (...args) => records.push(args)},
        updateDownloadUI: data => updates.push(['progress', data]),
        handleComplete: data => updates.push(['complete', data]),
        handlePaused: data => updates.push(['paused', data]),
        handleError: data => updates.push(['error', data])
    };
    vm.createContext(ctx);
    vm.runInContext(source, ctx);
    return {ctx, records, updates, handlers};
}

test('reports stable transfer phases once while preserving every original UI update', () => {
    const {records, updates, handlers} = setup();
    const initial = {download_id: 'PRIVATE-id', mode: 'torrent', phase: 'probing'};
    handlers.download_progress(initial);
    for (let i = 0; i < 20; i++) handlers.download_progress(initial);
    handlers.download_progress({...initial, phase: 'select_torrent'});
    handlers.download_progress({...initial, phase: 'downloading'});
    handlers.download_progress({...initial, phase: 'uploading'});
    handlers.download_complete({download_id: initial.download_id});
    assert.equal(updates.length, 25);
    assert.equal(updates[0][1], initial);
    assert.deepEqual(records.map(row => row[0]), [
        'BOLT_TRANSFER_UI_TORRENT_PROBING', 'BOLT_TRANSFER_UI_TORRENT_SELECT_TORRENT',
        'BOLT_TRANSFER_UI_TORRENT_DOWNLOADING', 'BOLT_TRANSFER_UI_TORRENT_UPLOADING',
        'BOLT_TRANSFER_UI_TORRENT_COMPLETE'
    ]);
    assert.ok(!JSON.stringify(records).includes('PRIVATE'));
});

test('classifies extraction, ZIP and YouTube errors without exposing server error strings', () => {
    const {records, handlers} = setup();
    handlers.download_progress({download_id: 'sub_private', phase: 'extracting'});
    handlers.download_error({download_id: 'sub_private', error: 'sensitive error'});
    handlers.download_progress({download_id: 'one', mode: 'direct', phase: 'downloading'});
    handlers.download_progress({download_id: 'one', mode: 'zip', phase: 'unzipping'});
    handlers.download_error({download_id: 'one', error: 'sensitive path'});
    handlers.download_progress({download_id: 'yt_private', mode: 'direct', phase: 'uploading'});
    handlers.download_error({download_id: 'yt_private'});
    assert.deepEqual(records.filter(row => row[1] === 'error').map(row => row[0]), [
        'BOLT_TRANSFER_UI_SUBTITLE_EXTRACTION_EXTRACTING_ERROR',
        'BOLT_TRANSFER_UI_ZIP_UNZIPPING_ERROR',
        'BOLT_TRANSFER_UI_YOUTUBE_UPLOADING_ERROR'
    ]);
    assert.ok(!JSON.stringify(records).includes('sensitive'));
    assert.ok(!JSON.stringify(records).includes('private'));
});

test('unknown phase and mode strings cannot leak into event names', () => {
    const {records, handlers} = setup();
    handlers.download_progress({download_id: 'id', phase: 'PRIVATE-PHASE', mode: 'PRIVATE-MODE'});
    handlers.download_error({download_id: 'id', phase: '__proto__', mode: 'constructor'});
    assert.equal(records.length, 1);
    assert.equal(records[0][0], 'BOLT_TRANSFER_UI_UNKNOWN_UNKNOWN_PHASE_ERROR');
    assert.ok(!JSON.stringify(records).includes('PRIVATE'));
});

test('repeat pause/progress observations do not create log floods, cancellation suppresses late packets', () => {
    const {ctx, records, handlers, updates} = setup();
    const data = {download_id: 'id', phase: 'downloading', mode: 'direct'};
    handlers.download_progress(data);
    handlers.download_paused(data);
    handlers.download_paused(data);
    handlers.download_progress(data);
    ctx.recordTransferObservation(data, 'CANCEL_REQUESTED');
    ctx.cancelledIds.add(data.download_id);
    handlers.download_error(data);
    assert.deepEqual(records.map(row => row[0]), [
        'BOLT_TRANSFER_UI_DIRECT_DOWNLOADING','BOLT_TRANSFER_UI_DIRECT_PAUSED',
        'BOLT_TRANSFER_UI_DIRECT_DOWNLOADING','BOLT_TRANSFER_UI_DIRECT_CANCEL_REQUESTED'
    ]);
    assert.equal(updates.length, 5);
});

test('transfer observation memory is bounded and a terminal event clears the stored task', () => {
    const {ctx, handlers} = setup();
    for (let i = 0; i < 600; i++) handlers.download_progress({download_id: 'id' + i, phase: 'downloading'});
    assert.equal(vm.runInContext('transferDiagnosticState.size', ctx), 512);
    handlers.download_complete({download_id: 'id599'});
    assert.equal(vm.runInContext('transferDiagnosticState.size', ctx), 511);
});
