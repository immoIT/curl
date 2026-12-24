function switchView(viewName, navElement) {;globalThis.BoltDiag?.trace("BOLT_JS_NAVIGATION_NAVIGATION_SWITCHVIEW_CALL_01");
    const sections = {
        direct: document.getElementById('section-direct'),
        drive: document.getElementById('section-drive'),
        youtube: document.getElementById('section-youtube'),
        torrent: document.getElementById('section-torrent') 
    };
    
    const breadcrumb = document.getElementById('breadcrumbCurrent');
    
    document.querySelectorAll('.sidebar-nav .nav-link').forEach(el => (globalThis.BoltDiag?.trace("BOLT_JS_NAVIGATION_NAVIGATION_SWITCHVIEW_FOREACH_CALL_01"), el.classList.remove('active')));
    if (navElement) navElement.classList.add('active');

    Object.values(sections).forEach(el => {;globalThis.BoltDiag?.trace("BOLT_JS_NAVIGATION_NAVIGATION_SWITCHVIEW_FOREACH_CALL_02");
        if (el) {
            el.classList.add('d-none'); 
            el.classList.remove('col-12', 'col-lg-6', 'mt-3', 'mt-lg-0'); 
        }
    });

    if (viewName === 'dashboard') {
        if(sections.direct) {
            sections.direct.classList.remove('d-none');
            sections.direct.classList.add('col-lg-6');
        }
        
        if(sections.drive) {
            sections.drive.classList.remove('d-none');
            sections.drive.classList.add('col-lg-6', 'mt-3', 'mt-lg-0');
        }
        
        if (typeof activeDownloadCount !== 'undefined' && activeDownloadCount > 0) {
            showActiveDownloads();
        }
        
        if (breadcrumb) breadcrumb.innerText = 'Dashboard';

    } else {
        const target = sections[viewName];
        if (target) {
            target.classList.remove('d-none');
            target.classList.add('col-12');
            
            hideActiveDownloads();

            if (breadcrumb) {
                breadcrumb.innerText = viewName.charAt(0).toUpperCase() + 
                                     viewName.slice(1) + ' Downloader';
            }
        }
    }

    const sidebar = document.getElementById('sidebarMenu');
    if (sidebar && window.innerWidth < 768) {
        const bsOffcanvas = bootstrap.Offcanvas.getInstance(sidebar);
        if (bsOffcanvas) bsOffcanvas.hide();
    }
}

window.addEventListener('popstate', (event) => {;globalThis.BoltDiag?.trace("BOLT_JS_NAVIGATION_NAVIGATION_ADDEVENTLISTENER_POPSTATE_CALL_01");
    if (event.state && event.state.view) {
        switchView(event.state.view, null); 
    } else {
        const path = window.location.pathname;
        if(path.includes('direct')) switchView('direct', null);
        else if(path.includes('drive')) switchView('drive', null);
        else if(path.includes('youtube')) switchView('youtube', null);
        else if(path.includes('torrent')) switchView('torrent', null); 
        else switchView('dashboard', null);
    }
});

function hideActiveDownloads() {;globalThis.BoltDiag?.trace("BOLT_JS_NAVIGATION_NAVIGATION_HIDEACTIVEDOWNLOADS_CALL_01");
    document.getElementById('activeDownloadsSection')?.classList.add('d-none');
}

function showActiveDownloads() {;globalThis.BoltDiag?.trace("BOLT_JS_NAVIGATION_NAVIGATION_SHOWACTIVEDOWNLOADS_CALL_01");
    document.getElementById('activeDownloadsSection')?.classList.remove('d-none');
}

function enableEditMode() {;globalThis.BoltDiag?.trace("BOLT_JS_NAVIGATION_NAVIGATION_ENABLEEDITMODE_CALL_01");
    const previewMode = document.getElementById('previewModeDisplay');
    const customInput = document.getElementById('customFilename');
    const previewText = document.getElementById('filenamePreview');

    if (previewMode && customInput) {
        previewMode.style.display = 'none';
        customInput.style.display = 'block';
        
        customInput.value = previewText.innerText;
        customInput.focus();
    }
}

// =========================================================
