

var socket = null;
var activeDownloadCount = 0;
var cancelledIds = new Set();
var ytAbortControllers = new Map();

var confirmCallback = null;

var isLibraryLocked = true;
var lockedFolders = JSON.parse(localStorage.getItem('bolt_locked_folders')) || [];
var captchaExpectedAnswer = '';
var currentLibraryPage = 1;

var libraryFilesCache = null;

var activeExtractions = new Map();

var autoExtractionFolders = JSON.parse(localStorage.getItem('bolt_auto_extraction_folders') || '{}');
var subtitleUploadTargetId = null;

var directUrlDebounceTimer;
var debounceTimer;

var currentSortOrder = 'uploaded';
