export type DestinationMode = 'downloads' | 'local_fsaa' | 'google_drive';

export type NamingPreset = 'clean_mirror' | 'ucl_strict';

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

export interface CoursePreference {
  courseId: number;
  enabled: boolean;
  categoryOverride?: CourseCategoryType;
  customFolderName?: string;
  assignedFolderName?: string;
}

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
}

export interface SyncConfig {
  schemaVersion: 1;
  destinationMode: DestinationMode;
  downloadsSubfolder: string;
  fsaaFolderName: string | null;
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

  scheduleEnabled: boolean;
  dailyTime: string; // HH:MM (24-hour local time), default "08:00"
  scheduleJitterMinutes?: number;
  catchUpOnWakeOrStartup: boolean;
  notificationsEnabled: boolean;
  revisionCheckWindow: RevisionCheckWindow;

  namingPreset: NamingPreset;
  generateIndexMd: boolean;
  allyEnabled: boolean;
  allyAlwaysKeepCopy: boolean;
  candidateNumber: string;
  includeAssignmentFeedback: boolean;
  exportPagesAndBooks: boolean;
  maxMediaSizeBytes: number; // default 100 MiB
  skipLargeMedia: boolean;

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
  sectionNumber: number;
  sectionTitle: string;
  kind: MoodleItemKind;
  activityName: string;
  folderName: string | null;
  subfolderSegments: string[];
  url: string;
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
  status: 'new' | 'modified' | 'exists' | 'skipped_media' | 'locked' | 'ally_pending';
  willGenerateAllyPdf: boolean;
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
  authUrl?: string;
  errorMessage?: string;
  scanPreview?: ScanPreviewItem[];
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

// --- Typed Messaging & SW RPC Protocol ---

export type SwRpcRequest =
  | { type: 'RPC_GET_CONFIG' }
  | { type: 'RPC_SAVE_COURSES'; courses: DiscoveredCourse[] }
  | {
      type: 'RPC_SAVE_COURSE_PREFERENCES';
      /** Partial map allowed: only listed courses are updated; each entry is shallow-merged per courseId. */
      coursePreferences: Record<number, Partial<CoursePreference>>;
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
  | { type: 'RPC_GOOGLE_GET_TOKEN'; interactive: boolean }
  | { type: 'RPC_GOOGLE_INVALIDATE_TOKEN'; token: string }
  | { type: 'RPC_NOTIFY_AUTH_REQUIRED'; reason: AuthRequiredReason; url: string; runId?: string }
  | { type: 'RPC_NOTIFY_FSAA_PERMISSION_REQUIRED'; runId?: string }
  | { type: 'RPC_NOTIFY_DRIVE_QUOTA_FULL'; runId?: string }
  | { type: 'RPC_NOTIFY_DRIVE_AUTH_EXPIRED'; runId?: string }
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
  | { type: 'UI_SET_COURSE_PREF'; courseId: number; pref: Partial<CoursePreference> }
  /** Bulk variant: shallow-merges each entry per courseId; courses not listed are untouched. */
  | { type: 'UI_SET_COURSE_PREFS'; prefs: Record<number, Partial<CoursePreference>> }
  | { type: 'UI_OPEN_RECOVERY_TAB'; action: 'regrant-fsaa' | 'moodle-login' }
  | { type: 'UI_GOOGLE_CONNECT' }
  | { type: 'UI_GOOGLE_DISCONNECT' }
  | { type: 'UI_GOOGLE_CREATE_DEFAULT_FOLDER' }
  | { type: 'UI_GOOGLE_OPEN_PICKER' }
  | { type: 'UI_RESET_ALL_DATA' };
