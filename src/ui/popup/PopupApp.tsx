import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  FolderKey,
  FolderOpen,
  Loader2,
  LogIn,
  RefreshCw,
  Search,
  Settings,
  Square,
  WifiOff,
} from 'lucide-react';
import {
  DEFAULT_CONFIG,
  INITIAL_PROGRESS,
  PRIVACY_POLICY_URL,
  STORAGE_KEYS,
} from '../../shared/constants';
import { sendUiMessage } from '../../shared/messaging';
import type { SyncConfig, SyncProgressState, UiTriggerResponse } from '../../shared/types';

/**
 * Progress arrives live via chrome.storage.onChanged; this slower poll only lets the SW heal a
 * run that died without a terminal update (UI_GET_STATE runs the stuck-progress check).
 */
const RUNNING_HEAL_POLL_MS = 5000;

interface StatePayload {
  config: SyncConfig;
  progress: SyncProgressState;
  nextScheduledAt: number | null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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
          <Loader2 size={12} className="spin" aria-hidden="true" /> Syncing
        </span>
      );
    case 'scanning':
      return (
        <span className="badge badge-running" role="status">
          <Loader2 size={12} className="spin" aria-hidden="true" /> Scanning
        </span>
      );
    case 'up_to_date':
      return (
        <span className="badge badge-success" role="status">
          <CheckCircle2 size={12} aria-hidden="true" /> Up to Date
        </span>
      );
    case 'needs_login':
      return (
        <span className="badge badge-warn" role="status">
          <LogIn size={12} aria-hidden="true" /> Login Needed
        </span>
      );
    case 'needs_verification':
      return (
        <span className="badge badge-warn" role="status">
          <AlertTriangle size={12} aria-hidden="true" /> Verify Moodle
        </span>
      );
    case 'needs_action':
      return (
        <span className="badge badge-warn" role="status">
          <AlertTriangle size={12} aria-hidden="true" /> Moodle Action
        </span>
      );
    case 'needs_folder_permission':
    case 'needs_folder_selection':
      return (
        <span className="badge badge-warn" role="status">
          <FolderKey size={12} aria-hidden="true" /> Folder Needed
        </span>
      );
    case 'needs_google_auth':
      return (
        <span className="badge badge-warn" role="status">
          <LogIn size={12} aria-hidden="true" /> Drive Sign-In
        </span>
      );
    case 'drive_quota_full':
      return (
        <span className="badge badge-danger" role="status">
          <AlertTriangle size={12} aria-hidden="true" /> Drive Full
        </span>
      );
    case 'partial_error':
      return (
        <span className="badge badge-warn" role="status">
          <AlertTriangle size={12} aria-hidden="true" /> Partial Errors
        </span>
      );
    case 'error':
      return (
        <span className="badge badge-danger" role="status">
          <AlertTriangle size={12} aria-hidden="true" /> Error
        </span>
      );
    default:
      return (
        <span className="badge badge-idle" role="status">
          Ready
        </span>
      );
  }
}

export const PopupApp: React.FC = () => {
  const [config, setConfig] = useState<SyncConfig>(DEFAULT_CONFIG);
  const [progress, setProgress] = useState<SyncProgressState>(INITIAL_PROGRESS);
  const [nextScheduledAt, setNextScheduledAt] = useState<number | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [busy, setBusy] = useState(false);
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
    // Acknowledge green new-file toolbar badge on view without clearing errors/running state
    void sendUiMessage({ type: 'UI_ACK_BADGE' }).catch(() => {});

    const onStorageChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string
    ) => {
      if (areaName === 'local' && changes[STORAGE_KEYS.CONFIG]) {
        void refresh(); // Config (and next alarm) changed
        return;
      }
      if (areaName === 'session' && changes[STORAGE_KEYS.PROGRESS]) {
        // Use the payload directly instead of a full round-trip on every ~300ms progress write.
        // Only invalidate older in-flight progress snapshots — never discard config/nextScheduledAt.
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

  // Zero idle CPU polling: poll only while a sync/scan is actively running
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

  const handleSync = async (mode: 'sync' | 'scan') => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await sendUiMessage<UiTriggerResponse>({ type: 'UI_TRIGGER_SYNC', mode });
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

  const openRecoveryTab = async (action: 'regrant-fsaa' | 'moodle-login') => {
    // NEVER invoke showDirectoryPicker or requestPermission inside the toolbar popup!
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
        ? config.fsaaFolderName
          ? `Local Folder: ${config.fsaaFolderName}`
          : 'Local Folder (Not Selected)'
        : config.googleDriveFolderName
          ? `Google Drive: ${config.googleDriveFolderName}`
          : 'Google Drive (Not Configured)';

  const canQuickOpenDestination =
    config.destinationMode === 'downloads' ||
    (config.destinationMode === 'google_drive' && Boolean(config.googleDriveFolderId));

  const newScanCount =
    progress.scanPreview?.filter((i) => i.status === 'new' || i.status === 'modified').length ?? 0;

  return (
    <main className="popup-shell" aria-label="CourseSync for UCL Moodle">
      <header className="row-between">
        <div className="row" style={{ minWidth: 0, flex: 1 }}>
          {brandIconUrl && (
            <img src={brandIconUrl} alt="" aria-hidden="true" className="brand-icon" />
          )}
          <div className="col" style={{ gap: 1, minWidth: 0, flex: 1 }}>
            <strong style={{ fontSize: 14.5 }} className="truncate">
              CourseSync for UCL Moodle
            </strong>
            <span className="muted truncate" style={{ fontSize: 11 }} title={destLabel}>
              Unofficial • {destLabel}
            </span>
          </div>
        </div>
        {renderStatusBadge(progress.status)}
      </header>

      {/* Offline Indicator */}
      {!isOnline && (
        <div className="alert alert-info" role="status">
          <div className="row" style={{ gap: 6 }}>
            <WifiOff size={14} aria-hidden="true" />
            <strong>Offline</strong>
          </div>
          <span>CourseSync will sync automatically once your internet reconnects.</span>
        </div>
      )}

      {notice && (
        <div className={`alert ${notice.kind === 'warn' ? 'alert-warn' : 'alert-danger'}`} role="status">
          <span>{notice.text}</span>
        </div>
      )}

      {/* Actionable Recovery Banners */}
      {progress.status === 'needs_action' && (
        <div className="alert alert-warn" role="alert">
          <div>
            <strong>Moodle needs you to complete an action (policy/MFA) in the browser</strong>
            <div style={{ marginTop: 2 }}>
              Open UCL Moodle in a normal tab, accept the site policy or finish multi-factor
              sign-in, then click Sync Now.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-warn btn-sm"
            onClick={() => void openRecoveryTab('moodle-login')}
          >
            <LogIn size={13} aria-hidden="true" /> Open UCL Moodle
          </button>
        </div>
      )}

      {(progress.status === 'needs_login' || progress.status === 'needs_verification') && (
        <div className="alert alert-warn" role="alert">
          <div>
            <strong>
              {progress.status === 'needs_verification'
                ? 'UCL Moodle verification required'
                : 'UCL Moodle sign-in required'}
            </strong>
            <div style={{ marginTop: 2 }}>
              Open UCL Moodle in a normal browser tab to sign in or complete verification, then
              click Sync Now.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-warn btn-sm"
            onClick={() => void openRecoveryTab('moodle-login')}
          >
            <LogIn size={13} aria-hidden="true" /> Open UCL Moodle
          </button>
        </div>
      )}

      {progress.status === 'needs_folder_permission' && (
        <div className="alert alert-warn" role="alert">
          <div>
            <strong>Local folder access needed</strong>
            <div style={{ marginTop: 2 }}>
              Chrome requires a 1-click confirmation in a full tab to write to your chosen local
              folder.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-warn btn-sm"
            onClick={() => void openRecoveryTab('regrant-fsaa')}
          >
            <FolderKey size={13} aria-hidden="true" /> Authorize Folder in Tab
          </button>
        </div>
      )}

      {progress.status === 'needs_folder_selection' && (
        <div className="alert alert-warn" role="alert">
          <div>
            <strong>
              {config.destinationMode === 'google_drive'
                ? 'Google Drive folder required'
                : 'Local folder required'}
            </strong>
            <div style={{ marginTop: 2 }}>
              {progress.errorMessage ||
                (config.destinationMode === 'google_drive'
                  ? 'Select or create a destination folder in Google Drive Settings.'
                  : 'Choose a destination folder in CourseSync Settings.')}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-warn btn-sm"
            onClick={() => {
              if (config.destinationMode === 'google_drive') {
                void chrome.runtime.openOptionsPage();
              } else {
                void openRecoveryTab('regrant-fsaa');
              }
            }}
          >
            <FolderKey size={13} aria-hidden="true" /> Open Settings
          </button>
        </div>
      )}

      {progress.status === 'needs_google_auth' && (
        <div className="alert alert-warn" role="alert">
          <div>
            <strong>Google Drive reconnect needed</strong>
            <div style={{ marginTop: 2 }}>
              Your Google Drive authorization expired. Reconnect in Settings to resume syncing.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-warn btn-sm"
            onClick={() => void chrome.runtime.openOptionsPage()}
          >
            <LogIn size={13} aria-hidden="true" /> Reconnect Drive
          </button>
        </div>
      )}

      {progress.status === 'drive_quota_full' && (
        <div className="alert alert-danger" role="alert">
          <strong>Google Drive storage is full</strong>
          <span>
            {progress.errorMessage ||
              'Free up space in Google Drive or switch to a local folder in Settings.'}
          </span>
        </div>
      )}

      {progress.status === 'partial_error' && (
        <div className="alert alert-warn" role="alert">
          <strong>Sync finished with {progress.errorCount} item error(s)</strong>
          <span>New items were saved; open Settings → Activity Log to view skipped/failed files.</span>
        </div>
      )}

      {progress.status === 'error' && progress.errorMessage && (
        <div className="alert alert-danger" role="alert">
          <strong>Sync paused with error</strong>
          <span>{progress.errorMessage}</span>
        </div>
      )}

      {/* Live Progress */}
      {isRunning && (
        <div className="card col" style={{ gap: 8 }} aria-live="polite">
          <div className="row-between">
            <strong style={{ fontSize: 12 }} className="truncate">
              {progress.currentCourse ?? 'Connecting to UCL Moodle...'}
            </strong>
            <span className="muted tnum" style={{ flexShrink: 0 }}>
              {progress.completedItems}/{progress.totalItems || '?'}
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

      {/* Calm Day-0 Set-and-Forget Welcome (shown only after initial hydration to prevent flicker) */}
      {hydrated && !isRunning && progress.status === 'idle' && progress.lastSuccessAt === null && (
        <div className="card-subtle col" style={{ gap: 4 }}>
          <strong style={{ fontSize: 12 }}>Ready for automatic daily sync</strong>
          <span className="muted" style={{ fontSize: 11.5 }}>
            {config.scheduleEnabled
              ? `Checks UCL Moodle daily at ${config.dailyTime} and organizes new files into ${destLabel} automatically.`
              : `Click Sync Now to organize your UCL Moodle files into ${destLabel}.`}
          </span>
        </div>
      )}

      {/* Primary Action Buttons */}
      <div className="row">
        {!isRunning ? (
          <>
            <button
              type="button"
              className="btn btn-primary"
              style={{ flex: 1 }}
              disabled={busy || !isOnline}
              onClick={() => void handleSync('sync')}
            >
              <RefreshCw size={14} aria-hidden="true" /> Sync Now
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy || !isOnline}
              onClick={() => void handleSync('scan')}
            >
              <Search size={14} aria-hidden="true" /> Scan Preview
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-danger"
            style={{ flex: 1 }}
            onClick={() => void handleCancel()}
          >
            <Square size={13} aria-hidden="true" /> Cancel Sync
          </button>
        )}
      </div>

      {/* Summary Metrics */}
      <section className="stat-grid" aria-label="Last sync summary">
        <div className="stat-box">
          <div className="stat-val">{progress.newFilesCount + progress.updatedFilesCount}</div>
          <div className="stat-lbl">New / Updated</div>
        </div>
        <div className="stat-box">
          <div className="stat-val">{progress.allyPdfsCount}</div>
          <div className="stat-lbl">Ally PDFs</div>
        </div>
        <div className="stat-box">
          <div className="stat-val">{formatBytes(progress.bytesDownloaded)}</div>
          <div className="stat-lbl">Downloaded</div>
        </div>
      </section>

      {/* Scan Preview Summary */}
      {progress.mode === 'scan' && progress.scanPreview && progress.scanPreview.length > 0 && (
        <div className="card col" style={{ gap: 6 }}>
          <div className="row-between">
            <strong style={{ fontSize: 12 }}>Scan Preview</strong>
            <span className="muted tnum">{newScanCount} new/updated</span>
          </div>
          <ul className="file-list">
            {progress.scanPreview
              .filter((i) => i.status === 'new' || i.status === 'modified')
              .slice(0, 6)
              .map((item, idx) => (
                <li key={idx}>
                  <strong>[{item.status.toUpperCase()}]</strong> {item.courseCode}: {item.filename}
                  {item.willGenerateAllyPdf ? ' (+Ally PDF)' : ''}
                </li>
              ))}
            {newScanCount === 0 && <li>All tracked course materials are up to date.</li>}
          </ul>
        </div>
      )}

      {/* Recent Files */}
      {progress.recentFiles.length > 0 && (
        <div className="card col" style={{ gap: 6 }}>
          <strong style={{ fontSize: 12 }}>Recent Synced Files</strong>
          <ul className="file-list">
            {progress.recentFiles.slice(0, 5).map((f, idx) => (
              <li key={idx} className="mono">
                {f.path} ({formatBytes(f.bytes)})
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Footer Controls */}
      <div className="row-between" style={{ paddingTop: 2 }}>
        <div className="col" style={{ gap: 1, minWidth: 0 }}>
          <span className="muted tnum" style={{ fontSize: 11 }}>
            Last sync: {formatTime(progress.lastSuccessAt)}
          </span>
          <span className="muted tnum" style={{ fontSize: 11 }}>
            Next auto: {config.scheduleEnabled ? formatTime(nextScheduledAt) : 'Disabled'}
          </span>
        </div>
        <div className="row" style={{ gap: 6, flexShrink: 0 }}>
          {canQuickOpenDestination && (
            <button
              type="button"
              className="btn btn-sm"
              title={
                config.destinationMode === 'google_drive'
                  ? 'Open destination folder in Google Drive'
                  : 'Open Chrome Downloads folder'
              }
              onClick={() => void handleOpenDestination()}
            >
              {config.destinationMode === 'google_drive' ? (
                <>
                  <ExternalLink size={12} aria-hidden="true" /> Drive
                </>
              ) : (
                <>
                  <FolderOpen size={12} aria-hidden="true" /> Folder
                </>
              )}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => chrome.runtime.openOptionsPage()}
          >
            <Settings size={13} aria-hidden="true" /> Settings
          </button>
        </div>
      </div>

      <footer className="row-between muted popup-footer-bar">
        <span>100% On-Device • Zero Servers</span>
        <a
          href={PRIVACY_POLICY_URL}
          target="_blank"
          rel="noopener noreferrer"
          style={{ textDecoration: 'none' }}
        >
          Privacy Policy
        </a>
      </footer>
    </main>
  );
};
