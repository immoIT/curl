// Shared DOM helpers for the refactored frontend.
function getEl(id) {
    BoltLog.call('dom.getEl');
    return document.getElementById(id);
}

function getAll(selector) {
    BoltLog.call('dom.getAll');
    return document.querySelectorAll(selector);
}
