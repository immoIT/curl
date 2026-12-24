// Library refresh and error state regressions, with no production Drive access.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

test('successful empty library is connected; failed refresh clears cache', async () => {
    const code = fs.readFileSync(path.join(__dirname, '../static/js/library/library.js'), 'utf8');
    const elements = {driveConnectionStatus:{}, savedFilesList:{}, refreshIcon:{classList:{add(){},remove(){}}}};
    let listener, calls = [], success = true;
    const ctx = {
        document:{getElementById:k=>elements[k],addEventListener:(_,fn)=>listener=fn,visibilityState:'visible'},
        window:{}, currentLibraryPage:1, libraryFilesCache:null, lockedFolders:[], isLibraryLocked:true,
        currentSortOrder:'uploaded', setTimeout:fn=>fn(),
        fetch:async (u,o)=>{calls.push([u,o.cache]);return success?{ok:true,json:async()=>({success:true,files:[]})}:{ok:false}},
        console
    };
    vm.createContext(ctx);
    vm.runInContext(code,ctx);
    const flush = () => new Promise(r=>setImmediate(r));
    ctx.loadSavedFiles(); await flush();
    assert.equal(elements.driveConnectionStatus.textContent,'Drive connected');
    assert.equal(calls[0][1],'no-store');
    assert.equal(ctx.libraryFilesCache.length,0);
    ctx.loadSavedFiles(); await flush();
    assert.equal(calls.length,1);
    success=false; listener(); await flush();
    assert.equal(calls.length,2);
    assert.equal(elements.driveConnectionStatus.textContent,'Drive unavailable');
    assert.equal(ctx.libraryFilesCache,null);
    assert(elements.savedFilesList.innerHTML.includes('Retry'));
});
