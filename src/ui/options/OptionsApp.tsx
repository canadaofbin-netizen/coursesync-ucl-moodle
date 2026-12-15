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
  countJournalEntries,
  getFsaaRootHandle,
  getSyncLogs,
  saveFsaaRootHandle,
} from '../../shared/db';
import { computeDestinationKey } from '../../shared/destinationKey';
import { sendUiMessage } from '../../shared/messaging';
import { isCourseEnabledByConfig, mergeCoursePreference } from '../../shared/configMigration';
import { resolveAcademicYearFolder } from '../../core/smartHierarchy';
import { safeRootSubfolder } from '../../storage/downloadsAdapter';
import { FolderTreePreview } from './FolderTreePreview';
import type {
  CoursePreference,
  CoursePreferencePatch,
  DestinationMode,
  DiscoveredCourse,
  SyncConfig,
  SyncLogEntry,
  SyncProgressState,
  UiTriggerResponse,
} from '../../shared/types';

/** Text inputs whose in-progress value lives in a draft that background refreshes never overwrite. */
type DraftField = 'downloadsSubfolder' | 'dailyTime';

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
      ? chrome.runtime.getManifest().version || '0.2.5'
      : '0.2.5';
  } catch {
    return '0.2.5';
  }
}

function isLocalStorageError(msg: string | null | undefined): boolean {
  return Boolean(
    msg && /disk space|disk full|storage is full|local folder|FILE_NO_SPACE|ENOSPC/i.test(msg)
  );
}

function radioKeyHandler(onActivate: () => void) {
  return (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onActivate();
    }
  };
}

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

const RUNNING_HEAL_POLL_MS = 5000;

export const OptionsApp: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>('destination');
  const [config, setConfig] = useState<SyncConfig>(DEFAULT_CONFIG);
  const [progress, setProgress] = useState<SyncProgressState | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine
  );
  const [fsaaPerm, setFsaaPerm] = useState<'none' | PermissionState>('none');
  const [logs, setLogs] = useState<SyncLogEntry[]>([]);
  const [logFilter, setLogFilter] = useState<'all' | 'warn' | 'error'>('all');
  const [courseQuery, setCourseQuery] = useState('');
  const [discoveringCourses, setDiscoveringCourses] = useState(false);
  const [toast, setToast] = useState<{ kind: 'success' | 'warn' | 'danger'; text: string } | null>(
    null
  );
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [drafts, setDrafts] = useState<Partial<Record<DraftField, string>>>({});
  // Monotonic counters: a response is applied only if no newer request has been issued since.
  const stateRequestRef = useRef(0);
  const progressRequestRef = useRef(0);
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

  const [pickFsaaResolved, setPickFsaaResolved] = useState(false);

  const actionParam = new URLSearchParams(window.location.search).get('action');
  const isRegrantMode = actionParam === 'regrant-fsaa';
  const isPickFsaaMode = actionParam === 'pick-fsaa' && !pickFsaaResolved;
  const isGDriveEnabled = typeof __ENABLE_GDRIVE__ === 'undefined' ? true : __ENABLE_GDRIVE__;
  const isRunning = progress?.status === 'running';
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
    const progReqId = ++progressRequestRef.current;
    try {
      const res = await sendUiMessage<{ config?: SyncConfig; progress?: SyncProgressState }>({
        type: 'UI_GET_STATE',
      });
      if (reqId === stateRequestRef.current && res?.config) {
        // Text inputs read from `drafts` first, so replacing config never clobbers typing.
        setConfig(res.config);
      }
      if (progReqId === progressRequestRef.current && res?.progress) {
        setProgress(res.progress);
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
        progressRequestRef.current++;
        setProgress(next ? { ...INITIAL_PROGRESS, ...next } : INITIAL_PROGRESS);
        scheduleLogsRefresh();
      }
    };
    chrome.storage?.onChanged?.addListener(onStorageChange);
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    const throttle = logsThrottleRef.current;
    return () => {
      chrome.storage?.onChanged?.removeListener(onStorageChange);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      if (throttle.timer) clearTimeout(throttle.timer);
      throttle.timer = null;
    };
  }, [refreshState, scheduleLogsRefresh]);

  useEffect(() => {
    if (!isRunning) return;
    const id = window.setInterval(() => {
      void refreshState();
    }, RUNNING_HEAL_POLL_MS);
    return () => window.clearInterval(id);
  }, [isRunning, refreshState]);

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

  const commitDownloadsSubfolder = async () => {
    const raw = drafts.downloadsSubfolder;
    if (raw === undefined) return;
    const value = safeRootSubfolder(raw);
    if (value === config.downloadsSubfolder) {
      clearDraft('downloadsSubfolder', raw);
      return;
    }
    if (isRunning) {
      showToast('warn', 'Cannot change the destination while a sync is running. Cancel it first.');
      clearDraft('downloadsSubfolder', raw);
      return;
    }
    if (config.destinationMode === 'downloads' && !(await confirmDestinationReset())) {
      clearDraft('downloadsSubfolder', raw);
      return;
    }
    const ok = await updateConfig({ downloadsSubfolder: value });
    if (ok) clearDraft('downloadsSubfolder', raw);
  };

  const commitDailyTime = async (value: string) => {
    if (!isValidDailyTime(value)) return;
    setDraft('dailyTime', value);
    const ok = value === config.dailyTime ? true : await updateConfig({ dailyTime: value });
    if (ok) clearDraft('dailyTime', value);
  };

  const triggerSync = async (
    msg: { mode: 'sync'; forceVerify?: boolean },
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

  const confirmDestinationReset = async (): Promise<boolean> => {
    let count = 0;
    try {
      count = await countJournalEntries(computeDestinationKey(config));
    } catch {
      count = 0;
    }
    if (count <= 0) return true;
    return window.confirm(
      'Switch storage destination? Existing files in your previous folder will stay untouched. Sync history is kept per destination, and any files already present in the new folder are automatically detected and preserved.'
    );
  };

  const selectDestinationMode = async (nextMode: DestinationMode) => {
    if (nextMode === config.destinationMode) return;
    if (isRunning) {
      showToast('warn', 'Cannot change the destination while a sync is running. Cancel it first.');
      return;
    }
    if (nextMode === 'local_fsaa' && !config.fsaaFolderName) {
      showToast('warn', 'Choose a local folder below to switch to Custom local folder.');
      return;
    }
    if (nextMode === 'google_drive' && !(config.googleConnected && config.googleDriveFolderId)) {
      showToast(
        'warn',
        !config.googleConnected
          ? 'Connect Google Drive and choose a folder below to switch.'
          : 'Choose or create a Google Drive folder below to switch.'
      );
      return;
    }
    if (!(await confirmDestinationReset())) return;
    await updateConfig({ destinationMode: nextMode });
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
    let prevHandle: PermissionHandle | null = null;
    try {
      prevHandle = (await getFsaaRootHandle()) as PermissionHandle | null;
    } catch {
      prevHandle = null;
    }
    try {
      const handle = await window.showDirectoryPicker({
        id: 'coursesync-ucl-moodle',
        mode: 'readwrite',
      });
      let sameEntry = false;
      try {
        if (prevHandle && typeof prevHandle.isSameEntry === 'function') {
          sameEntry = await prevHandle.isSameEntry(handle);
        }
      } catch {
        sameEntry = false;
      }
      const switchingDestination = config.destinationMode !== 'local_fsaa' || !sameEntry;
      if (switchingDestination && !(await confirmDestinationReset())) {
        return;
      }
      const nextToken = sameEntry
        ? (config.fsaaFolderToken ?? null)
        : (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `fsaa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      await saveFsaaRootHandle(handle);
      const ok = await updateConfig({
        destinationMode: 'local_fsaa',
        fsaaFolderName: handle.name,
        fsaaFolderToken: nextToken,
      });
      if (ok) {
        setFsaaPerm('granted');
        setPickFsaaResolved(true);
      } else {
        // Restore previous handle if SW rejected (e.g. scheduled sync started while picker was open)
        if (prevHandle) await saveFsaaRootHandle(prevHandle).catch(() => {});
        else await clearFsaaRootHandle().catch(() => {});
      }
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
      // Wait reactively if background discovery is still running (or finish immediately if synchronous)
      const latest = await sendUiMessage<{ config?: SyncConfig; progress?: SyncProgressState }>({
        type: 'UI_GET_STATE',
      }).catch(() => null);
      if (latest?.progress?.status === 'running') {
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(() => {
            cleanup();
            resolve();
          }, 25_000);
          const onChanged = (
            changes: Record<string, chrome.storage.StorageChange>,
            areaName: string
          ) => {
            if (areaName === 'session' && changes[STORAGE_KEYS.PROGRESS]) {
              const nextProg = changes[STORAGE_KEYS.PROGRESS].newValue as
                | SyncProgressState
                | undefined;
              if (!nextProg || nextProg.status !== 'running') {
                cleanup();
                resolve();
              }
            }
          };
          const cleanup = () => {
            window.clearTimeout(timer);
            chrome.storage?.onChanged?.removeListener?.(onChanged);
          };
          if (chrome.storage?.onChanged?.addListener) {
            chrome.storage.onChanged.addListener(onChanged);
          } else {
            cleanup();
            resolve();
          }
        });
      }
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
    prefs: Record<number, CoursePreferencePatch>,
    toastMsg = 'Settings saved.'
  ) => {
    // Optimistic local merge so fast consecutive clicks render immediately without injecting `enabled`.
    setConfig((c) => {
      const merged = { ...c.coursePreferences };
      for (const [id, pref] of Object.entries(prefs)) {
        const courseId = Number(id);
        const base: CoursePreference = merged[courseId] ?? { courseId };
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
    // Matching the automatic default returns the course to Auto (`null`) so finished courses
    // automatically uncheck when a term or academic year ends.
    await saveCoursePrefs({ [course.id]: { enabled: enabled === course.isInProgress ? null : enabled } });
  };

  const bulkSetCourses = async (mode: 'active_only' | 'none') => {
    const updates: Record<number, CoursePreferencePatch> = {};
    for (const c of config.discoveredCourses) {
      // `active_only` ("Select current") resets manual `enabled` overrides back to Auto (`null`)
      // so courses keep following Moodle's current-year active status across future academic years.
      updates[c.id] = { enabled: mode === 'active_only' ? null : false };
    }
    if (mode === 'active_only') {
      for (const rawId of Object.keys(config.coursePreferences)) {
        const cid = Number(rawId);
        if (Number.isFinite(cid) && !(cid in updates)) {
          updates[cid] = { enabled: null };
        }
      }
    }
    await saveCoursePrefs(
      updates,
      mode === 'active_only'
        ? 'Reset to current active courses (auto).'
        : 'Unchecked all courses.'
    );
  };

  const handleGoogleAction = async (
    type:
      | 'UI_GOOGLE_CONNECT'
      | 'UI_GOOGLE_DISCONNECT'
      | 'UI_GOOGLE_CREATE_DEFAULT_FOLDER'
      | 'UI_GOOGLE_OPEN_PICKER',
    successText: string
  ) => {
    const mayChangeActiveDestination =
      type === 'UI_GOOGLE_CREATE_DEFAULT_FOLDER' ||
      type === 'UI_GOOGLE_OPEN_PICKER' ||
      (type === 'UI_GOOGLE_DISCONNECT' && config.destinationMode === 'google_drive');
    if (mayChangeActiveDestination) {
      if (isRunning) {
        showToast('warn', 'Cannot change the destination while a sync is running. Cancel it first.');
        return;
      }
      if (!(await confirmDestinationReset())) {
        return;
      }
    }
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
    if (isRunning) {
      showToast('warn', 'Cannot clear sync cache while a sync is running. Cancel it first.');
      return;
    }
    if (
      !window.confirm(
        'Clear sync cache? Your next sync will re-check course materials and may re-download previously synced files.'
      )
    ) {
      return;
    }
    const res = await sendUiMessage<ConfigResponse>({ type: 'UI_CLEAR_CACHE' });
    if (res?.ok) {
      if (res.config) applyConfig(res.config);
      showToast('success', 'Cleared sync cache for current destination.');
    } else {
      showToast('danger', res?.error ?? 'Failed to clear sync cache.');
    }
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

  const nowMs = Date.now();

  // Group discovered courses by where their folder actually lands (Support hubs separate from academic years)
  const groupedCourses = visibleCourses.reduce<Record<string, DiscoveredCourse[]>>((acc, c) => {
    const pref = config.coursePreferences[c.id];
    if (c.categoryType === 'support') {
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

  const filteredLogs = logs.filter((l) =>
    logFilter === 'all'
      ? true
      : logFilter === 'error'
        ? l.level === 'error'
        : l.level === 'warn' || l.level === 'error'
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
              {progress?.mode === 'discover' ? 'Scanning' : 'Syncing'}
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
            disabled={!isOnline}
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

      {!isOnline && (
        <div className="alert alert-warn" role="alert" style={{ marginBottom: 16 }}>
          <div>
            <strong>You&rsquo;re offline</strong>
            <div>Reconnect to the internet to scan courses or sync files from UCL Moodle.</div>
          </div>
        </div>
      )}

      {progress?.status === 'needs_login' && (
        <div className="alert alert-warn" role="alert" style={{ marginBottom: 16 }}>
          <div className="row-between" style={{ flexWrap: 'wrap' }}>
            <div>
              <strong>UCL Moodle sign-in required</strong>
              <div>Sign in on Moodle in a normal browser tab, then try again.</div>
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

      {progress?.status === 'needs_verification' && (
        <div className="alert alert-verify" role="alert" style={{ marginBottom: 16 }}>
          <div className="row-between" style={{ flexWrap: 'wrap' }}>
            <div>
              <strong>UCL Moodle verification required</strong>
              <div>Complete the security check on Moodle, then try again.</div>
            </div>
            <button
              type="button"
              className="btn btn-verify btn-sm"
              onClick={() =>
                void sendUiMessage({ type: 'UI_OPEN_RECOVERY_TAB', action: 'moodle-login' })
              }
            >
              Open UCL Moodle
            </button>
          </div>
        </div>
      )}

      {progress?.status === 'needs_google_auth' && (
        <div className="alert alert-danger" role="alert" style={{ marginBottom: 16 }}>
          <div className="row-between" style={{ flexWrap: 'wrap' }}>
            <div>
              <strong>Google Drive sign-in expired</strong>
              <div>Reconnect Google Drive in Storage to resume uploading files.</div>
            </div>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={() => {
                setActiveTab('destination');
                void handleGoogleAction('UI_GOOGLE_CONNECT', 'Connected to Google Drive.');
              }}
            >
              Reconnect Google Drive
            </button>
          </div>
        </div>
      )}

      {progress?.status === 'drive_quota_full' && (
        <div className="alert alert-danger" role="alert" style={{ marginBottom: 16 }}>
          <div>
            <strong>Google Drive storage is full</strong>
            <div>Free up space in Google Drive or switch to local storage, then sync again.</div>
          </div>
        </div>
      )}

      {progress?.status === 'partial_error' && (
        <div className="alert alert-warn" role="alert" style={{ marginBottom: 16 }}>
          <div>
            <strong>Sync finished with some errors</strong>
            <div>
              {progress.errorMessage ||
                `Finished with ${progress.errorCount} failed item(s). Check the Log tab for details.`}
            </div>
          </div>
        </div>
      )}

      {progress?.status === 'error' && (
        <div className="alert alert-danger" role="alert" style={{ marginBottom: 16 }}>
          <div className="row-between" style={{ flexWrap: 'wrap' }}>
            <div>
              <strong>Sync failed</strong>
              <div>{progress.errorMessage || 'An unexpected error occurred. Check the Log tab for details.'}</div>
            </div>
            {!isLocalStorageError(progress.errorMessage) && (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() =>
                  void sendUiMessage({ type: 'UI_OPEN_RECOVERY_TAB', action: 'moodle-login' })
                }
              >
                Open UCL Moodle
              </button>
            )}
          </div>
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

      {isPickFsaaMode && progress?.status !== 'needs_folder_selection' && !config.fsaaFolderName && (
        <div className="alert alert-info" role="status" style={{ marginBottom: 16 }}>
          <div className="row-between" style={{ flexWrap: 'wrap' }}>
            <div>
              <strong>Choose a local folder</strong>
              <div>
                Select a folder on your computer where CourseSync should organize your UCL Moodle
                files.
              </div>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handlePickLocalFolder()}
            >
              Choose folder...
            </button>
          </div>
        </div>
      )}

      {((isPickFsaaMode && Boolean(config.fsaaFolderName)) ||
        progress?.status === 'needs_folder_selection') && (
        <div className="alert alert-warn" role="alert" style={{ marginBottom: 16 }}>
          <div className="row-between" style={{ flexWrap: 'wrap' }}>
            <div>
              <strong>
                {config.destinationMode === 'google_drive' && !isPickFsaaMode
                  ? 'Destination folder not set'
                  : 'Local folder unavailable'}
              </strong>
              <div>
                {progress?.errorMessage ||
                  (config.destinationMode === 'google_drive' && !isPickFsaaMode
                    ? 'Select a Google Drive folder in Storage to resume syncing.'
                    : 'Your previously selected folder could not be found. Choose a local folder to resume syncing.')}
              </div>
            </div>
            {config.destinationMode === 'google_drive' && !isPickFsaaMode ? (
              <button
                type="button"
                className="btn btn-warn btn-sm"
                onClick={() => setActiveTab('destination')}
              >
                Go to Storage
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-warn btn-sm"
                onClick={() => void handlePickLocalFolder()}
              >
                Choose folder...
              </button>
            )}
          </div>
        </div>
      )}

      {!isPickFsaaMode &&
        progress?.status !== 'needs_folder_selection' &&
        (isRegrantMode ||
          progress?.status === 'needs_folder_permission' ||
          (config.destinationMode === 'local_fsaa' && fsaaPerm === 'prompt')) && (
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
              onClick={() => void selectDestinationMode('downloads')}
              onKeyDown={radioKeyHandler(() => void selectDestinationMode('downloads'))}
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
                    onBlur={() => void commitDownloadsSubfolder()}
                  />
                </div>
              )}
            </div>

            <div
              role="radio"
              aria-checked={config.destinationMode === 'local_fsaa'}
              tabIndex={0}
              className={`radio-card ${config.destinationMode === 'local_fsaa' ? 'selected' : ''}`}
              onClick={() => void selectDestinationMode('local_fsaa')}
              onKeyDown={radioKeyHandler(() => void selectDestinationMode('local_fsaa'))}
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
                onClick={() => void selectDestinationMode('google_drive')}
                onKeyDown={radioKeyHandler(() => void selectDestinationMode('google_drive'))}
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
                          className="btn btn-sm"
                          onClick={() =>
                            void handleGoogleAction(
                              'UI_GOOGLE_CONNECT',
                              'Google Drive reconnected.'
                            )
                          }
                        >
                          Reconnect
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
                </div>
              </div>
            )}
          </div>
          <p className="muted" style={{ margin: '2px 2px 0' }}>
            Switching destinations leaves existing files untouched in your previous folder. If you
            move or copy your synced folder to a new destination, already-present files are detected
            automatically and preserved without overwriting.
          </p>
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
          <div className="col" style={{ gap: 4 }}>
            <label className="row" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={config.scheduleEnabled}
                onChange={(e) => void updateConfig({ scheduleEnabled: e.target.checked })}
              />
              <strong>Sync automatically</strong>
            </label>
            {config.scheduleMode === 'once_daily' && (
              <span className="muted" style={{ marginLeft: 22 }}>
                Checks quietly once a day when you open your browser or wake your laptop after
                5:00 AM, then stops for the rest of the day.
              </span>
            )}
            {config.scheduleMode === 'interval' && (
              <span className="muted" style={{ marginLeft: 22 }}>
                Checks quietly when you open your browser or wake your laptop if at least{' '}
                {config.autoCooldownHours} hours have passed.
              </span>
            )}
          </div>

          {config.scheduleMode === 'daily_time' && (
            <div className="col" style={{ gap: 6 }}>
              <label htmlFor="daily-sync-time" style={{ fontWeight: 500 }}>
                Daily time
              </label>
              <div className="row" style={{ maxWidth: 160 }}>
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
              </div>
              <span className="muted">
                {config.catchUpOnWakeOrStartup
                  ? 'If your computer is asleep, CourseSync catches up once when you next open your browser.'
                  : 'Runs once a day at this time while your browser is open.'}
              </span>
            </div>
          )}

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
              <div className="col" style={{ maxWidth: 420 }}>
                <label htmlFor="schedule-mode" style={{ fontWeight: 500 }}>
                  Sync timing
                </label>
                <select
                  id="schedule-mode"
                  className="select"
                  value={config.scheduleMode}
                  onChange={(e) =>
                    void updateConfig({
                      scheduleMode: e.target.value as SyncConfig['scheduleMode'],
                    })
                  }
                >
                  <option value="once_daily">
                    Auto — once a day when you open your browser (recommended)
                  </option>
                  <option value="daily_time">Daily time (custom clock time)</option>
                  <option value="interval">
                    Every {config.autoCooldownHours} hours while browser is open
                  </option>
                </select>
              </div>

              {config.scheduleMode === 'interval' && (
                <div className="col" style={{ maxWidth: 220 }}>
                  <label htmlFor="interval-hours" style={{ fontWeight: 500 }}>
                    Check interval
                  </label>
                  <select
                    id="interval-hours"
                    className="select"
                    value={config.autoCooldownHours}
                    onChange={(e) =>
                      void updateConfig({ autoCooldownHours: Number(e.target.value) })
                    }
                  >
                    <option value={3}>Every 3 hours</option>
                    <option value={6}>Every 6 hours</option>
                    <option value={12}>Every 12 hours</option>
                  </select>
                </div>
              )}

              {config.scheduleMode === 'daily_time' && (
                <label className="row" style={{ cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={config.catchUpOnWakeOrStartup}
                    onChange={(e) =>
                      void updateConfig({ catchUpOnWakeOrStartup: e.target.checked })
                    }
                  />
                  <span>Run missed sync if computer was asleep at {config.dailyTime}</span>
                </label>
              )}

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
                Active courses sync automatically and uncheck once a term or academic year ends.
              </span>
              <span className="tnum">
                {config.discoveredCourses.filter((c) => isCourseEnabledByConfig(c, config)).length}{' '}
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
                        <th style={{ width: 105 }}>Code</th>
                        <th>Course</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.map((c) => {
                        const enabled = isCourseEnabledByConfig(c, config);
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
            <strong>Options</strong>

            <div className="col" style={{ gap: 3 }}>
              <label className="row" style={{ cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={config.fileFormatMode === 'keep_both'}
                  onChange={(e) =>
                    void updateConfig({
                      fileFormatMode: e.target.checked ? 'keep_both' : 'pdf_unified',
                    })
                  }
                />
                <span>Keep original slides (.pptx / .docx) alongside PDF</span>
              </label>
              <span className="muted" style={{ marginLeft: 22 }}>
                Off by default — keeps one clean PDF per lecture while code, data, and editable
                templates stay as-is. Applies to newly synced files; already-synced files in your
                folder stay untouched. Unmodified temporary originals may be moved to Drive Trash or
                removed from a custom local folder once replaced.
              </span>
            </div>

            <div className="col" style={{ gap: 3 }}>
              <label className="row" style={{ cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={config.includeAssignmentFeedback}
                  onChange={(e) =>
                    void updateConfig({
                      includeAssignmentFeedback: e.target.checked,
                    })
                  }
                />
                <span>Include assignment feedback files</span>
              </label>
              <span className="muted" style={{ marginLeft: 22 }}>
                Off by default — downloads assignment briefs and rubrics only unless enabled.
              </span>
            </div>
          </div>

          <div className="card col" style={{ gap: 8 }}>
            <div className="row-between">
              <strong>Folder structure</strong>
              <span className="muted">Updates live</span>
            </div>
            <p className="muted" style={{ margin: 0 }}>
              Files are grouped by academic year, course, and type, with one clean PDF per lecture
              and tidy file names.
            </p>
            <FolderTreePreview config={config} />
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
            <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
              <button
                type="button"
                className="btn btn-sm"
                disabled={isRunning || !isOnline}
                onClick={() =>
                  void triggerSync(
                    { mode: 'sync', forceVerify: true },
                    'Verifying destination and re-downloading any missing files...'
                  )
                }
              >
                Verify &amp; re-download missing files
              </button>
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
