import { DEFAULT_CONFIG } from './constants';
import type { CoursePreference, FileFormatMode, SyncConfig } from './types';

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
 * are ignored (they never wipe a stored value; use `null` for "auto"), and `sectionFolderNames`
 * is merged per section so pinning one week never drops the others.
 */
export function mergeCoursePreference(base: CoursePreference, update: Partial<CoursePreference>): CoursePreference {
  const next: CoursePreference = { ...base };
  for (const [k, v] of Object.entries(update) as Array<[keyof CoursePreference, unknown]>) {
    if (v === undefined || k === 'courseId') continue;
    if (k === 'sectionFolderNames') {
      if (v === null || typeof v !== 'object') continue;
      const merged: Record<number, string> = { ...(base.sectionFolderNames ?? {}) };
      for (const [sec, name] of Object.entries(v as Record<string, string | undefined>)) {
        if (name !== undefined) merged[Number(sec)] = name;
      }
      next.sectionFolderNames = merged;
      continue;
    }
    (next as unknown as Record<string, unknown>)[k] = v;
  }
  next.courseId = base.courseId;
  return next;
}

/**
 * Builds a complete schema-v2 config from whatever is stored.
 *
 * - Nothing stored (new install): v2 defaults (`smart_hierarchy`, `pdf_unified`, filename normalization on).
 * - Schema v1 (existing user): the folder layout is preserved (`namingPreset` unchanged, filename
 *   normalization off) so already-synced folders never change shape; the PPT/PDF mode is derived from
 *   the old Ally flags.
 */
export function migrateConfig(saved: Partial<SyncConfig> | null | undefined): SyncConfig {
  if (!saved) return { ...DEFAULT_CONFIG };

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
      : DEFAULT_CONFIG.fileFormatMode;

  return {
    ...DEFAULT_CONFIG,
    ...base,
    fileFormatMode,
    ...allyFlagsForFormatMode(fileFormatMode),
    schemaVersion: 2,
  };
}
