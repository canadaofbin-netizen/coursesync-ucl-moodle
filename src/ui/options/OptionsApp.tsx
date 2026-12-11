import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  BookOpen,
  CalendarClock,
  CheckCircle2,
  Cloud,
  Copy,
  Download,
  FolderKey,
  FolderOpen,
  HardDrive,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
  Sliders,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  DEFAULT_CONFIG,
  INITIAL_PROGRESS,
  PRIVACY_POLICY_URL,
  STORAGE_KEYS,
} from '../../shared/constants';
import { isValidDailyTime } from '../../background/scheduler';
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
  CoursePreference,
  DiscoveredCourse,
  SyncConfig,
  SyncLogEntry,
  SyncProgressState,
  UiTriggerResponse,
} from '../../shared/types';

/** Text inputs whose in-progress value lives in a draft that background refreshes never overwrite. */
type DraftField =
  | 'downloadsSubfolder'
  | 'googlePickerBaseUrl'
  | 'googleGcpProjectNumber'
  | 'googlePickerApiKey'
  | 'googleWebClientId'
  | 'candidateNumber'
  | 'dailyTime';

type ConfigResponse = { ok?: boolean; config?: SyncConfig; error?: string };

const LOG_REFRESH_THROTTLE_MS = 2000;
/** Interactive Google sign-in can take minutes (account chooser, 2FA). */
const GOOGLE_CONNECT_TIMEOUT_MS = 5 * 60 * 1000;

type TabId = 'destination' | 'schedule' | 'courses' | 'organization' | 'logs';
const TAB_ORDER: TabId[] = ['destination', 'schedule', 'courses', 'organization', 'logs'];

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

function getBrandIconUrl(): string | null {
  try {
    return typeof chrome !== 'undefined' && chrome.runtime?.getURL
      ? chrome.runtime.getURL('icons/icon48.png')
      : null;
  } catch {
    return null;
  }
}

function getExtensionVersion(): string {
  try {
    return typeof chrome !== 'undefined' && chrome.runtime?.getManifest
      ? chrome.runtime.getManifest().version || '0.1.1'
      : '0.1.1';
  } catch {
    return '0.1.1';
  }
}

function radioKeyHandler(onActivate: () => void) {
  return (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onActivate();
    }
  };
}

export const OptionsApp: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>('destination');
  const [config, setConfig] = useState<SyncConfig>(DEFAULT_CONFIG);
  const [progress, setProgress] = useState<SyncProgressState | null>(null);
  const [fsaaPerm, setFsaaPerm] = useState<'none' | PermissionState>('none');
  const [logs, setLogs] = useState<SyncLogEntry[]>([]);
  const [logFilter, setLogFilter] = useState<'all' | 'warn' | 'error'>('all');
  const [courseQuery, setCourseQuery] = useState('');
  const [discoveringCourses, setDiscoveringCourses] = useState(false);
  const [ridJsonInput, setRidJsonInput] = useState('');
  const [toast, setToast] = useState<{ kind: 'success' | 'warn' | 'danger'; text: string } | null>(
    null
  );
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [drafts, setDrafts] = useState<Partial<Record<DraftField, string>>>({});
  // Monotonic counters: a response is applied only if no newer request has been issued since.
  const stateRequestRef = useRef(0);
  const logsRequestRef = useRef(0);
  const logsThrottleRef = useRef<{ timer: ReturnType<typeof setTimeout> | null; lastAt: number }>({
    timer: null,
    lastAt: 0,
  });
  const tabRefs = useRef<Record<TabId, HTMLButtonElement | null>>({
    destination: null,
    schedule: null,
    courses: null,
    organization: null,
    logs: null,
  });

  const isRegrantMode = new URLSearchParams(window.location.search).get('action') === 'regrant-fsaa';
  const isGDriveEnabled = typeof __ENABLE_GDRIVE__ === 'undefined' ? true : __ENABLE_GDRIVE__;
  const isRunning = progress?.status === 'running' || progress?.status === 'scanning';
  const brandIconUrl = getBrandIconUrl();
  const extVersion = getExtensionVersion();

  const showToast = useCallback((kind: 'success' | 'warn' | 'danger', text: string) => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    setToast({ kind, text });
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 4500);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const refreshLogs = useCallback(async () => {
    const reqId = ++logsRequestRef.current;
    try {
      const recentLogs = await getSyncLogs(250);
      if (reqId === logsRequestRef.current) setLogs(recentLogs);
    } catch {
      // IndexedDB unavailable; keep the previous log view
    }
  }, []);

  /** Coalesces log reloads triggered by frequent progress writes (~every 300ms during a sync). */
  const scheduleLogsRefresh = useCallback(() => {
    const t = logsThrottleRef.current;
    if (t.timer) return;
    const wait = Math.max(0, LOG_REFRESH_THROTTLE_MS - (Date.now() - t.lastAt));
    t.timer = setTimeout(() => {
      t.timer = null;
      t.lastAt = Date.now();
      void refreshLogs();
    }, wait);
  }, [refreshLogs]);

  const refreshFsaaPerm = useCallback(async () => {
    try {
      const handle = (await getFsaaRootHandle()) as PermissionHandle | null;
      if (!handle) {
        setFsaaPerm('none');
      } else if (typeof handle.queryPermission === 'function') {
        setFsaaPerm(await handle.queryPermission({ mode: 'readwrite' }));
      } else {
        setFsaaPerm('granted');
      }
    } catch {
      // Keep previous permission state
    }
  }, []);

  /** Applies a config snapshot; also invalidates older in-flight UI_GET_STATE responses. */
  const applyConfig = useCallback((next: SyncConfig) => {
    stateRequestRef.current++;
    setConfig(next);
  }, []);

  const refreshState = useCallback(async () => {
    const reqId = ++stateRequestRef.current;
    try {
      const res = await sendUiMessage<{ config?: SyncConfig; progress?: SyncProgressState }>({
        type: 'UI_GET_STATE',
      });
      if (reqId === stateRequestRef.current) {
        // Text inputs read from `drafts` first, so replacing config never clobbers typing.
        if (res?.config) setConfig(res.config);
        if (res?.progress) setProgress(res.progress);
      }
    } catch {
      // Transient SW wake errors
    }
    await refreshFsaaPerm();
    await refreshLogs();
  }, [refreshFsaaPerm, refreshLogs]);

  useEffect(() => {
    void refreshState();
    const onStorageChange = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string
    ) => {
      if (areaName === 'local' && changes[STORAGE_KEYS.CONFIG]) {
        void refreshState();
        return;
      }
      if (areaName === 'session' && changes[STORAGE_KEYS.PROGRESS]) {
        const next = changes[STORAGE_KEYS.PROGRESS].newValue as SyncProgressState | undefined;
        setProgress(next ? { ...INITIAL_PROGRESS, ...next } : INITIAL_PROGRESS);
        scheduleLogsRefresh();
      }
    };
    chrome.storage?.onChanged?.addListener(onStorageChange);
    const throttle = logsThrottleRef.current;
    return () => {
      chrome.storage?.onChanged?.removeListener(onStorageChange);
      if (throttle.timer) clearTimeout(throttle.timer);
      throttle.timer = null;
    };
  }, [refreshState, scheduleLogsRefresh]);

  const updateConfig = async (
    patch: Partial<SyncConfig>,
    toastMsg = 'Settings saved.'
  ): Promise<boolean> => {
    const res = await sendUiMessage<ConfigResponse>({ type: 'UI_SAVE_CONFIG', patch });
    if (res?.config) {
      applyConfig(res.config);
      showToast('success', toastMsg);
      return true;
    }
    showToast('danger', res?.error ?? 'Failed to save settings.');
    return false;
  };

  const draftValue = (field: DraftField): string => drafts[field] ?? String(config[field] ?? '');

  const setDraft = (field: DraftField, value: string) => {
    setDrafts((d) => ({ ...d, [field]: value }));
  };

  const clearDraft = (field: DraftField, ifValue?: string) => {
    setDrafts((d) => {
      if (!(field in d)) return d;
      if (ifValue !== undefined && d[field] !== ifValue) return d; // User kept typing
      const next = { ...d };
      delete next[field];
      return next;
    });
  };

  /** Saves a text draft on blur. The draft is dropped on success, or kept on failure so input isn't lost. */
  const commitDraft = async (field: DraftField, normalize: (v: string) => string) => {
    const raw = drafts[field];
    if (raw === undefined) return;
    const value = normalize(raw);
    if (value === config[field]) {
      clearDraft(field, raw);
      return;
    }
    const ok = await updateConfig({ [field]: value } as Partial<SyncConfig>);
    if (ok) clearDraft(field, raw);
  };

  const commitDailyTime = async (value: string) => {
    if (!isValidDailyTime(value)) return;
    setDraft('dailyTime', value);
    const ok = value === config.dailyTime ? true : await updateConfig({ dailyTime: value });
    if (ok) clearDraft('dailyTime', value);
  };

  const triggerSync = async (
    msg: { mode: 'sync' | 'scan'; forceVerify?: boolean; forceRebuildIndex?: boolean },
    startedText: string
  ) => {
    try {
      const res = await sendUiMessage<UiTriggerResponse>({ type: 'UI_TRIGGER_SYNC', ...msg });
      if (res?.ok) {
        showToast('success', startedText);
      } else if (res?.alreadyRunning) {
        showToast('warn', res.error ?? 'A sync is already running.');
      } else {
        showToast('danger', res?.error ?? 'Failed to start sync.');
      }
    } catch (err) {
      showToast('danger', `Failed to start sync: ${String(err)}`);
    }
  };

  const handleCancelSync = async () => {
    showToast('warn', 'Cancelling sync...');
    const res = await sendUiMessage<{ ok?: boolean; error?: string }>({ type: 'UI_CANCEL_SYNC' });
    if (!res?.ok) showToast('danger', res?.error ?? 'Failed to cancel sync.');
  };

  const handleTabKeyDown = (e: React.KeyboardEvent, current: TabId) => {
    const idx = TAB_ORDER.indexOf(current);
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % TAB_ORDER.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = TAB_ORDER.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      const nextTab = TAB_ORDER[nextIdx];
      setActiveTab(nextTab);
      tabRefs.current[nextTab]?.focus();
      if (nextTab === 'logs') void refreshState();
    }
  };

  const handlePickLocalFolder = async () => {
    if (isRunning) {
      showToast('warn', 'Cannot change the destination while a sync is running. Cancel it first.');
      return;
    }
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
        await triggerSync({ mode: 'sync' }, 'Folder permission granted! Resuming sync...');
      } else {
        showToast('warn', 'Folder write permission was not granted.');
      }
    } catch (err) {
      showToast('danger', `Permission request failed: ${String(err)}`);
    }
  };

  const handleRefreshCourses = async () => {
    setDiscoveringCourses(true);
    showToast('success', 'Scanning enrolled UCL Moodle courses...');
    try {
      const res = await sendUiMessage<UiTriggerResponse>({ type: 'UI_DISCOVER_COURSES' });
      if (!res?.ok) {
        showToast(res?.alreadyRunning ? 'warn' : 'danger', res?.error ?? 'Course refresh failed.');
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
      await refreshState();
    } catch (err) {
      showToast('danger', `Course refresh failed: ${String(err)}`);
    } finally {
      setDiscoveringCourses(false);
    }
  };

  /**
   * Course preference edits go through UI_SET_COURSE_PREF(S), which the SW merges per courseId in
   * its config write queue, so rapid clicks (or a concurrent engine write) can't drop each other.
   */
  const saveCoursePrefs = async (
    prefs: Record<number, Partial<CoursePreference>>,
    toastMsg = 'Settings saved.'
  ) => {
    // Optimistic local merge so fast consecutive clicks render immediately
    setConfig((c) => {
      const merged = { ...c.coursePreferences };
      for (const [id, pref] of Object.entries(prefs)) {
        const courseId = Number(id);
        const base = merged[courseId] ?? {
          courseId,
          enabled: c.discoveredCourses.find((d) => d.id === courseId)?.isInProgress ?? false,
        };
        merged[courseId] = { ...base, ...pref, courseId };
      }
      return { ...c, coursePreferences: merged };
    });
    const ids = Object.keys(prefs);
    const res =
      ids.length === 1
        ? await sendUiMessage<ConfigResponse>({
            type: 'UI_SET_COURSE_PREF',
            courseId: Number(ids[0]),
            pref: prefs[Number(ids[0])],
          })
        : await sendUiMessage<ConfigResponse>({ type: 'UI_SET_COURSE_PREFS', prefs });
    if (res?.config) {
      applyConfig(res.config);
      showToast('success', toastMsg);
    } else {
      showToast('danger', res?.error ?? 'Failed to save course selection.');
      void refreshState();
    }
  };

  const toggleCourse = async (course: DiscoveredCourse, enabled: boolean) => {
    await saveCoursePrefs({ [course.id]: { enabled } });
  };

  const bulkSetCourses = async (mode: 'active_only' | 'none') => {
    const updates: Record<number, Partial<CoursePreference>> = {};
    for (const c of config.discoveredCourses) {
      updates[c.id] = { enabled: mode === 'active_only' ? c.isInProgress : false };
    }
    await saveCoursePrefs(
      updates,
      mode === 'active_only'
        ? 'Enabled active in-progress courses only.'
        : 'Unchecked all courses.'
    );
  };

  const overrideCategory = async (course: DiscoveredCourse, cat: CourseCategoryType) => {
    await saveCoursePrefs({ [course.id]: { categoryOverride: cat } });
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
    const res = await sendUiMessage<ConfigResponse>(
      { type },
      type === 'UI_GOOGLE_CONNECT'
        ? {
            timeoutMs: GOOGLE_CONNECT_TIMEOUT_MS,
            noResponseError:
              'Google sign-in did not finish (it timed out or the extension background restarted). Please try again.',
          }
        : {}
    );
    if (res?.ok) {
      if (res.config) applyConfig(res.config);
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

  const handleCopyLogs = async () => {
    const lines = filteredLogs.slice(0, 100).map((entry) => {
      const ts = new Date(entry.timestamp).toISOString();
      const course = entry.courseCode ?? '-';
      const detail = entry.detail ? ` | ${entry.detail}` : '';
      return `[${ts}] [${entry.level.toUpperCase()}] [${course}] ${entry.message}${detail}`;
    });
    const text =
      lines.length > 0
        ? `CourseSync v${extVersion} Activity Log (${lines.length} entries)\n${lines.join('\n')}`
        : `CourseSync v${extVersion} Activity Log (empty)`;
    try {
      await navigator.clipboard.writeText(text);
      showToast('success', `Copied ${lines.length} log entries to clipboard.`);
    } catch {
      showToast('warn', 'Clipboard write unavailable in this browser context.');
    }
  };

  const handleResetAll = async () => {
    if (!window.confirm('Reset ALL CourseSync settings, logs, caches, and folder handles?')) {
      return;
    }
    try {
      await clearFsaaRootHandle();
    } catch {
      // Continue with SW reset
    }
    const res = await sendUiMessage<ConfigResponse>({ type: 'UI_RESET_ALL_DATA' });
    if (!res?.ok) {
      showToast('danger', res?.error ?? 'Reset failed.');
      return;
    }
    applyConfig(res.config ?? DEFAULT_CONFIG);
    setDrafts({});
    setFsaaPerm('none');
    setLogs([]);
    showToast('success', 'All extension data has been reset.');
  };

  const normalizedQuery = courseQuery.trim().toLowerCase();
  const visibleCourses = normalizedQuery
    ? config.discoveredCourses.filter(
        (c) =>
          c.primaryCode.toLowerCase().includes(normalizedQuery) ||
          c.cleanTitle.toLowerCase().includes(normalizedQuery)
      )
    : config.discoveredCourses;

  // Group discovered courses by academic year
  const groupedCourses = visibleCourses.reduce<Record<string, DiscoveredCourse[]>>((acc, c) => {
    const key = c.academicYear ? `Academic Year ${c.academicYear}` : 'Ongoing / Support Modules';
    acc[key] = acc[key] ?? [];
    acc[key].push(c);
    return acc;
  }, {});

  const filteredLogs = logs.filter((l) =>
    logFilter === 'all' ? true : logFilter === 'error' ? l.level === 'error' : l.level !== 'info'
  );

  return (
    <div className="options-shell">
      <header className="row-between options-header" style={{ marginBottom: 18 }}>
        <div className="row" style={{ gap: 10 }}>
          {brandIconUrl && (
            <img src={brandIconUrl} alt="" aria-hidden="true" className="brand-icon-lg" />
          )}
          <div className="col" style={{ gap: 2 }}>
            <h1 style={{ margin: 0, fontSize: 22 }}>CourseSync for UCL Moodle</h1>
            <span className="muted">
              Unofficial student-built sync utility (not affiliated with UCL or Moodle Pty Ltd) •
              100% on-device, zero relay servers
            </span>
          </div>
        </div>
        {isRunning ? (
          <div className="row" style={{ gap: 8 }}>
            <span className="badge badge-running" role="status">
              <Loader2 size={12} className="spin" aria-hidden="true" />{' '}
              {progress?.status === 'scanning' ? 'Scanning...' : 'Syncing...'}
            </span>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={() => void handleCancelSync()}
            >
              <Square size={12} aria-hidden="true" /> Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void triggerSync({ mode: 'sync' }, 'Sync started in background.')}
          >
            <RefreshCw size={14} aria-hidden="true" /> Sync Now
          </button>
        )}
      </header>

      {/* Non-layout-shifting Floating Snackbar Toast */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`alert toast-float ${
            toast.kind === 'success'
              ? 'alert-success'
              : toast.kind === 'warn'
                ? 'alert-warn'
                : 'alert-danger'
          }`}
        >
          <span>{toast.text}</span>
          <button
            type="button"
            className="btn btn-ghost"
            aria-label="Dismiss notification"
            onClick={() => setToast(null)}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      {progress?.status === 'needs_action' && (
        <div className="alert alert-warn" role="alert" style={{ marginBottom: 16 }}>
          <div className="row-between" style={{ flexWrap: 'wrap' }}>
            <div>
              <strong>Moodle needs you to complete an action (policy/MFA) in the browser</strong>
              <div>
                Open UCL Moodle in a normal tab, accept the site policy or finish multi-factor
                sign-in, then click Sync Now.
              </div>
            </div>
            <button
              type="button"
              className="btn btn-warn btn-sm"
              onClick={() => void sendUiMessage({ type: 'UI_OPEN_RECOVERY_TAB', action: 'moodle-login' })}
            >
              Open UCL Moodle
            </button>
          </div>
        </div>
      )}

      {/* Dedicated Full-Tab Mode C Recovery Banner */}
      {(isRegrantMode || (config.destinationMode === 'local_fsaa' && fsaaPerm === 'prompt')) && (
        <div className="alert alert-warn" role="alert" style={{ marginBottom: 16 }}>
          <div className="row-between" style={{ flexWrap: 'wrap' }}>
            <div>
              <strong>Action Required: Re-authorize Local Folder Permission</strong>
              <div>
                Chrome reset write access to <code>{config.fsaaFolderName ?? 'your folder'}</code>{' '}
                after restart. Click below to grant write permission and resume syncing immediately.
              </div>
            </div>
            <button
              type="button"
              className="btn btn-warn"
              onClick={() => void handleRegrantAndResume()}
            >
              <FolderKey size={15} aria-hidden="true" /> Grant Permission &amp; Resume Sync
            </button>
          </div>
        </div>
      )}

      {/* Navigation Tabs (WAI-ARIA Tablist + Arrow Key Navigation) */}
      <div className="tabs" role="tablist" aria-label="CourseSync settings sections">
        <button
          ref={(el) => {
            tabRefs.current.destination = el;
          }}
          type="button"
          role="tab"
          id="tab-destination"
          aria-selected={activeTab === 'destination'}
          aria-controls="panel-destination"
          tabIndex={activeTab === 'destination' ? 0 : -1}
          className={`tab-btn ${activeTab === 'destination' ? 'active' : ''}`}
          onClick={() => setActiveTab('destination')}
          onKeyDown={(e) => handleTabKeyDown(e, 'destination')}
        >
          <HardDrive size={15} aria-hidden="true" /> Destination
        </button>
        <button
          ref={(el) => {
            tabRefs.current.schedule = el;
          }}
          type="button"
          role="tab"
          id="tab-schedule"
          aria-selected={activeTab === 'schedule'}
          aria-controls="panel-schedule"
          tabIndex={activeTab === 'schedule' ? 0 : -1}
          className={`tab-btn ${activeTab === 'schedule' ? 'active' : ''}`}
          onClick={() => setActiveTab('schedule')}
          onKeyDown={(e) => handleTabKeyDown(e, 'schedule')}
        >
          <CalendarClock size={15} aria-hidden="true" /> Schedule
        </button>
        <button
          ref={(el) => {
            tabRefs.current.courses = el;
          }}
          type="button"
          role="tab"
          id="tab-courses"
          aria-selected={activeTab === 'courses'}
          aria-controls="panel-courses"
          tabIndex={activeTab === 'courses' ? 0 : -1}
          className={`tab-btn ${activeTab === 'courses' ? 'active' : ''}`}
          onClick={() => setActiveTab('courses')}
          onKeyDown={(e) => handleTabKeyDown(e, 'courses')}
        >
          <BookOpen size={15} aria-hidden="true" /> Courses ({config.discoveredCourses.length})
        </button>
        <button
          ref={(el) => {
            tabRefs.current.organization = el;
          }}
          type="button"
          role="tab"
          id="tab-organization"
          aria-selected={activeTab === 'organization'}
          aria-controls="panel-organization"
          tabIndex={activeTab === 'organization' ? 0 : -1}
          className={`tab-btn ${activeTab === 'organization' ? 'active' : ''}`}
          onClick={() => setActiveTab('organization')}
          onKeyDown={(e) => handleTabKeyDown(e, 'organization')}
        >
          <Sliders size={15} aria-hidden="true" /> Organization &amp; Ally
        </button>
        <button
          ref={(el) => {
            tabRefs.current.logs = el;
          }}
          type="button"
          role="tab"
          id="tab-logs"
          aria-selected={activeTab === 'logs'}
          aria-controls="panel-logs"
          tabIndex={activeTab === 'logs' ? 0 : -1}
          className={`tab-btn ${activeTab === 'logs' ? 'active' : ''}`}
          onClick={() => {
            setActiveTab('logs');
            void refreshState();
          }}
          onKeyDown={(e) => handleTabKeyDown(e, 'logs')}
        >
          <Activity size={15} aria-hidden="true" /> Activity Log &amp; Tools
        </button>
      </div>

      {/* TAB 1: DESTINATION */}
      {activeTab === 'destination' && (
        <div
          id="panel-destination"
          role="tabpanel"
          aria-labelledby="tab-destination"
          className="col"
          style={{ gap: 14 }}
        >
          <div role="radiogroup" aria-label="Sync destination mode" className="col" style={{ gap: 14 }}>
            <div
              role="radio"
              aria-checked={config.destinationMode === 'downloads'}
              tabIndex={0}
              className={`radio-card ${config.destinationMode === 'downloads' ? 'selected' : ''}`}
              onClick={() => void updateConfig({ destinationMode: 'downloads' })}
              onKeyDown={radioKeyHandler(() => void updateConfig({ destinationMode: 'downloads' }))}
            >
              <div className="row-between" style={{ flexWrap: 'wrap' }}>
                <div className="row">
                  <Download size={18} color="var(--primary)" aria-hidden="true" />
                  <strong>Mode B — Chrome Downloads Subfolder (100% Unattended Local)</strong>
                </div>
                <span className="badge badge-success">Recommended • Zero Prompts</span>
              </div>
              <p className="muted" style={{ margin: '6px 0 10px' }}>
                Saves organized course materials directly inside your Chrome default{' '}
                <code>Downloads/</code> directory without permission prompts on browser restart.
              </p>
              <div
                className="row"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
                style={{ maxWidth: 420, marginBottom: 10 }}
              >
                <span className="mono">Downloads/</span>
                <input
                  className="input"
                  aria-label="Chrome Downloads subfolder name"
                  value={draftValue('downloadsSubfolder')}
                  onChange={(e) => setDraft('downloadsSubfolder', e.target.value)}
                  onBlur={() =>
                    void commitDraft('downloadsSubfolder', (v) => v.trim() || 'UCL_Moodle_Sync')
                  }
                />
              </div>
              <div
                className="alert alert-info"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              >
                <strong>Mode B Checklist for Unattended Sync:</strong>
                <ul style={{ margin: '2px 0 0 18px', padding: 0 }}>
                  <li>
                    Ensure Chrome setting{' '}
                    <em>&ldquo;Ask where to save each file before downloading&rdquo;</em> is{' '}
                    <strong>OFF</strong> (otherwise Chrome prompts per file).
                  </li>
                  <li>
                    Disable third-party download-manager extensions that override download
                    subfolders.
                  </li>
                </ul>
              </div>
            </div>

            <div
              role="radio"
              aria-checked={config.destinationMode === 'local_fsaa'}
              tabIndex={0}
              className={`radio-card ${config.destinationMode === 'local_fsaa' ? 'selected' : ''}`}
              onClick={() => void updateConfig({ destinationMode: 'local_fsaa' })}
              onKeyDown={radioKeyHandler(() => void updateConfig({ destinationMode: 'local_fsaa' }))}
            >
              <div className="row-between" style={{ flexWrap: 'wrap' }}>
                <div className="row">
                  <FolderOpen size={18} color="var(--primary)" aria-hidden="true" />
                  <strong>
                    Mode C — Arbitrary Local Folder (Desktop, Documents, External Drive)
                  </strong>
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
              <div
                className="row"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void handlePickLocalFolder()}
                >
                  <FolderOpen size={14} aria-hidden="true" />{' '}
                  {config.fsaaFolderName
                    ? `Change Folder (${config.fsaaFolderName})`
                    : 'Choose Local Folder'}
                </button>
                {(fsaaPerm === 'prompt' || fsaaPerm === 'denied') && (
                  <button
                    type="button"
                    className="btn btn-warn btn-sm"
                    onClick={() => void handleRegrantAndResume()}
                  >
                    <FolderKey size={14} aria-hidden="true" /> Re-authorize Now
                  </button>
                )}
              </div>
            </div>

            {isGDriveEnabled && (
              <div
                role="radio"
                aria-checked={config.destinationMode === 'google_drive'}
                tabIndex={0}
                className={`radio-card ${config.destinationMode === 'google_drive' ? 'selected' : ''}`}
                onClick={() => void updateConfig({ destinationMode: 'google_drive' })}
                onKeyDown={radioKeyHandler(() =>
                  void updateConfig({ destinationMode: 'google_drive' })
                )}
              >
                <div className="row-between" style={{ flexWrap: 'wrap' }}>
                  <div className="row">
                    <Cloud size={18} color="var(--primary)" aria-hidden="true" />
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
                  Drives). Uses strictly the least-privilege <code>drive.file</code> scope —
                  CourseSync can only access folders &amp; files it creates or that you select,
                  never your other Drive files.{' '}
                  <a
                    href={PRIVACY_POLICY_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => e.stopPropagation()}
                  >
                    Privacy Policy &amp; Google Limited Use
                  </a>
                </p>
                <div
                  className="col"
                  style={{ gap: 8 }}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  <div className="row" style={{ flexWrap: 'wrap' }}>
                    {!(config.googleConnected || config.googleConnectedEmail) ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() =>
                          void handleGoogleAction(
                            'UI_GOOGLE_CONNECT',
                            'Connected Google Drive account.'
                          )
                        }
                      >
                        <Cloud size={14} aria-hidden="true" /> Connect Google Drive
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() =>
                            void handleGoogleAction(
                              'UI_GOOGLE_CREATE_DEFAULT_FOLDER',
                              'Default folder My Drive/UCL_Moodle_Sync ready.'
                            )
                          }
                        >
                          <FolderOpen size={14} aria-hidden="true" /> Use Default Folder
                          (UCL_Moodle_Sync)
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            void handleGoogleAction(
                              'UI_GOOGLE_OPEN_PICKER',
                              'Opened Google Picker window.'
                            )
                          }
                        >
                          <FolderKey size={14} aria-hidden="true" /> Pick Existing Folder (Google
                          Picker)
                        </button>
                        <button
                          type="button"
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
                        Hosted Picker URL (e.g.
                        https://&lt;user&gt;.github.io/coursesync-ucl/picker.html)
                        <input
                          className="input"
                          placeholder="https://your-domain.example/picker.html"
                          value={draftValue('googlePickerBaseUrl')}
                          onChange={(e) => setDraft('googlePickerBaseUrl', e.target.value)}
                          onBlur={() => void commitDraft('googlePickerBaseUrl', (v) => v.trim())}
                        />
                      </label>
                      <label className="muted">
                        GCP Project Number (<code>appId</code> for Google Picker)
                        <input
                          className="input"
                          placeholder="e.g. 123456789012"
                          value={draftValue('googleGcpProjectNumber')}
                          onChange={(e) => setDraft('googleGcpProjectNumber', e.target.value)}
                          onBlur={() => void commitDraft('googleGcpProjectNumber', (v) => v.trim())}
                        />
                      </label>
                      <label className="muted">
                        Google Picker API Key (restricted strictly to Google Picker API)
                        <input
                          type="password"
                          className="input"
                          placeholder="AIza..."
                          value={draftValue('googlePickerApiKey')}
                          onChange={(e) => setDraft('googlePickerApiKey', e.target.value)}
                          onBlur={() => void commitDraft('googlePickerApiKey', (v) => v.trim())}
                        />
                      </label>
                      <label className="muted">
                        Web OAuth Client ID (for Edge / Brave / Naver Whale{' '}
                        <code>launchWebAuthFlow</code>)
                        <input
                          className="input"
                          placeholder="xxxx.apps.googleusercontent.com"
                          value={draftValue('googleWebClientId')}
                          onChange={(e) => setDraft('googleWebClientId', e.target.value)}
                          onBlur={() => void commitDraft('googleWebClientId', (v) => v.trim())}
                        />
                      </label>
                    </div>
                  </details>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: SCHEDULE */}
      {activeTab === 'schedule' && (
        <div
          id="panel-schedule"
          role="tabpanel"
          aria-labelledby="tab-schedule"
          className="card col"
          style={{ gap: 14 }}
        >
          <label className="row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={config.scheduleEnabled}
              onChange={(e) => void updateConfig({ scheduleEnabled: e.target.checked })}
            />
            <strong>Enable automatic daily Moodle sync</strong>
          </label>

          <div className="col" style={{ maxWidth: 340 }}>
            <label htmlFor="daily-sync-time" style={{ fontWeight: 600 }}>
              Daily Sync Time (Local Wall-Clock, DST-Safe)
            </label>
            <div className="row">
              <input
                id="daily-sync-time"
                type="time"
                className="input"
                value={draftValue('dailyTime')}
                onChange={(e) => {
                  const v = e.target.value;
                  setDraft('dailyTime', v);
                  // Clearing the field (or a partial value) emits '' / invalid: never save that
                  if (isValidDailyTime(v)) void commitDailyTime(v);
                }}
                onBlur={() => {
                  if (!isValidDailyTime(drafts.dailyTime ?? config.dailyTime)) {
                    clearDraft('dailyTime'); // Revert to the saved time
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void commitDailyTime('06:00')}
              >
                06:00
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void commitDailyTime('08:00')}
              >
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
            <span>
              Show desktop notifications for new materials, login expiry, or folder prompts
            </span>
          </label>

          <div className="col" style={{ maxWidth: 440 }}>
            <label htmlFor="revision-window" style={{ fontWeight: 600 }}>
              Lecturer In-Place Revision Check Window
            </label>
            <select
              id="revision-window"
              className="select"
              value={config.revisionCheckWindow}
              onChange={(e) =>
                void updateConfig({
                  revisionCheckWindow: e.target.value as SyncConfig['revisionCheckWindow'],
                })
              }
            >
              <option value="manual_only">
                Append-Only (Default — never overwrite already-synced files)
              </option>
              <option value="30d">
                Rolling 30 days (re-check &amp; overwrite if lecturer edits slides)
              </option>
              <option value="all_active">All active-course files every sync</option>
            </select>
          </div>
        </div>
      )}

      {/* TAB 3: COURSES */}
      {activeTab === 'courses' && (
        <div
          id="panel-courses"
          role="tabpanel"
          aria-labelledby="tab-courses"
          className="col"
          style={{ gap: 14 }}
        >
          <div className="row-between" style={{ flexWrap: 'wrap' }}>
            <span className="muted">
              Active in-progress courses are enabled automatically; archived past years stay
              unchecked to prevent surprise multi-GB downloads.
            </span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={discoveringCourses}
              onClick={() => void handleRefreshCourses()}
            >
              {discoveringCourses ? (
                <Loader2 size={13} className="spin" aria-hidden="true" />
              ) : (
                <RefreshCw size={13} aria-hidden="true" />
              )}{' '}
              {discoveringCourses ? 'Scanning Moodle...' : 'Refresh Courses from Moodle'}
            </button>
          </div>

          {config.discoveredCourses.length > 0 && (
            <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
              <div className="row" style={{ flex: 1, maxWidth: 320, position: 'relative' }}>
                <Search size={14} color="var(--muted)" aria-hidden="true" />
                <input
                  type="search"
                  className="input"
                  aria-label="Filter courses by code or title"
                  placeholder="Filter by code or title (e.g. BASC0047)..."
                  value={courseQuery}
                  onChange={(e) => setCourseQuery(e.target.value)}
                />
              </div>
              <div className="row" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void bulkSetCourses('active_only')}
                >
                  Active Only
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void bulkSetCourses('none')}
                >
                  Deselect All
                </button>
              </div>
            </div>
          )}

          {config.discoveredCourses.length === 0 ? (
            <div className="card">
              No courses discovered yet. Make sure you are signed into{' '}
              <code>moodle.ucl.ac.uk</code> and click <strong>Refresh Courses from Moodle</strong>.
            </div>
          ) : visibleCourses.length === 0 ? (
            <div className="card muted">No courses match &ldquo;{courseQuery}&rdquo;.</div>
          ) : (
            Object.entries(groupedCourses).map(([groupLabel, list]) => (
              <div key={groupLabel} className="card col" style={{ gap: 8 }}>
                <strong>{groupLabel}</strong>
                <div className="table-wrap">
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
                                aria-label={`Sync ${c.primaryCode} ${c.cleanTitle}`}
                                checked={enabled}
                                onChange={(e) => void toggleCourse(c, e.target.checked)}
                              />
                            </td>
                            <td className="mono">{c.primaryCode}</td>
                            <td>{c.cleanTitle}</td>
                            <td>
                              <select
                                className="select"
                                aria-label={`Category for ${c.primaryCode}`}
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
                              <span
                                className={`badge ${c.isInProgress ? 'badge-success' : 'badge-idle'}`}
                              >
                                {c.isInProgress ? 'In Progress' : 'Archived'}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* TAB 4: ORGANIZATION & ALLY */}
      {activeTab === 'organization' && (
        <div
          id="panel-organization"
          role="tabpanel"
          aria-labelledby="tab-organization"
          className="col"
          style={{ gap: 14 }}
        >
          <div className="card col" style={{ gap: 10 }}>
            <strong>Folder &amp; Filename Naming Preset</strong>

            <div role="radiogroup" aria-label="Folder and filename naming preset" className="col" style={{ gap: 10 }}>
              <div
                role="radio"
                aria-checked={config.namingPreset === 'clean_mirror'}
                tabIndex={0}
                className={`radio-card ${config.namingPreset === 'clean_mirror' ? 'selected' : ''}`}
                onClick={() => void updateConfig({ namingPreset: 'clean_mirror' })}
                onKeyDown={radioKeyHandler(() =>
                  void updateConfig({ namingPreset: 'clean_mirror' })
                )}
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
                role="radio"
                aria-checked={config.namingPreset === 'ucl_strict'}
                tabIndex={0}
                className={`radio-card ${config.namingPreset === 'ucl_strict' ? 'selected' : ''}`}
                onClick={() =>
                  void updateConfig({ namingPreset: 'ucl_strict', generateIndexMd: true })
                }
                onKeyDown={radioKeyHandler(() =>
                  void updateConfig({ namingPreset: 'ucl_strict', generateIndexMd: true })
                )}
              >
                <div className="row-between">
                  <strong>
                    UCL Strict Academic Mode (<code>ucl_format_rules.md</code> +{' '}
                    <code>INDEX.md</code>)
                  </strong>
                  <span className="badge badge-idle">Opt-in Power Mode</span>
                </div>
                <div className="muted" style={{ marginTop: 4 }}>
                  Deterministic{' '}
                  <code>01_BASC0047_.../02_Lectures/Week_01_.../BASC0047_Week_01_...</code> naming,{' '}
                  <code>Homework/</code> &amp; <code>Readings/</code> isolation,{' '}
                  <code>90_Support_and_Handbooks/</code>, and Obsidian-compatible{' '}
                  <code>INDEX.md</code> + SHA-256 Master Manifest.
                </div>
              </div>
            </div>

            <label className="row" style={{ cursor: 'pointer', marginTop: 4 }}>
              <input
                type="checkbox"
                checked={config.generateIndexMd || config.namingPreset === 'ucl_strict'}
                disabled={config.namingPreset === 'ucl_strict'}
                onChange={(e) => void updateConfig({ generateIndexMd: e.target.checked })}
              />
              <span>
                Generate course <code>INDEX.md</code> &amp; SHA-256 Master Manifest (skips rewrite
                when unchanged)
              </span>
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
              <span>
                Always keep an extra <code>*_Ally.pdf</code> even when a native lecturer PDF exists
              </span>
            </label>
          </div>

          <div className="card col" style={{ gap: 10 }}>
            <div className="row">
              <ShieldCheck size={16} color="var(--success)" aria-hidden="true" />
              <strong>Anonymous Marking Candidate Copy &amp; Guardrails</strong>
            </div>

            <div className="col" style={{ maxWidth: 360 }}>
              <label htmlFor="candidate-number" style={{ fontWeight: 600 }}>
                UCL Candidate Number (Optional)
              </label>
              <input
                id="candidate-number"
                className="input"
                placeholder="e.g. ABCD1 (leave blank to disable)"
                value={draftValue('candidateNumber')}
                onChange={(e) => setDraft('candidateNumber', e.target.value)}
                onBlur={() => void commitDraft('candidateNumber', (v) => v.trim().toUpperCase())}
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
        <div
          id="panel-logs"
          role="tabpanel"
          aria-labelledby="tab-logs"
          className="col"
          style={{ gap: 14 }}
        >
          <div className="card col" style={{ gap: 10 }}>
            <strong>Maintenance &amp; Tools</strong>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  void triggerSync(
                    { mode: 'sync', forceVerify: true, forceRebuildIndex: true },
                    'Started Force Verify & Index Rebuild.'
                  )
                }
              >
                <CheckCircle2 size={13} aria-hidden="true" /> Force Verify &amp; Rebuild INDEX.md
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleClearCache()}
              >
                Clear Sync Cache
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => void handleResetAll()}
              >
                <Trash2 size={13} aria-hidden="true" /> Reset All Data
              </button>
            </div>
            <details style={{ marginTop: 4 }}>
              <summary className="muted" style={{ cursor: 'pointer', fontSize: 12 }}>
                Migrating from Python <code>ucl_sync.py</code>? Import legacy{' '}
                <code>.moodle_rid_cache.json</code>
              </summary>
              <div className="col" style={{ gap: 8, marginTop: 8 }}>
                <span className="muted">
                  Paste your <code>.moodle_rid_cache.json</code> below to mark existing resource IDs
                  as already synced without re-downloading duplicates.
                </span>
                <textarea
                  className="textarea"
                  aria-label="Legacy moodle_rid_cache.json content"
                  placeholder='{"8850997": "BASC0047 Lecture 5 .pptx", ...}'
                  value={ridJsonInput}
                  onChange={(e) => setRidJsonInput(e.target.value)}
                />
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!ridJsonInput.trim()}
                    onClick={() => void handleImportRidJson()}
                  >
                    <Upload size={13} aria-hidden="true" /> Import Resource IDs
                  </button>
                </div>
              </div>
            </details>
          </div>

          <div className="card col" style={{ gap: 10 }}>
            <div className="row-between" style={{ flexWrap: 'wrap' }}>
              <strong className="tnum">
                Activity Log ({filteredLogs.length})
                {progress?.status ? ` • Status: ${progress.status}` : ''}
              </strong>
              <div className="row" style={{ flexWrap: 'wrap' }}>
                <select
                  className="select"
                  aria-label="Filter activity log level"
                  style={{ width: 140, padding: '4px 8px' }}
                  value={logFilter}
                  onChange={(e) => setLogFilter(e.target.value as 'all' | 'warn' | 'error')}
                >
                  <option value="all">All events</option>
                  <option value="warn">Warnings &amp; Errors</option>
                  <option value="error">Errors only</option>
                </select>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleCopyLogs()}
                >
                  <Copy size={12} aria-hidden="true" /> Copy Log
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void refreshState()}
                >
                  <RefreshCw size={12} aria-hidden="true" /> Refresh
                </button>
              </div>
            </div>
            <div className="table-wrap">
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
                        <td className="mono tnum">{new Date(entry.timestamp).toLocaleString()}</td>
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
        </div>
      )}

      <footer className="options-footer">
        <span>
          CourseSync for UCL Moodle v{extVersion} • Unofficial • 100% On-Device
        </span>
        <a href={PRIVACY_POLICY_URL} target="_blank" rel="noopener noreferrer">
          Privacy Policy &amp; Google Limited Use
        </a>
      </footer>
    </div>
  );
};
