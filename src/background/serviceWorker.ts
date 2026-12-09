import {
  ALARM_DAILY_SYNC,
  ALARM_OFFLINE_RETRY,
  ALARM_WAKE_STABILIZE,
  AUTH_NOTIF_COOLDOWN_MS,
  DEFAULT_CONFIG,
  INITIAL_PROGRESS,
  MOODLE_COURSES_URL,
  OFFSCREEN_IDLE_CLOSE_MS,
  STORAGE_KEYS,
} from '../shared/constants';
import { clearAllDbStores, clearDriveCacheStore, clearSyncCachesOnly } from '../shared/db';
import { KEEPALIVE_PORT_NAME } from '../shared/messaging';
import type {
  OffscreenCommand,
  PendingDownloadRecord,
  SwRpcRequest,
  SyncConfig,
  SyncProgressState,
  UiToSwMessage,
} from '../shared/types';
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
  computeNextDailyAlarmTimestamp,
  getNextOfflineRetryDelayMinutes,
  isMissedTodaysSchedule,
  isWakeFromSleepAlarm,
} from './scheduler';

const OFFSCREEN_DOCUMENT_PATH = 'offscreen/offscreen.html';
const NOTIF_AUTH_ID = 'coursesync-auth-required';
const NOTIF_FSAA_ID = 'coursesync-fsaa-permission';
const NOTIF_QUOTA_ID = 'coursesync-drive-quota';
const NOTIF_DRIVE_AUTH_ID = 'coursesync-drive-auth';
const NOTIF_COMPLETE_ID = 'coursesync-sync-complete';

let creatingOffscreen: Promise<void> | null = null;
let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;

// Promise-based serializer queues preventing RMW races on config, progress, and pendingDownloads
let configQueue: Promise<unknown> = Promise.resolve();
let progressQueue: Promise<unknown> = Promise.resolve();
let pendingDownloadsQueue: Promise<unknown> = Promise.resolve();

// In-memory fast-path map for tiny local blob downloads that fire onChanged before storage write finishes
const earlyCompletedDownloads = new Map<
  number,
  { state: 'complete' | 'interrupted'; error?: string }
>();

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

// --- Storage Helpers (Service Worker owns all chrome.storage access) ---

async function loadConfig(): Promise<SyncConfig> {
  const res = await chrome.storage.local.get(STORAGE_KEYS.CONFIG);
  const saved = res[STORAGE_KEYS.CONFIG] as Partial<SyncConfig> | undefined;
  return { ...DEFAULT_CONFIG, ...(saved ?? {}), schemaVersion: 1 };
}

async function saveConfig(patch: Partial<SyncConfig>): Promise<SyncConfig> {
  return enqueue('config', async () => {
    const current = await loadConfig();
    const jitter =
      patch.scheduleJitterMinutes ??
      current.scheduleJitterMinutes ??
      Math.floor(Math.random() * 11); // Deterministic per-install 0-10 min jitter
    const next: SyncConfig = {
      ...current,
      ...patch,
      scheduleJitterMinutes: jitter,
      schemaVersion: 1,
    };

    const destChanged =
      next.destinationMode !== current.destinationMode ||
      next.downloadsSubfolder !== current.downloadsSubfolder ||
      next.fsaaFolderName !== current.fsaaFolderName ||
      next.googleDriveFolderId !== current.googleDriveFolderId;

    await chrome.storage.local.set({ [STORAGE_KEYS.CONFIG]: next });

    if (destChanged) {
      // Clear journal & index caches on destination switch (preserving Candidate Number locks)
      await clearSyncCachesOnly().catch(() => {});
    }

    const scheduleChanged =
      next.scheduleEnabled !== current.scheduleEnabled ||
      next.dailyTime !== current.dailyTime ||
      next.scheduleJitterMinutes !== current.scheduleJitterMinutes;
    if (scheduleChanged) {
      await ensureDailyAlarm(next);
    }
    return next;
  });
}

async function loadProgress(): Promise<SyncProgressState> {
  const [sess, local] = await Promise.all([
    chrome.storage.session.get(STORAGE_KEYS.PROGRESS),
    chrome.storage.local.get(STORAGE_KEYS.LAST_SUCCESS_AT),
  ]);
  const saved = sess[STORAGE_KEYS.PROGRESS] as Partial<SyncProgressState> | undefined;
  const lastSuccessAt = (local[STORAGE_KEYS.LAST_SUCCESS_AT] as number | undefined) ?? null;
  return {
    ...INITIAL_PROGRESS,
    ...(saved ?? {}),
    lastSuccessAt: saved?.lastSuccessAt ?? lastSuccessAt,
  };
}

async function saveProgress(
  patch: Partial<SyncProgressState>,
  isTerminal = false
): Promise<SyncProgressState> {
  return enqueue('progress', async () => {
    const current = await loadProgress();

    // Drop late fire-and-forget `running`/`scanning` heartbeats arriving after a terminal state
    if (
      !isTerminal &&
      (patch.status === 'running' || patch.status === 'scanning') &&
      current.finishedAt !== null &&
      patch.startedAt !== undefined &&
      patch.startedAt !== null &&
      current.startedAt !== null &&
      patch.startedAt <= current.startedAt
    ) {
      return current;
    }

    // NEVER overwrite a valid lastSuccessAt with null (protects "Last sync" on Scan/Cancel/Error)
    const preservedLastSuccessAt =
      patch.lastSuccessAt !== undefined && patch.lastSuccessAt !== null
        ? patch.lastSuccessAt
        : current.lastSuccessAt;

    const next: SyncProgressState = {
      ...current,
      ...patch,
      lastSuccessAt: preservedLastSuccessAt,
    };
    await chrome.storage.session.set({ [STORAGE_KEYS.PROGRESS]: next });
    if (next.lastSuccessAt && next.lastSuccessAt !== current.lastSuccessAt) {
      await chrome.storage.local.set({ [STORAGE_KEYS.LAST_SUCCESS_AT]: next.lastSuccessAt });
    }
    await updateActionBadge(next);
    return next;
  });
}

async function shouldShowThrottledAuthNotification(): Promise<boolean> {
  const res = await chrome.storage.local.get(STORAGE_KEYS.LAST_AUTH_NOTIF_AT);
  const lastAt = Number(res[STORAGE_KEYS.LAST_AUTH_NOTIF_AT] ?? 0);
  if (Date.now() - lastAt < AUTH_NOTIF_COOLDOWN_MS) {
    return false;
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.LAST_AUTH_NOTIF_AT]: Date.now() });
  return true;
}

async function clearAuthNotificationThrottle(): Promise<void> {
  await chrome.storage.local.remove(STORAGE_KEYS.LAST_AUTH_NOTIF_AT).catch(() => {});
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
    if (progress.status === 'running' || progress.status === 'scanning') {
      await chrome.action.setBadgeText({ text: '...' });
      await chrome.action.setBadgeBackgroundColor({ color: '#2563EB' });
      const counter =
        progress.totalItems > 0 ? ` (${progress.completedItems}/${progress.totalItems})` : '';
      await chrome.action.setTitle?.({
        title: `CourseSync — ${progress.status === 'scanning' ? 'Scanning' : 'Syncing'} UCL Moodle${counter}`,
      });
    } else if (
      progress.status === 'needs_login' ||
      progress.status === 'needs_verification' ||
      progress.status === 'needs_folder_permission' ||
      progress.status === 'needs_folder_selection' ||
      progress.status === 'needs_google_auth' ||
      progress.status === 'drive_quota_full' ||
      progress.status === 'partial_error' ||
      progress.status === 'error'
    ) {
      await chrome.action.setBadgeText({ text: '!' });
      await chrome.action.setBadgeBackgroundColor({ color: '#DC2626' });
      const labelMap: Record<string, string> = {
        needs_login: 'UCL Moodle sign-in required',
        needs_verification: 'UCL Moodle verification required',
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
    } else if (progress.newFilesCount > 0 || progress.updatedFilesCount > 0) {
      const count = progress.newFilesCount + progress.updatedFilesCount;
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
  idleCloseTimer = setTimeout(async () => {
    idleCloseTimer = null;
    try {
      const progress = await loadProgress();
      const pending = await getPendingDownloads();
      if (
        progress.status === 'running' ||
        progress.status === 'scanning' ||
        Object.keys(pending).length > 0
      ) {
        return; // Never close while sync or chrome.downloads blob URLs are active
      }
      if (await hasOffscreenDocument()) {
        await chrome.offscreen.closeDocument();
      }
    } catch {
      // Ignore
    }
  }, OFFSCREEN_IDLE_CLOSE_MS);
}

// --- Scheduling ---

async function ensureDailyAlarm(config: SyncConfig): Promise<void> {
  if (!config.scheduleEnabled) {
    await chrome.alarms.clear(ALARM_DAILY_SYNC);
    return;
  }
  const when = computeNextDailyAlarmTimestamp(config.dailyTime, new Date(), config.scheduleJitterMinutes ?? 0);
  await chrome.alarms.create(ALARM_DAILY_SYNC, { when });
}

async function dispatchOffscreenCommand(cmd: OffscreenCommand): Promise<unknown> {
  await ensureOffscreenDocument();
  return chrome.runtime.sendMessage(cmd);
}

async function triggerSyncFromSw(
  mode: 'sync' | 'scan',
  opts: { courseIds?: number[]; forceVerify?: boolean; forceRebuildIndex?: boolean } = {}
): Promise<void> {
  await dispatchOffscreenCommand({
    type: 'OFFSCREEN_START_SYNC',
    mode,
    courseIds: opts.courseIds,
    forceVerify: opts.forceVerify,
    forceRebuildIndex: opts.forceRebuildIndex,
  });
}

async function restoreDownloadsUiIfIdle(): Promise<void> {
  try {
    const progress = await loadProgress();
    if (progress.status !== 'running' && chrome.downloads?.setUiOptions) {
      await chrome.downloads.setUiOptions({ enabled: true });
    }
  } catch {
    // Ignore on browsers without downloads.ui support
  }
}

async function healStuckProgressIfOffscreenGone(): Promise<SyncProgressState> {
  const progress = await loadProgress();
  if (
    (progress.status === 'running' || progress.status === 'scanning') &&
    !(await hasOffscreenDocument())
  ) {
    await setPendingDownloads({}).catch(() => {});
    await restoreDownloadsUiIfIdle();
    return saveProgress(
      {
        status: 'idle',
        mode: null,
        currentCourse: null,
        currentStep: 'Previous sync was interrupted by the browser',
        finishedAt: Date.now(),
      },
      true
    );
  }
  return progress;
}

chrome.runtime.onInstalled.addListener(async () => {
  const config = await loadConfig();
  await ensureDailyAlarm(config);
  await restoreDownloadsUiIfIdle();
});

chrome.runtime.onStartup.addListener(async () => {
  const config = await loadConfig();
  await ensureDailyAlarm(config);
  await restoreDownloadsUiIfIdle();

  if (config.scheduleEnabled && config.catchUpOnWakeOrStartup) {
    const progress = await loadProgress();
    if (isMissedTodaysSchedule(config.dailyTime, progress.lastSuccessAt)) {
      // Defer slightly via alarm (never SW setTimeout) to allow Wi-Fi association on boot
      await chrome.alarms.create(ALARM_WAKE_STABILIZE, { delayInMinutes: 0.5 });
    }
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  const config = await loadConfig();

  if (alarm.name === ALARM_DAILY_SYNC) {
    // Immediately schedule tomorrow's exact wall-clock local alarm
    await ensureDailyAlarm(config);
    if (!config.scheduleEnabled) return;

    // Wake-from-sleep deferral: if machine woke >60s late, respect catchUpOnWakeOrStartup setting
    if (isWakeFromSleepAlarm(alarm.scheduledTime)) {
      if (!config.catchUpOnWakeOrStartup) return;
      await chrome.alarms.create(ALARM_WAKE_STABILIZE, { delayInMinutes: 0.5 });
      return;
    }
    if (!navigator.onLine) {
      await chrome.alarms.create(ALARM_WAKE_STABILIZE, { delayInMinutes: 0.5 });
      return;
    }

    await chrome.storage.session.set({ [STORAGE_KEYS.RETRY_ATTEMPT]: 0 });
    await triggerSyncFromSw('sync').catch(() => {});
    return;
  }

  if (alarm.name === ALARM_WAKE_STABILIZE || alarm.name === ALARM_OFFLINE_RETRY) {
    if (!config.scheduleEnabled) return;
    if (!navigator.onLine) {
      const res = await chrome.storage.session.get(STORAGE_KEYS.RETRY_ATTEMPT);
      const attempt = Number(res[STORAGE_KEYS.RETRY_ATTEMPT] ?? 0);
      const delayMin = getNextOfflineRetryDelayMinutes(attempt);
      if (delayMin !== null) {
        await chrome.storage.session.set({ [STORAGE_KEYS.RETRY_ATTEMPT]: attempt + 1 });
        await chrome.alarms.create(ALARM_OFFLINE_RETRY, { delayInMinutes: delayMin });
      }
      return;
    }
    await triggerSyncFromSw('sync').catch(() => {});
  }
});

// Top-level synchronous download completion listener (serialized + race-proof against instant local blobs)
chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state || (delta.state.current !== 'complete' && delta.state.current !== 'interrupted')) {
    return;
  }
  const state = delta.state.current;
  const error = delta.error?.current;

  void enqueue('downloads', async () => {
    const pending = await getPendingDownloads();
    const key = String(delta.id);
    const record = pending[key];
    if (!record) {
      // Early-completion race: download finished before RPC_DOWNLOAD_BLOB finished persisting pending record
      earlyCompletedDownloads.set(delta.id, { state, error });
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
  } else if (
    notificationId === NOTIF_COMPLETE_ID ||
    notificationId === NOTIF_QUOTA_ID ||
    notificationId === NOTIF_DRIVE_AUTH_ID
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

// Unified Message Bus: handles both SW RPCs from Offscreen and UI commands from Popup/Options
chrome.runtime.onMessage.addListener((rawMsg: SwRpcRequest | UiToSwMessage, _sender, sendResponse) => {
  const handle = async (): Promise<unknown> => {
    switch (rawMsg.type) {
      // --- SW RPCs called by Offscreen Document ---
      case 'RPC_GET_CONFIG': {
        return loadConfig();
      }
      case 'RPC_SAVE_COURSES': {
        return saveConfig({
          discoveredCourses: rawMsg.courses,
          lastCourseDiscoveryAt: Date.now(),
        });
      }
      case 'RPC_SAVE_COURSE_PREFERENCES': {
        return saveConfig({
          coursePreferences: rawMsg.coursePreferences,
        });
      }
      case 'RPC_UPDATE_PROGRESS': {
        return saveProgress(rawMsg.progress, false);
      }
      case 'RPC_DISCOVERY_FINISHED': {
        await saveProgress(rawMsg.progress, true);
        scheduleIdleOffscreenClose();
        return { ok: true };
      }
      case 'RPC_SET_DOWNLOADS_UI': {
        try {
          if (chrome.downloads?.setUiOptions) {
            await chrome.downloads.setUiOptions({ enabled: rawMsg.enabled });
          }
        } catch {
          // Graceful no-op if unsupported
        }
        return { ok: true };
      }
      case 'RPC_DOWNLOAD_BLOB': {
        return enqueue('downloads', async () => {
          try {
            const downloadId = await chrome.downloads.download({
              url: rawMsg.blobUrl,
              filename: rawMsg.filename,
              conflictAction: rawMsg.conflictAction,
              saveAs: false,
            });

            // Fast-path 1: onChanged already fired before this line executed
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
          }
        });
      }
      case 'RPC_SEARCH_DOWNLOAD': {
        const items = await chrome.downloads.search({ id: rawMsg.downloadId });
        return { exists: Boolean(items[0]?.exists) };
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
      case 'RPC_NOTIFY_DRIVE_QUOTA_FULL': {
        const config = await loadConfig();
        await saveProgress(
          {
            status: 'drive_quota_full',
            errorMessage: 'Google Drive storage is full. Free up space in Drive and retry.',
            finishedAt: Date.now(),
          },
          true
        );
        if (config.notificationsEnabled) {
          await chrome.notifications.create(NOTIF_QUOTA_ID, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: 'Google Drive Storage Full',
            message: 'CourseSync paused because your Google Drive storage quota is full.',
            priority: 2,
          });
        }
        scheduleIdleOffscreenClose();
        return { ok: true };
      }
      case 'RPC_NOTIFY_DRIVE_AUTH_EXPIRED': {
        const config = await loadConfig();
        await saveProgress(
          {
            status: 'needs_google_auth',
            errorMessage: 'Google Drive authorization expired. Reconnect Google Drive in Settings.',
            finishedAt: Date.now(),
          },
          true
        );
        if (config.notificationsEnabled) {
          await chrome.notifications.create(NOTIF_DRIVE_AUTH_ID, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: 'Google Drive Sign-In Needed',
            message: 'Your Google Drive connection expired. Click to reconnect in CourseSync Settings.',
            priority: 2,
          });
        }
        scheduleIdleOffscreenClose();
        return { ok: true };
      }
      case 'RPC_NOTIFY_AUTH_REQUIRED': {
        const config = await loadConfig();
        await saveProgress(
          {
            status: rawMsg.reason,
            authUrl: rawMsg.url,
            finishedAt: Date.now(),
          },
          true
        );
        if (config.notificationsEnabled && (await shouldShowThrottledAuthNotification())) {
          const isCf = rawMsg.reason === 'needs_verification';
          await chrome.notifications.create(NOTIF_AUTH_ID, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: isCf
              ? 'UCL Moodle Verification Needed'
              : 'UCL Moodle Sign-In Needed',
            message: isCf
              ? 'Click to open UCL Moodle and complete verification, then resume sync.'
              : 'Your UCL Moodle session expired. Click to sign in and resume sync.',
            priority: 2,
          });
        }
        scheduleIdleOffscreenClose();
        return { ok: true };
      }
      case 'RPC_NOTIFY_FSAA_PERMISSION_REQUIRED': {
        const config = await loadConfig();
        await saveProgress(
          {
            status: 'needs_folder_permission',
            finishedAt: Date.now(),
          },
          true
        );
        if (config.notificationsEnabled) {
          await chrome.notifications.create(NOTIF_FSAA_ID, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: 'Local Folder Permission Needed',
            message: 'Click to re-authorize your selected local folder and resume CourseSync.',
            priority: 2,
          });
        }
        scheduleIdleOffscreenClose();
        return { ok: true };
      }
      case 'RPC_SYNC_FINISHED': {
        await saveProgress(rawMsg.result, true);
        const config = await loadConfig();
        if (rawMsg.hadNetworkError) {
          const res = await chrome.storage.session.get(STORAGE_KEYS.RETRY_ATTEMPT);
          const attempt = Number(res[STORAGE_KEYS.RETRY_ATTEMPT] ?? 0);
          const delayMin = getNextOfflineRetryDelayMinutes(attempt);
          if (delayMin !== null) {
            await chrome.storage.session.set({ [STORAGE_KEYS.RETRY_ATTEMPT]: attempt + 1 });
            await chrome.alarms.create(ALARM_OFFLINE_RETRY, { delayInMinutes: delayMin });
          }
        } else {
          await chrome.storage.session.set({ [STORAGE_KEYS.RETRY_ATTEMPT]: 0 });
          await chrome.alarms.clear(ALARM_OFFLINE_RETRY);
          if (rawMsg.result.status === 'up_to_date') {
            await clearAuthNotificationThrottle();
          }
          if (
            config.notificationsEnabled &&
            rawMsg.result.mode === 'sync' &&
            (rawMsg.result.newFilesCount > 0 || rawMsg.result.updatedFilesCount > 0)
          ) {
            await chrome.notifications.create(NOTIF_COMPLETE_ID, {
              type: 'basic',
              iconUrl: chrome.runtime.getURL('icons/icon128.png'),
              title: 'CourseSync Complete',
              message: `Synced ${rawMsg.result.newFilesCount} new, ${rawMsg.result.updatedFilesCount} updated, and ${rawMsg.result.allyPdfsCount} Ally PDFs.`,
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
      case 'UI_TRIGGER_SYNC': {
        await triggerSyncFromSw(rawMsg.mode, {
          courseIds: rawMsg.courseIds,
          forceVerify: rawMsg.forceVerify,
          forceRebuildIndex: rawMsg.forceRebuildIndex,
        });
        return { ok: true };
      }
      case 'UI_DISCOVER_COURSES': {
        await dispatchOffscreenCommand({ type: 'OFFSCREEN_DISCOVER_COURSES' });
        return { ok: true };
      }
      case 'UI_CANCEL_SYNC': {
        // Cancel any in-flight Chrome downloads cleanly and clear pending records
        await enqueue('downloads', async () => {
          const pending = await getPendingDownloads();
          for (const rec of Object.values(pending)) {
            await chrome.downloads.cancel(rec.downloadId).catch(() => {});
          }
          await setPendingDownloads({});
          earlyCompletedDownloads.clear();
        });
        if (await hasOffscreenDocument()) {
          await chrome.runtime.sendMessage({ type: 'OFFSCREEN_CANCEL_SYNC' } satisfies OffscreenCommand).catch(() => {});
        } else {
          await healStuckProgressIfOffscreenGone();
        }
        return { ok: true };
      }
      case 'UI_OPEN_RECOVERY_TAB': {
        const url =
          rawMsg.action === 'moodle-login'
            ? MOODLE_COURSES_URL
            : chrome.runtime.getURL('options/index.html?action=regrant-fsaa');
        await chrome.tabs.create({ url });
        return { ok: true };
      }
      case 'UI_ACK_BADGE': {
        const progress = await loadProgress();
        // Clear green new-file count badge once user views the Popup; keep red `!` and blue `...`
        if (progress.status === 'up_to_date' || progress.status === 'idle') {
          await chrome.action.setBadgeText({ text: '' }).catch(() => {});
        }
        return { ok: true };
      }
      case 'UI_OPEN_DESTINATION': {
        const config = await loadConfig();
        if (config.destinationMode === 'downloads') {
          if (typeof chrome.downloads?.showDefaultFolder === 'function') {
            chrome.downloads.showDefaultFolder();
            return { ok: true };
          }
          await chrome.tabs.create({ url: 'chrome://downloads/' });
          return { ok: true };
        }
        if (config.destinationMode === 'google_drive' && config.googleDriveFolderId) {
          await chrome.tabs.create({
            url: `https://drive.google.com/drive/folders/${encodeURIComponent(config.googleDriveFolderId)}`,
          });
          return { ok: true };
        }
        await chrome.runtime.openOptionsPage();
        return { ok: true };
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
        return { ok: true, config: updated };
      }
      case 'UI_GOOGLE_DISCONNECT': {
        const config = await loadConfig();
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
        const config = await loadConfig();
        const token = await getGoogleAccessToken(config, true);
        if (!token) {
          return { ok: false, error: 'Please connect Google Drive first.' };
        }
        const folder = await createDefaultDriveRootFolder(token, 'UCL_Moodle_Sync');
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
              'Hosted Picker URL is not configured yet. Use "Create Default Folder" or set your Hosted Picker URL below.',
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
        if (await hasOffscreenDocument()) {
          await chrome.runtime.sendMessage({ type: 'OFFSCREEN_CANCEL_SYNC' } satisfies OffscreenCommand).catch(() => {});
          await chrome.offscreen.closeDocument().catch(() => {});
        }
        await chrome.alarms.clearAll();
        await chrome.storage.local.clear();
        await chrome.storage.session.clear();
        await clearAllDbStores().catch(() => {});
        await updateActionBadge(INITIAL_PROGRESS);
        return { ok: true };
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
    await restoreDownloadsUiIfIdle();
  } catch {
    // Ignore on cold boot
  }
})();
