import { SYNC_WEB_LOCK_NAME } from '../shared/constants';
import { appendSyncLog, requestPersistentStorage } from '../shared/db';
import { OffscreenHeartbeat, callSwRpc } from '../shared/messaging';
import type { OffscreenCommand, SyncConfig, SyncProgressState } from '../shared/types';
import { SyncAuthError } from '../core/sessionDetector';
import { SyncEngine } from '../core/syncEngine';
import type { StorageAdapter } from '../storage/adapter';
import {
  DownloadsAdapter,
  createOffscreenDownloadsTransport,
  sweepOrphanedOpfsTempFiles,
} from '../storage/downloadsAdapter';
import { FsaaAdapter } from '../storage/fsaaAdapter';
import {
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
  }
>();

function waitForDownloadCompletion(requestId: string): Promise<{
  downloadId: number;
  state: 'complete' | 'interrupted';
  error?: string;
}> {
  return new Promise((resolve, reject) => {
    pendingDownloadResolvers.set(requestId, { resolve, reject });
  });
}

function buildAdapterForConfig(config: SyncConfig): StorageAdapter {
  if (config.destinationMode === 'local_fsaa') {
    return new FsaaAdapter();
  }
  if (config.destinationMode === 'google_drive') {
    return new GoogleDriveAdapter({
      rootFolderId: config.googleDriveFolderId ?? '',
      tokenProvider: createSwRpcTokenProvider(),
    });
  }
  return new DownloadsAdapter(
    config.downloadsSubfolder,
    createOffscreenDownloadsTransport(waitForDownloadCompletion)
  );
}

async function runWithWebLock(task: (signal: AbortSignal) => Promise<void>): Promise<{ acquired: boolean }> {
  let acquired = false;
  await navigator.locks.request(SYNC_WEB_LOCK_NAME, { ifAvailable: true }, async (lock) => {
    if (!lock) return;
    acquired = true;
    const abortController = new AbortController();
    currentAbortController = abortController;
    heartbeat.start();
    try {
      await requestPersistentStorage();
      // Sweep any orphaned OPFS temp files left over from a prior browser crash
      if (pendingDownloadResolvers.size === 0) {
        await sweepOrphanedOpfsTempFiles();
      }
      await task(abortController.signal);
    } finally {
      currentAbortController = null;
      heartbeat.stop();
    }
  });
  return { acquired };
}

async function handleStartSync(cmd: Extract<OffscreenCommand, { type: 'OFFSCREEN_START_SYNC' }>): Promise<void> {
  const { acquired } = await runWithWebLock(async (signal) => {
    const config = await callSwRpc<SyncConfig>({ type: 'RPC_GET_CONFIG' });
    const adapter = buildAdapterForConfig(config);

    let lastEmittedAt = 0;
    const engine = new SyncEngine({
      config,
      adapter,
      onCoursesDiscovered: async (courses) => {
        await callSwRpc({ type: 'RPC_SAVE_COURSES', courses });
      },
      onProgress: (progress) => {
        const now = Date.now();
        if (now - lastEmittedAt >= 300 || progress.finishedAt !== null) {
          lastEmittedAt = now;
          void callSwRpc({ type: 'RPC_UPDATE_PROGRESS', progress });
        }
      },
    });

    try {
      const result = await engine.run({
        mode: cmd.mode,
        courseIds: cmd.courseIds,
        forceVerify: cmd.forceVerify,
        forceRebuildIndex: cmd.forceRebuildIndex,
        signal,
      });

      if (result.status === 'needs_folder_permission') {
        await callSwRpc({ type: 'RPC_NOTIFY_FSAA_PERMISSION_REQUIRED' });
        return;
      }

      await callSwRpc({
        type: 'RPC_SYNC_FINISHED',
        result,
        hadNetworkError: false,
      });
    } catch (err) {
      if (err instanceof DriveQuotaExceededError) {
        await appendSyncLog({
          timestamp: Date.now(),
          level: 'error',
          message: err.message,
        });
        await callSwRpc({ type: 'RPC_NOTIFY_DRIVE_QUOTA_FULL' });
        return;
      }

      if (err instanceof SyncAuthError) {
        await appendSyncLog({
          timestamp: Date.now(),
          level: 'warn',
          message: err.message,
        });
        await callSwRpc({
          type: 'RPC_NOTIFY_AUTH_REQUIRED',
          reason: err.reason,
          url: err.authUrl,
        });
        return;
      }

      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      const errMsg = isAbort
        ? 'Sync cancelled by user'
        : err instanceof Error
          ? err.message
          : String(err);

      await appendSyncLog({
        timestamp: Date.now(),
        level: isAbort ? 'info' : 'error',
        message: errMsg,
      });

      const failedState: SyncProgressState = {
        status: isAbort ? 'idle' : 'error',
        mode: cmd.mode,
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
        errorMessage: isAbort ? undefined : errMsg,
      };

      await callSwRpc({
        type: 'RPC_SYNC_FINISHED',
        result: failedState,
        hadNetworkError: !isAbort && /network|fetch|offline|timeout/i.test(errMsg),
      });
    }
  });

  if (!acquired) {
    // Another sync is already holding the atomic Web Lock
    return;
  }
}

async function handleDiscoverCourses(): Promise<void> {
  await runWithWebLock(async (signal) => {
    const config = await callSwRpc<SyncConfig>({ type: 'RPC_GET_CONFIG' });
    const adapter = new DownloadsAdapter(
      config.downloadsSubfolder,
      createOffscreenDownloadsTransport(waitForDownloadCompletion)
    );
    const engine = new SyncEngine({
      config,
      adapter,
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
      },
    });

    try {
      const courses = await engine.discoverCoursesOnly(signal);
      await appendSyncLog({
        timestamp: Date.now(),
        level: 'success',
        message: `Discovered ${courses.length} enrolled Moodle courses`,
      });
      await callSwRpc({
        type: 'RPC_UPDATE_PROGRESS',
        progress: {
          status: 'idle',
          mode: null,
          currentStep: `Found ${courses.length} courses`,
          finishedAt: Date.now(),
        },
      });
    } catch (err) {
      if (err instanceof DriveQuotaExceededError) {
        await appendSyncLog({
          timestamp: Date.now(),
          level: 'error',
          message: err.message,
        });
        await callSwRpc({ type: 'RPC_NOTIFY_DRIVE_QUOTA_FULL' });
        return;
      }

      if (err instanceof SyncAuthError) {
        await callSwRpc({
          type: 'RPC_NOTIFY_AUTH_REQUIRED',
          reason: err.reason,
          url: err.authUrl,
        });
        return;
      }
      await callSwRpc({
        type: 'RPC_UPDATE_PROGRESS',
        progress: {
          status: 'error',
          mode: null,
          errorMessage: err instanceof Error ? err.message : String(err),
          finishedAt: Date.now(),
        },
      });
    }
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
    currentAbortController?.abort(new DOMException('Cancelled by user', 'AbortError'));
    for (const [reqId, r] of pendingDownloadResolvers.entries()) {
      r.reject(new Error('Sync cancelled'));
      pendingDownloadResolvers.delete(reqId);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (cmd.type === 'OFFSCREEN_START_SYNC') {
    void handleStartSync(cmd);
    sendResponse({ ok: true });
    return false;
  }

  if (cmd.type === 'OFFSCREEN_DISCOVER_COURSES') {
    void handleDiscoverCourses();
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
