// Shared DOM helpers for the refactored frontend.
function getEl(id) {;globalThis.BoltDiag?.trace("BOLT_JS_CORE_DOM_GETEL_CALL_01");
    return document.getElementById(id);
}

function getAll(selector) {;globalThis.BoltDiag?.trace("BOLT_JS_CORE_DOM_GETALL_CALL_01");
    return document.querySelectorAll(selector);
}
