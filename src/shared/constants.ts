import type { GoogleManagedConfigKey, SyncConfig, SyncProgressState } from './types';

export const MOODLE_ORIGIN = 'https://moodle.ucl.ac.uk';
export const MOODLE_COURSES_URL = `${MOODLE_ORIGIN}/my/courses.php`;
export const MOODLE_AJAX_URL = `${MOODLE_ORIGIN}/lib/ajax/service.php`;

export const DEFAULT_ALLY_BASE_URL = 'https://prod-eu-central-1.ally.ac';
export const DEFAULT_ALLY_CLIENT_ID = '206';
export const ALLY_MAX_FILE_BYTES = 100 * 1024 * 1024; // 100 MiB Ally server ceiling
export const ALLY_MAX_POLL_MS = 90_000;
export const ALLY_MAX_RETRY_SYNCS = 5;

export const STREAM_HEADER_BYTES = 1024;
export const HTML_STREAM_HEADER_BYTES = 16 * 1024; // 16 KiB to scan past Moodle's 3-6 KiB <head>
export const FETCH_TIMEOUT_MS = 30_000;
export const STREAM_STALL_TIMEOUT_MS = 60_000;
export const DOWNLOAD_COMPLETION_TIMEOUT_MS = 5 * 60 * 1000;
/** 20h TTL so daily alarms (including 23h spring-DST days) refresh the catalog every day without skipping. */
export const COURSE_CATALOG_TTL_MS = 20 * 60 * 60 * 1000;
export const OPFS_SPOOL_THRESHOLD_BYTES = 10 * 1024 * 1024; // 10 MiB
export const OPFS_TEMP_PREFIX = 'opfs-spool-';

export const MAX_LOCAL_SEGMENT_LENGTH = 65;
/**
 * Relative-path budget for local destinations (Downloads subfolder included). Windows MAX_PATH is 260 and a
 * typical `C:\Users\<name>\Downloads\` prefix plus `.crdownload` suffix uses 45-85 chars, so 160 stays safely
 * inside Windows MAX_PATH across all machines while leaving room for the smart_hierarchy folder layout.
 */
export const MAX_LOCAL_RELATIVE_PATH_LENGTH = 160;
export const MAX_DRIVE_SEGMENT_LENGTH = 90;
export const MAX_DRIVE_RELATIVE_PATH_LENGTH = 170;

export const RATE_LIMIT_MAX_CONCURRENCY = 2;
export const RATE_LIMIT_MIN_JITTER_MS = 400;
export const RATE_LIMIT_MAX_JITTER_MS = 800;

export const ALARM_DAILY_SYNC = 'daily-moodle-sync';
export const ALARM_WAKE_STABILIZE = 'wake-stabilize-sync';
export const ALARM_OFFLINE_RETRY = 'offline-retry-sync';
export const DEFAULT_AUTO_COOLDOWN_HOURS = 6;
/** Local academic-day boundary for flexible once-a-day auto sync (separates late-night work from next morning). */
export const DEFAULT_ONCE_DAILY_RESET_TIME = '05:00';
/** Minimum gap after a recent sync so a 04:00 AM manual sync isn't immediately followed by a 05:00 AM auto sync. */
export const ONCE_DAILY_MIN_GAP_MS = 2 * 60 * 60 * 1000;
export const OFFLINE_RETRY_DELAYS_MINUTES = [2, 10, 30];
export const WAKE_LATE_THRESHOLD_MS = 60_000;
export const HEARTBEAT_INTERVAL_MS = 20_000;
export const OFFSCREEN_IDLE_CLOSE_MS = 5_000;
export const SYNC_WEB_LOCK_NAME = 'ucl-moodle-sync';
export const PRIVACY_POLICY_URL = 'https://coursesync.me/privacy.html';
export const AUTH_NOTIF_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export const DRIVE_RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB = 8,388,608 B (exact multiple of 256 KiB)
export const DRIVE_SIMPLE_UPLOAD_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const PICKER_NONCE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const DRIVE_FOLDER_ID_RE = /^[A-Za-z0-9_-]{10,128}$/;

export const STORAGE_KEYS = {
  CONFIG: 'coursesync_config_v1',
  PROGRESS: 'coursesync_progress_v1',
  PENDING_DOWNLOADS: 'coursesync_pending_downloads_v1',
  RETRY_ATTEMPT: 'coursesync_retry_attempt_v1',
  LAST_SUCCESS_AT: 'coursesync_last_success_at_v1',
  LAST_SUCCESS_BY_DEST: 'coursesync_last_success_by_dest_v1',
  DAILY_SUMMARY: 'coursesync_daily_summary_v1',
  DAILY_SUMMARIES_BY_DEST: 'coursesync_daily_summaries_by_dest_v1',
  CACHE_CLEARED_AT_BY_DEST: 'coursesync_cache_cleared_by_dest_v1',
  RESOLVING_DOWNLOAD_IDS: 'coursesync_resolving_dl_ids_v1',
  LAST_SCHEDULED_ATTEMPT_AT: 'coursesync_last_scheduled_attempt_at_v1',
  LAST_AUTH_NOTIF_AT: 'coursesync_last_auth_notif_at_v1',
  NOTIF_EPISODE_STATE: 'coursesync_notif_episode_v1',
  PENDING_AUTH_RESUME: 'coursesync_pending_auth_resume_v1',
  WEB_AUTH_TOKEN: 'coursesync_web_auth_token_v1',
  PICKER_NONCES: 'coursesync_picker_nonces_v1',
  BRIDGE_TAB_ID: 'coursesync_bridge_tab_id_v1',
  DOWNLOADS_UI_SUPPRESSED: 'coursesync_downloads_ui_suppressed_v1',
} as const;

export const GOOGLE_MANAGED_CONFIG_KEYS: readonly GoogleManagedConfigKey[] = [
  'googleWebClientId',
  'googlePickerBaseUrl',
  'googleGcpProjectNumber',
  'googlePickerApiKey',
] as const;

/** Known built-in defaults shipped across versions so legacy stored configs never block updates or key rotation. */
export const BUILTIN_GOOGLE_CONFIG_DEFAULTS: Record<GoogleManagedConfigKey, readonly string[]> = {
  googleWebClientId: ['293867263851-hohbfqmbjavlqit59otllqka40tskhsf.apps.googleusercontent.com'],
  googlePickerBaseUrl: ['https://coursesync.me/picker.html'],
  googleGcpProjectNumber: ['293867263851'],
  googlePickerApiKey: [],
};

export const PLUGINFILE_ALLOWLIST = [
  '/mod_folder/content/',
  '/mod_folder/intro/',
  '/mod_resource/content/',
  '/mod_assign/introattachment/',
  '/mod_assign/intro/',
  '/assignfeedback_file/feedback_files/',
  '/mod_coursework/',
  '/course/section/',
  '/mod_label/intro/',
  '/mod_page/content/',
  '/mod_page/intro/',
  '/mod_book/chapter/',
  '/mod_book/intro/',
] as const;

export const PLUGINFILE_DENYLIST = [
  '/user/icon/',
  '/course/overviewfiles/',
  '/badges/',
  '/theme/',
  '/draft/',
  '/mod_forum/attachment/',
  '/mod_data/',
  '/mod_glossary/',
  '/assignsubmission_file/',
] as const;

/** Script-referenced datasets & source code files that MUST retain original filename & extension case. */
export const PRESERVED_DATASET_EXTENSIONS = new Set([
  '.csv',
  '.tsv',
  '.xlsx',
  '.rdata',
  '.rds',
  '.sav',
  '.json',
  '.mat',
  '.npy',
  '.npz',
  '.parquet',
  '.h5',
  '.sqlite',
  '.dat',
  '.txt',
  '.py',
  '.r',
  '.rmd',
  '.rproj',
  '.ipynb',
  '.m',
  '.qsf',
]);

/**
 * Code, dataset, notebook, spreadsheet, archive, LaTeX, config, and markup extensions that keep
 * their exact original filename AND route to `02 Seminars & Labs` unless inside an explicit
 * Assessment / Exam / Reading / Course Info container.
 */
export const KEEP_ORIGINAL_EXTENSIONS = new Set<string>([
  ...PRESERVED_DATASET_EXTENSIONS,
  '.py',
  '.r',
  '.rmd',
  '.qmd',
  '.ipynb',
  '.m',
  '.jl',
  '.sql',
  '.do',
  '.sas',
  '.dta',
  '.js',
  '.ts',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.7z',
  '.rar',
  '.bz2',
  '.xz',
  '.xls',
  '.xlsm',
  '.ods',
  '.rda',
  '.pkl',
  '.pickle',
  '.feather',
  '.geojson',
  '.tex',
  '.bib',
  '.cls',
  '.sty',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.sh',
  '.bash',
  '.bat',
  '.ps1',
  '.html',
  '.htm',
  '.css',
  '.jsx',
  '.tsx',
  '.qsf',
]);

/** Extensions eligible for Blackboard Ally Tagged PDF dual-format conversion. */
export const ALLY_CONVERTIBLE_EXTENSIONS = new Set([
  '.pptx',
  '.ppt',
  '.docx',
  '.pptm',
  '.docm',
]);

/** Video & audio extensions that are ALWAYS skipped automatically (regardless of size). */
export const LARGE_MEDIA_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.mkv',
  '.avi',
  '.webm',
  '.m4v',
  '.wmv',
  '.flv',
  '.mpeg',
  '.mpg',
  '.ogv',
  '.3gp',
  '.mp3',
  '.m4a',
  '.wav',
  '.aac',
  '.flac',
  '.ogg',
  '.opus',
  '.wma',
]);

export const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
  // Windows also reserves the 0 and superscript-digit variants plus console device names.
  'COM0',
  'COM\u00B9',
  'COM\u00B2',
  'COM\u00B3',
  'LPT0',
  'LPT\u00B9',
  'LPT\u00B2',
  'LPT\u00B3',
  'CONIN$',
  'CONOUT$',
  'CLOCK$',
]);

/**
 * Trailing extensions Chromium's downloads API treats as shell-integrated/dangerous
 * (path components ending in these are rejected), neutralized by `sanitizePathSegment`.
 */
export const SHELL_DANGEROUS_EXTENSIONS = new Set(['.lnk', '.local', '.scf', '.url', '.desktop']);

/**
 * Fixed filename budget reserved by `clampRelativePath` so directory truncation depends only on
 * the directory path (siblings with different filename lengths always share the same folder).
 */
export const RESERVED_FILENAME_LENGTH = 32;

export const SUPPORT_COURSE_KEYWORDS = [
  'handbook',
  'tutor',
  'academic integrity',
  'induction',
  'careers',
  'student hub',
  'information hub',
  'wellbeing',
  'support',
  'library skills',
] as const;

export const DEFAULT_CONFIG: SyncConfig = {
  schemaVersion: 2,
  destinationMode: 'downloads',
  downloadsSubfolder: 'UCL_Moodle_Sync',
  fsaaFolderName: null,
  fsaaFolderToken: null,
  googleDriveFolderId: null,
  googleDriveFolderName: null,
  googleDriveSharedDriveId: null,
  googleConnected: false,
  googleConnectedEmail: null,
  googleConnectedName: null,
  googleWebClientId:
    typeof __DEFAULT_WEB_OAUTH_CLIENT_ID__ !== 'undefined' && __DEFAULT_WEB_OAUTH_CLIENT_ID__
      ? __DEFAULT_WEB_OAUTH_CLIENT_ID__
      : '293867263851-hohbfqmbjavlqit59otllqka40tskhsf.apps.googleusercontent.com',
  googlePickerBaseUrl: 'https://coursesync.me/picker.html',
  googleGcpProjectNumber: '293867263851',
  googlePickerApiKey:
    typeof __DEFAULT_PICKER_API_KEY__ !== 'undefined' ? __DEFAULT_PICKER_API_KEY__ : '',
  googleConfigOverrides: {},

  scheduleEnabled: true,
  scheduleMode: 'once_daily',
  autoCooldownHours: DEFAULT_AUTO_COOLDOWN_HOURS,
  dailyTime: '08:00',
  catchUpOnWakeOrStartup: true,
  notificationsEnabled: true,
  revisionCheckWindow: 'manual_only',

  fileFormatMode: 'pdf_unified',
  allyEnabled: true,
  allyAlwaysKeepCopy: false,
  includeAssignmentFeedback: false,

  courseSelectionConfirmed: false,
  onboardingStep: 1,
  coursePreferences: {},
  discoveredCourses: [],
  lastCourseDiscoveryAt: null,
};

export const INITIAL_PROGRESS: SyncProgressState = {
  status: 'idle',
  mode: null,
  startedAt: null,
  finishedAt: null,
  lastSuccessAt: null,
  currentCourse: null,
  currentStep: null,
  completedItems: 0,
  totalItems: 0,
  newFilesCount: 0,
  updatedFilesCount: 0,
  allyPdfsCount: 0,
  skippedCount: 0,
  errorCount: 0,
  bytesDownloaded: 0,
  recentFiles: [],
  courseSummaries: [],
  authUrl: null,
  errorMessage: null,
};

/**
 * Browser-safe `fetch` wrapper that preserves `globalThis` (`Window` / `ServiceWorkerGlobalScope`)
 * binding even when stored on a class instance (`this.fetchImpl(...)`), preventing Chrome's
 * `TypeError: Failed to execute 'fetch' on 'Window': Illegal invocation`.
 */
export const boundGlobalFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export function resolveFetch(fetchImpl?: typeof fetch): typeof fetch {
  if (!fetchImpl || fetchImpl === globalThis.fetch) {
    return boundGlobalFetch;
  }
  return (input, init) => fetchImpl(input, init);
}
