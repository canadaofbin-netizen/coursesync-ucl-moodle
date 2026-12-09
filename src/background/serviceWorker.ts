import {
  ALARM_DAILY_SYNC,
  ALARM_OFFLINE_RETRY,
  ALARM_WAKE_STABILIZE,
  DEFAULT_CONFIG,
  INITIAL_PROGRESS,
  MOODLE_COURSES_URL,
  OFFSCREEN_IDLE_CLOSE_MS,
  STORAGE_KEYS,
} from '../shared/constants';
import { clearAllDbStores, clearDriveCacheStore } from '../shared/db';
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
const NOTIF_COMPLETE_ID = 'coursesync-sync-complete';

let creatingOffscreen: Promise<void> | null = null;
let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;

// --- Storage Helpers (Service Worker owns all chrome.storage access) ---

async function loadConfig(): Promise<SyncConfig> {
  const res = await chrome.storage.local.get(STORAGE_KEYS.CONFIG);
  const saved = res[STORAGE_KEYS.CONFIG] as Partial<SyncConfig> | undefined;
  return { ...DEFAULT_CONFIG, ...(saved ?? {}), schemaVersion: 1 };
}

async function saveConfig(patch: Partial<SyncConfig>): Promise<SyncConfig> {
  const current = await loadConfig();
  const next: SyncConfig = { ...current, ...patch, schemaVersion: 1 };
  await chrome.storage.local.set({ [STORAGE_KEYS.CONFIG]: next });
  await ensureDailyAlarm(next);
  return next;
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
    lastSuccessAt,
    ...(saved ?? {}),
  };
}

async function saveProgress(patch: Partial<SyncProgressState>): Promise<SyncProgressState> {
  const current = await loadProgress();
  const next: SyncProgressState = { ...current, ...patch };
  await chrome.storage.session.set({ [STORAGE_KEYS.PROGRESS]: next });
  if (next.lastSuccessAt && next.lastSuccessAt !== current.lastSuccessAt) {
    await chrome.storage.local.set({ [STORAGE_KEYS.LAST_SUCCESS_AT]: next.lastSuccessAt });
  }
  await updateActionBadge(next);
  return next;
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
    if (progress.status === 'running' || progress.status === 'scanning') {
      await chrome.action.setBadgeText({ text: '...' });
      await chrome.action.setBadgeBackgroundColor({ color: '#2563EB' });
    } else if (
      progress.status === 'needs_login' ||
      progress.status === 'needs_verification' ||
      progress.status === 'needs_folder_permission' ||
      progress.status === 'drive_quota_full' ||
      progress.status === 'error'
    ) {
      await chrome.action.setBadgeText({ text: '!' });
      await chrome.action.setBadgeBackgroundColor({ color: '#DC2626' });
    } else if (progress.newFilesCount > 0 || progress.updatedFilesCount > 0) {
      const count = progress.newFilesCount + progress.updatedFilesCount;
      await chrome.action.setBadgeText({ text: count > 99 ? '99+' : String(count) });
      await chrome.action.setBadgeBackgroundColor({ color: '#059669' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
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
  const when = computeNextDailyAlarmTimestamp(config.dailyTime);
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

// --- Top-Level Synchronous Event Listeners (MV3 Compliance) ---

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

    // Wake-from-sleep deferral: if machine woke >60s late or is offline, wait for Wi-Fi
    if (isWakeFromSleepAlarm(alarm.scheduledTime) || !navigator.onLine) {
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

// Top-level synchronous download completion listener (survives SW restarts via chrome.storage.session)
chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state || (delta.state.current !== 'complete' && delta.state.current !== 'interrupted')) {
    return;
  }
  const pending = await getPendingDownloads();
  const key = String(delta.id);
  const record = pending[key];
  if (!record) return;

  delete pending[key];
  await setPendingDownloads(pending);

  try {
    await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_DOWNLOAD_COMPLETED',
      requestId: record.requestId,
      downloadId: delta.id,
      state: delta.state.current,
      error: delta.error?.current,
    } satisfies OffscreenCommand);
  } catch {
    // Offscreen may have closed on cancellation
  }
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
  } else if (notificationId === NOTIF_COMPLETE_ID || notificationId === NOTIF_QUOTA_ID) {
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
      case 'RPC_UPDATE_PROGRESS': {
        return saveProgress(rawMsg.progress);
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
        try {
          const downloadId = await chrome.downloads.download({
            url: rawMsg.blobUrl,
            filename: rawMsg.filename,
            conflictAction: rawMsg.conflictAction,
            saveAs: false,
          });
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
        await saveProgress({
          status: 'drive_quota_full',
          errorMessage: 'Google Drive storage is full. Free up space in Drive and retry.',
          finishedAt: Date.now(),
        });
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
      case 'RPC_NOTIFY_AUTH_REQUIRED': {
        const config = await loadConfig();
        await saveProgress({
          status: rawMsg.reason,
          authUrl: rawMsg.url,
          finishedAt: Date.now(),
        });
        if (config.notificationsEnabled) {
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
        await saveProgress({
          status: 'needs_folder_permission',
          finishedAt: Date.now(),
        });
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
        await saveProgress(rawMsg.result);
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
          loadProgress(),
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
        if (await hasOffscreenDocument()) {
          await chrome.runtime.sendMessage({ type: 'OFFSCREEN_CANCEL_SYNC' } satisfies OffscreenCommand).catch(() => {});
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
      case 'UI_GOOGLE_CONNECT': {
        const config = await loadConfig();
        const token = await getGoogleAccessToken(config, true);
        if (!token) {
          return { ok: false, error: 'Google sign-in was cancelled or unavailable.' };
        }
        const user = await fetchConnectedGoogleUser(token);
        const updated = await saveConfig({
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

// Cold-boot hygiene check: ensure daily alarm exists and downloads UI isn't stuck disabled after crash
void (async () => {
  try {
    const config = await loadConfig();
    if (config.scheduleEnabled) {
      const existing = await chrome.alarms.get(ALARM_DAILY_SYNC);
      if (!existing) await ensureDailyAlarm(config);
    }
    await restoreDownloadsUiIfIdle();
  } catch {
    // Ignore on cold boot
  }
})();
