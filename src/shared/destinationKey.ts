import { sanitizePathSegment } from '../core/filenameResolver';
import type {
  CourseSyncSummary,
  PersistedDailySummary,
  SyncConfig,
  SyncProgressState,
  SyncedFileRef,
} from './types';

const MAX_SUMMARY_FILE_REFS = 30;

function sanitizeDownloadsRoot(rootSubfolder: string): string {
  const sanitized = sanitizePathSegment(rootSubfolder || 'UCL_Moodle_Sync', { maxLength: 35 });
  if (!sanitized || sanitized.startsWith('.')) return 'UCL_Moodle_Sync';
  return sanitized;
}

/**
 * Stable namespace key isolating per-destination sync journals, index hashes, and daily summaries:
 * - `downloads:<sanitizedSubfolder>`
 * - `fsaa:<token>` (or `fsaa:name:<folderName>` for pre-token configs, or `fsaa:unconfigured`)
 * - `drive:<folderId>` (or `drive:unconfigured`)
 */
export function computeDestinationKey(
  config: Pick<
    SyncConfig,
    'destinationMode' | 'downloadsSubfolder' | 'fsaaFolderName' | 'fsaaFolderToken' | 'googleDriveFolderId'
  >
): string {
  if (config.destinationMode === 'local_fsaa') {
    if (config.fsaaFolderToken && config.fsaaFolderToken.trim()) {
      return `fsaa:${config.fsaaFolderToken.trim()}`;
    }
    if (config.fsaaFolderName && config.fsaaFolderName.trim()) {
      return `fsaa:name:${config.fsaaFolderName.trim()}`;
    }
    return 'fsaa:unconfigured';
  }
  if (config.destinationMode === 'google_drive') {
    if (config.googleDriveFolderId && config.googleDriveFolderId.trim()) {
      return `drive:${config.googleDriveFolderId.trim()}`;
    }
    return 'drive:unconfigured';
  }
  return `downloads:${sanitizeDownloadsRoot(config.downloadsSubfolder)}`;
}

/** True when the active destination mode has a concrete target folder configured. */
export function isDestinationConfigured(
  config: Pick<
    SyncConfig,
    'destinationMode' | 'downloadsSubfolder' | 'fsaaFolderName' | 'googleDriveFolderId'
  >
): boolean {
  if (config.destinationMode === 'local_fsaa') {
    return Boolean(config.fsaaFolderName && config.fsaaFolderName.trim());
  }
  if (config.destinationMode === 'google_drive') {
    return Boolean(config.googleDriveFolderId && config.googleDriveFolderId.trim());
  }
  return Boolean(config.downloadsSubfolder && config.downloadsSubfolder.trim());
}

/** Appends `?authuser=<email>` to Google Drive web URLs so multi-account Chrome/Edge profiles open the right account. */
export function appendGoogleAuthUser(url: string, email: string | null | undefined): string {
  const trimmed = typeof email === 'string' ? email.trim() : '';
  if (!trimmed) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}authuser=${encodeURIComponent(trimmed)}`;
}

/** Normalizes a course summary's file list into deduplicated `{ path, remoteId }` refs. */
export function normalizeCourseFileRefs(summary: CourseSyncSummary): SyncedFileRef[] {
  const raw: SyncedFileRef[] =
    summary.fileRefs && summary.fileRefs.length > 0
      ? summary.fileRefs
      : (summary.files ?? []).map((path) => ({ path }));
  const seen = new Set<string>();
  const out: SyncedFileRef[] = [];
  for (const ref of raw) {
    if (!ref?.path) continue;
    const key = ref.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref.remoteId ? { path: ref.path, remoteId: ref.remoteId } : { path: ref.path });
    if (out.length >= MAX_SUMMARY_FILE_REFS) break;
  }
  return out;
}

function normalizeSummary(summary: CourseSyncSummary): CourseSyncSummary {
  const fileRefs = normalizeCourseFileRefs(summary);
  return {
    courseId: summary.courseId,
    courseCode: summary.courseCode,
    courseTitle: summary.courseTitle,
    newFilesCount: summary.newFilesCount,
    files: fileRefs.map((r) => r.path),
    fileRefs,
  };
}

/**
 * Merges a completed sync's summary into the persisted same-day summary for `(dayKey, destinationKey)`.
 * - Same academic day & destination: preserves already-synced files on 0-new re-syncs and accumulates new files.
 * - New academic day or different destination: starts fresh.
 */
export function mergeDailySummaries(
  existing: PersistedDailySummary | null,
  incoming: SyncProgressState,
  dayKey: string,
  destinationKey: string,
  nowMs = Date.now()
): PersistedDailySummary {
  const incomingCourses = (incoming.courseSummaries ?? []).map(normalizeSummary);
  const incomingRecent = (incoming.recentFiles ?? []).slice(0, 10);

  if (!existing || existing.dayKey !== dayKey || existing.destinationKey !== destinationKey) {
    return {
      dayKey,
      destinationKey,
      updatedAt: nowMs,
      lastSuccessAt: incoming.lastSuccessAt ?? null,
      newFilesCount: incoming.newFilesCount,
      updatedFilesCount: incoming.updatedFilesCount,
      allyPdfsCount: incoming.allyPdfsCount,
      courseSummaries: incomingCourses,
      recentFiles: incomingRecent,
    };
  }

  const byCourse = new Map<number, CourseSyncSummary>();
  for (const prev of existing.courseSummaries ?? []) {
    byCourse.set(prev.courseId, normalizeSummary(prev));
  }

  const allRemovedLower = new Set<string>();
  for (const inc of incoming.courseSummaries ?? []) {
    for (const rp of inc.removedFiles ?? []) {
      if (rp) allRemovedLower.add(rp.toLowerCase());
    }
  }

  let totalSubtractedFromExisting = 0;

  for (const incRaw of incoming.courseSummaries ?? []) {
    const inc = normalizeSummary(incRaw);
    const removedForCourse = new Set(
      (incRaw.removedFiles ?? []).filter(Boolean).map((p) => p.toLowerCase())
    );
    const prev = byCourse.get(inc.courseId);
    if (!prev) {
      byCourse.set(inc.courseId, inc);
      continue;
    }
    const rawPrevRefs = normalizeCourseFileRefs(prev);
    const prevRefs =
      removedForCourse.size > 0
        ? rawPrevRefs.filter((r) => !removedForCourse.has(r.path.toLowerCase()))
        : rawPrevRefs;
    const removedCount = rawPrevRefs.length - prevRefs.length;
    const adjustedPrevCount = Math.max(0, prev.newFilesCount - removedCount);
    const incRefs = normalizeCourseFileRefs(inc);
    if (inc.newFilesCount === 0 && incRefs.length === 0 && removedCount === 0) {
      byCourse.set(inc.courseId, {
        ...prev,
        courseCode: inc.courseCode || prev.courseCode,
        courseTitle: inc.courseTitle || prev.courseTitle,
      });
      continue;
    }

    const prevLower = new Set(prevRefs.map((r) => r.path.toLowerCase()));
    let overlappingCount = 0;
    const mergedRefs: SyncedFileRef[] = [];
    const seen = new Set<string>();
    // Newest files first so newly added items appear at the top of the Popup dropdown
    for (const ref of incRefs) {
      const lower = ref.path.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      if (prevLower.has(lower)) overlappingCount++;
      mergedRefs.push(ref);
    }
    for (const ref of prevRefs) {
      const lower = ref.path.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      mergedRefs.push(ref);
    }
    // Cap overlap deduction at `inc.newFilesCount` so `keep_both` (2 fileRefs per 1 item) never
    // inflates course counts above header totals or over-subtracts on same-day revisions.
    const overlapDeducted = Math.min(inc.newFilesCount, overlappingCount);
    const netAdded = Math.max(0, inc.newFilesCount - overlapDeducted);
    totalSubtractedFromExisting += removedCount + overlapDeducted;
    const cappedRefs = mergedRefs.slice(0, MAX_SUMMARY_FILE_REFS);
    byCourse.set(inc.courseId, {
      courseId: inc.courseId,
      courseCode: inc.courseCode || prev.courseCode,
      courseTitle: inc.courseTitle || prev.courseTitle,
      newFilesCount: adjustedPrevCount + netAdded,
      files: cappedRefs.map((r) => r.path),
      fileRefs: cappedRefs,
    });
  }

  // Merge recentFiles (newest first, deduped by path, dropping files removed/replaced this run)
  const mergedRecent: SyncProgressState['recentFiles'] = [];
  const seenRecent = new Set<string>();
  const keptExistingRecent = (existing.recentFiles ?? []).filter(
    (r) => r?.path && !allRemovedLower.has(r.path.toLowerCase())
  );
  for (const r of [...incomingRecent, ...keptExistingRecent]) {
    if (!r?.path) continue;
    const lower = r.path.toLowerCase();
    if (seenRecent.has(lower)) continue;
    seenRecent.add(lower);
    mergedRecent.push(r);
    if (mergedRecent.length >= 10) break;
  }

  const dropFromNew = Math.min(existing.newFilesCount, totalSubtractedFromExisting);
  const dropFromUpdated = Math.min(
    existing.updatedFilesCount,
    Math.max(0, totalSubtractedFromExisting - dropFromNew)
  );

  return {
    dayKey,
    destinationKey,
    updatedAt: nowMs,
    lastSuccessAt: incoming.lastSuccessAt ?? existing.lastSuccessAt,
    newFilesCount: existing.newFilesCount - dropFromNew + incoming.newFilesCount,
    updatedFilesCount: existing.updatedFilesCount - dropFromUpdated + incoming.updatedFilesCount,
    allyPdfsCount: existing.allyPdfsCount + incoming.allyPdfsCount,
    courseSummaries: Array.from(byCourse.values()),
    recentFiles: mergedRecent,
  };
}
