import {
  ALLY_MAX_RETRY_SYNCS,
  INITIAL_PROGRESS,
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
  DiscoveredCourse,
  DiscoveredItem,
  SyncConfig,
  SyncJournalEntry,
  SyncProgressState,
} from '../shared/types';
import type { StorageAdapter, StreamSource } from '../storage/adapter';
import {
  hasMatchingNativePdf,
  isAllyConvertibleExtension,
  refreshAllyCourseContext,
  requestAllyTaggedPdfUrl,
  resolveAllyContentHash,
} from './allyClient';
import { discoverEnrolledCourses } from './courseDiscovery';
import { parseCourse } from './courseParser';
import { splitFilenameExt } from './filenameResolver';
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
import { SyncAuthError, preflightMoodleSession } from './sessionDetector';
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

/**
 * Buffers a small StreamSource (used strictly for tiny Homework blank templates when
 * creating an immutable Candidate Number clone in the same pass without double-fetching).
 */
async function bufferSmallStreamSource(source: StreamSource): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [source.headerChunk];
  let total = source.headerChunk.byteLength;
  if (source.restStream) {
    const reader = source.restStream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          chunks.push(value);
          total += value.byteLength;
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

  constructor(private readonly deps: SyncEngineDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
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
    if (preflight.status !== 'OK' || !preflight.html) {
      throw new Error(preflight.detail ?? 'Network error connecting to UCL Moodle');
    }

    const ajax = new MoodleAjaxClient({
      fetchImpl: this.fetchImpl,
      initialSesskey: extractSesskey(preflight.html),
    });

    // 3. Discover enrolled courses if needed or refresh catalog
    progress.currentStep = 'Discovering enrolled courses...';
    emit();
    let catalog = config.discoveredCourses;
    if (catalog.length === 0 || forceVerify) {
      catalog = await discoverEnrolledCourses(ajax, preflight.html, signal);
      await this.deps.onCoursesDiscovered?.(catalog);
    }

    // Select target courses (active in-progress enabled by default unless user toggled)
    const enabledCourses = catalog.filter((c) => {
      if (options.courseIds && options.courseIds.length > 0) {
        return options.courseIds.includes(c.id);
      }
      const pref = config.coursePreferences[c.id];
      return pref ? pref.enabled : c.isInProgress;
    });

    if (enabledCourses.length === 0) {
      progress.status = 'up_to_date';
      progress.finishedAt = Date.now();
      progress.lastSuccessAt = progress.finishedAt;
      progress.currentStep = 'No active courses selected';
      emit();
      return progress;
    }

    // Assign stable course root folders
    let creditIdx = 0;
    let supportIdx = 0;
    const coursePlans = enabledCourses.map((course) => {
      const pref = config.coursePreferences[course.id];
      const effectiveCat = pref?.categoryOverride ?? course.categoryType;
      const idx = effectiveCat === 'support' ? ++supportIdx : ++creditIdx;
      const rootFolder = buildCourseRootFolder(
        course,
        config.namingPreset,
        effectiveCat === 'credit' ? idx : 0,
        effectiveCat === 'support' ? idx : 0,
        pref?.categoryOverride,
        pref?.customFolderName
      );
      return { course, rootFolder };
    });

    if (mode === 'sync') {
      await adapter.beginBatch?.();
    }

    try {
      for (const { course, rootFolder } of coursePlans) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

        progress.currentCourse = `${course.primaryCode} — ${course.cleanTitle}`;
        progress.currentStep = `Scanning ${course.primaryCode}...`;
        emit();

        const parsed = await parseCourse({
          courseId: course.id,
          includeAssignmentFeedback: config.includeAssignmentFeedback,
          ajax,
          rateLimiter: this.rateLimiter,
          fetchImpl: this.fetchImpl,
          signal,
        });

        let allyCtx = parsed.allyContext;
        progress.totalItems += parsed.items.length;
        emit();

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
          const sectionNativePdfFilenames: string[] = [];
          const sectionUsedPaths = new Map<string, { sha256: string | null; key: string }>();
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

            // Check in-place revision via zero-body aborted-GET probe for cached entries
            if (existing && existing.originalSynced) {
              const checkWindow = shouldProbeCachedEntry(existing, config.revisionCheckWindow, forceVerify);
              if (checkWindow) {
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
                    // Refresh lastCheckedAt silently
                    await putJournalEntry({ ...existing, lastCheckedAt: Date.now() });
                  }
                }
              }

              // Also check destination existence when forceVerify is requested (skip for legacy_import)
              if (!needsDownload && forceVerify && existing.source !== 'legacy_import' && existing.relativePath) {
                const existsAtDest = await adapter.fileExists(existing.relativePath, existing.remoteId);
                if (!existsAtDest) needsDownload = true;
              }
            }

            if (!needsDownload && existing) {
              const { ext } = splitFilenameExt(existing.finalFilename);
              if (ext.toLowerCase() === '.pdf') {
                sectionNativePdfFilenames.push(existing.finalFilename);
              }
              if (existing.relativePath) {
                sectionUsedPaths.set(existing.relativePath.toLowerCase(), {
                  sha256: existing.sha256,
                  key: existing.resourceKey,
                });
              }

              // Queue Ally retry if original exists & Ally PDF is still pending_retry
              if (
                config.allyEnabled &&
                isAllyConvertibleExtension(ext) &&
                existing.allyPdfStatus === 'pending_retry' &&
                existing.allyRetryCount < ALLY_MAX_RETRY_SYNCS &&
                existing.relativePath
              ) {
                const org = organizeItemPath({
                  course,
                  courseRootFolder: rootFolder,
                  item,
                  resolvedFilename: existing.finalFilename,
                  preset: config.namingPreset,
                  candidateNumber: config.candidateNumber,
                  allyAlwaysKeepCopy: config.allyAlwaysKeepCopy,
                  maxRelativePathLength: adapter.maxRelativePathLength,
                  maxSegmentLength: adapter.maxSegmentLength,
                });
                if (org.allyPdfRelativePath) {
                  allyCandidates.push({
                    item,
                    entry: existing,
                    allyPdfRelativePath: org.allyPdfRelativePath,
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
              });
              const { ext } = splitFilenameExt(probe.resolvedFilename);
              if (ext.toLowerCase() === '.pdf') {
                sectionNativePdfFilenames.push(probe.resolvedFilename);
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
              });

              let targetPath = org.relativePath;
              const collision = sectionUsedPaths.get(targetPath.toLowerCase());
              if (collision && collision.key !== item.resourceKey) {
                targetPath = disambiguateCollisionPath(
                  targetPath,
                  item.rid ? `rid${item.rid}` : 'v2',
                  adapter.maxRelativePathLength,
                  adapter.maxSegmentLength
                );
              }

              // Only buffer tiny homework blank templates if Candidate Copy doesn't exist yet
              const needCandidateCopy =
                Boolean(org.candidateCopyRelativePath) &&
                !(await hasCandidateCopy(org.candidateCopyRelativePath!));

              let writeRes;
              let templateBytesForCandidate: Uint8Array | null = null;
              if (needCandidateCopy && (opened.httpContentLength ?? 0) <= 5 * 1024 * 1024) {
                templateBytesForCandidate = await bufferSmallStreamSource(opened.source);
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

              sectionUsedPaths.set(targetPath.toLowerCase(), {
                sha256: writeRes.sha256,
                key: item.resourceKey,
              });

              const { ext } = splitFilenameExt(opened.resolvedFilename);
              if (ext.toLowerCase() === '.pdf') {
                sectionNativePdfFilenames.push(opened.resolvedFilename);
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

              if (convertible && config.allyEnabled && org.allyPdfRelativePath) {
                allyCandidates.push({
                  item,
                  entry: newEntry,
                  allyPdfRelativePath: org.allyPdfRelativePath,
                });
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
              if (err instanceof SyncAuthError || signal?.aborted) throw err;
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

          // --- PHASE B: Blackboard Ally Tagged PDFs (strictly after all section native PDFs are known) ---
          if (mode === 'sync' && config.allyEnabled && allyCandidates.length > 0) {
            for (const cand of allyCandidates) {
              if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

              if (
                !config.allyAlwaysKeepCopy &&
                hasMatchingNativePdf(cand.entry.finalFilename, sectionNativePdfFilenames)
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
                  allyCtx = await refreshAllyCourseContext(course.id, this.fetchImpl, signal);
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

      // Dirty-hash-gated Master INDEX.md & SHA-256 Manifest
      if (mode === 'sync' && (config.generateIndexMd || config.namingPreset === 'ucl_strict')) {
        const allEntries = await getAllJournalEntries();
        const { masterIndex, masterManifest } = buildMasterIndexAndManifest(coursePlans, allEntries);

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

      progress.status = 'up_to_date';
      progress.currentCourse = null;
      progress.currentStep = mode === 'scan' ? 'Scan preview complete' : 'Sync complete';
      progress.finishedAt = Date.now();
      if (mode === 'sync') {
        progress.lastSuccessAt = progress.finishedAt;
      }

      await appendSyncLog({
        timestamp: Date.now(),
        level: 'success',
        message:
          mode === 'scan'
            ? `Scan complete: ${progress.scanPreview?.filter((i) => i.status === 'new' || i.status === 'modified').length ?? 0} new/updated items found`
            : `Sync complete: ${progress.newFilesCount} new, ${progress.updatedFilesCount} updated, ${progress.allyPdfsCount} Ally PDFs`,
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
