const BOLT_DEFAULT_THEME_URL = "https://cdn.jsdelivr.net/npm/bootstrap@5.3.2/dist/css/bootstrap.min.css";
const boltThemeLink = document.getElementById('themeStylesheet');

const boltThemeToggle = document.getElementById('darkModeToggle');
const boltThemeIcon = document.getElementById('themeIcon');
const boltThemeSelect = document.getElementById('themeSelector');
const boltApplyThemeBtn = document.getElementById('applyThemeBtn');
const boltThemeLoader = document.getElementById('themeLoader');

const boltConvertAudioToggle = document.getElementById('convertAudioToggle');

function updateThemeIcon(isDark) {;globalThis.BoltDiag?.trace("BOLT_JS_THEME_THEME_UPDATETHEMEICON_CALL_01");
    if(boltThemeIcon) boltThemeIcon.className = isDark ? 'bi bi-moon-stars-fill' : 'bi bi-sun-fill';
}

const boltCurrentDarkMode = localStorage.getItem('themeMode'); 
if (boltCurrentDarkMode === 'dark') {
    document.documentElement.setAttribute('data-bs-theme', 'dark');
    if(boltThemeToggle) boltThemeToggle.checked = true;
    updateThemeIcon(true);
} else {
    document.documentElement.setAttribute('data-bs-theme', 'light');
    updateThemeIcon(false);
}

if(boltThemeToggle) {
    boltThemeToggle.addEventListener('change', () => {;globalThis.BoltDiag?.trace("BOLT_JS_THEME_THEME_ADDEVENTLISTENER_CHANGE_CALL_01");
        const isDark = boltThemeToggle.checked;
        const mode = isDark ? 'dark' : 'light';
        
        document.documentElement.setAttribute('data-bs-theme', mode);
        localStorage.setItem('themeMode', mode);
        updateThemeIcon(isDark);
    });
}

const boltCurrentThemeName = localStorage.getItem('themeName') || 'default';
if(boltThemeSelect) boltThemeSelect.value = boltCurrentThemeName;

if (boltConvertAudioToggle) {
    const savedConvertSetting = localStorage.getItem('convertHQAudio');
    boltConvertAudioToggle.checked = savedConvertSetting === 'true';
    
    boltConvertAudioToggle.addEventListener('change', () => {;globalThis.BoltDiag?.trace("BOLT_JS_THEME_THEME_ADDEVENTLISTENER_CHANGE_CALL_02");
        localStorage.setItem('convertHQAudio', boltConvertAudioToggle.checked);
    });
}

if(boltApplyThemeBtn && boltThemeSelect) {
    boltApplyThemeBtn.addEventListener('click', () => {;globalThis.BoltDiag?.trace("BOLT_JS_THEME_THEME_ADDEVENTLISTENER_CLICK_CALL_01");
        const themeName = boltThemeSelect.value;
        const modalEl = document.getElementById('settingsModal');
        if(modalEl) bootstrap.Modal.getOrCreateInstance(modalEl).hide();
        if(themeName === localStorage.getItem('themeName')) return;
        if(boltThemeLoader) boltThemeLoader.classList.remove('d-none');
        
        let newUrl = BOLT_DEFAULT_THEME_URL;
        if (themeName !== 'default') {
            newUrl = `https://cdn.jsdelivr.net/npm/bootswatch@5.3.2/dist/${themeName}/bootstrap.min.css`;
        }

        const safetyTimer = setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_THEME_THEME_ADDEVENTLISTENER_CLICK_SETTIMEOUT_CALL_01"); if(boltThemeLoader) boltThemeLoader.classList.add('d-none'); }, 3000);
        boltThemeLink.href = newUrl;
        localStorage.setItem('themeName', themeName);
        boltThemeLink.onload = () => {;globalThis.BoltDiag?.trace("BOLT_JS_THEME_THEME_ADDEVENTLISTENER_CLICK_ONLOAD_CALL_01");
            clearTimeout(safetyTimer);
            setTimeout(() => {;globalThis.BoltDiag?.trace("BOLT_JS_THEME_THEME_ADDEVENTLISTENER_CLICK_ONLOAD_SETTIMEOUT_CALL_01"); if(boltThemeLoader) boltThemeLoader.classList.add('d-none'); }, 600);
        };
        boltThemeLink.onerror = () => {;globalThis.BoltDiag?.trace("BOLT_JS_THEME_THEME_ADDEVENTLISTENER_CLICK_ONERROR_CALL_01");
            clearTimeout(safetyTimer);
            if(boltThemeLoader) boltThemeLoader.classList.add('d-none');
            alert("Failed to download theme.");
        };
    });
}

// =========================================================
