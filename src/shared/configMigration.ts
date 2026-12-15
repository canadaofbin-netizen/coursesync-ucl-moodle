import {
  BUILTIN_GOOGLE_CONFIG_DEFAULTS,
  DEFAULT_CONFIG,
  GOOGLE_MANAGED_CONFIG_KEYS,
} from './constants';
import type {
  CoursePreference,
  CoursePreferencePatch,
  FileFormatMode,
  GoogleManagedConfigKey,
  ScheduleMode,
  SyncConfig,
} from './types';

/** Ally flags implied by a file format mode (kept so older code paths & stored configs stay consistent). */
export function allyFlagsForFormatMode(mode: FileFormatMode): Pick<SyncConfig, 'allyEnabled' | 'allyAlwaysKeepCopy'> {
  switch (mode) {
    case 'keep_both':
      return { allyEnabled: true, allyAlwaysKeepCopy: true };
    case 'originals_only':
      return { allyEnabled: false, allyAlwaysKeepCopy: false };
    case 'pdf_unified':
    default:
      return { allyEnabled: true, allyAlwaysKeepCopy: false };
  }
}

function formatModeFromLegacyAlly(saved: Partial<SyncConfig>): FileFormatMode {
  if (saved.allyEnabled === false) return 'originals_only';
  if (saved.allyAlwaysKeepCopy === true) return 'keep_both';
  return 'pdf_unified';
}

const FORMAT_MODES: readonly FileFormatMode[] = ['pdf_unified', 'keep_both', 'originals_only'];

export function isFileFormatMode(value: unknown): value is FileFormatMode {
  return typeof value === 'string' && (FORMAT_MODES as readonly string[]).includes(value);
}

/**
 * Resolves the format mode a config patch implies and returns the fields to write so the stored
 * `fileFormatMode`, `allyEnabled` and `allyAlwaysKeepCopy` never contradict each other.
 * - valid `patch.fileFormatMode` wins (an invalid one is ignored);
 * - otherwise legacy `allyEnabled`/`allyAlwaysKeepCopy` in the patch are translated;
 * - otherwise the current mode is kept.
 */
export function resolveFormatPatch(
  current: Pick<SyncConfig, 'fileFormatMode' | 'allyEnabled' | 'allyAlwaysKeepCopy'>,
  patch: Partial<SyncConfig>
): Pick<SyncConfig, 'fileFormatMode' | 'allyEnabled' | 'allyAlwaysKeepCopy'> {
  let mode: FileFormatMode;
  if (isFileFormatMode(patch.fileFormatMode)) {
    mode = patch.fileFormatMode;
  } else if (patch.allyEnabled !== undefined || patch.allyAlwaysKeepCopy !== undefined) {
    const allyEnabled = patch.allyEnabled ?? current.allyEnabled;
    const keepCopy = patch.allyAlwaysKeepCopy ?? current.allyAlwaysKeepCopy;
    mode = !allyEnabled ? 'originals_only' : keepCopy ? 'keep_both' : 'pdf_unified';
  } else {
    mode = isFileFormatMode(current.fileFormatMode) ? current.fileFormatMode : DEFAULT_CONFIG.fileFormatMode;
  }
  return { fileFormatMode: mode, ...allyFlagsForFormatMode(mode) };
}

/**
 * Merges one course-preference update into its stored entry. Keys explicitly set to `undefined`
 * are ignored (they never wipe a stored value; use `null` for "auto"), `enabled: null` clears a
 * manual override back to Auto, and `sectionFolderNames` is merged per section so pinning one week
 * never drops the others.
 */
export function mergeCoursePreference(base: CoursePreference, update: CoursePreferencePatch): CoursePreference {
  const next: CoursePreference = { ...base };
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
    if (
      (k === 'categoryOverride' ||
        k === 'academicYearOverride' ||
        k === 'termOverride' ||
        k === 'customFolderName') &&
      v !== base[k]
    ) {
      invalidatedSmartRoot = true;
    }
    (next as unknown as Record<string, unknown>)[k] = v;
  }
  if (invalidatedSmartRoot && update.pinnedSmartRoot === undefined) {
    delete next.pinnedSmartRoot;
  }
  next.courseId = base.courseId;
  return next;
}

/**
 * Applies updates to build-managed Google/Picker fields, storing ONLY genuine non-default user
 * overrides in `googleConfigOverrides` so extension updates & key rotations propagate automatically.
 * Clearing an input to `""` (or matching the build default) removes the override and restores default.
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
 * so default keys/URLs are never frozen into storage; explicit user customizations stay in
 * `googleConfigOverrides`.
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
    // Legacy storage (v0.1.0 / pre-override v0.2.0) or unstripped `{ ...DEFAULT_CONFIG, googleX: custom }`:
    // ignore empty strings and shipped built-in defaults so updates & key rotations propagate immediately.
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

/**
 * Builds a complete schema-v2 config from whatever is stored.
 *
 * - Nothing stored (new install): v2 defaults (`smart_hierarchy`, `pdf_unified`, filename normalization on).
 * - Schema v1 (existing user): the folder layout is preserved (`namingPreset` unchanged, filename
 *   normalization off) so already-synced folders never change shape; the PPT/PDF mode is derived from
 *   the old Ally flags.
 * - Build-managed Google keys/URLs always resolve from `defaults` unless explicitly overridden.
 */
export function migrateConfig(
  saved: Partial<SyncConfig> | null | undefined,
  defaults: SyncConfig = DEFAULT_CONFIG
): SyncConfig {
  if (!saved) return { ...defaults, googleConfigOverrides: {} };

  const storedVersion = (saved as { schemaVersion?: number }).schemaVersion ?? 1;
  let base: Partial<SyncConfig> = { ...saved };

  if (storedVersion < 2) {
    base = {
      ...base,
      namingPreset: saved.namingPreset ?? 'clean_mirror',
      fileFormatMode: formatModeFromLegacyAlly(saved),
      normalizeFilenames: false,
      yearGrouping: 'academic_year',
      readingsLayout: 'by_week',
    };
  }

  const fileFormatMode: FileFormatMode =
    base.fileFormatMode && FORMAT_MODES.includes(base.fileFormatMode)
      ? base.fileFormatMode
      : defaults.fileFormatMode;

  const rawScheduleMode = base.scheduleMode as string | undefined;
  const scheduleMode: ScheduleMode =
    rawScheduleMode === 'once_daily' ||
    rawScheduleMode === 'daily_time' ||
    rawScheduleMode === 'interval'
      ? rawScheduleMode
      : rawScheduleMode === 'auto'
        ? 'once_daily'
        : typeof saved.dailyTime === 'string' &&
            saved.dailyTime.trim() !== '' &&
            saved.dailyTime !== defaults.dailyTime
          ? 'daily_time'
          : defaults.scheduleMode;

  const rawStep = Number(base.onboardingStep);
  const onboardingStep: 1 | 2 | 3 | 4 =
    rawStep === 2 || rawStep === 3 || rawStep === 4 ? rawStep : 1;

  const rawCooldown = Number(base.autoCooldownHours);
  const autoCooldownHours =
    Number.isFinite(rawCooldown) && rawCooldown >= 1 && rawCooldown <= 24
      ? Math.round(rawCooldown)
      : defaults.autoCooldownHours;

  const googleFields = resolveGoogleManagedFields(saved, defaults);

  // Existing users upgrading from pre-v0.2.3 who already discovered or configured courses stay
  // confirmed so scheduled syncs continue seamlessly; fresh installs start unconfirmed.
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
    ...base,
    ...googleFields,
    courseSelectionConfirmed,
    onboardingStep,
    scheduleMode,
    autoCooldownHours,
    fileFormatMode,
    ...allyFlagsForFormatMode(fileFormatMode),
    schemaVersion: 2,
  };
}
