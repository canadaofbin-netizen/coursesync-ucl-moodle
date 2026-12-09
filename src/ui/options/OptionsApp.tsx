import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BookOpen,
  CalendarClock,
  CheckCircle2,
  Cloud,
  Download,
  FolderKey,
  FolderOpen,
  HardDrive,
  RefreshCw,
  ShieldCheck,
  Sliders,
  Trash2,
  Upload,
} from 'lucide-react';
import { DEFAULT_CONFIG, PRIVACY_POLICY_URL } from '../../shared/constants';
import {
  clearFsaaRootHandle,
  clearSyncCachesOnly,
  getFsaaRootHandle,
  getSyncLogs,
  importLegacyRidCache,
  saveFsaaRootHandle,
} from '../../shared/db';
import { sendUiMessage } from '../../shared/messaging';
import type {
  CourseCategoryType,
  DiscoveredCourse,
  SyncConfig,
  SyncLogEntry,
  SyncProgressState,
} from '../../shared/types';

type TabId = 'destination' | 'schedule' | 'courses' | 'organization' | 'logs';

interface PermissionHandle extends FileSystemDirectoryHandle {
  queryPermission?: (desc?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (desc?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
}

declare global {
  interface Window {
    showDirectoryPicker?: (options?: {
      id?: string;
      mode?: 'read' | 'readwrite';
    }) => Promise<FileSystemDirectoryHandle>;
  }
}

export const OptionsApp: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>('destination');
  const [config, setConfig] = useState<SyncConfig>(DEFAULT_CONFIG);
  const [progress, setProgress] = useState<SyncProgressState | null>(null);
  const [fsaaPerm, setFsaaPerm] = useState<'none' | PermissionState>('none');
  const [logs, setLogs] = useState<SyncLogEntry[]>([]);
  const [logFilter, setLogFilter] = useState<'all' | 'warn' | 'error'>('all');
  const [ridJsonInput, setRidJsonInput] = useState('');
  const [toast, setToast] = useState<{ kind: 'success' | 'warn' | 'danger'; text: string } | null>(
    null
  );

  const isRegrantMode = new URLSearchParams(window.location.search).get('action') === 'regrant-fsaa';
  const isGDriveEnabled = typeof __ENABLE_GDRIVE__ === 'undefined' ? true : __ENABLE_GDRIVE__;

  const showToast = (kind: 'success' | 'warn' | 'danger', text: string) => {
    setToast({ kind, text });
    setTimeout(() => setToast(null), 5000);
  };

  const refreshState = useCallback(async () => {
    const res = await sendUiMessage<{ config: SyncConfig; progress: SyncProgressState }>({
      type: 'UI_GET_STATE',
    });
    if (res?.config) setConfig(res.config);
    if (res?.progress) setProgress(res.progress);

    const handle = (await getFsaaRootHandle()) as PermissionHandle | null;
    if (!handle) {
      setFsaaPerm('none');
    } else if (typeof handle.queryPermission === 'function') {
      const state = await handle.queryPermission({ mode: 'readwrite' });
      setFsaaPerm(state);
    } else {
      setFsaaPerm('granted');
    }

    const recentLogs = await getSyncLogs(250);
    setLogs(recentLogs);
  }, []);

  useEffect(() => {
    void refreshState();
    const onStorageChange = () => {
      void refreshState();
    };
    chrome.storage?.onChanged?.addListener(onStorageChange);
    return () => {
      chrome.storage?.onChanged?.removeListener(onStorageChange);
    };
  }, [refreshState]);

  const updateConfig = async (patch: Partial<SyncConfig>) => {
    const res = await sendUiMessage<{ ok: boolean; config?: SyncConfig }>({
      type: 'UI_SAVE_CONFIG',
      patch,
    });
    if (res?.config) {
      setConfig(res.config);
      showToast('success', 'Settings saved.');
    }
  };

  const handlePickLocalFolder = async () => {
    if (typeof window.showDirectoryPicker !== 'function') {
      showToast('danger', 'File System Access API is not supported in this browser.');
      return;
    }
    try {
      const handle = await window.showDirectoryPicker({
        id: 'coursesync-ucl-moodle',
        mode: 'readwrite',
      });
      await saveFsaaRootHandle(handle);
      setFsaaPerm('granted');
      await updateConfig({
        destinationMode: 'local_fsaa',
        fsaaFolderName: handle.name,
      });
    } catch (err) {
      if ((err as DOMException)?.name !== 'AbortError') {
        showToast('danger', `Folder picker failed: ${String(err)}`);
      }
    }
  };

  const handleRegrantAndResume = async () => {
    const handle = (await getFsaaRootHandle()) as PermissionHandle | null;
    if (!handle) {
      await handlePickLocalFolder();
      return;
    }
    try {
      const perm =
        typeof handle.requestPermission === 'function'
          ? await handle.requestPermission({ mode: 'readwrite' })
          : 'granted';
      setFsaaPerm(perm);
      if (perm === 'granted') {
        showToast('success', 'Folder permission granted! Resuming sync...');
        await sendUiMessage({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
      } else {
        showToast('warn', 'Folder write permission was not granted.');
      }
    } catch (err) {
      showToast('danger', `Permission request failed: ${String(err)}`);
    }
  };

  const handleRefreshCourses = async () => {
    showToast('success', 'Scanning enrolled UCL Moodle courses...');
    await sendUiMessage({ type: 'UI_DISCOVER_COURSES' });
    setTimeout(() => void refreshState(), 2500);
  };

  const toggleCourse = async (course: DiscoveredCourse, enabled: boolean) => {
    const existing = config.coursePreferences[course.id] ?? {
      courseId: course.id,
      enabled: course.isInProgress,
    };
    await updateConfig({
      coursePreferences: {
        ...config.coursePreferences,
        [course.id]: { ...existing, enabled },
      },
    });
  };

  const overrideCategory = async (course: DiscoveredCourse, cat: CourseCategoryType) => {
    const existing = config.coursePreferences[course.id] ?? {
      courseId: course.id,
      enabled: course.isInProgress,
    };
    await updateConfig({
      coursePreferences: {
        ...config.coursePreferences,
        [course.id]: { ...existing, categoryOverride: cat },
      },
    });
  };

  const handleImportRidJson = async () => {
    try {
      const parsed = JSON.parse(ridJsonInput) as Record<string, string>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Expected JSON object mapping Moodle resource ID -> filename');
      }
      const res = await importLegacyRidCache(parsed);
      setRidJsonInput('');
      showToast(
        'success',
        `Imported ${res.imported} legacy resource IDs (${res.skippedExisting} already tracked).`
      );
    } catch (err) {
      showToast('danger', `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleGoogleAction = async (
    type:
      | 'UI_GOOGLE_CONNECT'
      | 'UI_GOOGLE_DISCONNECT'
      | 'UI_GOOGLE_CREATE_DEFAULT_FOLDER'
      | 'UI_GOOGLE_OPEN_PICKER',
    successText: string
  ) => {
    const res = await sendUiMessage<{ ok: boolean; config?: SyncConfig; error?: string }>({
      type,
    });
    if (res?.ok) {
      if (res.config) setConfig(res.config);
      showToast('success', successText);
      if (type === 'UI_GOOGLE_OPEN_PICKER') {
        setTimeout(() => void refreshState(), 4000);
      }
    } else {
      showToast('danger', res?.error ?? 'Google Drive action failed.');
    }
  };

  const handleClearCache = async () => {
    await clearSyncCachesOnly();
    showToast('success', 'Cleared sync journal & index cache (Candidate Number locks preserved).');
  };

  const handleResetAll = async () => {
    if (!window.confirm('Reset ALL CourseSync settings, logs, caches, and folder handles?')) {
      return;
    }
    await clearFsaaRootHandle();
    await sendUiMessage({ type: 'UI_RESET_ALL_DATA' });
    setConfig(DEFAULT_CONFIG);
    setFsaaPerm('none');
    setLogs([]);
    showToast('success', 'All extension data has been reset.');
  };

  // Group discovered courses by academic year
  const groupedCourses = config.discoveredCourses.reduce<Record<string, DiscoveredCourse[]>>(
    (acc, c) => {
      const key = c.academicYear ? `Academic Year ${c.academicYear}` : 'Ongoing / Support Modules';
      acc[key] = acc[key] ?? [];
      acc[key].push(c);
      return acc;
    },
    {}
  );

  const filteredLogs = logs.filter((l) =>
    logFilter === 'all' ? true : logFilter === 'error' ? l.level === 'error' : l.level !== 'info'
  );

  return (
    <div className="options-shell">
      <div className="row-between" style={{ marginBottom: 18 }}>
        <div className="col" style={{ gap: 2 }}>
          <h1 style={{ margin: 0, fontSize: 22 }}>CourseSync for UCL Moodle</h1>
          <span className="muted">
            Unofficial student-built sync utility (not affiliated with UCL or Moodle Pty Ltd) • 100%
            on-device, zero relay servers
          </span>
        </div>
        <button
          className="btn btn-primary"
          onClick={() => {
            void sendUiMessage({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
            showToast('success', 'Sync started in background.');
          }}
        >
          <RefreshCw size={14} /> Sync Now
        </button>
      </div>

      {toast && (
        <div
          className={`alert ${
            toast.kind === 'success'
              ? 'alert-success'
              : toast.kind === 'warn'
                ? 'alert-warn'
                : 'alert-danger'
          }`}
          style={{ marginBottom: 14 }}
        >
          {toast.text}
        </div>
      )}

      {/* Dedicated Full-Tab Mode C Recovery Banner */}
      {(isRegrantMode || (config.destinationMode === 'local_fsaa' && fsaaPerm === 'prompt')) && (
        <div className="alert alert-warn" style={{ marginBottom: 16 }}>
          <div className="row-between">
            <div>
              <strong>Action Required: Re-authorize Local Folder Permission</strong>
              <div>
                Chrome reset write access to <code>{config.fsaaFolderName ?? 'your folder'}</code>{' '}
                after restart. Click below to grant write permission and resume syncing immediately.
              </div>
            </div>
            <button className="btn btn-warn" onClick={() => void handleRegrantAndResume()}>
              <FolderKey size={15} /> Grant Permission &amp; Resume Sync
            </button>
          </div>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="tabs">
        <button
          className={`tab-btn ${activeTab === 'destination' ? 'active' : ''}`}
          onClick={() => setActiveTab('destination')}
        >
          <HardDrive size={15} /> Destination
        </button>
        <button
          className={`tab-btn ${activeTab === 'schedule' ? 'active' : ''}`}
          onClick={() => setActiveTab('schedule')}
        >
          <CalendarClock size={15} /> Schedule
        </button>
        <button
          className={`tab-btn ${activeTab === 'courses' ? 'active' : ''}`}
          onClick={() => setActiveTab('courses')}
        >
          <BookOpen size={15} /> Courses ({config.discoveredCourses.length})
        </button>
        <button
          className={`tab-btn ${activeTab === 'organization' ? 'active' : ''}`}
          onClick={() => setActiveTab('organization')}
        >
          <Sliders size={15} /> Organization &amp; Ally
        </button>
        <button
          className={`tab-btn ${activeTab === 'logs' ? 'active' : ''}`}
          onClick={() => {
            setActiveTab('logs');
            void refreshState();
          }}
        >
          <Activity size={15} /> Activity Log &amp; Tools
        </button>
      </div>

      {/* TAB 1: DESTINATION */}
      {activeTab === 'destination' && (
        <div className="col" style={{ gap: 14 }}>
          <div
            className={`radio-card ${config.destinationMode === 'downloads' ? 'selected' : ''}`}
            onClick={() => void updateConfig({ destinationMode: 'downloads' })}
          >
            <div className="row-between">
              <div className="row">
                <Download size={18} color="#2563eb" />
                <strong>Mode B — Chrome Downloads Subfolder (100% Unattended Local)</strong>
              </div>
              <span className="badge badge-success">Active in Phase 1</span>
            </div>
            <p className="muted" style={{ margin: '6px 0 10px' }}>
              Saves organized course materials directly inside your Chrome default{' '}
              <code>Downloads/</code> directory without permission prompts on browser restart.
            </p>
            <div
              className="row"
              onClick={(e) => e.stopPropagation()}
              style={{ maxWidth: 420, marginBottom: 10 }}
            >
              <span className="mono">Downloads/</span>
              <input
                className="input"
                value={config.downloadsSubfolder}
                onChange={(e) => setConfig({ ...config, downloadsSubfolder: e.target.value })}
                onBlur={() =>
                  void updateConfig({
                    downloadsSubfolder: config.downloadsSubfolder.trim() || 'UCL_Moodle_Sync',
                  })
                }
              />
            </div>
            <div className="alert alert-info" onClick={(e) => e.stopPropagation()}>
              <strong>Mode B Checklist for Unattended Sync:</strong>
              <ul style={{ margin: '2px 0 0 18px', padding: 0 }}>
                <li>
                  Ensure Chrome setting{' '}
                  <em>&ldquo;Ask where to save each file before downloading&rdquo;</em> is{' '}
                  <strong>OFF</strong> (otherwise Chrome prompts per file).
                </li>
                <li>
                  Disable third-party download-manager extensions that override download subfolders.
                </li>
              </ul>
            </div>
          </div>

          <div
            className={`radio-card ${config.destinationMode === 'local_fsaa' ? 'selected' : ''}`}
            onClick={() => void updateConfig({ destinationMode: 'local_fsaa' })}
          >
            <div className="row-between">
              <div className="row">
                <FolderOpen size={18} color="#2563eb" />
                <strong>Mode C — Arbitrary Local Folder (Desktop, Documents, External Drive)</strong>
              </div>
              <span
                className={`badge ${
                  fsaaPerm === 'granted'
                    ? 'badge-success'
                    : fsaaPerm === 'prompt'
                      ? 'badge-warn'
                      : fsaaPerm === 'denied'
                        ? 'badge-danger'
                        : 'badge-idle'
                }`}
              >
                {fsaaPerm === 'granted'
                  ? 'Write Access Granted'
                  : fsaaPerm === 'prompt'
                    ? 'Needs 1-Click Re-grant'
                    : fsaaPerm === 'denied'
                      ? 'Access Denied — Pick Again'
                      : 'Not Selected'}
              </span>
            </div>
            <p className="muted" style={{ margin: '6px 0 10px' }}>
              Pick any folder on your computer using Chrome&rsquo;s native File System Access API.
              Streams 150 MB+ decks directly to disk with true filesystem existence checks.
            </p>
            <div className="row" onClick={(e) => e.stopPropagation()}>
              <button className="btn btn-primary btn-sm" onClick={() => void handlePickLocalFolder()}>
                <FolderOpen size={14} />{' '}
                {config.fsaaFolderName ? `Change Folder (${config.fsaaFolderName})` : 'Choose Local Folder'}
              </button>
              {(fsaaPerm === 'prompt' || fsaaPerm === 'denied') && (
                <button className="btn btn-warn btn-sm" onClick={() => void handleRegrantAndResume()}>
                  <FolderKey size={14} /> Re-authorize Now
                </button>
              )}
            </div>
          </div>

          {isGDriveEnabled && (
            <div
              className={`radio-card ${config.destinationMode === 'google_drive' ? 'selected' : ''}`}
              onClick={() => void updateConfig({ destinationMode: 'google_drive' })}
            >
              <div className="row-between">
                <div className="row">
                  <Cloud size={18} color="#2563eb" />
                  <strong>Mode A — Google Drive Folder (drive.file + Google Picker)</strong>
                </div>
                <span
                  className={`badge ${
                    config.googleConnected || config.googleConnectedEmail
                      ? 'badge-success'
                      : 'badge-idle'
                  }`}
                >
                  {config.googleConnectedEmail
                    ? `Connected: ${config.googleConnectedEmail}`
                    : config.googleConnected
                      ? 'Connected'
                      : 'Not Connected'}
                </span>
              </div>
              <p className="muted" style={{ margin: '6px 0 10px' }}>
                Unattended daily uploads directly to your own Google Drive (My Drive or Shared
                Drives). Uses strictly the least-privilege <code>drive.file</code> scope — CourseSync
                can only access folders &amp; files it creates or that you select, never your other
                Drive files.{' '}
                <a
                  href={PRIVACY_POLICY_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  style={{ color: '#2563eb' }}
                >
                  Privacy Policy &amp; Google Limited Use
                </a>
              </p>
            <div className="col" style={{ gap: 8 }} onClick={(e) => e.stopPropagation()}>
              <div className="row" style={{ flexWrap: 'wrap' }}>
                {!(config.googleConnected || config.googleConnectedEmail) ? (
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={() =>
                      void handleGoogleAction('UI_GOOGLE_CONNECT', 'Connected Google Drive account.')
                    }
                  >
                    <Cloud size={14} /> Connect Google Drive
                  </button>
                ) : (
                  <>
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={() =>
                        void handleGoogleAction(
                          'UI_GOOGLE_CREATE_DEFAULT_FOLDER',
                          'Default folder My Drive/UCL_Moodle_Sync ready.'
                        )
                      }
                    >
                      <FolderOpen size={14} /> Use Default Folder (UCL_Moodle_Sync)
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={() =>
                        void handleGoogleAction(
                          'UI_GOOGLE_OPEN_PICKER',
                          'Opened Google Picker window.'
                        )
                      }
                    >
                      <FolderKey size={14} /> Pick Existing Folder (Google Picker)
                    </button>
                    <button
                      className="btn btn-danger btn-sm"
                      onClick={() =>
                        void handleGoogleAction(
                          'UI_GOOGLE_DISCONNECT',
                          'Disconnected & revoked Google Drive access.'
                        )
                      }
                    >
                      Disconnect &amp; Revoke
                    </button>
                  </>
                )}
              </div>

              {config.googleDriveFolderName && (
                <div className="alert alert-success">
                  Selected Drive Folder: <strong>{config.googleDriveFolderName}</strong>{' '}
                  <span className="mono">({config.googleDriveFolderId})</span>
                </div>
              )}

              <details style={{ marginTop: 4 }}>
                <summary className="muted" style={{ cursor: 'pointer', fontSize: 12 }}>
                  Developer / Self-Hosting Overrides (Not needed for normal use)
                </summary>
                <div className="col" style={{ gap: 8, marginTop: 8, maxWidth: 520 }}>
                  <label className="muted">
                    Hosted Picker URL (e.g. https://&lt;user&gt;.github.io/coursesync-ucl/picker.html)
                    <input
                      className="input"
                      placeholder="https://your-domain.example/picker.html"
                      value={config.googlePickerBaseUrl}
                      onChange={(e) => setConfig({ ...config, googlePickerBaseUrl: e.target.value })}
                      onBlur={() =>
                        void updateConfig({ googlePickerBaseUrl: config.googlePickerBaseUrl.trim() })
                      }
                    />
                  </label>
                  <label className="muted">
                    GCP Project Number (<code>appId</code> for Google Picker)
                    <input
                      className="input"
                      placeholder="e.g. 123456789012"
                      value={config.googleGcpProjectNumber}
                      onChange={(e) =>
                        setConfig({ ...config, googleGcpProjectNumber: e.target.value })
                      }
                      onBlur={() =>
                        void updateConfig({
                          googleGcpProjectNumber: config.googleGcpProjectNumber.trim(),
                        })
                      }
                    />
                  </label>
                  <label className="muted">
                    Google Picker API Key (restricted strictly to Google Picker API)
                    <input
                      type="password"
                      className="input"
                      placeholder="AIza..."
                      value={config.googlePickerApiKey}
                      onChange={(e) => setConfig({ ...config, googlePickerApiKey: e.target.value })}
                      onBlur={() =>
                        void updateConfig({ googlePickerApiKey: config.googlePickerApiKey.trim() })
                      }
                    />
                  </label>
                  <label className="muted">
                    Web OAuth Client ID (for Edge / Brave / Naver Whale <code>launchWebAuthFlow</code>)
                    <input
                      className="input"
                      placeholder="xxxx.apps.googleusercontent.com"
                      value={config.googleWebClientId}
                      onChange={(e) => setConfig({ ...config, googleWebClientId: e.target.value })}
                      onBlur={() =>
                        void updateConfig({ googleWebClientId: config.googleWebClientId.trim() })
                      }
                    />
                  </label>
                </div>
              </details>
            </div>
          </div>
          )}
        </div>
      )}

      {/* TAB 2: SCHEDULE */}
      {activeTab === 'schedule' && (
        <div className="card col" style={{ gap: 14 }}>
          <label className="row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={config.scheduleEnabled}
              onChange={(e) => void updateConfig({ scheduleEnabled: e.target.checked })}
            />
            <strong>Enable automatic daily Moodle sync</strong>
          </label>

          <div className="col" style={{ maxWidth: 340 }}>
            <label style={{ fontWeight: 600 }}>Daily Sync Time (Local Wall-Clock, DST-Safe)</label>
            <div className="row">
              <input
                type="time"
                className="input"
                value={config.dailyTime}
                onChange={(e) => void updateConfig({ dailyTime: e.target.value })}
              />
              <button className="btn btn-sm" onClick={() => void updateConfig({ dailyTime: '06:00' })}>
                06:00
              </button>
              <button className="btn btn-sm" onClick={() => void updateConfig({ dailyTime: '08:00' })}>
                08:00
              </button>
            </div>
          </div>

          <label className="row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={config.catchUpOnWakeOrStartup}
              onChange={(e) => void updateConfig({ catchUpOnWakeOrStartup: e.target.checked })}
            />
            <span>
              <strong>Catch up after sleep/restart:</strong> If your laptop was asleep at{' '}
              <code>{config.dailyTime}</code>, wait briefly for Wi-Fi and sync automatically.
            </span>
          </label>

          <label className="row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={config.notificationsEnabled}
              onChange={(e) => void updateConfig({ notificationsEnabled: e.target.checked })}
            />
            <span>Show desktop notifications for new materials, login expiry, or folder prompts</span>
          </label>

          <div className="col" style={{ maxWidth: 420 }}>
            <label style={{ fontWeight: 600 }}>Lecturer In-Place Revision Check Window</label>
            <select
              className="select"
              value={config.revisionCheckWindow}
              onChange={(e) =>
                void updateConfig({
                  revisionCheckWindow: e.target.value as SyncConfig['revisionCheckWindow'],
                })
              }
            >
              <option value="manual_only">Append-Only (Default — never overwrite already-synced files)</option>
              <option value="30d">Rolling 30 days (re-check &amp; overwrite if lecturer edits slides)</option>
              <option value="all_active">All active-course files every sync</option>
            </select>
          </div>
        </div>
      )}

      {/* TAB 3: COURSES */}
      {activeTab === 'courses' && (
        <div className="col" style={{ gap: 14 }}>
          <div className="row-between">
            <span className="muted">
              Active in-progress courses are enabled automatically; archived past years stay
              unchecked to prevent surprise multi-GB downloads.
            </span>
            <button className="btn btn-primary btn-sm" onClick={() => void handleRefreshCourses()}>
              <RefreshCw size={13} /> Refresh Courses from Moodle
            </button>
          </div>

          {config.discoveredCourses.length === 0 ? (
            <div className="card">
              No courses discovered yet. Make sure you are signed into{' '}
              <code>moodle.ucl.ac.uk</code> and click <strong>Refresh Courses from Moodle</strong>.
            </div>
          ) : (
            Object.entries(groupedCourses).map(([groupLabel, list]) => (
              <div key={groupLabel} className="card col" style={{ gap: 8 }}>
                <strong>{groupLabel}</strong>
                <table className="table">
                  <thead>
                    <tr>
                      <th style={{ width: 34 }}>Sync</th>
                      <th>Code</th>
                      <th>Course Title</th>
                      <th>Category</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((c) => {
                      const pref = config.coursePreferences[c.id];
                      const enabled = pref ? pref.enabled : c.isInProgress;
                      const cat = pref?.categoryOverride ?? c.categoryType;
                      return (
                        <tr key={c.id}>
                          <td>
                            <input
                              type="checkbox"
                              checked={enabled}
                              onChange={(e) => void toggleCourse(c, e.target.checked)}
                            />
                          </td>
                          <td className="mono">{c.primaryCode}</td>
                          <td>{c.cleanTitle}</td>
                          <td>
                            <select
                              className="select"
                              style={{ padding: '3px 6px', width: 110 }}
                              value={cat}
                              onChange={(e) =>
                                void overrideCategory(c, e.target.value as CourseCategoryType)
                              }
                            >
                              <option value="credit">Credit</option>
                              <option value="support">Support</option>
                            </select>
                          </td>
                          <td>
                            <span className={`badge ${c.isInProgress ? 'badge-success' : 'badge-idle'}`}>
                              {c.isInProgress ? 'In Progress' : 'Archived'}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ))
          )}
        </div>
      )}

      {/* TAB 4: ORGANIZATION & ALLY */}
      {activeTab === 'organization' && (
        <div className="col" style={{ gap: 14 }}>
          <div className="card col" style={{ gap: 10 }}>
            <strong>Folder &amp; Filename Naming Preset</strong>

            <div
              className={`radio-card ${config.namingPreset === 'clean_mirror' ? 'selected' : ''}`}
              onClick={() => void updateConfig({ namingPreset: 'clean_mirror' })}
            >
              <div className="row-between">
                <strong>Clean Moodle Mirror (Default for UCL Students)</strong>
                <span className="badge badge-success">Default</span>
              </div>
              <div className="muted" style={{ marginTop: 4 }}>
                Preserves original lecturer filenames inside ordered section folders:{' '}
                <code>BASC0047 - Machine Reasoning/01_Week 1/Lecture 1.pptx</code>
              </div>
            </div>

            <div
              className={`radio-card ${config.namingPreset === 'ucl_strict' ? 'selected' : ''}`}
              onClick={() =>
                void updateConfig({ namingPreset: 'ucl_strict', generateIndexMd: true })
              }
            >
              <div className="row-between">
                <strong>UCL Strict Academic Mode (<code>ucl_format_rules.md</code> + <code>INDEX.md</code>)</strong>
                <span className="badge badge-idle">Opt-in Power Mode</span>
              </div>
              <div className="muted" style={{ marginTop: 4 }}>
                Deterministic <code>01_BASC0047_.../02_Lectures/Week_01_.../BASC0047_Week_01_...</code>{' '}
                naming, <code>Homework/</code> &amp; <code>Readings/</code> isolation,{' '}
                <code>90_Support_and_Handbooks/</code>, and Obsidian-compatible{' '}
                <code>INDEX.md</code> + SHA-256 Master Manifest.
              </div>
            </div>

            <label className="row" style={{ cursor: 'pointer', marginTop: 4 }}>
              <input
                type="checkbox"
                checked={config.generateIndexMd || config.namingPreset === 'ucl_strict'}
                disabled={config.namingPreset === 'ucl_strict'}
                onChange={(e) => void updateConfig({ generateIndexMd: e.target.checked })}
              />
              <span>Generate course <code>INDEX.md</code> &amp; SHA-256 Master Manifest (skips rewrite when unchanged)</span>
            </label>
          </div>

          <div className="card col" style={{ gap: 10 }}>
            <strong>Blackboard Ally (A↓) Tagged PDF Dual-Format Conversion</strong>
            <label className="row" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={config.allyEnabled}
                onChange={(e) => void updateConfig({ allyEnabled: e.target.checked })}
              />
              <span>
                Automatically generate searchable Tagged PDFs alongside <code>.pptx</code>,{' '}
                <code>.ppt</code>, and <code>.docx</code> files (skips automatically if lecturer
                uploaded a native PDF)
              </span>
            </label>
            <label className="row" style={{ cursor: 'pointer', paddingLeft: 22 }}>
              <input
                type="checkbox"
                disabled={!config.allyEnabled}
                checked={config.allyAlwaysKeepCopy}
                onChange={(e) => void updateConfig({ allyAlwaysKeepCopy: e.target.checked })}
              />
              <span>Always keep an extra <code>*_Ally.pdf</code> even when a native lecturer PDF exists</span>
            </label>
          </div>

          <div className="card col" style={{ gap: 10 }}>
            <div className="row">
              <ShieldCheck size={16} color="#059669" />
              <strong>Anonymous Marking Candidate Copy &amp; Guardrails</strong>
            </div>

            <div className="col" style={{ maxWidth: 360 }}>
              <label style={{ fontWeight: 600 }}>UCL Candidate Number (Optional)</label>
              <input
                className="input"
                placeholder="e.g. ABCD1 (leave blank to disable)"
                value={config.candidateNumber}
                onChange={(e) => setConfig({ ...config, candidateNumber: e.target.value })}
                onBlur={() =>
                  void updateConfig({
                    candidateNumber: config.candidateNumber.trim().toUpperCase(),
                  })
                }
              />
              <span className="muted">
                Creates a <strong>create-once, never-overwrite</strong> working copy (e.g.{' '}
                <code>Homework/ABCD1.Rmd</code>) alongside blank homework templates. Your edits are
                strictly protected.
              </span>
            </div>

            <label className="row" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={config.includeAssignmentFeedback}
                onChange={(e) =>
                  void updateConfig({ includeAssignmentFeedback: e.target.checked })
                }
              />
              <span>Download personal tutor feedback files from Moodle Assignments</span>
            </label>

            <label className="row" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={config.skipLargeMedia}
                onChange={(e) => void updateConfig({ skipLargeMedia: e.target.checked })}
              />
              <span>
                Skip large video/audio files over{' '}
                <strong>{Math.round(config.maxMediaSizeBytes / (1024 * 1024))} MiB</strong>{' '}
                (prevents downloading multi-GB media dumps)
              </span>
            </label>
          </div>
        </div>
      )}

      {/* TAB 5: LOGS & TOOLS */}
      {activeTab === 'logs' && (
        <div className="col" style={{ gap: 14 }}>
          <div className="card col" style={{ gap: 10 }}>
            <strong>Maintenance &amp; Tools</strong>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <button
                className="btn btn-sm"
                onClick={() => {
                  void sendUiMessage({
                    type: 'UI_TRIGGER_SYNC',
                    mode: 'sync',
                    forceVerify: true,
                    forceRebuildIndex: true,
                  });
                  showToast('success', 'Started Force Verify & Index Rebuild.');
                }}
              >
                <CheckCircle2 size={13} /> Force Verify &amp; Rebuild INDEX.md
              </button>
              <button className="btn btn-sm" onClick={() => void handleClearCache()}>
                Clear Sync Cache
              </button>
              <button className="btn btn-danger btn-sm" onClick={() => void handleResetAll()}>
                <Trash2 size={13} /> Reset All Data
              </button>
            </div>
            <details style={{ marginTop: 4 }}>
              <summary className="muted" style={{ cursor: 'pointer', fontSize: 12 }}>
                Migrating from Python <code>ucl_sync.py</code>? Import legacy <code>.moodle_rid_cache.json</code>
              </summary>
              <div className="col" style={{ gap: 8, marginTop: 8 }}>
                <span className="muted">
                  Paste your <code>.moodle_rid_cache.json</code> below to mark existing resource IDs
                  as already synced without re-downloading duplicates.
                </span>
                <textarea
                  className="textarea"
                  placeholder='{"8850997": "BASC0047 Lecture 5 .pptx", ...}'
                  value={ridJsonInput}
                  onChange={(e) => setRidJsonInput(e.target.value)}
                />
                <div className="row">
                  <button
                    className="btn btn-primary btn-sm"
                    disabled={!ridJsonInput.trim()}
                    onClick={() => void handleImportRidJson()}
                  >
                    <Upload size={13} /> Import Resource IDs
                  </button>
                </div>
              </div>
            </details>
          </div>

          <div className="card col" style={{ gap: 10 }}>
            <div className="row-between">
              <strong>
                Activity Log ({filteredLogs.length})
                {progress?.status ? ` • Status: ${progress.status}` : ''}
              </strong>
              <div className="row">
                <select
                  className="select"
                  style={{ width: 130, padding: '4px 8px' }}
                  value={logFilter}
                  onChange={(e) => setLogFilter(e.target.value as 'all' | 'warn' | 'error')}
                >
                  <option value="all">All events</option>
                  <option value="warn">Warnings &amp; Errors</option>
                  <option value="error">Errors only</option>
                </select>
                <button className="btn btn-sm" onClick={() => void refreshState()}>
                  <RefreshCw size={12} /> Refresh
                </button>
              </div>
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 145 }}>Time</th>
                  <th style={{ width: 70 }}>Level</th>
                  <th style={{ width: 95 }}>Course</th>
                  <th>Message</th>
                </tr>
              </thead>
              <tbody>
                {filteredLogs.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="muted">
                      No log entries yet.
                    </td>
                  </tr>
                ) : (
                  filteredLogs.slice(0, 100).map((entry) => (
                    <tr key={entry.id ?? entry.timestamp}>
                      <td className="mono">{new Date(entry.timestamp).toLocaleString()}</td>
                      <td>
                        <span
                          className={`badge ${
                            entry.level === 'error'
                              ? 'badge-danger'
                              : entry.level === 'warn'
                                ? 'badge-warn'
                                : entry.level === 'success'
                                  ? 'badge-success'
                                  : 'badge-idle'
                          }`}
                        >
                          {entry.level}
                        </span>
                      </td>
                      <td className="mono">{entry.courseCode ?? '-'}</td>
                      <td>
                        {entry.message}
                        {entry.detail && (
                          <div className="muted mono" style={{ marginTop: 2 }}>
                            {entry.detail}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
