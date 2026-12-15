import {
  ALARM_DAILY_SYNC,
  ALARM_OFFLINE_RETRY,
  ALARM_WAKE_STABILIZE,
  DRIVE_FOLDER_ID_RE,
  GOOGLE_MANAGED_CONFIG_KEYS,
  INITIAL_PROGRESS,
  MOODLE_COURSES_URL,
  MOODLE_ORIGIN,
  OFFSCREEN_IDLE_CLOSE_MS,
  STORAGE_KEYS,
} from '../shared/constants';
import { reconcileEndedCoursePreferences } from '../core/courseDiscovery';
import {
  isAllowedMoodleOrStorageHost,
  isLoginUrl,
  isMoodleActionRequiredUrl,
} from '../core/sessionDetector';
import {
  applyGoogleConfigPatch,
  isCourseEnabledByConfig,
  mergeCoursePreference,
  migrateConfig,
  resolveFormatPatch,
  stripManagedGoogleDefaultsForStorage,
} from '../shared/configMigration';
import {
  clearAllDbStores,
  clearDestinationSyncCache,
  clearDriveCacheStore,
  findJournalEntryByPath,
  getDriveCacheEntry,
  migrateLegacyJournalToDestination,
} from '../shared/db';
import {
  appendGoogleAuthUser,
  computeDestinationKey,
  isDestinationConfigured,
  mergeDailySummaries,
  normalizeCourseFileRefs,
} from '../shared/destinationKey';
import { KEEPALIVE_PORT_NAME } from '../shared/messaging';
import type {
  CoursePreference,
  CoursePreferencePatch,
  FileFormatMode,
  MoodleBridgeEnsureResponse,
  MoodleRedirectResolveResponse,
  OffscreenCommand,
  OffscreenStartResponse,
  OffscreenSyncActiveResponse,
  PendingDownloadRecord,
  PersistedDailySummary,
  SwRpcRequest,
  SyncConfig,
  SyncProgressState,
  SyncStatusCode,
  UiOpenFileResponse,
  UiToSwMessage,
  UiTriggerResponse,
} from '../shared/types';
import {
  buildDownloadsFilename,
  normalizePathForCompare,
  safeRootSubfolder,
} from '../storage/downloadsAdapter';
import {
  disconnectAndRevokeGoogleAuth,
  fetchConnectedGoogleUser,
  getGoogleAccessToken,
  invalidateGoogleAccessToken,
} from '../storage/googleAuth';
import { createDefaultDriveRootFolder } from '../storage/googleDriveAdapter';
import {
  buildHostedPickerUrl,
  createPickerSessionNonce,
  handleExternalPickerMessage,
  loadSessionPickerNonces,
  saveSessionPickerNonces,
} from './externalBridge';
import {
  computeNextAutoAlarmTimestamp,
  computeNextDailyAlarmTimestamp,
  computeNextOnceDailyAlarmTimestamp,
  generateScheduleJitterMinutes,
  getAcademicDayKey,
  getNextOfflineRetryDelayMinutes,
  isAutoCooldownElapsed,
  isMissedTodaysSchedule,
  isOnceDailyDue,
  isWakeFromSleepAlarm,
} from './scheduler';

const OFFSCREEN_DOCUMENT_PATH = 'offscreen/offscreen.html';
const NOTIF_AUTH_ID = 'coursesync-auth-required';
const NOTIF_FSAA_ID = 'coursesync-fsaa-permission';
const NOTIF_FOLDER_SELECT_ID = 'coursesync-folder-selection';
const NOTIF_QUOTA_ID = 'coursesync-drive-quota';
const NOTIF_DRIVE_AUTH_ID = 'coursesync-drive-auth';
const NOTIF_DISK_FULL_ID = 'coursesync-disk-full';
const NOTIF_COMPLETE_ID = 'coursesync-sync-complete';

type BlockingNotifCategory =
  | 'auth'
  | 'fsaa_permission'
  | 'folder_selection'
  | 'drive_auth'
  | 'drive_quota'
  | 'disk_full';

/** Session key holding recently finished offscreen run ids (late progress from these is dropped). */
const FINISHED_RUN_IDS_KEY = 'coursesync_finished_run_ids_v1';
const MAX_FINISHED_RUN_IDS = 20;
const EARLY_COMPLETION_TTL_MS = 60_000;

export const SYNC_ALREADY_RUNNING_ERROR = 'A sync is already running.';
export const DEST_CHANGE_WHILE_SYNCING_ERROR =
  'Cannot change the destination while a sync is running. Cancel the sync (or wait for it to finish) and try again.';

let creatingOffscreen: Promise<void> | null = null;
let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;
/** Bumped on every offscreen dispatch; the idle-close timer re-checks it right before closing. */
let dispatchGeneration = 0;
/** Number of RPC_DOWNLOAD_BLOB requests queued or running. */
let inFlightDownloadRpcs = 0;
/** Ref-counted downloads shelf suppression across DownloadsAdapter and S3 redirect URL resolution. */
let adapterSuppressDownloadsUi: boolean | null = null;
let activeRedirectResolves = 0;
let redirectResolveQueue: Promise<unknown> = Promise.resolve();

interface RedirectResolveEntry {
  url: string;
  downloadId: number | null;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (res: MoodleRedirectResolveResponse) => void;
}
const redirectResolversById = new Map<number, RedirectResolveEntry>();
const redirectResolversByUrl = new Map<string, RedirectResolveEntry[]>();
const resolvingDownloadIds = new Set<number>();

// Promise-based serializer queues preventing RMW races on config, progress, and pendingDownloads
let configQueue: Promise<unknown> = Promise.resolve();
let progressQueue: Promise<unknown> = Promise.resolve();
let pendingDownloadsQueue: Promise<unknown> = Promise.resolve();

// In-memory fast-path map for tiny local blob downloads that fire onChanged before storage write finishes
// Only recorded while an RPC_DOWNLOAD_BLOB is in flight, and entries expire after 60s so unrelated
// browser downloads can't grow the map forever.
const earlyCompletedDownloads = new Map<
  number,
  { state: 'complete' | 'interrupted'; error?: string; at: number }
>();

function pruneEarlyCompletedDownloads(now = Date.now()): void {
  for (const [id, entry] of earlyCompletedDownloads) {
    if (now - entry.at > EARLY_COMPLETION_TTL_MS) earlyCompletedDownloads.delete(id);
  }
}

function isActiveStatus(status: SyncStatusCode): boolean {
  return status === 'running';
}

function hasEnabledCourse(config: SyncConfig): boolean {
  return (config.discoveredCourses ?? []).some((c) => isCourseEnabledByConfig(c, config));
}

function canRunBackgroundSync(config: SyncConfig): boolean {
  return Boolean(config.courseSelectionConfirmed) && hasEnabledCourse(config);
}

/**
 * Merges per-course preference updates into the stored map. Courses not listed in `updates` are
 * untouched, so a partial map (or a stale engine snapshot) can't drop other edits. Within a course,
 * `undefined` keys are ignored and `sectionFolderNames` is merged per section.
 *
 * IMPORTANT: Never injects `enabled` when `update.enabled === undefined`, so engine-side pin writes
 * (`sectionFolderNames` / `assignedFolderName`) keep following `course.isInProgress` across academic years.
 */
export function mergeCoursePreferences(
  current: Record<number, CoursePreference>,
  updates: Record<number, CoursePreferencePatch>,
  _defaultEnabled?: (courseId: number) => boolean
): Record<number, CoursePreference> {
  const next: Record<number, CoursePreference> = { ...current };
  for (const [key, update] of Object.entries(updates)) {
    const courseId = Number(key);
    if (!Number.isFinite(courseId) || !update || typeof update !== 'object') continue;
    const base: CoursePreference = next[courseId] ?? { courseId };
    next[courseId] = mergeCoursePreference({ ...base, courseId }, update);
  }
  return next;
}

function stripFolderPins(
  prefs: Record<number, CoursePreference>
): Record<number, CoursePreference> {
  const out: Record<number, CoursePreference> = {};
  for (const [k, pref] of Object.entries(prefs)) {
    if (!pref) continue;
    const {
      sectionFolderNames: _dropSec,
      pinnedSmartRoot: _dropRoot,
      ...rest
    } = pref;
    out[Number(k)] = rest;
  }
  return out;
}

/**
 * When `courseSelectionConfirmed` transitions from `false` -> `true` outside the full wizard
 * (e.g. toggling a single course in Settings -> Courses or running Sync Now directly), preserve
 * the unconfirmed Support Hub exclusions (`enabled: false`) so Support Hubs don't silently flip on.
 */
function materializeUnconfirmedExclusions(
  current: SyncConfig,
  nextPrefs: Record<number, CoursePreference>,
  explicitlyToggledIds?: ReadonlySet<number>
): Record<number, CoursePreference> {
  if (current.courseSelectionConfirmed) return nextPrefs;
  let cloned: Record<number, CoursePreference> | null = null;
  for (const course of current.discoveredCourses ?? []) {
    if (!course.isInProgress) continue;
    if (explicitlyToggledIds?.has(course.id)) continue;
    const existing = nextPrefs[course.id];
    if (typeof existing?.enabled === 'boolean') continue;
    if (!isCourseEnabledByConfig(course, current)) {
      cloned ??= { ...nextPrefs };
      cloned[course.id] = { ...(existing ?? { courseId: course.id }), courseId: course.id, enabled: false };
    }
  }
  return cloned ?? nextPrefs;
}

/**
 * Completion notification text. In `pdf_unified` mode an Ally PDF replaces its original and is
 * already counted as a new/updated file, so it is not listed again. In `keep_both` it is an extra
 * file next to the original, so it is mentioned separately.
 */
export function buildCompletionMessage(
  result: { newFilesCount: number; updatedFilesCount: number; allyPdfsCount: number },
  mode: FileFormatMode
): string {
  const parts: string[] = [];
  if (result.newFilesCount > 0) parts.push(`${result.newFilesCount} new`);
  if (result.updatedFilesCount > 0) parts.push(`${result.updatedFilesCount} updated`);
  const total = result.newFilesCount + result.updatedFilesCount;
  if (total === 0 && mode === 'keep_both' && result.allyPdfsCount > 0) {
    return `Synced ${result.allyPdfsCount} Ally ${result.allyPdfsCount === 1 ? 'PDF' : 'PDFs'}.`;
  }
  let msg = parts.length ? `Synced ${parts.join(' and ')} ${total === 1 ? 'file' : 'files'}` : 'Sync complete';
  if (mode === 'keep_both' && result.allyPdfsCount > 0) {
    msg += `, plus ${result.allyPdfsCount} Ally ${result.allyPdfsCount === 1 ? 'PDF' : 'PDFs'}`;
  }
  return `${msg}.`;
}

function enqueue<T>(queueRef: 'config' | 'progress' | 'downloads', fn: () => Promise<T>): Promise<T> {
  const prev =
    queueRef === 'config'
      ? configQueue
      : queueRef === 'progress'
        ? progressQueue
        : pendingDownloadsQueue;
  const next = prev.catch(() => {}).then(fn);
  if (queueRef === 'config') configQueue = next;
  else if (queueRef === 'progress') progressQueue = next;
  else pendingDownloadsQueue = next;
  return next;
}

interface CacheClearWatermark {
  at: number;
  maxDownloadId?: number;
}

async function loadCacheClearedForDest(destKey: string): Promise<CacheClearWatermark | null> {
  try {
    const res = await chrome.storage.local.get(STORAGE_KEYS.CACHE_CLEARED_AT_BY_DEST);
    const raw = res[STORAGE_KEYS.CACHE_CLEARED_AT_BY_DEST] as
      | Record<string, number | CacheClearWatermark>
      | undefined;
    const entry = raw?.[destKey];
    if (typeof entry === 'number' && Number.isFinite(entry) && entry > 0) {
      return { at: entry };
    }
    if (entry && typeof entry === 'object' && typeof entry.at === 'number' && entry.at > 0) {
      return entry;
    }
    return null;
  } catch {
    return null;
  }
}

function isDownloadBeforeClearWatermark(
  item: chrome.downloads.DownloadItem,
  watermark: CacheClearWatermark | null
): boolean {
  if (!watermark) return false;
  if (typeof watermark.maxDownloadId === 'number' && item.id <= watermark.maxDownloadId) {
    return true;
  }
  if (typeof item.startTime === 'string' && item.startTime) {
    const parsed = Date.parse(item.startTime);
    if (Number.isFinite(parsed) && parsed < watermark.at) {
      return true;
    }
  }
  return false;
}

async function loadConfig(): Promise<SyncConfig> {
  const res = await chrome.storage.local.get(STORAGE_KEYS.CONFIG);
  const saved = res[STORAGE_KEYS.CONFIG] as Partial<SyncConfig> | undefined;
  return migrateConfig(saved);
}

async function persistConfig(next: SyncConfig): Promise<void> {
  await chrome.storage.local.set({
    [STORAGE_KEYS.CONFIG]: stripManagedGoogleDefaultsForStorage(next),
  });
}

async function saveConfig(patch: Partial<SyncConfig>): Promise<SyncConfig> {
  return enqueue('config', async () => {
    const current = await loadConfig();
    const jitter =
      patch.scheduleJitterMinutes ??
      current.scheduleJitterMinutes ??
      generateScheduleJitterMinutes(); // Persisted per-install 0-10 min jitter
    // `fileFormatMode` is the source of truth (invalid values ignored); a legacy patch that only flips
    // the Ally flags is translated. The flags are always re-derived so they never contradict the mode.
    const formatPatch = resolveFormatPatch(current, patch);
    // Build-managed Google keys/URLs only persist explicit non-default user overrides.
    const googlePatch = applyGoogleConfigPatch(current, patch);
    const courseSelectionConfirmed =
      typeof patch.courseSelectionConfirmed === 'boolean'
        ? patch.courseSelectionConfirmed
        : patch.coursePreferences && Object.keys(patch.coursePreferences).length > 0
          ? true
          : current.courseSelectionConfirmed;
    const basePrefs = patch.coursePreferences ?? current.coursePreferences ?? {};
    const reconciledPrefs =
      courseSelectionConfirmed && !current.courseSelectionConfirmed
        ? materializeUnconfirmedExclusions(current, basePrefs)
        : basePrefs;
    const next: SyncConfig = {
      ...current,
      ...patch,
      ...googlePatch,
      ...formatPatch,
      coursePreferences: reconciledPrefs,
      courseSelectionConfirmed,
      onboardingSelectedCourseIds: courseSelectionConfirmed
        ? undefined
        : patch.onboardingSelectedCourseIds !== undefined
          ? patch.onboardingSelectedCourseIds
          : current.onboardingSelectedCourseIds,
      scheduleJitterMinutes: jitter,
      schemaVersion: 2,
    };

    const modeChanged = next.destinationMode !== current.destinationMode;
    const destChanged =
      modeChanged ||
      (next.destinationMode === 'downloads' && next.downloadsSubfolder !== current.downloadsSubfolder) ||
      (next.destinationMode === 'local_fsaa' &&
        (next.fsaaFolderName !== current.fsaaFolderName ||
          (next.fsaaFolderToken ?? null) !== (current.fsaaFolderToken ?? null))) ||
      (next.destinationMode === 'google_drive' && next.googleDriveFolderId !== current.googleDriveFolderId);

    if (destChanged) {
      // Changing destinations under a running engine corrupts its active write stream: reject instead.
      await assertNoActiveSync(DEST_CHANGE_WHILE_SYNCING_ERROR);
      // Preserve existing v0.2.4 unscoped journal entries & lastSuccessAt under the PREVIOUS
      // destination BEFORE switching so returning to the old destination experiences zero re-downloads.
      if (isDestinationConfigured(current)) {
        const prevDestKey = computeDestinationKey(current);
        await migrateLegacyJournalToDestination(prevDestKey).catch(() => 0);
        await backfillLastSuccessForDest(prevDestKey).catch(() => {});
      }
      next.coursePreferences = stripFolderPins(next.coursePreferences ?? {});
      // Journals are now isolated per destinationKey — NEVER wipe them on destination switches!
      // Only clear the Google Drive ID cache if the Drive root folder itself changed.
      if (next.googleDriveFolderId !== current.googleDriveFolderId) {
        await clearDriveCacheStore().catch(() => {});
      }
      // Reset transient progress & same-day summary BEFORE persistConfig fires storage.onChanged
      // so Popup/Options listeners never observe stale previous-destination summaries.
      await resetProgressForDestinationSwitch(computeDestinationKey(next));
      await clearBlockingNotifEpisodes([
        'fsaa_permission',
        'folder_selection',
        'drive_auth',
        'drive_quota',
        'disk_full',
      ]);
    }

    await persistConfig(next);

    const scheduleChanged =
      next.scheduleEnabled !== current.scheduleEnabled ||
      next.scheduleMode !== current.scheduleMode ||
      next.autoCooldownHours !== current.autoCooldownHours ||
      next.dailyTime !== current.dailyTime ||
      next.scheduleJitterMinutes !== current.scheduleJitterMinutes;
    if (scheduleChanged) {
      await ensureDailyAlarm(next);
    }
    return next;
  });
}

/** Saves a refreshed course catalog and auto-unchecks stale `enabled: true` pins on newly ended courses. */
async function saveDiscoveredCourses(courses: SyncConfig['discoveredCourses']): Promise<SyncConfig> {
  return enqueue('config', async () => {
    const current = await loadConfig();
    const nextPrefs = reconcileEndedCoursePreferences(
      current.discoveredCourses ?? [],
      courses,
      current.coursePreferences ?? {}
    );
    const next: SyncConfig = {
      ...current,
      discoveredCourses: courses,
      coursePreferences: nextPrefs,
      lastCourseDiscoveryAt: Date.now(),
      schemaVersion: 2,
    };
    await persistConfig(next);
    return next;
  });
}

/** Applies per-course preference updates inside the config write queue. */
async function saveCoursePreferences(
  updates: Record<number, CoursePreferencePatch>,
  opts: { confirmSelection?: boolean } = {}
): Promise<SyncConfig> {
  return enqueue('config', async () => {
    const current = await loadConfig();
    const inProgress = new Map(current.discoveredCourses.map((c) => [c.id, c.isInProgress]));
    const mergedPrefs = mergeCoursePreferences(
      current.coursePreferences ?? {},
      updates,
      (id) => inProgress.get(id) ?? false
    );
    const nextConfirmed = opts.confirmSelection ? true : current.courseSelectionConfirmed;
    const explicitlyToggledIds = new Set<number>(
      Object.entries(updates)
        .filter(([, patch]) => Boolean(patch && typeof patch === 'object' && 'enabled' in patch))
        .map(([id]) => Number(id))
        .filter((id) => Number.isFinite(id))
    );
    const nextPrefs =
      nextConfirmed && !current.courseSelectionConfirmed
        ? materializeUnconfirmedExclusions(current, mergedPrefs, explicitlyToggledIds)
        : mergedPrefs;
    const next: SyncConfig = {
      ...current,
      coursePreferences: nextPrefs,
      courseSelectionConfirmed: nextConfirmed,
      onboardingSelectedCourseIds: nextConfirmed ? undefined : current.onboardingSelectedCourseIds,
      schemaVersion: 2,
    };
    await persistConfig(next);
    return next;
  });
}

/** Throws `message` if a sync/scan is genuinely running (stale `running` states are healed first). */
async function assertNoActiveSync(message: string): Promise<void> {
  const progress = await loadProgress();
  if (!isActiveStatus(progress.status)) return;
  const healed = await healStuckProgressIfOffscreenGone();
  if (isActiveStatus(healed.status)) {
    throw new Error(message);
  }
}

async function loadFinishedRunIds(): Promise<string[]> {
  const res = await chrome.storage.session.get(FINISHED_RUN_IDS_KEY);
  const ids = res[FINISHED_RUN_IDS_KEY];
  return Array.isArray(ids) ? (ids as string[]) : [];
}

async function markRunFinished(runId: string): Promise<void> {
  const ids = await loadFinishedRunIds();
  if (ids.includes(runId)) return;
  const next = [...ids, runId].slice(-MAX_FINISHED_RUN_IDS);
  await chrome.storage.session.set({ [FINISHED_RUN_IDS_KEY]: next });
}

async function loadDailySummary(): Promise<PersistedDailySummary | null> {
  const res = await chrome.storage.local.get(STORAGE_KEYS.DAILY_SUMMARY);
  const saved = res[STORAGE_KEYS.DAILY_SUMMARY] as PersistedDailySummary | undefined;
  return saved && typeof saved === 'object' && typeof saved.dayKey === 'string' ? saved : null;
}

async function loadLastSuccessByDest(): Promise<Record<string, number>> {
  const res = await chrome.storage.local.get(STORAGE_KEYS.LAST_SUCCESS_BY_DEST);
  const raw = res[STORAGE_KEYS.LAST_SUCCESS_BY_DEST];
  return raw && typeof raw === 'object' ? (raw as Record<string, number>) : {};
}

async function saveLastSuccessForDest(destKey: string, ts: number): Promise<void> {
  const prev = await loadLastSuccessByDest();
  await chrome.storage.local.set({
    [STORAGE_KEYS.LAST_SUCCESS_AT]: ts,
    [STORAGE_KEYS.LAST_SUCCESS_BY_DEST]: { ...prev, [destKey]: ts },
  });
}

async function backfillLastSuccessForDest(destKey: string): Promise<void> {
  const res = await chrome.storage.local.get([
    STORAGE_KEYS.LAST_SUCCESS_AT,
    STORAGE_KEYS.LAST_SUCCESS_BY_DEST,
  ]);
  const lastAt = res[STORAGE_KEYS.LAST_SUCCESS_AT];
  const byDest =
    res[STORAGE_KEYS.LAST_SUCCESS_BY_DEST] && typeof res[STORAGE_KEYS.LAST_SUCCESS_BY_DEST] === 'object'
      ? (res[STORAGE_KEYS.LAST_SUCCESS_BY_DEST] as Record<string, number>)
      : {};
  if (
    typeof lastAt === 'number' &&
    Number.isFinite(lastAt) &&
    lastAt > 0 &&
    typeof byDest[destKey] !== 'number'
  ) {
    await chrome.storage.local.set({
      [STORAGE_KEYS.LAST_SUCCESS_BY_DEST]: { ...byDest, [destKey]: lastAt },
    });
  }
}

async function attachSameDaySummaryIfMatching(
  base: Partial<SyncProgressState>,
  destKey: string
): Promise<Partial<SyncProgressState>> {
  const daily = await loadDailySummary();
  if (
    !daily ||
    daily.dayKey !== getAcademicDayKey() ||
    daily.destinationKey !== destKey ||
    daily.courseSummaries.length === 0
  ) {
    return base;
  }
  return {
    ...base,
    newFilesCount: daily.newFilesCount,
    updatedFilesCount: daily.updatedFilesCount,
    allyPdfsCount: daily.allyPdfsCount,
    courseSummaries: daily.courseSummaries,
    recentFiles: daily.recentFiles,
    lastSuccessAt: base.lastSuccessAt ?? daily.lastSuccessAt,
  };
}

async function resetProgressForDestinationSwitch(nextDestKey: string): Promise<SyncProgressState> {
  return enqueue('progress', async () => {
    const byDest = await loadLastSuccessByDest();
    const prevDestSuccess =
      typeof byDest[nextDestKey] === 'number' && Number.isFinite(byDest[nextDestKey])
        ? byDest[nextDestKey]
        : null;
    const reset: SyncProgressState = {
      ...INITIAL_PROGRESS,
      lastSuccessAt: prevDestSuccess,
    };
    await chrome.storage.session.set({ [STORAGE_KEYS.PROGRESS]: reset });
    await chrome.storage.local.remove(STORAGE_KEYS.DAILY_SUMMARY).catch(() => {});
    if (prevDestSuccess !== null) {
      await chrome.storage.local.set({ [STORAGE_KEYS.LAST_SUCCESS_AT]: prevDestSuccess }).catch(() => {});
    } else {
      await chrome.storage.local.remove(STORAGE_KEYS.LAST_SUCCESS_AT).catch(() => {});
    }
    await updateActionBadge(reset);
    return reset;
  });
}

async function loadProgress(): Promise<SyncProgressState> {
  const [sess, local] = await Promise.all([
    chrome.storage.session.get(STORAGE_KEYS.PROGRESS),
    chrome.storage.local.get([
      STORAGE_KEYS.LAST_SUCCESS_AT,
      STORAGE_KEYS.DAILY_SUMMARY,
      STORAGE_KEYS.CONFIG,
    ]),
  ]);
  const saved = sess[STORAGE_KEYS.PROGRESS] as Partial<SyncProgressState> | undefined;
  const lastSuccessAt = (local[STORAGE_KEYS.LAST_SUCCESS_AT] as number | undefined) ?? null;
  const daily = local[STORAGE_KEYS.DAILY_SUMMARY] as PersistedDailySummary | undefined;
  const cfg = migrateConfig(local[STORAGE_KEYS.CONFIG] as Partial<SyncConfig> | undefined);
  const todayKey = getAcademicDayKey();
  const currentDestKey = computeDestinationKey(cfg);
  const dailyMatchesToday =
    Boolean(daily) &&
    daily!.dayKey === todayKey &&
    daily!.destinationKey === currentDestKey;

  if (!saved) {
    if (dailyMatchesToday && daily) {
      return {
        ...INITIAL_PROGRESS,
        status: 'up_to_date',
        mode: 'sync',
        finishedAt: daily.updatedAt,
        lastSuccessAt: daily.lastSuccessAt ?? lastSuccessAt,
        newFilesCount: daily.newFilesCount,
        updatedFilesCount: daily.updatedFilesCount,
        allyPdfsCount: daily.allyPdfsCount,
        courseSummaries: daily.courseSummaries,
        recentFiles: daily.recentFiles,
      };
    }
    return {
      ...INITIAL_PROGRESS,
      lastSuccessAt,
    };
  }

  const merged: SyncProgressState = {
    ...INITIAL_PROGRESS,
    ...saved,
    lastSuccessAt: saved.lastSuccessAt ?? lastSuccessAt,
  };

  if (
    (merged.status === 'up_to_date' || merged.status === 'partial_error' || merged.status === 'idle') &&
    merged.finishedAt !== null &&
    getAcademicDayKey(new Date(merged.finishedAt)) !== todayKey &&
    !dailyMatchesToday
  ) {
    return {
      ...merged,
      newFilesCount: 0,
      updatedFilesCount: 0,
      allyPdfsCount: 0,
      courseSummaries: [],
      recentFiles: [],
    };
  }

  if (
    merged.status === 'idle' &&
    (!merged.courseSummaries || merged.courseSummaries.length === 0) &&
    dailyMatchesToday &&
    daily &&
    daily.courseSummaries.length > 0
  ) {
    return {
      ...merged,
      newFilesCount: daily.newFilesCount,
      updatedFilesCount: daily.updatedFilesCount,
      allyPdfsCount: daily.allyPdfsCount,
      courseSummaries: daily.courseSummaries,
      recentFiles: daily.recentFiles,
      lastSuccessAt: merged.lastSuccessAt ?? daily.lastSuccessAt,
    };
  }

  return merged;
}

async function saveProgress(
  patch: Partial<SyncProgressState>,
  isTerminal = false,
  runId?: string | null
): Promise<SyncProgressState> {
  return (await saveProgressGuarded(patch, isTerminal, runId)).progress;
}

/**
 * Writes progress unless it comes from a run that already finished (or from a different run while
 * another one is active). `accepted` is false when the update was dropped.
 */
async function saveProgressGuarded(
  patch: Partial<SyncProgressState>,
  isTerminal = false,
  runId?: string | null,
  badgeOverride?: SyncProgressState,
  dailySummaryToPersist?: PersistedDailySummary | null
): Promise<{ progress: SyncProgressState; accepted: boolean }> {
  return enqueue('progress', async () => {
    const current = await loadProgress();

    if (runId) {
      const finished = await loadFinishedRunIds();
      if (finished.includes(runId)) {
        return { progress: current, accepted: false };
      }
      if (
        !isTerminal &&
        current.runId &&
        current.runId !== runId &&
        isActiveStatus(current.status)
      ) {
        return { progress: current, accepted: false };
      }
    }

    // Drop late fire-and-forget `running` heartbeats arriving after a terminal state
    // (only for the same or untagged run; a genuinely new runId after a terminal state is always valid).
    if (
      !isTerminal &&
      patch.status === 'running' &&
      current.finishedAt !== null &&
      (!runId || !current.runId || runId === current.runId) &&
      patch.startedAt !== undefined &&
      patch.startedAt !== null &&
      current.startedAt !== null &&
      patch.startedAt <= current.startedAt
    ) {
      return { progress: current, accepted: false };
    }

    // NEVER overwrite a valid lastSuccessAt with null (protects "Last sync" on Cancel/Error)
    const preservedLastSuccessAt =
      patch.lastSuccessAt !== undefined && patch.lastSuccessAt !== null
        ? patch.lastSuccessAt
        : current.lastSuccessAt;

    // When a brand-new active run starts, explicitly reset stale terminal fields to null/empty so
    // previous error messages, auth URLs, or summaries never bleed across runs.
    const isNewRunStart =
      !isTerminal &&
      patch.status !== undefined &&
      isActiveStatus(patch.status) &&
      (!isActiveStatus(current.status) || Boolean(runId && current.runId && runId !== current.runId));

    const next: SyncProgressState = {
      ...current,
      ...(isNewRunStart
        ? {
            errorMessage: null,
            authUrl: null,
            courseSummaries: [],
            finishedAt: null,
          }
        : {}),
      ...patch,
      lastSuccessAt: preservedLastSuccessAt,
      runId: runId ?? current.runId ?? null,
    };
    await chrome.storage.session.set({ [STORAGE_KEYS.PROGRESS]: next });
    if (isTerminal && runId) {
      await markRunFinished(runId);
    }
    if (dailySummaryToPersist) {
      const activeCfg = await loadConfig();
      if (computeDestinationKey(activeCfg) === dailySummaryToPersist.destinationKey) {
        await chrome.storage.local
          .set({ [STORAGE_KEYS.DAILY_SUMMARY]: dailySummaryToPersist })
          .catch(() => {});
      }
    }
    if (next.lastSuccessAt && next.lastSuccessAt !== current.lastSuccessAt) {
      await chrome.storage.local.set({ [STORAGE_KEYS.LAST_SUCCESS_AT]: next.lastSuccessAt });
    }
    await updateActionBadge(badgeOverride ?? next);
    return { progress: next, accepted: true };
  });
}

async function recordScheduledAttempt(nowMs = Date.now()): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.LAST_SCHEDULED_ATTEMPT_AT]: nowMs }).catch(() => {});
}

async function loadLastScheduledAttemptAt(): Promise<number | null> {
  const res = await chrome.storage.local.get(STORAGE_KEYS.LAST_SCHEDULED_ATTEMPT_AT);
  const ts = res[STORAGE_KEYS.LAST_SCHEDULED_ATTEMPT_AT];
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : null;
}

/**
 * Once-per-episode notification gate for blocking errors (auth, folder, Drive, disk full).
 * Fires once when a new incident begins, then stays silent across holidays/graduation until
 * a successful sync or recovery action clears the episode.
 */
async function shouldNotifyBlockingEpisode(category: BlockingNotifCategory): Promise<boolean> {
  const res = await chrome.storage.local.get(STORAGE_KEYS.NOTIF_EPISODE_STATE);
  const state = (res[STORAGE_KEYS.NOTIF_EPISODE_STATE] as Record<string, number> | undefined) ?? {};
  if (typeof state[category] === 'number' && state[category] > 0) {
    return false;
  }
  await chrome.storage.local.set({
    [STORAGE_KEYS.NOTIF_EPISODE_STATE]: { ...state, [category]: Date.now() },
  });
  return true;
}

async function clearBlockingNotifEpisodes(categories?: readonly BlockingNotifCategory[]): Promise<void> {
  if (!categories) {
    await chrome.storage.local.remove(STORAGE_KEYS.NOTIF_EPISODE_STATE).catch(() => {});
    await chrome.storage.local.remove(STORAGE_KEYS.LAST_AUTH_NOTIF_AT).catch(() => {});
    await chrome.storage.local.remove(STORAGE_KEYS.PENDING_AUTH_RESUME).catch(() => {});
    return;
  }
  const res = await chrome.storage.local.get(STORAGE_KEYS.NOTIF_EPISODE_STATE);
  const prev = (res[STORAGE_KEYS.NOTIF_EPISODE_STATE] as Record<string, number> | undefined) ?? {};
  const next = { ...prev };
  let changed = false;
  for (const cat of categories) {
    if (cat in next) {
      delete next[cat];
      changed = true;
    }
  }
  if (changed) {
    await chrome.storage.local.set({ [STORAGE_KEYS.NOTIF_EPISODE_STATE]: next }).catch(() => {});
  }
  if (categories.includes('auth')) {
    await chrome.storage.local.remove(STORAGE_KEYS.LAST_AUTH_NOTIF_AT).catch(() => {});
    await chrome.storage.local.remove(STORAGE_KEYS.PENDING_AUTH_RESUME).catch(() => {});
  }
}

async function getPendingDownloads(): Promise<Record<string, PendingDownloadRecord>> {
  const res = await chrome.storage.session.get(STORAGE_KEYS.PENDING_DOWNLOADS);
  return (res[STORAGE_KEYS.PENDING_DOWNLOADS] as Record<string, PendingDownloadRecord> | undefined) ?? {};
}

async function setPendingDownloads(map: Record<string, PendingDownloadRecord>): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEYS.PENDING_DOWNLOADS]: map });
}

async function updateActionBadge(progress: SyncProgressState): Promise<void> {
  try {
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: '#FFFFFF' });
    }
    if (progress.status === 'running') {
      await chrome.action.setBadgeText({ text: '...' });
      await chrome.action.setBadgeBackgroundColor({ color: '#2563EB' });
      const counter =
        progress.totalItems > 0 ? ` (${progress.completedItems}/${progress.totalItems})` : '';
      await chrome.action.setTitle?.({
        title: `CourseSync — ${progress.mode === 'discover' ? 'Refreshing courses on' : 'Syncing'} UCL Moodle${counter}`,
      });
    } else if (
      progress.status === 'needs_login' ||
      progress.status === 'needs_verification' ||
      progress.status === 'needs_action' ||
      progress.status === 'needs_folder_permission' ||
      progress.status === 'needs_folder_selection' ||
      progress.status === 'needs_google_auth' ||
      progress.status === 'drive_quota_full' ||
      progress.status === 'partial_error' ||
      progress.status === 'error'
    ) {
      await chrome.action.setBadgeText({ text: '!' });
      const badgeBg =
        progress.status === 'needs_login'
          ? '#D97706'
          : progress.status === 'needs_verification'
            ? '#4338CA'
            : '#DC2626';
      await chrome.action.setBadgeBackgroundColor({ color: badgeBg });
      const labelMap: Record<string, string> = {
        needs_login: 'UCL Moodle sign-in required',
        needs_verification: 'UCL Moodle verification required',
        needs_action: 'Moodle needs you to complete an action (policy/MFA) in the browser',
        needs_folder_permission: 'Local folder permission needed',
        needs_folder_selection: 'Destination folder needed',
        needs_google_auth: 'Google Drive reconnect needed',
        drive_quota_full: 'Google Drive storage full',
        partial_error: `Sync finished with ${progress.errorCount} item error(s)`,
        error: 'Sync error — click to inspect',
      };
      await chrome.action.setTitle?.({
        title: `CourseSync — ${labelMap[progress.status] ?? 'Action needed'}`,
      });
    } else if (
      progress.newFilesCount > 0 ||
      progress.updatedFilesCount > 0 ||
      progress.allyPdfsCount > 0
    ) {
      const primaryCount = progress.newFilesCount + progress.updatedFilesCount;
      const count = primaryCount > 0 ? primaryCount : progress.allyPdfsCount;
      await chrome.action.setBadgeText({ text: count > 99 ? '99+' : String(count) });
      await chrome.action.setBadgeBackgroundColor({ color: '#059669' });
      await chrome.action.setTitle?.({
        title: `CourseSync — Up to date (${count} new/updated file${count === 1 ? '' : 's'})`,
      });
    } else {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.action.setTitle?.({
        title:
          progress.status === 'up_to_date'
            ? 'CourseSync — All UCL Moodle materials up to date'
            : 'CourseSync for UCL Moodle (Unofficial)',
      });
    }
  } catch {
    // Ignore badge errors
  }
}

// --- Singleton Offscreen Document Lifecycle ---

async function hasOffscreenDocument(): Promise<boolean> {
  const url = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [url],
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (idleCloseTimer) {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }

  if (await hasOffscreenDocument()) return;

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: [chrome.offscreen.Reason.DOM_PARSER, chrome.offscreen.Reason.BLOBS],
      justification:
        'Parse UCL Moodle course HTML, compute streaming SHA-256 checksums, and spool/write course files without blocking the Service Worker.',
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.startsWith('Only a single offscreen document')) {
        throw err;
      }
    })
    .finally(() => {
      creatingOffscreen = null;
    });

  await creatingOffscreen;
}

function scheduleIdleOffscreenClose(): void {
  if (idleCloseTimer) clearTimeout(idleCloseTimer);
  const generationAtSchedule = dispatchGeneration;
  idleCloseTimer = setTimeout(async () => {
    idleCloseTimer = null;
    try {
      if (dispatchGeneration !== generationAtSchedule) return;
      const progress = await loadProgress();
      const pending = await getPendingDownloads();
      if (
        progress.status === 'running' ||
        Object.keys(pending).length > 0
      ) {
        return; // Never close while sync or chrome.downloads blob URLs are active
      }
      const exists = await hasOffscreenDocument();
      // Re-check right before closing: a UI_TRIGGER_SYNC dispatched during the awaits above must
      // not have its freshly started sync killed.
      if (exists && dispatchGeneration === generationAtSchedule) {
        await chrome.offscreen.closeDocument();
      }
    } catch {
      // Ignore
    }
  }, OFFSCREEN_IDLE_CLOSE_MS);
}

// --- Scheduling ---

async function ensureDailyAlarm(
  config: SyncConfig,
  lastCheckOverride?: number | null
): Promise<void> {
  if (!config.scheduleEnabled) {
    await chrome.alarms.clear(ALARM_DAILY_SYNC);
    return;
  }
  const now = new Date();
  let when: number;
  if (config.scheduleMode === 'once_daily') {
    let lastCheckAt = lastCheckOverride;
    if (lastCheckAt === undefined) {
      const [progress, lastAttemptedAt] = await Promise.all([
        loadProgress(),
        loadLastScheduledAttemptAt(),
      ]);
      lastCheckAt = Math.max(progress.lastSuccessAt ?? 0, lastAttemptedAt ?? 0) || null;
    }
    when = computeNextOnceDailyAlarmTimestamp(
      lastCheckAt,
      now,
      config.scheduleJitterMinutes ?? 0
    );
  } else if (config.scheduleMode === 'interval') {
    let lastCheckAt = lastCheckOverride;
    if (lastCheckAt === undefined) {
      const [progress, lastAttemptedAt] = await Promise.all([
        loadProgress(),
        loadLastScheduledAttemptAt(),
      ]);
      lastCheckAt = Math.max(progress.lastSuccessAt ?? 0, lastAttemptedAt ?? 0) || null;
    }
    when = computeNextAutoAlarmTimestamp(
      lastCheckAt,
      config.autoCooldownHours,
      now,
      config.scheduleJitterMinutes ?? 0
    );
  } else {
    when = computeNextDailyAlarmTimestamp(
      config.dailyTime,
      now,
      config.scheduleJitterMinutes ?? 0
    );
  }
  await chrome.alarms.create(ALARM_DAILY_SYNC, { when });
}

async function dispatchOffscreenCommand(cmd: OffscreenCommand): Promise<unknown> {
  dispatchGeneration++;
  if (idleCloseTimer) {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }
  if (cmd.type === 'OFFSCREEN_START_SYNC' || cmd.type === 'OFFSCREEN_DISCOVER_COURSES') {
    // Heal any stale running state from a crashed/reclaimed offscreen document AFTER bumping
    // dispatchGeneration (so a concurrent idle-close timer cannot close the offscreen doc).
    await healStuckProgressIfOffscreenGone();
  }
  await ensureOffscreenDocument();
  dispatchGeneration++;
  return chrome.runtime.sendMessage(cmd);
}

/** Maps the offscreen Web Lock decision to a UI-facing response. */
function toTriggerResponse(res: unknown): UiTriggerResponse {
  const r = res as Partial<OffscreenStartResponse> | undefined;
  if (r && r.ok === false) {
    return { ok: false, error: r.error ?? 'Failed to start sync.' };
  }
  if (r && r.acquired === false) {
    return { ok: false, alreadyRunning: true, error: SYNC_ALREADY_RUNNING_ERROR };
  }
  return { ok: true };
}

async function triggerSyncFromSw(
  mode: 'sync',
  opts: { courseIds?: number[]; forceVerify?: boolean } = {}
): Promise<UiTriggerResponse> {
  const res = await dispatchOffscreenCommand({
    type: 'OFFSCREEN_START_SYNC',
    mode,
    courseIds: opts.courseIds,
    forceVerify: opts.forceVerify,
  });
  return toTriggerResponse(res);
}

async function cancelAllPendingDownloads(): Promise<void> {
  await enqueue('downloads', async () => {
    const pending = await getPendingDownloads();
    for (const rec of Object.values(pending)) {
      await chrome.downloads.cancel(rec.downloadId).catch(() => {});
    }
    await setPendingDownloads({});
    earlyCompletedDownloads.clear();
  });
}

async function getAdapterSuppressDownloadsUi(): Promise<boolean> {
  if (adapterSuppressDownloadsUi !== null) return adapterSuppressDownloadsUi;
  try {
    const res = await chrome.storage.session.get(STORAGE_KEYS.DOWNLOADS_UI_SUPPRESSED);
    adapterSuppressDownloadsUi = Boolean(res[STORAGE_KEYS.DOWNLOADS_UI_SUPPRESSED]);
  } catch {
    adapterSuppressDownloadsUi = false;
  }
  return adapterSuppressDownloadsUi;
}

async function setAdapterSuppressDownloadsUi(suppressed: boolean): Promise<void> {
  adapterSuppressDownloadsUi = suppressed;
  try {
    if (suppressed) {
      await chrome.storage.session.set({ [STORAGE_KEYS.DOWNLOADS_UI_SUPPRESSED]: true });
    } else {
      await chrome.storage.session.remove(STORAGE_KEYS.DOWNLOADS_UI_SUPPRESSED);
    }
  } catch {
    // Ignore session storage errors
  }
}

async function applyDownloadsUiState(): Promise<void> {
  try {
    const suppressed = await getAdapterSuppressDownloadsUi();
    if (chrome.downloads?.setUiOptions) {
      await chrome.downloads.setUiOptions({
        enabled: !suppressed && activeRedirectResolves === 0,
      });
    }
  } catch {
    // Ignore on browsers without downloads.ui support
  }
}

async function forceRestoreDownloadsUi(): Promise<void> {
  activeRedirectResolves = 0;
  await setAdapterSuppressDownloadsUi(false);
  try {
    if (chrome.downloads?.setUiOptions) {
      await chrome.downloads.setUiOptions({ enabled: true });
    }
  } catch {
    // Ignore on browsers without downloads.ui support
  }
}

/**
 * Asks the offscreen document whether it holds the sync Web Lock. Returns null when unknown
 * (no answer / older offscreen build), in which case callers must not heal.
 */
async function queryOffscreenSyncActive(): Promise<boolean | null> {
  try {
    const res = (await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_QUERY_SYNC_ACTIVE',
    } satisfies OffscreenCommand)) as Partial<OffscreenSyncActiveResponse> | undefined;
    return typeof res?.active === 'boolean' ? res.active : null;
  } catch {
    return null;
  }
}

async function restoreDownloadsUiIfIdle(): Promise<void> {
  try {
    const progress = await loadProgress();
    if (progress.status !== 'running' && activeRedirectResolves === 0 && chrome.downloads?.setUiOptions) {
      await setAdapterSuppressDownloadsUi(false);
      await chrome.downloads.setUiOptions({ enabled: true });
    }
  } catch {
    // Ignore on browsers without downloads.ui support
  }
}

interface MoodleBridgePingResponse {
  ok: boolean;
  origin?: string;
  url?: string;
  title?: string;
  readyState?: string;
  hasSesskey?: boolean;
  mainBridgeReady?: boolean;
}

const MOODLE_BRIDGE_WAIT_MS = 20_000;
const MOODLE_BRIDGE_CHALLENGE_GRACE_MS = 8_000;
const MOODLE_BRIDGE_POLL_MS = 400;

function isCloudflareChallengeTitle(title?: string): boolean {
  if (!title) return false;
  return /just a moment|attention required|checking your browser|security check/i.test(title);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pingMoodleBridgeTab(tabId: number): Promise<MoodleBridgePingResponse | null> {
  try {
    const res = (await chrome.tabs.sendMessage(tabId, {
      type: 'MOODLE_BRIDGE_PING',
    })) as MoodleBridgePingResponse | undefined;
    return res && res.ok ? res : null;
  } catch {
    return null;
  }
}

async function releaseCreatedMoodleBridgeTab(tabId?: number): Promise<void> {
  try {
    const res = await chrome.storage.session.get(STORAGE_KEYS.BRIDGE_TAB_ID);
    const stored = res[STORAGE_KEYS.BRIDGE_TAB_ID];
    const storedId = typeof stored === 'number' ? stored : null;
    if (storedId === null) return;
    if (tabId !== undefined && tabId !== storedId) return;
    await chrome.storage.session.remove(STORAGE_KEYS.BRIDGE_TAB_ID).catch(() => {});
    if (chrome.tabs?.remove) {
      await chrome.tabs.remove(storedId).catch(() => {});
    }
  } catch {
    // Ignore if tab already closed or session storage unavailable
  }
}

async function ensureMoodleBridgeTab(bridgeId: string): Promise<MoodleBridgeEnsureResponse> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { ok: false, detail: 'Browser is offline — cannot reach UCL Moodle.' };
  }

  // 1. Prefer reusing an existing healthy UCL Moodle tab so we never open unnecessary tabs.
  if (chrome.tabs?.query) {
    try {
      const existing = await chrome.tabs.query({ url: 'https://moodle.ucl.ac.uk/*' });
      for (const tab of existing) {
        if (typeof tab.id !== 'number') continue;
        const ping = await pingMoodleBridgeTab(tab.id);
        if (!ping || !ping.url) continue;
        if (ping.mainBridgeReady === false) continue;
        if (!ping.hasSesskey) continue;
        if (isLoginUrl(ping.url) || isMoodleActionRequiredUrl(ping.url)) continue;
        if (isCloudflareChallengeTitle(ping.title)) continue;
        if (!ping.title && tab.status !== 'complete') continue;
        await chrome.tabs.sendMessage(tab.id, { type: 'MOODLE_BRIDGE_CONNECT', bridgeId });
        return { ok: true, tabId: tab.id, created: false };
      }
    } catch {
      // Fall through to creating a quiet background Moodle tab
    }
  }

  // 2. No ready Moodle tab open: create ONE quiet inactive Moodle tab so Chrome attaches the
  //    user's legitimate https://ucl.ac.uk CHIPS-partitioned cf_clearance cookie.
  await releaseCreatedMoodleBridgeTab();
  if (!chrome.tabs?.create) {
    return { ok: false, detail: 'Tabs API unavailable for Moodle bridge.' };
  }

  const created = await chrome.tabs.create({ url: MOODLE_COURSES_URL, active: false });
  const createdTabId = created?.id;
  if (typeof createdTabId !== 'number') {
    return { ok: false, detail: 'Failed to create temporary UCL Moodle tab.' };
  }
  await chrome.storage.session.set({ [STORAGE_KEYS.BRIDGE_TAB_ID]: createdTabId }).catch(() => {});

  const deadline = Date.now() + MOODLE_BRIDGE_WAIT_MS;
  let challengeFirstSeenAt: number | null = null;
  let offMoodleSeenAt: number | null = null;

  while (Date.now() < deadline) {
    let tabInfo: chrome.tabs.Tab | null = null;
    try {
      tabInfo = await chrome.tabs.get(createdTabId);
    } catch {
      await releaseCreatedMoodleBridgeTab(createdTabId);
      return { ok: false, detail: 'Temporary UCL Moodle tab was closed before sync could connect.' };
    }

    const ping = await pingMoodleBridgeTab(createdTabId);
    if (ping) {
      const pingUrl = ping.url || MOODLE_COURSES_URL;
      if (isLoginUrl(pingUrl)) {
        await releaseCreatedMoodleBridgeTab(createdTabId);
        return {
          ok: false,
          reason: 'needs_login',
          url: pingUrl,
          detail: 'UCL Moodle redirected to sign-in.',
        };
      }
      if (isMoodleActionRequiredUrl(pingUrl)) {
        await releaseCreatedMoodleBridgeTab(createdTabId);
        return {
          ok: false,
          reason: 'needs_action',
          url: pingUrl,
          detail: 'UCL Moodle requires a user action (policy or MFA).',
        };
      }
      if (isCloudflareChallengeTitle(ping.title)) {
        challengeFirstSeenAt ??= Date.now();
        if (Date.now() - challengeFirstSeenAt >= MOODLE_BRIDGE_CHALLENGE_GRACE_MS) {
          await releaseCreatedMoodleBridgeTab(createdTabId);
          return {
            ok: false,
            reason: 'needs_verification',
            url: pingUrl,
            detail: 'UCL Moodle security verification required.',
          };
        }
        await sleepMs(MOODLE_BRIDGE_POLL_MS);
        continue;
      }
      if (
        ping.mainBridgeReady === false ||
        ((!ping.title || !ping.hasSesskey) && tabInfo.status !== 'complete')
      ) {
        await sleepMs(MOODLE_BRIDGE_POLL_MS);
        continue;
      }

      try {
        await chrome.tabs.sendMessage(createdTabId, { type: 'MOODLE_BRIDGE_CONNECT', bridgeId });
        return { ok: true, tabId: createdTabId, created: true };
      } catch {
        // Tab navigated mid-handshake; retry on next poll
      }
    } else if (tabInfo.status === 'complete') {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        await releaseCreatedMoodleBridgeTab(createdTabId);
        return { ok: false, detail: 'Browser is offline — cannot reach UCL Moodle.' };
      }
      // Without `tabs` permission, `tabInfo.url` is omitted once Chrome navigates to a host
      // outside host_permissions (e.g. Microsoft Entra ID login.microsoftonline.com SSO).
      const urlKnown = typeof tabInfo.url === 'string' && tabInfo.url.length > 0;
      if (!urlKnown || isLoginUrl(tabInfo.url!)) {
        offMoodleSeenAt ??= Date.now();
        if (Date.now() - offMoodleSeenAt >= 1_500) {
          await releaseCreatedMoodleBridgeTab(createdTabId);
          return {
            ok: false,
            reason: 'needs_login',
            url: MOODLE_COURSES_URL,
            detail: 'UCL Moodle session expired and redirected to sign-in.',
          };
        }
      }
    }

    await sleepMs(MOODLE_BRIDGE_POLL_MS);
  }

  await releaseCreatedMoodleBridgeTab(createdTabId);
  if (challengeFirstSeenAt !== null) {
    return {
      ok: false,
      reason: 'needs_verification',
      url: MOODLE_COURSES_URL,
      detail: 'Timed out waiting for UCL Moodle security verification. Open Moodle to verify your session.',
    };
  }
  return {
    ok: false,
    url: MOODLE_COURSES_URL,
    detail: 'Timed out waiting for UCL Moodle to load. Check your connection and try again.',
  };
}

async function healStuckProgressIfOffscreenGone(): Promise<SyncProgressState> {
  const progress = await loadProgress();
  if (!isActiveStatus(progress.status)) {
    const offscreenAlive = await hasOffscreenDocument();
    const syncActive = offscreenAlive ? (await queryOffscreenSyncActive()) !== false : false;
    if (!syncActive) {
      await releaseCreatedMoodleBridgeTab();
      await sweepOrphanedResolvingDownloads();
    }
    return progress;
  }

  let stuck = !(await hasOffscreenDocument());
  if (!stuck) {
    // Offscreen document alive but the run may have died without a terminal RPC.
    stuck = (await queryOffscreenSyncActive()) === false;
  }
  if (!stuck) return progress;

  await setPendingDownloads({}).catch(() => {});
  await sweepOrphanedResolvingDownloads();
  await forceRestoreDownloadsUi();
  await releaseCreatedMoodleBridgeTab();
  // Terminal write tagged with the stuck run's id so its late progress updates are ignored.
  return saveProgress(
    {
      status: 'idle',
      mode: null,
      currentCourse: null,
      currentStep: 'Previous sync was interrupted by the browser',
      errorMessage: null,
      authUrl: null,
      finishedAt: Date.now(),
    },
    true,
    progress.runId ?? null
  );
}

chrome.runtime.onInstalled.addListener(async () => {
  const rawRes = await chrome.storage.local.get(STORAGE_KEYS.CONFIG);
  const rawSaved = rawRes[STORAGE_KEYS.CONFIG] as Record<string, unknown> | undefined;
  let config = migrateConfig(rawSaved as Partial<SyncConfig> | undefined);
  const hasLegacyRawGoogleKeys = Boolean(
    rawSaved && GOOGLE_MANAGED_CONFIG_KEYS.some((k) => k in rawSaved)
  );
  if (config.scheduleJitterMinutes === undefined) {
    // DEFAULT_CONFIG has no jitter; persist one now so the very first daily alarm is jittered.
    config = await saveConfig({ scheduleJitterMinutes: generateScheduleJitterMinutes() });
  } else if (hasLegacyRawGoogleKeys) {
    await enqueue('config', async () => {
      const latest = await loadConfig();
      await persistConfig(latest);
    });
  }
  await ensureDailyAlarm(config);
  await sweepOrphanedResolvingDownloads();
  await restoreDownloadsUiIfIdle();
});

chrome.runtime.onStartup.addListener(async () => {
  const config = await loadConfig();
  await ensureDailyAlarm(config);
  await sweepOrphanedResolvingDownloads();
  await restoreDownloadsUiIfIdle();

  if (config.scheduleEnabled && canRunBackgroundSync(config)) {
    const [progress, lastAttemptedAt] = await Promise.all([
      loadProgress(),
      loadLastScheduledAttemptAt(),
    ]);
    // Track last scheduled attempt separately from `lastSuccessAt` so a single permanent item
    // failure (`partial_error`) or expired session never triggers infinite catch-up loops on reboot.
    const lastCheckAt = Math.max(progress.lastSuccessAt ?? 0, lastAttemptedAt ?? 0) || null;
    const shouldCatchUp =
      config.scheduleMode === 'once_daily'
        ? isOnceDailyDue(lastCheckAt, new Date(), config.scheduleJitterMinutes ?? 0)
        : config.scheduleMode === 'interval'
          ? isAutoCooldownElapsed(
              lastCheckAt,
              config.autoCooldownHours,
              new Date(),
              config.scheduleJitterMinutes ?? 0
            )
          : config.catchUpOnWakeOrStartup &&
            isMissedTodaysSchedule(
              config.dailyTime,
              lastCheckAt,
              new Date(),
              config.scheduleJitterMinutes ?? 0
            );
    if (shouldCatchUp) {
      // Defer slightly via alarm (never SW setTimeout) to allow Wi-Fi association on boot
      await chrome.alarms.create(ALARM_WAKE_STABILIZE, { delayInMinutes: 0.5 });
    }
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  const config = await loadConfig();

  if (alarm.name === ALARM_DAILY_SYNC) {
    // Check once_daily eligibility BEFORE overwriting the alarm so a recent manual sync skips cleanly
    if (config.scheduleEnabled && canRunBackgroundSync(config) && config.scheduleMode === 'once_daily') {
      const [progress, lastAttemptedAt] = await Promise.all([
        loadProgress(),
        loadLastScheduledAttemptAt(),
      ]);
      const lastCheckAt = Math.max(progress.lastSuccessAt ?? 0, lastAttemptedAt ?? 0) || null;
      if (!isOnceDailyDue(lastCheckAt, new Date(), config.scheduleJitterMinutes ?? 0)) {
        await ensureDailyAlarm(config, lastCheckAt);
        return;
      }
    }

    // Immediately schedule the next cycle (anchor to now for once_daily/interval so we never tight-loop)
    await ensureDailyAlarm(
      config,
      config.scheduleMode === 'once_daily' || config.scheduleMode === 'interval' ? Date.now() : undefined
    );
    if (!config.scheduleEnabled || !canRunBackgroundSync(config)) return;

    // New cycle: reset the offline retry budget before any deferral path below
    await chrome.storage.session.set({ [STORAGE_KEYS.RETRY_ATTEMPT]: 0 });

    // Wake-from-sleep deferral: if machine woke >60s late, give Wi-Fi 30s to reconnect
    if (isWakeFromSleepAlarm(alarm.scheduledTime)) {
      if (config.scheduleMode === 'daily_time' && !config.catchUpOnWakeOrStartup) return;
      await chrome.alarms.create(ALARM_WAKE_STABILIZE, { delayInMinutes: 0.5 });
      return;
    }
    if (!navigator.onLine) {
      await chrome.alarms.create(ALARM_WAKE_STABILIZE, { delayInMinutes: 0.5 });
      return;
    }

    await triggerSyncFromSw('sync').catch(() => {});
    return;
  }

  if (alarm.name === ALARM_WAKE_STABILIZE || alarm.name === ALARM_OFFLINE_RETRY) {
    if (!config.scheduleEnabled || !canRunBackgroundSync(config)) return;
    if (alarm.name === ALARM_WAKE_STABILIZE && config.scheduleMode === 'once_daily') {
      const [progress, lastAttemptedAt] = await Promise.all([
        loadProgress(),
        loadLastScheduledAttemptAt(),
      ]);
      const lastCheckAt = Math.max(progress.lastSuccessAt ?? 0, lastAttemptedAt ?? 0) || null;
      if (!isOnceDailyDue(lastCheckAt, new Date(), config.scheduleJitterMinutes ?? 0)) {
        await ensureDailyAlarm(config, lastCheckAt);
        return;
      }
    }
    if (!navigator.onLine) {
      const res = await chrome.storage.session.get(STORAGE_KEYS.RETRY_ATTEMPT);
      const attempt = Number(res[STORAGE_KEYS.RETRY_ATTEMPT] ?? 0);
      const delayMin = getNextOfflineRetryDelayMinutes(attempt);
      if (delayMin !== null) {
        await chrome.storage.session.set({ [STORAGE_KEYS.RETRY_ATTEMPT]: attempt + 1 });
        await chrome.alarms.create(ALARM_OFFLINE_RETRY, { delayInMinutes: delayMin });
      } else {
        // Bounded offline retries exhausted for today's slot: stop reboot catch-up loops.
        await recordScheduledAttempt();
      }
      return;
    }
    await triggerSyncFromSw('sync').catch(() => {});
  }
});

const REDIRECT_RESOLVE_TIMEOUT_MS = 12_000;

function removeResolverFromUrlQueue(entry: RedirectResolveEntry): void {
  const list = redirectResolversByUrl.get(entry.url);
  if (!list) return;
  const idx = list.indexOf(entry);
  if (idx !== -1) list.splice(idx, 1);
  if (list.length === 0) redirectResolversByUrl.delete(entry.url);
}

function persistResolvingDownloadIds(): void {
  try {
    const list = [...resolvingDownloadIds];
    if (list.length === 0) {
      void chrome.storage.session.remove(STORAGE_KEYS.RESOLVING_DOWNLOAD_IDS).catch(() => {});
    } else {
      void chrome.storage.session.set({ [STORAGE_KEYS.RESOLVING_DOWNLOAD_IDS]: list }).catch(() => {});
    }
  } catch {
    // Ignore session storage errors
  }
}

async function sweepOrphanedResolvingDownloads(): Promise<void> {
  try {
    const res = await chrome.storage.session.get(STORAGE_KEYS.RESOLVING_DOWNLOAD_IDS);
    const saved = res[STORAGE_KEYS.RESOLVING_DOWNLOAD_IDS];
    if (!Array.isArray(saved) || saved.length === 0) return;
    let remaining = false;
    for (const rawId of saved) {
      const id = Number(rawId);
      if (!Number.isInteger(id) || id <= 0) continue;
      if (redirectResolversById.has(id)) {
        resolvingDownloadIds.add(id);
        remaining = true;
        continue;
      }
      cleanupResolvedDownload(id);
    }
    if (!remaining) {
      await chrome.storage.session.remove(STORAGE_KEYS.RESOLVING_DOWNLOAD_IDS).catch(() => {});
    }
  } catch {
    // Ignore session storage errors
  }
}

function cleanupResolvedDownload(downloadId: number, state?: string): void {
  const finishErase = () => {
    if (!chrome.downloads?.erase) {
      resolvingDownloadIds.delete(downloadId);
      persistResolvingDownloadIds();
      return;
    }
    chrome.downloads.erase({ id: downloadId }, () => {
      void chrome.runtime.lastError;
      // Keep id marked briefly so late onChanged events for this probe are ignored
      setTimeout(() => {
        resolvingDownloadIds.delete(downloadId);
        persistResolvingDownloadIds();
      }, 5_000);
    });
  };
  const removeFileThenErase = () => {
    if (typeof chrome.downloads.removeFile === 'function') {
      chrome.downloads.removeFile(downloadId, () => {
        void chrome.runtime.lastError;
        finishErase();
      });
      return;
    }
    finishErase();
  };
  if (state === 'complete') {
    removeFileThenErase();
    return;
  }
  chrome.downloads.cancel(downloadId, () => {
    void chrome.runtime.lastError;
    // Always re-query after cancel(): a fast file can complete before cancel() executes,
    // so delete the completed orphan file via removeFile() BEFORE erasing the download entry!
    if (typeof chrome.downloads.search === 'function') {
      chrome.downloads.search({ id: downloadId }, (items) => {
        void chrome.runtime.lastError;
        const cur = items?.[0];
        if (cur?.state === 'complete' || cur?.exists) {
          removeFileThenErase();
        } else {
          finishErase();
        }
      });
      return;
    }
    finishErase();
  });
}

function cancelAllActiveRedirectResolvers(): void {
  const entries = new Set<RedirectResolveEntry>(redirectResolversById.values());
  for (const list of redirectResolversByUrl.values()) {
    for (const entry of list) entries.add(entry);
  }
  for (const entry of entries) {
    settleRedirectResolver(entry, { ok: false, error: 'CANCELLED' });
  }
}

function settleRedirectResolver(
  entry: RedirectResolveEntry,
  res: MoodleRedirectResolveResponse,
  downloadState?: string
): void {
  if (entry.settled) return;
  entry.settled = true;
  clearTimeout(entry.timer);
  removeResolverFromUrlQueue(entry);
  if (entry.downloadId !== null) {
    redirectResolversById.delete(entry.downloadId);
    cleanupResolvedDownload(entry.downloadId, downloadState);
  }
  entry.resolve(res);
}

function inspectRedirectDownloadItem(entry: RedirectResolveEntry, item: chrome.downloads.DownloadItem): void {
  if (entry.settled) return;
  const finalUrl = item.finalUrl || '';
  if (finalUrl) {
    if (isLoginUrl(finalUrl)) {
      settleRedirectResolver(entry, { ok: false, reason: 'needs_login', finalUrl }, item.state);
      return;
    }
    if (isMoodleActionRequiredUrl(finalUrl)) {
      settleRedirectResolver(entry, { ok: false, reason: 'needs_action', finalUrl }, item.state);
      return;
    }
    let finalOrigin = '';
    try {
      finalOrigin = new URL(finalUrl).origin;
    } catch {
      finalOrigin = '';
    }
    if (finalOrigin && finalOrigin !== MOODLE_ORIGIN) {
      if (!isAllowedMoodleOrStorageHost(finalUrl)) {
        settleRedirectResolver(
          entry,
          { ok: false, finalUrl, error: 'EXTERNAL_REDIRECT' },
          item.state
        );
        return;
      }
      settleRedirectResolver(
        entry,
        {
          ok: true,
          finalUrl,
          mime: item.mime || undefined,
          totalBytes: typeof item.totalBytes === 'number' ? item.totalBytes : undefined,
        },
        item.state
      );
      return;
    }
  }

  // Response headers arrived directly from moodle.ucl.ac.uk without cross-origin redirect:
  // cancel immediately and let MAIN-world fetch read the same-origin Moodle response directly.
  if (item.mime) {
    settleRedirectResolver(
      entry,
      {
        ok: false,
        finalUrl: finalUrl || item.url,
        mime: item.mime,
        error: 'NO_CROSS_ORIGIN_REDIRECT',
      },
      item.state
    );
    return;
  }

  if (item.state === 'interrupted' || item.state === 'complete') {
    settleRedirectResolver(
      entry,
      {
        ok: false,
        finalUrl: finalUrl || item.url,
        error: item.error || (item.state === 'complete' ? 'NO_CROSS_ORIGIN_REDIRECT' : 'INTERRUPTED'),
      },
      item.state
    );
  }
}

/**
 * Resolves a Moodle download URL's cross-origin redirect target (e.g. UCL Moodle objectfs ->
 * AWS S3 presigned URL) with ZERO orphan files left in Downloads/.
 */
async function resolveMoodleRedirectUrl(url: string): Promise<MoodleRedirectResolveResponse> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: 'Invalid URL' };
  }
  if (parsed.origin !== MOODLE_ORIGIN) {
    return { ok: false, error: 'Refused non-Moodle URL' };
  }
  if (!chrome.downloads?.download) {
    return { ok: false, error: 'Downloads API unavailable' };
  }

  const runProbe = async (): Promise<MoodleRedirectResolveResponse> => {
    activeRedirectResolves++;
    await applyDownloadsUiState();

    try {
      return await new Promise<MoodleRedirectResolveResponse>((resolve) => {
        const entry: RedirectResolveEntry = {
          url,
          downloadId: null,
          settled: false,
          timer: setTimeout(() => {
            settleRedirectResolver(entry, { ok: false, error: 'TIMEOUT' });
          }, REDIRECT_RESOLVE_TIMEOUT_MS),
          resolve,
        };

        const queue = redirectResolversByUrl.get(url) ?? [];
        queue.push(entry);
        redirectResolversByUrl.set(url, queue);

        chrome.downloads.download({ url, conflictAction: 'uniquify', saveAs: false }, (id) => {
          if (chrome.runtime.lastError || typeof id !== 'number') {
            settleRedirectResolver(entry, {
              ok: false,
              error: chrome.runtime.lastError?.message || 'Failed to start redirect probe',
            });
            return;
          }
          resolvingDownloadIds.add(id);
          persistResolvingDownloadIds();
          if (entry.settled) {
            cleanupResolvedDownload(id);
            return;
          }
          entry.downloadId = id;
          redirectResolversById.set(id, entry);
          chrome.downloads.search({ id }, (items) => {
            void chrome.runtime.lastError;
            if (items?.[0]) inspectRedirectDownloadItem(entry, items[0]);
          });
        });
      });
    } finally {
      activeRedirectResolves = Math.max(0, activeRedirectResolves - 1);
      await applyDownloadsUiState();
    }
  };

  const next = redirectResolveQueue.catch(() => {}).then(runProbe);
  redirectResolveQueue = next;
  return next;
}

// Top-level synchronous download created listener for instant zero-byte S3 redirect URL resolution
chrome.downloads?.onCreated?.addListener((item) => {
  let entry = redirectResolversById.get(item.id);
  if (!entry) {
    // Only match by URL when the download belongs to this extension (never hijack manual user downloads!)
    if (item.byExtensionId !== chrome.runtime.id) {
      return;
    }
    const queue = redirectResolversByUrl.get(item.url);
    if (queue && queue.length > 0) {
      entry = queue.find((e) => e.downloadId === null && !e.settled);
      if (entry) {
        entry.downloadId = item.id;
        redirectResolversById.set(item.id, entry);
        resolvingDownloadIds.add(item.id);
        persistResolvingDownloadIds();
      }
    }
  }
  if (entry) {
    inspectRedirectDownloadItem(entry, item);
  }
});

// Top-level synchronous download completion listener (serialized + race-proof against instant local blobs)
chrome.downloads.onChanged.addListener((delta) => {
  const resolver = redirectResolversById.get(delta.id);
  if (resolver) {
    if (
      delta.finalUrl?.current ||
      delta.mime?.current ||
      delta.state?.current === 'complete' ||
      delta.state?.current === 'interrupted'
    ) {
      chrome.downloads.search({ id: delta.id }, (items) => {
        void chrome.runtime.lastError;
        if (items?.[0]) inspectRedirectDownloadItem(resolver, items[0]);
      });
    }
    return;
  }
  if (resolvingDownloadIds.has(delta.id)) {
    // Late completion race: if a probe download still completed after cancel(), delete the orphan file immediately.
    if (delta.state?.current === 'complete') {
      cleanupResolvedDownload(delta.id, 'complete');
    }
    return;
  }

  if (!delta.state || (delta.state.current !== 'complete' && delta.state.current !== 'interrupted')) {
    return;
  }
  const state = delta.state.current;
  const error = delta.error?.current;
  // Captured synchronously: only an in-flight RPC_DOWNLOAD_BLOB can need the early fast-path
  const downloadRpcInFlight = inFlightDownloadRpcs > 0;

  void enqueue('downloads', async () => {
    const pending = await getPendingDownloads();
    const key = String(delta.id);
    const record = pending[key];
    if (!record) {
      // Early-completion race: download finished before RPC_DOWNLOAD_BLOB finished persisting pending record
      pruneEarlyCompletedDownloads();
      if (downloadRpcInFlight || inFlightDownloadRpcs > 0) {
        earlyCompletedDownloads.set(delta.id, { state, error, at: Date.now() });
      }
      return;
    }

    delete pending[key];
    await setPendingDownloads(pending);

    try {
      await chrome.runtime.sendMessage({
        type: 'OFFSCREEN_DOWNLOAD_COMPLETED',
        requestId: record.requestId,
        downloadId: delta.id,
        state,
        error,
      } satisfies OffscreenCommand);
    } catch {
      // Offscreen may have closed on cancellation
    }
  });
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  try {
    chrome.notifications.clear(notificationId);
  } catch {
    // Ignore
  }
  if (notificationId === NOTIF_AUTH_ID) {
    await chrome.tabs.create({ url: MOODLE_COURSES_URL });
  } else if (notificationId === NOTIF_FSAA_ID) {
    // Always open a full browser tab (NEVER toolbar popup) for FSAA permission re-grant
    await chrome.tabs.create({
      url: chrome.runtime.getURL('options/index.html?action=regrant-fsaa'),
    });
  } else if (notificationId === NOTIF_FOLDER_SELECT_ID) {
    const config = await loadConfig();
    if (config.destinationMode === 'local_fsaa') {
      await chrome.tabs.create({
        url: chrome.runtime.getURL('options/index.html?action=pick-fsaa'),
      });
    } else {
      await chrome.runtime.openOptionsPage();
    }
  } else if (
    notificationId === NOTIF_COMPLETE_ID ||
    notificationId === NOTIF_QUOTA_ID ||
    notificationId === NOTIF_DRIVE_AUTH_ID ||
    notificationId === NOTIF_DISK_FULL_ID
  ) {
    await chrome.runtime.openOptionsPage();
  }
});

// Top-level external message listener for hosted Google Picker (validated via 2-state single-use nonce)
chrome.runtime.onMessageExternal.addListener((rawMsg, sender, sendResponse) => {
  void (async () => {
    const config = await loadConfig();
    const res = await handleExternalPickerMessage(
      rawMsg,
      { origin: sender.origin, url: sender.url },
      {
        loadNonces: loadSessionPickerNonces,
        saveNonces: saveSessionPickerNonces,
        getAccessToken: () => getGoogleAccessToken(config, false),
        onFolderSelected: async (selection) => {
          await assertNoActiveSync(DEST_CHANGE_WHILE_SYNCING_ERROR);
          await clearDriveCacheStore().catch(() => {});
          await saveConfig({
            destinationMode: 'google_drive',
            googleDriveFolderId: selection.folderId,
            googleDriveFolderName: selection.folderName,
            googleDriveSharedDriveId: selection.driveId,
          });
        },
      }
    );
    sendResponse(res);
  })().catch((err: unknown) => {
    sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
  });
  return true;
});

// Keepalive port listener for 20s heartbeats from Offscreen Document
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== KEEPALIVE_PORT_NAME) return;
  port.onMessage.addListener(() => {
    // Receiving heartbeat message resets MV3 30s SW idle timer
  });
});

async function verifyDownloadIdExists(downloadId: number): Promise<boolean> {
  if (!Number.isInteger(downloadId) || downloadId <= 0 || typeof chrome.downloads?.search !== 'function') {
    return false;
  }
  try {
    const items = await chrome.downloads.search({ id: downloadId });
    const item = items?.[0];
    if (!item || !item.exists || item.state !== 'complete') return false;
    if (item.byExtensionId && item.byExtensionId !== chrome.runtime.id) return false;
    return true;
  } catch {
    return false;
  }
}

async function searchCompleteDownloadsByPath(
  expectedPathSuffix: string,
  watermark: CacheClearWatermark | null = null
): Promise<number | null> {
  if (typeof chrome.downloads?.search !== 'function') return null;
  const expectedNorm = normalizePathForCompare(expectedPathSuffix).replace(/^\/+/, '');
  if (!expectedNorm) return null;
  let items: chrome.downloads.DownloadItem[] = [];
  try {
    items = await chrome.downloads.search({
      exists: true,
      state: 'complete',
      orderBy: ['-startTime'],
      limit: 0,
    });
  } catch {
    try {
      items = await chrome.downloads.search({});
    } catch {
      return null;
    }
  }
  for (const item of items ?? []) {
    if (!item || !item.exists || item.state !== 'complete') continue;
    if (item.byExtensionId !== chrome.runtime.id) continue;
    if (isDownloadBeforeClearWatermark(item, watermark)) continue;
    if (typeof item.filename !== 'string' || !item.filename) continue;
    const norm = normalizePathForCompare(item.filename);
    if (norm === expectedNorm || norm.endsWith(`/${expectedNorm}`)) {
      return item.id;
    }
  }
  return null;
}

async function listCompleteDownloadsForSubfolder(subfolder: string): Promise<Record<string, number>> {
  const map: Record<string, number> = {};
  if (typeof chrome.downloads?.search !== 'function') return map;
  const cleanSub = safeRootSubfolder(subfolder);
  const subNorm = normalizePathForCompare(cleanSub).replace(/^\/+|\/+$/g, '');
  if (!subNorm) return map;
  const watermark = await loadCacheClearedForDest(`downloads:${cleanSub}`);

  let items: chrome.downloads.DownloadItem[] = [];
  try {
    items = await chrome.downloads.search({
      exists: true,
      state: 'complete',
      orderBy: ['-startTime'],
      limit: 0,
    });
  } catch {
    try {
      items = await chrome.downloads.search({});
    } catch {
      return map;
    }
  }

  const prefix = `${subNorm}/`;
  const slashPrefix = `/${subNorm}/`;
  for (const item of items ?? []) {
    if (!item || !item.exists || item.state !== 'complete') continue;
    if (item.byExtensionId !== chrome.runtime.id) continue;
    if (isDownloadBeforeClearWatermark(item, watermark)) continue;
    if (typeof item.filename !== 'string' || !item.filename) continue;
    const norm = normalizePathForCompare(item.filename);
    let suffix: string | null = null;
    if (norm.startsWith(prefix)) {
      suffix = norm;
    } else {
      const idx = norm.lastIndexOf(slashPrefix);
      if (idx >= 0) {
        suffix = norm.slice(idx + 1);
      }
    }
    if (!suffix) continue;
    if (!(suffix in map) || item.id > map[suffix]) {
      map[suffix] = item.id;
    }
  }
  return map;
}

async function findDownloadIdForFile(
  config: SyncConfig,
  relativePath: string,
  remoteId?: string
): Promise<number | null> {
  const checkedIds = new Set<number>();
  const tryId = async (raw?: string | null): Promise<number | null> => {
    if (!raw) return null;
    const idNum = Number(raw);
    if (!Number.isInteger(idNum) || idNum <= 0 || checkedIds.has(idNum)) return null;
    checkedIds.add(idNum);
    return (await verifyDownloadIdExists(idNum)) ? idNum : null;
  };

  const direct = await tryId(remoteId);
  if (direct !== null) return direct;

  // Fallback 1: look up stored downloadId in this destination's journal by relativePath
  try {
    const hit = await findJournalEntryByPath(relativePath, computeDestinationKey(config));
    if (hit) {
      // Only fall back to entry.remoteId when the Ally path IS the primary path (unified_by_ally_pdf);
      // in keep_both/replace_blocked, entry.remoteId belongs to the original file, not the Ally PDF.
      const candidateId = hit.isAllyPath
        ? (hit.entry.allyRemoteId ?? (hit.isPrimaryPath ? hit.entry.remoteId : undefined))
        : hit.entry.remoteId;
      const fromJournal = await tryId(candidateId);
      if (fromJournal !== null) return fromJournal;
    }
  } catch {
    // Ignore IDB lookup errors and proceed to Downloads search fallback
  }

  // Fallback 2: cross-platform path-normalized search scoped to this extension's downloads
  try {
    const fullFilename = buildDownloadsFilename(
      safeRootSubfolder(config.downloadsSubfolder),
      relativePath
    );
    return await searchCompleteDownloadsByPath(fullFilename);
  } catch {
    return null;
  }
}

async function findLatestDownloadIdForSubfolder(
  config: SyncConfig,
  progress: SyncProgressState
): Promise<number | null> {
  const subNorm = normalizePathForCompare(safeRootSubfolder(config.downloadsSubfolder));
  const matchesSubfolder = (filename?: string): boolean => {
    if (filename === undefined) return true;
    if (!filename) return false;
    const norm = normalizePathForCompare(filename);
    return norm.includes(`/${subNorm}/`) || norm.startsWith(`${subNorm}/`);
  };
  const checkedIds = new Set<number>();
  const tryId = async (raw?: string | null): Promise<number | null> => {
    if (!raw || typeof chrome.downloads?.search !== 'function') return null;
    const idNum = Number(raw);
    if (!Number.isInteger(idNum) || idNum <= 0 || checkedIds.has(idNum)) return null;
    checkedIds.add(idNum);
    try {
      const items = await chrome.downloads.search({ id: idNum });
      const item = items?.[0];
      if (!item || !item.exists || item.state !== 'complete') return null;
      if (item.byExtensionId && item.byExtensionId !== chrome.runtime.id) return null;
      if (!matchesSubfolder(item.filename)) return null;
      return idNum;
    } catch {
      return null;
    }
  };

  for (const rf of progress.recentFiles ?? []) {
    const ok = await tryId(rf.remoteId);
    if (ok !== null) return ok;
  }
  for (const cs of progress.courseSummaries ?? []) {
    for (const ref of normalizeCourseFileRefs(cs)) {
      const ok = await tryId(ref.remoteId);
      if (ok !== null) return ok;
    }
  }

  if (typeof chrome.downloads?.search !== 'function') return null;
  let items: chrome.downloads.DownloadItem[] = [];
  try {
    items = await chrome.downloads.search({
      exists: true,
      state: 'complete',
      orderBy: ['-startTime'],
      limit: 0,
    });
  } catch {
    try {
      items = await chrome.downloads.search({});
    } catch {
      return null;
    }
  }
  for (const item of items ?? []) {
    if (!item || !item.exists || item.state !== 'complete') continue;
    if (item.byExtensionId !== chrome.runtime.id) continue;
    if (typeof item.filename !== 'string' || !item.filename) continue;
    if (matchesSubfolder(item.filename)) {
      return item.id;
    }
  }
  return null;
}

async function handleOpenSyncedFile(
  config: SyncConfig,
  relativePath: string,
  remoteId?: string
): Promise<UiOpenFileResponse> {
  if (!relativePath || typeof relativePath !== 'string') {
    return { ok: false, error: 'Invalid file path.' };
  }

  if (config.destinationMode === 'downloads') {
    const downloadId = await findDownloadIdForFile(config, relativePath, remoteId);
    if (downloadId === null) {
      return {
        ok: false,
        error: 'File was moved, renamed, or removed from your Downloads folder.',
      };
    }
    if (typeof chrome.downloads?.show === 'function') {
      chrome.downloads.show(downloadId);
      return { ok: true, action: 'shown_in_folder' };
    }
    return {
      ok: false,
      error: 'Unable to reveal files in the Downloads folder in this browser.',
    };
  }

  if (config.destinationMode === 'google_drive') {
    const destKey = computeDestinationKey(config);
    let driveFileId: string | null =
      remoteId && DRIVE_FOLDER_ID_RE.test(remoteId) ? remoteId : null;

    if (!driveFileId) {
      try {
        const cached = await getDriveCacheEntry(`file:${relativePath}`);
        if (cached?.driveId && DRIVE_FOLDER_ID_RE.test(cached.driveId)) {
          driveFileId = cached.driveId;
        }
      } catch {
        // Fall through
      }
    }

    if (!driveFileId) {
      try {
        const hit = await findJournalEntryByPath(relativePath, destKey);
        const idFromJournal = hit
          ? hit.isAllyPath
            ? (hit.entry.allyRemoteId ?? (hit.isPrimaryPath ? hit.entry.remoteId : undefined))
            : hit.entry.remoteId
          : undefined;
        if (idFromJournal && DRIVE_FOLDER_ID_RE.test(idFromJournal)) {
          driveFileId = idFromJournal;
        }
      } catch {
        // Fall through
      }
    }

    if (driveFileId) {
      const url = appendGoogleAuthUser(
        `https://drive.google.com/file/d/${encodeURIComponent(driveFileId)}/view`,
        config.googleConnectedEmail
      );
      await chrome.tabs.create({ url });
      return { ok: true, action: 'opened_drive_file' };
    }

    // Safe folder fallback (closest ancestor folder in driveCache -> root Google Drive folder)
    let fallbackFolderId: string | null = null;
    const dirParts = relativePath.split('/').filter(Boolean);
    dirParts.pop(); // drop filename
    while (dirParts.length > 0 && !fallbackFolderId) {
      const dirPrefix = dirParts.join('/');
      try {
        const dirCached = await getDriveCacheEntry(`dir:${dirPrefix}`);
        if (dirCached?.driveId && DRIVE_FOLDER_ID_RE.test(dirCached.driveId)) {
          fallbackFolderId = dirCached.driveId;
          break;
        }
      } catch {
        break;
      }
      dirParts.pop();
    }
    if (!fallbackFolderId && config.googleDriveFolderId && DRIVE_FOLDER_ID_RE.test(config.googleDriveFolderId)) {
      fallbackFolderId = config.googleDriveFolderId;
    }
    if (fallbackFolderId) {
      const url = appendGoogleAuthUser(
        `https://drive.google.com/drive/folders/${encodeURIComponent(fallbackFolderId)}`,
        config.googleConnectedEmail
      );
      await chrome.tabs.create({ url });
      return { ok: true, action: 'opened_drive_folder' };
    }
    return { ok: false, error: 'Google Drive folder is not configured.' };
  }

  // local_fsaa: never create a doomed blob: URL inside the ephemeral Popup
  const displayPath = config.fsaaFolderName
    ? `${config.fsaaFolderName}/${relativePath}`
    : relativePath;
  return {
    ok: true,
    action: 'fsaa_local_only',
    displayPath,
  };
}

const SW_MESSAGE_TYPES = new Set<string>([
  'RPC_GET_CONFIG',
  'RPC_SAVE_COURSES',
  'RPC_SAVE_COURSE_PREFERENCES',
  'RPC_UPDATE_PROGRESS',
  'RPC_DISCOVERY_FINISHED',
  'RPC_SET_DOWNLOADS_UI',
  'RPC_DOWNLOAD_BLOB',
  'RPC_SEARCH_DOWNLOAD',
  'RPC_FIND_DOWNLOAD_BY_PATH',
  'RPC_LIST_DOWNLOADS_FOR_SUBFOLDER',
  'RPC_GOOGLE_GET_TOKEN',
  'RPC_GOOGLE_INVALIDATE_TOKEN',
  'RPC_ENSURE_MOODLE_BRIDGE',
  'RPC_RELEASE_MOODLE_BRIDGE',
  'RPC_RESOLVE_MOODLE_REDIRECT_URL',
  'RPC_NOTIFY_DRIVE_QUOTA_FULL',
  'RPC_NOTIFY_DRIVE_AUTH_EXPIRED',
  'RPC_NOTIFY_AUTH_REQUIRED',
  'RPC_NOTIFY_FSAA_PERMISSION_REQUIRED',
  'RPC_NOTIFY_FOLDER_SELECTION_REQUIRED',
  'RPC_NOTIFY_DISK_FULL',
  'RPC_SYNC_FINISHED',
  'UI_GET_STATE',
  'UI_SAVE_CONFIG',
  'UI_SET_COURSE_PREF',
  'UI_SET_COURSE_PREFS',
  'UI_TRIGGER_SYNC',
  'UI_DISCOVER_COURSES',
  'UI_CANCEL_SYNC',
  'UI_OPEN_RECOVERY_TAB',
  'UI_CLEAR_CACHE',
  'UI_ACK_BADGE',
  'UI_OPEN_DESTINATION',
  'UI_OPEN_FILE',
  'UI_GOOGLE_CONNECT',
  'UI_GOOGLE_DISCONNECT',
  'UI_GOOGLE_CREATE_DEFAULT_FOLDER',
  'UI_GOOGLE_OPEN_PICKER',
  'UI_RESET_ALL_DATA',
  'MOODLE_SESSION_READY',
]);

// Unified Message Bus: handles both SW RPCs from Offscreen, passive session signals, and UI commands from Popup/Options
chrome.runtime.onMessage.addListener((rawMsg: SwRpcRequest | UiToSwMessage | { type: 'MOODLE_SESSION_READY' }, sender, sendResponse) => {
  if (!rawMsg || typeof rawMsg !== 'object' || !SW_MESSAGE_TYPES.has(rawMsg.type)) {
    return false;
  }

  const handle = async (): Promise<unknown> => {
    switch (rawMsg.type) {
      // --- SW RPCs called by Offscreen Document ---
      case 'RPC_GET_CONFIG': {
        return loadConfig();
      }
      case 'RPC_SAVE_COURSES': {
        return saveDiscoveredCourses(rawMsg.courses);
      }
      case 'RPC_SAVE_COURSE_PREFERENCES': {
        // Per-course merge: engine may send only changed entries (or a stale snapshot)
        return saveCoursePreferences(rawMsg.coursePreferences, { confirmSelection: false });
      }
      case 'RPC_UPDATE_PROGRESS': {
        return saveProgress(rawMsg.progress, false, rawMsg.runId);
      }
      case 'RPC_DISCOVERY_FINISHED': {
        await releaseCreatedMoodleBridgeTab();
        let nextProgress: Partial<SyncProgressState> = rawMsg.progress;
        if (rawMsg.progress.status === 'idle') {
          const config = await loadConfig();
          nextProgress = await attachSameDaySummaryIfMatching(
            rawMsg.progress,
            computeDestinationKey(config)
          );
        }
        await saveProgressGuarded(
          nextProgress,
          true,
          rawMsg.runId,
          { ...INITIAL_PROGRESS, ...rawMsg.progress }
        );
        if (rawMsg.progress.status === 'idle') {
          await clearBlockingNotifEpisodes(['auth']);
        }
        scheduleIdleOffscreenClose();
        return { ok: true };
      }
      case 'RPC_SET_DOWNLOADS_UI': {
        await setAdapterSuppressDownloadsUi(!rawMsg.enabled);
        await applyDownloadsUiState();
        return { ok: true };
      }
      case 'RPC_DOWNLOAD_BLOB': {
        inFlightDownloadRpcs++;
        return enqueue('downloads', async () => {
          try {
            const downloadId = await chrome.downloads.download({
              url: rawMsg.blobUrl,
              filename: rawMsg.filename,
              conflictAction: rawMsg.conflictAction,
              saveAs: false,
            });

            // Fast-path 1: onChanged already fired before this line executed
            pruneEarlyCompletedDownloads();
            const early = earlyCompletedDownloads.get(downloadId);
            if (early) {
              earlyCompletedDownloads.delete(downloadId);
              return {
                ok: true,
                downloadId,
                completedState: early.state,
                completedError: early.error,
              };
            }

            // Fast-path 2: query Chrome directly in case tiny blob completed synchronously
            const items = await chrome.downloads.search({ id: downloadId }).catch(() => []);
            const currentState = items[0]?.state;
            if (currentState === 'complete' || currentState === 'interrupted') {
              return {
                ok: true,
                downloadId,
                completedState: currentState,
                completedError: items[0]?.error,
              };
            }

            const pending = await getPendingDownloads();
            pending[String(downloadId)] = {
              downloadId,
              requestId: rawMsg.requestId,
              blobUrl: rawMsg.blobUrl,
              opfsTempName: rawMsg.opfsTempName,
              relativePath: rawMsg.filename,
              createdAt: Date.now(),
            };
            await setPendingDownloads(pending);
            return { ok: true, downloadId };
          } catch (err) {
            return {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
          } finally {
            inFlightDownloadRpcs = Math.max(0, inFlightDownloadRpcs - 1);
          }
        });
      }
      case 'RPC_SEARCH_DOWNLOAD': {
        const items = await chrome.downloads.search({ id: rawMsg.downloadId });
        const item = items[0];
        if (!item || !item.exists || (item.state && item.state !== 'complete')) {
          return { exists: false };
        }
        const config = await loadConfig();
        const destKey =
          config.destinationMode === 'downloads'
            ? computeDestinationKey(config)
            : `downloads:${safeRootSubfolder(config.downloadsSubfolder)}`;
        const watermark = await loadCacheClearedForDest(destKey);
        return { exists: !isDownloadBeforeClearWatermark(item, watermark) };
      }
      case 'RPC_FIND_DOWNLOAD_BY_PATH': {
        const config = await loadConfig();
        const destKey =
          config.destinationMode === 'downloads'
            ? computeDestinationKey(config)
            : `downloads:${safeRootSubfolder(config.downloadsSubfolder)}`;
        const watermark = await loadCacheClearedForDest(destKey);
        const downloadId = await searchCompleteDownloadsByPath(rawMsg.expectedPathSuffix, watermark);
        return downloadId !== null ? { exists: true, downloadId } : { exists: false };
      }
      case 'RPC_LIST_DOWNLOADS_FOR_SUBFOLDER': {
        const items = await listCompleteDownloadsForSubfolder(rawMsg.rootSubfolder);
        return { items };
      }
      case 'RPC_GOOGLE_GET_TOKEN': {
        const config = await loadConfig();
        const token = await getGoogleAccessToken(config, rawMsg.interactive);
        return { token };
      }
      case 'RPC_GOOGLE_INVALIDATE_TOKEN': {
        await invalidateGoogleAccessToken(rawMsg.token);
        return { ok: true };
      }
      case 'RPC_ENSURE_MOODLE_BRIDGE': {
        return ensureMoodleBridgeTab(rawMsg.bridgeId);
      }
      case 'RPC_RELEASE_MOODLE_BRIDGE': {
        await releaseCreatedMoodleBridgeTab(rawMsg.tabId);
        return { ok: true };
      }
      case 'RPC_RESOLVE_MOODLE_REDIRECT_URL': {
        return resolveMoodleRedirectUrl(rawMsg.url);
      }
      case 'RPC_NOTIFY_DRIVE_QUOTA_FULL': {
        await releaseCreatedMoodleBridgeTab();
        const config = await loadConfig();
        const hydrated = await attachSameDaySummaryIfMatching(
          {
            status: 'drive_quota_full',
            errorMessage: 'Google Drive storage is full. Free up space in Drive and retry.',
            finishedAt: Date.now(),
          },
          computeDestinationKey(config)
        );
        const { accepted } = await saveProgressGuarded(
          hydrated,
          true,
          rawMsg.runId
        );
        if (!accepted) {
          scheduleIdleOffscreenClose();
          return { ok: true, ignored: true };
        }
        await recordScheduledAttempt();
        if (config.notificationsEnabled && (await shouldNotifyBlockingEpisode('drive_quota'))) {
          await chrome.notifications.create(NOTIF_QUOTA_ID, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: 'Google Drive is full',
            message: 'CourseSync paused because your Google Drive storage quota is full.',
            priority: 2,
          });
        }
        scheduleIdleOffscreenClose();
        return { ok: true };
      }
      case 'RPC_NOTIFY_DRIVE_AUTH_EXPIRED': {
        await releaseCreatedMoodleBridgeTab();
        const config = await loadConfig();
        const hydrated = await attachSameDaySummaryIfMatching(
          {
            status: 'needs_google_auth',
            errorMessage: 'Google Drive authorization expired. Reconnect Google Drive in Settings.',
            finishedAt: Date.now(),
          },
          computeDestinationKey(config)
        );
        const { accepted } = await saveProgressGuarded(
          hydrated,
          true,
          rawMsg.runId
        );
        if (!accepted) {
          scheduleIdleOffscreenClose();
          return { ok: true, ignored: true };
        }
        await recordScheduledAttempt();
        if (config.notificationsEnabled && (await shouldNotifyBlockingEpisode('drive_auth'))) {
          await chrome.notifications.create(NOTIF_DRIVE_AUTH_ID, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: 'Google Drive sign-in needed',
            message: 'Your Google Drive connection expired. Click to reconnect in CourseSync Settings.',
            priority: 2,
          });
        }
        scheduleIdleOffscreenClose();
        return { ok: true };
      }
      case 'RPC_NOTIFY_AUTH_REQUIRED': {
        await releaseCreatedMoodleBridgeTab();
        const [config, prevProgress] = await Promise.all([loadConfig(), loadProgress()]);
        const pausedMode: 'sync' | 'discover' =
          prevProgress.mode === 'discover' ? 'discover' : 'sync';
        const hydrated = await attachSameDaySummaryIfMatching(
          {
            status: rawMsg.reason,
            authUrl: rawMsg.url,
            finishedAt: Date.now(),
          },
          computeDestinationKey(config)
        );
        const { accepted } = await saveProgressGuarded(
          hydrated,
          true,
          rawMsg.runId
        );
        if (!accepted) {
          scheduleIdleOffscreenClose();
          return { ok: true, ignored: true };
        }
        await chrome.storage.local
          .set({
            [STORAGE_KEYS.PENDING_AUTH_RESUME]: {
              mode: pausedMode,
              at: Date.now(),
            },
          })
          .catch(() => {});
        await recordScheduledAttempt();
        if (config.notificationsEnabled && (await shouldNotifyBlockingEpisode('auth'))) {
          const text =
            rawMsg.reason === 'needs_verification'
              ? {
                  title: 'UCL Moodle verification needed',
                  message: 'Click to open UCL Moodle and complete verification, then resume sync.',
                }
              : rawMsg.reason === 'needs_action'
                ? {
                    title: 'UCL Moodle action needed',
                    message:
                      'Moodle needs you to complete an action (policy/MFA) in the browser. Click to open Moodle, then resume sync.',
                  }
                : {
                    title: 'UCL Moodle sign-in needed',
                    message: 'Your UCL Moodle session expired. Click to sign in and resume sync.',
                  };
          await chrome.notifications.create(NOTIF_AUTH_ID, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: text.title,
            message: text.message,
            priority: 2,
          });
        }
        scheduleIdleOffscreenClose();
        return { ok: true };
      }
      case 'RPC_NOTIFY_FSAA_PERMISSION_REQUIRED': {
        await releaseCreatedMoodleBridgeTab();
        const config = await loadConfig();
        const hydrated = await attachSameDaySummaryIfMatching(
          {
            status: 'needs_folder_permission',
            finishedAt: Date.now(),
          },
          computeDestinationKey(config)
        );
        const { accepted } = await saveProgressGuarded(
          hydrated,
          true,
          rawMsg.runId
        );
        if (!accepted) {
          scheduleIdleOffscreenClose();
          return { ok: true, ignored: true };
        }
        await recordScheduledAttempt();
        if (config.notificationsEnabled && (await shouldNotifyBlockingEpisode('fsaa_permission'))) {
          await chrome.notifications.create(NOTIF_FSAA_ID, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: 'Local folder access needed',
            message: 'Click to re-authorize your selected local folder and resume CourseSync.',
            priority: 2,
          });
        }
        scheduleIdleOffscreenClose();
        return { ok: true };
      }
      case 'RPC_NOTIFY_FOLDER_SELECTION_REQUIRED': {
        await releaseCreatedMoodleBridgeTab();
        const config = await loadConfig();
        const detail =
          rawMsg.detail || 'Your selected sync folder could not be found. Choose a folder in Settings.';
        const hydrated = await attachSameDaySummaryIfMatching(
          {
            status: 'needs_folder_selection',
            errorMessage: detail,
            finishedAt: Date.now(),
          },
          computeDestinationKey(config)
        );
        const { accepted } = await saveProgressGuarded(
          hydrated,
          true,
          rawMsg.runId
        );
        if (!accepted) {
          scheduleIdleOffscreenClose();
          return { ok: true, ignored: true };
        }
        await recordScheduledAttempt();
        if (config.notificationsEnabled && (await shouldNotifyBlockingEpisode('folder_selection'))) {
          await chrome.notifications.create(NOTIF_FOLDER_SELECT_ID, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: 'Destination folder unavailable',
            message: detail,
            priority: 2,
          });
        }
        scheduleIdleOffscreenClose();
        return { ok: true };
      }
      case 'RPC_NOTIFY_DISK_FULL': {
        await releaseCreatedMoodleBridgeTab();
        const config = await loadConfig();
        const detail =
          rawMsg.detail || 'Local disk is full. Free up storage space and retry CourseSync.';
        const hydrated = await attachSameDaySummaryIfMatching(
          {
            status: 'error',
            errorMessage: detail,
            finishedAt: Date.now(),
          },
          computeDestinationKey(config)
        );
        const { accepted } = await saveProgressGuarded(
          hydrated,
          true,
          rawMsg.runId
        );
        if (!accepted) {
          scheduleIdleOffscreenClose();
          return { ok: true, ignored: true };
        }
        await recordScheduledAttempt();
        if (config.notificationsEnabled && (await shouldNotifyBlockingEpisode('disk_full'))) {
          await chrome.notifications.create(NOTIF_DISK_FULL_ID, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: 'Disk space is full',
            message: 'CourseSync paused because your device ran out of storage space.',
            priority: 2,
          });
        }
        scheduleIdleOffscreenClose();
        return { ok: true };
      }
      case 'RPC_SYNC_FINISHED': {
        await releaseCreatedMoodleBridgeTab();
        const config = await loadConfig();
        const destKey = computeDestinationKey(config);
        const shouldPersistDaily =
          rawMsg.result.mode === 'sync' &&
          (rawMsg.result.status === 'up_to_date' || rawMsg.result.status === 'partial_error');

        let mergedDaily: PersistedDailySummary | null = null;
        let progressToPersist = rawMsg.result;
        if (shouldPersistDaily) {
          const existingDaily = await loadDailySummary();
          mergedDaily = mergeDailySummaries(
            existingDaily,
            rawMsg.result,
            getAcademicDayKey(),
            destKey
          );
          progressToPersist = {
            ...rawMsg.result,
            newFilesCount: mergedDaily.newFilesCount,
            updatedFilesCount: mergedDaily.updatedFilesCount,
            allyPdfsCount: mergedDaily.allyPdfsCount,
            courseSummaries: mergedDaily.courseSummaries,
            recentFiles: mergedDaily.recentFiles,
          };
        } else if (rawMsg.result.status === 'idle' || rawMsg.result.status === 'error') {
          // Cancelled or errored sync on the same day: preserve today's synced list in session.PROGRESS immediately
          // so an open Popup does not lose today's courses until reopened.
          const hydrated = await attachSameDaySummaryIfMatching(rawMsg.result, destKey);
          progressToPersist = { ...rawMsg.result, ...hydrated };
        }

        // Badge reflects THIS run's delta so 0-new same-day re-syncs never re-flash an old count
        const { accepted } = await saveProgressGuarded(
          progressToPersist,
          true,
          rawMsg.runId,
          rawMsg.result,
          mergedDaily
        );
        if (!accepted) {
          // Duplicate/late terminal from a run that already finished (e.g. healed): no side effects
          scheduleIdleOffscreenClose();
          return { ok: true, ignored: true };
        }
        if (
          !config.courseSelectionConfirmed &&
          config.discoveredCourses.length > 0 &&
          (rawMsg.result.status === 'up_to_date' || rawMsg.result.status === 'partial_error')
        ) {
          await saveConfig({ courseSelectionConfirmed: true }).catch(() => {});
        }
        if (rawMsg.result.lastSuccessAt) {
          await saveLastSuccessForDest(destKey, rawMsg.result.lastSuccessAt).catch(() => {});
        }
        if (rawMsg.hadNetworkError) {
          // Never schedule an automatic offline retry for read-only scan mode or when automatic sync is disabled/unconfirmed.
          if (rawMsg.result.mode === 'sync' && config.scheduleEnabled && canRunBackgroundSync(config)) {
            const res = await chrome.storage.session.get(STORAGE_KEYS.RETRY_ATTEMPT);
            const attempt = Number(res[STORAGE_KEYS.RETRY_ATTEMPT] ?? 0);
            const delayMin = getNextOfflineRetryDelayMinutes(attempt);
            if (delayMin !== null) {
              await chrome.storage.session.set({ [STORAGE_KEYS.RETRY_ATTEMPT]: attempt + 1 });
              await chrome.alarms.create(ALARM_OFFLINE_RETRY, { delayInMinutes: delayMin });
            } else {
              // Bounded retries exhausted for today's slot: record attempt so startup doesn't loop forever.
              await recordScheduledAttempt();
            }
          }
        } else {
          await chrome.storage.session.set({ [STORAGE_KEYS.RETRY_ATTEMPT]: 0 });
          await chrome.alarms.clear(ALARM_OFFLINE_RETRY);
          if (rawMsg.result.mode === 'sync' && rawMsg.result.status !== 'idle') {
            await recordScheduledAttempt();
            if (
              config.scheduleEnabled &&
              (config.scheduleMode === 'once_daily' || config.scheduleMode === 'interval')
            ) {
              await ensureDailyAlarm(config, Date.now());
            }
          }
          if (rawMsg.result.status === 'up_to_date') {
            await clearBlockingNotifEpisodes();
          } else if (rawMsg.result.status === 'partial_error') {
            await clearBlockingNotifEpisodes([
              'auth',
              'fsaa_permission',
              'folder_selection',
              'drive_auth',
            ]);
          }
          const wroteAnyFiles =
            rawMsg.result.newFilesCount > 0 ||
            rawMsg.result.updatedFilesCount > 0 ||
            (config.fileFormatMode === 'keep_both' && rawMsg.result.allyPdfsCount > 0);
          if (config.notificationsEnabled && rawMsg.result.mode === 'sync' && wroteAnyFiles) {
            await chrome.notifications.create(NOTIF_COMPLETE_ID, {
              type: 'basic',
              iconUrl: chrome.runtime.getURL('icons/icon128.png'),
              title: 'Sync finished',
              message: buildCompletionMessage(rawMsg.result, config.fileFormatMode),
            });
          }
        }
        scheduleIdleOffscreenClose();
        return { ok: true };
      }

      // --- UI Commands from Popup & Options ---
      case 'UI_GET_STATE': {
        const [config, progress, alarm] = await Promise.all([
          loadConfig(),
          healStuckProgressIfOffscreenGone(),
          chrome.alarms.get(ALARM_DAILY_SYNC),
        ]);
        return {
          config,
          progress,
          nextScheduledAt: alarm?.scheduledTime ?? null,
        };
      }
      case 'UI_SAVE_CONFIG': {
        const updated = await saveConfig(rawMsg.patch);
        return { ok: true, config: updated };
      }
      case 'UI_SET_COURSE_PREF': {
        const updated = await saveCoursePreferences(
          { [rawMsg.courseId]: rawMsg.pref },
          { confirmSelection: true }
        );
        return { ok: true, config: updated };
      }
      case 'UI_SET_COURSE_PREFS': {
        const updated = await saveCoursePreferences(rawMsg.prefs, { confirmSelection: true });
        return { ok: true, config: updated };
      }
      case 'UI_TRIGGER_SYNC': {
        const syncMode = rawMsg.mode ?? 'sync';
        if (
          syncMode === 'sync' &&
          (!rawMsg.courseIds || rawMsg.courseIds.length === 0)
        ) {
          const config = await loadConfig();
          if (config.discoveredCourses.length > 0 && !hasEnabledCourse(config)) {
            return {
              ok: false,
              error: 'No courses selected. Choose at least one course in Settings → Courses first.',
            };
          }
          if (!config.courseSelectionConfirmed && config.discoveredCourses.length > 0) {
            await saveConfig({ courseSelectionConfirmed: true });
          }
        }
        return triggerSyncFromSw(syncMode, {
          courseIds: rawMsg.courseIds,
          forceVerify: rawMsg.forceVerify,
        });
      }
      case 'UI_DISCOVER_COURSES': {
        const res = await dispatchOffscreenCommand({ type: 'OFFSCREEN_DISCOVER_COURSES' });
        return toTriggerResponse(res);
      }
      case 'UI_CANCEL_SYNC': {
        // Cancel Offscreen FIRST so the sync sees AbortError (never a tab-closed network error!),
        // then cancel in-flight downloads & redirect probes, then release the temporary bridge tab.
        if (await hasOffscreenDocument()) {
          await chrome.runtime.sendMessage({ type: 'OFFSCREEN_CANCEL_SYNC' } satisfies OffscreenCommand).catch(() => {});
        } else {
          await healStuckProgressIfOffscreenGone();
        }
        await cancelAllPendingDownloads();
        cancelAllActiveRedirectResolvers();
        await releaseCreatedMoodleBridgeTab();
        return { ok: true };
      }
      case 'UI_OPEN_RECOVERY_TAB': {
        const url =
          rawMsg.action === 'moodle-login'
            ? MOODLE_COURSES_URL
            : rawMsg.action === 'pick-fsaa'
              ? chrome.runtime.getURL('options/index.html?action=pick-fsaa')
              : chrome.runtime.getURL('options/index.html?action=regrant-fsaa');
        await chrome.tabs.create({ url });
        return { ok: true };
      }
      case 'UI_CLEAR_CACHE': {
        const updated = await enqueue('config', async () => {
          await assertNoActiveSync('Cannot clear sync cache while a sync is running. Cancel it first.');
          const current = await loadConfig();
          const destKey = computeDestinationKey(current);
          const next: SyncConfig = {
            ...current,
            coursePreferences: stripFolderPins(current.coursePreferences ?? {}),
            schemaVersion: 2,
          };
          await persistConfig(next);
          await clearDestinationSyncCache(destKey, {
            clearDriveCache: current.destinationMode === 'google_drive',
          });

          // Record destination clear watermark so DownloadsAdapter does not re-adopt pre-clear files
          let maxDownloadId: number | undefined;
          if (current.destinationMode === 'downloads' && typeof chrome.downloads?.search === 'function') {
            try {
              const allDl = await chrome.downloads.search({});
              for (const it of allDl ?? []) {
                if (typeof it?.id === 'number' && (maxDownloadId === undefined || it.id > maxDownloadId)) {
                  maxDownloadId = it.id;
                }
              }
            } catch {
              // Ignore
            }
          }
          const localRes = await chrome.storage.local.get([
            STORAGE_KEYS.CACHE_CLEARED_AT_BY_DEST,
            STORAGE_KEYS.LAST_SUCCESS_BY_DEST,
            STORAGE_KEYS.DAILY_SUMMARY,
          ]);
          const prevCleared =
            (localRes[STORAGE_KEYS.CACHE_CLEARED_AT_BY_DEST] as Record<string, unknown> | undefined) ?? {};
          const prevLastByDest = {
            ...((localRes[STORAGE_KEYS.LAST_SUCCESS_BY_DEST] as Record<string, number> | undefined) ?? {}),
          };
          delete prevLastByDest[destKey];
          const savedDaily = localRes[STORAGE_KEYS.DAILY_SUMMARY] as PersistedDailySummary | undefined;

          await chrome.storage.local.set({
            [STORAGE_KEYS.CACHE_CLEARED_AT_BY_DEST]: {
              ...prevCleared,
              [destKey]: { at: Date.now(), ...(maxDownloadId !== undefined ? { maxDownloadId } : {}) },
            },
            [STORAGE_KEYS.LAST_SUCCESS_BY_DEST]: prevLastByDest,
          });
          await Promise.all([
            chrome.storage.local.remove(STORAGE_KEYS.LAST_SUCCESS_AT).catch(() => {}),
            !savedDaily || !savedDaily.destinationKey || savedDaily.destinationKey === destKey
              ? chrome.storage.local.remove(STORAGE_KEYS.DAILY_SUMMARY).catch(() => {})
              : Promise.resolve(),
          ]);
          await enqueue('progress', async () => {
            await chrome.storage.session.set({ [STORAGE_KEYS.PROGRESS]: INITIAL_PROGRESS });
            await updateActionBadge(INITIAL_PROGRESS);
          });
          return next;
        });
        return { ok: true, config: updated };
      }
      case 'UI_ACK_BADGE': {
        const progress = await loadProgress();
        // Clear green new-file count badge and acknowledged non-blocking partial_error `!` badge once user views the Popup
        if (
          progress.status === 'up_to_date' ||
          progress.status === 'idle' ||
          progress.status === 'partial_error'
        ) {
          await chrome.action.setBadgeText({ text: '' }).catch(() => {});
        }
        return { ok: true };
      }
      case 'UI_OPEN_DESTINATION': {
        const config = await loadConfig();
        if (config.destinationMode === 'downloads') {
          if (typeof chrome.downloads?.show === 'function') {
            const progress = await loadProgress();
            const latestId = await findLatestDownloadIdForSubfolder(config, progress);
            if (latestId !== null) {
              chrome.downloads.show(latestId);
              return { ok: true };
            }
          }
          if (typeof chrome.downloads?.showDefaultFolder === 'function') {
            chrome.downloads.showDefaultFolder();
            return { ok: true };
          }
          await chrome.tabs.create({ url: 'chrome://downloads/' });
          return { ok: true };
        }
        if (config.destinationMode === 'google_drive' && config.googleDriveFolderId) {
          const url = appendGoogleAuthUser(
            `https://drive.google.com/drive/folders/${encodeURIComponent(config.googleDriveFolderId)}`,
            config.googleConnectedEmail
          );
          await chrome.tabs.create({ url });
          return { ok: true };
        }
        await chrome.runtime.openOptionsPage();
        return { ok: true };
      }
      case 'UI_OPEN_FILE': {
        const config = await loadConfig();
        return handleOpenSyncedFile(config, rawMsg.path, rawMsg.remoteId);
      }
      case 'UI_GOOGLE_CONNECT': {
        const config = await loadConfig();
        const token = await getGoogleAccessToken(config, true);
        if (!token) {
          return { ok: false, error: 'Google sign-in was cancelled or unavailable.' };
        }
        const user = await fetchConnectedGoogleUser(token);
        const updated = await saveConfig({
          googleConnected: true,
          googleConnectedEmail: user.emailAddress,
          googleConnectedName: user.displayName,
        });
        await clearBlockingNotifEpisodes(['drive_auth']);
        return { ok: true, config: updated };
      }
      case 'UI_GOOGLE_DISCONNECT': {
        const config = await loadConfig();
        if (config.destinationMode === 'google_drive') {
          await assertNoActiveSync(DEST_CHANGE_WHILE_SYNCING_ERROR);
        }
        await disconnectAndRevokeGoogleAuth(config);
        await clearDriveCacheStore().catch(() => {});
        const updated = await saveConfig({
          googleConnected: false,
          googleConnectedEmail: null,
          googleConnectedName: null,
          googleDriveFolderId: null,
          googleDriveFolderName: null,
          googleDriveSharedDriveId: null,
          destinationMode:
            config.destinationMode === 'google_drive' ? 'downloads' : config.destinationMode,
        });
        return { ok: true, config: updated };
      }
      case 'UI_GOOGLE_CREATE_DEFAULT_FOLDER': {
        await assertNoActiveSync(DEST_CHANGE_WHILE_SYNCING_ERROR);
        const config = await loadConfig();
        const token = await getGoogleAccessToken(config, true);
        if (!token) {
          return { ok: false, error: 'Please connect Google Drive first.' };
        }
        const folder = await createDefaultDriveRootFolder(
          {
            getAccessToken: (interactive: boolean) => getGoogleAccessToken(config, interactive),
            invalidateAccessToken: (stale: string) => invalidateGoogleAccessToken(stale),
          },
          'UCL_Moodle_Sync'
        );
        await clearDriveCacheStore().catch(() => {});
        const updated = await saveConfig({
          destinationMode: 'google_drive',
          googleDriveFolderId: folder.id,
          googleDriveFolderName: folder.name,
          googleDriveSharedDriveId: null,
        });
        return { ok: true, config: updated };
      }
      case 'UI_GOOGLE_OPEN_PICKER': {
        await assertNoActiveSync(DEST_CHANGE_WHILE_SYNCING_ERROR);
        const config = await loadConfig();
        const token = await getGoogleAccessToken(config, true);
        if (!token) {
          return { ok: false, error: 'Please connect Google Drive first.' };
        }
        const baseUrl = config.googlePickerBaseUrl.trim();
        if (!baseUrl) {
          return {
            ok: false,
            error:
              'Hosted Picker URL is unavailable in this build. Use "Use UCL_Moodle_Sync" instead.',
          };
        }
        const pickerPageUrl = baseUrl.endsWith('.html')
          ? baseUrl
          : `${baseUrl.replace(/\/+$/, '')}/picker.html`;
        const nonceRec = await createPickerSessionNonce(
          pickerPageUrl,
          loadSessionPickerNonces,
          saveSessionPickerNonces
        );
        const launchUrl = buildHostedPickerUrl(
          pickerPageUrl,
          chrome.runtime.id,
          nonceRec.nonce,
          config.googleGcpProjectNumber.trim() || undefined,
          config.googlePickerApiKey.trim() || undefined
        );
        await chrome.windows.create({
          url: launchUrl,
          type: 'popup',
          width: 820,
          height: 620,
        });
        return { ok: true };
      }
      case 'UI_RESET_ALL_DATA': {
        const config = await loadConfig();
        await disconnectAndRevokeGoogleAuth(config).catch(() => {});
        // Cancel Offscreen BEFORE releasing the bridge tab or closing the document.
        const hadOffscreen = await hasOffscreenDocument();
        if (hadOffscreen) {
          await chrome.runtime.sendMessage({ type: 'OFFSCREEN_CANCEL_SYNC' } satisfies OffscreenCommand).catch(() => {});
        }
        await cancelAllPendingDownloads().catch(() => {});
        cancelAllActiveRedirectResolvers();
        if (hadOffscreen) {
          await chrome.offscreen.closeDocument().catch(() => {});
        }
        await releaseCreatedMoodleBridgeTab();
        await forceRestoreDownloadsUi();
        await enqueue('config', async () => {
          await chrome.alarms.clearAll();
          await chrome.storage.local.clear();
          await chrome.storage.session.clear();
        });
        await clearAllDbStores().catch(() => {});
        earlyCompletedDownloads.clear();
        // Defaults have scheduleEnabled=true: re-create the daily alarm (with a fresh persisted jitter)
        const fresh = await saveConfig({ scheduleJitterMinutes: generateScheduleJitterMinutes() });
        await ensureDailyAlarm(fresh);
        await updateActionBadge(INITIAL_PROGRESS);
        return { ok: true, config: fresh };
      }
      case 'MOODLE_SESSION_READY': {
        if (sender?.id && sender.id !== chrome.runtime.id) {
          return { ok: false, resumed: false };
        }
        if (sender?.url) {
          try {
            if (new URL(sender.url).origin !== MOODLE_ORIGIN) {
              return { ok: false, resumed: false };
            }
          } catch {
            return { ok: false, resumed: false };
          }
        }
        const [config, progress, pendingRes] = await Promise.all([
          loadConfig(),
          healStuckProgressIfOffscreenGone(),
          chrome.storage.local.get(STORAGE_KEYS.PENDING_AUTH_RESUME).catch(() => ({})),
        ]);
        const pendingAuth = (
          pendingRes as Record<string, { mode?: 'sync' | 'discover'; at?: number } | undefined>
        )[STORAGE_KEYS.PENDING_AUTH_RESUME];
        const hasFreshPendingAuth = Boolean(
          pendingAuth &&
            typeof pendingAuth.at === 'number' &&
            Date.now() - pendingAuth.at < 24 * 60 * 60 * 1000
        );
        const isAuthStatus =
          progress.status === 'needs_login' ||
          progress.status === 'needs_verification' ||
          progress.status === 'needs_action';
        if (!isActiveStatus(progress.status) && (isAuthStatus || hasFreshPendingAuth)) {
          try {
            chrome.notifications?.clear?.(NOTIF_AUTH_ID);
          } catch {
            // Ignore
          }
          await clearBlockingNotifEpisodes(['auth']);
          const wasDiscover =
            progress.mode === 'discover' ||
            pendingAuth?.mode === 'discover' ||
            config.discoveredCourses.length === 0;
          if (wasDiscover && (!canRunBackgroundSync(config) || progress.mode === 'discover' || pendingAuth?.mode === 'discover')) {
            await dispatchOffscreenCommand({ type: 'OFFSCREEN_DISCOVER_COURSES' });
            return { ok: true, resumed: true };
          }
          if (isDestinationConfigured(config) && canRunBackgroundSync(config)) {
            await triggerSyncFromSw('sync');
            return { ok: true, resumed: true };
          }
          if (isAuthStatus) {
            const cleared = await attachSameDaySummaryIfMatching(
              {
                status: 'idle',
                mode: null,
                authUrl: null,
                errorMessage: null,
              },
              computeDestinationKey(config)
            );
            await saveProgressGuarded(cleared, true);
          }
        }
        return { ok: true, resumed: false };
      }
      default:
        return undefined;
    }
  };

  handle()
    .then((res) => sendResponse(res))
    .catch((err: unknown) => {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    });

  return true; // Async response
});

// Cold-boot hygiene check: ensure daily alarm exists, heal any OOM-interrupted status, and restore downloads UI
void (async () => {
  try {
    const config = await loadConfig();
    if (config.scheduleEnabled) {
      const existing = await chrome.alarms.get(ALARM_DAILY_SYNC);
      if (!existing) await ensureDailyAlarm(config);
    }
    await healStuckProgressIfOffscreenGone();
    await sweepOrphanedResolvingDownloads();
    await restoreDownloadsUiIfIdle();
  } catch {
    // Ignore on cold boot
  }
})();
