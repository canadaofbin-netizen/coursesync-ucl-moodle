import {
  BUILTIN_GOOGLE_CONFIG_DEFAULTS,
  DEFAULT_AUTO_COOLDOWN_HOURS,
  DEFAULT_CONFIG,
  GOOGLE_MANAGED_CONFIG_KEYS,
} from './constants';
import type {
  CoursePreference,
  CoursePreferencePatch,
  DiscoveredCourse,
  FileFormatMode,
  GoogleManagedConfigKey,
  ScheduleMode,
  SyncConfig,
} from './types';

/** Ally flags implied by a file format mode. */
export function allyFlagsForFormatMode(
  mode: FileFormatMode
): Pick<SyncConfig, 'allyEnabled' | 'allyAlwaysKeepCopy'> {
  return mode === 'keep_both'
    ? { allyEnabled: true, allyAlwaysKeepCopy: true }
    : { allyEnabled: true, allyAlwaysKeepCopy: false };
}

const FORMAT_MODES: readonly FileFormatMode[] = ['pdf_unified', 'keep_both'];

export function isFileFormatMode(value: unknown): value is FileFormatMode {
  return typeof value === 'string' && (FORMAT_MODES as readonly string[]).includes(value);
}

/**
 * Resolves the format mode a config patch implies and returns the fields to write so the stored
 * `fileFormatMode`, `allyEnabled` and `allyAlwaysKeepCopy` never contradict each other.
 * Legacy `'originals_only'` or `allyEnabled: false` maps to `'keep_both'` so original files are kept.
 */
export function resolveFormatPatch(
  current: Pick<SyncConfig, 'fileFormatMode' | 'allyEnabled' | 'allyAlwaysKeepCopy'>,
  patch: Partial<SyncConfig>
): Pick<SyncConfig, 'fileFormatMode' | 'allyEnabled' | 'allyAlwaysKeepCopy'> {
  let mode: FileFormatMode;
  const rawMode = (patch as { fileFormatMode?: unknown }).fileFormatMode;
  if (isFileFormatMode(rawMode)) {
    mode = rawMode;
  } else if (rawMode === 'originals_only') {
    mode = 'keep_both';
  } else if (patch.allyEnabled !== undefined || patch.allyAlwaysKeepCopy !== undefined) {
    const allyEnabled = patch.allyEnabled ?? current.allyEnabled;
    const keepCopy = patch.allyAlwaysKeepCopy ?? current.allyAlwaysKeepCopy;
    mode = !allyEnabled || keepCopy ? 'keep_both' : 'pdf_unified';
  } else {
    mode = isFileFormatMode(current.fileFormatMode)
      ? current.fileFormatMode
      : DEFAULT_CONFIG.fileFormatMode;
  }
  return { fileFormatMode: mode, ...allyFlagsForFormatMode(mode) };
}

/**
 * Shared course-enabled resolver across Popup, Options, Service Worker, and SyncEngine.
 * - Explicit boolean `pref.enabled` always wins.
 * - On an unconfirmed fresh install (`!courseSelectionConfirmed` with zero stored course prefs),
 *   Support Hubs (`categoryType !== 'credit'`) default to `false` so only active credit modules sync.
 * - Once course setup exists (`courseSelectionConfirmed` or existing preferences), Auto follows `course.isInProgress`.
 */
export function isCourseEnabledByConfig(
  course: DiscoveredCourse,
  config: Pick<SyncConfig, 'coursePreferences' | 'courseSelectionConfirmed'>
): boolean {
  const pref = config.coursePreferences?.[course.id];
  if (typeof pref?.enabled === 'boolean') return pref.enabled;
  const hasAnyEnabledPrefs = Boolean(
    config.coursePreferences &&
      Object.values(config.coursePreferences).some((p) => typeof p?.enabled === 'boolean')
  );
  if (!config.courseSelectionConfirmed && !hasAnyEnabledPrefs) {
    return course.isInProgress && course.categoryType === 'credit';
  }
  return course.isInProgress;
}

/**
 * Merges one course-preference update into its stored entry. Keys explicitly set to `undefined`
 * are ignored (they never wipe a stored value; use `null` for "auto"), `enabled: null` clears a
 * manual override back to Auto, and `sectionFolderNames` is merged per section so pinning one week
 * never drops the others.
 */
export function mergeCoursePreference(
  base: CoursePreference,
  update: CoursePreferencePatch
): CoursePreference {
  const next: CoursePreference = {
    courseId: base.courseId,
    ...(typeof base.enabled === 'boolean' ? { enabled: base.enabled } : {}),
    ...(base.pinnedSmartRoot !== undefined ? { pinnedSmartRoot: base.pinnedSmartRoot } : {}),
    ...(base.academicYearOverride !== undefined
      ? { academicYearOverride: base.academicYearOverride }
      : {}),
    ...(base.sectionFolderNames !== undefined
      ? { sectionFolderNames: { ...base.sectionFolderNames } }
      : {}),
  };
  let invalidatedSmartRoot = false;
  for (const [k, v] of Object.entries(update) as Array<[keyof CoursePreferencePatch, unknown]>) {
    if (v === undefined || k === 'courseId') continue;
    if (k === 'enabled') {
      if (v === null) {
        delete next.enabled;
      } else if (typeof v === 'boolean') {
        next.enabled = v;
      }
      continue;
    }
    if (k === 'sectionFolderNames') {
      if (v === null || typeof v !== 'object') continue;
      const merged: Record<string, string> = { ...(base.sectionFolderNames ?? {}) };
      for (const [sec, name] of Object.entries(v as Record<string, string | undefined>)) {
        if (name !== undefined) merged[sec] = name;
      }
      next.sectionFolderNames = merged;
      continue;
    }
    if (k === 'academicYearOverride') {
      const normalizedYear = (v as string | null) ?? null;
      if (normalizedYear !== (base.academicYearOverride ?? null)) {
        invalidatedSmartRoot = true;
      }
      next.academicYearOverride = normalizedYear;
      continue;
    }
    if (k === 'pinnedSmartRoot' && typeof v === 'string') {
      next.pinnedSmartRoot = v;
    }
  }
  if (invalidatedSmartRoot && update.pinnedSmartRoot === undefined) {
    delete next.pinnedSmartRoot;
  }
  return next;
}

/**
 * Applies updates to build-managed Google/Picker fields, storing ONLY genuine non-default user
 * overrides in `googleConfigOverrides` so extension updates & key rotations propagate automatically.
 */
export function applyGoogleConfigPatch(
  current: Pick<SyncConfig, 'googleConfigOverrides'>,
  patch: Partial<SyncConfig>,
  defaults: Pick<SyncConfig, GoogleManagedConfigKey> = DEFAULT_CONFIG
): Pick<SyncConfig, GoogleManagedConfigKey | 'googleConfigOverrides'> {
  const overrides: Partial<Record<GoogleManagedConfigKey, string>> = {
    ...(current.googleConfigOverrides ?? {}),
  };
  if (patch.googleConfigOverrides && typeof patch.googleConfigOverrides === 'object') {
    for (const key of GOOGLE_MANAGED_CONFIG_KEYS) {
      if (key in patch.googleConfigOverrides) {
        const raw = patch.googleConfigOverrides[key];
        const trimmed = typeof raw === 'string' ? raw.trim() : '';
        const def = (defaults[key] ?? '').trim();
        if (trimmed && trimmed !== def) overrides[key] = trimmed;
        else delete overrides[key];
      }
    }
  }
  for (const key of GOOGLE_MANAGED_CONFIG_KEYS) {
    if (key in patch && patch[key] !== undefined) {
      const trimmed = typeof patch[key] === 'string' ? patch[key].trim() : '';
      const def = (defaults[key] ?? '').trim();
      if (trimmed && trimmed !== def) overrides[key] = trimmed;
      else delete overrides[key];
    }
  }
  return {
    googleConfigOverrides: overrides,
    googleWebClientId: overrides.googleWebClientId ?? defaults.googleWebClientId,
    googlePickerBaseUrl: overrides.googlePickerBaseUrl ?? defaults.googlePickerBaseUrl,
    googleGcpProjectNumber: overrides.googleGcpProjectNumber ?? defaults.googleGcpProjectNumber,
    googlePickerApiKey: overrides.googlePickerApiKey ?? defaults.googlePickerApiKey,
  };
}

/**
 * Strips raw build-managed Google/Picker fields before writing config to `chrome.storage.local`
 * so default keys/URLs are never frozen into storage.
 */
export function stripManagedGoogleDefaultsForStorage(config: SyncConfig): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  for (const key of GOOGLE_MANAGED_CONFIG_KEYS) {
    delete out[key];
  }
  out.googleConfigOverrides = { ...(config.googleConfigOverrides ?? {}) };
  return out;
}

function resolveGoogleManagedFields(
  saved: Partial<SyncConfig>,
  defaults: Pick<SyncConfig, GoogleManagedConfigKey>
): Pick<SyncConfig, GoogleManagedConfigKey | 'googleConfigOverrides'> {
  const hasExplicitOverrides =
    saved.googleConfigOverrides !== undefined &&
    saved.googleConfigOverrides !== null &&
    typeof saved.googleConfigOverrides === 'object';

  const overrides: Partial<Record<GoogleManagedConfigKey, string>> = {};
  const resolved: Record<GoogleManagedConfigKey, string> = {
    googleWebClientId: defaults.googleWebClientId,
    googlePickerBaseUrl: defaults.googlePickerBaseUrl,
    googleGcpProjectNumber: defaults.googleGcpProjectNumber,
    googlePickerApiKey: defaults.googlePickerApiKey,
  };

  for (const key of GOOGLE_MANAGED_CONFIG_KEYS) {
    const buildDefault = (defaults[key] ?? '').trim();
    const ovMap = hasExplicitOverrides ? saved.googleConfigOverrides! : null;
    if (ovMap && key in ovMap) {
      const rawOv = ovMap[key];
      const trimmed = typeof rawOv === 'string' ? rawOv.trim() : '';
      if (trimmed && trimmed !== buildDefault) {
        overrides[key] = trimmed;
        resolved[key] = trimmed;
      } else {
        resolved[key] = buildDefault;
      }
      continue;
    }
    const raw = typeof saved[key] === 'string' ? saved[key].trim() : '';
    const isBuiltinOrEmpty =
      raw === '' ||
      raw === buildDefault ||
      BUILTIN_GOOGLE_CONFIG_DEFAULTS[key].includes(raw);
    if (!isBuiltinOrEmpty) {
      overrides[key] = raw;
      resolved[key] = raw;
    } else {
      resolved[key] = buildDefault;
    }
  }

  return {
    googleConfigOverrides: overrides,
    ...resolved,
  };
}

const LEGACY_CONFIG_KEYS = [
  'namingPreset',
  'generateIndexMd',
  'normalizeFilenames',
  'yearGrouping',
  'readingsLayout',
  'candidateNumber',
  'exportPagesAndBooks',
  'maxMediaSizeBytes',
  'skipLargeMedia',
] as const;

function sanitizeStoredCoursePreferences(
  rawPrefs: Record<number, CoursePreference> | undefined
): Record<number, CoursePreference> {
  if (!rawPrefs || typeof rawPrefs !== 'object') return {};
  const out: Record<number, CoursePreference> = {};
  for (const [rawId, pref] of Object.entries(rawPrefs)) {
    const courseId = Number(rawId);
    if (!Number.isFinite(courseId) || !pref || typeof pref !== 'object') continue;
    out[courseId] = mergeCoursePreference({ courseId }, pref);
  }
  return out;
}

/**
 * Builds a clean schema-v2 config from stored state, pruning retired legacy fields and preserving
 * custom interval/schedule settings across upgrades.
 */
export function migrateConfig(
  saved: Partial<SyncConfig> | null | undefined,
  defaults: SyncConfig = DEFAULT_CONFIG
): SyncConfig {
  if (!saved) return { ...defaults, googleConfigOverrides: {} };

  const cleanedSaved: Record<string, unknown> = { ...saved };
  for (const legacyKey of LEGACY_CONFIG_KEYS) {
    delete cleanedSaved[legacyKey];
  }

  const rawFormatMode = (saved as { fileFormatMode?: unknown }).fileFormatMode;
  const fileFormatMode: FileFormatMode = isFileFormatMode(rawFormatMode)
    ? rawFormatMode
    : rawFormatMode === 'originals_only' || saved.allyEnabled === false || saved.allyAlwaysKeepCopy === true
      ? 'keep_both'
      : defaults.fileFormatMode;

  const rawCooldown = Number(saved.autoCooldownHours);
  const hasCustomCooldown =
    Number.isFinite(rawCooldown) &&
    rawCooldown >= 1 &&
    rawCooldown <= 24 &&
    Math.round(rawCooldown) !== (defaults.autoCooldownHours || DEFAULT_AUTO_COOLDOWN_HOURS);
  const autoCooldownHours =
    Number.isFinite(rawCooldown) && rawCooldown >= 1 && rawCooldown <= 24
      ? Math.round(rawCooldown)
      : defaults.autoCooldownHours;

  const rawScheduleMode = saved.scheduleMode as string | undefined;
  const scheduleMode: ScheduleMode =
    rawScheduleMode === 'once_daily' ||
    rawScheduleMode === 'daily_time' ||
    rawScheduleMode === 'interval'
      ? rawScheduleMode
      : rawScheduleMode === 'auto'
        ? hasCustomCooldown
          ? 'interval'
          : 'once_daily'
        : typeof saved.dailyTime === 'string' &&
            saved.dailyTime.trim() !== '' &&
            saved.dailyTime !== defaults.dailyTime
          ? 'daily_time'
          : hasCustomCooldown
            ? 'interval'
            : defaults.scheduleMode;

  const rawStep = Number(saved.onboardingStep);
  const onboardingStep: 1 | 2 | 3 | 4 =
    rawStep === 2 || rawStep === 3 || rawStep === 4 ? rawStep : 1;

  const onboardingSelectedCourseIds = Array.isArray(saved.onboardingSelectedCourseIds)
    ? saved.onboardingSelectedCourseIds.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
    : undefined;

  const googleFields = resolveGoogleManagedFields(saved, defaults);

  const hasExistingCourseSetup =
    (Array.isArray(saved.discoveredCourses) && saved.discoveredCourses.length > 0) ||
    (saved.coursePreferences !== undefined &&
      saved.coursePreferences !== null &&
      typeof saved.coursePreferences === 'object' &&
      Object.keys(saved.coursePreferences).length > 0);
  const courseSelectionConfirmed =
    typeof saved.courseSelectionConfirmed === 'boolean'
      ? saved.courseSelectionConfirmed
      : hasExistingCourseSetup
        ? true
        : defaults.courseSelectionConfirmed;

  return {
    ...defaults,
    ...(cleanedSaved as Partial<SyncConfig>),
    ...googleFields,
    coursePreferences: sanitizeStoredCoursePreferences(saved.coursePreferences),
    courseSelectionConfirmed,
    onboardingStep,
    ...(onboardingSelectedCourseIds !== undefined && !courseSelectionConfirmed
      ? { onboardingSelectedCourseIds }
      : { onboardingSelectedCourseIds: undefined }),
    scheduleMode,
    autoCooldownHours,
    fileFormatMode,
    ...allyFlagsForFormatMode(fileFormatMode),
    schemaVersion: 2,
  };
}
