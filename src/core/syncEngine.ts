import {
  ALLY_MAX_FILE_BYTES,
  ALLY_MAX_RETRY_SYNCS,
  COURSE_CATALOG_TTL_MS,
  INITIAL_PROGRESS,
  STREAM_STALL_TIMEOUT_MS,
  resolveFetch,
} from '../shared/constants';
import { isCourseEnabledByConfig } from '../shared/configMigration';
import {
  appendSyncLog,
  deleteJournalEntry as dbDeleteJournalEntry,
  getJournalByCourse as dbGetJournalByCourse,
  getJournalEntry as dbGetJournalEntry,
  migrateJournalKey as dbMigrateJournalKey,
  migrateLegacyJournalToDestination,
  putJournalEntry as dbPutJournalEntry,
} from '../shared/db';
import { computeDestinationKey, isDestinationConfigured } from '../shared/destinationKey';
import type {
  AllyPdfStatus,
  CourseCategoryType,
  CoursePreference,
  DiscoveredCourse,
  DiscoveredItem,
  PdfUnificationState,
  SyncConfig,
  SyncJournalEntry,
  SyncProgressState,
  SyncedFileRef,
} from '../shared/types';
import {
  DownloadUserCanceledError,
  type ExistingFileProbe,
  type StorageAdapter,
  type StreamSource,
  isFsaaPermissionError,
  isLocalDiskFullError,
} from '../storage/adapter';
import {
  DriveAuthExpiredError,
  DriveQuotaExceededError,
} from '../storage/googleDriveAdapter';
import {
  type SameContentFile,
  hasMatchingNativePdf,
  isAllyConvertibleExtension,
  isSameContentPair,
  mergeAllyContexts,
  refreshAllyCourseContext,
  requestAllyTaggedPdfUrl,
  resolveAllyContentHash,
} from './allyClient';
import { discoverEnrolledCourses, reconcileEndedCoursePreferences } from './courseDiscovery';
import { normalizePluginfileRevision, parseCourse } from './courseParser';
import { appendCourseRootSuffix, clampCourseRootFolder, clampRelativePath, splitFilenameExt } from './filenameResolver';
import {
  type OrganizedFilePlan,
  detectMediaFromItemHint,
  disambiguateCollisionPath,
  isLargeMediaSkipped,
  organizeItemPath,
} from './fileOrganizer';
import { mustKeepOriginalFilename } from './filenameNormalizer';
import {
  buildSmartCourseRoot,
  buildSmartSectionFolderName,
  extractSmartWeekNumber,
  resolveAcademicYearFolder,
  resolveCourseTerm,
  resolveKnownAcademicYear,
  smartCourseSegmentMaxFor,
  termFolderName,
} from './smartHierarchy';
import { MoodleAjaxClient, extractSesskey } from './moodleAjax';
import { RateLimiter } from './rateLimiter';
import {
  BridgeTabDisconnectedError,
  SyncAuthError,
  SyncNetworkError,
  preflightMoodleSession,
} from './sessionDetector';
import {
  type CancellableStreamSource,
  IncrementalSha256,
  type OpenedDownloadStream,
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
  mode?: 'sync';
  courseIds?: number[];
  forceVerify?: boolean;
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

function isTransientSyncNetworkError(err: unknown): boolean {
  return err instanceof SyncNetworkError || err instanceof BridgeTabDisconnectedError;
}

function isFatalBatchError(err: unknown, signal?: AbortSignal): boolean {
  return (
    err instanceof SyncAuthError ||
    err instanceof DriveQuotaExceededError ||
    err instanceof DriveAuthExpiredError ||
    err instanceof DownloadUserCanceledError ||
    isLocalDiskFullError(err) ||
    isFsaaPermissionError(err) ||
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

/** Max size buffered in RAM to check SHA-256 content dedup before writing a duplicate file in the same folder. */
const DEDUP_BUFFER_CAP = 25 * 1024 * 1024;

function computeBytesSha256(bytes: Uint8Array): string {
  const hasher = new IncrementalSha256();
  hasher.update(bytes);
  return hasher.digestHex();
}

/** Error text safe for the user-visible log: drops URL query strings (presigned S3 signatures, tokens). */
function redactUrlQueries(message: string): string {
  return message.replace(/(https?:\/\/[^\s?#]+)[?#][^\s)]*/g, '$1');
}

function extOf(pathOrName: string): string {
  return splitFilenameExt(pathOrName.slice(pathOrName.lastIndexOf('/') + 1)).ext.toLowerCase();
}

/**
 * PDF unification applies to Ally-convertible lecture files only. Editable templates (blank / template /
 * starter / worksheet / form) and assessment brief templates keep their original format, because a PDF
 * cannot be filled in.
 */
function isPdfUnificationCandidate(resolvedFilename: string, activityName: string, org: OrganizedFilePlan): boolean {
  if (!isAllyConvertibleExtension(extOf(resolvedFilename))) return false;
  if (org.isHomeworkBlankTemplate) return false;
  return !mustKeepOriginalFilename(resolvedFilename, activityName);
}

/** Ally failure journal update; a temporary original whose PDF can no longer be obtained becomes permanent. */
function allyFailureEntry(entry: SyncJournalEntry, status: AllyPdfStatus, retryCount: number): SyncJournalEntry {
  return {
    ...entry,
    allyPdfStatus: status,
    allyRetryCount: retryCount,
    ...(entry.pdfUnification === 'pdf_pending' && status !== 'pending_retry'
      ? { pdfUnification: 'original_kept_permanent' as const }
      : {}),
  };
}

/** States whose stored copy the engine itself put there as a stand-in for a PDF (safe to replace). */
const OWNED_REPLACEABLE_STATES: ReadonlySet<PdfUnificationState> = new Set<PdfUnificationState>([
  'pdf_pending',
  'unified_by_ally_pdf',
  'original_kept_permanent',
  'replace_blocked',
]);

/** Unification states whose stored file(s) may be replaced once a lecturer PDF of the same content appears. */
const REPLACEABLE_BY_NATIVE_PDF: ReadonlySet<PdfUnificationState> = new Set<PdfUnificationState>([
  'pdf_pending',
  'unified_by_ally_pdf',
  'original_kept_permanent',
]);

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
  maxBytes = 5 * 1024 * 1024,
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
    const courses = await discoverEnrolledCourses(ajax, preflight.html, signal, {
      previousCatalog: this.deps.config.discoveredCourses,
    });
    await this.deps.onCoursesDiscovered?.(courses);
    return courses;
  }

  async run(options: RunSyncOptions = {}): Promise<SyncProgressState> {
    const { config, adapter } = this.deps;
    const { signal, forceVerify = false } = options;
    this.lastRunHadNetworkError = false;
    const destKey = computeDestinationKey(config);
    const getJournalEntry = (key: string) => dbGetJournalEntry(key, destKey);
    const putJournalEntry = (entry: SyncJournalEntry) => dbPutJournalEntry(entry, destKey);
    const deleteJournalEntry = (key: string) => dbDeleteJournalEntry(key, destKey);
    const migrateJournalKey = (oldKey: string, nextEntry: SyncJournalEntry) =>
      dbMigrateJournalKey(oldKey, nextEntry, destKey);
    const getJournalByCourse = (courseId: number) => dbGetJournalByCourse(courseId, destKey);

    // PDF unification: same content is kept as ONE PDF (lecturer PDF > Ally PDF > original as last resort)
    const unify = config.fileFormatMode === 'pdf_unified' && config.allyEnabled && !config.allyAlwaysKeepCopy;

    const progress: SyncProgressState = {
      ...INITIAL_PROGRESS,
      status: 'running',
      mode: 'sync',
      startedAt: Date.now(),
      recentFiles: [],
      courseSummaries: [],
      authUrl: null,
      errorMessage: null,
    };

    const emit = () => this.deps.onProgress?.({ ...progress });
    emit();

    // 1. Check destination readiness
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
    // Atomically namespace any pre-v0.2.5 unscoped journal entries under the active destination
    // so upgrading users experience zero re-downloads and future destination switches stay isolated.
    if (isDestinationConfigured(config)) {
      await migrateLegacyJournalToDestination(destKey).catch(() => 0);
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
    let effectivePrefs = config.coursePreferences;
    const isCatalogStale =
      config.lastCourseDiscoveryAt !== null &&
      Date.now() - config.lastCourseDiscoveryAt > COURSE_CATALOG_TTL_MS;
    if (catalog.length === 0 || forceVerify || isCatalogStale) {
      const previousCatalog = catalog;
      try {
        catalog = await discoverEnrolledCourses(ajax, preflight.html, signal, {
          previousCatalog,
        });
        effectivePrefs = reconcileEndedCoursePreferences(previousCatalog, catalog, effectivePrefs);
        await this.deps.onCoursesDiscovered?.(catalog);
      } catch (err) {
        if (isFatalBatchError(err, signal) || catalog.length === 0) throw err;
        // If periodic refresh failed transiently, continue cleanly with cached catalog
        if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
      }
    }

    const allEnabledCourses = catalog.filter((c) =>
      isCourseEnabledByConfig(c, {
        coursePreferences: effectivePrefs,
        courseSelectionConfirmed: config.courseSelectionConfirmed,
      })
    );

    const updatedPrefs: Record<number, CoursePreference> = { ...effectivePrefs };
    const changedPrefs: Record<number, Partial<CoursePreference>> = {};
    const planNowMs = Date.now();

    type CoursePlan = {
      course: DiscoveredCourse;
      rootFolder: string;
      /** Unpinned natural root folder (used to detect symmetric collisions across the full catalog). */
      naturalRootFolder: string;
      effectiveCategory: CourseCategoryType;
      isRootPinned: boolean;
      /** Priority on actual-root collisions: 2 = already-synced pinned root, 0 = unpinned. */
      pinPriority: 0 | 2;
      autoPinnedAcademicYear?: string;
    };

    const planCourse = (course: DiscoveredCourse, opts: { mutatePrefs?: boolean } = {}): CoursePlan => {
      const mutatePrefs = opts.mutatePrefs ?? true;
      const pref = updatedPrefs[course.id];
      const effectiveCat: CourseCategoryType = course.categoryType;

      let rootFolder: string;
      let isRootPinned = false;
      let pinPriority: 0 | 2 = 0;
      let autoPinnedAcademicYear: string | undefined;

      let effectivePref = pref;
      // If a credit course has neither a year in its title nor a Moodle startDate, pin the resolved
      // academic year on first sync so files uploaded after rollover never split — EXCEPT when the
      // course came from HTML fallback (which lacks startDate and must not lock in a guessed year).
      if (
        mutatePrefs &&
        effectiveCat === 'credit' &&
        !course.fromHtmlFallback &&
        !pref?.pinnedSmartRoot &&
        resolveKnownAcademicYear(course, pref) === null
      ) {
        const resolvedYear = resolveAcademicYearFolder(course, pref, planNowMs);
        const shortMatch = resolvedYear.match(/^20(\d{2})-(\d{2})$/);
        if (shortMatch) {
          autoPinnedAcademicYear = `${shortMatch[1]}/${shortMatch[2]}`;
          effectivePref = {
            ...(pref ?? {}),
            courseId: course.id,
            academicYearOverride: autoPinnedAcademicYear,
          };
          updatedPrefs[course.id] = effectivePref;
        }
      }
      const computedNatural = buildSmartCourseRoot({
        course,
        effectiveCategory: effectiveCat,
        pref: effectivePref,
        nowMs: planNowMs,
        maxCourseSegmentLength: smartCourseSegmentMaxFor(adapter.maxRelativePathLength),
      });
      const naturalRootFolder = clampCourseRootFolder(
        computedNatural,
        adapter.maxRelativePathLength,
        adapter.maxSegmentLength
      );
      if (pref?.pinnedSmartRoot && pref.pinnedSmartRoot.trim()) {
        rootFolder = clampCourseRootFolder(
          pref.pinnedSmartRoot.trim(),
          adapter.maxRelativePathLength,
          adapter.maxSegmentLength
        );
        isRootPinned = true;
        pinPriority = 2;
      } else {
        rootFolder = naturalRootFolder;
      }
      return {
        course,
        rootFolder,
        naturalRootFolder,
        effectiveCategory: effectiveCat,
        isRootPinned,
        pinPriority,
        autoPinnedAcademicYear,
      };
    };

    const allActiveCoursePlans: CoursePlan[] = allEnabledCourses.map((c) => planCourse(c, { mutatePrefs: true }));
    const activeById = new Map<number, CoursePlan>(allActiveCoursePlans.map((p) => [p.course.id, p]));

    // Include explicitly requested courses (even if currently toggled off) when `options.courseIds` is provided,
    // BEFORE collision disambiguation so they get the exact same collision-safe root folder.
    const extraRequestedPlans: CoursePlan[] = [];
    if (options.courseIds && options.courseIds.length > 0) {
      for (const cid of options.courseIds) {
        if (activeById.has(cid)) continue;
        const found = catalog.find((c) => c.id === cid);
        if (!found) continue;
        const p = planCourse(found, { mutatePrefs: true });
        extraRequestedPlans.push(p);
        activeById.set(cid, p);
      }
    }

    // Build non-mutating plans for ALL remaining courses in `catalog` (active + inactive) so collision
    // detection never flaps when a Term 1 course turns off and a Term 2 sibling turns on (or a past hub retires).
    const allCatalogPlans: CoursePlan[] = [...allActiveCoursePlans, ...extraRequestedPlans];
    for (const c of catalog) {
      if (activeById.has(c.id)) continue;
      allCatalogPlans.push(planCourse(c, { mutatePrefs: false }));
    }

    // Disambiguate colliding course roots using suffix-preserving clamping so 60-char course roots
    // never silently lose `(2026-27)` / `(Term 1)` / `(id)` suffixes.
    const usedRootsLower = new Set(allCatalogPlans.map((p) => p.rootFolder.toLowerCase()));
    const disambiguateGroup = (
      group: CoursePlan[],
      opts: { keepFirst: boolean; forcePinned: boolean }
    ) => {
      const sorted = [...group].sort((a, b) => {
        if (a.pinPriority !== b.pinPriority) return b.pinPriority - a.pinPriority;
        return a.course.id - b.course.id;
      });
      const distinctYears = new Set(
        sorted.map((p) => resolveKnownAcademicYear(p.course, updatedPrefs[p.course.id]) ?? '')
      );
      const distinctTerms = new Set(
        sorted.map((p) => resolveCourseTerm(p.course) ?? '')
      );
      const startIdx = opts.keepFirst ? 1 : 0;
      for (let i = startIdx; i < sorted.length; i++) {
        const plan = sorted[i];
        if (!opts.forcePinned && plan.isRootPinned) continue;
        const pref = updatedPrefs[plan.course.id];
        const yr = resolveKnownAcademicYear(plan.course, pref);
        const term = resolveCourseTerm(plan.course);
        const termLabel = term ? termFolderName(term) : null;
        const rootLower = plan.rootFolder.toLowerCase();
        const hasYr = yr ? rootLower.includes(yr.toLowerCase()) : false;
        const hasTerm = termLabel ? rootLower.includes(termLabel.toLowerCase()) : false;

        const rawSuffixes: Array<string | null> = [
          distinctTerms.size > 1 && termLabel && !hasTerm ? termLabel : null,
          distinctYears.size > 1 && yr && !hasYr ? yr : null,
          yr && termLabel && (!hasYr || !hasTerm) ? `${yr} ${termLabel}` : null,
          yr && !hasYr ? yr : null,
          termLabel && !hasTerm ? termLabel : null,
          String(plan.course.id),
        ];
        const suffixes = Array.from(new Set(rawSuffixes.filter((s): s is string => Boolean(s))));

        const applySuffix = (suffix: string): boolean => {
          const cand = appendCourseRootSuffix(
            plan.rootFolder,
            suffix,
            adapter.maxRelativePathLength,
            adapter.maxSegmentLength
          );
          if (usedRootsLower.has(cand.toLowerCase())) return false;
          plan.rootFolder = cand;
          usedRootsLower.add(cand.toLowerCase());
          return true;
        };

        let resolved = false;
        for (const suffix of suffixes) {
          if (applySuffix(suffix)) {
            resolved = true;
            break;
          }
        }
        if (!resolved) {
          for (let n = 2; n <= 50; n++) {
            if (applySuffix(`${plan.course.id}-${n}`)) break;
          }
        }
      }
    };

    // Pass 1: natural-root collisions across the full catalog (keeps Term 1 / Term 2 symmetric across terms)
    const plansByNaturalRoot = new Map<string, CoursePlan[]>();
    for (const plan of allCatalogPlans) {
      const k = plan.naturalRootFolder.toLowerCase();
      const group = plansByNaturalRoot.get(k) ?? [];
      group.push(plan);
      plansByNaturalRoot.set(k, group);
    }
    for (const group of plansByNaturalRoot.values()) {
      if (group.length >= 2) disambiguateGroup(group, { keepFirst: false, forcePinned: false });
    }

    // Pass 2: hard safety net — no two distinct courses may EVER share the same actual rootFolder,
    // even when a user's `customFolderName` collides with an existing `pinnedSmartRoot` or another custom name.
    const plansByActualRoot = new Map<string, CoursePlan[]>();
    for (const plan of allCatalogPlans) {
      const k = plan.rootFolder.toLowerCase();
      const group = plansByActualRoot.get(k) ?? [];
      group.push(plan);
      plansByActualRoot.set(k, group);
    }
    for (const group of plansByActualRoot.values()) {
      if (group.length >= 2) disambiguateGroup(group, { keepFirst: true, forcePinned: true });
    }

    const targetCoursePlans: CoursePlan[] =
      options.courseIds && options.courseIds.length > 0
        ? options.courseIds
            .map((cid) => activeById.get(cid) ?? null)
            .filter((p): p is CoursePlan => p !== null)
        : allActiveCoursePlans;

    if (Object.keys(changedPrefs).length > 0) {
      await this.deps.onCoursePreferencesUpdated?.(changedPrefs);
    }

    if (targetCoursePlans.length === 0) {
      progress.status = 'idle';
      progress.finishedAt = Date.now();
      progress.currentStep = 'No active courses selected';
      emit();
      return progress;
    }

    await adapter.beginBatch?.();

    const probeExistingAtDestination = async (relativePath: string): Promise<ExistingFileProbe> => {
      try {
        if (adapter.probeExistingFile) {
          return await adapter.probeExistingFile(relativePath, signal);
        }
        if (adapter.mode === 'downloads') return { exists: false };
        const exists = await adapter.fileExists(relativePath);
        return { exists };
      } catch (err) {
        if (isFatalBatchError(err, signal)) throw err;
        if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
        return { exists: false };
      }
    };

    try {
      for (const { course, rootFolder, effectiveCategory, autoPinnedAcademicYear } of targetCoursePlans) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        const courseStartCount = progress.newFilesCount + progress.updatedFilesCount;
        const courseFileRefs: SyncedFileRef[] = [];
        const courseRemovedFiles: string[] = [];
        const recordCourseFile = (p: string, remoteId?: string) => {
          if (!p) return;
          const idx = courseFileRefs.findIndex((f) => f.path.toLowerCase() === p.toLowerCase());
          if (idx >= 0) {
            courseFileRefs[idx] = remoteId ? { path: p, remoteId } : { path: p };
            return;
          }
          if (courseFileRefs.length < 30) {
            courseFileRefs.push(remoteId ? { path: p, remoteId } : { path: p });
          }
        };
        const removeCourseFile = (p: string) => {
          if (!p) return;
          const idx = courseFileRefs.findIndex((f) => f.path.toLowerCase() === p.toLowerCase());
          if (idx >= 0) courseFileRefs.splice(idx, 1);
          if (!courseRemovedFiles.some((x) => x.toLowerCase() === p.toLowerCase())) {
            courseRemovedFiles.push(p);
          }
        };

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
          if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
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

        if (parsed.hadNetworkError) {
          this.lastRunHadNetworkError = true;
        }
        for (const subErr of parsed.subCrawlErrors ?? []) {
          progress.errorCount++;
          await appendSyncLog({
            timestamp: Date.now(),
            level: 'warn',
            courseCode: course.primaryCode,
            message: `Failed scanning part of ${course.primaryCode}`,
            detail: redactUrlQueries(subErr.message),
          });
        }

        let allyCtx = parsed.allyContext;
        progress.totalItems += parsed.items.length;
        emit();

        // Preload ALL already-synced paths & same-directory hashes in this course so newly added
        // same-named items NEVER overwrite cached files and identical copies never spawn `_rid` duplicates.
        // Atomically migrate legacy pluginfile revision keys (`content/<rev>/` -> `content/0/`) in sync mode
        // so upgrading users never re-download existing files AND never accumulate duplicate journal rows.
        interface UsedPathMeta {
          sha256: string | null;
          key: string;
          isAllyPdf: boolean;
          s3ObjectKey: string | null;
        }
        const courseUsedPaths = new Map<string, UsedPathMeta>();
        const courseDirHashes = new Map<string, Map<string, { path: string; key: string }>>();
        const courseDirS3Keys = new Map<string, Map<string, { path: string; key: string }>>();

        const registerCourseUsedPath = (
          relPath: string,
          meta: { sha256: string | null; key: string; isAllyPdf?: boolean; s3ObjectKey?: string | null }
        ) => {
          if (!relPath) return;
          const lower = relPath.toLowerCase();
          const dirLower = directoryOfPath(relPath).toLowerCase();
          courseUsedPaths.set(lower, {
            sha256: meta.sha256,
            key: meta.key,
            isAllyPdf: Boolean(meta.isAllyPdf),
            s3ObjectKey: meta.s3ObjectKey ?? null,
          });
          if (meta.sha256) {
            const hashLower = meta.sha256.toLowerCase();
            let dirMap = courseDirHashes.get(dirLower);
            if (!dirMap) {
              dirMap = new Map();
              courseDirHashes.set(dirLower, dirMap);
            }
            if (!dirMap.has(hashLower)) {
              dirMap.set(hashLower, { path: relPath, key: meta.key });
            }
          }
          if (meta.s3ObjectKey) {
            let s3Map = courseDirS3Keys.get(dirLower);
            if (!s3Map) {
              s3Map = new Map();
              courseDirS3Keys.set(dirLower, s3Map);
            }
            if (!s3Map.has(meta.s3ObjectKey)) {
              s3Map.set(meta.s3ObjectKey, { path: relPath, key: meta.key });
            }
          }
        };

        const unregisterCourseUsedPath = (relPath: string) => {
          if (!relPath) return;
          const lower = relPath.toLowerCase();
          const prev = courseUsedPaths.get(lower);
          courseUsedPaths.delete(lower);
          const dirLower = directoryOfPath(relPath).toLowerCase();
          if (prev?.sha256) {
            const dirMap = courseDirHashes.get(dirLower);
            const cur = dirMap?.get(prev.sha256.toLowerCase());
            if (cur && cur.path.toLowerCase() === lower) {
              dirMap!.delete(prev.sha256.toLowerCase());
            }
          }
          if (prev?.s3ObjectKey) {
            const s3Map = courseDirS3Keys.get(dirLower);
            const cur = s3Map?.get(prev.s3ObjectKey);
            if (cur && cur.path.toLowerCase() === lower) {
              s3Map!.delete(prev.s3ObjectKey);
            }
          }
        };

        const findSameDirHashDup = (
          dirPath: string,
          sha: string | null,
          resourceKey: string
        ): { path: string; key: string } | null => {
          if (!sha) return null;
          const hit = courseDirHashes.get(dirPath.toLowerCase())?.get(sha.toLowerCase());
          if (!hit) return null;
          if (hit.key === resourceKey || hit.key === `${resourceKey}:ally`) return null;
          return hit;
        };

        const findSameDirS3Dup = (
          dirPath: string,
          s3Key: string | null,
          resourceKey: string
        ): { path: string; key: string } | null => {
          if (!s3Key) return null;
          const hit = courseDirS3Keys.get(dirPath.toLowerCase())?.get(s3Key);
          if (!hit) return null;
          if (hit.key === resourceKey || hit.key === `${resourceKey}:ally`) return null;
          return hit;
        };

        const activeCourseResourceKeys = new Set(parsed.items.map((it) => it.resourceKey));
        const rawCourseEntries = await getJournalByCourse(course.id);
        const canonicalByKey = new Map<string, SyncJournalEntry>();
        for (const entry of rawCourseEntries) {
          if (!entry.resourceKey.startsWith('url:')) {
            canonicalByKey.set(entry.resourceKey, entry);
            continue;
          }
          const normKey = `url:${normalizePluginfileRevision(entry.resourceKey.slice(4))}`;
          if (normKey === entry.resourceKey) {
            canonicalByKey.set(normKey, entry);
          }
        }
        const existingCourseEntries: SyncJournalEntry[] = [];
        for (const entry of rawCourseEntries) {
          if (!entry.resourceKey.startsWith('url:')) continue;
          const normKey = `url:${normalizePluginfileRevision(entry.resourceKey.slice(4))}`;
          if (normKey === entry.resourceKey) continue;
          const existingCanonical = canonicalByKey.get(normKey);
          const legacyIsNewer =
            !existingCanonical ||
            (entry.lastCheckedAt || entry.syncedAt) > (existingCanonical.lastCheckedAt || existingCanonical.syncedAt);
          if (legacyIsNewer) {
            const migrated: SyncJournalEntry = { ...entry, resourceKey: normKey };
            await migrateJournalKey(entry.resourceKey, migrated);
            canonicalByKey.set(normKey, migrated);
          } else {
            await deleteJournalEntry(entry.resourceKey);
          }
        }
        for (const entry of canonicalByKey.values()) {
          existingCourseEntries.push(entry);
        }
        const verifiedMissingPrimaryKeys = new Set<string>();
        const verifiedMissingAllyKeys = new Set<string>();
        for (const entry of existingCourseEntries) {
          if (entry.relativePath) {
            let primaryPresent = true;
            if (forceVerify) {
              try {
                primaryPresent = await adapter.fileExists(entry.relativePath, entry.remoteId);
              } catch (err) {
                if (isFatalBatchError(err, signal)) throw err;
                if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
                primaryPresent = true;
              }
            }
            if (primaryPresent) {
              registerCourseUsedPath(entry.relativePath, {
                sha256: entry.sha256,
                key: entry.resourceKey,
                isAllyPdf:
                  entry.pdfUnification === 'unified_by_ally_pdf' ||
                  entry.allyRelativePath === entry.relativePath,
                s3ObjectKey: entry.s3ObjectKey,
              });
            } else {
              verifiedMissingPrimaryKeys.add(entry.resourceKey);
            }
          }
          if (entry.allyRelativePath && entry.allyRelativePath !== entry.relativePath) {
            let allyPresent = true;
            if (forceVerify) {
              try {
                allyPresent = await adapter.fileExists(
                  entry.allyRelativePath,
                  entry.allyRemoteId ?? undefined
                );
              } catch (err) {
                if (isFatalBatchError(err, signal)) throw err;
                if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
                allyPresent = true;
              }
            }
            if (allyPresent) {
              registerCourseUsedPath(entry.allyRelativePath, {
                sha256: entry.allySha256,
                key: `${entry.resourceKey}:ally`,
                isAllyPdf: true,
                s3ObjectKey: null,
              });
            } else {
              verifiedMissingAllyKeys.add(entry.resourceKey);
            }
          }
        }

        // ---- Course-scoped helpers (organizer wiring, target paths, Ally-first, safe deletion) ----
        const rootSegmentCount = rootFolder.split('/').filter(Boolean).length || 1;
        let coursePinsChanged = false;
        let smartRootPinnedThisCourse = false;
        const PLACEHOLDER_SECTION_RE = /^(?:Topic|Section)\s+\d+$/i;
        const parsedSectionFoldersById = new Map<number, string | null>();
        for (const sec of parsed.sections) {
          parsedSectionFoldersById.set(sec.id, buildSmartSectionFolderName(sec.number, sec.title));
        }
        const ensureCourseRootPinned = () => {
          // Pin L2 course root once the course has synced files so mid-term title typo fixes or
          // catalog changes never split it across two folders (skip when year had to be guessed
          // during HTML fallback so AJAX recovery can still place it accurately).
          const canPinSmartRoot =
            !course.fromHtmlFallback ||
            effectiveCategory === 'support' ||
            resolveKnownAcademicYear(course, updatedPrefs[course.id]) !== null;
          if (
            canPinSmartRoot &&
            !smartRootPinnedThisCourse &&
            updatedPrefs[course.id]?.pinnedSmartRoot !== rootFolder
          ) {
            const prev = updatedPrefs[course.id];
            updatedPrefs[course.id] = {
              ...(prev ?? {}),
              courseId: course.id,
              pinnedSmartRoot: rootFolder,
            };
            smartRootPinnedThisCourse = true;
            coursePinsChanged = true;
          }
          if (autoPinnedAcademicYear) {
            coursePinsChanged = true;
          }
        };
        // Upgrading users whose courses already have synced files in the journal still get their L2
        // root (and auto-pinned academic year) locked on their first sync even when 0 new items arrive.
        if (existingCourseEntries.some((e) => Boolean(e.relativePath))) {
          ensureCourseRootPinned();
        }
        const organizeFor = (item: DiscoveredItem, resolvedFilename: string): OrganizedFilePlan => {
          const pinMap = updatedPrefs[course.id]?.sectionFolderNames;
          const pinKey = item.sectionId ? `id:${item.sectionId}` : String(item.sectionNumber);
          let pinned = pinMap?.[pinKey];
          let migratedLegacyPin = false;
          // Backward-compatible fallback to legacy sectionNumber pins ONLY when safe (prevents a newly
          // inserted section at position N from hijacking an existing section's pinned folder name).
          if (!pinned && item.sectionId && pinMap) {
            const legacyVal = pinMap[String(item.sectionNumber)];
            if (legacyVal) {
              const claimedByOtherId = Object.entries(pinMap).some(
                ([k, v]) => k.startsWith('id:') && k !== pinKey && v.toLowerCase() === legacyVal.toLowerCase()
              );
              const matchedByOtherSection = parsed.sections.some(
                (sec) =>
                  sec.id !== item.sectionId &&
                  (parsedSectionFoldersById.get(sec.id) ?? '').toLowerCase() === legacyVal.toLowerCase()
              );
              const legacyWk = extractSmartWeekNumber(legacyVal);
              const currentWk = extractSmartWeekNumber(item.sectionTitle);
              const weekMismatch = legacyWk !== null && currentWk !== null && legacyWk !== currentWk;
              if (!claimedByOtherId && !matchedByOtherSection && !weekMismatch) {
                pinned = legacyVal;
                migratedLegacyPin = true;
              }
            }
          }
          const org = organizeItemPath({
            course,
            courseRootFolder: rootFolder,
            item,
            resolvedFilename,
            allyAlwaysKeepCopy: config.allyAlwaysKeepCopy,
            maxRelativePathLength: adapter.maxRelativePathLength,
            maxSegmentLength: adapter.maxSegmentLength,
            effectiveCategory,
            pinnedSectionFolderName: pinned ?? null,
          });
          ensureCourseRootPinned();
          // Pin the section folder/week label on first use so a later Moodle section rename never
          // splits a week, skipping generic placeholders like "Topic 5" that lecturers rename later.
          if (
            org.sectionFolderName &&
            (!pinned || migratedLegacyPin) &&
            !PLACEHOLDER_SECTION_RE.test(org.sectionFolderName)
          ) {
            const prev = updatedPrefs[course.id];
            updatedPrefs[course.id] = {
              ...(prev ?? {}),
              courseId: course.id,
              sectionFolderNames: { ...(prev?.sectionFolderNames ?? {}), [pinKey]: org.sectionFolderName },
            };
            coursePinsChanged = true;
          }
          return org;
        };

        /** Collision-safe path for an original. In-place revisions keep their stored path (same extension). */
        const pickOriginalTargetPath = (
          basePath: string,
          item: DiscoveredItem,
          existing: SyncJournalEntry | null | undefined,
          isRevision: boolean
        ): string => {
          if (isRevision && existing?.relativePath && extOf(existing.relativePath) === extOf(basePath)) {
            return existing.relativePath;
          }
          let targetPath = basePath;
          const collision = courseUsedPaths.get(targetPath.toLowerCase());
          if (collision && collision.key !== item.resourceKey) {
            let disambigIdx = 2;
            let candidateTag = item.rid ? `rid${item.rid}` : `v${disambigIdx}`;
            targetPath = disambiguateCollisionPath(
              basePath,
              candidateTag,
              adapter.maxRelativePathLength,
              adapter.maxSegmentLength,
              rootSegmentCount
            );
            while (
              courseUsedPaths.has(targetPath.toLowerCase()) &&
              courseUsedPaths.get(targetPath.toLowerCase())?.key !== item.resourceKey &&
              disambigIdx < 50
            ) {
              disambigIdx++;
              candidateTag = `v${disambigIdx}`;
              targetPath = disambiguateCollisionPath(
                basePath,
                candidateTag,
                adapter.maxRelativePathLength,
                adapter.maxSegmentLength,
                rootSegmentCount
              );
            }
          }
          return targetPath;
        };

        /** Collision-safe path for a unified (Ally) PDF: never overwrites another resource's file. */
        const pickPdfTargetPath = (basePath: string, resourceKey: string, rid: string | null = null): string => {
          const ownKeys = new Set([resourceKey, `${resourceKey}:ally`]);
          const isTakenByOther = (p: string) => {
            const owner = courseUsedPaths.get(p.toLowerCase());
            return Boolean(owner && !ownKeys.has(owner.key));
          };
          let target = basePath;
          if (isTakenByOther(target)) {
            let n = 1;
            do {
              // In pdf_unified mode (`!allyAlwaysKeepCopy`), never label a distinct colliding PDF `_Ally`/`_Ally2`.
              const tag = config.allyAlwaysKeepCopy
                ? n === 1
                  ? 'Ally'
                  : `Ally${n}`
                : n === 1 && rid
                  ? `rid${rid}`
                  : `v${n + 1}`;
              target = disambiguateCollisionPath(
                basePath,
                tag,
                adapter.maxRelativePathLength,
                adapter.maxSegmentLength,
                rootSegmentCount
              );
              n++;
            } while (isTakenByOther(target) && n < 50);
            if (isTakenByOther(target)) throw new Error(`No free path for PDF ${basePath}`);
          }
          return target;
        };

        const tryDeleteOwned = async (
          relativePath: string,
          remoteId: string | undefined,
          expectedSha256: string | null,
          expectedBytes?: number | null
        ): Promise<{ removed: boolean; reason?: string }> => {
          if (!adapter.deleteOwnedFile) {
            return { removed: false, reason: 'this destination cannot delete files safely' };
          }
          try {
            const res = await adapter.deleteOwnedFile({
              relativePath,
              remoteId,
              expectedSha256,
              ...(typeof expectedBytes === 'number' ? { expectedBytes } : {}),
              signal,
            });
            return res.removed ? { removed: true } : { removed: false, reason: res.reason ?? 'not removed' };
          } catch (err) {
            if (isFatalBatchError(err, signal)) throw err;
            if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
            return { removed: false, reason: err instanceof Error ? err.message : String(err) };
          }
        };

        const log = async (level: 'info' | 'warn', message: string, detail?: string) => {
          await appendSyncLog({ timestamp: Date.now(), level, courseCode: course.primaryCode, message, detail });
        };

        /**
         * One log line for "PDF written, but the stored original/old PDF could not be removed safely".
         * Downloads mode can never verify user edits, so that refusal is expected and logged as info.
         */
        const logReplaceBlocked = async (reason: string | undefined, path: string) => {
          if (adapter.mode === 'downloads') {
            await log('info', "PDF saved; original kept because the Downloads folder can't confirm it wasn't edited", path);
          } else {
            await log('warn', `PDF saved but original kept: ${reason ?? 'not removed'} (${path})`);
          }
        };

        /**
         * Removes an outdated Ally PDF still recorded on `entry` (e.g. the v1 PDF of a revised deck whose new
         * version could not be converted). Removed: fields cleared. Refused: entry marked `replace_blocked`
         * (both kept, never retried in a loop). Returns the entry to journal.
         */
        const cleanupStaleAllyPdf = async (entry: SyncJournalEntry): Promise<SyncJournalEntry> => {
          const stale = entry.allyRelativePath;
          if (!stale || stale === entry.relativePath) return entry;
          const res = await tryDeleteOwned(stale, entry.allyRemoteId ?? undefined, entry.allySha256, entry.allyBytesWritten);
          if (res.removed) {
            unregisterCourseUsedPath(stale);
            await log('info', `Removed outdated PDF of ${entry.finalFilename}`, stale);
            return { ...entry, allyRelativePath: null, allySha256: null, allyRemoteId: null, allyBytesWritten: null };
          }
          await logReplaceBlocked(res.reason, stale);
          return { ...entry, pdfUnification: 'replace_blocked' };
        };

        /** Ally failure journal update plus stale-PDF cleanup when the original just became permanent. */
        const putAllyFailure = async (entry: SyncJournalEntry, status: AllyPdfStatus, retryCount: number) => {
          let next = allyFailureEntry(entry, status, retryCount);
          if (next.pdfUnification === 'original_kept_permanent' && entry.pdfUnification !== 'original_kept_permanent') {
            next = await cleanupStaleAllyPdf(next);
          }
          await putJournalEntry(next);
        };

        const pushRecent = (
          path: string,
          bytes: number,
          kind: 'original' | 'ally_pdf',
          remoteId?: string
        ) => {
          recordCourseFile(path, remoteId);
          progress.recentFiles = [
            { path, bytes, kind, timestamp: Date.now(), ...(remoteId ? { remoteId } : {}) },
            ...progress.recentFiles,
          ].slice(0, 10);
        };

        type AllyPdfOutcome =
          | { kind: 'ok'; opened: OpenedDownloadStream & { source: CancellableStreamSource } }
          | { kind: 'transient'; reason: string }
          | { kind: 'permanent'; status: AllyPdfStatus; reason: string };

        /** Requests the Ally PDF for an item and opens its validated `%PDF-` stream (no original bytes needed). */
        const requestAllyPdfStream = async (
          item: DiscoveredItem,
          originalBytes: number | null,
          pdfName: string
        ): Promise<AllyPdfOutcome> => {
          // Size guard first: a too-large file is permanent whether or not its content hash is known
          if (originalBytes !== null && originalBytes > ALLY_MAX_FILE_BYTES) {
            return {
              kind: 'permanent',
              status: 'unsupported_too_large',
              reason: `Original file (${Math.round(originalBytes / (1024 * 1024))} MiB) exceeds Ally 100 MiB ceiling`,
            };
          }
          const contentHash = resolveAllyContentHash(allyCtx, {
            rid: item.rid,
            url: item.url,
            domHash: item.allyContentHash,
          });
          if (!contentHash) return { kind: 'transient', reason: 'Ally content hash not found on the course page' };
          try {
            const allyRes = await requestAllyTaggedPdfUrl({
              ctx: allyCtx,
              contentHash,
              originalBytes: originalBytes ?? 0,
              refreshCourseContext: async () => {
                const refreshed = await refreshAllyCourseContext(course.id, this.fetchImpl, signal);
                allyCtx = mergeAllyContexts(allyCtx, refreshed, { isRefresh: true });
                return allyCtx;
              },
              fetchImpl: this.fetchImpl,
              signal,
            });
            if (!allyRes.ok) {
              return allyRes.status === 'pending_retry'
                ? { kind: 'transient', reason: allyRes.reason }
                : { kind: 'permanent', status: allyRes.status, reason: allyRes.reason };
            }
            const opened = await openValidatedDownloadStream({
              url: allyRes.pdfDownloadUrl,
              credentials: 'omit',
              forceFilename: pdfName,
              fetchImpl: this.fetchImpl,
              signal,
            });
            if ('skipped' in opened) return { kind: 'transient', reason: `Ally PDF download skipped: ${opened.skipped}` };
            return { kind: 'ok', opened };
          } catch (err) {
            if (isFatalBatchError(err, signal)) throw err;
            if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
            return { kind: 'transient', reason: redactUrlQueries(err instanceof Error ? err.message : String(err)) };
          }
        };

        /**
         * Single source of truth for "this stored original gets an Ally PDF retry/backfill in Phase B";
         * the scan preview uses it too so `ally_pending` / `willGenerateAllyPdf` never disagree with a real sync.
         */
        const isAllyRetryQueued = (existing: SyncJournalEntry, ext: string): boolean => {
          if (!config.allyEnabled) return false;
          if (!isAllyConvertibleExtension(ext) || !existing.relativePath) return false;
          if (existing.allyRetryCount >= ALLY_MAX_RETRY_SYNCS) return false;
          if (unify) {
            return (
              existing.allyPdfStatus === 'pending_retry' &&
              (existing.pdfUnification === 'pdf_pending' || existing.pdfUnification === undefined)
            );
          }
          return (
            existing.allyPdfStatus === 'pending_retry' ||
            existing.allyPdfStatus === 'not_applicable' ||
            (config.allyAlwaysKeepCopy && existing.allyPdfStatus === 'skipped_native_pdf')
          );
        };

        /** Same decision as Phase A uses when it journals a freshly downloaded original (`pending_retry`). */
        const shouldQueueAllyForNewOriginal = (ext: string, existing: SyncJournalEntry | undefined): boolean => {
          if (!config.allyEnabled) return false;
          if (!isAllyConvertibleExtension(ext)) return false;
          if (!unify && existing?.pdfUnification === 'unified_by_native_pdf') return false;
          return !unify || (existing?.pdfUnification === undefined && existing?.allyPdfStatus === 'synced');
        };

        /**
         * Swaps a temporary original (`pdf_pending`) for its already-written Ally PDF. The entry is journaled
         * as `replace_blocked` (both files recorded) BEFORE the delete, so an interruption can never leave a
         * `pdf_pending` entry whose PDF is synced; it is finalized to `unified_by_ally_pdf` once removed.
         */
        const finishPendingSwap = async (
          entry: SyncJournalEntry,
          pdfPath: string,
          pdf: { sha256: string | null; remoteId?: string; bytesWritten: number | null }
        ): Promise<boolean> => {
          const blocked: SyncJournalEntry = {
            ...entry,
            allyPdfStatus: 'synced',
            allyRetryCount: 0,
            allyRelativePath: pdfPath,
            allySha256: pdf.sha256,
            allyRemoteId: pdf.remoteId ?? null,
            allyBytesWritten: pdf.bytesWritten,
            pdfUnification: 'replace_blocked',
            lastCheckedAt: Date.now(),
          };
          await putJournalEntry(blocked);
          const res = await tryDeleteOwned(entry.relativePath, entry.remoteId, entry.sha256, entry.bytesWritten);
          if (res.removed) {
            unregisterCourseUsedPath(entry.relativePath);
            removeCourseFile(entry.relativePath);
            registerCourseUsedPath(pdfPath, {
              sha256: pdf.sha256,
              key: entry.resourceKey,
              isAllyPdf: true,
              s3ObjectKey: entry.s3ObjectKey,
            });
            await putJournalEntry({
              ...blocked,
              relativePath: pdfPath,
              sha256: pdf.sha256,
              bytesWritten: pdf.bytesWritten ?? entry.bytesWritten,
              remoteId: pdf.remoteId,
              pdfUnification: 'unified_by_ally_pdf',
            });
            await log('info', `Replaced ${entry.finalFilename} with its PDF`);
            return true;
          }
          await logReplaceBlocked(res.reason, entry.relativePath);
          return false;
        };

        /**
         * Late lecturer PDF whose natural path is occupied by our Ally PDF of the same deck (same section):
         * remove the Ally PDF (verified ownership) so the lecturer PDF takes that exact path, instead of
         * landing at `_ridNNN` while the Ally PDF is deleted afterwards. Returns true when the path was freed.
         * Refused: the Office entry is marked `replace_blocked` (both kept) and the caller disambiguates.
         */
        const claimPathFromSameContentAllyPdf = async (
          basePath: string,
          pdfItem: DiscoveredItem,
          pdfFilename: string,
          sectionItemsForCheck: DiscoveredItem[],
          pdfSide: SameContentFile,
          officeSideOf: (item: DiscoveredItem, filename: string) => SameContentFile
        ): Promise<{ freed: boolean; ownerKey: string | null }> => {
          const owner = courseUsedPaths.get(basePath.toLowerCase());
          if (!owner) return { freed: false, ownerKey: null };
          const ownerKey = owner.key.replace(/:ally$/, '');
          if (ownerKey === pdfItem.resourceKey) return { freed: false, ownerKey: null };
          const ownerItem = sectionItemsForCheck.find((i) => i.resourceKey === ownerKey);
          if (!ownerItem) return { freed: false, ownerKey: null };
          const ownerEntry = await getJournalEntry(ownerKey);
          if (
            !ownerEntry ||
            ownerEntry.pdfUnification !== 'unified_by_ally_pdf' ||
            ownerEntry.relativePath.toLowerCase() !== basePath.toLowerCase() ||
            !isSameContentPair(officeSideOf(ownerItem, ownerEntry.finalFilename), pdfSide)
          ) {
            return { freed: false, ownerKey: null };
          }
          const res = await tryDeleteOwned(
            ownerEntry.relativePath,
            ownerEntry.allyRemoteId ?? ownerEntry.remoteId,
            ownerEntry.allySha256 ?? ownerEntry.sha256,
            ownerEntry.bytesWritten
          );
          if (res.removed) {
            unregisterCourseUsedPath(basePath);
            removeCourseFile(basePath);
            await putJournalEntry({
              ...ownerEntry,
              relativePath: '',
              sha256: null,
              bytesWritten: 0,
              remoteId: undefined,
              originalSynced: false,
              allyPdfStatus: 'skipped_native_pdf',
              allyRelativePath: null,
              allySha256: null,
              allyRemoteId: null,
              allyBytesWritten: null,
              pdfUnification: 'unified_by_native_pdf',
              lastCheckedAt: Date.now(),
            });
            await log('info', `Lecturer PDF replaces ${ownerEntry.finalFilename}`, `${basePath} (${pdfFilename})`);
            return { freed: true, ownerKey };
          }
          await putJournalEntry({ ...ownerEntry, pdfUnification: 'replace_blocked', lastCheckedAt: Date.now() });
          await logReplaceBlocked(res.reason, basePath);
          return { freed: false, ownerKey };
        };

        // Group items by sectionNumber for strict 2-Phase Per-Section Pipeline
        const bySection = new Map<number, DiscoveredItem[]>();
        for (const item of parsed.items) {
          const list = bySection.get(item.sectionNumber) ?? [];
          list.push(item);
          bySection.set(item.sectionNumber, list);
        }

        const sortedSectionNums = Array.from(bySection.keys()).sort((a, b) => a - b);

        // smart_hierarchy: newly pinned course roots & week folders are persisted even when the course
        // aborts midway (cancel, auth loss, fatal error), so the next run never splits a folder.
        const flushPins = async (rethrowFatal: boolean) => {
          if (!coursePinsChanged) return;
          coursePinsChanged = false;
          const latest = updatedPrefs[course.id];
          const patch: Partial<CoursePreference> = {
            ...(changedPrefs[course.id] ?? {}),
            courseId: course.id,
            ...(latest?.pinnedSmartRoot ? { pinnedSmartRoot: latest.pinnedSmartRoot } : {}),
            ...(autoPinnedAcademicYear ? { academicYearOverride: autoPinnedAcademicYear } : {}),
            ...(latest?.sectionFolderNames && Object.keys(latest.sectionFolderNames).length > 0
              ? { sectionFolderNames: { ...latest.sectionFolderNames } }
              : {}),
          };
          delete patch.enabled;
          changedPrefs[course.id] = patch;
          try {
            await this.deps.onCoursePreferencesUpdated?.({ [course.id]: patch });
          } catch (err) {
            if (rethrowFatal && isFatalBatchError(err, signal)) throw err;
            await log('warn', 'Failed saving pinned folder names', err instanceof Error ? err.message : String(err)).catch(
              () => {}
            );
          }
        };

        let sectionsCompleted = false;
        try {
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

          // PDF unification state for this section
          type DeferredOffice = {
            item: DiscoveredItem;
            existing: SyncJournalEntry | undefined;
            isRevision: boolean;
            resolvedFilename: string;
            httpContentLength: number | null;
            etag: string | null;
            lastModified: string | null;
            s3ObjectKey: string | null;
            org: OrganizedFilePlan;
          };
          /** Office files whose download decision waits until every lecturer PDF of the section is known. */
          const deferredOffice: DeferredOffice[] = [];
          /** Lecturer PDFs present in this section (stored this run or already journaled). */
          const sectionPdfs: SameContentFile[] = [];
          /** Already-stored office entries that a lecturer PDF may now replace (step 4). */
          const replaceableExisting: Array<{ item: DiscoveredItem; entry: SyncJournalEntry }> = [];
          const officeSide = (item: DiscoveredItem, filename: string): SameContentFile => ({
            filename,
            activityName: item.activityName,
            folderName: item.folderName,
            kind: item.kind,
            subfolderPath: (item.subfolderSegments ?? []).join('/'),
          });
          const hasSameContentPdf = (item: DiscoveredItem, filename: string) =>
            sectionPdfs.some((pdf) => isSameContentPair(officeSide(item, filename), pdf));
          /** Lecturer PDFs already registered for this section (by resourceKey), so nothing is added twice. */
          const registeredPdfKeys = new Set<string>();
          const registerSectionPdf = (item: DiscoveredItem, relPath: string, filename: string, sameContent: boolean) => {
            if (registeredPdfKeys.has(item.resourceKey)) return;
            registeredPdfKeys.add(item.resourceKey);
            recordNativePdf(relPath, filename);
            if (sameContent) sectionPdfs.push(officeSide(item, filename));
          };
          /**
           * A journaled lecturer PDF whose refresh failed this run (probe/download/scan error) still exists at
           * the destination: keep it registered so its Office sibling is not re-downloaded.
           */
          const registerExistingPdfAfterError = (item: DiscoveredItem, existing: SyncJournalEntry | undefined) => {
            if (!existing || !existing.originalSynced || !existing.relativePath) return;
            if (extOf(existing.finalFilename) !== '.pdf') return;
            registerSectionPdf(item, existing.relativePath, existing.finalFilename, true);
            registerCourseUsedPath(existing.relativePath, {
              sha256: existing.sha256,
              key: existing.resourceKey,
              isAllyPdf: false,
              s3ObjectKey: existing.s3ObjectKey,
            });
          };

          // --- PHASE A: Resolve & Sync Originals First ---
          sectionItemLoop: for (const item of sectionItems) {
            if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

            progress.currentStep = `${course.primaryCode}: ${item.activityName.slice(0, 48)}`;
            emit();

            if (item.isLocked) {
              progress.skippedCount++;
              progress.completedItems++;
              continue;
            }

            // Pre-skip obvious video/audio files BEFORE probing or opening any network stream
            const preSkipMediaName = detectMediaFromItemHint({
              url: item.url,
              filenameHint: item.filenameHint,
              activityName: item.activityName,
            });
            if (preSkipMediaName) {
              progress.skippedCount++;
              progress.completedItems++;
              await appendSyncLog({
                timestamp: Date.now(),
                level: 'info',
                courseCode: course.primaryCode,
                message: `Skipped video/audio file (${preSkipMediaName})`,
              });
              emit();
              continue;
            }

            let existing = await getJournalEntry(item.resourceKey);

            // Also pre-skip if an already-known filename in the journal is a video/audio file
            if (existing?.finalFilename && isLargeMediaSkipped(existing.finalFilename)) {
              progress.skippedCount++;
              progress.completedItems++;
              emit();
              continue;
            }
            // Legacy entries (written before PDF unification) are left exactly as they are
            const unifyItem = unify && !(existing && existing.pdfUnification === undefined);

            // Office file intentionally not stored because a lecturer PDF had the same content:
            // re-check the pair in Phase A2 instead of re-downloading it. The revision window still
            // applies (forceVerify / 30d / all_active), using a header-only probe.
            if (unifyItem && existing && existing.pdfUnification === 'unified_by_native_pdf') {
              let meta = {
                isRevision: false,
                resolvedFilename: existing.finalFilename,
                httpContentLength: existing.httpContentLength,
                etag: existing.etag,
                lastModified: existing.lastModified,
                s3ObjectKey: existing.s3ObjectKey,
              };
              if (shouldProbeCachedEntry(existing, config.revisionCheckWindow, forceVerify)) {
                const cachedEntry = existing;
                try {
                  const probe = await this.rateLimiter.schedule(
                    () => probeResourceMetadata(item.url, this.fetchImpl, signal, cachedEntry.finalFilename),
                    signal
                  );
                  if (probe.status === 'ok' && detectInPlaceRevision(existing, probe)) {
                    meta = {
                      isRevision: true,
                      resolvedFilename: probe.resolvedFilename ?? existing.finalFilename,
                      httpContentLength: probe.httpContentLength,
                      etag: probe.etag,
                      lastModified: probe.lastModified,
                      s3ObjectKey: probe.s3ObjectKey,
                    };
                  }
                } catch (err) {
                  if (isFatalBatchError(err, signal)) throw err;
                  if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
                  await log('warn', `Skipped revision check for ${existing.finalFilename}`, err instanceof Error ? err.message : String(err));
                }
              }
              deferredOffice.push({ item, existing, ...meta, org: organizeFor(item, meta.resolvedFilename) });
              continue;
            }

            let needsDownload = !existing || !existing.originalSynced;
            let isRevision = false;
            let probedFilename: string | null = existing?.finalFilename ?? null;
            let revisionProbe: Awaited<ReturnType<typeof probeResourceMetadata>> | null = null;

            // Check in-place revision ONLY when explicitly configured (default is pure Append-Only `manual_only`)
            if (existing && existing.originalSynced) {
              const checkWindow = shouldProbeCachedEntry(existing, config.revisionCheckWindow, forceVerify);
              if (checkWindow) {
                const existingEntry = existing;
                try {
                  const probe = await this.rateLimiter.schedule(
                    () => probeResourceMetadata(item.url, this.fetchImpl, signal, existingEntry.finalFilename),
                    signal
                  );
                  if (probe.status === 'external_redirect') {
                    progress.skippedCount++;
                    progress.completedItems++;
                    continue;
                  }
                  if (probe.status === 'ok') {
                    probedFilename = probe.resolvedFilename ?? probedFilename;
                    const isAdoptedWithoutBaseline =
                      existingEntry.etag === null &&
                      existingEntry.s3ObjectKey === null &&
                      existingEntry.httpContentLength === null &&
                      existingEntry.sha256 === null;
                    const adoptedBinarySizeChanged =
                      isAdoptedWithoutBaseline &&
                      existingEntry.bytesWritten > 0 &&
                      probe.httpContentLength !== null &&
                      probe.httpContentLength !== existingEntry.bytesWritten &&
                      !/^(?:text\/|application\/(?:json|javascript|xml|xhtml))/i.test(probe.mimeType);
                    if (detectInPlaceRevision(existingEntry, probe) || adoptedBinarySizeChanged) {
                      needsDownload = true;
                      isRevision = true;
                      revisionProbe = probe;
                    } else {
                      existing = {
                        ...existingEntry,
                        s3ObjectKey: existingEntry.s3ObjectKey ?? probe.s3ObjectKey,
                        etag: existingEntry.etag ?? probe.etag,
                        lastModified: existingEntry.lastModified ?? probe.lastModified,
                        httpContentLength: existingEntry.httpContentLength ?? probe.httpContentLength,
                        lastCheckedAt: Date.now(),
                      };
                      await putJournalEntry(existing);
                    }
                  }
                } catch (err) {
                  if (isFatalBatchError(err, signal)) throw err;
                  if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
                  progress.errorCount++;
                  await appendSyncLog({
                    timestamp: Date.now(),
                    level: 'warn',
                    courseCode: course.primaryCode,
                    message: `Skipped revision check for ${existingEntry.finalFilename}`,
                    detail: err instanceof Error ? err.message : String(err),
                  });
                }
              }

              // Check destination existence only when Force Verify is explicitly requested
              if (!needsDownload && forceVerify && existing.relativePath) {
                if (verifiedMissingPrimaryKeys.has(existing.resourceKey)) {
                  needsDownload = true;
                } else {
                  try {
                    const existsAtDest = await adapter.fileExists(existing.relativePath, existing.remoteId);
                    if (!existsAtDest) {
                      unregisterCourseUsedPath(existing.relativePath);
                      needsDownload = true;
                    }
                  } catch (err) {
                    if (isFatalBatchError(err, signal)) throw err;
                    if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
                  }
                }
              }

              // In keep_both / replace_blocked, also recover a deleted companion `_Ally.pdf` during Force Verify
              if (
                !needsDownload &&
                forceVerify &&
                existing.allyPdfStatus === 'synced' &&
                existing.allyRelativePath &&
                existing.allyRelativePath !== existing.relativePath
              ) {
                let allyMissing = verifiedMissingAllyKeys.has(existing.resourceKey);
                if (!allyMissing) {
                  try {
                    allyMissing = !(await adapter.fileExists(
                      existing.allyRelativePath,
                      existing.allyRemoteId ?? undefined
                    ));
                  } catch (err) {
                    if (isFatalBatchError(err, signal)) throw err;
                    if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
                  }
                }
                if (allyMissing) {
                  unregisterCourseUsedPath(existing.allyRelativePath);
                  existing = {
                    ...existing,
                    allyPdfStatus: 'pending_retry',
                    allyRetryCount: 0,
                    allyRelativePath: null,
                    allySha256: null,
                    allyRemoteId: null,
                    allyBytesWritten: null,
                  };
                  await putJournalEntry(existing);
                }
              }
            }

            // Revised Office file in unify mode: the probe headers are enough to defer the decision to
            // Phase A2 (Ally-first needs no original bytes), so no second GET is opened here.
            if (isRevision && unifyItem && revisionProbe?.resolvedFilename) {
              const revisedName = revisionProbe.resolvedFilename;
              const revisedOrg = organizeFor(item, revisedName);
              if (
                isPdfUnificationCandidate(revisedName, item.activityName, revisedOrg) &&
                !isLargeMediaSkipped(revisedName)
              ) {
                deferredOffice.push({
                  item,
                  existing,
                  isRevision: true,
                  resolvedFilename: revisedName,
                  httpContentLength: revisionProbe.httpContentLength,
                  etag: revisionProbe.etag,
                  lastModified: revisionProbe.lastModified,
                  s3ObjectKey: revisionProbe.s3ObjectKey,
                  org: revisedOrg,
                });
                continue;
              }
            }

            if (!needsDownload && existing) {
              const { ext } = splitFilenameExt(existing.finalFilename);
              if (ext.toLowerCase() === '.pdf') {
                registerSectionPdf(item, existing.relativePath, existing.finalFilename, Boolean(existing.originalSynced && existing.relativePath));
              }
              if (existing.relativePath) {
                registerCourseUsedPath(existing.relativePath, {
                  sha256: existing.sha256,
                  key: existing.resourceKey,
                  isAllyPdf:
                    existing.pdfUnification === 'unified_by_ally_pdf' ||
                    existing.allyRelativePath === existing.relativePath,
                  s3ObjectKey: existing.s3ObjectKey,
                });
              }
              if (unifyItem && existing.pdfUnification && REPLACEABLE_BY_NATIVE_PDF.has(existing.pdfUnification)) {
                replaceableExisting.push({ item, entry: existing });
              }

              const willQueueAlly = isAllyRetryQueued(existing, ext);
              if (willQueueAlly) {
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

              // Interrupted Phase B swap (PDF journaled as synced, temporary original still recorded): finish it
              if (
                existing.pdfUnification === 'pdf_pending' &&
                existing.allyPdfStatus === 'synced' &&
                existing.allyRelativePath &&
                existing.allyRelativePath !== existing.relativePath
              ) {
                await finishPendingSwap(existing, existing.allyRelativePath, {
                  sha256: existing.allySha256,
                  remoteId: existing.allyRemoteId ?? undefined,
                  bytesWritten: existing.allyBytesWritten ?? null,
                });
              }

              progress.skippedCount++;
              progress.completedItems++;
              emit();
              continue;
            }

            // Check video/audio skip before downloading if already known
            if (probedFilename && isLargeMediaSkipped(probedFilename)) {
              progress.skippedCount++;
              progress.completedItems++;
              await appendSyncLog({
                timestamp: Date.now(),
                level: 'info',
                courseCode: course.primaryCode,
                message: `Skipped video/audio file (${probedFilename})`,
              });
              emit();
              continue;
            }

            // Pre-stream adoption for items whose filename is already known (e.g. pluginfile URLs):
            // if the destination already contains the file (user moved folder / switched destination)
            // and no other item in this course owns that path, adopt it with zero download & zero overwrite.
            let alreadyProbedHintPath: string | null = null;
            if (
              !existing &&
              !isRevision &&
              item.filenameHint &&
              !isLargeMediaSkipped(item.filenameHint)
            ) {
              const hintOrg = organizeFor(item, item.filenameHint);
              const deferHint = unifyItem && isPdfUnificationCandidate(item.filenameHint, item.activityName, hintOrg);
              if (!deferHint && !courseUsedPaths.has(hintOrg.relativePath.toLowerCase())) {
                alreadyProbedHintPath = hintOrg.relativePath.toLowerCase();
                const existingAtDest = await probeExistingAtDestination(hintOrg.relativePath);
                if (existingAtDest.exists) {
                  const now = Date.now();
                  registerCourseUsedPath(hintOrg.relativePath, {
                    sha256: null,
                    key: item.resourceKey,
                    isAllyPdf: false,
                    s3ObjectKey: null,
                  });
                  const { ext: hintExt } = splitFilenameExt(item.filenameHint);
                  if (hintExt.toLowerCase() === '.pdf') {
                    registerSectionPdf(item, hintOrg.relativePath, item.filenameHint, true);
                  }
                  const queueAllyForAdopted = shouldQueueAllyForNewOriginal(hintExt, undefined);
                  const adoptedEntry: SyncJournalEntry = {
                    resourceKey: item.resourceKey,
                    rid: item.rid,
                    courseId: course.id,
                    s3ObjectKey: null,
                    etag: null,
                    lastModified: null,
                    httpContentLength: null,
                    finalFilename: item.filenameHint,
                    relativePath: hintOrg.relativePath,
                    sha256: null,
                    bytesWritten: existingAtDest.bytes ?? 0,
                    originalSynced: true,
                    allyPdfStatus: queueAllyForAdopted ? 'pending_retry' : 'not_applicable',
                    allyRetryCount: 0,
                    allyRelativePath: null,
                    allySha256: null,
                    ...(unifyItem ? { pdfUnification: 'not_applicable' as const } : {}),
                    syncedAt: now,
                    lastCheckedAt: now,
                    remoteId: existingAtDest.remoteId,
                    source: 'live',
                  };
                  await putJournalEntry(adoptedEntry);
                  if (queueAllyForAdopted) {
                    const allyPath = deriveAllyPdfPathFromOriginal(
                      hintOrg.relativePath,
                      config.allyAlwaysKeepCopy,
                      adapter.maxRelativePathLength,
                      adapter.maxSegmentLength
                    );
                    if (allyPath) {
                      allyCandidates.push({
                        item,
                        entry: adoptedEntry,
                        allyPdfRelativePath: allyPath,
                      });
                    }
                  }
                  progress.skippedCount++;
                  progress.completedItems++;
                  await log(
                    'info',
                    `Adopted existing ${item.filenameHint} (already in destination; kept untouched)`,
                    hintOrg.relativePath
                  );
                  emit();
                  continue;
                }
              }
            }

            // Open single-pass validated streaming download (with 1-shot retry if the Moodle bridge tab
            // disconnects mid-stream after HEAD due to user navigation).
            // `pendingSource` tracks a response body that has not been fully consumed yet; the finally
            // below cancels it on ANY early throw/continue so the connection is never leaked.
            let bridgeStreamRetried = false;
            streamAttemptLoop: while (true) {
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
                if (opened.skipped === 'invalid_header' || opened.skipped === 'http_error') {
                  progress.errorCount++;
                } else {
                  progress.skippedCount++;
                }
                progress.completedItems++;
                await appendSyncLog({
                  timestamp: Date.now(),
                  level:
                    opened.skipped === 'http_error'
                      ? 'error'
                      : opened.skipped === 'invalid_header'
                        ? 'warn'
                        : 'info',
                  courseCode: course.primaryCode,
                  message: `Skipped ${item.activityName}: ${opened.reason}`,
                });
                emit();
                continue sectionItemLoop;
              }
              pendingSource = opened.source;

              // Post-probe media skip for `/mod/resource/view.php?id=...` URLs whose extension is only known after headers
              if (isLargeMediaSkipped(opened.resolvedFilename)) {
                await cancelStreamSource(opened.source);
                pendingSource = null;
                progress.skippedCount++;
                progress.completedItems++;
                await appendSyncLog({
                  timestamp: Date.now(),
                  level: 'info',
                  courseCode: course.primaryCode,
                  message: `Skipped video/audio file (${opened.resolvedFilename})`,
                });
                emit();
                continue sectionItemLoop;
              }

              const org = organizeFor(item, opened.resolvedFilename);

              // PDF unification: decide Office files only after every lecturer PDF of the section is known.
              // The validated body is released now (only the <= 1 KiB magic-byte header was read).
              if (unifyItem && isPdfUnificationCandidate(opened.resolvedFilename, item.activityName, org)) {
                await cancelStreamSource(opened.source);
                pendingSource = null;
                deferredOffice.push({
                  item,
                  existing,
                  isRevision,
                  resolvedFilename: opened.resolvedFilename,
                  httpContentLength: opened.httpContentLength,
                  etag: opened.etag,
                  lastModified: opened.lastModified,
                  s3ObjectKey: opened.s3ObjectKey,
                  org,
                });
                continue sectionItemLoop;
              }

              const resolvedIsPdf = extOf(opened.resolvedFilename) === '.pdf';
              const keepsStoredPath =
                isRevision && existing?.relativePath && extOf(existing.relativePath) === extOf(org.relativePath);
              if (unify && resolvedIsPdf && !keepsStoredPath) {
                const claim = await claimPathFromSameContentAllyPdf(
                  org.relativePath,
                  item,
                  opened.resolvedFilename,
                  sectionItems,
                  officeSide(item, opened.resolvedFilename),
                  officeSide
                );
                if (claim.ownerKey) {
                  // Handled here (freed or blocked): step 4 and Phase B must not touch that entry again
                  const ownerKey = claim.ownerKey;
                  for (let i = replaceableExisting.length - 1; i >= 0; i--) {
                    if (replaceableExisting[i].entry.resourceKey === ownerKey) replaceableExisting.splice(i, 1);
                  }
                  for (let i = allyCandidates.length - 1; i >= 0; i--) {
                    if (allyCandidates[i].entry.resourceKey === ownerKey) allyCandidates.splice(i, 1);
                  }
                }
              }

              // Same-folder content deduplication (zero-byte S3 key fast-path + SHA-256 check):
              // prevents duplicate `_rid...` files when Moodle links the exact same file twice.
              if (!isRevision) {
                const s3Dup = findSameDirS3Dup(org.directoryPath, opened.s3ObjectKey, item.resourceKey);
                if (s3Dup) {
                  await cancelStreamSource(opened.source);
                  pendingSource = null;
                  await putJournalEntry({
                    resourceKey: item.resourceKey,
                    rid: item.rid,
                    courseId: course.id,
                    s3ObjectKey: opened.s3ObjectKey,
                    etag: opened.etag,
                    lastModified: opened.lastModified,
                    httpContentLength: opened.httpContentLength,
                    finalFilename: opened.resolvedFilename,
                    relativePath: '',
                    sha256: null,
                    bytesWritten: 0,
                    originalSynced: true,
                    allyPdfStatus: 'not_applicable',
                    allyRetryCount: 0,
                    allyRelativePath: null,
                    allySha256: null,
                    ...(unifyItem ? { pdfUnification: 'not_applicable' as const } : {}),
                    syncedAt: Date.now(),
                    lastCheckedAt: Date.now(),
                    source: 'live',
                  });
                  progress.skippedCount++;
                  progress.completedItems++;
                  await log(
                    'info',
                    `Skipped duplicate ${opened.resolvedFilename} (identical file already in folder)`,
                    s3Dup.path
                  );
                  emit();
                  continue sectionItemLoop;
                }
              }

              const targetPath = pickOriginalTargetPath(org.relativePath, item, existing, isRevision);

              // Post-header adoption: for `/mod/resource/view.php?id=...` items (and collision-disambiguated
              // paths like `Notes_rid202.pdf`), check destination existence before downloading/writing the body
              // so user-annotated or previously moved files are adopted untouched without overwriting!
              if (
                !existing &&
                !isRevision &&
                !courseUsedPaths.has(targetPath.toLowerCase()) &&
                targetPath.toLowerCase() !== alreadyProbedHintPath
              ) {
                const existingAtDest = await probeExistingAtDestination(targetPath);
                if (existingAtDest.exists) {
                  await cancelStreamSource(opened.source);
                  pendingSource = null;
                  const now = Date.now();
                  registerCourseUsedPath(targetPath, {
                    sha256: null,
                    key: item.resourceKey,
                    isAllyPdf: false,
                    s3ObjectKey: opened.s3ObjectKey,
                  });
                  const { ext: adoptedExt } = splitFilenameExt(opened.resolvedFilename);
                  if (adoptedExt.toLowerCase() === '.pdf') {
                    registerSectionPdf(item, targetPath, opened.resolvedFilename, true);
                  }
                  const queueAllyForAdopted = shouldQueueAllyForNewOriginal(adoptedExt, undefined);
                  const adoptedEntry: SyncJournalEntry = {
                    resourceKey: item.resourceKey,
                    rid: item.rid,
                    courseId: course.id,
                    s3ObjectKey: opened.s3ObjectKey,
                    etag: opened.etag,
                    lastModified: opened.lastModified,
                    httpContentLength: opened.httpContentLength,
                    finalFilename: opened.resolvedFilename,
                    relativePath: targetPath,
                    sha256: null,
                    bytesWritten: existingAtDest.bytes ?? 0,
                    originalSynced: true,
                    allyPdfStatus: queueAllyForAdopted ? 'pending_retry' : 'not_applicable',
                    allyRetryCount: 0,
                    allyRelativePath: null,
                    allySha256: null,
                    ...(unifyItem ? { pdfUnification: 'not_applicable' as const } : {}),
                    syncedAt: now,
                    lastCheckedAt: now,
                    remoteId: existingAtDest.remoteId,
                    source: 'live',
                  };
                  await putJournalEntry(adoptedEntry);
                  if (queueAllyForAdopted) {
                    const allyPath = deriveAllyPdfPathFromOriginal(
                      targetPath,
                      config.allyAlwaysKeepCopy,
                      adapter.maxRelativePathLength,
                      adapter.maxSegmentLength
                    );
                    if (allyPath) {
                      allyCandidates.push({
                        item,
                        entry: adoptedEntry,
                        allyPdfRelativePath: allyPath,
                      });
                    }
                  }
                  progress.skippedCount++;
                  progress.completedItems++;
                  await log(
                    'info',
                    `Adopted existing ${opened.resolvedFilename} (already in destination; kept untouched)`,
                    targetPath
                  );
                  emit();
                  continue sectionItemLoop;
                }
              }

              const dirHasExistingHashes = (courseDirHashes.get(org.directoryPath.toLowerCase())?.size ?? 0) > 0;
              const isPathCollision = !isRevision && targetPath.toLowerCase() !== org.relativePath.toLowerCase();
              const shouldCheckShaDedup =
                !isRevision &&
                dirHasExistingHashes &&
                (isPathCollision ||
                  opened.source.expectedBytes === undefined ||
                  opened.source.expectedBytes <= DEDUP_BUFFER_CAP);

              // Buffer same-folder dedup candidates (<= 25 MiB) to verify SHA-256 before writing.
              let writeRes;
              const knownDecodedBytes = opened.source.expectedBytes;
              if (shouldCheckShaDedup && (knownDecodedBytes === undefined || knownDecodedBytes <= DEDUP_BUFFER_CAP)) {
                const buffered = await bufferSmallStreamSource(opened.source, DEDUP_BUFFER_CAP, signal);
                if (buffered.kind === 'buffered') {
                  pendingSource = null;
                  const sha = computeBytesSha256(buffered.bytes);
                  const hashDup = findSameDirHashDup(org.directoryPath, sha, item.resourceKey);
                  if (hashDup) {
                    await putJournalEntry({
                      resourceKey: item.resourceKey,
                      rid: item.rid,
                      courseId: course.id,
                      s3ObjectKey: opened.s3ObjectKey,
                      etag: opened.etag,
                      lastModified: opened.lastModified,
                      httpContentLength: opened.httpContentLength,
                      finalFilename: opened.resolvedFilename,
                      relativePath: '',
                      sha256: sha,
                      bytesWritten: 0,
                      originalSynced: true,
                      allyPdfStatus: 'not_applicable',
                      allyRetryCount: 0,
                      allyRelativePath: null,
                      allySha256: null,
                      ...(unifyItem ? { pdfUnification: 'not_applicable' as const } : {}),
                      syncedAt: Date.now(),
                      lastCheckedAt: Date.now(),
                      source: 'live',
                    });
                    progress.skippedCount++;
                    progress.completedItems++;
                    await log(
                      'info',
                      `Skipped duplicate ${opened.resolvedFilename} (identical content already in folder)`,
                      hashDup.path
                    );
                    emit();
                    continue sectionItemLoop;
                  }
                  writeRes = await adapter.writeStream(
                    targetPath,
                    {
                      headerChunk: buffered.bytes,
                      restStream: null,
                      expectedBytes: buffered.bytes.byteLength,
                      mimeType: opened.source.mimeType,
                    },
                    signal
                  );
                } else {
                  pendingSource = buffered.source;
                  writeRes = await adapter.writeStream(targetPath, buffered.source, signal);
                  pendingSource = null;
                }
              } else {
                writeRes = await adapter.writeStream(targetPath, opened.source, signal);
                pendingSource = null;
              }

              registerCourseUsedPath(targetPath, {
                sha256: writeRes.sha256,
                key: item.resourceKey,
                isAllyPdf: false,
                s3ObjectKey: opened.s3ObjectKey,
              });

              const { ext } = splitFilenameExt(opened.resolvedFilename);
              if (ext.toLowerCase() === '.pdf') {
                registerSectionPdf(item, targetPath, opened.resolvedFilename, true);
              }

              const queueAlly = shouldQueueAllyForNewOriginal(ext, existing);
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
                allyPdfStatus: queueAlly ? 'pending_retry' : 'not_applicable',
                allyRetryCount: 0,
                allyRelativePath: null,
                allySha256: null,
                ...(unifyItem ? { pdfUnification: 'not_applicable' as const } : {}),
                syncedAt: Date.now(),
                lastCheckedAt: Date.now(),
                remoteId: writeRes.remoteId,
                source: 'live',
              };
              await putJournalEntry(newEntry);

              if (queueAlly) {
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
              pushRecent(targetPath, writeRes.bytesWritten, 'original', writeRes.remoteId);
              progress.completedItems++;
              emit();
              break streamAttemptLoop;
            } catch (err) {
              if (
                err instanceof BridgeTabDisconnectedError &&
                !bridgeStreamRetried &&
                !signal?.aborted
              ) {
                bridgeStreamRetried = true;
                if (pendingSource) {
                  await cancelStreamSource(pendingSource);
                  pendingSource = null;
                }
                continue streamAttemptLoop;
              }
              if (isFatalBatchError(err, signal)) throw err;
              if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
              progress.errorCount++;
              progress.completedItems++;
              registerExistingPdfAfterError(item, existing);
              await appendSyncLog({
                timestamp: Date.now(),
                level: 'error',
                courseCode: course.primaryCode,
                message: `Failed syncing ${item.activityName}`,
                detail: err instanceof Error ? err.message : String(err),
              });
              emit();
              break streamAttemptLoop;
            } finally {
              if (pendingSource) await cancelStreamSource(pendingSource);
            }
            }
          }

          // --- PHASE A2: PDF unification of deferred Office files (every lecturer PDF of the section is known) ---
          /**
           * Removes the stored copies of an Office item (temporary original and/or Ally PDF) once a lecturer
           * PDF with the same content is journaled. Each delete is hash/ownership-checked by the adapter;
           * anything that cannot be removed safely is kept and the entry is marked `replace_blocked`.
           */
          const replaceWithNativePdf = async (entry: SyncJournalEntry) => {
            const targets: Array<{ path: string; remoteId?: string; sha: string | null; bytes?: number | null }> = [];
            if (entry.originalSynced && entry.relativePath) {
              const storedIsAllyPdf = entry.allyRelativePath === entry.relativePath;
              targets.push({
                path: entry.relativePath,
                remoteId: storedIsAllyPdf ? (entry.remoteId ?? entry.allyRemoteId ?? undefined) : entry.remoteId,
                sha: storedIsAllyPdf ? (entry.allySha256 ?? entry.sha256) : entry.sha256,
                bytes: entry.bytesWritten,
              });
            }
            if (entry.allyRelativePath && entry.allyRelativePath !== entry.relativePath) {
              targets.push({
                path: entry.allyRelativePath,
                remoteId: entry.allyRemoteId ?? undefined,
                sha: entry.allySha256,
                bytes: entry.allyBytesWritten,
              });
            }
            const removed = new Set<string>();
            const failures: string[] = [];
            for (const t of targets) {
              const res = await tryDeleteOwned(t.path, t.remoteId, t.sha, t.bytes);
              if (res.removed) {
                removed.add(t.path);
                unregisterCourseUsedPath(t.path);
                removeCourseFile(t.path);
              } else {
                failures.push(`${res.reason ?? 'not removed'} (${t.path})`);
              }
            }
            if (failures.length === 0) {
              await putJournalEntry({
                ...entry,
                relativePath: '',
                sha256: null,
                bytesWritten: 0,
                remoteId: undefined,
                originalSynced: false,
                allyPdfStatus: 'skipped_native_pdf',
                allyRelativePath: null,
                allySha256: null,
                allyRemoteId: null,
                allyBytesWritten: null,
                pdfUnification: 'unified_by_native_pdf',
                lastCheckedAt: Date.now(),
              });
              await log('info', `Lecturer PDF replaces ${entry.finalFilename}`, Array.from(removed).join(', '));
              return;
            }
            const next: SyncJournalEntry = { ...entry, pdfUnification: 'replace_blocked', lastCheckedAt: Date.now() };
            if (entry.allyRelativePath && entry.allyRelativePath !== entry.relativePath) {
              if (removed.has(entry.relativePath)) {
                next.relativePath = entry.allyRelativePath;
                next.sha256 = entry.allySha256;
                next.remoteId = entry.allyRemoteId ?? undefined;
                next.bytesWritten = entry.allyBytesWritten ?? entry.bytesWritten;
              } else if (removed.has(entry.allyRelativePath)) {
                next.allyRelativePath = null;
                next.allySha256 = null;
                next.allyRemoteId = null;
                next.allyBytesWritten = null;
              }
            }
            await putJournalEntry(next);
            if (adapter.mode === 'downloads') {
              await logReplaceBlocked(failures.join('; '), entry.relativePath);
            } else {
              await log('warn', `PDF saved but original kept: ${failures.join('; ')}`);
            }
          };

          const unifyWithNativePdf = async (d: DeferredOffice) => {
            const { item, existing } = d;
            const refreshed = {
              s3ObjectKey: d.s3ObjectKey,
              etag: d.etag,
              lastModified: d.lastModified,
              httpContentLength: d.httpContentLength,
              finalFilename: d.resolvedFilename,
            };
            progress.skippedCount++;
            if (existing && existing.originalSynced && existing.relativePath) {
              if (existing.pdfUnification && OWNED_REPLACEABLE_STATES.has(existing.pdfUnification)) {
                // Revision of an item we stored earlier: the lecturer PDF now replaces our copy
                await replaceWithNativePdf({ ...existing, ...refreshed });
              } else {
                await putJournalEntry({ ...existing, ...refreshed, pdfUnification: 'replace_blocked', lastCheckedAt: Date.now() });
                await log('warn', `PDF saved but original kept: not a temporary copy (${existing.relativePath})`);
              }
              return;
            }
            const now = Date.now();
            await putJournalEntry({
              resourceKey: item.resourceKey,
              rid: item.rid,
              courseId: course.id,
              ...refreshed,
              relativePath: '',
              sha256: null,
              bytesWritten: 0,
              originalSynced: false,
              allyPdfStatus: 'skipped_native_pdf',
              allyRetryCount: 0,
              allyRelativePath: null,
              allySha256: null,
              pdfUnification: 'unified_by_native_pdf',
              syncedAt: existing?.syncedAt ?? now,
              lastCheckedAt: now,
              source: 'live',
            });
            if (existing?.pdfUnification !== 'unified_by_native_pdf') {
              await log('info', `Skipped ${d.resolvedFilename}: same content as the lecturer PDF in this section`);
            }
          };

          const unifyViaAllyFirst = async (d: DeferredOffice) => {
            const { item, existing, isRevision } = d;
            const keepsPdfPath =
              existing?.allyRelativePath &&
              (existing.pdfUnification === 'unified_by_ally_pdf' || existing.pdfUnification === 'replace_blocked');
            const pdfBase =
              (keepsPdfPath ? existing!.allyRelativePath : null) ??
              d.org.allyPdfRelativePath ??
              deriveAllyPdfPathFromOriginal(
                d.org.relativePath,
                false,
                adapter.maxRelativePathLength,
                adapter.maxSegmentLength
              ) ??
              `${d.org.relativePath}.pdf`;
            const pdfName = pdfBase.split('/').pop() || 'document.pdf';
            const pdfDir = directoryOfPath(pdfBase);
            const ownKeys = new Set([item.resourceKey, `${item.resourceKey}:ally`]);

            // In pdf_unified mode (`!allyAlwaysKeepCopy`), NEVER write `_Ally.pdf` / `_Ally2.pdf`
            // alongside an active native PDF or an identical file already occupying `pdfBase`.
            if (!isRevision && !config.allyAlwaysKeepCopy) {
              const existingPdfOwner = courseUsedPaths.get(pdfBase.toLowerCase());
              if (existingPdfOwner && !ownKeys.has(existingPdfOwner.key)) {
                if (!existingPdfOwner.isAllyPdf && activeCourseResourceKeys.has(existingPdfOwner.key)) {
                  await unifyWithNativePdf(d);
                  return;
                }
                if (d.s3ObjectKey && existingPdfOwner.s3ObjectKey === d.s3ObjectKey) {
                  await unifyWithNativePdf(d);
                  return;
                }
              }
              const s3Dup = findSameDirS3Dup(pdfDir, d.s3ObjectKey, item.resourceKey);
              if (s3Dup) {
                await unifyWithNativePdf(d);
                return;
              }
            }

            // Adopt pre-existing PDF at destination (natural or collision-disambiguated path) with zero Ally call & zero overwrite.
            const candidatePdfPath = pickPdfTargetPath(pdfBase, item.resourceKey, item.rid);
            if (!existing && !isRevision && !courseUsedPaths.has(candidatePdfPath.toLowerCase())) {
              const existingPdfProbe = await probeExistingAtDestination(candidatePdfPath);
              if (existingPdfProbe.exists) {
                const now = Date.now();
                registerCourseUsedPath(candidatePdfPath, {
                  sha256: null,
                  key: item.resourceKey,
                  isAllyPdf: true,
                  s3ObjectKey: d.s3ObjectKey,
                });
                await putJournalEntry({
                  resourceKey: item.resourceKey,
                  rid: item.rid,
                  courseId: course.id,
                  s3ObjectKey: d.s3ObjectKey,
                  etag: d.etag,
                  lastModified: d.lastModified,
                  httpContentLength: d.httpContentLength,
                  finalFilename: d.resolvedFilename,
                  relativePath: candidatePdfPath,
                  sha256: null,
                  bytesWritten: existingPdfProbe.bytes ?? 0,
                  originalSynced: true,
                  allyPdfStatus: 'synced',
                  allyRetryCount: 0,
                  allyRelativePath: candidatePdfPath,
                  allySha256: null,
                  allyRemoteId: existingPdfProbe.remoteId ?? null,
                  allyBytesWritten: existingPdfProbe.bytes ?? null,
                  pdfUnification: 'unified_by_ally_pdf',
                  syncedAt: now,
                  lastCheckedAt: now,
                  remoteId: existingPdfProbe.remoteId,
                  source: 'live',
                });
                progress.skippedCount++;
                await log(
                  'info',
                  `Adopted existing PDF for ${d.resolvedFilename} (already in destination; kept untouched)`,
                  candidatePdfPath
                );
                return;
              }
            }

            progress.currentStep = `${course.primaryCode}: PDF for ${d.resolvedFilename}`;
            emit();
            // Ally first, BEFORE the original is downloaded: it needs only the content hash and the size.
            // An unknown size (null) is checked again after the fallback download below.
            const ally = await requestAllyPdfStream(item, d.httpContentLength, pdfName);

            if (ally.kind === 'ok') {
              let pending: StreamSource | null = ally.opened.source;
              try {
                // Same-directory SHA-256 dedup before writing Ally PDF (eliminates `_Ally` / `_Ally2` duplicates)
                const dirHasHashes = (courseDirHashes.get(pdfDir.toLowerCase())?.size ?? 0) > 0;
                let sourceToWrite: StreamSource = ally.opened.source;
                if (
                  !isRevision &&
                  !config.allyAlwaysKeepCopy &&
                  dirHasHashes &&
                  (ally.opened.source.expectedBytes === undefined ||
                    ally.opened.source.expectedBytes <= DEDUP_BUFFER_CAP)
                ) {
                  const buffered = await bufferSmallStreamSource(ally.opened.source, DEDUP_BUFFER_CAP, signal);
                  if (buffered.kind === 'buffered') {
                    pending = null;
                    const sha = computeBytesSha256(buffered.bytes);
                    const hashDup = findSameDirHashDup(pdfDir, sha, item.resourceKey);
                    if (hashDup) {
                      await putJournalEntry({
                        resourceKey: item.resourceKey,
                        rid: item.rid,
                        courseId: course.id,
                        s3ObjectKey: d.s3ObjectKey,
                        etag: d.etag,
                        lastModified: d.lastModified,
                        httpContentLength: d.httpContentLength,
                        finalFilename: d.resolvedFilename,
                        relativePath: '',
                        sha256: sha,
                        bytesWritten: 0,
                        originalSynced: true,
                        allyPdfStatus: 'not_applicable',
                        allyRetryCount: 0,
                        allyRelativePath: null,
                        allySha256: null,
                        pdfUnification: 'not_applicable',
                        syncedAt: Date.now(),
                        lastCheckedAt: Date.now(),
                        source: 'live',
                      });
                      progress.skippedCount++;
                      await log(
                        'info',
                        `Skipped duplicate PDF for ${d.resolvedFilename} (identical PDF already in folder)`,
                        hashDup.path
                      );
                      return;
                    }
                    sourceToWrite = {
                      headerChunk: buffered.bytes,
                      restStream: null,
                      expectedBytes: buffered.bytes.byteLength,
                      mimeType: ally.opened.source.mimeType,
                    };
                  } else {
                    pending = buffered.source;
                    sourceToWrite = buffered.source;
                  }
                }

                const pdfPath = pickPdfTargetPath(pdfBase, item.resourceKey, item.rid);
                const w = await adapter.writeStream(pdfPath, sourceToWrite, signal);
                pending = null;
                registerCourseUsedPath(pdfPath, {
                  sha256: w.sha256,
                  key: item.resourceKey,
                  isAllyPdf: true,
                  s3ObjectKey: d.s3ObjectKey,
                });
                const now = Date.now();
                const unified: SyncJournalEntry = {
                  resourceKey: item.resourceKey,
                  rid: item.rid,
                  courseId: course.id,
                  // Office resource metadata, so in-place revision probes keep working
                  s3ObjectKey: d.s3ObjectKey,
                  etag: d.etag,
                  lastModified: d.lastModified,
                  httpContentLength: d.httpContentLength,
                  finalFilename: d.resolvedFilename,
                  relativePath: pdfPath,
                  sha256: w.sha256,
                  bytesWritten: w.bytesWritten,
                  originalSynced: true,
                  allyPdfStatus: 'synced',
                  allyRetryCount: 0,
                  allyRelativePath: pdfPath,
                  allySha256: w.sha256,
                  allyRemoteId: w.remoteId ?? null,
                  allyBytesWritten: w.bytesWritten,
                  pdfUnification: 'unified_by_ally_pdf',
                  syncedAt: now,
                  lastCheckedAt: now,
                  remoteId: w.remoteId,
                  source: 'live',
                };
                // A previously stored original (revision of a temporary/kept original) is removed only
                // after the PDF is written and journaled.
                const oldOriginal =
                  existing &&
                  existing.originalSynced &&
                  existing.relativePath &&
                  existing.relativePath !== existing.allyRelativePath &&
                  existing.relativePath.toLowerCase() !== pdfPath.toLowerCase()
                    ? existing
                    : null;
                if (oldOriginal) {
                  await putJournalEntry({
                    ...unified,
                    relativePath: oldOriginal.relativePath,
                    sha256: oldOriginal.sha256,
                    bytesWritten: oldOriginal.bytesWritten,
                    remoteId: oldOriginal.remoteId,
                    pdfUnification: 'replace_blocked',
                  });
                  const res =
                    oldOriginal.pdfUnification && OWNED_REPLACEABLE_STATES.has(oldOriginal.pdfUnification)
                      ? await tryDeleteOwned(oldOriginal.relativePath, oldOriginal.remoteId, oldOriginal.sha256, oldOriginal.bytesWritten)
                      : { removed: false, reason: 'not a temporary copy' };
                  if (res.removed) {
                    unregisterCourseUsedPath(oldOriginal.relativePath);
                    removeCourseFile(oldOriginal.relativePath);
                    await putJournalEntry(unified);
                  } else {
                    await logReplaceBlocked(res.reason, oldOriginal.relativePath);
                  }
                } else {
                  await putJournalEntry(unified);
                }
                if (isRevision) progress.updatedFilesCount++;
                else progress.newFilesCount++;
                progress.allyPdfsCount++;
                progress.bytesDownloaded += w.bytesWritten;
                pushRecent(pdfPath, w.bytesWritten, 'ally_pdf', w.remoteId);
                await log('info', `Saved ${d.resolvedFilename} as PDF only (Ally)`);
              } finally {
                if (pending) await cancelStreamSource(pending);
              }
              return;
            }

            // No PDF obtainable now: store the original (temporary when Ally may still succeed later)
            let transient = ally.kind === 'transient';
            let allyStatus: AllyPdfStatus = ally.kind === 'transient' ? 'pending_retry' : ally.status;
            let allyReason = ally.reason;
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
              if (opened.skipped === 'invalid_header' || opened.skipped === 'http_error') {
                progress.errorCount++;
              } else {
                progress.skippedCount++;
              }
              await appendSyncLog({
                timestamp: Date.now(),
                level:
                  opened.skipped === 'http_error'
                    ? 'error'
                    : opened.skipped === 'invalid_header'
                      ? 'warn'
                      : 'info',
                courseCode: course.primaryCode,
                message: `Skipped ${item.activityName}: ${opened.reason}`,
              });
              return;
            }
            let pending: StreamSource | null = opened.source;
            try {
              const org =
                opened.resolvedFilename === d.resolvedFilename ? d.org : organizeFor(item, opened.resolvedFilename);
              const targetPath = pickOriginalTargetPath(org.relativePath, item, existing, isRevision);
              if (!existing && !isRevision && !courseUsedPaths.has(targetPath.toLowerCase())) {
                const existingOrigProbe = await probeExistingAtDestination(targetPath);
                if (existingOrigProbe.exists) {
                  await cancelStreamSource(opened.source);
                  pending = null;
                  const now = Date.now();
                  registerCourseUsedPath(targetPath, {
                    sha256: null,
                    key: item.resourceKey,
                    isAllyPdf: false,
                    s3ObjectKey: opened.s3ObjectKey,
                  });
                  await putJournalEntry({
                    resourceKey: item.resourceKey,
                    rid: item.rid,
                    courseId: course.id,
                    s3ObjectKey: opened.s3ObjectKey,
                    etag: opened.etag,
                    lastModified: opened.lastModified,
                    httpContentLength: opened.httpContentLength,
                    finalFilename: opened.resolvedFilename,
                    relativePath: targetPath,
                    sha256: null,
                    bytesWritten: existingOrigProbe.bytes ?? 0,
                    originalSynced: true,
                    allyPdfStatus: 'not_applicable',
                    allyRetryCount: 0,
                    allyRelativePath: null,
                    allySha256: null,
                    pdfUnification: 'original_kept_permanent',
                    syncedAt: now,
                    lastCheckedAt: now,
                    remoteId: existingOrigProbe.remoteId,
                    source: 'live',
                  });
                  progress.skippedCount++;
                  await log(
                    'info',
                    `Adopted existing ${opened.resolvedFilename} (already in destination; kept untouched)`,
                    targetPath
                  );
                  return;
                }
              }
              const dirHasHashes = (courseDirHashes.get(org.directoryPath.toLowerCase())?.size ?? 0) > 0;
              let sourceToWrite: StreamSource = opened.source;
              if (
                !isRevision &&
                dirHasHashes &&
                (opened.source.expectedBytes === undefined || opened.source.expectedBytes <= DEDUP_BUFFER_CAP)
              ) {
                const buffered = await bufferSmallStreamSource(opened.source, DEDUP_BUFFER_CAP, signal);
                if (buffered.kind === 'buffered') {
                  pending = null;
                  const sha = computeBytesSha256(buffered.bytes);
                  const hashDup = findSameDirHashDup(org.directoryPath, sha, item.resourceKey);
                  if (hashDup) {
                    await putJournalEntry({
                      resourceKey: item.resourceKey,
                      rid: item.rid,
                      courseId: course.id,
                      s3ObjectKey: opened.s3ObjectKey,
                      etag: opened.etag,
                      lastModified: opened.lastModified,
                      httpContentLength: opened.httpContentLength,
                      finalFilename: opened.resolvedFilename,
                      relativePath: '',
                      sha256: sha,
                      bytesWritten: 0,
                      originalSynced: true,
                      allyPdfStatus: 'not_applicable',
                      allyRetryCount: 0,
                      allyRelativePath: null,
                      allySha256: null,
                      pdfUnification: 'not_applicable',
                      syncedAt: Date.now(),
                      lastCheckedAt: Date.now(),
                      source: 'live',
                    });
                    progress.skippedCount++;
                    await log(
                      'info',
                      `Skipped duplicate ${opened.resolvedFilename} (identical content already in folder)`,
                      hashDup.path
                    );
                    return;
                  }
                  sourceToWrite = {
                    headerChunk: buffered.bytes,
                    restStream: null,
                    expectedBytes: buffered.bytes.byteLength,
                    mimeType: opened.source.mimeType,
                  };
                } else {
                  pending = buffered.source;
                  sourceToWrite = buffered.source;
                }
              }
              const w = await adapter.writeStream(targetPath, sourceToWrite, signal);
              pending = null;
              registerCourseUsedPath(targetPath, {
                sha256: w.sha256,
                key: item.resourceKey,
                isAllyPdf: false,
                s3ObjectKey: opened.s3ObjectKey,
              });
              // Size was unknown up front (no Content-Length): a file over the Ally ceiling can never be
              // converted, so it is a permanent original, not a temporary one retried every sync.
              if (transient && d.httpContentLength === null && w.bytesWritten > ALLY_MAX_FILE_BYTES) {
                transient = false;
                allyStatus = 'unsupported_too_large';
                allyReason = `Original file (${Math.round(w.bytesWritten / (1024 * 1024))} MiB) exceeds Ally 100 MiB ceiling`;
              }
              // An outdated Ally PDF from before this revision stays recorded until the new PDF replaces it
              const staleAllyPath = keepsPdfPath ? existing!.allyRelativePath : null;
              const now = Date.now();
              let stored: SyncJournalEntry = {
                resourceKey: item.resourceKey,
                rid: item.rid,
                courseId: course.id,
                s3ObjectKey: opened.s3ObjectKey,
                etag: opened.etag,
                lastModified: opened.lastModified,
                httpContentLength: opened.httpContentLength,
                finalFilename: opened.resolvedFilename,
                relativePath: targetPath,
                sha256: w.sha256,
                bytesWritten: w.bytesWritten,
                originalSynced: true,
                allyPdfStatus: allyStatus,
                allyRetryCount: transient ? 1 : 0,
                allyRelativePath: staleAllyPath,
                allySha256: staleAllyPath ? existing!.allySha256 : null,
                allyRemoteId: staleAllyPath
                  ? (existing!.allyRemoteId ?? (existing!.relativePath === staleAllyPath ? existing!.remoteId : null) ?? null)
                  : null,
                allyBytesWritten: staleAllyPath
                  ? (existing!.allyBytesWritten ?? (existing!.relativePath === staleAllyPath ? existing!.bytesWritten : null))
                  : null,
                pdfUnification: transient ? 'pdf_pending' : 'original_kept_permanent',
                syncedAt: now,
                lastCheckedAt: now,
                remoteId: w.remoteId,
                source: 'live',
              };
              await putJournalEntry(stored);
              // No new PDF will ever replace the outdated one: remove it now (or keep both, replace_blocked)
              if (!transient && staleAllyPath) {
                stored = await cleanupStaleAllyPdf(stored);
                await putJournalEntry(stored);
              }
              if (isRevision) progress.updatedFilesCount++;
              else progress.newFilesCount++;
              progress.bytesDownloaded += w.bytesWritten;
              pushRecent(targetPath, w.bytesWritten, 'original', w.remoteId);
              await log(
                'info',
                transient
                  ? `Saved original ${opened.resolvedFilename} for now; it will be replaced by its PDF`
                  : `Kept original ${opened.resolvedFilename}: no PDF available`,
                allyReason
              );
            } finally {
              if (pending) await cancelStreamSource(pending);
            }
          };

          for (const d of deferredOffice) {
            if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
            const nativeMatch = hasSameContentPdf(d.item, d.resolvedFilename);

            progress.currentStep = `${course.primaryCode}: ${d.item.activityName.slice(0, 48)}`;
            emit();
            try {
              if (nativeMatch) await unifyWithNativePdf(d);
              else {
                try {
                  await unifyViaAllyFirst(d);
                } catch (firstErr) {
                  if (firstErr instanceof BridgeTabDisconnectedError && !signal?.aborted) {
                    await unifyViaAllyFirst(d);
                  } else {
                    throw firstErr;
                  }
                }
              }
            } catch (err) {
              if (isFatalBatchError(err, signal)) throw err;
              if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
              progress.errorCount++;
              await appendSyncLog({
                timestamp: Date.now(),
                level: 'error',
                courseCode: course.primaryCode,
                message: `Failed syncing ${d.item.activityName}`,
                detail: redactUrlQueries(err instanceof Error ? err.message : String(err)),
              });
            } finally {
              progress.completedItems++;
              emit();
            }
          }

          // Lecturer PDF uploaded after we stored the Office file (or its Ally PDF): keep only the lecturer PDF
          for (const { item, entry } of replaceableExisting) {
            if (!hasSameContentPdf(item, entry.finalFilename)) continue;
            const queued = allyCandidates.findIndex((c) => c.entry.resourceKey === entry.resourceKey);
            if (queued >= 0) allyCandidates.splice(queued, 1);
            try {
              await replaceWithNativePdf(entry);
            } catch (err) {
              if (isFatalBatchError(err, signal)) throw err;
              if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
              progress.errorCount++;
              await log('warn', `Failed replacing ${entry.finalFilename} with the lecturer PDF`, err instanceof Error ? err.message : String(err));
            }
          }

          // --- PHASE B: Blackboard Ally Tagged PDFs (strictly after all directory native PDFs are known) ---
          if (config.allyEnabled && allyCandidates.length > 0) {
            for (const cand of allyCandidates) {
              if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

              let pendingAllySource: StreamSource | null = null;
              try {
                const dirKey = directoryOfPath(cand.entry.relativePath).toLowerCase();
                const dirNativePdfs = nativePdfsByDir.get(dirKey) ?? [];
                // (Unify mode already handled lecturer PDFs with the stricter same-content check above)
                if (
                  !unify &&
                  !config.allyAlwaysKeepCopy &&
                  hasMatchingNativePdf(cand.entry.finalFilename, dirNativePdfs)
                ) {
                  await putJournalEntry({
                    ...cand.entry,
                    allyPdfStatus: 'skipped_native_pdf',
                  });
                  continue;
                }
                // Legacy entry retried in unify mode: a same-content lecturer PDF makes the Ally copy redundant
                if (unify && cand.entry.pdfUnification === undefined && hasSameContentPdf(cand.item, cand.entry.finalFilename)) {
                  await putJournalEntry({ ...cand.entry, allyPdfStatus: 'skipped_native_pdf' });
                  continue;
                }

                if (cand.entry.bytesWritten > ALLY_MAX_FILE_BYTES) {
                  await putAllyFailure(cand.entry, 'unsupported_too_large', cand.entry.allyRetryCount);
                  continue;
                }

                // Adopt pre-existing Ally PDF at destination (e.g. keep_both after switching destination) without overwriting
                if (
                  !cand.entry.allyRelativePath &&
                  cand.entry.pdfUnification !== 'pdf_pending' &&
                  !courseUsedPaths.has(cand.allyPdfRelativePath.toLowerCase())
                ) {
                  const existingAllyProbe = await probeExistingAtDestination(cand.allyPdfRelativePath);
                  if (existingAllyProbe.exists) {
                    registerCourseUsedPath(cand.allyPdfRelativePath, {
                      sha256: null,
                      key: `${cand.entry.resourceKey}:ally`,
                      isAllyPdf: true,
                      s3ObjectKey: null,
                    });
                    await putJournalEntry({
                      ...cand.entry,
                      allyPdfStatus: 'synced',
                      allyRetryCount: 0,
                      allyRelativePath: cand.allyPdfRelativePath,
                      allySha256: null,
                      allyRemoteId: existingAllyProbe.remoteId ?? null,
                      allyBytesWritten: existingAllyProbe.bytes ?? null,
                    });
                    await log(
                      'info',
                      `Adopted existing Ally PDF for ${cand.entry.finalFilename} (already in destination; kept untouched)`,
                      cand.allyPdfRelativePath
                    );
                    continue;
                  }
                }

                const contentHash = resolveAllyContentHash(allyCtx, {
                  rid: cand.item.rid,
                  url: cand.item.url,
                  domHash: cand.item.allyContentHash,
                });

                if (!contentHash) {
                  const nextRetry = cand.entry.allyRetryCount + 1;
                  await putAllyFailure(
                    cand.entry,
                    nextRetry >= ALLY_MAX_RETRY_SYNCS ? 'failed_permanent' : 'pending_retry',
                    nextRetry
                  );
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
                  await putAllyFailure(cand.entry, finalStatus, nextRetry);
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
                  await putAllyFailure(
                    cand.entry,
                    nextRetry >= ALLY_MAX_RETRY_SYNCS ? 'failed_permanent' : 'pending_retry',
                    nextRetry
                  );
                  continue;
                }
                pendingAllySource = pdfStream.source;

                // Never let an Ally PDF overwrite a different file (e.g. a lecturer's native
                // PDF in keep_both mode, or a native PDF from another section mapping to the same directory).
                const allyOwnerKey = `${cand.entry.resourceKey}:ally`;
                const isTakenByOther = (p: string) => {
                  const owner = courseUsedPaths.get(p.toLowerCase());
                  return Boolean(owner && owner.key !== allyOwnerKey && owner.key !== cand.entry.resourceKey);
                };
                if (unify && !config.allyAlwaysKeepCopy) {
                  const ownerAtBase = courseUsedPaths.get(cand.allyPdfRelativePath.toLowerCase());
                  if (
                    ownerAtBase &&
                    ownerAtBase.key !== allyOwnerKey &&
                    ownerAtBase.key !== cand.entry.resourceKey &&
                    !ownerAtBase.isAllyPdf &&
                    activeCourseResourceKeys.has(ownerAtBase.key)
                  ) {
                    await cancelStreamSource(pdfStream.source);
                    pendingAllySource = null;
                    await putJournalEntry({ ...cand.entry, allyPdfStatus: 'skipped_native_pdf' });
                    continue;
                  }
                }
                let allyTargetPath = cand.allyPdfRelativePath;
                if (isTakenByOther(allyTargetPath)) {
                  let n = 1;
                  do {
                    const tag = config.allyAlwaysKeepCopy
                      ? n === 1
                        ? 'Ally'
                        : `Ally${n}`
                      : n === 1 && cand.item.rid
                        ? `rid${cand.item.rid}`
                        : `v${n + 1}`;
                    allyTargetPath = disambiguateCollisionPath(
                      cand.allyPdfRelativePath,
                      tag,
                      adapter.maxRelativePathLength,
                      adapter.maxSegmentLength,
                      rootSegmentCount
                    );
                    n++;
                  } while (isTakenByOther(allyTargetPath) && n < 50);
                  if (isTakenByOther(allyTargetPath)) {
                    throw new Error(`No free path for Ally PDF derived from ${cand.entry.relativePath}`);
                  }
                }

                const allyDir = directoryOfPath(cand.allyPdfRelativePath);
                const allyDirHasHashes = (courseDirHashes.get(allyDir.toLowerCase())?.size ?? 0) > 0;
                let allySourceToWrite: StreamSource = pdfStream.source;
                if (
                  !config.allyAlwaysKeepCopy &&
                  allyDirHasHashes &&
                  (pdfStream.source.expectedBytes === undefined ||
                    pdfStream.source.expectedBytes <= DEDUP_BUFFER_CAP)
                ) {
                  const buffered = await bufferSmallStreamSource(pdfStream.source, DEDUP_BUFFER_CAP, signal);
                  if (buffered.kind === 'buffered') {
                    pendingAllySource = null;
                    const sha = computeBytesSha256(buffered.bytes);
                    const hashDup = findSameDirHashDup(allyDir, sha, cand.entry.resourceKey);
                    if (hashDup) {
                      let nextRelPath = cand.entry.relativePath;
                      let nextBytes = cand.entry.bytesWritten;
                      let nextRemoteId = cand.entry.remoteId;
                      if (cand.entry.pdfUnification === 'pdf_pending' && cand.entry.relativePath) {
                        const del = await tryDeleteOwned(
                          cand.entry.relativePath,
                          cand.entry.remoteId,
                          cand.entry.sha256,
                          cand.entry.bytesWritten
                        );
                        if (del.removed) {
                          unregisterCourseUsedPath(cand.entry.relativePath);
                          removeCourseFile(cand.entry.relativePath);
                          nextRelPath = '';
                          nextBytes = 0;
                          nextRemoteId = undefined;
                        }
                      }
                      await putJournalEntry({
                        ...cand.entry,
                        relativePath: nextRelPath,
                        bytesWritten: nextBytes,
                        remoteId: nextRemoteId,
                        allyPdfStatus: 'not_applicable',
                        allyRetryCount: 0,
                        ...(unify ? { pdfUnification: 'not_applicable' as const } : {}),
                        lastCheckedAt: Date.now(),
                      });
                      progress.skippedCount++;
                      await log(
                        'info',
                        `Skipped duplicate Ally PDF for ${cand.entry.finalFilename} (identical PDF already in folder)`,
                        hashDup.path
                      );
                      continue;
                    }
                    allySourceToWrite = {
                      headerChunk: buffered.bytes,
                      restStream: null,
                      expectedBytes: buffered.bytes.byteLength,
                      mimeType: pdfStream.source.mimeType,
                    };
                  } else {
                    pendingAllySource = buffered.source;
                    allySourceToWrite = buffered.source;
                  }
                }

                const pdfWrite = await adapter.writeStream(allyTargetPath, allySourceToWrite, signal);
                pendingAllySource = null;
                registerCourseUsedPath(allyTargetPath, {
                  sha256: pdfWrite.sha256,
                  key: allyOwnerKey,
                  isAllyPdf: true,
                  s3ObjectKey: null,
                });
                if (cand.entry.pdfUnification === 'pdf_pending') {
                  // Unify mode: the PDF is written and validated (%PDF-); swap out the temporary original.
                  // Journaled as replace_blocked before the delete, finalized to unified_by_ally_pdf after it.
                  await finishPendingSwap(cand.entry, allyTargetPath, {
                    sha256: pdfWrite.sha256,
                    remoteId: pdfWrite.remoteId,
                    bytesWritten: pdfWrite.bytesWritten,
                  });
                  // Align Popup header, badge & notification with the course row when Phase B updates a pending deck
                  progress.updatedFilesCount++;
                } else {
                  await putJournalEntry({
                    ...cand.entry,
                    allyPdfStatus: 'synced',
                    allyRetryCount: 0,
                    allyRelativePath: allyTargetPath,
                    allySha256: pdfWrite.sha256,
                    allyRemoteId: pdfWrite.remoteId ?? null,
                    allyBytesWritten: pdfWrite.bytesWritten,
                  });
                }

                progress.allyPdfsCount++;
                progress.bytesDownloaded += pdfWrite.bytesWritten;
                recordCourseFile(allyTargetPath, pdfWrite.remoteId);
                progress.recentFiles = [
                  {
                    path: allyTargetPath,
                    bytes: pdfWrite.bytesWritten,
                    kind: 'ally_pdf' as const,
                    timestamp: Date.now(),
                    ...(pdfWrite.remoteId ? { remoteId: pdfWrite.remoteId } : {}),
                  },
                  ...progress.recentFiles,
                ].slice(0, 10);
                emit();
              } catch (err) {
                if (isFatalBatchError(err, signal)) throw err;
                if (isTransientSyncNetworkError(err)) this.lastRunHadNetworkError = true;
                const nextRetry = cand.entry.allyRetryCount + 1;
                await putAllyFailure(
                  cand.entry,
                  nextRetry >= ALLY_MAX_RETRY_SYNCS ? 'failed_permanent' : 'pending_retry',
                  nextRetry
                );
                await appendSyncLog({
                  timestamp: Date.now(),
                  level: 'warn',
                  courseCode: course.primaryCode,
                  message: `Ally PDF failed for ${cand.entry.finalFilename} (will retry on next sync)`,
                  detail: redactUrlQueries(err instanceof Error ? err.message : String(err)),
                });
              } finally {
                if (pendingAllySource) await cancelStreamSource(pendingAllySource);
              }
            }
          }
        }
        sectionsCompleted = true;
        } finally {
          await flushPins(sectionsCompleted);
        }

        // Record clean per-course summary for the Popup (1 row per synced course + files for expandable dropdown)
        const courseDelta = Math.max(0, progress.newFilesCount + progress.updatedFilesCount - courseStartCount);
        const effectiveNew = courseDelta > 0 ? courseDelta : courseFileRefs.length;
        progress.courseSummaries = [
          ...(progress.courseSummaries ?? []),
          {
            courseId: course.id,
            courseCode: course.primaryCode,
            courseTitle: course.cleanTitle,
            newFilesCount: effectiveNew,
            files: courseFileRefs.map((f) => f.path),
            fileRefs: [...courseFileRefs],
            ...(courseRemovedFiles.length > 0 ? { removedFiles: [...courseRemovedFiles] } : {}),
          },
        ];
        emit();
      }

      progress.status = progress.errorCount > 0 ? 'partial_error' : 'up_to_date';
      progress.currentCourse = null;
      progress.currentStep =
        progress.errorCount > 0
          ? `Sync finished with ${progress.errorCount} error(s)`
          : 'Sync complete';
      progress.finishedAt = Date.now();
      // Advance lastSuccessAt on clean runs OR non-network partial_error runs where items were synced/checked
      // so a single broken lecturer 404 link never freezes Last Synced forever.
      const madeCleanProgress =
        progress.errorCount === 0 ||
        (!this.lastRunHadNetworkError &&
          progress.newFilesCount + progress.updatedFilesCount + progress.skippedCount > 0);
      if (madeCleanProgress) {
        progress.lastSuccessAt = progress.finishedAt;
      }

      await appendSyncLog({
        timestamp: Date.now(),
        level: progress.errorCount > 0 ? 'warn' : 'success',
        message: `Sync complete: ${progress.newFilesCount} new, ${progress.updatedFilesCount} updated, ${progress.allyPdfsCount} Ally PDFs${progress.errorCount > 0 ? `, ${progress.errorCount} errors` : ''}`,
      });
      emit();
      return progress;
    } catch (err) {
      if (isFsaaPermissionError(err)) {
        progress.status = 'needs_folder_permission';
        progress.currentCourse = null;
        progress.finishedAt = Date.now();
        progress.errorMessage = 'Local folder write permission was revoked. Re-authorize your folder in Settings.';
        await appendSyncLog({
          timestamp: Date.now(),
          level: 'warn',
          message: progress.errorMessage,
        }).catch(() => {});
        emit();
        return progress;
      }
      throw err;
    } finally {
      await adapter.endBatch?.();
    }
  }
}
