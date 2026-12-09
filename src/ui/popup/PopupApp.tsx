import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderKey,
  Loader2,
  LogIn,
  RefreshCw,
  Search,
  Settings,
  Square,
} from 'lucide-react';
import { DEFAULT_CONFIG, INITIAL_PROGRESS, PRIVACY_POLICY_URL } from '../../shared/constants';
import { sendUiMessage } from '../../shared/messaging';
import type { SyncConfig, SyncProgressState } from '../../shared/types';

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

function renderStatusBadge(status: SyncProgressState['status']) {
  switch (status) {
    case 'running':
      return (
        <span className="badge badge-running">
          <Loader2 size={12} /> Syncing
        </span>
      );
    case 'scanning':
      return (
        <span className="badge badge-running">
          <Loader2 size={12} /> Scanning
        </span>
      );
    case 'up_to_date':
      return (
        <span className="badge badge-success">
          <CheckCircle2 size={12} /> Up to Date
        </span>
      );
    case 'needs_login':
      return (
        <span className="badge badge-warn">
          <LogIn size={12} /> Login Needed
        </span>
      );
    case 'needs_verification':
      return (
        <span className="badge badge-warn">
          <AlertTriangle size={12} /> Verify Moodle
        </span>
      );
    case 'needs_folder_permission':
    case 'needs_folder_selection':
      return (
        <span className="badge badge-warn">
          <FolderKey size={12} /> Folder Needed
        </span>
      );
    case 'needs_google_auth':
      return (
        <span className="badge badge-warn">
          <LogIn size={12} /> Drive Sign-In
        </span>
      );
    case 'drive_quota_full':
      return (
        <span className="badge badge-danger">
          <AlertTriangle size={12} /> Drive Full
        </span>
      );
    case 'partial_error':
      return (
        <span className="badge badge-warn">
          <AlertTriangle size={12} /> Partial Errors
        </span>
      );
    case 'error':
      return (
        <span className="badge badge-danger">
          <AlertTriangle size={12} /> Error
        </span>
      );
    default:
      return <span className="badge badge-idle">Ready</span>;
  }
}

export const PopupApp: React.FC = () => {
  const [config, setConfig] = useState<SyncConfig>(DEFAULT_CONFIG);
  const [progress, setProgress] = useState<SyncProgressState>(INITIAL_PROGRESS);
  const [nextScheduledAt, setNextScheduledAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await sendUiMessage<StatePayload>({ type: 'UI_GET_STATE' });
      if (res?.config) setConfig(res.config);
      if (res?.progress) setProgress(res.progress);
      setNextScheduledAt(res?.nextScheduledAt ?? null);
    } catch {
      // Ignore transient wake errors
    }
  }, []);

  const isRunning = progress.status === 'running' || progress.status === 'scanning';

  useEffect(() => {
    void refresh();
    const onStorageChanged = () => {
      void refresh();
    };
    chrome.storage?.onChanged?.addListener(onStorageChanged);
    return () => {
      chrome.storage?.onChanged?.removeListener(onStorageChanged);
    };
  }, [refresh]);

  // Zero idle CPU polling: poll only while a sync/scan is actively running
  useEffect(() => {
    if (!isRunning) return;
    const timer = setInterval(() => void refresh(), 1000);
    return () => clearInterval(timer);
  }, [isRunning, refresh]);
  const pct =
    progress.totalItems > 0
      ? Math.min(100, Math.round((progress.completedItems / progress.totalItems) * 100))
      : 0;

  const handleSync = async (mode: 'sync' | 'scan') => {
    setBusy(true);
    try {
      await sendUiMessage({ type: 'UI_TRIGGER_SYNC', mode });
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    await sendUiMessage({ type: 'UI_CANCEL_SYNC' });
    await refresh();
  };

  const openRecoveryTab = async (action: 'regrant-fsaa' | 'moodle-login') => {
    // NEVER invoke showDirectoryPicker or requestPermission inside the toolbar popup!
    await sendUiMessage({ type: 'UI_OPEN_RECOVERY_TAB', action });
    window.close();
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

  const newScanCount =
    progress.scanPreview?.filter((i) => i.status === 'new' || i.status === 'modified').length ?? 0;

  return (
    <div className="popup-shell">
      <div className="row-between">
        <div className="col" style={{ gap: 2 }}>
          <strong style={{ fontSize: 14.5 }}>CourseSync for UCL Moodle</strong>
          <span className="muted" style={{ fontSize: 11 }}>
            Unofficial • {destLabel}
          </span>
        </div>
        {renderStatusBadge(progress.status)}
      </div>

      {/* Actionable Recovery Banners */}
      {(progress.status === 'needs_login' || progress.status === 'needs_verification') && (
        <div className="alert alert-warn">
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
            className="btn btn-warn btn-sm"
            onClick={() => void openRecoveryTab('moodle-login')}
          >
            <LogIn size={13} /> Open UCL Moodle
          </button>
        </div>
      )}

      {progress.status === 'needs_folder_permission' && (
        <div className="alert alert-warn">
          <div>
            <strong>Local folder access needed</strong>
            <div style={{ marginTop: 2 }}>
              Chrome requires a 1-click confirmation in a full tab to write to your chosen local
              folder.
            </div>
          </div>
          <button
            className="btn btn-warn btn-sm"
            onClick={() => void openRecoveryTab('regrant-fsaa')}
          >
            <FolderKey size={13} /> Authorize Folder in Tab
          </button>
        </div>
      )}

      {progress.status === 'needs_folder_selection' && (
        <div className="alert alert-warn">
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
            className="btn btn-warn btn-sm"
            onClick={() => {
              if (config.destinationMode === 'google_drive') {
                void chrome.runtime.openOptionsPage();
              } else {
                void openRecoveryTab('regrant-fsaa');
              }
            }}
          >
            <FolderKey size={13} /> Open Settings
          </button>
        </div>
      )}

      {progress.status === 'needs_google_auth' && (
        <div className="alert alert-warn">
          <div>
            <strong>Google Drive reconnect needed</strong>
            <div style={{ marginTop: 2 }}>
              Your Google Drive authorization expired. Reconnect in Settings to resume syncing.
            </div>
          </div>
          <button
            className="btn btn-warn btn-sm"
            onClick={() => void chrome.runtime.openOptionsPage()}
          >
            <LogIn size={13} /> Reconnect Drive
          </button>
        </div>
      )}

      {progress.status === 'drive_quota_full' && (
        <div className="alert alert-danger">
          <strong>Google Drive storage is full</strong>
          <span>
            {progress.errorMessage ||
              'Free up space in Google Drive or switch to a local folder in Settings.'}
          </span>
        </div>
      )}

      {progress.status === 'partial_error' && (
        <div className="alert alert-warn">
          <strong>Sync finished with {progress.errorCount} item error(s)</strong>
          <span>New items were saved; open Settings → Activity Log to view skipped/failed files.</span>
        </div>
      )}

      {progress.status === 'error' && progress.errorMessage && (
        <div className="alert alert-danger">
          <strong>Sync paused with error</strong>
          <span>{progress.errorMessage}</span>
        </div>
      )}

      {/* Live Progress */}
      {isRunning && (
        <div className="card col" style={{ gap: 8 }}>
          <div className="row-between">
            <strong style={{ fontSize: 12 }}>
              {progress.currentCourse ?? 'Connecting to UCL Moodle...'}
            </strong>
            <span className="muted">
              {progress.completedItems}/{progress.totalItems || '?'}
            </span>
          </div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${pct}%` }} />
          </div>
          <span className="muted" style={{ fontSize: 11.5 }}>
            {progress.currentStep ?? 'Working...'}
          </span>
        </div>
      )}

      {/* Calm Day-0 Set-and-Forget Welcome */}
      {!isRunning && progress.status === 'idle' && progress.lastSuccessAt === null && (
        <div className="card col" style={{ gap: 4, background: '#f8fafc' }}>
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
              className="btn btn-primary"
              style={{ flex: 1 }}
              disabled={busy}
              onClick={() => void handleSync('sync')}
            >
              <RefreshCw size={14} /> Sync Now
            </button>
            <button
              className="btn"
              disabled={busy}
              onClick={() => void handleSync('scan')}
            >
              <Search size={14} /> Scan Preview
            </button>
          </>
        ) : (
          <button className="btn btn-danger" style={{ flex: 1 }} onClick={() => void handleCancel()}>
            <Square size={13} /> Cancel Sync
          </button>
        )}
      </div>

      {/* Summary Metrics */}
      <div className="stat-grid">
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
      </div>

      {/* Scan Preview Summary */}
      {progress.mode === 'scan' && progress.scanPreview && progress.scanPreview.length > 0 && (
        <div className="card col" style={{ gap: 6 }}>
          <div className="row-between">
            <strong style={{ fontSize: 12 }}>Scan Preview</strong>
            <span className="muted">{newScanCount} new/updated</span>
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

      {/* Footer */}
      <div className="row-between" style={{ paddingTop: 2 }}>
        <div className="col" style={{ gap: 1 }}>
          <span className="muted" style={{ fontSize: 11 }}>
            Last sync: {formatTime(progress.lastSuccessAt)}
          </span>
          <span className="muted" style={{ fontSize: 11 }}>
            Next auto: {config.scheduleEnabled ? formatTime(nextScheduledAt) : 'Disabled'}
          </span>
        </div>
        <button className="btn btn-sm" onClick={() => chrome.runtime.openOptionsPage()}>
          <Settings size={13} /> Settings
        </button>
      </div>
      <div
        className="row-between muted"
        style={{ fontSize: 10.5, borderTop: '1px solid #e2e8f0', paddingTop: 6 }}
      >
        <span>100% On-Device • Zero Servers</span>
        <a
          href={PRIVACY_POLICY_URL}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: '#2563eb', textDecoration: 'none' }}
        >
          Privacy Policy
        </a>
      </div>
    </div>
  );
};
