import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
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
import { mergeCoursePreference } from '../../shared/configMigration';
import {
  resolveAcademicYearFolder,
  resolveCourseTerm,
  termFolderName,
} from '../../core/smartHierarchy';
import { FolderTreePreview } from './FolderTreePreview';
import type {
  CourseCategoryType,
  CoursePreference,
  CourseTerm,
  DiscoveredCourse,
  FileFormatMode,
  NamingPreset,
  ReadingsLayout,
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
      ? chrome.runtime.getManifest().version || '0.2.0'
      : '0.2.0';
  } catch {
    return '0.2.0';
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

/** Selectable card in a `role="radiogroup"` (same look as the destination cards). */
const RadioCard: React.FC<{
  checked: boolean;
  onSelect: () => void;
  title: string;
  badge?: string;
  compact?: boolean;
  children?: React.ReactNode;
}> = ({ checked, onSelect, title, badge, compact, children }) => (
  <div
    role="radio"
    aria-checked={checked}
    tabIndex={0}
    className={`radio-card ${checked ? 'selected' : ''} ${compact ? 'radio-card-compact' : ''}`}
    onClick={onSelect}
    onKeyDown={radioKeyHandler(onSelect)}
  >
    <div className="row-between">
      <div className="row">
        <span className="radio-dot" aria-hidden="true" />
        <strong>{title}</strong>
      </div>
      {badge && <span className="muted">{badge}</span>}
    </div>
    {children && (
      <div className="muted" style={{ marginTop: 4, marginLeft: 22 }}>
        {children}
      </div>
    )}
  </div>
);

const TERM_CHOICES: Array<{ value: CourseTerm; label: string }> = [
  { value: 'term_1', label: 'Term 1' },
  { value: 'term_2', label: 'Term 2' },
  { value: 'term_3', label: 'Term 3' },
  { value: 'full_year', label: 'Full Year' },
];

/** `2026-27` folder -> `26/27`; null when unparseable. */
function folderYearToShort(folder: string): string | null {
  const m = folder.match(/^20(\d{2})-(\d{2})$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

function safeDetectedYear(course: DiscoveredCourse, nowMs: number): string | null {
  try {
    return folderYearToShort(resolveAcademicYearFolder(course, undefined, nowMs)) ?? course.academicYear;
  } catch {
    return course.academicYear;
  }
}

function safeDetectedTerm(course: DiscoveredCourse): CourseTerm | null {
  try {
    return resolveCourseTerm(course, undefined);
  } catch {
    return course.term ?? null;
  }
}

function termLabel(term: CourseTerm): string {
  try {
    return termFolderName(term);
  } catch {
    return TERM_CHOICES.find((t) => t.value === term)?.label ?? term;
  }
}

/** `YY/YY` choices spanning one year either side of every detected year (and the current one). */
function academicYearChoices(courses: DiscoveredCourse[], nowMs: number): string[] {
  const starts = new Set<number>();
  const now = new Date(nowMs);
  const currentStart = now.getUTCMonth() >= 8 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  starts.add(currentStart % 100);
  for (const c of courses) {
    const y = safeDetectedYear(c, nowMs);
    const m = y?.match(/^(\d{2})\/\d{2}$/);
    if (m) starts.add(Number(m[1]));
  }
  // Clamp to 00..99 so a 2000s/2090s edge never yields "-1/00" or a three-digit year
  const min = Math.max(0, Math.min(...starts) - 1);
  const max = Math.min(99, Math.max(...starts) + 1);
  const out: string[] = [];
  for (let y = min; y <= max; y++) {
    out.push(`${String(y).padStart(2, '0')}/${String((y + 1) % 100).padStart(2, '0')}`);
  }
  return out;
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
  /** Set once the user switches folder style in this session (shows the "existing files stay" notice). */
  const [styleChanged, setStyleChanged] = useState(false);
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

  const selectFolderStyle = async (preset: NamingPreset) => {
    if (preset === config.namingPreset) return;
    const ok = await updateConfig(
      preset === 'ucl_strict' ? { namingPreset: preset, generateIndexMd: true } : { namingPreset: preset }
    );
    // Only claim the style changed once it actually saved
    if (ok) setStyleChanged(true);
  };

  const selectReadingsLayout = (layout: ReadingsLayout) => {
    if (layout !== config.readingsLayout) void updateConfig({ readingsLayout: layout });
  };

  /** The service worker derives `allyEnabled` / `allyAlwaysKeepCopy` from `fileFormatMode`. */
  const selectFileFormat = (mode: FileFormatMode) => {
    if (mode !== config.fileFormatMode) void updateConfig({ fileFormatMode: mode });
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
        merged[courseId] = mergeCoursePreference({ ...base, courseId }, pref);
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

  const isSmart = config.namingPreset === 'smart_hierarchy';
  const isStrict = config.namingPreset === 'ucl_strict';
  const showTerm = isSmart && config.yearGrouping === 'year_and_term';
  const nowMs = Date.now();

  // Group discovered courses by where their folder actually lands (Support hubs separate from academic years)
  const groupedCourses = visibleCourses.reduce<Record<string, DiscoveredCourse[]>>((acc, c) => {
    const pref = config.coursePreferences[c.id];
    const effectiveCat = pref?.categoryOverride ?? c.categoryType;
    if ((isSmart || isStrict) && effectiveCat === 'support') {
      const key = 'Department & Hubs';
      acc[key] = acc[key] ?? [];
      acc[key].push(c);
      return acc;
    }
    const year = pref?.academicYearOverride ?? safeDetectedYear(c, nowMs) ?? c.academicYear;
    const key = year ? `Academic Year ${year}` : 'Ongoing / Support Modules';
    acc[key] = acc[key] ?? [];
    acc[key].push(c);
    return acc;
  }, {});
  const yearChoices = isSmart ? academicYearChoices(config.discoveredCourses, nowMs) : [];

  const filteredLogs = logs.filter((l) =>
    logFilter === 'all' ? true : logFilter === 'error' ? l.level === 'error' : l.level !== 'info'
  );

  return (
    <div className="options-shell">
      <header className="row-between options-header" style={{ marginBottom: 20 }}>
        <div className="row" style={{ gap: 10 }}>
          {brandIconUrl && (
            <img src={brandIconUrl} alt="" aria-hidden="true" className="brand-icon-lg" />
          )}
          <div className="col" style={{ gap: 1 }}>
            <h1 style={{ margin: 0, fontSize: 19, fontWeight: 600 }}>CourseSync</h1>
            <span className="muted">UCL Moodle file sync (unofficial)</span>
          </div>
        </div>
        {isRunning ? (
          <div className="row" style={{ gap: 8 }}>
            <span className="badge badge-running" role="status">
              <Loader2 size={11} className="spin" aria-hidden="true" />{' '}
              {progress?.status === 'scanning' ? 'Scanning' : 'Syncing'}
            </span>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={() => void handleCancelSync()}
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void triggerSync({ mode: 'sync' }, 'Sync started.')}
          >
            Sync Now
          </button>
        )}
      </header>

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
              <strong>UCL Moodle action needed</strong>
              <div>
                Open Moodle in a tab, complete the prompt (policy or MFA), then run Sync Now.
              </div>
            </div>
            <button
              type="button"
              className="btn btn-warn btn-sm"
              onClick={() =>
                void sendUiMessage({ type: 'UI_OPEN_RECOVERY_TAB', action: 'moodle-login' })
              }
            >
              Open UCL Moodle
            </button>
          </div>
        </div>
      )}

      {(isRegrantMode || (config.destinationMode === 'local_fsaa' && fsaaPerm === 'prompt')) && (
        <div className="alert alert-warn" role="alert" style={{ marginBottom: 16 }}>
          <div className="row-between" style={{ flexWrap: 'wrap' }}>
            <div>
              <strong>Local folder permission needed</strong>
              <div>
                Re-confirm write access to <code>{config.fsaaFolderName ?? 'your folder'}</code> to
                continue syncing.
              </div>
            </div>
            <button
              type="button"
              className="btn btn-warn btn-sm"
              onClick={() => void handleRegrantAndResume()}
            >
              Grant permission &amp; sync
            </button>
          </div>
        </div>
      )}

      <div className="tabs" role="tablist" aria-label="Settings sections">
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
          Storage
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
          Schedule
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
          Courses ({config.discoveredCourses.length})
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
          Files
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
          Log
        </button>
      </div>

      {/* TAB 1: STORAGE */}
      {activeTab === 'destination' && (
        <div
          id="panel-destination"
          role="tabpanel"
          aria-labelledby="tab-destination"
          className="col"
          style={{ gap: 10 }}
        >
          <div role="radiogroup" aria-label="Storage destination" className="col" style={{ gap: 10 }}>
            <div
              role="radio"
              aria-checked={config.destinationMode === 'downloads'}
              tabIndex={0}
              className={`radio-card ${config.destinationMode === 'downloads' ? 'selected' : ''}`}
              onClick={() => void updateConfig({ destinationMode: 'downloads' })}
              onKeyDown={radioKeyHandler(() => void updateConfig({ destinationMode: 'downloads' }))}
            >
              <div className="row-between">
                <div className="row">
                  <span className="radio-dot" aria-hidden="true" />
                  <strong>Downloads subfolder</strong>
                </div>
                <span className="muted">Default</span>
              </div>
              <p className="muted" style={{ margin: '6px 0 0 22px' }}>
                Saves files in <code>Downloads/</code>. Turn off browser &ldquo;Ask where to save
                each file&rdquo; for automatic downloads.
              </p>
              {config.destinationMode === 'downloads' && (
                <div
                  className="row"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                  style={{ maxWidth: 360, margin: '10px 0 0 22px' }}
                >
                  <span className="mono muted">Downloads/</span>
                  <input
                    className="input"
                    aria-label="Downloads subfolder name"
                    value={draftValue('downloadsSubfolder')}
                    onChange={(e) => setDraft('downloadsSubfolder', e.target.value)}
                    onBlur={() =>
                      void commitDraft('downloadsSubfolder', (v) => v.trim() || 'UCL_Moodle_Sync')
                    }
                  />
                </div>
              )}
            </div>

            <div
              role="radio"
              aria-checked={config.destinationMode === 'local_fsaa'}
              tabIndex={0}
              className={`radio-card ${config.destinationMode === 'local_fsaa' ? 'selected' : ''}`}
              onClick={() => void updateConfig({ destinationMode: 'local_fsaa' })}
              onKeyDown={radioKeyHandler(() => void updateConfig({ destinationMode: 'local_fsaa' }))}
            >
              <div className="row-between">
                <div className="row">
                  <span className="radio-dot" aria-hidden="true" />
                  <strong>Custom local folder</strong>
                </div>
                {fsaaPerm === 'granted' ? (
                  <span className="badge badge-success">Connected</span>
                ) : fsaaPerm === 'prompt' ? (
                  <span className="badge badge-warn">Permission needed</span>
                ) : fsaaPerm === 'denied' ? (
                  <span className="badge badge-danger">Access denied</span>
                ) : null}
              </div>
              <p className="muted" style={{ margin: '6px 0 10px 22px' }}>
                Save directly to any folder on your computer. Your browser may ask to re-confirm
                access after a restart.
              </p>
              <div
                className="row"
                style={{ marginLeft: 22 }}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handlePickLocalFolder()}
                >
                  {config.fsaaFolderName
                    ? `Change folder (${config.fsaaFolderName})`
                    : 'Choose folder...'}
                </button>
                {(fsaaPerm === 'prompt' || fsaaPerm === 'denied') && (
                  <button
                    type="button"
                    className="btn btn-warn btn-sm"
                    onClick={() => void handleRegrantAndResume()}
                  >
                    Re-authorize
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
                    <span className="radio-dot" aria-hidden="true" />
                    <strong>Google Drive</strong>
                  </div>
                  {(config.googleConnected || config.googleConnectedEmail) && (
                    <span className="muted">
                      {config.googleConnectedEmail || 'Connected'}
                    </span>
                  )}
                </div>
                <p className="muted" style={{ margin: '6px 0 10px 22px' }}>
                  Upload new files to a folder in your Google Drive. CourseSync only accesses
                  folders and files it creates or that you pick.
                </p>
                <div
                  className="col"
                  style={{ gap: 8, marginLeft: 22 }}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  <div className="row" style={{ flexWrap: 'wrap' }}>
                    {!(config.googleConnected || config.googleConnectedEmail) ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          void handleGoogleAction(
                            'UI_GOOGLE_CONNECT',
                            'Google Drive connected.'
                          )
                        }
                      >
                        Connect Google Drive
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            void handleGoogleAction(
                              'UI_GOOGLE_CREATE_DEFAULT_FOLDER',
                              'Folder UCL_Moodle_Sync ready.'
                            )
                          }
                        >
                          Use &ldquo;UCL_Moodle_Sync&rdquo;
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            void handleGoogleAction(
                              'UI_GOOGLE_OPEN_PICKER',
                              'Opened folder picker.'
                            )
                          }
                        >
                          Choose folder...
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() =>
                            void handleGoogleAction(
                              'UI_GOOGLE_DISCONNECT',
                              'Google Drive disconnected.'
                            )
                          }
                        >
                          Disconnect
                        </button>
                      </>
                    )}
                  </div>

                  {config.googleDriveFolderName && (
                    <div className="muted">
                      Selected folder: <strong style={{ color: 'var(--text)' }}>{config.googleDriveFolderName}</strong>
                    </div>
                  )}

                  {config.destinationMode === 'google_drive' && (
                    <details style={{ marginTop: 2 }}>
                      <summary className="muted" style={{ cursor: 'pointer', fontSize: 12 }}>
                        Advanced (custom OAuth / Picker settings)
                      </summary>
                      <div className="col" style={{ gap: 8, marginTop: 8, maxWidth: 460 }}>
                        <label className="muted">
                          Hosted Picker URL
                          <input
                            className="input"
                            placeholder="https://coursesync.me/picker.html"
                            value={draftValue('googlePickerBaseUrl')}
                            onChange={(e) => setDraft('googlePickerBaseUrl', e.target.value)}
                            onBlur={() => void commitDraft('googlePickerBaseUrl', (v) => v.trim())}
                          />
                        </label>
                        <label className="muted">
                          GCP Project Number (<code>appId</code>)
                          <input
                            className="input"
                            placeholder="123456789012"
                            value={draftValue('googleGcpProjectNumber')}
                            onChange={(e) => setDraft('googleGcpProjectNumber', e.target.value)}
                            onBlur={() =>
                              void commitDraft('googleGcpProjectNumber', (v) => v.trim())
                            }
                          />
                        </label>
                        <label className="muted">
                          Google Picker API Key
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
                          Web OAuth Client ID (Edge / Brave / Whale)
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
                  )}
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
            <strong>Sync automatically every day</strong>
          </label>

          <div className="col" style={{ maxWidth: 300 }}>
            <label htmlFor="daily-sync-time" style={{ fontWeight: 500 }}>
              Time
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
                  if (isValidDailyTime(v)) void commitDailyTime(v);
                }}
                onBlur={() => {
                  if (!isValidDailyTime(drafts.dailyTime ?? config.dailyTime)) {
                    clearDraft('dailyTime');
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
              checked={config.notificationsEnabled}
              onChange={(e) => void updateConfig({ notificationsEnabled: e.target.checked })}
            />
            <span>Show desktop notifications</span>
          </label>

          <details style={{ marginTop: 2 }}>
            <summary className="muted" style={{ cursor: 'pointer', fontSize: 12 }}>
              More schedule options
            </summary>
            <div className="col" style={{ gap: 12, marginTop: 10 }}>
              <label className="row" style={{ cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={config.catchUpOnWakeOrStartup}
                  onChange={(e) => void updateConfig({ catchUpOnWakeOrStartup: e.target.checked })}
                />
                <span>Run missed sync if computer was asleep at {config.dailyTime}</span>
              </label>

              <div className="col" style={{ maxWidth: 420 }}>
                <label htmlFor="revision-window" style={{ fontWeight: 500 }}>
                  Already downloaded files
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
                    Keep existing files as-is (only download new files)
                  </option>
                  <option value="30d">Check last 30 days for lecturer updates</option>
                  <option value="all_active">Check all files on every sync</option>
                </select>
              </div>
            </div>
          </details>
        </div>
      )}

      {/* TAB 3: COURSES */}
      {activeTab === 'courses' && (
        <div
          id="panel-courses"
          role="tabpanel"
          aria-labelledby="tab-courses"
          className="col"
          style={{ gap: 12 }}
        >
          <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <input
              type="search"
              className="input"
              style={{ maxWidth: 280 }}
              aria-label="Filter courses by code or title"
              placeholder="Search courses..."
              value={courseQuery}
              onChange={(e) => setCourseQuery(e.target.value)}
            />
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              {config.discoveredCourses.length > 0 && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void bulkSetCourses('active_only')}
                  >
                    Select current
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void bulkSetCourses('none')}
                  >
                    Clear all
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={discoveringCourses}
                onClick={() => void handleRefreshCourses()}
              >
                {discoveringCourses && (
                  <Loader2 size={12} className="spin" aria-hidden="true" />
                )}
                {discoveringCourses ? 'Refreshing...' : 'Refresh from Moodle'}
              </button>
            </div>
          </div>

          {config.discoveredCourses.length > 0 && (
            <div className="row-between muted" style={{ flexWrap: 'wrap', gap: 6 }}>
              <span>
                {isSmart
                  ? showTerm
                    ? 'Academic year and term decide where each course folder goes.'
                    : 'Academic year decides where each course folder goes.'
                  : 'Choose which courses to include in your daily sync.'}
              </span>
              <span className="tnum">
                {
                  config.discoveredCourses.filter((c) => {
                    const p = config.coursePreferences[c.id];
                    return p ? p.enabled : c.isInProgress;
                  }).length
                }{' '}
                of {config.discoveredCourses.length} selected
              </span>
            </div>
          )}

          {config.discoveredCourses.length === 0 ? (
            <div className="card muted">
              No courses loaded yet. Sign into <code>moodle.ucl.ac.uk</code> and click{' '}
              <strong style={{ color: 'var(--text)' }}>Refresh from Moodle</strong>.
            </div>
          ) : visibleCourses.length === 0 ? (
            <div className="card muted">No courses match &ldquo;{courseQuery}&rdquo;.</div>
          ) : (
            Object.entries(groupedCourses).map(([groupLabel, list]) => (
              <div key={groupLabel} className="card col" style={{ gap: 8 }}>
                <strong style={{ fontSize: 13 }}>{groupLabel}</strong>
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th style={{ width: 36 }}>Sync</th>
                        <th style={{ width: 100 }}>Code</th>
                        <th>Title</th>
                        <th style={{ width: 110 }}>Group</th>
                        {isSmart && <th style={{ width: 120 }}>Academic year</th>}
                        {showTerm && <th style={{ width: 120 }}>Term</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {list.map((c) => {
                        const pref = config.coursePreferences[c.id];
                        const enabled = pref ? pref.enabled : c.isInProgress;
                        const cat = pref?.categoryOverride ?? c.categoryType;
                        const detectedYear = isSmart ? safeDetectedYear(c, nowMs) : null;
                        const detectedTerm = showTerm ? safeDetectedTerm(c) : null;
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
                                className="select select-ghost"
                                aria-label={`Category for ${c.primaryCode}`}
                                style={{ padding: '3px 6px', width: 100, fontSize: 12 }}
                                value={cat}
                                onChange={(e) =>
                                  void overrideCategory(c, e.target.value as CourseCategoryType)
                                }
                              >
                                <option value="credit">Module</option>
                                <option value="support">Support</option>
                              </select>
                            </td>
                            {isSmart && (
                              <td>
                                {cat === 'support' ? (
                                  <span className="muted">Hubs folder</span>
                                ) : (
                                  <select
                                    className="select select-ghost"
                                    aria-label={`Academic year for ${c.primaryCode}`}
                                    style={{ padding: '3px 6px', width: 110, fontSize: 12 }}
                                    value={pref?.academicYearOverride ?? ''}
                                    onChange={(e) =>
                                      void saveCoursePrefs({
                                        [c.id]: { academicYearOverride: e.target.value || null },
                                      })
                                    }
                                  >
                                    <option value="">
                                      {detectedYear ? `Auto (${detectedYear})` : 'Auto'}
                                    </option>
                                    {yearChoices.map((y) => (
                                      <option key={y} value={y}>
                                        {y}
                                      </option>
                                    ))}
                                    {pref?.academicYearOverride &&
                                      !yearChoices.includes(pref.academicYearOverride) && (
                                        <option value={pref.academicYearOverride}>
                                          {pref.academicYearOverride}
                                        </option>
                                      )}
                                  </select>
                                )}
                              </td>
                            )}
                            {showTerm && (
                              <td>
                                {cat === 'support' ? (
                                  <span className="muted">&mdash;</span>
                                ) : (
                                  <select
                                    className="select select-ghost"
                                    aria-label={`Term for ${c.primaryCode}`}
                                    style={{ padding: '3px 6px', width: 110, fontSize: 12 }}
                                    value={pref?.termOverride ?? ''}
                                    onChange={(e) =>
                                      void saveCoursePrefs({
                                        [c.id]: {
                                          termOverride: (e.target.value || null) as CourseTerm | null,
                                        },
                                      })
                                    }
                                  >
                                    <option value="">
                                      {detectedTerm ? `Auto (${termLabel(detectedTerm)})` : 'Auto'}
                                    </option>
                                    {TERM_CHOICES.map((t) => (
                                      <option key={t.value} value={t.value}>
                                        {t.label}
                                      </option>
                                    ))}
                                  </select>
                                )}
                              </td>
                            )}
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

      {/* TAB 4: FILES */}
      {activeTab === 'organization' && (
        <div
          id="panel-organization"
          role="tabpanel"
          aria-labelledby="tab-organization"
          className="col"
          style={{ gap: 12 }}
        >
          <div className="card col" style={{ gap: 10 }}>
            <strong id="folder-style-label">Folder style</strong>

            <div
              role="radiogroup"
              aria-labelledby="folder-style-label"
              className="col"
              style={{ gap: 8 }}
            >
              <RadioCard
                checked={config.namingPreset === 'smart_hierarchy'}
                onSelect={() => void selectFolderStyle('smart_hierarchy')}
                title="Smart hierarchy"
                badge="Default"
              >
                Year &rarr; Course &rarr; Lectures / Readings / Labs / Assessments &rarr; Week.
              </RadioCard>

              <RadioCard
                checked={config.namingPreset === 'clean_mirror'}
                onSelect={() => void selectFolderStyle('clean_mirror')}
                title="Clean Moodle mirror"
              >
                Original Moodle section folders and filenames.
              </RadioCard>

              <RadioCard
                checked={config.namingPreset === 'ucl_strict'}
                onSelect={() => void selectFolderStyle('ucl_strict')}
                title="UCL strict"
              >
                Numbered folders with <code>INDEX.md</code> and <code>CODE_Week_NN_...</code> names.
              </RadioCard>
            </div>

            {styleChanged && (
              <div className="alert alert-info" role="status">
                <span>
                  Files already synced stay where they are. New files use the new folder
                  structure.
                </span>
              </div>
            )}

            {isSmart && (
              <div className="col sub-settings" style={{ gap: 10 }}>
                <label className="row" style={{ cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={config.yearGrouping === 'year_and_term'}
                    onChange={(e) =>
                      void updateConfig({
                        yearGrouping: e.target.checked ? 'year_and_term' : 'academic_year',
                      })
                    }
                  />
                  <span>Group by term (Term 1 / Term 2 / Full Year)</span>
                </label>

                <div className="col" style={{ gap: 6 }}>
                  <span id="readings-layout-label" style={{ fontWeight: 500 }}>
                    Readings layout
                  </span>
                  <div
                    role="radiogroup"
                    aria-labelledby="readings-layout-label"
                    className="row radio-row"
                    style={{ gap: 8, alignItems: 'stretch' }}
                  >
                    <RadioCard
                      compact
                      checked={config.readingsLayout === 'by_week'}
                      onSelect={() => selectReadingsLayout('by_week')}
                      title="By week"
                    >
                      <code>02 Readings/Week 01 - Foundations/Paper.pdf</code>
                    </RadioCard>
                    <RadioCard
                      compact
                      checked={config.readingsLayout === 'flat_tagged'}
                      onSelect={() => selectReadingsLayout('flat_tagged')}
                      title="One folder, week tag"
                    >
                      <code>02 Readings/W01 - Paper.pdf</code>
                    </RadioCard>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="card col" style={{ gap: 10 }}>
            <strong id="file-format-label">File format</strong>
            <div
              role="radiogroup"
              aria-labelledby="file-format-label"
              className="col"
              style={{ gap: 8 }}
            >
              <RadioCard
                checked={config.fileFormatMode === 'pdf_unified'}
                onSelect={() => selectFileFormat('pdf_unified')}
                title="One PDF per document"
                badge="Default"
              >
                Keeps one clean PDF per lecture (templates, code and data stay as-is). Unmodified
                temporary originals may be moved to Drive Trash or removed from a custom local
                folder once replaced.
              </RadioCard>
              <RadioCard
                checked={config.fileFormatMode === 'keep_both'}
                onSelect={() => selectFileFormat('keep_both')}
                title="PDF + original"
              >
                Keeps the original file plus an Ally PDF (<code>*_Ally.pdf</code>).
              </RadioCard>
              <RadioCard
                checked={config.fileFormatMode === 'originals_only'}
                onSelect={() => selectFileFormat('originals_only')}
                title="Originals only"
              >
                No Ally conversion — saves files exactly as uploaded.
              </RadioCard>
            </div>

            <label
              className="row"
              style={{
                cursor: isStrict ? 'not-allowed' : 'pointer',
                marginTop: 2,
              }}
            >
              <input
                type="checkbox"
                aria-describedby="tidy-names-help"
                checked={!isStrict && config.normalizeFilenames}
                disabled={isStrict}
                onChange={(e) => void updateConfig({ normalizeFilenames: e.target.checked })}
              />
              <span>
                Tidy file names{' '}
                <span id="tidy-names-help" className="muted">
                  {isStrict
                    ? '(uses UCL strict naming)'
                    : '(keeps code and data names unchanged)'}
                </span>
              </span>
            </label>
          </div>

          <div className="card col" style={{ gap: 8 }}>
            <div className="row-between">
              <strong>Folder preview</strong>
              <span className="muted">Updates live</span>
            </div>
            <FolderTreePreview config={config} />
          </div>

          <div className="card col" style={{ gap: 8 }}>
            <details>
              <summary style={{ cursor: 'pointer', fontWeight: 500, fontSize: 13 }}>
                More file options
              </summary>
              <div className="col" style={{ gap: 10, marginTop: 12 }}>
                <label className="row" style={{ cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={config.generateIndexMd || config.namingPreset === 'ucl_strict'}
                    disabled={config.namingPreset === 'ucl_strict'}
                    onChange={(e) => void updateConfig({ generateIndexMd: e.target.checked })}
                  />
                  <span>
                    Create an <code>INDEX.md</code> summary file in each course folder
                  </span>
                </label>

                <label className="row" style={{ cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={config.includeAssignmentFeedback}
                    onChange={(e) =>
                      void updateConfig({ includeAssignmentFeedback: e.target.checked })
                    }
                  />
                  <span>Include assignment feedback files</span>
                </label>

                <label className="row" style={{ cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={config.skipLargeMedia}
                    onChange={(e) => void updateConfig({ skipLargeMedia: e.target.checked })}
                  />
                  <span>Skip large video and audio files</span>
                </label>

                <div className="col" style={{ maxWidth: 340, marginTop: 2 }}>
                  <label htmlFor="candidate-number" style={{ fontWeight: 500 }}>
                    Candidate number for homework templates (optional)
                  </label>
                  <input
                    id="candidate-number"
                    className="input"
                    placeholder="e.g. ABCD1"
                    value={draftValue('candidateNumber')}
                    onChange={(e) => setDraft('candidateNumber', e.target.value)}
                    onBlur={() =>
                      void commitDraft('candidateNumber', (v) => v.trim().toUpperCase())
                    }
                  />
                  <span className="muted">
                    Creates a working copy (e.g. <code>ABCD1_Week1_homework.Rmd</code>) once and
                    never overwrites it.
                  </span>
                </div>
              </div>
            </details>
          </div>
        </div>
      )}

      {/* TAB 5: LOG */}
      {activeTab === 'logs' && (
        <div
          id="panel-logs"
          role="tabpanel"
          aria-labelledby="tab-logs"
          className="col"
          style={{ gap: 12 }}
        >
          <div className="card col" style={{ gap: 10 }}>
            <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
              <strong className="tnum" style={{ fontSize: 13 }}>
                Activity ({filteredLogs.length})
              </strong>
              <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                <select
                  className="select"
                  aria-label="Filter activity log level"
                  style={{ width: 135, padding: '4px 8px', fontSize: 12 }}
                  value={logFilter}
                  onChange={(e) => setLogFilter(e.target.value as 'all' | 'warn' | 'error')}
                >
                  <option value="all">All events</option>
                  <option value="warn">Warnings &amp; errors</option>
                  <option value="error">Errors only</option>
                </select>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleCopyLogs()}
                >
                  Copy Log
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void refreshState()}
                >
                  Refresh
                </button>
              </div>
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th style={{ width: 145 }}>Time</th>
                    <th style={{ width: 70 }}>Level</th>
                    <th style={{ width: 90 }}>Course</th>
                    <th>Message</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredLogs.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="muted">
                        No activity yet.
                      </td>
                    </tr>
                  ) : (
                    filteredLogs.slice(0, 100).map((entry) => (
                      <tr key={entry.id ?? entry.timestamp}>
                        <td className="mono tnum muted">
                          {new Date(entry.timestamp).toLocaleString()}
                        </td>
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
                        <td className="mono">{entry.courseCode ?? '–'}</td>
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

          <div className="card col" style={{ gap: 10 }}>
            <strong style={{ fontSize: 13 }}>Maintenance</strong>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleClearCache()}
              >
                Clear sync cache
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => void handleResetAll()}
              >
                Reset all data
              </button>
            </div>
            <details style={{ marginTop: 2 }}>
              <summary className="muted" style={{ cursor: 'pointer', fontSize: 12 }}>
                Advanced tools (rebuild index, import history)
              </summary>
              <div className="col" style={{ gap: 10, marginTop: 10 }}>
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      void triggerSync(
                        { mode: 'sync', forceVerify: true, forceRebuildIndex: true },
                        'Started verification and index rebuild.'
                      )
                    }
                  >
                    Verify &amp; rebuild index
                  </button>
                </div>
                <div className="col" style={{ gap: 6 }}>
                  <span className="muted">
                    Paste a resource-ID JSON map to mark existing files as already synced.
                  </span>
                  <textarea
                    className="textarea"
                    aria-label="Resource ID JSON map"
                    placeholder='{"8850997": "Lecture_05.pptx"}'
                    value={ridJsonInput}
                    onChange={(e) => setRidJsonInput(e.target.value)}
                  />
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!ridJsonInput.trim()}
                      onClick={() => void handleImportRidJson()}
                    >
                      Import
                    </button>
                  </div>
                </div>
              </div>
            </details>
          </div>
        </div>
      )}

      <footer className="options-footer">
        <span>CourseSync v{extVersion} · Unofficial UCL utility</span>
        <a href={PRIVACY_POLICY_URL} target="_blank" rel="noopener noreferrer">
          Privacy Policy
        </a>
      </footer>
    </div>
  );
};
