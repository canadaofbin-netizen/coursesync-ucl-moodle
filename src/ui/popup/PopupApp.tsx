import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, ExternalLink, Loader2 } from 'lucide-react';
import { isValidDailyTime } from '../../background/scheduler';
import {
  DEFAULT_CONFIG,
  INITIAL_PROGRESS,
  STORAGE_KEYS,
} from '../../shared/constants';
import { isCourseEnabledByConfig } from '../../shared/configMigration';
import { computeDestinationKey, normalizeCourseFileRefs } from '../../shared/destinationKey';
import { sendUiMessage } from '../../shared/messaging';
import { safeRootSubfolder } from '../../storage/downloadsAdapter';
import type {
  CoursePreference,
  CourseSyncSummary,
  DestinationMode,
  DiscoveredCourse,
  SyncConfig,
  SyncProgressState,
  SyncedFileRef,
  UiOpenFileResponse,
  UiTriggerResponse,
} from '../../shared/types';

type OnboardingStep = 1 | 2 | 3 | 4;

const STEP_LABELS: Record<OnboardingStep, string> = {
  1: 'Storage',
  2: 'Schedule',
  3: 'Courses',
  4: 'Start',
};

function sanitizeSubfolderDraft(raw: string): string {
  const hasValidSegment = raw
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => {
      const trimmed = seg.trim();
      if (!trimmed || trimmed === '.' || trimmed === '..') return false;
      return trimmed.replace(/\.+$/g, '').length > 0;
    });
  if (!hasValidSegment) return '';
  return safeRootSubfolder(raw);
}

function describeScheduleSummary(config: SyncConfig): string {
  if (!config.scheduleEnabled) return 'Manual only';
  if (config.scheduleMode === 'once_daily') return 'Auto (once a day)';
  if (config.scheduleMode === 'daily_time') return `Daily at ${config.dailyTime}`;
  return `Every ${config.autoCooldownHours} hours`;
}

function isLocalStorageError(msg: string | null | undefined): boolean {
  return Boolean(
    msg && /disk space|disk full|storage is full|local folder|FILE_NO_SPACE|ENOSPC/i.test(msg)
  );
}

function isActiveCreditCourse(course: DiscoveredCourse): boolean {
  return course.isInProgress && course.categoryType === 'credit';
}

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
  const grouped = new Map<string, SyncedFileRef[]>();
  for (const f of progress.recentFiles) {
    const codeMatch = f.path.match(/\b([A-Z]{3,5}\d{3,4}[A-Z]?|[A-Z]{3,5}TUT\d+)\b/);
    const key = codeMatch ? codeMatch[1] : f.path.split('/').filter(Boolean)[0] ?? 'Synced';
    const list = grouped.get(key) ?? [];
    if (!list.some((r) => r.path === f.path)) {
      list.push(f.remoteId ? { path: f.path, remoteId: f.remoteId } : { path: f.path });
    }
    grouped.set(key, list);
  }
  return Array.from(grouped.entries()).map(([code, refs], idx) => ({
    courseId: -(idx + 1),
    courseCode: code,
    courseTitle: code,
    newFilesCount: refs.length,
    files: refs.map((r) => r.path),
    fileRefs: refs,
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

function renderStatusBadge(status: SyncProgressState['status'], mode?: SyncProgressState['mode']) {
  switch (status) {
    case 'running':
      return (
        <span className="badge badge-running" role="status">
          <Loader2 size={11} className="spin" aria-hidden="true" />{' '}
          {mode === 'discover' ? 'Scanning' : 'Syncing'}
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
  const [notice, setNotice] = useState<{ kind: 'info' | 'warn' | 'danger'; text: string } | null>(null);
  const [selectedCourseIds, setSelectedCourseIds] = useState<Set<number>>(() => new Set());
  const [wizardStep, setWizardStep] = useState<OnboardingStep>(1);
  const [subfolderDraft, setSubfolderDraft] = useState<string>(DEFAULT_CONFIG.downloadsSubfolder);
  const [dailyTimeDraft, setDailyTimeDraft] = useState<string>(DEFAULT_CONFIG.dailyTime);
  const initializedCoursesKeyRef = useRef<string>('');
  const hydratedStepRef = useRef(false);
  const subfolderDirtyRef = useRef(false);
  const dailyTimeDirtyRef = useRef(false);
  const configReqRef = useRef(0);
  const progressReqRef = useRef(0);
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator === 'undefined' ? true : navigator.onLine
  );

  const isGDriveEnabled = typeof __ENABLE_GDRIVE__ === 'undefined' ? true : __ENABLE_GDRIVE__;
  const brandIconUrl = getBrandIconUrl();

  const refresh = useCallback(async () => {
    const cfgReqId = ++configReqRef.current;
    const progReqId = ++progressReqRef.current;
    try {
      const res = await sendUiMessage<Partial<StatePayload>>({ type: 'UI_GET_STATE' });
      if (cfgReqId === configReqRef.current) {
        if (res?.config) {
          const nextCfg = res.config;
          setConfig(nextCfg);
          if (!subfolderDirtyRef.current) {
            setSubfolderDraft(nextCfg.downloadsSubfolder);
          }
          if (!dailyTimeDirtyRef.current) {
            setDailyTimeDraft(nextCfg.dailyTime);
          }
          if (!nextCfg.courseSelectionConfirmed) {
            const persistedStep = nextCfg.onboardingStep ?? 1;
            const destReady =
              nextCfg.destinationMode === 'downloads' ||
              (nextCfg.destinationMode === 'local_fsaa' && Boolean(nextCfg.fsaaFolderName)) ||
              (nextCfg.destinationMode === 'google_drive' &&
                nextCfg.googleConnected &&
                Boolean(nextCfg.googleDriveFolderId));
            const safeStep: OnboardingStep = !destReady
              ? 1
              : persistedStep === 4 && nextCfg.discoveredCourses.length === 0
                ? 3
                : persistedStep;
            if (!hydratedStepRef.current) {
              hydratedStepRef.current = true;
              setWizardStep(safeStep);
            } else if (persistedStep === 1 && nextCfg.discoveredCourses.length === 0) {
              // Reset wizard cleanly when user restarts Day-0 setup (e.g. demo scenario or reset)
              setWizardStep(1);
            }
          }
        }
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

  const isRunning = progress.status === 'running';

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

  const discoveredKey = config.discoveredCourses.map((c) => c.id).join(',');
  useEffect(() => {
    if (config.courseSelectionConfirmed || config.discoveredCourses.length === 0) {
      if (config.discoveredCourses.length === 0) {
        initializedCoursesKeyRef.current = '';
      }
      return;
    }
    if (initializedCoursesKeyRef.current === discoveredKey) return;
    initializedCoursesKeyRef.current = discoveredKey;
    const validIds = new Set(config.discoveredCourses.map((c) => c.id));
    if (Array.isArray(config.onboardingSelectedCourseIds)) {
      const restored = new Set<number>();
      for (const id of config.onboardingSelectedCourseIds) {
        if (validIds.has(id)) restored.add(id);
      }
      setSelectedCourseIds(restored);
      return;
    }
    const initial = new Set<number>();
    for (const c of config.discoveredCourses) {
      if (isActiveCreditCourse(c)) initial.add(c.id);
    }
    setSelectedCourseIds(initial);
  }, [
    config.courseSelectionConfirmed,
    config.discoveredCourses,
    config.onboardingSelectedCourseIds,
    discoveredKey,
  ]);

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

  const handleScanCourses = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await sendUiMessage<UiTriggerResponse>({ type: 'UI_DISCOVER_COURSES' });
      if (res?.alreadyRunning) {
        setNotice({ kind: 'warn', text: res.error ?? 'A sync is already running.' });
      } else if (!res?.ok) {
        setNotice({ kind: 'danger', text: res?.error ?? 'Failed to scan courses.' });
      }
      await refresh();
    } catch (err) {
      setNotice({ kind: 'danger', text: `Failed to scan courses: ${String(err)}` });
    } finally {
      setBusy(false);
    }
  };

  const persistDraftCourseSelection = (nextSet: Set<number>) => {
    const ids = [...nextSet];
    setConfig((prev) => ({ ...prev, onboardingSelectedCourseIds: ids }));
    void sendUiMessage<{ ok?: boolean; config?: SyncConfig }>({
      type: 'UI_SAVE_CONFIG',
      patch: { onboardingSelectedCourseIds: ids },
    })
      .then((res) => {
        if (res?.config) {
          configReqRef.current++;
          setConfig(res.config);
        }
      })
      .catch(() => {});
  };

  const toggleDraftCourse = (courseId: number, checked: boolean) => {
    const next = new Set(selectedCourseIds);
    if (checked) next.add(courseId);
    else next.delete(courseId);
    setSelectedCourseIds(next);
    persistDraftCourseSelection(next);
  };

  const selectActiveDraftCourses = () => {
    const next = new Set<number>();
    for (const c of config.discoveredCourses) {
      if (isActiveCreditCourse(c)) next.add(c.id);
    }
    setSelectedCourseIds(next);
    persistDraftCourseSelection(next);
  };

  const clearDraftCourses = () => {
    const next = new Set<number>();
    setSelectedCourseIds(next);
    persistDraftCourseSelection(next);
  };

  const saveConfigPatch = async (patch: Partial<SyncConfig>): Promise<boolean> => {
    setNotice(null);
    try {
      const res = await sendUiMessage<{ ok?: boolean; config?: SyncConfig; error?: string }>({
        type: 'UI_SAVE_CONFIG',
        patch,
      });
      if (!res?.ok) {
        setNotice({ kind: 'danger', text: res?.error ?? 'Failed to save setting.' });
        return false;
      }
      if (res.config) {
        configReqRef.current++;
        setConfig(res.config);
        if (patch.downloadsSubfolder !== undefined) {
          subfolderDirtyRef.current = false;
          setSubfolderDraft(res.config.downloadsSubfolder);
        }
        if (patch.dailyTime !== undefined) {
          dailyTimeDirtyRef.current = false;
          setDailyTimeDraft(res.config.dailyTime);
        }
      }
      return true;
    } catch (err) {
      setNotice({ kind: 'danger', text: `Failed to save setting: ${String(err)}` });
      return false;
    }
  };

  const goToWizardStep = async (nextStep: OnboardingStep) => {
    setNotice(null);
    // Commit pending subfolder edits before advancing out of Step 1
    if (wizardStep === 1 && nextStep > 1 && config.destinationMode === 'downloads') {
      const cleaned = sanitizeSubfolderDraft(subfolderDraft);
      if (!cleaned) return;
      if (cleaned !== config.downloadsSubfolder) {
        const ok = await saveConfigPatch({ downloadsSubfolder: cleaned, onboardingStep: nextStep });
        if (!ok) return;
        setWizardStep(nextStep);
        return;
      }
    }
    setWizardStep(nextStep);
    void saveConfigPatch({ onboardingStep: nextStep });
  };

  const handleWizardSelectDest = async (mode: DestinationMode) => {
    if (mode === config.destinationMode) return;
    await saveConfigPatch({ destinationMode: mode, onboardingStep: 1 });
  };

  const handleWizardGoogleAction = async (
    type: 'UI_GOOGLE_CONNECT' | 'UI_GOOGLE_CREATE_DEFAULT_FOLDER' | 'UI_GOOGLE_OPEN_PICKER'
  ) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await sendUiMessage<{ ok?: boolean; config?: SyncConfig; error?: string }>({
        type,
      });
      if (!res?.ok) {
        setNotice({ kind: 'danger', text: res?.error ?? 'Google Drive setup failed.' });
      } else if (res.config) {
        configReqRef.current++;
        setConfig(res.config);
      } else {
        await refresh();
      }
    } catch (err) {
      setNotice({ kind: 'danger', text: `Google Drive setup failed: ${String(err)}` });
    } finally {
      setBusy(false);
    }
  };

  const handleSyncSelected = async () => {
    if (selectedCourseIds.size === 0) return;
    setBusy(true);
    setNotice(null);
    try {
      const nextPrefs: Record<number, CoursePreference> = { ...config.coursePreferences };
      for (const c of config.discoveredCourses) {
        nextPrefs[c.id] = {
          ...(nextPrefs[c.id] ?? {}),
          courseId: c.id,
          enabled: selectedCourseIds.has(c.id),
        };
      }
      const saveRes = await sendUiMessage<{ ok?: boolean; config?: SyncConfig; error?: string }>({
        type: 'UI_SAVE_CONFIG',
        patch: {
          coursePreferences: nextPrefs,
          courseSelectionConfirmed: true,
          onboardingStep: 4,
        },
      });
      if (!saveRes?.ok) {
        setNotice({ kind: 'danger', text: saveRes?.error ?? 'Failed to save course selection.' });
        return;
      }
      if (saveRes.config) {
        configReqRef.current++;
        setConfig(saveRes.config);
      }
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

  const handleOpenFile = async (ref: SyncedFileRef) => {
    setNotice(null);
    try {
      const res = await sendUiMessage<UiOpenFileResponse>({
        type: 'UI_OPEN_FILE',
        path: ref.path,
        remoteId: ref.remoteId,
      });
      if (!res?.ok) {
        setNotice({ kind: 'warn', text: res?.error ?? 'Could not open this file.' });
        return;
      }
      if (res.action === 'fsaa_local_only') {
        const displayPath = res.displayPath || ref.path;
        let copied = false;
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(displayPath);
            copied = true;
          }
        } catch {
          copied = false;
        }
        setNotice({
          kind: 'info',
          text: copied
            ? `Copied path: ${displayPath}`
            : `Saved in your folder at: ${displayPath}`,
        });
        return;
      }
      if (res.message) {
        setNotice({ kind: 'info', text: res.message });
      }
    } catch (err) {
      setNotice({ kind: 'warn', text: `Could not open file: ${String(err)}` });
    }
  };

  const fileActionTooltip = (relPath: string): string => {
    if (config.destinationMode === 'google_drive') {
      return `Open in Google Drive: ${relPath}`;
    }
    if (config.destinationMode === 'local_fsaa') {
      const full = config.fsaaFolderName ? `${config.fsaaFolderName}/${relPath}` : relPath;
      return `Copy file path: ${full}`;
    }
    return `Show in folder: ${relPath}`;
  };

  const destLabel =
    config.destinationMode === 'downloads'
      ? `Downloads/${config.downloadsSubfolder}/`
      : config.destinationMode === 'local_fsaa'
        ? config.fsaaFolderName || 'Local folder (not set)'
        : config.googleDriveFolderName
          ? `Drive: ${config.googleDriveFolderName}`
          : 'Google Drive (not set)';

  const destKey = computeDestinationKey(config);

  useEffect(() => {
    setExpandedCourseId(null);
    setNotice(null);
  }, [destKey]);

  const canQuickOpenDestination =
    config.destinationMode === 'downloads' ||
    (config.destinationMode === 'google_drive' && Boolean(config.googleDriveFolderId));

  const courseRows = !isRunning ? deriveCourseSummaries(progress) : [];
  const primaryNew = progress.newFilesCount + progress.updatedFilesCount;
  const totalNew = primaryNew > 0 ? primaryNew : progress.allyPdfsCount;

  const isAuthError =
    progress.status === 'needs_login' ||
    progress.status === 'needs_verification' ||
    progress.status === 'needs_action';
  const showSetupWizard = !isRunning && !config.courseSelectionConfirmed;
  const enabledCoursesCount = config.discoveredCourses.filter((c) =>
    isCourseEnabledByConfig(c, config)
  ).length;
  const hasNoSelectedCourses =
    !showSetupWizard && config.discoveredCourses.length > 0 && enabledCoursesCount === 0;
  const showScanOnboarding = showSetupWizard && config.discoveredCourses.length === 0;
  const activeCreditCourses = showSetupWizard
    ? config.discoveredCourses.filter(isActiveCreditCourse)
    : [];
  const secondaryCourses = showSetupWizard
    ? config.discoveredCourses.filter((c) => !isActiveCreditCourse(c))
    : [];
  const selectedCourses = showSetupWizard
    ? config.discoveredCourses.filter((c) => selectedCourseIds.has(c.id))
    : [];
  const selectedCount = selectedCourses.length;

  // Step gating: Next stays locked until the current step's required configuration is complete
  const sanitizedSubfolder = sanitizeSubfolderDraft(subfolderDraft);
  const step1Ready =
    config.destinationMode === 'downloads'
      ? sanitizedSubfolder.length > 0
      : config.destinationMode === 'local_fsaa'
        ? Boolean(config.fsaaFolderName)
        : Boolean(config.googleConnected && config.googleDriveFolderId);
  const step1GateMessage =
    config.destinationMode === 'downloads'
      ? 'Enter a folder name to continue.'
      : config.destinationMode === 'local_fsaa'
        ? 'Choose a local folder first to continue.'
        : !config.googleConnected
          ? 'Connect Google Drive first to continue.'
          : 'Choose or create a Google Drive folder to continue.';

  const step2Ready =
    !config.scheduleEnabled ||
    config.scheduleMode !== 'daily_time' ||
    isValidDailyTime(dailyTimeDraft);
  const step2GateMessage = 'Enter a valid 24-hour time (HH:MM) to continue.';

  const step3Ready = config.discoveredCourses.length > 0 && selectedCount > 0;
  const step3GateMessage =
    config.discoveredCourses.length === 0
      ? 'Scan your Moodle courses first to unlock Next.'
      : 'Select at least 1 course to continue.';

  const canAdvanceWizard =
    wizardStep === 1 ? step1Ready : wizardStep === 2 ? step2Ready : wizardStep === 3 ? step3Ready : false;
  const currentGateMessage =
    wizardStep === 1 && !step1Ready
      ? step1GateMessage
      : wizardStep === 2 && !step2Ready
        ? step2GateMessage
        : wizardStep === 3 && !step3Ready
          ? step3GateMessage
          : null;

  const hasSyncSummary =
    !isRunning &&
    !showSetupWizard &&
    !hasNoSelectedCourses &&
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
          {renderStatusBadge(progress.status, progress.mode)}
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
        <div
          className={`alert ${
            notice.kind === 'info'
              ? 'alert-info'
              : notice.kind === 'warn'
                ? 'alert-warn'
                : 'alert-danger'
          }`}
          role="status"
        >
          <span>{notice.text}</span>
        </div>
      )}

      {hasNoSelectedCourses && !isRunning && (
        <div className="alert alert-warn" role="status">
          <div>
            <strong>No courses selected</strong>
            <div style={{ marginTop: 2 }}>
              Select at least one course in Settings → Courses to resume syncing.
            </div>
          </div>
          <button
            type="button"
            className="alert-action-link"
            onClick={() => chrome.runtime.openOptionsPage()}
          >
            Open Settings
          </button>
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
            Open UCL Moodle <ExternalLink size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      {progress.status === 'needs_login' && (
        <div className="alert alert-warn" role="alert">
          <div>
            <strong>UCL Moodle sign-in required</strong>
            <div style={{ marginTop: 2 }}>
              {showScanOnboarding
                ? 'Sign in on Moodle, then click Scan My Courses.'
                : 'Sign in on Moodle, then click Sync Now.'}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-warn btn-sm"
            onClick={() => void openRecoveryTab('moodle-login')}
          >
            Open UCL Moodle <ExternalLink size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      {progress.status === 'needs_verification' && (
        <div className="alert alert-verify" role="alert">
          <div>
            <strong>UCL Moodle verification required</strong>
            <div style={{ marginTop: 2 }}>
              {showScanOnboarding
                ? 'Complete the security check on Moodle, then click Scan My Courses.'
                : 'Complete the security check on Moodle, then click Sync Now.'}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-verify btn-sm"
            onClick={() => void openRecoveryTab('moodle-login')}
          >
            Open UCL Moodle <ExternalLink size={12} aria-hidden="true" />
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
          <div>
            <strong>Sync failed</strong>
            <div style={{ marginTop: 2 }}>{progress.errorMessage}</div>
          </div>
          {!isLocalStorageError(progress.errorMessage) && (
            <button
              type="button"
              className="alert-action-link"
              onClick={() => void openRecoveryTab('moodle-login')}
            >
              Open UCL Moodle <ExternalLink size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {/* Compact 4-Step Gated First-Run Setup Wizard */}
      {showSetupWizard ? (
        <section className="wizard-card" aria-label="First-time setup guide">
          <div className="col" style={{ gap: 6 }}>
            <div className="row-between">
              <span className="muted tnum" style={{ fontSize: 11, fontWeight: 500 }}>
                Setup · Step {wizardStep} of 4
              </span>
              <span className="muted" style={{ fontSize: 11, fontWeight: 500 }}>
                {STEP_LABELS[wizardStep]}
              </span>
            </div>
            <div className="wizard-steps-bar" aria-hidden="true">
              {([1, 2, 3, 4] as const).map((s) => (
                <div
                  key={s}
                  className={`wizard-step-seg${s <= wizardStep ? ' active' : ''}`}
                />
              ))}
            </div>
          </div>

          {/* STEP 1: STORAGE */}
          {wizardStep === 1 && (
            <div className="col" style={{ gap: 8 }}>
              <div className="col" style={{ gap: 2 }}>
                <h2 className="wizard-title">1. Where should files be saved?</h2>
                <p className="wizard-desc">
                  Choose your folder once — CourseSync organizes everything automatically inside it.
                </p>
              </div>

              <div className="col" style={{ gap: 6 }} role="radiogroup" aria-label="Save location">
                <div
                  className={`wizard-option${config.destinationMode === 'downloads' ? ' selected' : ''}`}
                  onClick={() => void handleWizardSelectDest('downloads')}
                >
                  <div
                    role="radio"
                    aria-checked={config.destinationMode === 'downloads'}
                    tabIndex={0}
                    className="wizard-option-head"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void handleWizardSelectDest('downloads');
                      }
                    }}
                  >
                    <div className="row" style={{ gap: 6 }}>
                      <span className="radio-dot" aria-hidden="true" />
                      <strong>Downloads folder</strong>
                    </div>
                    <span className="muted" style={{ fontSize: 10.5 }}>
                      Default
                    </span>
                  </div>
                  {config.destinationMode === 'downloads' && (
                    <div
                      className="wizard-option-body"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      <div className="row" style={{ gap: 5 }}>
                        <span className="muted mono" style={{ fontSize: 11, flexShrink: 0 }}>
                          Downloads/
                        </span>
                        <input
                          type="text"
                          className="input"
                          aria-label="Downloads subfolder name"
                          style={{ padding: '4px 7px', fontSize: 12 }}
                          value={subfolderDraft}
                          onChange={(e) => {
                            subfolderDirtyRef.current = true;
                            setSubfolderDraft(e.target.value);
                          }}
                          onBlur={() => {
                            const cleaned = sanitizeSubfolderDraft(subfolderDraft);
                            if (cleaned && cleaned !== config.downloadsSubfolder) {
                              void saveConfigPatch({ downloadsSubfolder: cleaned });
                            } else if (cleaned) {
                              subfolderDirtyRef.current = false;
                              setSubfolderDraft(config.downloadsSubfolder);
                            }
                          }}
                        />
                      </div>
                      <span className="muted" style={{ fontSize: 10.5 }}>
                        Keep browser &ldquo;Ask where to save each file&rdquo; off.
                      </span>
                    </div>
                  )}
                </div>

                <div
                  className={`wizard-option${config.destinationMode === 'local_fsaa' ? ' selected' : ''}`}
                  onClick={() => void handleWizardSelectDest('local_fsaa')}
                >
                  <div
                    role="radio"
                    aria-checked={config.destinationMode === 'local_fsaa'}
                    tabIndex={0}
                    className="wizard-option-head"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void handleWizardSelectDest('local_fsaa');
                      }
                    }}
                  >
                    <div className="row" style={{ gap: 6 }}>
                      <span className="radio-dot" aria-hidden="true" />
                      <strong>Custom local folder</strong>
                    </div>
                  </div>
                  {config.destinationMode === 'local_fsaa' && (
                    <div
                      className="wizard-option-body"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      {config.fsaaFolderName ? (
                        <div className="row-between">
                          <span className="wizard-status-ok truncate">
                            <Check size={12} aria-hidden="true" /> {config.fsaaFolderName}
                          </span>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void openRecoveryTab('pick-fsaa')}
                          >
                            Change
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ alignSelf: 'flex-start' }}
                          onClick={() => void openRecoveryTab('pick-fsaa')}
                        >
                          Choose folder in Settings <ExternalLink size={11} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {isGDriveEnabled && (
                <div
                  className={`wizard-option${config.destinationMode === 'google_drive' ? ' selected' : ''}`}
                  onClick={() => void handleWizardSelectDest('google_drive')}
                >
                  <div
                    role="radio"
                    aria-checked={config.destinationMode === 'google_drive'}
                    tabIndex={0}
                    className="wizard-option-head"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void handleWizardSelectDest('google_drive');
                      }
                    }}
                  >
                    <div className="row" style={{ gap: 6 }}>
                      <span className="radio-dot" aria-hidden="true" />
                      <strong>Google Drive</strong>
                    </div>
                  </div>
                  {config.destinationMode === 'google_drive' && (
                    <div
                      className="wizard-option-body"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      {!config.googleConnected ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          style={{ alignSelf: 'flex-start' }}
                          onClick={() => void handleWizardGoogleAction('UI_GOOGLE_CONNECT')}
                        >
                          Connect Google Drive
                        </button>
                      ) : !config.googleDriveFolderId ? (
                        <div className="col" style={{ gap: 5 }}>
                          <span className="muted" style={{ fontSize: 11 }}>
                            Connected as {config.googleConnectedEmail ?? 'Google account'}
                          </span>
                          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() =>
                                void handleWizardGoogleAction('UI_GOOGLE_CREATE_DEFAULT_FOLDER')
                              }
                            >
                              Create UCL_Moodle_Sync
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() =>
                                void handleWizardGoogleAction('UI_GOOGLE_OPEN_PICKER')
                              }
                            >
                              Pick folder
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="row-between">
                          <span className="wizard-status-ok truncate">
                            <Check size={12} aria-hidden="true" />{' '}
                            {config.googleDriveFolderName || 'Connected folder'}
                          </span>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busy}
                            onClick={() =>
                              void handleWizardGoogleAction('UI_GOOGLE_OPEN_PICKER')
                            }
                          >
                            Change
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
                )}
              </div>
            </div>
          )}

          {/* STEP 2: SCHEDULE (3 crisp options; multi-check interval stays in Settings -> More schedule options) */}
          {wizardStep === 2 && (
            <div className="col" style={{ gap: 8 }}>
              <div className="col" style={{ gap: 2 }}>
                <h2 className="wizard-title">2. When should it sync?</h2>
                <p className="wizard-desc">
                  Once today&apos;s files are downloaded, CourseSync stays quiet for the rest of the day.
                </p>
              </div>

              <div className="col" style={{ gap: 6 }} role="radiogroup" aria-label="Sync schedule">
                <div
                  className={`wizard-option${
                    config.scheduleEnabled && config.scheduleMode === 'once_daily' ? ' selected' : ''
                  }`}
                  onClick={() =>
                    void saveConfigPatch({ scheduleEnabled: true, scheduleMode: 'once_daily' })
                  }
                >
                  <div
                    role="radio"
                    aria-checked={config.scheduleEnabled && config.scheduleMode === 'once_daily'}
                    tabIndex={0}
                    className="wizard-option-head"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void saveConfigPatch({ scheduleEnabled: true, scheduleMode: 'once_daily' });
                      }
                    }}
                  >
                    <div className="row" style={{ gap: 6 }}>
                      <span className="radio-dot" aria-hidden="true" />
                      <strong>Auto</strong>
                    </div>
                    <span className="muted" style={{ fontSize: 10.5 }}>
                      Recommended
                    </span>
                  </div>
                  <span className="wizard-option-sub">
                    Syncs once a day when you open your browser after 5:00 AM, then stops for the day.
                  </span>
                </div>

                <div
                  className={`wizard-option${
                    config.scheduleEnabled && config.scheduleMode === 'daily_time' ? ' selected' : ''
                  }`}
                  onClick={() =>
                    void saveConfigPatch({ scheduleEnabled: true, scheduleMode: 'daily_time' })
                  }
                >
                  <div
                    role="radio"
                    aria-checked={config.scheduleEnabled && config.scheduleMode === 'daily_time'}
                    tabIndex={0}
                    className="wizard-option-head"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void saveConfigPatch({ scheduleEnabled: true, scheduleMode: 'daily_time' });
                      }
                    }}
                  >
                    <div className="row" style={{ gap: 6 }}>
                      <span className="radio-dot" aria-hidden="true" />
                      <strong>Daily time</strong>
                    </div>
                  </div>
                  {config.scheduleEnabled && config.scheduleMode === 'daily_time' ? (
                    <div
                      className="wizard-option-body"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      <div className="row" style={{ gap: 8 }}>
                        <label
                          htmlFor="wizard-daily-time"
                          className="muted"
                          style={{ fontSize: 11.5, flexShrink: 0 }}
                        >
                          Sync at
                        </label>
                        <input
                          id="wizard-daily-time"
                          type="time"
                          className="input"
                          style={{ padding: '4px 8px', fontSize: 12, width: 112 }}
                          value={dailyTimeDraft}
                          onChange={(e) => {
                            const v = e.target.value;
                            dailyTimeDirtyRef.current = true;
                            setDailyTimeDraft(v);
                            if (isValidDailyTime(v)) {
                              void saveConfigPatch({ dailyTime: v });
                            }
                          }}
                          onBlur={() => {
                            if (!isValidDailyTime(dailyTimeDraft)) {
                              dailyTimeDirtyRef.current = false;
                              setDailyTimeDraft(config.dailyTime);
                            }
                          }}
                        />
                      </div>
                      <span className="muted" style={{ fontSize: 10.5 }}>
                        If your computer is asleep, it catches up once when you open your browser.
                      </span>
                    </div>
                  ) : (
                    <span className="wizard-option-sub">
                      Syncs once a day at a specific clock time.
                    </span>
                  )}
                </div>

                <div
                  className={`wizard-option${!config.scheduleEnabled ? ' selected' : ''}`}
                  onClick={() => void saveConfigPatch({ scheduleEnabled: false })}
                >
                  <div
                    role="radio"
                    aria-checked={!config.scheduleEnabled}
                    tabIndex={0}
                    className="wizard-option-head"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void saveConfigPatch({ scheduleEnabled: false });
                      }
                    }}
                  >
                    <div className="row" style={{ gap: 6 }}>
                      <span className="radio-dot" aria-hidden="true" />
                      <strong>Manual only</strong>
                    </div>
                  </div>
                  <span className="wizard-option-sub">
                    Only sync when you click Sync Now.
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* STEP 3: SCAN & CHOOSE COURSES */}
          {wizardStep === 3 && (
            <div className="col" style={{ gap: 8 }}>
              <div className="col" style={{ gap: 2 }}>
                <h2 className="wizard-title">3. Scan &amp; choose courses</h2>
                <p className="wizard-desc">
                  Scans your enrolled UCL Moodle modules first (0 downloads), so only your chosen courses sync.
                </p>
              </div>

              {config.discoveredCourses.length === 0 ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ width: '100%' }}
                  disabled={busy || !isOnline}
                  onClick={() => void handleScanCourses()}
                >
                  Scan My Courses
                </button>
              ) : (
                <div className="col" style={{ gap: 6 }} aria-label="Course selection">
                  <div className="row-between">
                    <span className="muted tnum" style={{ fontSize: 11 }}>
                      {selectedCount} of {config.discoveredCourses.length} selected
                    </span>
                    <div className="row" style={{ gap: 2 }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: '2px 6px', fontSize: 11 }}
                        onClick={selectActiveDraftCourses}
                      >
                        Select active
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: '2px 6px', fontSize: 11 }}
                        onClick={clearDraftCourses}
                      >
                        Clear
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: '2px 6px', fontSize: 11 }}
                        disabled={busy || !isOnline}
                        onClick={() => void handleScanCourses()}
                      >
                        Rescan
                      </button>
                    </div>
                  </div>
                  <div className="onboarding-checklist" style={{ maxHeight: 195 }}>
                    {activeCreditCourses.length > 0 && (
                      <div className="col" style={{ gap: 0 }}>
                        <div className="onboarding-group-label">Active courses</div>
                        <ul className="onboarding-course-list">
                          {activeCreditCourses.map((c) => (
                            <li key={c.id}>
                              <label
                                className="onboarding-course-row"
                                title={`${c.primaryCode} — ${c.cleanTitle}`}
                              >
                                <input
                                  type="checkbox"
                                  checked={selectedCourseIds.has(c.id)}
                                  onChange={(e) => toggleDraftCourse(c.id, e.target.checked)}
                                />
                                <span className="truncate">
                                  <span className="mono" style={{ fontWeight: 500 }}>
                                    {c.primaryCode}
                                  </span>
                                  {c.cleanTitle && c.cleanTitle !== c.primaryCode ? (
                                    <span className="muted"> · {c.cleanTitle}</span>
                                  ) : null}
                                </span>
                              </label>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {secondaryCourses.length > 0 && (
                      <details
                        className="onboarding-secondary"
                        open={activeCreditCourses.length === 0}
                      >
                        <summary className="onboarding-group-label" style={{ cursor: 'pointer' }}>
                          Hubs &amp; past courses ({secondaryCourses.length})
                        </summary>
                        <ul className="onboarding-course-list">
                          {secondaryCourses.map((c) => (
                            <li key={c.id}>
                              <label
                                className="onboarding-course-row"
                                title={`${c.primaryCode} — ${c.cleanTitle}`}
                              >
                                <input
                                  type="checkbox"
                                  checked={selectedCourseIds.has(c.id)}
                                  onChange={(e) => toggleDraftCourse(c.id, e.target.checked)}
                                />
                                <span className="truncate" style={{ flex: 1, minWidth: 0 }}>
                                  <span className="mono" style={{ fontWeight: 500 }}>
                                    {c.primaryCode}
                                  </span>
                                  {c.cleanTitle && c.cleanTitle !== c.primaryCode ? (
                                    <span className="muted"> · {c.cleanTitle}</span>
                                  ) : null}
                                </span>
                                <span className="muted" style={{ fontSize: 10.5, flexShrink: 0 }}>
                                  {c.categoryType !== 'credit' ? 'Hub' : c.academicYear || 'Past'}
                                </span>
                              </label>
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* STEP 4: REVIEW & START */}
          {wizardStep === 4 && (
            <div className="col" style={{ gap: 8 }}>
              <div className="col" style={{ gap: 2 }}>
                <h2 className="wizard-title">4. Ready to start</h2>
                <p className="wizard-desc">
                  After this first sync, CourseSync runs quietly in the background — no need to check it daily.
                </p>
              </div>

              <div className="wizard-summary">
                <div className="wizard-summary-row">
                  <span className="wizard-summary-label">Save to</span>
                  <span className="wizard-summary-val truncate" title={destLabel}>
                    {destLabel}
                  </span>
                </div>
                <div className="wizard-summary-row">
                  <span className="wizard-summary-label">Schedule</span>
                  <span className="wizard-summary-val">{describeScheduleSummary(config)}</span>
                </div>
                <div className="wizard-summary-row">
                  <span className="wizard-summary-label">Courses</span>
                  <span className="wizard-summary-val">
                    {selectedCount} selected (
                    {selectedCourses
                      .slice(0, 3)
                      .map((c) => c.primaryCode)
                      .join(', ')}
                    {selectedCount > 3 ? ` +${selectedCount - 3}` : ''})
                  </span>
                </div>
              </div>

              <span className="muted" style={{ fontSize: 11 }}>
                Organizes into 6 clean folders · One PDF per lecture · Videos &amp; audio auto-skipped
              </span>
            </div>
          )}

          {currentGateMessage && (
            <div className="wizard-gate-hint" role="status">
              {currentGateMessage}
            </div>
          )}

          <div className="wizard-footer">
            {wizardStep > 1 ? (
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => void goToWizardStep((wizardStep - 1) as OnboardingStep)}
              >
                Back
              </button>
            ) : (
              <span />
            )}

            {wizardStep < 4 ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy || !canAdvanceWizard}
                onClick={() => void goToWizardStep((wizardStep + 1) as OnboardingStep)}
              >
                Next
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy || !isOnline || !step1Ready || !step2Ready || !step3Ready}
                onClick={() => void handleSyncSelected()}
              >
                Start First Sync ({selectedCount})
              </button>
            )}
          </div>
        </section>
      ) : (
        /* Everyday Primary Action (after first-time setup is confirmed, or while running) */
        <div className="row">
          {isRunning ? (
            <button
              type="button"
              className="btn btn-danger"
              style={{ flex: 1 }}
              onClick={() => void handleCancel()}
            >
              Cancel Sync
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              style={{ flex: 1 }}
              disabled={busy || !isOnline || hasNoSelectedCourses}
              onClick={() => void handleSync()}
            >
              Sync Now
            </button>
          )}
        </div>
      )}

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

      {/* Quiet Day-0 Line (only after onboarding confirmed, before first completion) */}
      {hydrated &&
        !isRunning &&
        !showSetupWizard &&
        !hasNoSelectedCourses &&
        !isAuthError &&
        progress.status === 'idle' &&
        progress.lastSuccessAt === null && (
          <div className="col muted" style={{ gap: 2, fontSize: 12 }}>
            <span>
              {!config.scheduleEnabled
                ? 'Automatic sync is off.'
                : config.scheduleMode === 'once_daily'
                  ? 'Syncs once a day when you open your browser after 5:00 AM, then stops for the day.'
                  : config.scheduleMode === 'interval'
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
      {!isRunning && !showSetupWizard && courseRows.length > 0 ? (
        <div className="col" style={{ gap: 5 }}>
          <div className="row-between">
            <span style={{ fontSize: 12, fontWeight: 500 }}>Synced courses</span>
            <span className="muted tnum" style={{ fontSize: 11.5 }}>
              {totalNew > 0 ? `${totalNew} new file${totalNew === 1 ? '' : 's'}` : 'Up to date'}
            </span>
          </div>
          <ul className="course-summary-list">
            {courseRows.map((c) => {
              const fileRefs = normalizeCourseFileRefs(c);
              const expandable = c.newFilesCount > 0 && fileRefs.length > 0;
              const isExpanded = expandable && expandedCourseId === c.courseId;
              const labelTitle =
                c.courseTitle && c.courseTitle !== c.courseCode
                  ? `${c.courseCode} — ${c.courseTitle}`
                  : c.courseCode;
              const visibleFiles = fileRefs.slice(0, MAX_EXPANDED_FILES);
              const overflowCount = Math.max(fileRefs.length, c.newFilesCount) - visibleFiles.length;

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
                      {visibleFiles.map((fileRef) => (
                        <li key={fileRef.path}>
                          <button
                            type="button"
                            className="course-subfile-btn"
                            title={fileActionTooltip(fileRef.path)}
                            onClick={() => void handleOpenFile(fileRef)}
                          >
                            <span className="truncate">{basenameOf(fileRef.path)}</span>
                          </button>
                        </li>
                      ))}
                      {overflowCount > 0 && (
                        <li className="muted course-sublist-more">+{overflowCount} more</li>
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

      {!showSetupWizard && (
        <footer className="muted popup-footer-bar tnum">
          {progress.lastSuccessAt ? `Last: ${formatTime(progress.lastSuccessAt)} · ` : ''}
          Next:{' '}
          {hasNoSelectedCourses
            ? 'Paused (no courses)'
            : !config.scheduleEnabled
              ? 'Off'
              : config.scheduleMode === 'once_daily' && nextScheduledAt
                ? `${formatTime(nextScheduledAt)} (once/day)`
                : formatTime(nextScheduledAt)}
        </footer>
      )}
    </main>
  );
};
