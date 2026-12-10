import {
  ALLY_MAX_RETRY_SYNCS,
  COURSE_CATALOG_TTL_MS,
  INITIAL_PROGRESS,
  STREAM_STALL_TIMEOUT_MS,
  resolveFetch,
} from '../shared/constants';
import {
  appendSyncLog,
  getAllJournalEntries,
  getIndexHash,
  getJournalByCourse,
  getJournalEntry,
  hasCandidateCopy,
  putIndexHash,
  putJournalEntry,
  recordCandidateCopy,
} from '../shared/db';
import type {
  CourseCategoryType,
  CoursePreference,
  DiscoveredCourse,
  DiscoveredItem,
  SyncConfig,
  SyncJournalEntry,
  SyncProgressState,
} from '../shared/types';
import type { StorageAdapter, StreamSource } from '../storage/adapter';
import {
  DriveAuthExpiredError,
  DriveQuotaExceededError,
} from '../storage/googleDriveAdapter';
import {
  hasMatchingNativePdf,
  isAllyConvertibleExtension,
  mergeAllyContexts,
  refreshAllyCourseContext,
  requestAllyTaggedPdfUrl,
  resolveAllyContentHash,
} from './allyClient';
import { discoverEnrolledCourses } from './courseDiscovery';
import { parseCourse } from './courseParser';
import { clampRelativePath, splitFilenameExt } from './filenameResolver';
import {
  buildCourseRootFolder,
  disambiguateCollisionPath,
  isLargeMediaSkipped,
  organizeItemPath,
} from './fileOrganizer';
import {
  buildCourseIndexMarkdown,
  buildMasterIndexAndManifest,
} from './indexGenerator';
import { MoodleAjaxClient, extractSesskey } from './moodleAjax';
import { RateLimiter } from './rateLimiter';
import {
  SyncAuthError,
  SyncNetworkError,
  preflightMoodleSession,
} from './sessionDetector';
import {
  type CancellableStreamSource,
  detectInPlaceRevision,
  openValidatedDownloadStream,
  probeResourceMetadata,
} from './streamPipeline';

export interface SyncEngineDeps {
  config: SyncConfig;
  adapter: StorageAdapter;
  fetchImpl?: typeof fetch;
  rateLimiter?: RateLimiter;
  onProgress?: (progress: SyncProgressState) => void;
  onCoursesDiscovered?: (courses: DiscoveredCourse[]) => Promise<void>;
  /**
   * Receives ONLY field-level patches for courses the engine changed during this run (never the whole
   * map), so user toggles made while a sync is running are not clobbered. Receivers must shallow-merge
   * each patch into the LATEST stored preference for that courseId.
   */
  onCoursePreferencesUpdated?: (changedPrefs: Record<number, Partial<CoursePreference>>) => Promise<void>;
}

export interface RunSyncOptions {
  mode: 'sync' | 'scan';
  courseIds?: number[];
  forceVerify?: boolean;
  forceRebuildIndex?: boolean;
  signal?: AbortSignal;
}

function shouldProbeCachedEntry(
  entry: SyncJournalEntry,
  windowSetting: SyncConfig['revisionCheckWindow'],
  forceVerify: boolean
): boolean {
  if (forceVerify) return true;
  if (windowSetting === 'manual_only') return false;
  if (windowSetting === 'all_active') return true;
  // Rolling 30-day window
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  return Date.now() - entry.syncedAt <= thirtyDaysMs;
}

function isFatalBatchError(err: unknown, signal?: AbortSignal): boolean {
  return (
    err instanceof SyncAuthError ||
    err instanceof DriveQuotaExceededError ||
    err instanceof DriveAuthExpiredError ||
    Boolean(signal?.aborted) ||
    (err instanceof DOMException && err.name === 'AbortError')
  );
}

function directoryOfPath(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx > 0 ? relPath.slice(0, idx) : '';
}

function deriveAllyPdfPathFromOriginal(
  originalRelativePath: string,
  allyAlwaysKeepCopy: boolean,
  maxRelativePathLength: number,
  maxSegmentLength: number
): string | null {
  const dir = directoryOfPath(originalRelativePath);
  const base = dir ? originalRelativePath.slice(dir.length + 1) : originalRelativePath;
  const { stem, ext } = splitFilenameExt(base);
  if (!isAllyConvertibleExtension(ext)) return null;
  const pdfName = allyAlwaysKeepCopy ? `${stem}_Ally.pdf` : `${stem}.pdf`;
  // Keep an already-organized directory intact when room remains for the Ally PDF filename,
  // so legacy/pre-update folders are never split into a newly-truncated sibling directory.
  if (dir && dir.length + 1 + 12 <= maxRelativePathLength) {
    const fileBudget = Math.min(maxSegmentLength, maxRelativePathLength - dir.length - 1);
    const fittedPdf = clampRelativePath(pdfName, fileBudget, maxSegmentLength);
    return `${dir}/${fittedPdf}`;
  }
  return clampRelativePath(dir ? `${dir}/${pdfName}` : pdfName, maxRelativePathLength, maxSegmentLength);
}

const CANDIDATE_TEMPLATE_BUFFER_CAP = 5 * 1024 * 1024;

function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('Aborted', 'AbortError');
}

/**
 * Reads one chunk, racing the read against a stall timer and the AbortSignal so a server that stops
 * sending bytes (without closing the connection) can never hang a sync forever. On stall/abort the
 * reader is cancelled so the underlying response body is released.
 */
async function readChunkWithStallTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = STREAM_STALL_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal?.aborted) {
    void reader.cancel().catch(() => {});
    throw abortReason(signal);
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  try {
    const racers: Array<Promise<ReadableStreamReadResult<Uint8Array>>> = [reader.read()];
    if (timeoutMs > 0) {
      racers.push(
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // Reject BEFORE cancelling: cancel() synchronously settles the pending read as `done`,
            // which would otherwise win the race and look like a clean (truncated) EOF.
            reject(new SyncNetworkError(`Download stream stalled for ${Math.round(timeoutMs / 1000)}s`));
            void reader.cancel().catch(() => {});
          }, timeoutMs);
        })
      );
    }
    if (signal) {
      racers.push(
        new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(abortReason(signal));
            void reader.cancel().catch(() => {});
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      );
    }
    return await Promise.race(racers);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
  }
}

/** Best-effort release of an unconsumed (or partially consumed) download body. Never throws. */
async function cancelStreamSource(source: StreamSource | null | undefined): Promise<void> {
  if (!source) return;
  const withCancel = source as StreamSource & { cancel?: (reason?: unknown) => Promise<void> | void };
  try {
    if (typeof withCancel.cancel === 'function') {
      await withCancel.cancel();
      return;
    }
    await source.restStream?.cancel();
  } catch {
    // Already locked/closed/errored: nothing more we can release from here
  }
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return combined;
}

export type BufferedTemplateResult =
  | { kind: 'buffered'; bytes: Uint8Array }
  /** Cap exceeded mid-stream: `source` replays the already-read bytes followed by the unread remainder. */
  | { kind: 'overflow'; source: StreamSource };

/**
 * Buffers a small StreamSource (used strictly for tiny <= 5 MiB Homework blank templates when
 * creating an immutable Candidate Number clone in the same pass without double-fetching).
 * Enforces a hard byte cap, stall timeout & AbortSignal to guarantee zero OOM / hang risk on chunked
 * responses. If the cap is exceeded (e.g. Content-Length was the compressed size), nothing is lost:
 * the caller gets a replay StreamSource so the original can still be streamed to its destination.
 */
export async function bufferSmallStreamSource(
  source: StreamSource,
  maxBytes = CANDIDATE_TEMPLATE_BUFFER_CAP,
  signal?: AbortSignal,
  stallTimeoutMs = STREAM_STALL_TIMEOUT_MS
): Promise<BufferedTemplateResult> {
  const chunks: Uint8Array[] = [source.headerChunk];
  let total = source.headerChunk.byteLength;
  if (total > maxBytes) {
    return { kind: 'overflow', source };
  }
  if (!source.restStream) {
    return { kind: 'buffered', bytes: concatChunks(chunks, total) };
  }

  const reader = source.restStream.getReader();
  try {
    while (true) {
      const { done, value } = await readChunkWithStallTimeout(reader, stallTimeoutMs, signal);
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        chunks.push(value);
        if (total > maxBytes) {
          // Hand the still-open reader over to a continuation stream (reader lock stays held by it)
          const continuation = new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                while (true) {
                  const next = await readChunkWithStallTimeout(reader, stallTimeoutMs, signal);
                  if (next.done) {
                    controller.close();
                    reader.releaseLock();
                    return;
                  }
                  if (next.value && next.value.byteLength > 0) {
                    controller.enqueue(next.value);
                    return;
                  }
                }
              } catch (err) {
                controller.error(err);
                try {
                  reader.releaseLock();
                } catch {
                  // ignore
                }
              }
            },
            async cancel(reason) {
              try {
                await reader.cancel(reason);
              } finally {
                try {
                  reader.releaseLock();
                } catch {
                  // ignore
                }
              }
            },
          });
          const overflowSource: CancellableStreamSource = {
            headerChunk: concatChunks(chunks, total),
            restStream: continuation,
            expectedBytes: source.expectedBytes,
            mimeType: source.mimeType,
            cancel: async () => {
              await continuation.cancel().catch(() => {});
              await cancelStreamSource(source);
            },
          };
          return {
            kind: 'overflow',
            source: overflowSource,
          };
        }
      }
    }
    reader.releaseLock();
  } catch (err) {
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
    throw err;
  }
  return { kind: 'buffered', bytes: concatChunks(chunks, total) };
}

export class SyncEngine {
  private readonly fetchImpl: typeof fetch;
  private readonly rateLimiter: RateLimiter;
  public lastRunHadNetworkError = false;

  constructor(private readonly deps: SyncEngineDeps) {
    this.fetchImpl = resolveFetch(deps.fetchImpl);
    this.rateLimiter = deps.rateLimiter ?? new RateLimiter();
  }

  async discoverCoursesOnly(signal?: AbortSignal): Promise<DiscoveredCourse[]> {
    const preflight = await preflightMoodleSession(this.fetchImpl, signal);
    if (preflight.status === 'NEEDS_LOGIN') {
      throw new SyncAuthError('needs_login', preflight.url, preflight.detail ?? 'Login required');
    }
    if (preflight.status === 'NEEDS_ACTION') {
      throw new SyncAuthError(
        'needs_action',
        preflight.url,
        preflight.detail ?? 'Moodle needs you to complete an action (policy/MFA) in the browser'
      );
    }
    if (preflight.status === 'NEEDS_VERIFICATION') {
      throw new SyncAuthError(
        'needs_verification',
        preflight.url,
        preflight.detail ?? 'Cloudflare challenge detected'
      );
    }
    if (preflight.status === 'OFFLINE_OR_NETWORK_ERROR') {
      throw new SyncNetworkError(preflight.detail ?? 'Failed to reach UCL Moodle', preflight.httpStatus);
    }
    if (preflight.status !== 'OK' || !preflight.html) {
      throw new Error(preflight.detail ?? 'Failed to reach UCL Moodle');
    }

    const ajax = new MoodleAjaxClient({
      fetchImpl: this.fetchImpl,
      initialSesskey: extractSesskey(preflight.html),
    });
    const courses = await discoverEnrolledCourses(ajax, preflight.html, signal);
    await this.deps.onCoursesDiscovered?.(courses);
    return courses;
  }

  async run(options: RunSyncOptions): Promise<SyncProgressState> {
    const { config, adapter } = this.deps;
    const { mode, signal, forceVerify = false, forceRebuildIndex = false } = options;
    this.lastRunHadNetworkError = false;

    const progress: SyncProgressState = {
      ...INITIAL_PROGRESS,
      status: mode === 'scan' ? 'scanning' : 'running',
      mode,
      startedAt: Date.now(),
      recentFiles: [],
      scanPreview: mode === 'scan' ? [] : undefined,
    };

    const emit = () => this.deps.onProgress?.({ ...progress });
    emit();

    // 1. Check destination readiness (sync mode only)
    if (mode === 'sync') {
      const readyCheck = await adapter.checkReady();
      if (!readyCheck.ready) {
        progress.finishedAt = Date.now();
        progress.status =
          readyCheck.reason === 'PERMISSION_PROMPT'
            ? 'needs_folder_permission'
            : readyCheck.reason === 'NO_FOLDER'
              ? 'needs_folder_selection'
              : readyCheck.reason === 'NO_AUTH'
                ? 'needs_google_auth'
                : 'error';
        progress.errorMessage = readyCheck.detail ?? 'Destination not ready';
        emit();
        return progress;
      }
    }

    // 2. Deterministic Moodle session preflight (redirect: 'manual')
    progress.currentStep = 'Verifying UCL Moodle session...';
    emit();
    const preflight = await preflightMoodleSession(this.fetchImpl, signal);
    if (preflight.status === 'NEEDS_LOGIN') {
      throw new SyncAuthError('needs_login', preflight.url, preflight.detail ?? 'Login required');
    }
    if (preflight.status === 'NEEDS_ACTION') {
      throw new SyncAuthError(
        'needs_action',
        preflight.url,
        preflight.detail ?? 'Moodle needs you to complete an action (policy/MFA) in the browser'
      );
    }
    if (preflight.status === 'NEEDS_VERIFICATION') {
      throw new SyncAuthError(
        'needs_verification',
        preflight.url,
        preflight.detail ?? 'Verification challenge detected'
      );
    }
    if (preflight.status === 'OFFLINE_OR_NETWORK_ERROR') {
      this.lastRunHadNetworkError = true;
      throw new SyncNetworkError(
        preflight.detail ?? 'Network error connecting to UCL Moodle',
        preflight.httpStatus
      );
    }
    if (preflight.status !== 'OK' || !preflight.html) {
      throw new Error(preflight.detail ?? 'Network error connecting to UCL Moodle');
    }

    const ajax = new MoodleAjaxClient({
      fetchImpl: this.fetchImpl,
      initialSesskey: extractSesskey(preflight.html),
    });

    // 3. Discover enrolled courses if empty, forced, or stale (>24h, picks up new-term modules)
    progress.currentStep = 'Discovering enrolled courses...';
    emit();
    let catalog = config.discoveredCourses;
    const isCatalogStale =
      config.lastCourseDiscoveryAt !== null &&
      Date.now() - config.lastCourseDiscoveryAt > COURSE_CATALOG_TTL_MS;
    if (catalog.length === 0 || forceVerify || isCatalogStale) {
      try {
        catalog = await discoverEnrolledCourses(ajax, preflight.html, signal);
        await this.deps.onCoursesDiscovered?.(catalog);
      } catch (err) {
        if (isFatalBatchError(err, signal) || catalog.length === 0) throw err;
        // If periodic refresh failed transiently, continue cleanly with cached catalog
        if (err instanceof SyncNetworkError) this.lastRunHadNetworkError = true;
      }
    }

    // Compute stable root folders across ALL enabled courses FIRST so single-course sync or toggles
    // never shift ucl_strict `01_`/`02_` numbering or drop other courses from Master INDEX.md
    const allEnabledCourses = catalog.filter((c) => {
      const pref = config.coursePreferences[c.id];
      return pref ? pref.enabled : c.isInProgress;
    });

    // Only course entries the engine itself changes (e.g. newly assigned ucl_strict folder) are sent back,
    // so toggles/renames the user makes while this run is in progress are never clobbered by the
    // stale snapshot read at sync start.
    const updatedPrefs: Record<number, CoursePreference> = { ...config.coursePreferences };
    const changedPrefs: Record<number, Partial<CoursePreference>> = {};
    let creditIdx = 0;
    let supportIdx = 0;

    type CoursePlan = {
      course: DiscoveredCourse;
      rootFolder: string;
      effectiveCategory: CourseCategoryType;
    };

    const planCourse = (course: DiscoveredCourse): CoursePlan => {
      const pref = updatedPrefs[course.id];
      const effectiveCat: CourseCategoryType = pref?.categoryOverride ?? course.categoryType;
      const idx = effectiveCat === 'support' ? ++supportIdx : ++creditIdx;

      let rootFolder: string;
      if (pref?.customFolderName && pref.customFolderName.trim()) {
        // buildCourseRootFolder sanitizes the custom name (so 'A/B' can never nest folders)
        rootFolder = buildCourseRootFolder(
          course,
          config.namingPreset,
          effectiveCat === 'credit' ? idx : 0,
          effectiveCat === 'support' ? idx : 0,
          effectiveCat,
          pref.customFolderName
        );
      } else if (config.namingPreset === 'ucl_strict' && pref?.assignedFolderName) {
        rootFolder = pref.assignedFolderName;
      } else {
        rootFolder = buildCourseRootFolder(
          course,
          config.namingPreset,
          effectiveCat === 'credit' ? idx : 0,
          effectiveCat === 'support' ? idx : 0,
          effectiveCat,
          undefined
        );
        if (config.namingPreset === 'ucl_strict') {
          const nextPref: CoursePreference = {
            ...(pref ?? {}),
            courseId: course.id,
            enabled: pref ? pref.enabled : course.isInProgress,
            assignedFolderName: rootFolder,
          };
          updatedPrefs[course.id] = nextPref;
          // Patch only what the engine changed. `enabled` is included solely when no stored entry
          // existed, so a merged-into-nothing entry never ends up with `enabled: undefined`.
          changedPrefs[course.id] = pref
            ? { courseId: course.id, assignedFolderName: rootFolder }
            : { courseId: course.id, enabled: nextPref.enabled, assignedFolderName: rootFolder };
        }
      }
      return { course, rootFolder, effectiveCategory: effectiveCat };
    };

    const allActiveCoursePlans: CoursePlan[] = allEnabledCourses.map(planCourse);

    // Include explicitly requested courses (even if currently toggled off) when `options.courseIds` is provided.
    // They go through the exact same planCourse() logic (sanitized custom names + persisted assigned folder).
    const targetCoursePlans: CoursePlan[] =
      options.courseIds && options.courseIds.length > 0
        ? options.courseIds
            .map((cid) => {
              const existingPlan = allActiveCoursePlans.find((p) => p.course.id === cid);
              if (existingPlan) return existingPlan;
              const found = catalog.find((c) => c.id === cid);
              if (!found) return null;
              return planCourse(found);
            })
            .filter((p): p is CoursePlan => p !== null)
        : allActiveCoursePlans;

    if (Object.keys(changedPrefs).length > 0 && mode === 'sync') {
      await this.deps.onCoursePreferencesUpdated?.(changedPrefs);
    }

    if (targetCoursePlans.length === 0) {
      progress.status = 'up_to_date';
      progress.finishedAt = Date.now();
      progress.lastSuccessAt = progress.finishedAt;
      progress.currentStep = 'No active courses selected';
      emit();
      return progress;
    }

    if (mode === 'sync') {
      await adapter.beginBatch?.();
    }

    const writeIndexIfDirty = async (relativePath: string, content: string, inventoryHash: string) => {
      const prev = await getIndexHash(relativePath);
      if (!forceRebuildIndex && prev?.contentHash === inventoryHash) return;
      const w = await adapter.writeText(relativePath, content);
      await putIndexHash({
        path: relativePath,
        contentHash: inventoryHash,
        remoteId: w.remoteId,
        updatedAt: Date.now(),
      });
    };

    // INDEX.md / manifest failures are non-fatal (files are already synced): log, count, continue.
    const handleIndexWriteError = async (err: unknown, what: string, courseCode?: string) => {
      if (isFatalBatchError(err, signal)) throw err;
      if (err instanceof SyncNetworkError) this.lastRunHadNetworkError = true;
      progress.errorCount++;
      await appendSyncLog({
        timestamp: Date.now(),
        level: 'error',
        courseCode,
        message: `Failed writing ${what}`,
        detail: err instanceof Error ? err.message : String(err),
      });
      emit();
    };

    try {
      for (const { course, rootFolder, effectiveCategory } of targetCoursePlans) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

        progress.currentCourse = `${course.primaryCode} — ${course.cleanTitle}`;
        progress.currentStep = `Scanning ${course.primaryCode}...`;
        emit();

        let parsed;
        try {
          parsed = await parseCourse({
            courseId: course.id,
            includeAssignmentFeedback: config.includeAssignmentFeedback,
            ajax,
            rateLimiter: this.rateLimiter,
            fetchImpl: this.fetchImpl,
            signal,
          });
        } catch (err) {
          if (isFatalBatchError(err, signal)) throw err;
          if (err instanceof SyncNetworkError) this.lastRunHadNetworkError = true;
          progress.errorCount++;
          await appendSyncLog({
            timestamp: Date.now(),
            level: 'error',
            courseCode: course.primaryCode,
            message: `Failed scanning course ${course.primaryCode}`,
            detail: err instanceof Error ? err.message : String(err),
          });
          emit();
          continue;
        }

        let allyCtx = parsed.allyContext;
        progress.totalItems += parsed.items.length;
        emit();

        // Preload ALL already-synced paths in this course so newly added same-named items NEVER overwrite cached files
        const courseUsedPaths = new Map<string, { sha256: string | null; key: string }>();
        const existingCourseEntries = await getJournalByCourse(course.id);
        for (const entry of existingCourseEntries) {
          if (entry.relativePath) {
            courseUsedPaths.set(entry.relativePath.toLowerCase(), {
              sha256: entry.sha256,
              key: entry.resourceKey,
            });
          }
          if (entry.allyRelativePath) {
            courseUsedPaths.set(entry.allyRelativePath.toLowerCase(), {
              sha256: entry.allySha256,
              key: `${entry.resourceKey}:ally`,
            });
          }
        }

        // Group items by sectionNumber for strict 2-Phase Per-Section Pipeline
        const bySection = new Map<number, DiscoveredItem[]>();
        for (const item of parsed.items) {
          const list = bySection.get(item.sectionNumber) ?? [];
          list.push(item);
          bySection.set(item.sectionNumber, list);
        }

        const sortedSectionNums = Array.from(bySection.keys()).sort((a, b) => a - b);

        for (const secNum of sortedSectionNums) {
          const sectionItems = bySection.get(secNum) ?? [];
          // Track native PDFs scoped strictly by directoryPath so subfolder PDFs don't suppress root slides
          const nativePdfsByDir = new Map<string, string[]>();
          const recordNativePdf = (relPath: string, filename: string) => {
            const dir = directoryOfPath(relPath).toLowerCase();
            const list = nativePdfsByDir.get(dir) ?? [];
            list.push(filename);
            nativePdfsByDir.set(dir, list);
          };
          const allyCandidates: Array<{
            item: DiscoveredItem;
            entry: SyncJournalEntry;
            allyPdfRelativePath: string;
          }> = [];

          // --- PHASE A: Resolve & Sync Originals First ---
          for (const item of sectionItems) {
            if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

            progress.currentStep = `${course.primaryCode}: ${item.activityName.slice(0, 48)}`;
            emit();

            if (item.isLocked) {
              progress.skippedCount++;
              progress.completedItems++;
              progress.scanPreview?.push({
                courseCode: course.primaryCode,
                courseTitle: course.cleanTitle,
                sectionTitle: item.sectionTitle,
                filename: item.activityName,
                relativePath: '',
                kind: item.kind,
                status: 'locked',
                willGenerateAllyPdf: false,
              });
              continue;
            }

            const existing = await getJournalEntry(item.resourceKey);
            let needsDownload = !existing || !existing.originalSynced;
            let isRevision = false;
            let probedFilename: string | null = existing?.finalFilename ?? null;
            let probedContentLength: number | null = existing?.httpContentLength ?? null;

            // Check in-place revision ONLY when explicitly configured (default is pure Append-Only `manual_only`)
            if (existing && existing.originalSynced) {
              const checkWindow = shouldProbeCachedEntry(existing, config.revisionCheckWindow, forceVerify);
              if (checkWindow) {
                try {
                  const probe = await this.rateLimiter.schedule(
                    () => probeResourceMetadata(item.url, this.fetchImpl, signal, existing.finalFilename),
                    signal
                  );
                  if (probe.status === 'external_redirect') {
                    progress.skippedCount++;
                    progress.completedItems++;
                    continue;
                  }
                  if (probe.status === 'ok') {
                    probedFilename = probe.resolvedFilename ?? probedFilename;
                    probedContentLength = probe.httpContentLength;
                    if (detectInPlaceRevision(existing, probe)) {
                      needsDownload = true;
                      isRevision = true;
                    } else {
                      await putJournalEntry({ ...existing, lastCheckedAt: Date.now() });
                    }
                  }
                } catch (err) {
                  if (isFatalBatchError(err, signal)) throw err;
                  if (err instanceof SyncNetworkError) this.lastRunHadNetworkError = true;
                  progress.errorCount++;
                  await appendSyncLog({
                    timestamp: Date.now(),
                    level: 'warn',
                    courseCode: course.primaryCode,
                    message: `Skipped revision check for ${existing.finalFilename}`,
                    detail: err instanceof Error ? err.message : String(err),
                  });
                }
              }

              // Check destination existence only when Force Verify is explicitly requested (skip for legacy_import)
              if (!needsDownload && forceVerify && existing.source !== 'legacy_import' && existing.relativePath) {
                try {
                  const existsAtDest = await adapter.fileExists(existing.relativePath, existing.remoteId);
                  if (!existsAtDest) needsDownload = true;
                } catch (err) {
                  if (isFatalBatchError(err, signal)) throw err;
                  if (err instanceof SyncNetworkError) this.lastRunHadNetworkError = true;
                }
              }
            }

            if (!needsDownload && existing) {
              const { ext } = splitFilenameExt(existing.finalFilename);
              if (ext.toLowerCase() === '.pdf') {
                recordNativePdf(existing.relativePath, existing.finalFilename);
              }
              if (existing.relativePath) {
                courseUsedPaths.set(existing.relativePath.toLowerCase(), {
                  sha256: existing.sha256,
                  key: existing.resourceKey,
                });
              }

              // Queue Ally retry OR backfill if user enabled Ally / allyAlwaysKeepCopy after initial download
              const eligibleForAllyRetryOrBackfill =
                existing.allyPdfStatus === 'pending_retry' ||
                existing.allyPdfStatus === 'not_applicable' ||
                (config.allyAlwaysKeepCopy && existing.allyPdfStatus === 'skipped_native_pdf');
              if (
                config.allyEnabled &&
                isAllyConvertibleExtension(ext) &&
                eligibleForAllyRetryOrBackfill &&
                existing.allyRetryCount < ALLY_MAX_RETRY_SYNCS &&
                existing.relativePath
              ) {
                const allyPath = deriveAllyPdfPathFromOriginal(
                  existing.relativePath,
                  config.allyAlwaysKeepCopy,
                  adapter.maxRelativePathLength,
                  adapter.maxSegmentLength
                );
                if (allyPath) {
                  allyCandidates.push({
                    item,
                    entry: existing,
                    allyPdfRelativePath: allyPath,
                  });
                }
              }

              progress.skippedCount++;
              progress.completedItems++;
              progress.scanPreview?.push({
                courseCode: course.primaryCode,
                courseTitle: course.cleanTitle,
                sectionTitle: item.sectionTitle,
                filename: existing.finalFilename,
                relativePath: existing.relativePath,
                kind: item.kind,
                status: existing.allyPdfStatus === 'pending_retry' ? 'ally_pending' : 'exists',
                willGenerateAllyPdf: existing.allyPdfStatus === 'pending_retry',
              });
              emit();
              continue;
            }

            // Scan Preview mode: probe metadata without downloading body
            if (mode === 'scan') {
              try {
                const probe = await this.rateLimiter.schedule(
                  () => probeResourceMetadata(item.url, this.fetchImpl, signal, item.activityName),
                  signal
                );
                progress.completedItems++;
                if (probe.status !== 'ok' || !probe.resolvedFilename) {
                  progress.skippedCount++;
                  emit();
                  continue;
                }
                const skipMedia = isLargeMediaSkipped(
                  probe.resolvedFilename,
                  probe.httpContentLength,
                  config.skipLargeMedia,
                  config.maxMediaSizeBytes
                );
                const org = organizeItemPath({
                  course,
                  courseRootFolder: rootFolder,
                  item,
                  resolvedFilename: probe.resolvedFilename,
                  preset: config.namingPreset,
                  candidateNumber: config.candidateNumber,
                  allyAlwaysKeepCopy: config.allyAlwaysKeepCopy,
                  maxRelativePathLength: adapter.maxRelativePathLength,
                  maxSegmentLength: adapter.maxSegmentLength,
                  effectiveCategory,
                });
                const { ext } = splitFilenameExt(probe.resolvedFilename);
                if (ext.toLowerCase() === '.pdf') {
                  recordNativePdf(org.relativePath, probe.resolvedFilename);
                }
                progress.scanPreview?.push({
                  courseCode: course.primaryCode,
                  courseTitle: course.cleanTitle,
                  sectionTitle: item.sectionTitle,
                  filename: probe.resolvedFilename,
                  relativePath: org.relativePath,
                  kind: item.kind,
                  status: skipMedia ? 'skipped_media' : isRevision ? 'modified' : 'new',
                  willGenerateAllyPdf: !skipMedia && config.allyEnabled && isAllyConvertibleExtension(ext),
                });
              } catch (err) {
                if (isFatalBatchError(err, signal)) throw err;
                if (err instanceof SyncNetworkError) this.lastRunHadNetworkError = true;
                progress.errorCount++;
                progress.completedItems++;
              }
              emit();
              continue;
            }

            // Live Sync mode: check large media before downloading if already known
            if (
              probedFilename &&
              isLargeMediaSkipped(
                probedFilename,
                probedContentLength,
                config.skipLargeMedia,
                config.maxMediaSizeBytes
              )
            ) {
              progress.skippedCount++;
              progress.completedItems++;
              await appendSyncLog({
                timestamp: Date.now(),
                level: 'info',
                courseCode: course.primaryCode,
                message: `Skipped large media (${probedFilename}) exceeding size limit`,
              });
              emit();
              continue;
            }

            // Open single-pass validated streaming download.
            // `pendingSource` tracks a response body that has not been fully consumed yet; the finally
            // below cancels it on ANY early throw/continue so the connection is never leaked.
            let pendingSource: StreamSource | null = null;
            try {
              const opened = await this.rateLimiter.schedule(
                () =>
                  openValidatedDownloadStream({
                    url: item.url,
                    fallbackFilename: item.activityName,
                    fetchImpl: this.fetchImpl,
                    signal,
                  }),
                signal
              );

              if ('skipped' in opened) {
                progress.skippedCount++;
                progress.completedItems++;
                await appendSyncLog({
                  timestamp: Date.now(),
                  level: opened.skipped === 'invalid_header' ? 'warn' : 'info',
                  courseCode: course.primaryCode,
                  message: `Skipped ${item.activityName}: ${opened.reason}`,
                });
                emit();
                continue;
              }
              pendingSource = opened.source;

              // Guard against large media whose Content-Length wasn't probed beforehand
              if (
                isLargeMediaSkipped(
                  opened.resolvedFilename,
                  opened.httpContentLength,
                  config.skipLargeMedia,
                  config.maxMediaSizeBytes
                )
              ) {
                await cancelStreamSource(opened.source);
                pendingSource = null;
                progress.skippedCount++;
                progress.completedItems++;
                await appendSyncLog({
                  timestamp: Date.now(),
                  level: 'info',
                  courseCode: course.primaryCode,
                  message: `Skipped large media (${opened.resolvedFilename}) exceeding size limit`,
                });
                emit();
                continue;
              }

              const org = organizeItemPath({
                course,
                courseRootFolder: rootFolder,
                item,
                resolvedFilename: opened.resolvedFilename,
                preset: config.namingPreset,
                candidateNumber: config.candidateNumber,
                allyAlwaysKeepCopy: config.allyAlwaysKeepCopy,
                maxRelativePathLength: adapter.maxRelativePathLength,
                maxSegmentLength: adapter.maxSegmentLength,
                effectiveCategory,
              });

              let targetPath = org.relativePath;
              let collision = courseUsedPaths.get(targetPath.toLowerCase());
              if (collision && collision.key !== item.resourceKey) {
                let disambigIdx = 2;
                let candidateTag = item.rid ? `rid${item.rid}` : `v${disambigIdx}`;
                targetPath = disambiguateCollisionPath(
                  org.relativePath,
                  candidateTag,
                  adapter.maxRelativePathLength,
                  adapter.maxSegmentLength
                );
                while (
                  courseUsedPaths.has(targetPath.toLowerCase()) &&
                  courseUsedPaths.get(targetPath.toLowerCase())?.key !== item.resourceKey &&
                  disambigIdx < 50
                ) {
                  disambigIdx++;
                  candidateTag = `v${disambigIdx}`;
                  targetPath = disambiguateCollisionPath(
                    org.relativePath,
                    candidateTag,
                    adapter.maxRelativePathLength,
                    adapter.maxSegmentLength
                  );
                }
              }

              const needCandidateCopy =
                Boolean(org.candidateCopyRelativePath) &&
                !(await hasCandidateCopy(org.candidateCopyRelativePath!));

              // Buffer tiny homework blank templates (<= 5 MiB) so the Candidate copy needs no second fetch.
              // `expectedBytes` is the decoded size (undefined when Content-Encoding is set, because
              // Content-Length would then be the compressed size); when it is unknown we still attempt a
              // bounded buffer and fall back to plain streaming if the cap is exceeded mid-stream.
              let writeRes;
              let templateBytesForCandidate: Uint8Array | null = null;
              let candidateSkipReason: string | null = null;
              const knownDecodedBytes = opened.source.expectedBytes;
              if (needCandidateCopy && knownDecodedBytes !== undefined && knownDecodedBytes > CANDIDATE_TEMPLATE_BUFFER_CAP) {
                candidateSkipReason = `template is ${knownDecodedBytes} B (> ${CANDIDATE_TEMPLATE_BUFFER_CAP} B buffer cap)`;
              }
              if (needCandidateCopy && candidateSkipReason === null) {
                const buffered = await bufferSmallStreamSource(
                  opened.source,
                  CANDIDATE_TEMPLATE_BUFFER_CAP,
                  signal
                );
                if (buffered.kind === 'buffered') {
                  templateBytesForCandidate = buffered.bytes;
                  pendingSource = null;
                  writeRes = await adapter.writeStream(
                    targetPath,
                    {
                      headerChunk: templateBytesForCandidate,
                      restStream: null,
                      expectedBytes: templateBytesForCandidate.byteLength,
                      mimeType: opened.source.mimeType,
                    },
                    signal
                  );
                } else {
                  candidateSkipReason = `template exceeded ${CANDIDATE_TEMPLATE_BUFFER_CAP} B buffer cap while streaming`;
                  pendingSource = buffered.source;
                  writeRes = await adapter.writeStream(targetPath, buffered.source, signal);
                  pendingSource = null;
                }
              } else {
                writeRes = await adapter.writeStream(targetPath, opened.source, signal);
                pendingSource = null;
              }

              courseUsedPaths.set(targetPath.toLowerCase(), {
                sha256: writeRes.sha256,
                key: item.resourceKey,
              });

              const { ext } = splitFilenameExt(opened.resolvedFilename);
              if (ext.toLowerCase() === '.pdf') {
                recordNativePdf(targetPath, opened.resolvedFilename);
              }

              // Persist the journal entry IMMEDIATELY after the original is written so a later
              // Candidate-copy failure can never orphan the original (and force a re-download).
              const convertible = isAllyConvertibleExtension(ext);
              const newEntry: SyncJournalEntry = {
                resourceKey: item.resourceKey,
                rid: item.rid,
                courseId: course.id,
                s3ObjectKey: opened.s3ObjectKey,
                etag: opened.etag,
                lastModified: opened.lastModified,
                httpContentLength: opened.httpContentLength,
                finalFilename: opened.resolvedFilename,
                relativePath: targetPath,
                sha256: writeRes.sha256,
                bytesWritten: writeRes.bytesWritten,
                originalSynced: true,
                allyPdfStatus: convertible && config.allyEnabled ? 'pending_retry' : 'not_applicable',
                allyRetryCount: 0,
                allyRelativePath: null,
                allySha256: null,
                syncedAt: Date.now(),
                lastCheckedAt: Date.now(),
                remoteId: writeRes.remoteId,
                source: 'live',
              };
              await putJournalEntry(newEntry);

              // Create-once Candidate Number anonymous submission copy (NEVER overwrites!). Best-effort:
              // failures are logged & counted but never undo the already-journaled original.
              if (org.candidateCopyRelativePath && templateBytesForCandidate) {
                try {
                  const candRes = await adapter.createIfNotExistsStream(
                    org.candidateCopyRelativePath,
                    {
                      headerChunk: templateBytesForCandidate,
                      restStream: null,
                      expectedBytes: templateBytesForCandidate.byteLength,
                      mimeType: opened.source.mimeType,
                    },
                    signal
                  );
                  await recordCandidateCopy({
                    relativePath: org.candidateCopyRelativePath,
                    sourceResourceKey: item.resourceKey,
                    candidateNumber: config.candidateNumber.trim(),
                    createdAt: Date.now(),
                  });
                  if (!candRes.skippedExisting) {
                    progress.recentFiles = [
                      {
                        path: org.candidateCopyRelativePath,
                        bytes: candRes.bytesWritten,
                        kind: 'candidate_copy' as const,
                        timestamp: Date.now(),
                      },
                      ...progress.recentFiles,
                    ].slice(0, 10);
                  }
                } catch (candErr) {
                  if (isFatalBatchError(candErr, signal)) throw candErr;
                  if (candErr instanceof SyncNetworkError) this.lastRunHadNetworkError = true;
                  progress.errorCount++;
                  await appendSyncLog({
                    timestamp: Date.now(),
                    level: 'warn',
                    courseCode: course.primaryCode,
                    message: `Failed creating Candidate copy ${org.candidateCopyRelativePath} (original ${targetPath} was synced)`,
                    detail: candErr instanceof Error ? candErr.message : String(candErr),
                  });
                }
              } else if (org.candidateCopyRelativePath && candidateSkipReason) {
                await appendSyncLog({
                  timestamp: Date.now(),
                  level: 'warn',
                  courseCode: course.primaryCode,
                  message: `Skipped Candidate copy ${org.candidateCopyRelativePath}: ${candidateSkipReason}`,
                });
              } else if (isRevision && org.candidateCopyRelativePath) {
                await appendSyncLog({
                  timestamp: Date.now(),
                  level: 'info',
                  courseCode: course.primaryCode,
                  message: `Upstream template updated; preserved existing ${org.candidateCopyRelativePath} untouched`,
                });
              }

              if (convertible && config.allyEnabled) {
                const allyPath = deriveAllyPdfPathFromOriginal(
                  targetPath,
                  config.allyAlwaysKeepCopy,
                  adapter.maxRelativePathLength,
                  adapter.maxSegmentLength
                );
                if (allyPath) {
                  allyCandidates.push({
                    item,
                    entry: newEntry,
                    allyPdfRelativePath: allyPath,
                  });
                }
              }

              if (isRevision) progress.updatedFilesCount++;
              else progress.newFilesCount++;
              progress.bytesDownloaded += writeRes.bytesWritten;
              progress.recentFiles = [
                {
                  path: targetPath,
                  bytes: writeRes.bytesWritten,
                  kind: 'original' as const,
                  timestamp: Date.now(),
                },
                ...progress.recentFiles,
              ].slice(0, 10);
              progress.completedItems++;
              emit();
            } catch (err) {
              if (isFatalBatchError(err, signal)) throw err;
              if (err instanceof SyncNetworkError) this.lastRunHadNetworkError = true;
              progress.errorCount++;
              progress.completedItems++;
              await appendSyncLog({
                timestamp: Date.now(),
                level: 'error',
                courseCode: course.primaryCode,
                message: `Failed syncing ${item.activityName}`,
                detail: err instanceof Error ? err.message : String(err),
              });
              emit();
            } finally {
              if (pendingSource) await cancelStreamSource(pendingSource);
            }
          }

          // --- PHASE B: Blackboard Ally Tagged PDFs (strictly after all directory native PDFs are known) ---
          if (mode === 'sync' && config.allyEnabled && allyCandidates.length > 0) {
            for (const cand of allyCandidates) {
              if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

              let pendingAllySource: StreamSource | null = null;
              try {
                const dirKey = directoryOfPath(cand.entry.relativePath).toLowerCase();
                const dirNativePdfs = nativePdfsByDir.get(dirKey) ?? [];
                if (
                  !config.allyAlwaysKeepCopy &&
                  hasMatchingNativePdf(cand.entry.finalFilename, dirNativePdfs)
                ) {
                  await putJournalEntry({
                    ...cand.entry,
                    allyPdfStatus: 'skipped_native_pdf',
                  });
                  continue;
                }

                const contentHash = resolveAllyContentHash(allyCtx, {
                  rid: cand.item.rid,
                  url: cand.item.url,
                  domHash: cand.item.allyContentHash,
                });

                if (!contentHash) {
                  const nextRetry = cand.entry.allyRetryCount + 1;
                  await putJournalEntry({
                    ...cand.entry,
                    allyPdfStatus: nextRetry >= ALLY_MAX_RETRY_SYNCS ? 'failed_permanent' : 'pending_retry',
                    allyRetryCount: nextRetry,
                  });
                  continue;
                }

                progress.currentStep = `${course.primaryCode}: Ally Tagged PDF for ${cand.entry.finalFilename}`;
                emit();

                const allyRes = await requestAllyTaggedPdfUrl({
                  ctx: allyCtx,
                  contentHash,
                  originalBytes: cand.entry.bytesWritten,
                  refreshCourseContext: async () => {
                    const refreshed = await refreshAllyCourseContext(course.id, this.fetchImpl, signal);
                    // Preserve folder/section/assign hash maps merged from subpages!
                    allyCtx = mergeAllyContexts(allyCtx, refreshed, { isRefresh: true });
                    return allyCtx;
                  },
                  fetchImpl: this.fetchImpl,
                  signal,
                });

                if (!allyRes.ok) {
                  const nextRetry = cand.entry.allyRetryCount + 1;
                  const finalStatus =
                    allyRes.status === 'pending_retry' && nextRetry >= ALLY_MAX_RETRY_SYNCS
                      ? 'failed_permanent'
                      : allyRes.status;
                  await putJournalEntry({
                    ...cand.entry,
                    allyPdfStatus: finalStatus,
                    allyRetryCount: nextRetry,
                  });
                  await appendSyncLog({
                    timestamp: Date.now(),
                    level: 'warn',
                    courseCode: course.primaryCode,
                    message: `Ally PDF ${finalStatus} for ${cand.entry.finalFilename}: ${allyRes.reason}`,
                  });
                  continue;
                }

                // Stream validated %PDF- from Ally S3 URL
                const pdfName = cand.allyPdfRelativePath.split('/').pop() ?? 'slides.pdf';
                const pdfStream = await openValidatedDownloadStream({
                  url: allyRes.pdfDownloadUrl,
                  credentials: 'omit',
                  forceFilename: pdfName,
                  fetchImpl: this.fetchImpl,
                  signal,
                });

                if ('skipped' in pdfStream) {
                  const nextRetry = cand.entry.allyRetryCount + 1;
                  await putJournalEntry({
                    ...cand.entry,
                    allyPdfStatus: nextRetry >= ALLY_MAX_RETRY_SYNCS ? 'failed_permanent' : 'pending_retry',
                    allyRetryCount: nextRetry,
                  });
                  continue;
                }
                pendingAllySource = pdfStream.source;

                // Never let an Ally PDF overwrite a different file (e.g. a lecturer's native
                // `Week1_questions.pdf`, which hasMatchingNativePdf deliberately does not treat as a
                // duplicate, or a native PDF from another section mapping to the same directory).
                const allyOwnerKey = `${cand.entry.resourceKey}:ally`;
                const isTakenByOther = (p: string) => {
                  const owner = courseUsedPaths.get(p.toLowerCase());
                  return Boolean(owner && owner.key !== allyOwnerKey);
                };
                let allyTargetPath = cand.allyPdfRelativePath;
                if (isTakenByOther(allyTargetPath)) {
                  let n = 1;
                  do {
                    allyTargetPath = disambiguateCollisionPath(
                      cand.allyPdfRelativePath,
                      n === 1 ? 'Ally' : `Ally${n}`,
                      adapter.maxRelativePathLength,
                      adapter.maxSegmentLength
                    );
                    n++;
                  } while (isTakenByOther(allyTargetPath) && n < 50);
                  if (isTakenByOther(allyTargetPath)) {
                    throw new Error(`No free path for Ally PDF derived from ${cand.entry.relativePath}`);
                  }
                }

                const pdfWrite = await adapter.writeStream(allyTargetPath, pdfStream.source, signal);
                pendingAllySource = null;
                courseUsedPaths.set(allyTargetPath.toLowerCase(), {
                  sha256: pdfWrite.sha256,
                  key: allyOwnerKey,
                });
                await putJournalEntry({
                  ...cand.entry,
                  allyPdfStatus: 'synced',
                  allyRelativePath: allyTargetPath,
                  allySha256: pdfWrite.sha256,
                });

                progress.allyPdfsCount++;
                progress.bytesDownloaded += pdfWrite.bytesWritten;
                progress.recentFiles = [
                  {
                    path: allyTargetPath,
                    bytes: pdfWrite.bytesWritten,
                    kind: 'ally_pdf' as const,
                    timestamp: Date.now(),
                  },
                  ...progress.recentFiles,
                ].slice(0, 10);
                emit();
              } catch (err) {
                if (isFatalBatchError(err, signal)) throw err;
                if (err instanceof SyncNetworkError) this.lastRunHadNetworkError = true;
                const nextRetry = cand.entry.allyRetryCount + 1;
                await putJournalEntry({
                  ...cand.entry,
                  allyPdfStatus: nextRetry >= ALLY_MAX_RETRY_SYNCS ? 'failed_permanent' : 'pending_retry',
                  allyRetryCount: nextRetry,
                });
                await appendSyncLog({
                  timestamp: Date.now(),
                  level: 'warn',
                  courseCode: course.primaryCode,
                  message: `Ally PDF failed for ${cand.entry.finalFilename} (will retry on next sync)`,
                  detail: err instanceof Error ? err.message : String(err),
                });
              } finally {
                if (pendingAllySource) await cancelStreamSource(pendingAllySource);
              }
            }
          }
        }

        // Dirty-hash-gated per-course INDEX.md (when enabled or UCL Strict preset active)
        if (mode === 'sync' && (config.generateIndexMd || config.namingPreset === 'ucl_strict')) {
          try {
            const courseEntries = await getJournalByCourse(course.id);
            const idxDoc = buildCourseIndexMarkdown(course, rootFolder, courseEntries);
            await writeIndexIfDirty(idxDoc.relativePath, idxDoc.content, idxDoc.inventoryHash);
          } catch (err) {
            await handleIndexWriteError(err, `INDEX.md for ${course.primaryCode}`, course.primaryCode);
          }
        }
      }

      // Dirty-hash-gated Master INDEX.md & SHA-256 Manifest across ALL active courses
      if (mode === 'sync' && (config.generateIndexMd || config.namingPreset === 'ucl_strict')) {
        let master: ReturnType<typeof buildMasterIndexAndManifest> | null = null;
        try {
          const allEntries = await getAllJournalEntries();
          master = buildMasterIndexAndManifest(allActiveCoursePlans, allEntries);
        } catch (err) {
          await handleIndexWriteError(err, 'Master INDEX.md / manifest');
        }
        if (master) {
          const { masterIndex, masterManifest } = master;
          try {
            await writeIndexIfDirty(masterIndex.relativePath, masterIndex.content, masterIndex.inventoryHash);
          } catch (err) {
            await handleIndexWriteError(err, masterIndex.relativePath);
          }
          try {
            await writeIndexIfDirty(
              masterManifest.relativePath,
              masterManifest.content,
              masterManifest.inventoryHash
            );
          } catch (err) {
            await handleIndexWriteError(err, masterManifest.relativePath);
          }
        }
      }

      progress.status = progress.errorCount > 0 ? 'partial_error' : 'up_to_date';
      progress.currentCourse = null;
      progress.currentStep =
        mode === 'scan'
          ? 'Scan preview complete'
          : progress.errorCount > 0
            ? `Sync finished with ${progress.errorCount} error(s)`
            : 'Sync complete';
      progress.finishedAt = Date.now();
      if (mode === 'sync' && progress.errorCount === 0) {
        progress.lastSuccessAt = progress.finishedAt;
      }

      await appendSyncLog({
        timestamp: Date.now(),
        level: progress.errorCount > 0 ? 'warn' : 'success',
        message:
          mode === 'scan'
            ? `Scan complete: ${progress.scanPreview?.filter((i) => i.status === 'new' || i.status === 'modified').length ?? 0} new/updated items found`
            : `Sync complete: ${progress.newFilesCount} new, ${progress.updatedFilesCount} updated, ${progress.allyPdfsCount} Ally PDFs${progress.errorCount > 0 ? `, ${progress.errorCount} errors` : ''}`,
      });
      emit();
      return progress;
    } finally {
      if (mode === 'sync') {
        await adapter.endBatch?.();
      }
    }
  }
}
