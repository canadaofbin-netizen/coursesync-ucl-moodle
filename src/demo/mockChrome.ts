import {
  computeNextAutoAlarmTimestamp,
  computeNextDailyAlarmTimestamp,
  computeNextOnceDailyAlarmTimestamp,
} from '../background/scheduler';
import {
  DEFAULT_CONFIG,
  INITIAL_PROGRESS,
  MAX_LOCAL_RELATIVE_PATH_LENGTH,
  MAX_LOCAL_SEGMENT_LENGTH,
  STORAGE_KEYS,
} from '../shared/constants';
import { appendSyncLog, clearAllDbStores } from '../shared/db';
import type {
  CoursePreference,
  CoursePreferencePatch,
  DiscoveredCourse,
  DiscoveredItem,
  ScanPreviewItem,
  SyncConfig,
  SyncProgressState,
  UiToSwMessage,
} from '../shared/types';
import { buildCourseRootFolder, organizeItemPath } from '../core/fileOrganizer';
import { buildSmartCourseRoot } from '../core/smartHierarchy';
import { mustKeepOriginalFilename } from '../core/filenameNormalizer';
import { applyGoogleConfigPatch, mergeCoursePreference, resolveFormatPatch } from '../shared/configMigration';

export const DEMO_COURSES: DiscoveredCourse[] = [
  {
    id: 101,
    fullname: 'MODU0001_26-27: Research Methods (Term 1)',
    shortname: 'MODU0001_26-27',
    viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=101',
    courseCategory: 'Faculty Modules',
    hidden: false,
    isInProgress: true,
    codes: ['MODU0001'],
    primaryCode: 'MODU0001',
    academicYear: '26/27',
    cleanTitle: 'Research Methods',
    categoryType: 'credit',
    term: 'term_1',
    startDate: 1790553600, // 2026-09-28
    endDate: 1797552000, // 2026-12-18
  },
  {
    id: 102,
    fullname: 'MODU0002_26-27: Data Analysis & Methods',
    shortname: 'MODU0002_26-27',
    viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=102',
    courseCategory: 'Faculty Modules',
    hidden: false,
    isInProgress: true,
    codes: ['MODU0002'],
    primaryCode: 'MODU0002',
    academicYear: '26/27',
    cleanTitle: 'Data Analysis & Methods',
    categoryType: 'credit',
    term: null,
    startDate: 1790553600, // 2026-09-28 (full year, inferred from dates)
    endDate: 1812758400, // 2027-06-12
  },
  {
    id: 103,
    fullname: 'MODU0003_26-27: Project Seminar',
    shortname: 'MODU0003_26-27',
    viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=103',
    courseCategory: 'Faculty Modules',
    hidden: false,
    isInProgress: true,
    codes: ['MODU0003'],
    primaryCode: 'MODU0003',
    academicYear: '26/27',
    cleanTitle: 'Project Seminar',
    categoryType: 'credit',
    term: null,
    startDate: 1799625600, // 2027-01-11 (Term 2, inferred from dates)
    endDate: 1806019200, // 2027-03-26
  },
  {
    id: 104,
    fullname: 'Department Student Support Hub',
    shortname: 'DEPTTUT1',
    viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=104',
    courseCategory: 'Department Support',
    hidden: false,
    isInProgress: true,
    codes: ['DEPTTUT1'],
    primaryCode: 'DEPTTUT1',
    academicYear: null,
    cleanTitle: 'Department Student Support Hub',
    categoryType: 'support',
    term: null,
    startDate: null,
    endDate: null,
  },
  {
    id: 105,
    fullname: 'MODU0004_25-26: Academic Foundations (Archived)',
    shortname: 'MODU0004_25-26',
    viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=105',
    courseCategory: 'Faculty Modules',
    hidden: false,
    isInProgress: false,
    codes: ['MODU0004'],
    primaryCode: 'MODU0004',
    academicYear: '25/26',
    cleanTitle: 'Academic Foundations',
    categoryType: 'credit',
    term: null,
    startDate: 1759104000, // 2025-09-29
    endDate: 1765497600, // 2025-12-12
  },
];

interface SampleMoodleFile {
  item: DiscoveredItem;
  resolvedFilename: string;
  bytes: number;
  hasNativeSiblingPdf?: boolean;
}

const SAMPLE_FILES: SampleMoodleFile[] = [
  {
    item: {
      resourceKey: 'rid:2001',
      rid: '2001',
      courseId: 101,
      sectionNumber: 1,
      sectionTitle: 'Week 1: Course Overview',
      kind: 'resource',
      activityName: 'Lecture 1 Slides',
      folderName: null,
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=2001',
      allyContentHash: 'ally_2001',
    },
    resolvedFilename: 'Lecture01_Overview.pptx',
    bytes: 4_420_000,
  },
  {
    item: {
      resourceKey: 'rid:2002',
      rid: '2002',
      courseId: 101,
      sectionNumber: 1,
      sectionTitle: 'Week 1: Course Overview',
      kind: 'folder_file',
      activityName: 'Essential Readings',
      folderName: 'Readings',
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/pluginfile.php/2002/Seminar_Reading_Ch1.pdf',
      allyContentHash: null,
    },
    resolvedFilename: 'Seminar_Reading_Ch1.pdf',
    bytes: 1_280_000,
  },
  {
    item: {
      resourceKey: 'rid:2003',
      rid: '2003',
      courseId: 101,
      sectionNumber: 2,
      sectionTitle: 'Week 2: Coursework & Practical Lab',
      kind: 'assign_intro',
      activityName: 'Coursework 1 Brief',
      folderName: null,
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/mod/coursework/view.php?id=2003',
      allyContentHash: null,
    },
    resolvedFilename: 'CW1_Brief_and_Rubric.pdf',
    bytes: 385_000,
  },
  {
    item: {
      resourceKey: 'rid:2004',
      rid: '2004',
      courseId: 102,
      sectionNumber: 1,
      sectionTitle: 'Week 1: Methods & Practice',
      kind: 'resource',
      activityName: 'Week 1 Lecture Deck',
      folderName: null,
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=2004',
      allyContentHash: 'ally_2004',
    },
    resolvedFilename: 'Week1_Methods_Slides.pptx',
    bytes: 12_582_912,
  },
  {
    item: {
      resourceKey: 'rid:2005',
      rid: '2005',
      courseId: 102,
      sectionNumber: 1,
      sectionTitle: 'Week 1: Methods & Practice',
      kind: 'resource',
      activityName: 'Week 1 Homework Blank Template',
      folderName: null,
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=2005',
      allyContentHash: null,
    },
    resolvedFilename: 'Week1_homework_blank.Rmd',
    bytes: 18_400,
  },
  {
    item: {
      resourceKey: 'rid:2006',
      rid: '2006',
      courseId: 102,
      sectionNumber: 1,
      sectionTitle: 'Week 1: Methods & Practice',
      kind: 'book_pluginfile',
      activityName: 'Lab Dataset',
      folderName: null,
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/mod/book/view.php?id=2006',
      allyContentHash: null,
    },
    resolvedFilename: 'sample_dataset.csv',
    bytes: 294_000,
  },
  {
    item: {
      resourceKey: 'rid:2007',
      rid: '2007',
      courseId: 103,
      sectionNumber: 1,
      sectionTitle: 'Week 1: Seminar Introduction',
      kind: 'resource',
      activityName: 'Seminar Slides',
      folderName: null,
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=2007',
      allyContentHash: 'ally_2007',
    },
    resolvedFilename: 'Week01_Seminar_Slides.pptx',
    bytes: 3_110_000,
    hasNativeSiblingPdf: true,
  },
  {
    item: {
      resourceKey: 'rid:2008',
      rid: '2008',
      courseId: 103,
      sectionNumber: 1,
      sectionTitle: 'Week 1: Seminar Introduction',
      kind: 'resource',
      activityName: 'Seminar Slides (PDF)',
      folderName: null,
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=2008',
      allyContentHash: null,
    },
    resolvedFilename: 'Week01_Seminar_Slides.pdf',
    bytes: 1_040_000,
  },
];

type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string
) => void;

export interface VirtualFileEntry {
  path: string;
  bytes: number;
  kind: 'original' | 'ally_pdf' | 'candidate_copy' | 'index';
}

export interface DemoController {
  getVirtualFiles: () => VirtualFileEntry[];
  getConfig: () => SyncConfig;
  subscribe: (fn: () => void) => () => void;
  setScenario: (
    scenario: 'ready' | 'day0' | 'sync_now' | 'needs_login' | 'needs_verification' | 'needs_folder'
  ) => void;
}

function buildDefaultPrefs(_courses: DiscoveredCourse[]): Record<number, CoursePreference> {
  // Mirror Service Worker: leave `enabled` omitted (Auto) so courses follow `course.isInProgress`.
  return {};
}

function stripFolderPins(
  prefs: Record<number, CoursePreference>
): Record<number, CoursePreference> {
  const out: Record<number, CoursePreference> = {};
  for (const [k, pref] of Object.entries(prefs)) {
    if (!pref) continue;
    const {
      sectionFolderNames: _dropSec,
      pinnedSmartRoot: _dropRoot,
      assignedFolderName: _dropAssigned,
      ...rest
    } = pref;
    out[Number(k)] = rest;
  }
  return out;
}

export function installDemoChromeMock(
  onOpenOptions: () => void,
  opts: { initialScenario?: 'day0' | 'ready' } = {}
): DemoController {
  const storageListeners = new Set<StorageChangeListener>();
  const uiSubscribers = new Set<() => void>();
  let cancelCurrentRun = false;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;

  const startInDay0 = opts.initialScenario === 'day0';
  let config: SyncConfig = startInDay0
    ? {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: false,
        onboardingStep: 1,
        discoveredCourses: [],
        lastCourseDiscoveryAt: null,
        coursePreferences: {},
      }
    : {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        onboardingStep: 4,
        discoveredCourses: DEMO_COURSES,
        lastCourseDiscoveryAt: Date.now(),
        coursePreferences: buildDefaultPrefs(DEMO_COURSES),
      };

  // Provide a lightweight simulated folder picker in HTTP demo contexts where native FSAA is unavailable
  if (typeof window !== 'undefined' && typeof window.showDirectoryPicker !== 'function') {
    let pickCounter = 0;
    (window as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker =
      async () => {
        pickCounter++;
        const name = pickCounter === 1 ? 'UCL_Coursework_Folder' : `UCL_Notes_${pickCounter}`;
        return {
          kind: 'directory',
          name,
          queryPermission: async () => 'granted',
          requestPermission: async () => 'granted',
          isSameEntry: async () => false,
        };
      };
  }

  let progress: SyncProgressState = { ...INITIAL_PROGRESS };
  let virtualFiles: VirtualFileEntry[] = [];
  const syncedKeys = new Set<string>();

  const notifySubscribers = () => {
    for (const fn of uiSubscribers) fn();
  };

  const emitConfigChange = (prev: SyncConfig, next: SyncConfig) => {
    config = next;
    for (const listener of storageListeners) {
      listener({ [STORAGE_KEYS.CONFIG]: { oldValue: prev, newValue: next } }, 'local');
    }
    notifySubscribers();
  };

  const emitProgressChange = (next: SyncProgressState) => {
    const prev = progress;
    progress = next;
    for (const listener of storageListeners) {
      listener({ [STORAGE_KEYS.PROGRESS]: { oldValue: prev, newValue: next } }, 'session');
    }
    notifySubscribers();
  };

  function planEnabledFiles(currentCfg: SyncConfig) {
    const enabledCourses = currentCfg.discoveredCourses.filter((c) => {
      const pref = currentCfg.coursePreferences[c.id];
      return typeof pref?.enabled === 'boolean' ? pref.enabled : c.isInProgress;
    });

    let creditIdx = 0;
    let supportIdx = 0;
    const courseRoots = new Map<number, { course: DiscoveredCourse; root: string }>();
    for (const c of enabledCourses) {
      const pref = currentCfg.coursePreferences[c.id];
      const cat = pref?.categoryOverride ?? c.categoryType;
      if (cat === 'credit') creditIdx++;
      else supportIdx++;
      const root =
        currentCfg.namingPreset === 'smart_hierarchy'
          ? buildSmartCourseRoot({
              course: c,
              effectiveCategory: cat,
              yearGrouping: currentCfg.yearGrouping,
              pref,
              nowMs: Date.now(),
            })
          : buildCourseRootFolder(
              c,
              currentCfg.namingPreset,
              creditIdx,
              supportIdx,
              cat,
              pref?.customFolderName
            );
      courseRoots.set(c.id, { course: c, root });
    }

    const planned: Array<{
      sample: SampleMoodleFile;
      course: DiscoveredCourse;
      /** null when the original is not stored (PDF unification). */
      relPath: string | null;
      allyRelPath: string | null;
      candRelPath: string | null;
    }> = [];

    for (const s of SAMPLE_FILES) {
      const cr = courseRoots.get(s.item.courseId);
      if (!cr) continue;
      const plan = organizeItemPath({
        course: cr.course,
        courseRootFolder: cr.root,
        item: s.item,
        resolvedFilename: s.resolvedFilename,
        preset: currentCfg.namingPreset,
        candidateNumber: currentCfg.candidateNumber,
        allyAlwaysKeepCopy: currentCfg.fileFormatMode === 'keep_both',
        maxRelativePathLength: MAX_LOCAL_RELATIVE_PATH_LENGTH,
        maxSegmentLength: MAX_LOCAL_SEGMENT_LENGTH,
        effectiveCategory:
          currentCfg.coursePreferences[cr.course.id]?.categoryOverride ?? cr.course.categoryType,
        normalizeFilenames:
          currentCfg.namingPreset !== 'ucl_strict' && currentCfg.normalizeFilenames,
        readingsLayout: currentCfg.readingsLayout,
      });
      // Mirrors syncEngine.isPdfUnificationCandidate
      const convertible =
        Boolean(plan.allyPdfRelativePath) &&
        !plan.isHomeworkBlankTemplate &&
        !plan.candidateCopyRelativePath &&
        !mustKeepOriginalFilename(s.resolvedFilename, s.item.activityName);
      const mode = currentCfg.fileFormatMode;
      let relPath: string | null = plan.relativePath;
      let allyRelPath: string | null = null;
      if (convertible && mode === 'keep_both') {
        allyRelPath = plan.allyPdfRelativePath;
      } else if (convertible && mode === 'pdf_unified') {
        // Lecturer PDF of the same content exists: skip the Office file entirely; otherwise keep only the Ally PDF
        relPath = null;
        allyRelPath = s.hasNativeSiblingPdf ? null : plan.allyPdfRelativePath;
      }
      planned.push({
        sample: s,
        course: cr.course,
        relPath,
        allyRelPath,
        candRelPath: plan.candidateCopyRelativePath,
      });
    }
    return { enabledCourses, courseRoots, planned };
  }

  async function runSimulatedSync(mode: 'sync' | 'scan', forceVerify = false) {
    if (progress.status === 'running' || progress.status === 'scanning') {
      return { ok: false, alreadyRunning: true, error: 'A sync or scan is already running.' };
    }
    cancelCurrentRun = false;
    const { enabledCourses, courseRoots, planned } = planEnabledFiles(config);
    const startedAt = Date.now();

    emitProgressChange({
      ...INITIAL_PROGRESS,
      status: mode === 'scan' ? 'scanning' : 'running',
      mode,
      startedAt,
      lastSuccessAt: progress.lastSuccessAt,
      currentCourse: planned[0]?.course.primaryCode ?? 'UCL Moodle',
      currentStep: mode === 'scan' ? 'Scanning enrolled UCL Moodle modules...' : 'Preflighting UCL Moodle session...',
      completedItems: 0,
      totalItems: planned.length,
    });

    void (async () => {
      if (mode === 'scan') {
        await new Promise((r) => {
          activeTimer = setTimeout(r, 450);
        });
        if (cancelCurrentRun) return;
        const preview: ScanPreviewItem[] = planned.map((p) => ({
          courseCode: p.course.primaryCode || p.course.shortname,
          courseTitle: p.course.cleanTitle,
          sectionTitle: p.sample.item.sectionTitle,
          filename: p.sample.resolvedFilename,
          relativePath: p.relPath ?? p.allyRelPath ?? '',
          kind: p.sample.item.kind,
          status: syncedKeys.has(p.sample.item.resourceKey)
            ? 'exists'
            : !p.relPath && !p.allyRelPath
              ? 'unified_pdf'
              : 'new',
          willGenerateAllyPdf: Boolean(p.allyRelPath),
        }));
        await appendSyncLog({
          timestamp: Date.now(),
          level: 'info',
          message: `Scan Preview completed: ${preview.length} course materials discovered (0 bytes downloaded).`,
        });
        emitProgressChange({
          ...progress,
          status: 'idle',
          mode: 'scan',
          finishedAt: Date.now(),
          currentCourse: null,
          currentStep: 'Scan preview complete',
          completedItems: planned.length,
          totalItems: planned.length,
          scanPreview: preview,
        });
        return;
      }

      const nextVirtual = [...virtualFiles];
      const upsertVirtual = (entry: VirtualFileEntry) => {
        const existingIdx = nextVirtual.findIndex((f) => f.path === entry.path);
        if (existingIdx >= 0) nextVirtual[existingIdx] = entry;
        else nextVirtual.push(entry);
      };

      let newCount = 0;
      let allyCount = 0;
      let skippedCount = 0;
      let bytes = 0;
      const recent: SyncProgressState['recentFiles'] = [];
      const courseCounts = new Map<
        number,
        { courseCode: string; courseTitle: string; newFilesCount: number; files: string[] }
      >();
      for (const c of enabledCourses) {
        courseCounts.set(c.id, {
          courseCode: c.primaryCode,
          courseTitle: c.cleanTitle,
          newFilesCount: 0,
          files: [],
        });
      }

      for (let i = 0; i < planned.length; i++) {
        await new Promise((r) => {
          activeTimer = setTimeout(r, 220);
        });
        if (cancelCurrentRun) return;
        const p = planned[i];
        const alreadySynced = !forceVerify && syncedKeys.has(p.sample.item.resourceKey);

        if (alreadySynced) {
          skippedCount++;
        } else {
          syncedKeys.add(p.sample.item.resourceKey);
          if (p.relPath || p.allyRelPath) {
            newCount++;
            const summary = courseCounts.get(p.course.id);
            if (summary) summary.newFilesCount++;
          }
          if (p.relPath) {
            bytes += p.sample.bytes;
            upsertVirtual({ path: p.relPath, bytes: p.sample.bytes, kind: 'original' });
            const summary = courseCounts.get(p.course.id);
            if (summary && !summary.files.includes(p.relPath)) summary.files.push(p.relPath);
            recent.unshift({
              path: p.relPath,
              bytes: p.sample.bytes,
              kind: 'original',
              timestamp: Date.now(),
            });
          }

          if (p.allyRelPath) {
            allyCount++;
            const allyBytes = Math.round(p.sample.bytes * 0.14);
            bytes += allyBytes;
            upsertVirtual({ path: p.allyRelPath, bytes: allyBytes, kind: 'ally_pdf' });
            const summary = courseCounts.get(p.course.id);
            if (summary && !summary.files.includes(p.allyRelPath)) summary.files.push(p.allyRelPath);
            recent.unshift({
              path: p.allyRelPath,
              bytes: allyBytes,
              kind: 'ally_pdf',
              timestamp: Date.now(),
            });
          }

          if (p.candRelPath && !nextVirtual.some((f) => f.path === p.candRelPath)) {
            upsertVirtual({ path: p.candRelPath, bytes: p.sample.bytes, kind: 'candidate_copy' });
            recent.unshift({
              path: p.candRelPath,
              bytes: p.sample.bytes,
              kind: 'candidate_copy',
              timestamp: Date.now(),
            });
          }
        }

        virtualFiles = [...nextVirtual];
        emitProgressChange({
          ...progress,
          status: 'running',
          mode: 'sync',
          currentCourse: p.course.primaryCode || p.course.shortname,
          currentStep: `Syncing ${p.sample.resolvedFilename}`,
          completedItems: i + 1,
          totalItems: planned.length,
          newFilesCount: newCount,
          allyPdfsCount: allyCount,
          skippedCount,
          bytesDownloaded: bytes,
          recentFiles: recent.slice(0, 8),
        });
      }

      if (config.generateIndexMd || config.namingPreset === 'ucl_strict') {
        for (const [, cr] of courseRoots) {
          upsertVirtual({ path: `${cr.root}/INDEX.md`, bytes: 2048, kind: 'index' });
        }
        upsertVirtual({ path: 'INDEX.md', bytes: 3072, kind: 'index' });
        // syncEngine writes the master manifest together with the master INDEX.md
        upsertVirtual({
          path: '99_System_and_Reports/00_COURSE_MATERIALS_MASTER_MANIFEST.md',
          bytes: 4096,
          kind: 'index',
        });
        virtualFiles = [...nextVirtual];
      }

      const now = Date.now();
      await appendSyncLog({
        timestamp: now,
        level: 'success',
        message:
          newCount > 0
            ? config.fileFormatMode === 'pdf_unified'
              ? `Synced ${newCount} new file(s) (${skippedCount} already up-to-date).`
              : `Synced ${newCount} new file(s) and ${allyCount} Ally Tagged PDF(s) (${skippedCount} already up-to-date).`
            : `Append-Only check complete: 0 new files (${skippedCount} existing files untouched).`,
      });

      emitProgressChange({
        ...progress,
        status: 'up_to_date',
        mode: 'sync',
        finishedAt: now,
        lastSuccessAt: now,
        currentCourse: null,
        currentStep: 'All selected modules up to date',
        completedItems: planned.length,
        totalItems: planned.length,
        newFilesCount: newCount,
        allyPdfsCount: allyCount,
        skippedCount,
        bytesDownloaded: bytes,
        recentFiles: recent.slice(0, 8),
        courseSummaries: Array.from(courseCounts.entries()).map(([courseId, s]) => ({
          courseId,
          ...s,
        })),
      });
    })();

    return { ok: true };
  }

  const fakeChrome = {
    runtime: {
      id: 'ihdjdhmhjpcillaemfepegfbgjbpjoef',
      getURL: (relPath: string) => `./${relPath.replace(/^\/+/, '')}`,
      getManifest: () => ({ version: '0.2.4', name: 'CourseSync for UCL Moodle (Unofficial)' }),
      openOptionsPage: () => {
        onOpenOptions();
        return Promise.resolve();
      },
      sendMessage: async (msg: UiToSwMessage) => {
        switch (msg.type) {
          case 'UI_GET_STATE':
            return {
              config,
              progress,
              nextScheduledAt: !config.scheduleEnabled
                ? null
                : config.scheduleMode === 'once_daily'
                  ? computeNextOnceDailyAlarmTimestamp(progress.lastSuccessAt, new Date(), 0)
                  : config.scheduleMode === 'interval'
                    ? computeNextAutoAlarmTimestamp(
                        progress.lastSuccessAt,
                        config.autoCooldownHours || 6,
                        new Date(),
                        0
                      )
                    : computeNextDailyAlarmTimestamp(config.dailyTime, new Date(), 0),
            };
          case 'UI_ACK_BADGE':
            return { ok: true };
          case 'UI_OPEN_DESTINATION':
            onOpenOptions();
            return { ok: true };
          case 'UI_CLEAR_CACHE': {
            syncedKeys.clear();
            virtualFiles = [];
            const next: SyncConfig = {
              ...config,
              coursePreferences: stripFolderPins(config.coursePreferences ?? {}),
            };
            emitConfigChange(config, next);
            return { ok: true, config: next };
          }
          case 'UI_OPEN_RECOVERY_TAB':
            if (msg.action === 'moodle-login') {
              emitProgressChange({ ...progress, status: 'idle', errorMessage: null });
            } else {
              onOpenOptions();
            }
            return { ok: true };
          case 'UI_SAVE_CONFIG': {
            // Mirrors the service worker: a valid fileFormatMode wins, legacy Ally-only patches are
            // translated, and the Ally flags are always re-derived so they never contradict the mode.
            const next: SyncConfig = {
              ...config,
              ...msg.patch,
              ...applyGoogleConfigPatch(config, msg.patch),
              ...resolveFormatPatch(config, msg.patch),
            };
            if (
              msg.patch.coursePreferences &&
              Object.keys(msg.patch.coursePreferences).length > 0 &&
              msg.patch.courseSelectionConfirmed === undefined
            ) {
              next.courseSelectionConfirmed = true;
            }
            const destChanged =
              next.destinationMode !== config.destinationMode ||
              (next.destinationMode === 'downloads' && next.downloadsSubfolder !== config.downloadsSubfolder) ||
              (next.destinationMode === 'local_fsaa' &&
                (next.fsaaFolderName !== config.fsaaFolderName ||
                  (next.fsaaFolderToken ?? null) !== (config.fsaaFolderToken ?? null))) ||
              (next.destinationMode === 'google_drive' && next.googleDriveFolderId !== config.googleDriveFolderId);
            if (destChanged) {
              syncedKeys.clear();
              virtualFiles = [];
              next.coursePreferences = stripFolderPins(next.coursePreferences ?? {});
            }
            emitConfigChange(config, next);
            return { ok: true, config: next };
          }
          case 'UI_SET_COURSE_PREF':
          case 'UI_SET_COURSE_PREFS': {
            const updates: Record<number, CoursePreferencePatch> =
              msg.type === 'UI_SET_COURSE_PREF' ? { [msg.courseId]: msg.pref } : msg.prefs;
            const merged = { ...config.coursePreferences };
            for (const [rawId, patch] of Object.entries(updates)) {
              const cid = Number(rawId);
              if (!Number.isFinite(cid) || !patch || typeof patch !== 'object') continue;
              const existing: CoursePreference = merged[cid] ?? { courseId: cid };
              merged[cid] = mergeCoursePreference({ ...existing, courseId: cid }, patch);
            }
            const next: SyncConfig = {
              ...config,
              coursePreferences: merged,
              courseSelectionConfirmed: true,
            };
            emitConfigChange(config, next);
            return { ok: true, config: next };
          }
          case 'UI_DISCOVER_COURSES': {
            const next: SyncConfig = {
              ...config,
              discoveredCourses: DEMO_COURSES,
              lastCourseDiscoveryAt: Date.now(),
            };
            emitConfigChange(config, next);
            await appendSyncLog({
              timestamp: Date.now(),
              level: 'info',
              message: `Discovered ${DEMO_COURSES.length} enrolled UCL Moodle modules (4 active 26/27, 1 archived 25/26).`,
            });
            return { ok: true };
          }
          case 'UI_TRIGGER_SYNC':
            return runSimulatedSync(msg.mode, Boolean(msg.forceVerify));
          case 'UI_CANCEL_SYNC':
            cancelCurrentRun = true;
            if (activeTimer) clearTimeout(activeTimer);
            emitProgressChange({
              ...progress,
              status: 'idle',
              mode: null,
              currentCourse: null,
              currentStep: 'Sync cancelled',
              finishedAt: Date.now(),
            });
            return { ok: true };
          case 'UI_GOOGLE_CONNECT': {
            const next: SyncConfig = {
              ...config,
              googleConnected: true,
              googleConnectedEmail: 'ucl.student@gmail.com',
              googleConnectedName: 'UCL Student (Demo)',
            };
            emitConfigChange(config, next);
            return { ok: true, config: next };
          }
          case 'UI_GOOGLE_DISCONNECT': {
            const next: SyncConfig = {
              ...config,
              googleConnected: false,
              googleConnectedEmail: null,
              googleConnectedName: null,
              googleDriveFolderId: null,
              googleDriveFolderName: null,
              destinationMode:
                config.destinationMode === 'google_drive' ? 'downloads' : config.destinationMode,
            };
            emitConfigChange(config, next);
            return { ok: true, config: next };
          }
          case 'UI_GOOGLE_CREATE_DEFAULT_FOLDER': {
            syncedKeys.clear();
            virtualFiles = [];
            const next: SyncConfig = {
              ...config,
              googleConnected: true,
              googleConnectedEmail: config.googleConnectedEmail ?? 'ucl.student@gmail.com',
              destinationMode: 'google_drive',
              googleDriveFolderId: 'demo_drive_folder_ucl_2026',
              googleDriveFolderName: 'UCL_Moodle_Sync',
            };
            emitConfigChange(config, next);
            return { ok: true, config: next };
          }
          case 'UI_GOOGLE_OPEN_PICKER': {
            syncedKeys.clear();
            virtualFiles = [];
            const next: SyncConfig = {
              ...config,
              destinationMode: 'google_drive',
              googleDriveFolderId: 'demo_picked_folder_id',
              googleDriveFolderName: 'UCL Term 1 Lectures (Picked Demo)',
            };
            emitConfigChange(config, next);
            return { ok: true, config: next };
          }
          case 'UI_RESET_ALL_DATA': {
            cancelCurrentRun = true;
            if (activeTimer) clearTimeout(activeTimer);
            syncedKeys.clear();
            virtualFiles = [];
            await clearAllDbStores();
            const next: SyncConfig = {
              ...DEFAULT_CONFIG,
              courseSelectionConfirmed: true,
              discoveredCourses: DEMO_COURSES,
              lastCourseDiscoveryAt: Date.now(),
              coursePreferences: buildDefaultPrefs(DEMO_COURSES),
            };
            emitConfigChange(config, next);
            emitProgressChange({ ...INITIAL_PROGRESS });
            return { ok: true, config: next };
          }
          default:
            return { ok: true };
        }
      },
    },
    storage: {
      onChanged: {
        addListener: (fn: StorageChangeListener) => {
          storageListeners.add(fn);
        },
        removeListener: (fn: StorageChangeListener) => {
          storageListeners.delete(fn);
        },
      },
    },
  };

  (globalThis as unknown as { chrome: unknown }).chrome = fakeChrome;

  return {
    getVirtualFiles: () => virtualFiles,
    getConfig: () => config,
    subscribe: (fn: () => void) => {
      uiSubscribers.add(fn);
      return () => uiSubscribers.delete(fn);
    },
    setScenario: (scenario) => {
      cancelCurrentRun = true;
      if (activeTimer) clearTimeout(activeTimer);
      if (scenario === 'day0') {
        syncedKeys.clear();
        virtualFiles = [];
        emitConfigChange(config, {
          ...DEFAULT_CONFIG,
          courseSelectionConfirmed: false,
          onboardingStep: 1,
          discoveredCourses: [],
          lastCourseDiscoveryAt: null,
          coursePreferences: {},
        });
        emitProgressChange({ ...INITIAL_PROGRESS });
        return;
      }
      if (scenario === 'needs_login') {
        emitProgressChange({
          ...progress,
          status: 'needs_login',
          finishedAt: Date.now(),
          authUrl: 'https://moodle.ucl.ac.uk/my/courses.php',
        });
        return;
      }
      if (scenario === 'needs_verification') {
        emitProgressChange({
          ...progress,
          status: 'needs_verification',
          finishedAt: Date.now(),
          authUrl: 'https://moodle.ucl.ac.uk/my/courses.php',
        });
        return;
      }
      if (config.discoveredCourses.length === 0 || !config.courseSelectionConfirmed) {
        emitConfigChange(config, {
          ...config,
          courseSelectionConfirmed: true,
          onboardingStep: 4,
          discoveredCourses: DEMO_COURSES,
          lastCourseDiscoveryAt: Date.now(),
          coursePreferences: buildDefaultPrefs(DEMO_COURSES),
        });
      }
      if (scenario === 'ready') {
        emitProgressChange({ ...INITIAL_PROGRESS, lastSuccessAt: progress.lastSuccessAt });
      } else if (scenario === 'sync_now') {
        syncedKeys.clear();
        virtualFiles = [];
        void runSimulatedSync('sync', true);
      } else if (scenario === 'needs_folder') {
        emitProgressChange({
          ...progress,
          status: 'needs_folder_permission',
          finishedAt: Date.now(),
        });
      }
    },
  };
}
