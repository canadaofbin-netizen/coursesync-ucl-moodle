import {
  ALLY_MAX_RETRY_SYNCS,
  COURSE_CATALOG_TTL_MS,
  INITIAL_PROGRESS,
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
  onCoursePreferencesUpdated?: (prefs: Record<number, CoursePreference>) => Promise<void>;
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
  return clampRelativePath(dir ? `${dir}/${pdfName}` : pdfName, maxRelativePathLength, maxSegmentLength);
}

/**
 * Buffers a small StreamSource (used strictly for tiny <= 5 MiB Homework blank templates when
 * creating an immutable Candidate Number clone in the same pass without double-fetching).
 * Enforces a hard byte cap & AbortSignal to guarantee zero OOM risk on chunked responses.
 */
async function bufferSmallStreamSource(
  source: StreamSource,
  maxBytes = 5 * 1024 * 1024,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [source.headerChunk];
  let total = source.headerChunk.byteLength;
  if (total > maxBytes) {
    await source.restStream?.cancel().catch(() => {});
    throw new Error(`Template exceeded ${maxBytes} B Candidate Copy buffer cap`);
  }
  if (source.restStream) {
    const reader = source.restStream.getReader();
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Template exceeded ${maxBytes} B Candidate Copy buffer cap`);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return combined;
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

    const updatedPrefs: Record<number, CoursePreference> = { ...config.coursePreferences };
    let prefsChanged = false;
    let creditIdx = 0;
    let supportIdx = 0;

    const allActiveCoursePlans: Array<{
      course: DiscoveredCourse;
      rootFolder: string;
      effectiveCategory: CourseCategoryType;
    }> = allEnabledCourses.map((course) => {
      const pref = updatedPrefs[course.id];
      const effectiveCat: CourseCategoryType = pref?.categoryOverride ?? course.categoryType;
      const idx = effectiveCat === 'support' ? ++supportIdx : ++creditIdx;

      let rootFolder: string;
      if (pref?.customFolderName && pref.customFolderName.trim()) {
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
          updatedPrefs[course.id] = {
            ...(pref ?? {}),
            courseId: course.id,
            enabled: pref ? pref.enabled : course.isInProgress,
            assignedFolderName: rootFolder,
          };
          prefsChanged = true;
        }
      }
      return { course, rootFolder, effectiveCategory: effectiveCat };
    });

    // Include explicitly requested courses (even if currently toggled off) when `options.courseIds` is provided
    const targetCoursePlans =
      options.courseIds && options.courseIds.length > 0
        ? options.courseIds
            .map((cid) => {
              const existingPlan = allActiveCoursePlans.find((p) => p.course.id === cid);
              if (existingPlan) return existingPlan;
              const found = catalog.find((c) => c.id === cid);
              if (!found) return null;
              const pref = updatedPrefs[found.id];
              const effectiveCat: CourseCategoryType = pref?.categoryOverride ?? found.categoryType;
              const idx = effectiveCat === 'support' ? ++supportIdx : ++creditIdx;
              const rootFolder =
                pref?.customFolderName?.trim() ||
                (config.namingPreset === 'ucl_strict' && pref?.assignedFolderName) ||
                buildCourseRootFolder(
                  found,
                  config.namingPreset,
                  effectiveCat === 'credit' ? idx : 0,
                  effectiveCat === 'support' ? idx : 0,
                  effectiveCat
                );
              return { course: found, rootFolder, effectiveCategory: effectiveCat };
            })
            .filter((p): p is NonNullable<typeof p> => p !== null)
        : allActiveCoursePlans;

    if (prefsChanged && mode === 'sync') {
      await this.deps.onCoursePreferencesUpdated?.(updatedPrefs);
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

            // Open single-pass validated streaming download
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

              // Guard against large media whose Content-Length wasn't probed beforehand
              if (
                isLargeMediaSkipped(
                  opened.resolvedFilename,
                  opened.httpContentLength,
                  config.skipLargeMedia,
                  config.maxMediaSizeBytes
                )
              ) {
                await opened.source.restStream?.cancel().catch(() => {});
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

              // Only buffer tiny homework blank templates with known Content-Length <= 5 MiB
              const needCandidateCopy =
                Boolean(org.candidateCopyRelativePath) &&
                !(await hasCandidateCopy(org.candidateCopyRelativePath!));

              let writeRes;
              let templateBytesForCandidate: Uint8Array | null = null;
              if (
                needCandidateCopy &&
                opened.httpContentLength !== null &&
                opened.httpContentLength <= 5 * 1024 * 1024
              ) {
                templateBytesForCandidate = await bufferSmallStreamSource(
                  opened.source,
                  5 * 1024 * 1024,
                  signal
                );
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
                writeRes = await adapter.writeStream(targetPath, opened.source, signal);
              }

              courseUsedPaths.set(targetPath.toLowerCase(), {
                sha256: writeRes.sha256,
                key: item.resourceKey,
              });

              const { ext } = splitFilenameExt(opened.resolvedFilename);
              if (ext.toLowerCase() === '.pdf') {
                recordNativePdf(targetPath, opened.resolvedFilename);
              }

              // Create-once Candidate Number anonymous submission copy (NEVER overwrites!)
              if (org.candidateCopyRelativePath && templateBytesForCandidate) {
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
              } else if (isRevision && org.candidateCopyRelativePath) {
                await appendSyncLog({
                  timestamp: Date.now(),
                  level: 'info',
                  courseCode: course.primaryCode,
                  message: `Upstream template updated; preserved existing ${org.candidateCopyRelativePath} untouched`,
                });
              }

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
            }
          }

          // --- PHASE B: Blackboard Ally Tagged PDFs (strictly after all directory native PDFs are known) ---
          if (mode === 'sync' && config.allyEnabled && allyCandidates.length > 0) {
            for (const cand of allyCandidates) {
              if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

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
                    allyCtx = mergeAllyContexts(allyCtx, refreshed);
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

                const pdfWrite = await adapter.writeStream(cand.allyPdfRelativePath, pdfStream.source, signal);
                await putJournalEntry({
                  ...cand.entry,
                  allyPdfStatus: 'synced',
                  allyRelativePath: cand.allyPdfRelativePath,
                  allySha256: pdfWrite.sha256,
                });

                progress.allyPdfsCount++;
                progress.bytesDownloaded += pdfWrite.bytesWritten;
                progress.recentFiles = [
                  {
                    path: cand.allyPdfRelativePath,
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
              }
            }
          }
        }

        // Dirty-hash-gated per-course INDEX.md (when enabled or UCL Strict preset active)
        if (mode === 'sync' && (config.generateIndexMd || config.namingPreset === 'ucl_strict')) {
          const courseEntries = await getJournalByCourse(course.id);
          const idxDoc = buildCourseIndexMarkdown(course, rootFolder, courseEntries);
          const prevHash = await getIndexHash(idxDoc.relativePath);
          if (forceRebuildIndex || prevHash?.contentHash !== idxDoc.inventoryHash) {
            const w = await adapter.writeText(idxDoc.relativePath, idxDoc.content);
            await putIndexHash({
              path: idxDoc.relativePath,
              contentHash: idxDoc.inventoryHash,
              remoteId: w.remoteId,
              updatedAt: Date.now(),
            });
          }
        }
      }

      // Dirty-hash-gated Master INDEX.md & SHA-256 Manifest across ALL active courses
      if (mode === 'sync' && (config.generateIndexMd || config.namingPreset === 'ucl_strict')) {
        const allEntries = await getAllJournalEntries();
        const { masterIndex, masterManifest } = buildMasterIndexAndManifest(allActiveCoursePlans, allEntries);

        const prevMaster = await getIndexHash(masterIndex.relativePath);
        if (forceRebuildIndex || prevMaster?.contentHash !== masterIndex.inventoryHash) {
          const w = await adapter.writeText(masterIndex.relativePath, masterIndex.content);
          await putIndexHash({
            path: masterIndex.relativePath,
            contentHash: masterIndex.inventoryHash,
            remoteId: w.remoteId,
            updatedAt: Date.now(),
          });
        }

        const prevMan = await getIndexHash(masterManifest.relativePath);
        if (forceRebuildIndex || prevMan?.contentHash !== masterManifest.inventoryHash) {
          const w = await adapter.writeText(masterManifest.relativePath, masterManifest.content);
          await putIndexHash({
            path: masterManifest.relativePath,
            contentHash: masterManifest.inventoryHash,
            remoteId: w.remoteId,
            updatedAt: Date.now(),
          });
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
