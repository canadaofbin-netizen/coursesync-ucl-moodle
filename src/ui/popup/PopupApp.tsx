import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import {
  DEFAULT_CONFIG,
  INITIAL_PROGRESS,
  STORAGE_KEYS,
} from '../../shared/constants';
import { sendUiMessage } from '../../shared/messaging';
import type {
  CourseSyncSummary,
  SyncConfig,
  SyncProgressState,
  UiTriggerResponse,
} from '../../shared/types';

const RUNNING_HEAL_POLL_MS = 5000;

interface StatePayload {
  config: SyncConfig;
  progress: SyncProgressState;
  nextScheduledAt: number | null;
}

function formatTime(ts: number | null): string {
  if (!ts) return 'Never';
  return new Date(ts).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const MAX_EXPANDED_FILES = 5;

function basenameOf(relPath: string): string {
  const parts = relPath.split('/').filter(Boolean);
  return parts.pop() || relPath;
}

function deriveCourseSummaries(progress: SyncProgressState): CourseSyncSummary[] {
  if (progress.courseSummaries && progress.courseSummaries.length > 0) {
    return [...progress.courseSummaries].sort((a, b) => {
      if (a.newFilesCount > 0 && b.newFilesCount === 0) return -1;
      if (a.newFilesCount === 0 && b.newFilesCount > 0) return 1;
      return 0;
    });
  }
  if (!progress.recentFiles.length) return [];
  const grouped = new Map<string, string[]>();
  for (const f of progress.recentFiles) {
    const codeMatch = f.path.match(/\b([A-Z]{3,5}\d{3,4}[A-Z]?|[A-Z]{3,5}TUT\d+)\b/);
    const key = codeMatch ? codeMatch[1] : f.path.split('/').filter(Boolean)[0] ?? 'Synced';
    const list = grouped.get(key) ?? [];
    if (!list.includes(f.path)) list.push(f.path);
    grouped.set(key, list);
  }
  return Array.from(grouped.entries()).map(([code, files], idx) => ({
    courseId: -(idx + 1),
    courseCode: code,
    courseTitle: code,
    newFilesCount: files.length,
    files,
  }));
}

function getBrandIconUrl(): string | null {
  try {
    return typeof chrome !== 'undefined' && chrome.runtime?.getURL
      ? chrome.runtime.getURL('icons/icon48.png')
      : null;
  } catch {
    return null;
  }
}

function renderStatusBadge(status: SyncProgressState['status']) {
  switch (status) {
    case 'running':
      return (
        <span className="badge badge-running" role="status">
          <Loader2 size={11} className="spin" aria-hidden="true" /> Syncing
        </span>
      );
    case 'scanning':
      return (
        <span className="badge badge-running" role="status">
          <Loader2 size={11} className="spin" aria-hidden="true" /> Scanning
        </span>
      );
    case 'up_to_date':
      return (
        <span className="badge badge-success" role="status">
          Up to Date
        </span>
      );
    case 'needs_login':
      return (
        <span className="badge badge-warn" role="status">
          Sign in
        </span>
      );
    case 'needs_verification':
      return (
        <span className="badge badge-verify" role="status">
          Verify Moodle
        </span>
      );
    case 'needs_action':
      return (
        <span className="badge badge-warn" role="status">
          Action needed
        </span>
      );
    case 'needs_folder_permission':
    case 'needs_folder_selection':
      return (
        <span className="badge badge-warn" role="status">
          Folder needed
        </span>
      );
    case 'needs_google_auth':
      return (
        <span className="badge badge-warn" role="status">
          Drive sign-in
        </span>
      );
    case 'drive_quota_full':
      return (
        <span className="badge badge-danger" role="status">
          Drive full
        </span>
      );
    case 'partial_error':
      return (
        <span className="badge badge-warn" role="status">
          Partial error
        </span>
      );
    case 'error':
      return (
        <span className="badge badge-danger" role="status">
          Error
        </span>
      );
    default:
      return null;
  }
}

export const PopupApp: React.FC = () => {
  const [config, setConfig] = useState<SyncConfig>(DEFAULT_CONFIG);
  const [progress, setProgress] = useState<SyncProgressState>(INITIAL_PROGRESS);
  const [nextScheduledAt, setNextScheduledAt] = useState<number | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [busy, setBusy] = useState(false);
  const [expandedCourseId, setExpandedCourseId] = useState<number | null>(null);
  const [notice, setNotice] = useState<{ kind: 'warn' | 'danger'; text: string } | null>(null);
  const configReqRef = useRef(0);
  const progressReqRef = useRef(0);
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator === 'undefined' ? true : navigator.onLine
  );

  const brandIconUrl = getBrandIconUrl();

  const refresh = useCallback(async () => {
    const cfgReqId = ++configReqRef.current;
    const progReqId = ++progressReqRef.current;
    try {
      const res = await sendUiMessage<Partial<StatePayload>>({ type: 'UI_GET_STATE' });
      if (cfgReqId === configReqRef.current) {
        if (res?.config) setConfig(res.config);
        if (res?.config || res?.progress) setNextScheduledAt(res?.nextScheduledAt ?? null);
      }
      if (progReqId === progressReqRef.current && res?.progress) {
        setProgress(res.progress);
      }
    } catch {
      // Ignore transient wake errors
    } finally {
      setHydrated(true);
    }
  }, []);

  const isRunning = progress.status === 'running' || progress.status === 'scanning';

  useEffect(() => {
    void refresh();
    void sendUiMessage({ type: 'UI_ACK_BADGE' }).catch(() => {});

    const onStorageChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string
    ) => {
      if (areaName === 'local' && changes[STORAGE_KEYS.CONFIG]) {
        void refresh();
        return;
      }
      if (areaName === 'session' && changes[STORAGE_KEYS.PROGRESS]) {
        const next = changes[STORAGE_KEYS.PROGRESS].newValue as SyncProgressState | undefined;
        progressReqRef.current++;
        setProgress(next ? { ...INITIAL_PROGRESS, ...next } : INITIAL_PROGRESS);
      }
    };
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);

    chrome.storage?.onChanged?.addListener(onStorageChanged);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      chrome.storage?.onChanged?.removeListener(onStorageChanged);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [refresh]);

  useEffect(() => {
    if (!isRunning) return;
    const timer = setInterval(() => void refresh(), RUNNING_HEAL_POLL_MS);
    return () => clearInterval(timer);
  }, [isRunning, refresh]);

  const pct =
    progress.totalItems > 0
      ? Math.min(100, Math.round((progress.completedItems / progress.totalItems) * 100))
      : 0;
  const isIndeterminate = isRunning && progress.totalItems === 0;

  const handleSync = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await sendUiMessage<UiTriggerResponse>({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
      if (res?.alreadyRunning) {
        setNotice({ kind: 'warn', text: res.error ?? 'A sync is already running.' });
      } else if (!res?.ok) {
        setNotice({ kind: 'danger', text: res?.error ?? 'Failed to start sync.' });
      }
      await refresh();
    } catch (err) {
      setNotice({ kind: 'danger', text: `Failed to start sync: ${String(err)}` });
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    setNotice(null);
    try {
      const res = await sendUiMessage<{ ok?: boolean; error?: string }>({ type: 'UI_CANCEL_SYNC' });
      if (!res?.ok) setNotice({ kind: 'danger', text: res?.error ?? 'Failed to cancel sync.' });
      await refresh();
    } catch (err) {
      setNotice({ kind: 'danger', text: `Failed to cancel sync: ${String(err)}` });
    }
  };

  const openRecoveryTab = async (action: 'regrant-fsaa' | 'pick-fsaa' | 'moodle-login') => {
    await sendUiMessage({ type: 'UI_OPEN_RECOVERY_TAB', action });
    window.close();
  };

  const handleOpenDestination = async () => {
    await sendUiMessage({ type: 'UI_OPEN_DESTINATION' });
  };

  const destLabel =
    config.destinationMode === 'downloads'
      ? `Downloads/${config.downloadsSubfolder}/`
      : config.destinationMode === 'local_fsaa'
        ? config.fsaaFolderName || 'Local folder (not set)'
        : config.googleDriveFolderName
          ? `Drive: ${config.googleDriveFolderName}`
          : 'Google Drive (not set)';

  const canQuickOpenDestination =
    config.destinationMode === 'downloads' ||
    (config.destinationMode === 'google_drive' && Boolean(config.googleDriveFolderId));

  const courseRows = !isRunning ? deriveCourseSummaries(progress) : [];
  const totalNew = progress.newFilesCount + progress.updatedFilesCount;

  const hasSyncSummary =
    !isRunning &&
    (progress.lastSuccessAt !== null ||
      totalNew > 0 ||
      progress.bytesDownloaded > 0);

  return (
    <main className="popup-shell" aria-label="CourseSync for UCL Moodle">
      <header className="row-between">
        <div className="row" style={{ minWidth: 0, flex: 1 }}>
          {brandIconUrl && (
            <img src={brandIconUrl} alt="" aria-hidden="true" className="brand-icon" />
          )}
          <div className="col" style={{ gap: 1, minWidth: 0, flex: 1 }}>
            <strong style={{ fontSize: 14 }} className="truncate">
              CourseSync
            </strong>
            <span className="muted truncate" style={{ fontSize: 11.5 }} title={destLabel}>
              {destLabel}
            </span>
          </div>
        </div>
        <div className="row" style={{ gap: 4, flexShrink: 0 }}>
          {renderStatusBadge(progress.status)}
          {canQuickOpenDestination && (
            <button
              type="button"
              className="btn btn-sm"
              title={
                config.destinationMode === 'google_drive'
                  ? 'Open folder in Google Drive'
                  : 'Open Downloads folder'
              }
              onClick={() => void handleOpenDestination()}
            >
              {config.destinationMode === 'google_drive' ? 'Drive' : 'Folder'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => chrome.runtime.openOptionsPage()}
          >
            Settings
          </button>
        </div>
      </header>

      {!isOnline && (
        <div className="alert alert-info" role="status">
          <strong>Offline</strong>
          <span>Will sync once your connection is back.</span>
        </div>
      )}

      {notice && (
        <div className={`alert ${notice.kind === 'warn' ? 'alert-warn' : 'alert-danger'}`} role="status">
          <span>{notice.text}</span>
        </div>
      )}

      {progress.status === 'needs_action' && (
        <div className="alert alert-warn" role="alert">
          <div>
            <strong>UCL Moodle action needed</strong>
            <div style={{ marginTop: 2 }}>
              Open Moodle in a tab, complete the prompt (policy or MFA), then sync again.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-warn btn-sm"
            onClick={() => void openRecoveryTab('moodle-login')}
          >
            Open UCL Moodle
          </button>
        </div>
      )}

      {progress.status === 'needs_login' && (
        <div className="alert alert-warn" role="alert">
          <div>
            <strong>UCL Moodle sign-in required</strong>
            <div style={{ marginTop: 2 }}>
              Sign in on Moodle, then click Sync Now.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-warn btn-sm"
            onClick={() => void openRecoveryTab('moodle-login')}
          >
            Open UCL Moodle
          </button>
        </div>
      )}

      {progress.status === 'needs_verification' && (
        <div className="alert alert-verify" role="alert">
          <div>
            <strong>UCL Moodle verification required</strong>
            <div style={{ marginTop: 2 }}>
              Complete the security check on Moodle, then click Sync Now.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-verify btn-sm"
            onClick={() => void openRecoveryTab('moodle-login')}
          >
            Open UCL Moodle
          </button>
        </div>
      )}

      {progress.status === 'needs_folder_permission' && (
        <div className="alert alert-warn" role="alert">
          <div>
            <strong>Local folder access needed</strong>
            <div style={{ marginTop: 2 }}>
              Re-confirm write access to your selected local folder.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-warn btn-sm"
            onClick={() => void openRecoveryTab('regrant-fsaa')}
          >
            Authorize Folder in Tab
          </button>
        </div>
      )}

      {progress.status === 'needs_folder_selection' && (
        <div className="alert alert-warn" role="alert">
          <div>
            <strong>Destination folder not set</strong>
            <div style={{ marginTop: 2 }}>
              {progress.errorMessage || 'Select a destination folder in Settings.'}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-warn btn-sm"
            onClick={() => {
              if (config.destinationMode === 'google_drive') {
                void chrome.runtime.openOptionsPage();
              } else {
                void openRecoveryTab('pick-fsaa');
              }
            }}
          >
            Open Settings
          </button>
        </div>
      )}

      {progress.status === 'needs_google_auth' && (
        <div className="alert alert-warn" role="alert">
          <div>
            <strong>Google Drive sign-in expired</strong>
            <div style={{ marginTop: 2 }}>Reconnect Google Drive in Settings.</div>
          </div>
          <button
            type="button"
            className="btn btn-warn btn-sm"
            onClick={() => void chrome.runtime.openOptionsPage()}
          >
            Open Settings
          </button>
        </div>
      )}

      {progress.status === 'drive_quota_full' && (
        <div className="alert alert-danger" role="alert">
          <strong>Google Drive storage is full</strong>
          <span>{progress.errorMessage || 'Free up space in Drive or switch to a local folder.'}</span>
        </div>
      )}

      {progress.status === 'partial_error' && (
        <div className="alert alert-warn" role="alert">
          <strong>Finished with {progress.errorCount} failed item(s)</strong>
          <span>Check Settings → Log for details.</span>
        </div>
      )}

      {progress.status === 'error' && progress.errorMessage && (
        <div className="alert alert-danger" role="alert">
          <strong>Sync failed</strong>
          <span>{progress.errorMessage}</span>
        </div>
      )}

      {/* Primary Action */}
      <div className="row">
        {!isRunning ? (
          <button
            type="button"
            className="btn btn-primary"
            style={{ flex: 1 }}
            disabled={busy || !isOnline}
            onClick={() => void handleSync()}
          >
            Sync Now
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-danger"
            style={{ flex: 1 }}
            onClick={() => void handleCancel()}
          >
            Cancel Sync
          </button>
        )}
      </div>

      {/* Live Progress */}
      {isRunning && (
        <div className="card-subtle col" style={{ gap: 7 }} aria-live="polite">
          <div className="row-between">
            <span style={{ fontSize: 12, fontWeight: 500 }} className="truncate">
              {progress.currentCourse ?? 'Checking Moodle...'}
            </span>
            <span className="muted tnum" style={{ flexShrink: 0 }}>
              {progress.completedItems}/{progress.totalItems || '–'}
            </span>
          </div>
          <div
            className="progress-track"
            role="progressbar"
            aria-label="Sync progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={isIndeterminate ? undefined : pct}
          >
            <div
              className={`progress-fill${isIndeterminate ? ' indeterminate' : ''}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <span className="muted truncate" style={{ fontSize: 11.5 }} title={progress.currentStep ?? ''}>
            {progress.currentStep ?? 'Working...'}
          </span>
        </div>
      )}

      {/* Quiet Day-0 Line */}
      {hydrated && !isRunning && progress.status === 'idle' && progress.lastSuccessAt === null && (
        <div className="col muted" style={{ gap: 2, fontSize: 12 }}>
          <span>
            {!config.scheduleEnabled
              ? 'Automatic sync is off.'
              : config.scheduleMode === 'auto'
                ? `Syncs automatically every ${config.autoCooldownHours} hours while your browser is open.`
                : `Scheduled daily at ${config.dailyTime}.`}
          </span>
          {config.destinationMode === 'downloads' && (
            <span style={{ fontSize: 11 }}>
              Keep browser &ldquo;Ask where to save each file&rdquo; off for unattended Downloads.
            </span>
          )}
        </div>
      )}

      {/* Synced Courses Summary (1 crisp row per course, expandable for courses with new files) */}
      {!isRunning && courseRows.length > 0 ? (
        <div className="col" style={{ gap: 5 }}>
          <div className="row-between">
            <span style={{ fontSize: 12, fontWeight: 500 }}>Synced courses</span>
            <span className="muted tnum" style={{ fontSize: 11.5 }}>
              {totalNew > 0 ? `${totalNew} new file${totalNew === 1 ? '' : 's'}` : 'Up to date'}
            </span>
          </div>
          <ul className="course-summary-list">
            {courseRows.map((c) => {
              const files = c.files ?? [];
              const expandable = c.newFilesCount > 0 && files.length > 0;
              const isExpanded = expandable && expandedCourseId === c.courseId;
              const labelTitle =
                c.courseTitle && c.courseTitle !== c.courseCode
                  ? `${c.courseCode} — ${c.courseTitle}`
                  : c.courseCode;
              const visibleFiles = files.slice(0, MAX_EXPANDED_FILES);
              const overflowCount = Math.max(files.length, c.newFilesCount) - visibleFiles.length;

              return (
                <li key={c.courseId}>
                  {expandable ? (
                    <button
                      type="button"
                      className="course-row-btn"
                      aria-expanded={isExpanded}
                      title={labelTitle}
                      onClick={() =>
                        setExpandedCourseId((prev) => (prev === c.courseId ? null : c.courseId))
                      }
                    >
                      <span className="truncate">
                        <span className="mono" style={{ fontWeight: 500 }}>
                          {c.courseCode}
                        </span>
                        {c.courseTitle && c.courseTitle !== c.courseCode ? (
                          <span className="muted"> · {c.courseTitle}</span>
                        ) : null}
                      </span>
                      <span className="course-row-meta tnum">
                        {c.newFilesCount} new
                        {isExpanded ? (
                          <ChevronDown size={13} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={13} aria-hidden="true" />
                        )}
                      </span>
                    </button>
                  ) : (
                    <div className="course-row-static" title={labelTitle}>
                      <span className="truncate">
                        <span className="mono" style={{ fontWeight: 500 }}>
                          {c.courseCode}
                        </span>
                        {c.courseTitle && c.courseTitle !== c.courseCode ? (
                          <span className="muted"> · {c.courseTitle}</span>
                        ) : null}
                      </span>
                      <span
                        className={`tnum${c.newFilesCount === 0 ? ' muted' : ''}`}
                        style={{ flexShrink: 0, fontWeight: c.newFilesCount > 0 ? 500 : 400 }}
                      >
                        {c.newFilesCount > 0 ? `${c.newFilesCount} new` : 'Up to date'}
                      </span>
                    </div>
                  )}
                  {isExpanded && (
                    <ul className="course-sublist" aria-label={`New files in ${c.courseCode}`}>
                      {visibleFiles.map((filePath) => (
                        <li key={filePath} className="truncate" title={filePath}>
                          {basenameOf(filePath)}
                        </li>
                      ))}
                      {overflowCount > 0 && (
                        <li className="muted">+{overflowCount} more</li>
                      )}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : hasSyncSummary ? (
        <div className="muted tnum" style={{ fontSize: 11.5 }}>
          {totalNew > 0
            ? `${totalNew} new file${totalNew === 1 ? '' : 's'}`
            : 'Everything is up to date.'}
        </div>
      ) : null}

      <footer className="muted popup-footer-bar tnum">
        {progress.lastSuccessAt ? `Last: ${formatTime(progress.lastSuccessAt)} · ` : ''}
        Next: {config.scheduleEnabled ? formatTime(nextScheduledAt) : 'Off'}
      </footer>
    </main>
  );
};
