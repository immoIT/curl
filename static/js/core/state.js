// Shared application state.
// Loaded first so the feature modules can use these bindings safely.

var socket = null;
var activeDownloadCount = 0;
var cancelledIds = new Set();
var ytAbortControllers = new Map();

var confirmCallback = null;

var isLibraryLocked = true;
var lockedFolders = JSON.parse(localStorage.getItem('bolt_locked_folders')) || [];
var captchaExpectedAnswer = '';
var currentLibraryPage = 1;
// Client-side library cache: Google Drive is fetched once, then pagination is local.
var libraryFilesCache = null;
// Server-backed extraction state. This is repopulated by Socket.IO after page refresh.
var activeExtractions = new Map();
var activeSubExtractions = new Map();
// Auto-extraction toggle state is persisted per Library root folder.
var autoExtractionFolders = JSON.parse(localStorage.getItem('bolt_auto_extraction_folders') || '{}');
var subtitleUploadTargetId = null;

var directUrlDebounceTimer;
var debounceTimer;

var currentSortOrder = 'uploaded';
