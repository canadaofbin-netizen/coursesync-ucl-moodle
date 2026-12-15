export type DestinationMode = 'downloads' | 'local_fsaa' | 'google_drive';

export type NamingPreset = 'clean_mirror' | 'ucl_strict' | 'smart_hierarchy';

/**
 * How Office lecture files (.pptx/.docx) relate to PDFs.
 * - `pdf_unified`: same content is kept as exactly ONE PDF (lecturer PDF > Ally PDF > original as last resort).
 * - `keep_both`: original + Ally `_Ally.pdf` copy (legacy `allyAlwaysKeepCopy: true`).
 * - `originals_only`: no Ally conversion; every Moodle file is saved as uploaded.
 */
export type FileFormatMode = 'pdf_unified' | 'keep_both' | 'originals_only';

/** `smart_hierarchy` L1 grouping: academic year only, or academic year + term. */
export type YearGrouping = 'academic_year' | 'year_and_term';

/** `smart_hierarchy` layout inside `03 Readings/`. */
export type ReadingsLayout = 'by_week' | 'flat_tagged';

export type CourseTerm = 'term_1' | 'term_2' | 'term_3' | 'full_year';

/** Per-item outcome of PDF unification (absent on legacy journal entries). */
export type PdfUnificationState =
  | 'not_applicable'
  | 'unified_by_native_pdf' // Office original intentionally NOT downloaded: lecturer PDF of same content exists
  | 'unified_by_ally_pdf' // only the Ally PDF is stored at relativePath
  | 'pdf_pending' // original stored temporarily until the Ally PDF can replace it
  | 'original_kept_permanent' // no PDF obtainable (Ally disabled / too large / retries exhausted)
  | 'replace_blocked'; // PDF obtained but the original could not be safely removed (both kept)

export type ScheduleMode = 'once_daily' | 'daily_time' | 'interval';

export type RevisionCheckWindow = '30d' | 'all_active' | 'manual_only';

export type CourseCategoryType = 'credit' | 'support';

export type AllyPdfStatus =
  | 'synced'
  | 'skipped_native_pdf'
  | 'pending_retry'
  | 'unsupported_too_large'
  | 'disabled'
  | 'failed_permanent'
  | 'not_applicable';

export type SyncStatusCode =
  | 'idle'
  | 'running'
  | 'scanning'
  | 'needs_login'
  | 'needs_verification'
  | 'needs_action' // Moodle policy acceptance / MFA / interstitial page needs the user in a real tab
  | 'needs_folder_permission'
  | 'needs_folder_selection'
  | 'needs_google_auth'
  | 'drive_quota_full'
  | 'partial_error'
  | 'error'
  | 'up_to_date';

export type GoogleManagedConfigKey =
  | 'googleWebClientId'
  | 'googlePickerBaseUrl'
  | 'googleGcpProjectNumber'
  | 'googlePickerApiKey';

export interface CoursePreference {
  courseId: number;
  /** Omitted when the user never explicitly toggled this course (follows `course.isInProgress`). */
  enabled?: boolean;
  categoryOverride?: CourseCategoryType;
  customFolderName?: string;
  assignedFolderName?: string;
  /** smart_hierarchy: pinned L1/L2 course root so later title typos or catalog changes never split a folder. */
  pinnedSmartRoot?: string;
  /** smart_hierarchy: manual term (null = auto-detect). */
  termOverride?: CourseTerm | null;
  /** smart_hierarchy: manual academic year in `YY/YY` form (null = auto-detect). */
  academicYearOverride?: string | null;
  /** smart_hierarchy: section key (`id:<moodleSectionId>` or legacy section number) -> pinned folder name. */
  sectionFolderNames?: Record<string, string>;
}

/** Patch payload for updating a course preference; `enabled: null` clears a manual override back to Auto. */
export type CoursePreferencePatch = Omit<Partial<CoursePreference>, 'enabled'> & {
  enabled?: boolean | null;
};

export interface DiscoveredCourse {
  id: number;
  fullname: string;
  shortname: string;
  viewUrl: string;
  courseCategory: string;
  hidden: boolean;
  isInProgress: boolean;
  codes: string[];
  primaryCode: string;
  academicYear: string | null;
  cleanTitle: string;
  categoryType: CourseCategoryType;
  /** Term parsed from the title (e.g. `(Term 1)`) before cleanTitle strips it. */
  term?: CourseTerm | null;
  /** Moodle course start/end (unix seconds), used to infer academic year & term. */
  startDate?: number | null;
  endDate?: number | null;
  /** True when discovered via GET HTML fallback (lacks authoritative Moodle startDate/endDate). */
  fromHtmlFallback?: boolean;
}

export interface SyncConfig {
  schemaVersion: 2;
  destinationMode: DestinationMode;
  downloadsSubfolder: string;
  fsaaFolderName: string | null;
  /** Unique token rotated whenever the user picks a different FSAA directory (even if it shares the same folder name). */
  fsaaFolderToken?: string | null;
  googleDriveFolderId: string | null;
  googleDriveFolderName: string | null;
  googleDriveSharedDriveId: string | null;
  googleConnected?: boolean;
  googleConnectedEmail: string | null;
  googleConnectedName: string | null;
  googleWebClientId: string;
  googlePickerBaseUrl: string;
  googleGcpProjectNumber: string;
  googlePickerApiKey: string;
  /** Explicit user overrides for build-managed Google/Picker fields; omitted keys always track the current build's defaults. */
  googleConfigOverrides?: Partial<Record<GoogleManagedConfigKey, string>>;

  scheduleEnabled: boolean;
  /**
   * Default `'once_daily'` syncs quietly once per day (after 05:00 local time) when opening or
   * waking the browser, then stops for the rest of the day; `'daily_time'` uses `dailyTime`;
   * `'interval'` checks every `autoCooldownHours` while open.
   */
  scheduleMode: ScheduleMode;
  autoCooldownHours: number; // default 6 hours (used in 'interval' mode)
  dailyTime: string; // HH:MM (24-hour local time), default "08:00"
  scheduleJitterMinutes?: number;
  catchUpOnWakeOrStartup: boolean;
  notificationsEnabled: boolean;
  revisionCheckWindow: RevisionCheckWindow;

  namingPreset: NamingPreset;
  generateIndexMd: boolean;
  /** Source of truth for PPT/PDF handling. `allyEnabled`/`allyAlwaysKeepCopy` are derived from it. */
  fileFormatMode: FileFormatMode;
  /** Clean up inconsistent lecturer file names (clean_mirror & smart_hierarchy; ucl_strict has its own scheme). */
  normalizeFilenames: boolean;
  yearGrouping: YearGrouping;
  readingsLayout: ReadingsLayout;
  allyEnabled: boolean;
  allyAlwaysKeepCopy: boolean;
  candidateNumber: string;
  includeAssignmentFeedback: boolean;
  exportPagesAndBooks: boolean;
  maxMediaSizeBytes: number; // default 100 MiB
  skipLargeMedia: boolean;

  courseSelectionConfirmed: boolean;
  /** Persisted first-run popup wizard step (1-4) so reopening after Moodle login/folder pick resumes cleanly. */
  onboardingStep?: 1 | 2 | 3 | 4;
  coursePreferences: Record<number, CoursePreference>;
  discoveredCourses: DiscoveredCourse[];
  lastCourseDiscoveryAt: number | null;
}

export interface ParsedSection {
  id: number;
  number: number;
  title: string;
  sectionUrl: string | null;
}

export type MoodleItemKind =
  | 'resource'
  | 'folder_file'
  | 'assign_intro'
  | 'assign_feedback'
  | 'inline_pluginfile'
  | 'page_pluginfile'
  | 'book_pluginfile';

export interface DiscoveredItem {
  resourceKey: string; // Stable key: e.g. "rid:8850983" or "url:<normalized_pluginfile>"
  rid: string | null;
  courseId: number;
  /** Authoritative Moodle section database ID when available from `core_courseformat_get_state`. */
  sectionId?: number | null;
  sectionNumber: number;
  sectionTitle: string;
  kind: MoodleItemKind;
  activityName: string;
  folderName: string | null;
  subfolderSegments: string[];
  url: string;
  /** Optional filename hint extracted from URL/path before probing (used for media pre-skip). */
  filenameHint?: string | null;
  allyContentHash: string | null;
  isLocked?: boolean;
}

export interface SyncJournalEntry {
  resourceKey: string;
  rid: string | null;
  courseId: number;
  s3ObjectKey: string | null;
  etag: string | null;
  lastModified: string | null;
  httpContentLength: number | null;
  finalFilename: string;
  relativePath: string;
  sha256: string | null;
  bytesWritten: number;
  originalSynced: boolean;
  allyPdfStatus: AllyPdfStatus;
  allyRetryCount: number;
  allyRelativePath: string | null;
  allySha256: string | null;
  /** Destination id (Drive file id / Downloads id) of the Ally PDF, for verified-ownership deletion. */
  allyRemoteId?: string | null;
  /** Bytes of the Ally PDF as written (lets size-verifying destinations confirm ownership before deleting it). */
  allyBytesWritten?: number | null;
  /** PDF unification outcome (undefined on entries written before schema v2). */
  pdfUnification?: PdfUnificationState;
  syncedAt: number;
  lastCheckedAt: number;
  remoteId?: string;
  source: 'live' | 'legacy_import';
}

export interface CandidateCopyRecord {
  relativePath: string;
  sourceResourceKey: string;
  candidateNumber: string;
  createdAt: number;
}

export interface IndexHashRecord {
  path: string;
  contentHash: string;
  remoteId?: string;
  updatedAt: number;
}

export interface SyncLogEntry {
  id?: number;
  timestamp: number;
  level: 'info' | 'warn' | 'error' | 'success';
  courseCode?: string;
  message: string;
  detail?: string;
}

export interface ScanPreviewItem {
  courseCode: string;
  courseTitle: string;
  sectionTitle: string;
  filename: string;
  relativePath: string;
  kind: MoodleItemKind;
  status: 'new' | 'modified' | 'exists' | 'skipped_media' | 'locked' | 'ally_pending' | 'unified_pdf';
  willGenerateAllyPdf: boolean;
}

export interface CourseSyncSummary {
  courseId: number;
  courseCode: string;
  courseTitle: string;
  newFilesCount: number;
  /** Relative paths of files written for this course in the latest run (capped for compact session storage). */
  files?: string[];
}

export interface SyncProgressState {
  status: SyncStatusCode;
  mode: 'sync' | 'scan' | 'discover' | null;
  startedAt: number | null;
  finishedAt: number | null;
  lastSuccessAt: number | null;
  currentCourse: string | null;
  currentStep: string | null;
  completedItems: number;
  totalItems: number;
  newFilesCount: number;
  updatedFilesCount: number;
  allyPdfsCount: number;
  skippedCount: number;
  errorCount: number;
  bytesDownloaded: number;
  recentFiles: Array<{
    path: string;
    bytes: number;
    kind: 'original' | 'ally_pdf' | 'candidate_copy' | 'index';
    timestamp: number;
  }>;
  courseSummaries?: CourseSyncSummary[];
  authUrl?: string | null;
  errorMessage?: string | null;
  scanPreview?: ScanPreviewItem[] | null;
  /** Per-run id of the offscreen run that last wrote this state (guards late progress updates). */
  runId?: string | null;
}

/** Moodle session problems that need the user to act in a normal browser tab. */
export type AuthRequiredReason = 'needs_login' | 'needs_verification' | 'needs_action';

export interface PendingDownloadRecord {
  downloadId: number;
  requestId: string;
  blobUrl: string;
  opfsTempName: string | null;
  relativePath: string;
  createdAt: number;
}

export interface MoodleBridgeEnsureResponse {
  ok: boolean;
  tabId?: number;
  created?: boolean;
  reason?: AuthRequiredReason;
  url?: string;
  detail?: string;
}

export interface MoodleRedirectResolveResponse {
  ok: boolean;
  finalUrl?: string;
  mime?: string;
  totalBytes?: number;
  reason?: AuthRequiredReason;
  error?: string;
}

// --- Typed Messaging & SW RPC Protocol ---

export type SwRpcRequest =
  | { type: 'RPC_GET_CONFIG' }
  | { type: 'RPC_SAVE_COURSES'; courses: DiscoveredCourse[] }
  | {
      type: 'RPC_SAVE_COURSE_PREFERENCES';
      /** Partial map allowed: only listed courses are updated; each entry is shallow-merged per courseId. */
      coursePreferences: Record<number, CoursePreferencePatch>;
    }
  | { type: 'RPC_UPDATE_PROGRESS'; progress: Partial<SyncProgressState>; runId?: string }
  | { type: 'RPC_SET_DOWNLOADS_UI'; enabled: boolean }
  | {
      type: 'RPC_DOWNLOAD_BLOB';
      requestId: string;
      blobUrl: string;
      filename: string;
      conflictAction: 'overwrite' | 'uniquify';
      opfsTempName: string | null;
    }
  | { type: 'RPC_SEARCH_DOWNLOAD'; downloadId: number }
  /** Deletes a file this extension downloaded (PDF unification). Answered with `{ ok, removed }`. */
  | {
      type: 'RPC_REMOVE_DOWNLOAD';
      downloadId: number;
      /** `<rootSubfolder>/<relativePath>`; the SW refuses unless the item's absolute filename ends with it. */
      expectedPathSuffix: string;
    }
  | { type: 'RPC_GOOGLE_GET_TOKEN'; interactive: boolean }
  | { type: 'RPC_GOOGLE_INVALIDATE_TOKEN'; token: string }
  | { type: 'RPC_ENSURE_MOODLE_BRIDGE'; bridgeId: string }
  | { type: 'RPC_RELEASE_MOODLE_BRIDGE'; tabId?: number }
  | { type: 'RPC_RESOLVE_MOODLE_REDIRECT_URL'; url: string }
  | { type: 'RPC_NOTIFY_AUTH_REQUIRED'; reason: AuthRequiredReason; url: string; runId?: string }
  | { type: 'RPC_NOTIFY_FSAA_PERMISSION_REQUIRED'; runId?: string }
  | { type: 'RPC_NOTIFY_FOLDER_SELECTION_REQUIRED'; detail?: string; runId?: string }
  | { type: 'RPC_NOTIFY_DRIVE_QUOTA_FULL'; runId?: string }
  | { type: 'RPC_NOTIFY_DRIVE_AUTH_EXPIRED'; runId?: string }
  | { type: 'RPC_NOTIFY_DISK_FULL'; detail?: string; runId?: string }
  | { type: 'RPC_DISCOVERY_FINISHED'; progress: Partial<SyncProgressState>; runId?: string }
  | { type: 'RPC_SYNC_FINISHED'; result: SyncProgressState; hadNetworkError: boolean; runId?: string };

export type OffscreenCommand =
  | { type: 'OFFSCREEN_START_SYNC'; mode: 'sync' | 'scan'; courseIds?: number[]; forceVerify?: boolean; forceRebuildIndex?: boolean }
  | { type: 'OFFSCREEN_DISCOVER_COURSES' }
  | { type: 'OFFSCREEN_CANCEL_SYNC' }
  /** Answered with {@link OffscreenSyncActiveResponse} via navigator.locks.query(). */
  | { type: 'OFFSCREEN_QUERY_SYNC_ACTIVE' }
  | {
      type: 'OFFSCREEN_DOWNLOAD_COMPLETED';
      requestId: string;
      downloadId: number;
      state: 'complete' | 'interrupted';
      error?: string;
    };

/** Response to OFFSCREEN_START_SYNC / OFFSCREEN_DISCOVER_COURSES once the Web Lock decision is known. */
export interface OffscreenStartResponse {
  ok: boolean;
  acquired: boolean;
  error?: string;
}

export interface OffscreenSyncActiveResponse {
  active: boolean;
}

/** Response to UI_TRIGGER_SYNC / UI_DISCOVER_COURSES. */
export interface UiTriggerResponse {
  ok: boolean;
  alreadyRunning?: boolean;
  error?: string;
}

export type UiToSwMessage =
  | { type: 'UI_GET_STATE' }
  | { type: 'UI_ACK_BADGE' }
  | { type: 'UI_OPEN_DESTINATION' }
  | { type: 'UI_TRIGGER_SYNC'; mode: 'sync' | 'scan'; courseIds?: number[]; forceVerify?: boolean; forceRebuildIndex?: boolean }
  | { type: 'UI_DISCOVER_COURSES' }
  | { type: 'UI_CANCEL_SYNC' }
  | { type: 'UI_SAVE_CONFIG'; patch: Partial<SyncConfig> }
  /** Shallow-merges `pref` into the stored preference of one course (serialized in the SW config queue). */
  | { type: 'UI_SET_COURSE_PREF'; courseId: number; pref: CoursePreferencePatch }
  /** Bulk variant: shallow-merges each entry per courseId; courses not listed are untouched. */
  | { type: 'UI_SET_COURSE_PREFS'; prefs: Record<number, CoursePreferencePatch> }
  | { type: 'UI_OPEN_RECOVERY_TAB'; action: 'regrant-fsaa' | 'pick-fsaa' | 'moodle-login' }
  | { type: 'UI_CLEAR_CACHE' }
  | { type: 'UI_GOOGLE_CONNECT' }
  | { type: 'UI_GOOGLE_DISCONNECT' }
  | { type: 'UI_GOOGLE_CREATE_DEFAULT_FOLDER' }
  | { type: 'UI_GOOGLE_OPEN_PICKER' }
  | { type: 'UI_RESET_ALL_DATA' };
