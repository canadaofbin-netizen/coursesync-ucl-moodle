import { DOWNLOAD_COMPLETION_TIMEOUT_MS, SYNC_WEB_LOCK_NAME } from '../shared/constants';
import { appendSyncLog, requestPersistentStorage } from '../shared/db';
import { OffscreenHeartbeat, callSwRpc } from '../shared/messaging';
import type {
  OffscreenCommand,
  OffscreenStartResponse,
  OffscreenSyncActiveResponse,
  SwRpcRequest,
  SyncConfig,
  SyncProgressState,
} from '../shared/types';
import { SyncAuthError, SyncNetworkError } from '../core/sessionDetector';
import { SyncEngine } from '../core/syncEngine';
import { createMoodleBridgeSession } from './moodleBridgeClient';
import {
  type StorageAdapter,
  isFsaaPermissionError,
  isLocalDiskFullError,
} from '../storage/adapter';
import {
  DownloadsAdapter,
  createOffscreenDownloadsTransport,
  sweepOrphanedOpfsTempFiles,
} from '../storage/downloadsAdapter';
import { FsaaAdapter } from '../storage/fsaaAdapter';
import {
  DriveAuthExpiredError,
  DriveQuotaExceededError,
  GoogleDriveAdapter,
  createSwRpcTokenProvider,
} from '../storage/googleDriveAdapter';

const heartbeat = new OffscreenHeartbeat();
let currentAbortController: AbortController | null = null;

const pendingDownloadResolvers = new Map<
  string,
  {
    resolve: (res: { downloadId: number; state: 'complete' | 'interrupted'; error?: string }) => void;
    reject: (err: Error) => void;
    cleanup: () => void;
  }
>();

function cancelPendingDownloadWait(requestId: string): void {
  const entry = pendingDownloadResolvers.get(requestId);
  if (entry) {
    entry.cleanup();
    pendingDownloadResolvers.delete(requestId);
  }
}

function waitForDownloadCompletion(
  requestId: string,
  signal?: AbortSignal
): Promise<{
  downloadId: number;
  state: 'complete' | 'interrupted';
  error?: string;
}> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Cancelled by user', 'AbortError'));
      return;
    }

    const onAbort = () => {
      cancelPendingDownloadWait(requestId);
      reject(signal?.reason ?? new DOMException('Cancelled by user', 'AbortError'));
    };

    const timer = setTimeout(() => {
      cancelPendingDownloadWait(requestId);
      reject(new SyncNetworkError('Chrome download timed out waiting for completion'));
    }, DOWNLOAD_COMPLETION_TIMEOUT_MS);

    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    pendingDownloadResolvers.set(requestId, {
      resolve: (res) => {
        cleanup();
        resolve(res);
      },
      reject: (err) => {
        cleanup();
        reject(err);
      },
      cleanup,
    });
  });
}

function buildAdapterForConfig(config: SyncConfig): StorageAdapter {
  if (config.destinationMode === 'local_fsaa') {
    return new FsaaAdapter();
  }
  if (config.destinationMode === 'google_drive') {
    return new GoogleDriveAdapter({
      rootFolderId: config.googleDriveFolderId ?? '',
      sharedDriveId: config.googleDriveSharedDriveId ?? null,
      tokenProvider: createSwRpcTokenProvider(),
    });
  }
  return new DownloadsAdapter(
    config.downloadsSubfolder,
    createOffscreenDownloadsTransport(waitForDownloadCompletion, cancelPendingDownloadWait)
  );
}

function createRunId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

/** Logging must never prevent the terminal RPC from being sent. */
async function safeAppendSyncLog(entry: Parameters<typeof appendSyncLog>[0]): Promise<void> {
  try {
    await appendSyncLog(entry);
  } catch (err) {
    console.warn('[CourseSync] appendSyncLog failed', err);
  }
}

async function isSyncLockHeld(): Promise<boolean> {
  const snapshot = await navigator.locks.query();
  return (snapshot.held ?? []).some((l) => l.name === SYNC_WEB_LOCK_NAME);
}

async function runWithWebLock(
  task: (signal: AbortSignal) => Promise<void>,
  onLockDecision?: (acquired: boolean) => void
): Promise<{ acquired: boolean }> {
  let acquired = false;
  await navigator.locks.request(SYNC_WEB_LOCK_NAME, { ifAvailable: true }, async (lock) => {
    if (!lock) {
      onLockDecision?.(false);
      return;
    }
    acquired = true;
    onLockDecision?.(true);
    const abortController = new AbortController();
    currentAbortController = abortController;
    heartbeat.start();
    try {
      await task(abortController.signal);
    } finally {
      currentAbortController = null;
      heartbeat.stop();
    }
  });
  return { acquired };
}

function buildFailedState(mode: 'sync' | 'scan', errMsg: string, isAbort: boolean): SyncProgressState {
  return {
    status: isAbort ? 'idle' : 'error',
    mode,
    startedAt: null,
    finishedAt: Date.now(),
    lastSuccessAt: null,
    currentCourse: null,
    currentStep: errMsg,
    completedItems: 0,
    totalItems: 0,
    newFilesCount: 0,
    updatedFilesCount: 0,
    allyPdfsCount: 0,
    skippedCount: 0,
    errorCount: isAbort ? 0 : 1,
    bytesDownloaded: 0,
    recentFiles: [],
    courseSummaries: [],
    authUrl: null,
    errorMessage: isAbort ? null : errMsg,
    scanPreview: null,
  };
}

async function handleStartSync(
  cmd: Extract<OffscreenCommand, { type: 'OFFSCREEN_START_SYNC' }>,
  onLockDecision?: (acquired: boolean) => void
): Promise<{ acquired: boolean }> {
  return runWithWebLock(async (signal) => {
    const runId = createRunId();
    // Exactly one terminal RPC per run, guaranteed by the finally block below.
    let terminalSent = false;
    const sendTerminal = async (msg: SwRpcRequest): Promise<void> => {
      await callSwRpc(msg);
      terminalSent = true;
    };
    let engine: SyncEngine | null = null;
    const moodleBridge = createMoodleBridgeSession();

    try {
      await requestPersistentStorage().catch(() => false);
      // Sweep any orphaned OPFS temp files left over from a prior browser crash
      if (pendingDownloadResolvers.size === 0) {
        await sweepOrphanedOpfsTempFiles().catch(() => {});
      }

      const config = await callSwRpc<SyncConfig>({ type: 'RPC_GET_CONFIG' });
      const adapter = buildAdapterForConfig(config);

      let lastEmittedAt = 0;
      engine = new SyncEngine({
        config,
        adapter,
        fetchImpl: moodleBridge.fetch,
        onCoursesDiscovered: async (courses) => {
          await callSwRpc({ type: 'RPC_SAVE_COURSES', courses });
        },
        onCoursePreferencesUpdated: async (coursePreferences) => {
          await callSwRpc({ type: 'RPC_SAVE_COURSE_PREFERENCES', coursePreferences });
        },
        onProgress: (progress) => {
          const now = Date.now();
          if (now - lastEmittedAt >= 300 || progress.finishedAt !== null) {
            lastEmittedAt = now;
            void callSwRpc({ type: 'RPC_UPDATE_PROGRESS', progress, runId }).catch(() => {});
          }
        },
      });

      const result = await engine.run({
        mode: cmd.mode,
        courseIds: cmd.courseIds,
        forceVerify: cmd.forceVerify,
        forceRebuildIndex: cmd.forceRebuildIndex,
        signal,
      });

      if (result.status === 'needs_folder_permission') {
        await sendTerminal({ type: 'RPC_NOTIFY_FSAA_PERMISSION_REQUIRED', runId });
        return;
      }

      if (result.status === 'needs_folder_selection') {
        await sendTerminal({
          type: 'RPC_NOTIFY_FOLDER_SELECTION_REQUIRED',
          detail: result.errorMessage ?? undefined,
          runId,
        });
        return;
      }

      if (result.status === 'needs_google_auth') {
        await sendTerminal({ type: 'RPC_NOTIFY_DRIVE_AUTH_EXPIRED', runId });
        return;
      }

      await sendTerminal({
        type: 'RPC_SYNC_FINISHED',
        result,
        hadNetworkError: engine.lastRunHadNetworkError,
        runId,
      });
    } catch (err) {
      if (err instanceof DriveQuotaExceededError) {
        await safeAppendSyncLog({ timestamp: Date.now(), level: 'error', message: err.message });
        await sendTerminal({ type: 'RPC_NOTIFY_DRIVE_QUOTA_FULL', runId });
        return;
      }

      if (err instanceof DriveAuthExpiredError) {
        await safeAppendSyncLog({ timestamp: Date.now(), level: 'warn', message: err.message });
        await sendTerminal({ type: 'RPC_NOTIFY_DRIVE_AUTH_EXPIRED', runId });
        return;
      }

      if (isLocalDiskFullError(err)) {
        const msg = err instanceof Error ? err.message : 'Disk full — free up storage space and retry.';
        await safeAppendSyncLog({ timestamp: Date.now(), level: 'error', message: msg });
        await sendTerminal({ type: 'RPC_NOTIFY_DISK_FULL', detail: msg, runId });
        return;
      }

      if (isFsaaPermissionError(err)) {
        const msg = 'Local folder write permission was revoked. Re-authorize your folder in Settings.';
        await safeAppendSyncLog({ timestamp: Date.now(), level: 'warn', message: msg });
        await sendTerminal({ type: 'RPC_NOTIFY_FSAA_PERMISSION_REQUIRED', runId });
        return;
      }

      if (err instanceof SyncAuthError) {
        await safeAppendSyncLog({ timestamp: Date.now(), level: 'warn', message: err.message });
        await sendTerminal({
          type: 'RPC_NOTIFY_AUTH_REQUIRED',
          reason: err.reason,
          url: err.authUrl,
          runId,
        });
        return;
      }

      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      const errMsg = isAbort
        ? 'Sync cancelled by user'
        : err instanceof Error
          ? err.message
          : String(err);

      await safeAppendSyncLog({
        timestamp: Date.now(),
        level: isAbort ? 'info' : 'error',
        message: errMsg,
      });

      await sendTerminal({
        type: 'RPC_SYNC_FINISHED',
        result: buildFailedState(cmd.mode, errMsg, isAbort),
        hadNetworkError:
          !isAbort &&
          (err instanceof SyncNetworkError ||
            Boolean(engine?.lastRunHadNetworkError) ||
            /network|fetch|offline|timeout|ERR_INTERNET_DISCONNECTED/i.test(errMsg)),
        runId,
      });
    } finally {
      await moodleBridge.close().catch(() => {});
      if (!terminalSent) {
        // A terminal RPC was never delivered (e.g. the catch path itself threw). Never leave the
        // SW stuck in `running`: send a generic failure so the UI can recover.
        try {
          await callSwRpc({
            type: 'RPC_SYNC_FINISHED',
            result: buildFailedState(
              cmd.mode,
              'Sync stopped unexpectedly. Check the Activity Log and try again.',
              false
            ),
            hadNetworkError: false,
            runId,
          });
        } catch (finalErr) {
          console.error('[CourseSync] Failed to report terminal sync state', finalErr);
        }
      }
    }
  }, onLockDecision);
}

async function handleDiscoverCourses(onLockDecision?: (acquired: boolean) => void): Promise<{ acquired: boolean }> {
  return runWithWebLock(async (signal) => {
    const runId = createRunId();
    let terminalSent = false;
    const sendTerminal = async (msg: SwRpcRequest): Promise<void> => {
      await callSwRpc(msg);
      terminalSent = true;
    };

    const moodleBridge = createMoodleBridgeSession();

    try {
      await requestPersistentStorage().catch(() => false);
      if (pendingDownloadResolvers.size === 0) {
        await sweepOrphanedOpfsTempFiles().catch(() => {});
      }
      const config = await callSwRpc<SyncConfig>({ type: 'RPC_GET_CONFIG' });
      const adapter = new DownloadsAdapter(
        config.downloadsSubfolder,
        createOffscreenDownloadsTransport(waitForDownloadCompletion)
      );
      const engine = new SyncEngine({
        config,
        adapter,
        fetchImpl: moodleBridge.fetch,
        onCoursesDiscovered: async (courses) => {
          await callSwRpc({ type: 'RPC_SAVE_COURSES', courses });
        },
      });

      await callSwRpc({
        type: 'RPC_UPDATE_PROGRESS',
        progress: {
          status: 'scanning',
          mode: 'discover',
          currentStep: 'Refreshing enrolled courses from UCL Moodle...',
          errorMessage: null,
          authUrl: null,
          scanPreview: null,
          courseSummaries: [],
        },
        runId,
      });

      const courses = await engine.discoverCoursesOnly(signal);
      await safeAppendSyncLog({
        timestamp: Date.now(),
        level: 'success',
        message: `Discovered ${courses.length} enrolled Moodle courses`,
      });
      await sendTerminal({
        type: 'RPC_DISCOVERY_FINISHED',
        progress: {
          status: 'idle',
          mode: null,
          currentStep: `Found ${courses.length} courses`,
          errorMessage: null,
          authUrl: null,
          scanPreview: null,
          finishedAt: Date.now(),
        },
        runId,
      });
    } catch (err) {
      if (err instanceof DriveQuotaExceededError) {
        await safeAppendSyncLog({ timestamp: Date.now(), level: 'error', message: err.message });
        await sendTerminal({ type: 'RPC_NOTIFY_DRIVE_QUOTA_FULL', runId });
        return;
      }

      if (err instanceof SyncAuthError) {
        await safeAppendSyncLog({ timestamp: Date.now(), level: 'warn', message: err.message });
        await sendTerminal({
          type: 'RPC_NOTIFY_AUTH_REQUIRED',
          reason: err.reason,
          url: err.authUrl,
          runId,
        });
        return;
      }
      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      await sendTerminal({
        type: 'RPC_DISCOVERY_FINISHED',
        progress: isAbort
          ? {
              status: 'idle',
              mode: null,
              currentStep: 'Course refresh cancelled',
              errorMessage: null,
              authUrl: null,
              scanPreview: null,
              finishedAt: Date.now(),
            }
          : {
              status: 'error',
              mode: null,
              errorMessage: err instanceof Error ? err.message : String(err),
              authUrl: null,
              scanPreview: null,
              finishedAt: Date.now(),
            },
        runId,
      });
    } finally {
      await moodleBridge.close().catch(() => {});
      if (!terminalSent) {
        try {
          await callSwRpc({
            type: 'RPC_DISCOVERY_FINISHED',
            progress: {
              status: 'error',
              mode: null,
              errorMessage: 'Course refresh stopped unexpectedly. Please try again.',
              authUrl: null,
              scanPreview: null,
              finishedAt: Date.now(),
            },
            runId,
          });
        } catch (finalErr) {
          console.error('[CourseSync] Failed to report terminal discovery state', finalErr);
        }
      }
    }
  }, onLockDecision);
}

/**
 * Starts a lock-guarded task and answers the SW as soon as the Web Lock decision is known, so the
 * UI can say "A sync is already running" instead of silently dropping the request.
 */
function startLockedTask(
  label: string,
  run: (onLockDecision: (acquired: boolean) => void) => Promise<{ acquired: boolean }>,
  sendResponse: (res: OffscreenStartResponse) => void
): void {
  let responded = false;
  const respond = (res: OffscreenStartResponse) => {
    if (responded) return;
    responded = true;
    try {
      sendResponse(res);
    } catch {
      // Port already closed
    }
  };
  run((acquired) => respond({ ok: true, acquired }))
    .then(({ acquired }) => respond({ ok: true, acquired }))
    .catch((err: unknown) => {
      console.error(`[CourseSync] ${label} failed`, err);
      respond({ ok: false, acquired: false, error: err instanceof Error ? err.message : String(err) });
    });
}

chrome.runtime.onMessage.addListener((cmd: OffscreenCommand, _sender, sendResponse) => {
  if (cmd.type === 'OFFSCREEN_DOWNLOAD_COMPLETED') {
    const resolver = pendingDownloadResolvers.get(cmd.requestId);
    if (resolver) {
      pendingDownloadResolvers.delete(cmd.requestId);
      resolver.resolve({
        downloadId: cmd.downloadId,
        state: cmd.state,
        error: cmd.error,
      });
    }
    sendResponse({ ok: true });
    return false;
  }

  if (cmd.type === 'OFFSCREEN_CANCEL_SYNC') {
    const abortErr = new DOMException('Cancelled by user', 'AbortError');
    currentAbortController?.abort(abortErr);
    for (const [reqId, r] of pendingDownloadResolvers.entries()) {
      pendingDownloadResolvers.delete(reqId);
      r.reject(abortErr);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (cmd.type === 'OFFSCREEN_START_SYNC') {
    startLockedTask('Sync', (onDecision) => handleStartSync(cmd, onDecision), sendResponse);
    return true; // Responds asynchronously once the Web Lock decision is known
  }

  if (cmd.type === 'OFFSCREEN_DISCOVER_COURSES') {
    startLockedTask('Course discovery', (onDecision) => handleDiscoverCourses(onDecision), sendResponse);
    return true;
  }

  if (cmd.type === 'OFFSCREEN_QUERY_SYNC_ACTIVE') {
    isSyncLockHeld()
      .then((active) => sendResponse({ active } satisfies OffscreenSyncActiveResponse))
      .catch(() => sendResponse({ active: true } satisfies OffscreenSyncActiveResponse)); // Unknown: never heal
    return true;
  }

  return false;
});
