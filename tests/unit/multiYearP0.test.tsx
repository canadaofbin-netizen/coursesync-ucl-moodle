import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanCourseTitle,
  discoverEnrolledCourses,
  extractAcademicYear,
  normalizeCourseRecord,
  reconcileEndedCoursePreferences,
} from '../../src/core/courseDiscovery';
import { appendCourseRootSuffix, clampCourseRootFolder } from '../../src/core/filenameResolver';
import { organizeItemPath } from '../../src/core/fileOrganizer';
import { MoodleAjaxClient } from '../../src/core/moodleAjax';
import { RateLimiter } from '../../src/core/rateLimiter';
import {
  activeAcademicStartYearWithGrace,
  getLondonDateParts,
  resolveAcademicYearFolder,
} from '../../src/core/smartHierarchy';
import { SyncEngine } from '../../src/core/syncEngine';
import {
  applyGoogleConfigPatch,
  mergeCoursePreference,
  migrateConfig,
  stripManagedGoogleDefaultsForStorage,
} from '../../src/shared/configMigration';
import {
  ALARM_OFFLINE_RETRY,
  ALARM_WAKE_STABILIZE,
  COURSE_CATALOG_TTL_MS,
  DEFAULT_CONFIG,
  INITIAL_PROGRESS,
  STORAGE_KEYS,
} from '../../src/shared/constants';
import { installDemoChromeMock } from '../../src/demo/mockChrome';
import {
  clearAllDbStores,
  getAllJournalEntries,
  getJournalByCourse,
  putJournalEntry,
} from '../../src/shared/db';
import type {
  CoursePreference,
  DiscoveredCourse,
  DiscoveredItem,
  SyncConfig,
  SyncJournalEntry,
  UiToSwMessage,
} from '../../src/shared/types';
import { LocalDiskFullError } from '../../src/storage/adapter';
import { DownloadsAdapter } from '../../src/storage/downloadsAdapter';
import { FsaaAdapter } from '../../src/storage/fsaaAdapter';
import { OptionsApp } from '../../src/ui/options/OptionsApp';
import { MemoryAdapter, pdfBody } from './helpers/unifyHarness';

function makeCourse(over: Partial<DiscoveredCourse> = {}): DiscoveredCourse {
  return {
    id: 101,
    fullname: 'BASC0047: Machine Reasoning 26/27',
    shortname: 'BASC0047_26-27',
    viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=101',
    courseCategory: 'BASc',
    hidden: false,
    isInProgress: true,
    codes: ['BASC0047'],
    primaryCode: 'BASC0047',
    academicYear: '26/27',
    cleanTitle: 'Machine Reasoning',
    categoryType: 'credit',
    term: null,
    startDate: null,
    endDate: null,
    ...over,
  };
}

function makeJournalEntry(over: Partial<SyncJournalEntry> = {}): SyncJournalEntry {
  return {
    resourceKey: 'rid:1',
    rid: '1',
    courseId: 101,
    s3ObjectKey: null,
    etag: '"e1"',
    lastModified: null,
    httpContentLength: 100,
    finalFilename: 'notes.pdf',
    relativePath: '2026-27/BASC0047 - Machine Reasoning/01 Lectures/W01 - notes.pdf',
    sha256: 'abc123',
    bytesWritten: 100,
    originalSynced: true,
    allyPdfStatus: 'not_applicable',
    allyRetryCount: 0,
    allyRelativePath: null,
    allySha256: null,
    syncedAt: 1000,
    lastCheckedAt: 1000,
    source: 'live',
    ...over,
  };
}

// ---------------------------------------------------------------------------
// P0-3: Europe/London BST rollover + extractAcademicYear / cleanCourseTitle / shortname-first
// ---------------------------------------------------------------------------

describe('P0-3: Europe/London academic year, false-positive guards & HTML fallback protection', () => {
  it('classifies BST midnight (2026-07-31T23:00:00Z = 2026-08-01 00:00 BST) consistently as 2026-27 for both startDate and nowMs', () => {
    const aug1BstMidnightMs = Date.parse('2026-07-31T23:00:00Z');
    const jul31BstLastSecMs = Date.parse('2026-07-31T22:59:59Z');

    expect(getLondonDateParts(aug1BstMidnightMs)).toEqual({ year: 2026, month: 8, day: 1 });
    expect(getLondonDateParts(jul31BstLastSecMs)).toEqual({ year: 2026, month: 7, day: 31 });

    // startDate at 1 Aug 2026 00:00 BST -> 2026-27 (not 2025-26!)
    const augCourse = makeCourse({ academicYear: null, startDate: aug1BstMidnightMs / 1000 });
    expect(resolveAcademicYearFolder(augCourse, undefined, Date.parse('2026-10-15T12:00:00Z'))).toBe('2026-27');

    // startDate 1 second earlier (31 Jul 2026 23:59:59 BST) -> 2025-26
    const julCourse = makeCourse({ academicYear: null, startDate: jul31BstLastSecMs / 1000 });
    expect(resolveAcademicYearFolder(julCourse, undefined, Date.parse('2026-10-15T12:00:00Z'))).toBe('2025-26');

    // nowMs fallback in August also agrees on 2026-27 (no Aug vs Sep mismatch)
    const dateless = makeCourse({ academicYear: null, startDate: null });
    expect(resolveAcademicYearFolder(dateless, undefined, aug1BstMidnightMs)).toBe('2026-27');
    expect(resolveAcademicYearFolder(dateless, undefined, jul31BstLastSecMs)).toBe('2025-26');
  });

  it('extractAcademicYear rejects prose ranges/ordinals while keeping genuine UCL module titles', () => {
    expect(extractAcademicYear('Child Development Ages 18-19')).toBeNull();
    expect(extractAcademicYear('HIST0015: 19/20th Century Europe')).toBeNull();
    expect(extractAcademicYear('HIST0015: 19/20 Century Art')).toBeNull();
    expect(extractAcademicYear('Chapters 24-25 Reading Seminar')).toBeNull();
    expect(extractAcademicYear('Pages 21-22 Handout')).toBeNull();
    expect(extractAcademicYear('20-21% Growth Models')).toBeNull();
    expect(extractAcademicYear('World War 1914-18')).toBeNull();
    expect(extractAcademicYear('History 1918-19')).toBeNull();

    // Legitimate UCL course titles that end in Module / Seminar / Labs before YY/YY
    expect(extractAcademicYear('COMP0010: Machine Learning Seminar 26/27')).toBe('26/27');
    expect(extractAcademicYear('BASC0001: Core Module 26/27')).toBe('26/27');
    expect(extractAcademicYear('CHEM0012: Organic Chemistry Labs 26/27')).toBe('26/27');
    expect(extractAcademicYear('Academic Year 25/26 Handbook')).toBe('25/26');
  });

  it('cleanCourseTitle preserves historical/prose numeric ranges and balanced parentheses', () => {
    expect(cleanCourseTitle('HIST0012: World War 1914-18 26/27', 'HIST0012')).toBe('World War 1914-18');
    expect(cleanCourseTitle('HIST0015: 19/20th Century Europe (26/27)', 'HIST0015')).toBe('19/20th Century Europe');
    expect(cleanCourseTitle('PSYC0020: Ages 18-19 Development 26/27', 'PSYC0020')).toBe('Ages 18-19 Development');
    expect(cleanCourseTitle('COMP0010: Algorithms (Core 26/27)', 'COMP0010')).toBe('Algorithms (Core)');
    expect(cleanCourseTitle('BASC0047_26-27: Machine Reasoning (Term 1)', 'BASC0047')).toBe('Machine Reasoning');
  });

  it('prefers Portico shortname academic year over stale rollover fullname year', () => {
    const rec = normalizeCourseRecord(
      {
        id: 501,
        fullname: 'COMP0010: Software Engineering 25/26',
        shortname: 'COMP0010_26-27',
        hidden: false,
      },
      true,
      Date.parse('2026-10-15T12:00:00Z')
    );
    expect(rec.academicYear).toBe('26/27');
    expect(rec.isInProgress).toBe(true);
  });

  it('never pins academicYearOverride or pinnedSmartRoot on HTML-fallback courses lacking known year', async () => {
    await clearAllDbStores();
    const adapter = new MemoryAdapter();
    const patches: Array<Record<number, Partial<CoursePreference>>> = [];

    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/my/courses.php')) {
        return new Response(
          '<html>"sesskey":"SK"<a href="https://moodle.ucl.ac.uk/course/view.php?id=701">COMP0099: Dateless Module</a></html>',
          { status: 200 }
        );
      }
      if (url.includes('/lib/ajax/service.php')) {
        return new Response('Forbidden by WAF', { status: 403 });
      }
      if (url.includes('/course/view.php?id=701')) {
        return new Response(
          `<div id="region-main"><li class="section" data-number="1" data-sectionname="Week 1: Intro">
            <a href="https://moodle.ucl.ac.uk/mod/resource/view.php?id=901">Slide 1</a>
          </li></div>`,
          { status: 200 }
        );
      }
      if (url.includes('/mod/resource/view.php?id=901')) {
        return new Response(pdfBody('slide 1') as BodyInit, {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="Slide1.pdf"' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const eng = new SyncEngine({
      config: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, allyEnabled: false },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
      onCoursePreferencesUpdated: async (p) => {
        patches.push(p);
      },
    });
    const res = await eng.run({ mode: 'sync' });
    expect(res.status).toBe('up_to_date');
    expect(res.newFilesCount).toBe(1);
    for (const p of patches) {
      expect(p[701]?.academicYearOverride).toBeUndefined();
      expect(p[701]?.pinnedSmartRoot).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// P0-5: AJAX enddate = 0 past-academic-year auto-deactivation (Oct 1 grace)
// ---------------------------------------------------------------------------

describe('P0-5: AJAX enddate=0 past-year auto-deactivation with October 1 (Europe/London) grace cutoff', () => {
  it('keeps 25/26 enddate=0 courses active through August & September (LSA/MSc dissertation) and deactivates them on 1 Oct BST', () => {
    const aug15 = Date.parse('2026-08-15T12:00:00Z');
    const sep30BstEnd = Date.parse('2026-09-30T22:59:59Z'); // 2026-09-30 23:59:59 BST
    const oct1BstStart = Date.parse('2026-09-30T23:00:00Z'); // 2026-10-01 00:00:00 BST

    expect(activeAcademicStartYearWithGrace(aug15)).toBe(2025);
    expect(activeAcademicStartYearWithGrace(sep30BstEnd)).toBe(2025);
    expect(activeAcademicStartYearWithGrace(oct1BstStart)).toBe(2026);

    const mscDiss2526 = {
      id: 1,
      fullname: 'COMP0199: MSc Dissertation 25/26',
      shortname: 'COMP0199_25-26',
      enddate: 0,
    };
    expect(normalizeCourseRecord(mscDiss2526, true, aug15).isInProgress).toBe(true);
    expect(normalizeCourseRecord(mscDiss2526, true, sep30BstEnd).isInProgress).toBe(true);
    expect(normalizeCourseRecord(mscDiss2526, true, oct1BstStart).isInProgress).toBe(false);

    // Older 24/25 course with enddate=0 is already inactive in Aug 2026
    const old2425 = { id: 2, fullname: 'COMP0001: Old Module 24/25', shortname: 'COMP0001_24-25', enddate: 0 };
    expect(normalizeCourseRecord(old2425, true, aug15).isInProgress).toBe(false);

    // Course with explicit future enddate trusts Moodle even after Oct 1
    const extended2526 = {
      id: 3,
      fullname: 'COMP0198: Extended Project 25/26',
      shortname: 'COMP0198_25-26',
      enddate: Date.parse('2026-11-30T00:00:00Z') / 1000,
    };
    expect(normalizeCourseRecord(extended2526, true, oct1BstStart).isInProgress).toBe(true);

    // Dateless ongoing Support Hub stays active indefinitely
    const hub = { id: 4, fullname: 'PALS Student Hub', shortname: 'PALSHUB', enddate: 0 };
    expect(normalizeCourseRecord(hub, true, oct1BstStart).isInProgress).toBe(true);

    // Past-year course identified only by startDate (no year in title, enddate=0) also deactivates on Oct 1
    const startDateOnly2526 = {
      id: 5,
      fullname: 'STAT0010: Applied Probability',
      shortname: 'STAT0010',
      startdate: Date.parse('2025-09-29T00:00:00Z') / 1000,
      enddate: 0,
    };
    expect(normalizeCourseRecord(startDateOnly2526, true, sep30BstEnd).isInProgress).toBe(true);
    expect(normalizeCourseRecord(startDateOnly2526, true, oct1BstStart).isInProgress).toBe(false);
  });

  it('discoverEnrolledCourses applies the October 1 grace cutoff to AJAX inprogress responses', async () => {
    const mockFetch = vi.fn().mockImplementation(async () =>
      new Response(
        JSON.stringify([
          {
            error: false,
            data: {
              courses: [
                { id: 10, fullname: 'COMP0010: Algorithms 25/26', shortname: 'COMP0010_25-26', enddate: 0, hidden: false },
                { id: 11, fullname: 'COMP0011: Systems 26/27', shortname: 'COMP0011_26-27', enddate: 0, hidden: false },
              ],
              nextoffset: 2,
            },
          },
        ]),
        { status: 200 }
      )
    );
    const ajax = new MoodleAjaxClient({ fetchImpl: mockFetch as unknown as typeof fetch, initialSesskey: 'SK' });
    const courses = await discoverEnrolledCourses(ajax, '<html></html>', undefined, {
      nowMs: Date.parse('2026-10-02T09:00:00Z'),
    });
    expect(courses.find((c) => c.id === 10)?.isInProgress).toBe(false);
    expect(courses.find((c) => c.id === 11)?.isInProgress).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// P0-2: 60-char root collision suffix preservation + full-catalog anti-flapping + L2 root pin
// ---------------------------------------------------------------------------

describe('P0-2: Course root collision disambiguation (60-char safe, full-catalog) & L2 pinnedSmartRoot', () => {
  it('appendCourseRootSuffix preserves the disambiguation suffix even on 60-char roots and tight budgets', () => {
    const longRoot = `2026-27/BASC0047 - ${'Computational Neuroscience Foundations '.repeat(3).trim()}`;
    const clamped = clampCourseRootFolder(longRoot, 200, 65);
    expect(clamped.split('/')[1].length).toBeLessThanOrEqual(65);

    const t1 = appendCourseRootSuffix(clamped, 'Term 1', 200, 65);
    const t2 = appendCourseRootSuffix(clamped, 'Term 2', 200, 65);
    expect(t1).not.toBe(clamped);
    expect(t2).not.toBe(clamped);
    expect(t1).not.toBe(t2);
    expect(t1.endsWith(' (Term 1)')).toBe(true);
    expect(t2.endsWith(' (Term 2)')).toBe(true);
    // Idempotent under clampCourseRootFolder (never truncated away!)
    expect(clampCourseRootFolder(t1, 200, 65)).toBe(t1);
    expect(clampCourseRootFolder(t2, 200, 65)).toBe(t2);

    // Even under tight 114-char budget
    const tight = appendCourseRootSuffix(longRoot, 'Term 1', 114, 65);
    expect(tight.endsWith(' (Term 1)')).toBe(true);
    expect(clampCourseRootFolder(tight, 114, 65)).toBe(tight);
  });

  it('disambiguates colliding 60-char Term 1 / Term 2 courses across the FULL catalog and pins L2 root across typo fixes', async () => {
    await clearAllDbStores();
    const adapter = new MemoryAdapter();
    const longTitle = 'Advanced Computational Cognitive Neuroscience and Neural Systems';

    let course101Title = `COMP0088: ${longTitle} (Term 1) 26/27`;
    let c101Active = true;
    let c102Active = false; // Term 2 starts inactive in October!

    let prefs: Record<number, CoursePreference> = {};
    const onPrefs = async (p: Record<number, Partial<CoursePreference>>) => {
      for (const [id, patch] of Object.entries(p)) {
        const cid = Number(id);
        prefs = { ...prefs, [cid]: mergeCoursePreference(prefs[cid] ?? { courseId: cid }, patch) };
      }
    };

    const makeMockFetch = () =>
      vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK"</html>', { status: 200 });
        if (url.includes('/lib/ajax/service.php')) {
          const body = JSON.parse(String(init?.body)) as Array<{ methodname: string; args: any }>;
          if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
            const c101 = { id: 101, fullname: course101Title, shortname: 'COMP0088_26-27_T1', hidden: false };
            const c102 = {
              id: 102,
              fullname: `COMP0088: ${longTitle} (Term 2) 26/27`,
              shortname: 'COMP0088_26-27_T2',
              hidden: false,
            };
            const list =
              body[0].args.classification === 'inprogress'
                ? [...(c101Active ? [c101] : []), ...(c102Active ? [c102] : [])]
                : [c101, c102];
            return new Response(
              JSON.stringify([{ error: false, data: { courses: list, nextoffset: list.length } }]),
              { status: 200 }
            );
          }
          if (body[0].methodname === 'core_courseformat_get_state') {
            const cid = body[0].args.courseid;
            const cmId = cid === 101 ? 1001 : 2001;
            return new Response(
              JSON.stringify([
                {
                  error: false,
                  data: JSON.stringify({
                    section: [{ id: cid * 10, number: 1, title: 'Week 1: Intro', cmlist: [cmId] }],
                    cm: [
                      {
                        id: cmId,
                        name: 'Lecture 1',
                        module: 'resource',
                        url: `https://moodle.ucl.ac.uk/mod/resource/view.php?id=${cmId}`,
                        visible: true,
                      },
                    ],
                  }),
                },
              ]),
              { status: 200 }
            );
          }
        }
        if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
        if (url.includes('id=1001')) {
          return new Response(pdfBody('term1-lec1') as BodyInit, {
            status: 200,
            headers: { 'content-disposition': 'attachment; filename="Lecture 01.pdf"' },
          });
        }
        if (url.includes('id=2001')) {
          return new Response(pdfBody('term2-lec1') as BodyInit, {
            status: 200,
            headers: { 'content-disposition': 'attachment; filename="Lecture 01.pdf"' },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

    // Run 1 (October): only Term 1 active, Term 2 inactive in catalog
    await new SyncEngine({
      config: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, allyEnabled: false, coursePreferences: prefs },
      adapter,
      fetchImpl: makeMockFetch() as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
      onCoursePreferencesUpdated: onPrefs,
    }).run({ mode: 'sync', forceVerify: true });

    const t1Path = adapter.keys().find((k) => k.includes('(Term 1)'));
    expect(t1Path).toBeTruthy();
    expect(prefs[101]?.pinnedSmartRoot).toContain(' (Term 1)');

    // Run 2 (January): Term 1 ends (inactive), Term 2 turns active -> Term 2 STILL gets (Term 2) with zero flapping!
    c101Active = false;
    c102Active = true;
    await new SyncEngine({
      config: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, allyEnabled: false, coursePreferences: prefs },
      adapter,
      fetchImpl: makeMockFetch() as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
      onCoursePreferencesUpdated: onPrefs,
    }).run({ mode: 'sync', forceVerify: true });

    const t2Path = adapter.keys().find((k) => k.includes('(Term 2)'));
    expect(t2Path).toBeTruthy();
    expect(t2Path).not.toBe(t1Path);
    // Both Term 1 and Term 2 files coexist untouched with distinct roots!
    expect(adapter.text(t1Path!)).toBe('%PDF-1.7 term1-lec1');
    expect(adapter.text(t2Path!)).toBe('%PDF-1.7 term2-lec1');

    // Run 3: lecturer fixes a typo in Course 101's Moodle title -> pinnedSmartRoot keeps Course 101 unsplit!
    course101Title = `COMP0088: Fixed Typo Title (Term 1) 26/27`;
    const eng3 = new SyncEngine({
      config: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, allyEnabled: false, coursePreferences: prefs },
      adapter,
      fetchImpl: makeMockFetch() as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
      onCoursePreferencesUpdated: onPrefs,
    });
    await eng3.run({ mode: 'sync', courseIds: [101], forceVerify: true });
    expect(prefs[101]?.pinnedSmartRoot).toContain(' (Term 1)');
    expect(adapter.keys().filter((k) => k.includes('Fixed Typo'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// P0-1: Atomic $revision migration + sectionNumber anti-hijack
// ---------------------------------------------------------------------------

describe('P0-1: Atomic $revision journal migration & legacy sectionNumber anti-hijack', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  it('atomically migrates legacy content/<rev>/ journal keys to content/0/ with zero re-downloads and zero duplicates', async () => {
    const legacyKey = 'url:/pluginfile.php/99/mod_folder/content/5/handout.pdf';
    const canonicalKey = 'url:/pluginfile.php/99/mod_folder/content/0/handout.pdf';
    await putJournalEntry(
      makeJournalEntry({
        resourceKey: legacyKey,
        rid: null,
        courseId: 101,
        finalFilename: 'handout.pdf',
        relativePath: '2026-27/BASC0047 - Machine Reasoning/03 Labs & Data/Week 01 - Intro/Lab 1/handout.pdf',
      })
    );

    const adapter = new MemoryAdapter();
    let downloadCalls = 0;
    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: {
                  courses: [{ id: 101, fullname: 'BASC0047: Machine Reasoning 26/27', shortname: 'BASC0047_26-27', hidden: false }],
                  nextoffset: 1,
                },
              },
            ]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: [{ id: 1001, number: 1, title: 'Week 1: Intro', cmlist: [50] }],
                cm: [
                  {
                    id: 50,
                    name: 'Lab 1',
                    module: 'folder',
                    url: 'https://moodle.ucl.ac.uk/mod/folder/view.php?id=50',
                    visible: true,
                  },
                ],
              }),
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/mod/folder/view.php?id=50')) {
        // Moodle bumped revision from 5 -> 9 after lecturer added another file
        return new Response(
          `<div id="region-main"><div class="foldertree">
            <a href="https://moodle.ucl.ac.uk/pluginfile.php/99/mod_folder/content/9/handout.pdf">handout.pdf</a>
          </div></div>`,
          { status: 200 }
        );
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      if (url.includes('/pluginfile.php/')) {
        downloadCalls++;
        return new Response(pdfBody('handout') as BodyInit, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    // Live sync atomically migrates legacyKey -> canonicalKey with 0 downloads & 0 duplicates
    expect((await getJournalByCourse(101)).map((e) => e.resourceKey)).toEqual([legacyKey]);
    const syncRes = await new SyncEngine({
      config: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, allyEnabled: false },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync' });
    expect(syncRes.status).toBe('up_to_date');
    expect(syncRes.newFilesCount).toBe(0);
    expect(downloadCalls).toBe(0);

    const allAfter = await getAllJournalEntries();
    expect(allAfter).toHaveLength(1);
    expect(allAfter[0].resourceKey).toBe(canonicalKey);

    // Also test deduplicating when BOTH a stale legacy key and canonical key already coexist in IDB
    await putJournalEntry(
      makeJournalEntry({
        resourceKey: 'url:/pluginfile.php/99/mod_folder/content/7/handout.pdf',
        rid: null,
        courseId: 101,
        finalFilename: 'handout.pdf',
        relativePath: '2026-27/BASC0047 - Machine Reasoning/03 Labs & Data/Week 01 - Intro/Lab 1/handout.pdf',
        syncedAt: 500,
        lastCheckedAt: 500,
      })
    );
    expect(await getAllJournalEntries()).toHaveLength(2);
    await new SyncEngine({
      config: { ...DEFAULT_CONFIG, allyEnabled: false },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync' });
    const deduped = await getAllJournalEntries();
    expect(deduped).toHaveLength(1);
    expect(deduped[0].resourceKey).toBe(canonicalKey);
  });

  it('prevents a newly inserted section at sectionNumber=1 from hijacking an existing section legacy pin', async () => {
    const adapter = new MemoryAdapter();
    const legacyPrefs: Record<number, CoursePreference> = {
      101: {
        courseId: 101,
        sectionFolderNames: { '1': 'Week 01 - Foundations' },
      },
    };
    const patches: Array<Record<number, Partial<CoursePreference>>> = [];

    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: {
                  courses: [{ id: 101, fullname: 'BASC0047: Machine Reasoning 26/27', shortname: 'BASC0047_26-27', hidden: false }],
                  nextoffset: 1,
                },
              },
            ]),
            { status: 200 }
          );
        }
        // New section "Lab Resources" (id=999) inserted at sectionNumber=1, shifting "Week 1: Foundations" (id=501) to sectionNumber=2!
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: [
                  { id: 999, number: 1, title: 'Lab Setup', cmlist: [301] },
                  { id: 501, number: 2, title: 'Week 1: Foundations', cmlist: [302] },
                ],
                cm: [
                  { id: 301, name: 'Lab Setup Guide', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=301', visible: true },
                  { id: 302, name: 'Lab 1 Worksheet', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=302', visible: true },
                ],
              }),
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      if (url.includes('id=301')) {
        return new Response(pdfBody('setup') as BodyInit, {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="setup.pdf"' },
        });
      }
      if (url.includes('id=302')) {
        return new Response(pdfBody('lab1') as BodyInit, {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="lab1.pdf"' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await new SyncEngine({
      config: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, allyEnabled: false, coursePreferences: legacyPrefs },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
      onCoursePreferencesUpdated: async (p) => {
        patches.push(p);
      },
    }).run({ mode: 'sync' });

    const files = adapter.keys();
    // Section 999 ("Lab Setup") MUST NOT hijack "Week 01 - Foundations"!
    expect(files.some((f) => f.includes('/02 Seminars & Labs/Lab Setup/'))).toBe(true);
    expect(files.some((f) => f.includes('/02 Seminars & Labs/Week 01 - Foundations/'))).toBe(true);
    expect(patches[0][101]?.sectionFolderNames?.['id:999']).toBe('Lab Setup');
    expect(patches[0][101]?.sectionFolderNames?.['id:501']).toBe('Week 01 - Foundations');
  });

  it('Option 3 keeps 01 Lectures (Week NN - CODE) & 03 Readings flat while 02 Seminars & Labs and 04 Assessments keep grouped folders', () => {
    const course = makeCourse();
    const root = '2026-27/BASC0047 - Machine Reasoning';
    const baseItem: DiscoveredItem = {
      resourceKey: 'rid:1',
      rid: '1',
      courseId: 101,
      sectionId: 501,
      sectionNumber: 2,
      sectionTitle: 'Week 2: Bayesian Inference',
      kind: 'resource',
      activityName: 'Lecture 2 Slides',
      folderName: null,
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=1',
      allyContentHash: null,
    };
    const opts = {
      course,
      courseRootFolder: root,
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: 180,
      maxSegmentLength: 65,
    };

    const lec = organizeItemPath({ ...opts, item: baseItem, resolvedFilename: 'L2_bayes.pdf' });
    expect(lec.relativePath).toBe(`${root}/01 Lectures/Week 02 - BASC0047 - Lecture 02.pdf`);
    expect(lec.sectionFolderName).toBe('Week 02 - Bayesian Inference');

    const reading = organizeItemPath({
      ...opts,
      item: { ...baseItem, activityName: 'Essential Reading: Jaynes' },
      resolvedFilename: 'jaynes_ch2.pdf',
    });
    expect(reading.relativePath).toBe(`${root}/03 Readings/W02 - Essential Reading - Jaynes.pdf`);
    expect(reading.sectionFolderName).toBe('Week 02 - Bayesian Inference');

    const lab = organizeItemPath({
      ...opts,
      item: { ...baseItem, kind: 'folder_file', folderName: 'Lab 02', activityName: 'lab2.R' },
      resolvedFilename: 'lab2.R',
    });
    expect(lab.relativePath).toBe(`${root}/02 Seminars & Labs/Week 02 - Bayesian Inference/Lab 02/lab2.R`);

    const cw = organizeItemPath({
      ...opts,
      item: { ...baseItem, kind: 'assign_intro', folderName: 'Coursework 1', activityName: 'Brief' },
      resolvedFilename: 'CW1_Brief.pdf',
    });
    expect(cw.relativePath).toBe(`${root}/04 Assessments/Coursework 1/Coursework 01 - Brief.pdf`);
  });
});

// ---------------------------------------------------------------------------
// P0-6: Build-managed Google config override separation (v0.1->v0.2 & future rotation)
// ---------------------------------------------------------------------------

describe('P0-6: DEFAULT_CONFIG managed Google keys/URLs override separation', () => {
  it('auto-recovers v0.1.0 empty googlePickerApiKey and propagates future key/URL rotations', () => {
    const v02Defaults: SyncConfig = {
      ...DEFAULT_CONFIG,
      googlePickerApiKey: 'AIzaV02ShippedKey',
      googlePickerBaseUrl: 'https://coursesync.me/picker.html',
      googleWebClientId: '293867263851-hohbfqmbjavlqit59otllqka40tskhsf.apps.googleusercontent.com',
      googleGcpProjectNumber: '293867263851',
    };

    // 1. v0.1.0 Edge user stored empty googlePickerApiKey: "" and v0.1 defaults
    const v01Saved: Partial<SyncConfig> = {
      schemaVersion: 1 as unknown as 2,
      destinationMode: 'google_drive',
      googlePickerApiKey: '',
      googlePickerBaseUrl: 'https://coursesync.me/picker.html',
      googleWebClientId: '293867263851-hohbfqmbjavlqit59otllqka40tskhsf.apps.googleusercontent.com',
      googleGcpProjectNumber: '293867263851',
    };
    const migratedToV02 = migrateConfig(v01Saved, v02Defaults);
    expect(migratedToV02.googlePickerApiKey).toBe('AIzaV02ShippedKey');
    expect(migratedToV02.googleConfigOverrides).toEqual({});

    // 2. Stripped storage omits raw managed keys so v0.3 key/URL rotation applies automatically
    const stored = stripManagedGoogleDefaultsForStorage(migratedToV02);
    expect('googlePickerApiKey' in stored).toBe(false);
    expect('googlePickerBaseUrl' in stored).toBe(false);
    expect('googleWebClientId' in stored).toBe(false);
    expect('googleGcpProjectNumber' in stored).toBe(false);

    const v03Defaults: SyncConfig = {
      ...v02Defaults,
      googlePickerApiKey: 'AIzaV03RotatedKey',
      googlePickerBaseUrl: 'https://v3.coursesync.me/picker.html',
    };
    const migratedToV03 = migrateConfig(stored as Partial<SyncConfig>, v03Defaults);
    expect(migratedToV03.googlePickerApiKey).toBe('AIzaV03RotatedKey');
    expect(migratedToV03.googlePickerBaseUrl).toBe('https://v3.coursesync.me/picker.html');

    // 3. Explicit custom user override survives upgrades, and clearing it to "" restores default
    const customPatch = applyGoogleConfigPatch(
      migratedToV03,
      { googlePickerBaseUrl: 'https://selfhosted.example.com/picker.html' },
      v03Defaults
    );
    expect(customPatch.googleConfigOverrides).toEqual({
      googlePickerBaseUrl: 'https://selfhosted.example.com/picker.html',
    });
    const storedCustom = stripManagedGoogleDefaultsForStorage({ ...migratedToV03, ...customPatch });
    const afterNextUpdate = migrateConfig(storedCustom as Partial<SyncConfig>, {
      ...v03Defaults,
      googlePickerBaseUrl: 'https://v4.coursesync.me/picker.html',
    });
    expect(afterNextUpdate.googlePickerBaseUrl).toBe('https://selfhosted.example.com/picker.html');

    const clearedPatch = applyGoogleConfigPatch(afterNextUpdate, { googlePickerBaseUrl: '' }, v03Defaults);
    expect(clearedPatch.googleConfigOverrides).toEqual({});
    expect(clearedPatch.googlePickerBaseUrl).toBe('https://v3.coursesync.me/picker.html');
  });
});

// ---------------------------------------------------------------------------
// P0-7: LocalDiskFullError immediate batch halt + SW catch-up & episode notifications
// ---------------------------------------------------------------------------

describe('P0-7: Disk full immediate batch halt, lastAttemptedScheduleAt & episode notification backoff', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as any).chrome;
  });

  it('DownloadsAdapter FILE_NO_SPACE & FsaaAdapter QuotaExceededError throw LocalDiskFullError and halt SyncEngine immediately', async () => {
    // 1. DownloadsAdapter FILE_NO_SPACE -> LocalDiskFullError
    const dlAdapter = new DownloadsAdapter('UCL_Moodle_Sync', {
      downloadBlob: async () => ({ downloadId: 1, state: 'interrupted', error: 'FILE_NO_SPACE' }),
      setDownloadsUi: async () => {},
      searchDownloadExists: async () => true,
    });
    if (typeof URL.createObjectURL !== 'function') {
      Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => 'blob:mock'), configurable: true });
      Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
    }
    await expect(
      dlAdapter.writeStream('a.pdf', {
        headerChunk: pdfBody('x'),
        restStream: null,
        expectedBytes: 10,
        mimeType: 'application/pdf',
      })
    ).rejects.toBeInstanceOf(LocalDiskFullError);

    // 2. FsaaAdapter QuotaExceededError -> LocalDiskFullError
    const abortSpy = vi.fn().mockResolvedValue(undefined);
    const fakeDir = {
      getDirectoryHandle: vi.fn().mockImplementation(async () => fakeDir),
      getFileHandle: vi.fn().mockResolvedValue({
        createWritable: vi.fn().mockResolvedValue({
          write: vi.fn().mockRejectedValue(new DOMException('No space', 'QuotaExceededError')),
          close: vi.fn(),
          abort: abortSpy,
        }),
      }),
    } as unknown as FileSystemDirectoryHandle;
    const fsaa = new FsaaAdapter(fakeDir);
    await expect(
      fsaa.writeStream('Course/a.pdf', {
        headerChunk: pdfBody('x'),
        restStream: null,
        mimeType: 'application/pdf',
      })
    ).rejects.toBeInstanceOf(LocalDiskFullError);
    expect(abortSpy).toHaveBeenCalledTimes(1);

    // 3. SyncEngine halts immediately after item 1 throws LocalDiskFullError (never fetches item 2!)
    const fetchedIds: number[] = [];
    const endBatchSpy = vi.fn().mockResolvedValue(undefined);
    const adapter = Object.assign(new MemoryAdapter(), { endBatch: endBatchSpy });
    adapter.writeStream = async () => {
      throw new LocalDiskFullError('Disk full (FILE_NO_SPACE)');
    };

    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: {
                  courses: [{ id: 101, fullname: 'BASC0047: Machine Reasoning 26/27', shortname: 'BASC0047_26-27', hidden: false }],
                  nextoffset: 1,
                },
              },
            ]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: [{ id: 1001, number: 1, title: 'Week 1', cmlist: [1, 2] }],
                cm: [
                  { id: 1, name: 'F1', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=1', visible: true },
                  { id: 2, name: 'F2', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=2', visible: true },
                ],
              }),
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      const m = /id=(\d+)/.exec(url);
      if (m) {
        fetchedIds.push(Number(m[1]));
        return new Response(pdfBody(`file ${m[1]}`) as BodyInit, {
          status: 200,
          headers: { 'content-disposition': `attachment; filename="file${m[1]}.pdf"` },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const eng = new SyncEngine({
      config: { ...DEFAULT_CONFIG, allyEnabled: false },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    });
    await expect(eng.run({ mode: 'sync' })).rejects.toBeInstanceOf(LocalDiskFullError);
    expect(fetchedIds).toEqual([1]); // Stopped immediately — never fetched item 2!
    expect(endBatchSpy).toHaveBeenCalledTimes(1);
  });

  it('SW prevents infinite catch-up after partial_error, throttles notifications once per episode, and notifies on needs_folder_selection', async () => {
    const makeEvent = () => {
      const listeners: Array<(...args: any[]) => any> = [];
      return { listeners, addListener: (fn: any) => listeners.push(fn), removeListener: vi.fn() };
    };
    const makeArea = () => {
      const data = new Map<string, unknown>();
      return {
        data,
        get: vi.fn(async (keys?: string | string[] | null) => {
          const out: Record<string, unknown> = {};
          const list = keys == null ? [...data.keys()] : Array.isArray(keys) ? keys : [keys];
          for (const k of list) if (data.has(k)) out[k] = structuredClone(data.get(k));
          return out;
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
        }),
        remove: vi.fn(async (k: string) => {
          data.delete(k);
        }),
        clear: vi.fn(async () => data.clear()),
      };
    };

    const local = makeArea();
    const session = makeArea();
    const alarms = new Map<string, any>();
    const notifCreate = vi.fn(async (_id: string, _opts: unknown) => '');
    const tabsCreate = vi.fn(async () => ({}));
    const onStartup = makeEvent();
    const onMessage = makeEvent();
    const onNotifClicked = makeEvent();

    (globalThis as any).chrome = {
      runtime: {
        id: 'ext-test',
        onInstalled: makeEvent(),
        onStartup,
        onMessage,
        onMessageExternal: makeEvent(),
        onConnect: makeEvent(),
        getURL: (p: string) => `chrome-extension://ext-test/${p}`,
        getContexts: vi.fn(async () => []),
        ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
        sendMessage: vi.fn(async () => ({ ok: true, acquired: true })),
        openOptionsPage: vi.fn(async () => {}),
      },
      storage: { local, session, onChanged: makeEvent() },
      alarms: {
        create: vi.fn(async (name: string, info: any) => alarms.set(name, info)),
        clear: vi.fn(async (name: string) => alarms.delete(name)),
        clearAll: vi.fn(async () => alarms.clear()),
        get: vi.fn(async (name: string) => alarms.get(name)),
        onAlarm: makeEvent(),
      },
      downloads: {
        onChanged: makeEvent(),
        setUiOptions: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
        search: vi.fn(async () => []),
      },
      notifications: { create: notifCreate, clear: vi.fn(), onClicked: onNotifClicked },
      action: {
        setBadgeText: vi.fn(async () => {}),
        setBadgeBackgroundColor: vi.fn(async () => {}),
        setBadgeTextColor: vi.fn(async () => {}),
        setTitle: vi.fn(async () => {}),
      },
      offscreen: {
        Reason: { DOM_PARSER: 'DOM_PARSER', BLOBS: 'BLOBS' },
        createDocument: vi.fn(async () => {}),
        closeDocument: vi.fn(async () => {}),
      },
      tabs: { create: tabsCreate },
      windows: { create: vi.fn(async () => ({})) },
      identity: {},
    };

    vi.resetModules();
    await import('../../src/background/serviceWorker');
    await new Promise((r) => setTimeout(r, 10));
    const send = (msg: unknown) =>
      new Promise<any>((resolve) => onMessage.listeners[0](msg, {}, resolve));

    // 1. Set fixed dailyTime to 00:01 (already passed today) and finish a partial_error sync (lastSuccessAt remains null!)
    await send({ type: 'UI_SAVE_CONFIG', patch: { scheduleMode: 'daily_time', dailyTime: '00:01', scheduleJitterMinutes: 0 } });
    await send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'run-partial',
      hadNetworkError: false,
      result: {
        ...INITIAL_PROGRESS,
        status: 'partial_error',
        mode: 'sync',
        errorCount: 1,
        finishedAt: Date.now(),
        lastSuccessAt: null,
      },
    });
    expect(typeof local.data.get(STORAGE_KEYS.LAST_SCHEDULED_ATTEMPT_AT)).toBe('number');
    alarms.clear();
    await onStartup.listeners[0]();
    expect(alarms.has(ALARM_WAKE_STABILIZE)).toBe(false); // No infinite catch-up loop!

    // 2. Once-per-episode notification backoff for auth + recovery reset
    await send({ type: 'RPC_NOTIFY_AUTH_REQUIRED', reason: 'needs_login', url: 'https://moodle.ucl.ac.uk', runId: 'a1' });
    await send({ type: 'RPC_NOTIFY_AUTH_REQUIRED', reason: 'needs_login', url: 'https://moodle.ucl.ac.uk', runId: 'a2' });
    await send({ type: 'RPC_NOTIFY_AUTH_REQUIRED', reason: 'needs_login', url: 'https://moodle.ucl.ac.uk', runId: 'a3' });
    expect(notifCreate).toHaveBeenCalledTimes(1);

    // 3. needs_folder_selection fires once per episode and click opens ?action=pick-fsaa for local_fsaa
    await send({ type: 'UI_SAVE_CONFIG', patch: { destinationMode: 'local_fsaa', fsaaFolderName: 'UCL' } });
    await send({ type: 'RPC_NOTIFY_FOLDER_SELECTION_REQUIRED', detail: 'Drive unplugged', runId: 'f1' });
    await send({ type: 'RPC_NOTIFY_FOLDER_SELECTION_REQUIRED', detail: 'Drive unplugged', runId: 'f2' });
    expect(notifCreate).toHaveBeenCalledTimes(2);
    expect(notifCreate.mock.calls[1][0]).toBe('coursesync-folder-selection');

    await onNotifClicked.listeners[0]('coursesync-folder-selection');
    expect(tabsCreate).toHaveBeenCalledWith({
      url: 'chrome-extension://ext-test/options/index.html?action=pick-fsaa',
    });

    // 4. Successful up_to_date sync clears all episodes so a future incident notifies again
    await send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'ok-1',
      hadNetworkError: false,
      result: { ...INITIAL_PROGRESS, status: 'up_to_date', mode: 'sync', finishedAt: Date.now() },
    });
    await send({ type: 'RPC_NOTIFY_AUTH_REQUIRED', reason: 'needs_login', url: 'https://moodle.ucl.ac.uk', runId: 'a4' });
    expect(notifCreate).toHaveBeenCalledTimes(3);

    // 5. RPC_NOTIFY_DISK_FULL notifies once per episode & sets status=error
    await send({ type: 'RPC_NOTIFY_DISK_FULL', detail: 'Disk full (FILE_NO_SPACE)', runId: 'd1' });
    await send({ type: 'RPC_NOTIFY_DISK_FULL', detail: 'Disk full (FILE_NO_SPACE)', runId: 'd2' });
    expect(notifCreate).toHaveBeenCalledTimes(4);
    expect(notifCreate.mock.calls[3][0]).toBe('coursesync-disk-full');
    expect((session.data.get(STORAGE_KEYS.PROGRESS) as any).status).toBe('error');

    // 6. UI_CLEAR_CACHE & destChanged strip both sectionFolderNames and pinnedSmartRoot
    await send({
      type: 'RPC_SAVE_COURSE_PREFERENCES',
      coursePreferences: {
        101: {
          courseId: 101,
          pinnedSmartRoot: '2026-27/BASC0047 - Machine Reasoning',
          sectionFolderNames: { 'id:1001': 'Week 01 - Intro' },
        },
      },
    });
    const cleared = await send({ type: 'UI_CLEAR_CACHE' });
    expect(cleared.ok).toBe(true);
    expect(cleared.config.coursePreferences[101].pinnedSmartRoot).toBeUndefined();
    expect(cleared.config.coursePreferences[101].sectionFolderNames).toBeUndefined();

    // 7. Raw chrome.storage.local never stores default managed Google keys
    const rawStored = local.data.get(STORAGE_KEYS.CONFIG) as Record<string, unknown>;
    expect('googlePickerApiKey' in rawStored).toBe(false);
    expect('googleWebClientId' in rawStored).toBe(false);
  });

  it('offscreen routes needs_folder_selection and LocalDiskFullError to their dedicated SW notification RPCs', async () => {
    const held = new Set<string>();
    const fakeLocks = {
      request: async (name: string, _opts: unknown, cb: (lock: unknown) => Promise<void>) => {
        if (held.has(name)) return cb(null);
        held.add(name);
        try {
          return await cb({ name });
        } finally {
          held.delete(name);
        }
      },
      query: async () => ({ held: [...held].map((name) => ({ name })), pending: [] }),
    };
    const runtimeOnMessage = { listeners: [] as Array<(...a: any[]) => any>, addListener(fn: any) { this.listeners.push(fn); } };
    const rpcCalls: any[] = [];
    const engineRun = vi.fn();

    Object.defineProperty(globalThis.navigator, 'locks', { value: fakeLocks, configurable: true });
    (globalThis as any).chrome = {
      runtime: {
        onMessage: runtimeOnMessage,
        connect: vi.fn(() => ({ postMessage: vi.fn(), disconnect: vi.fn(), onDisconnect: { addListener: vi.fn() } })),
        sendMessage: vi.fn(async (msg: any) => {
          rpcCalls.push(msg);
          if (msg.type === 'RPC_GET_CONFIG') return { ...DEFAULT_CONFIG };
          return { ok: true };
        }),
      },
    };
    vi.resetModules();
    vi.doMock('../../src/shared/db', () => ({
      appendSyncLog: vi.fn(async () => {}),
      requestPersistentStorage: vi.fn(async () => true),
    }));
    vi.doMock('../../src/storage/downloadsAdapter', () => ({
      DownloadsAdapter: class {},
      createOffscreenDownloadsTransport: () => ({}),
      sweepOrphanedOpfsTempFiles: vi.fn(async () => {}),
    }));
    vi.doMock('../../src/core/syncEngine', () => ({
      SyncEngine: class {
        lastRunHadNetworkError = false;
        run = engineRun;
        discoverCoursesOnly = vi.fn(async () => []);
      },
    }));
    try {
      await import('../../src/offscreen/offscreen');
      const onMsg = runtimeOnMessage.listeners[0];
      const start = () =>
        new Promise<any>((resolve) => onMsg({ type: 'OFFSCREEN_START_SYNC', mode: 'sync' }, {}, resolve));

      // Case 1: needs_folder_selection -> RPC_NOTIFY_FOLDER_SELECTION_REQUIRED
      engineRun.mockResolvedValueOnce({
        ...INITIAL_PROGRESS,
        status: 'needs_folder_selection',
        errorMessage: 'Folder deleted',
        finishedAt: Date.now(),
      });
      await start();
      await new Promise((r) => setTimeout(r, 20));
      expect(rpcCalls.some((m) => m.type === 'RPC_NOTIFY_FOLDER_SELECTION_REQUIRED' && m.detail === 'Folder deleted')).toBe(true);

      // Case 2: LocalDiskFullError -> RPC_NOTIFY_DISK_FULL
      rpcCalls.length = 0;
      engineRun.mockRejectedValueOnce(new LocalDiskFullError('Disk full (FILE_NO_SPACE) saving a.pdf'));
      await start();
      await new Promise((r) => setTimeout(r, 20));
      expect(rpcCalls.some((m) => m.type === 'RPC_NOTIFY_DISK_FULL' && String(m.detail).includes('FILE_NO_SPACE'))).toBe(true);
    } finally {
      vi.doUnmock('../../src/shared/db');
      vi.doUnmock('../../src/storage/downloadsAdapter');
      vi.doUnmock('../../src/core/syncEngine');
    }
  });
});

// ---------------------------------------------------------------------------
// P0-4 & P0-8: Select current Auto reset, confirmDestinationReset on all paths, 20h TTL
// ---------------------------------------------------------------------------

describe('P0-4 & P0-8: Select current Auto reset, destination confirmation guards & 20h catalog TTL', () => {
  let container: HTMLDivElement;
  let root: Root;
  let sentMessages: UiToSwMessage[];
  let mockConfig: SyncConfig;

  beforeEach(async () => {
    await clearAllDbStores();
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.history.replaceState(null, '', '/options/index.html');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    sentMessages = [];
    mockConfig = {
      ...DEFAULT_CONFIG,
      googleConnected: true,
      googleConnectedEmail: 'student@ucl.ac.uk',
      googleDriveFolderId: 'folder1234567890',
      googleDriveFolderName: 'My UCL Folder',
      discoveredCourses: [
        makeCourse({ id: 1, primaryCode: 'BASC0047', isInProgress: true }),
        makeCourse({ id: 2, primaryCode: 'COMP0002', isInProgress: false, academicYear: '25/26' }),
      ],
      coursePreferences: {
        1: { courseId: 1, enabled: false },
        2: { courseId: 2, enabled: true },
        99: { courseId: 99, enabled: true },
      },
    };
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          sentMessages.push(msg);
          if (msg.type === 'UI_GET_STATE') {
            return { config: mockConfig, progress: { ...INITIAL_PROGRESS }, nextScheduledAt: null };
          }
          if (msg.type === 'UI_SAVE_CONFIG') {
            mockConfig = { ...mockConfig, ...msg.patch };
            return { ok: true, config: mockConfig };
          }
          if (msg.type === 'UI_SET_COURSE_PREFS') {
            const nextPrefs = { ...mockConfig.coursePreferences };
            for (const [id, patch] of Object.entries(msg.prefs)) {
              const cid = Number(id);
              nextPrefs[cid] = mergeCoursePreference(nextPrefs[cid] ?? { courseId: cid }, patch);
            }
            mockConfig = { ...mockConfig, coursePreferences: nextPrefs };
            return { ok: true, config: mockConfig };
          }
          return { ok: true, config: mockConfig };
        }),
        openOptionsPage: vi.fn(),
      },
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('COURSE_CATALOG_TTL_MS is 20 hours (safe across 23h DST spring-forward days)', () => {
    expect(COURSE_CATALOG_TTL_MS).toBe(20 * 60 * 60 * 1000);
  });

  it('Select current resets enabled overrides to null (Auto) instead of freezing enabled booleans', async () => {
    await act(async () => {
      root.render(<OptionsApp />);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('#tab-courses')!.click();
    });
    const selectCurrentBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Select current'
    );
    expect(selectCurrentBtn).toBeDefined();

    await act(async () => {
      selectCurrentBtn!.click();
    });

    const bulkMsg = sentMessages.find((m) => m.type === 'UI_SET_COURSE_PREFS');
    expect(bulkMsg).toEqual({
      type: 'UI_SET_COURSE_PREFS',
      prefs: {
        1: { enabled: null },
        2: { enabled: null },
        99: { enabled: null },
      },
    });
    // Resulting stored prefs have NO `enabled` property -> stay Auto across future years!
    expect('enabled' in mockConfig.coursePreferences[1]).toBe(false);
    expect('enabled' in mockConfig.coursePreferences[2]).toBe(false);
    expect('enabled' in mockConfig.coursePreferences[99]).toBe(false);
  });

  it('prompts confirmDestinationReset on Downloads subfolder blur, Google default folder, Picker, and active-Drive Disconnect', async () => {
    // Seed 1 journal entry so confirmDestinationReset() triggers window.confirm
    await putJournalEntry(makeJournalEntry());
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

    await act(async () => {
      root.render(<OptionsApp />);
    });

    // 1. Downloads subfolder blur: cancelling confirm aborts UI_SAVE_CONFIG
    const subInput = container.querySelector<HTMLInputElement>('input[aria-label="Downloads subfolder name"]');
    expect(subInput).not.toBeNull();
    await act(async () => {
      subInput!.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(subInput, 'New_Folder');
      subInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      subInput!.blur();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(sentMessages.some((m) => m.type === 'UI_SAVE_CONFIG')).toBe(false);

    // 2. Google "Use UCL_Moodle_Sync" -> prompts confirm, cancelled -> no RPC sent
    const useDefaultBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('UCL_Moodle_Sync')
    );
    await act(async () => {
      useDefaultBtn!.click();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(sentMessages.some((m) => m.type === 'UI_GOOGLE_CREATE_DEFAULT_FOLDER')).toBe(false);

    // 3. Google "Choose folder..." (Picker) -> prompts confirm, cancelled -> no RPC sent
    const gdriveCard = Array.from(container.querySelectorAll('[role="radio"]')).find((el) =>
      el.textContent?.includes('Google Drive')
    )!;
    const pickerBtn = Array.from(gdriveCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Choose folder')
    );
    await act(async () => {
      pickerBtn!.click();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(3);
    expect(sentMessages.some((m) => m.type === 'UI_GOOGLE_OPEN_PICKER')).toBe(false);

    // 4. Google Disconnect while destinationMode === 'downloads' does NOT wipe journal -> no confirm prompt
    const disconnectBtn = Array.from(gdriveCard.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Disconnect'
    );
    await act(async () => {
      disconnectBtn!.click();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(3);
    expect(sentMessages.some((m) => m.type === 'UI_GOOGLE_DISCONNECT')).toBe(true);

    // 5. Google Disconnect while destinationMode === 'google_drive' DOES reset journal -> prompts confirm!
    sentMessages.length = 0;
    mockConfig = { ...mockConfig, destinationMode: 'google_drive' };
    await act(async () => {
      root.unmount();
      root = createRoot(container);
      root.render(<OptionsApp />);
    });
    const gdriveCard2 = Array.from(container.querySelectorAll('[role="radio"]')).find((el) =>
      el.textContent?.includes('Google Drive')
    )!;
    const disconnectBtn2 = Array.from(gdriveCard2.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Disconnect'
    );
    await act(async () => {
      disconnectBtn2!.click();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(4);
    expect(sentMessages.some((m) => m.type === 'UI_GOOGLE_DISCONNECT')).toBe(false);

    // 6. Confirming window.confirm allows active-Drive Disconnect to proceed cleanly
    confirmSpy.mockReturnValue(true);
    await act(async () => {
      disconnectBtn2!.click();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(5);
    expect(sentMessages.some((m) => m.type === 'UI_GOOGLE_DISCONNECT')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Adversarial review regression tests (all 9 fixes + live v0.1->v0.2 upgrade)
// ---------------------------------------------------------------------------

describe('Adversarial review regression tests', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete (globalThis as any).chrome;
    delete (globalThis as any).__DEFAULT_PICKER_API_KEY__;
  });

  it('Bug 1: pinned unnumbered section never splits into flat WNN when later renamed to Week N', () => {
    const course = makeCourse();
    const root = '2026-27/BASC0047 - Machine Reasoning';
    const item: DiscoveredItem = {
      resourceKey: 'rid:2',
      rid: '2',
      courseId: 101,
      sectionId: 501,
      sectionNumber: 1,
      sectionTitle: 'Week 1: Introduction',
      kind: 'resource',
      activityName: 'Lecture 2',
      folderName: null,
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=2',
      allyContentHash: null,
    };
    const lec = organizeItemPath({
      course,
      courseRootFolder: root,
      item,
      resolvedFilename: 'Lecture_02.pdf',
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: 180,
      maxSegmentLength: 65,
      pinnedSectionFolderName: 'Introduction',
    });
    expect(lec.relativePath).toBe(`${root}/01 Lectures/Introduction/Lecture 02.pdf`);
    expect(lec.sectionFolderName).toBe('Introduction');

    const reading = organizeItemPath({
      course,
      courseRootFolder: root,
      item: { ...item, activityName: 'Essential Reading: Paper' },
      resolvedFilename: 'paper.pdf',
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: 180,
      maxSegmentLength: 65,
      pinnedSectionFolderName: 'Introduction',
    });
    expect(reading.relativePath).toBe(`${root}/03 Readings/Essential Reading - Paper.pdf`);
  });

  it('Bug 2: Pass 2 disambiguates colliding support hub root against already-synced pinnedSmartRoot', async () => {
    const adapter = new MemoryAdapter();
    const hub2526 = makeCourse({
      id: 201,
      fullname: 'PALS Student Hub 25/26',
      shortname: 'PALSHUB_25-26',
      codes: [],
      primaryCode: 'COURSE_201',
      academicYear: '25/26',
      cleanTitle: 'PALS Student Hub',
      categoryType: 'support',
      isInProgress: true,
    });
    const hub2627 = makeCourse({
      id: 202,
      fullname: 'PALS Student Hub 26/27',
      shortname: 'PALSHUB_26-27',
      codes: [],
      primaryCode: 'COURSE_202',
      academicYear: '26/27',
      cleanTitle: 'PALS Student Hub',
      categoryType: 'support',
      isInProgress: true,
    });
    const prefs: Record<number, CoursePreference> = {
      201: { courseId: 201, pinnedSmartRoot: '99 Department & Hubs/PALS Student Hub' },
      202: { courseId: 202 },
    };

    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string; args: any }>;
        if (body[0].methodname === 'core_courseformat_get_state') {
          const cid = body[0].args.courseid;
          const cmId = cid === 201 ? 801 : 802;
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: JSON.stringify({
                  section: [{ id: cid * 10, number: 0, title: 'General', cmlist: [cmId] }],
                  cm: [
                    {
                      id: cmId,
                      name: 'Handbook',
                      module: 'resource',
                      url: `https://moodle.ucl.ac.uk/mod/resource/view.php?id=${cmId}`,
                      visible: true,
                    },
                  ],
                }),
              },
            ]),
            { status: 200 }
          );
        }
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      if (url.includes('id=801')) {
        return new Response(pdfBody('hub-2526') as BodyInit, {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="Handbook.pdf"' },
        });
      }
      if (url.includes('id=802')) {
        return new Response(pdfBody('hub-2627') as BodyInit, {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="Handbook.pdf"' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await new SyncEngine({
      config: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        allyEnabled: false,
        discoveredCourses: [hub2526, hub2627],
        lastCourseDiscoveryAt: Date.now(),
        coursePreferences: prefs,
      },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync' });

    const files = adapter.keys().sort();
    expect(files).toHaveLength(2);
    // Already-synced pinnedSmartRoot (201) stays untouched; colliding customFolderName (202) gets disambiguated!
    expect(files.some((f) => f.startsWith('99 Department & Hubs/PALS Student Hub/'))).toBe(true);
    expect(files.some((f) => f.startsWith('99 Department & Hubs/PALS Student Hub (2026-27)/'))).toBe(true);
    const f201 = files.find((f) => f.startsWith('99 Department & Hubs/PALS Student Hub/'))!;
    const f202 = files.find((f) => f.startsWith('99 Department & Hubs/PALS Student Hub (2026-27)/'))!;
    expect(adapter.text(f201)).toBe('%PDF-1.7 hub-2526');
    expect(adapter.text(f202)).toBe('%PDF-1.7 hub-2627');
  });

  it('Bug 3: already-synced upgrading course pins pinnedSmartRoot even when 0 new items arrive, while empty shell stays unpinned', async () => {
    // Seed an existing synced entry for course 101 (simulating a pre-pinnedSmartRoot upgrade)
    await putJournalEntry(
      makeJournalEntry({
        resourceKey: 'rid:501',
        rid: '501',
        courseId: 101,
        finalFilename: 'Lecture1.pdf',
        relativePath: '2026-27/BASC0047 - Machine Reasoning/01 Lectures/W01 - Lecture1.pdf',
      })
    );

    const c101 = makeCourse({ id: 101, fullname: 'BASC0047: Machine Reasoning 26/27' });
    const c102Empty = makeCourse({
      id: 102,
      fullname: 'COMP0099: Empty Shell Course 26/27',
      shortname: 'COMP0099_26-27',
      codes: ['COMP0099'],
      primaryCode: 'COMP0099',
      cleanTitle: 'Empty Shell Course',
    });
    const adapter = new MemoryAdapter();
    let prefs: Record<number, CoursePreference> = {};
    const onPrefs = async (p: Record<number, Partial<CoursePreference>>) => {
      for (const [id, patch] of Object.entries(p)) {
        const cid = Number(id);
        prefs = { ...prefs, [cid]: mergeCoursePreference(prefs[cid] ?? { courseId: cid }, patch) };
      }
    };

    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string; args: any }>;
        if (body[0].methodname === 'core_courseformat_get_state') {
          const cid = body[0].args.courseid;
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: JSON.stringify(
                  cid === 101
                    ? {
                        section: [{ id: 1001, number: 1, title: 'Week 1: Intro', cmlist: [501] }],
                        cm: [
                          {
                            id: 501,
                            name: 'Lecture 1',
                            module: 'resource',
                            url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=501',
                            visible: true,
                          },
                        ],
                      }
                    : { section: [], cm: [] }
                ),
              },
            ]),
            { status: 200 }
          );
        }
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      throw new Error(`Unexpected URL: ${url}`);
    });

    const res = await new SyncEngine({
      config: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        allyEnabled: false,
        discoveredCourses: [c101, c102Empty],
        lastCourseDiscoveryAt: Date.now(),
        coursePreferences: prefs,
      },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
      onCoursePreferencesUpdated: onPrefs,
    }).run({ mode: 'sync' });

    expect(res.status).toBe('up_to_date');
    expect(res.newFilesCount).toBe(0);
    // Already-synced course 101 IS pinned even with 0 new files; empty shell 102 is NOT prematurely pinned!
    expect(prefs[101]?.pinnedSmartRoot).toBe('2026-27/BASC0047 - Machine Reasoning');
    expect(prefs[102]?.pinnedSmartRoot).toBeUndefined();
  });

  it('Bug 4: forceVerify sync picks newest legacy $revision entry and normalizes its key in courseUsedPaths without creating _v2 duplicates', async () => {
    const olderKey = 'url:/pluginfile.php/99/mod_folder/content/5/handout.pdf';
    const newerKey = 'url:/pluginfile.php/99/mod_folder/content/7/handout.pdf';
    const canonicalKey = 'url:/pluginfile.php/99/mod_folder/content/0/handout.pdf';
    const relPath = '2026-27/BASC0047 - Machine Reasoning/02 Seminars & Labs/Week 01 - Intro/Lab 1/Handout.pdf';
    const bodyBytes = pdfBody('handout');
    await putJournalEntry(
      makeJournalEntry({
        resourceKey: olderKey,
        rid: null,
        courseId: 101,
        etag: '"old-etag"',
        httpContentLength: bodyBytes.byteLength,
        finalFilename: 'handout.pdf',
        relativePath: relPath,
        syncedAt: 500,
        lastCheckedAt: 500,
      })
    );
    await putJournalEntry(
      makeJournalEntry({
        resourceKey: newerKey,
        rid: null,
        courseId: 101,
        etag: '"new-etag"',
        httpContentLength: bodyBytes.byteLength,
        finalFilename: 'handout.pdf',
        relativePath: relPath,
        syncedAt: 2000,
        lastCheckedAt: 2000,
      })
    );

    const adapter = new MemoryAdapter();
    adapter.files.set(relPath, bodyBytes);
    let serverEtag = '"new-etag"';
    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: {
                  courses: [{ id: 101, fullname: 'BASC0047: Machine Reasoning 26/27', shortname: 'BASC0047_26-27', hidden: false }],
                  nextoffset: 1,
                },
              },
            ]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: [{ id: 1001, number: 1, title: 'Week 1: Intro', cmlist: [50] }],
                cm: [
                  {
                    id: 50,
                    name: 'Lab 1',
                    module: 'folder',
                    url: 'https://moodle.ucl.ac.uk/mod/folder/view.php?id=50',
                    visible: true,
                  },
                ],
              }),
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/mod/folder/view.php?id=50')) {
        return new Response(
          `<div id="region-main"><div class="foldertree">
            <a href="https://moodle.ucl.ac.uk/pluginfile.php/99/mod_folder/content/9/handout.pdf">handout.pdf</a>
          </div></div>`,
          { status: 200 }
        );
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      if (url.includes('/pluginfile.php/')) {
        return new Response(bodyBytes as BodyInit, {
          status: 200,
          headers: {
            etag: serverEtag,
            'content-length': String(bodyBytes.byteLength),
            'content-type': 'application/pdf',
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const syncRes = await new SyncEngine({
      config: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        revisionCheckWindow: 'all_active',
        allyEnabled: false,
        discoveredCourses: [makeCourse()],
        lastCourseDiscoveryAt: Date.now(),
      },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync', forceVerify: true });

    // Matched newerKey's etag -> 0 re-downloads and legacy entries deduplicated to canonicalKey!
    expect(syncRes.newFilesCount).toBe(0);
    expect(syncRes.updatedFilesCount).toBe(0);
    expect((await getAllJournalEntries()).map((e) => e.resourceKey)).toEqual([canonicalKey]);

    // Re-seed olderKey + newerKey, remove the file on disk, and serve a revised etag -> re-downloads cleanly to `relPath` (NOT `_v2`)!
    await clearAllDbStores();
    await putJournalEntry(
      makeJournalEntry({
        resourceKey: olderKey,
        rid: null,
        courseId: 101,
        etag: '"old-etag"',
        finalFilename: 'handout.pdf',
        relativePath: relPath,
        syncedAt: 500,
        lastCheckedAt: 500,
      })
    );
    await putJournalEntry(
      makeJournalEntry({
        resourceKey: newerKey,
        rid: null,
        courseId: 101,
        etag: '"new-etag"',
        finalFilename: 'handout.pdf',
        relativePath: relPath,
        syncedAt: 2000,
        lastCheckedAt: 2000,
      })
    );
    adapter.files.clear();
    serverEtag = '"revised-etag"';
    const syncRes2 = await new SyncEngine({
      config: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        revisionCheckWindow: 'all_active',
        allyEnabled: false,
        discoveredCourses: [makeCourse()],
        lastCourseDiscoveryAt: Date.now(),
      },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync', forceVerify: true });
    expect(syncRes2.updatedFilesCount).toBe(1);
    expect(adapter.files.has(relPath)).toBe(true);
    expect(adapter.keys().some((k) => k.includes('_v2'))).toBe(false);
  });

  it('Bug 5 + live P0-6: preserves unstripped custom Google URL over DEFAULT_CONFIG AND recovers v0.1.0 empty Picker key in SW UI_GOOGLE_OPEN_PICKER', async () => {
    // 1. Spreading DEFAULT_CONFIG (which carries googleConfigOverrides: {}) with a custom URL must keep it
    const migrated = migrateConfig({
      ...DEFAULT_CONFIG,
      googlePickerBaseUrl: 'https://selfhosted.example/picker.html',
    });
    expect(migrated.googlePickerBaseUrl).toBe('https://selfhosted.example/picker.html');
    expect(migrated.googleConfigOverrides?.googlePickerBaseUrl).toBe('https://selfhosted.example/picker.html');

    // 2. Full SW v0.1.0 -> v0.2.0 live storage upgrade + UI_GOOGLE_OPEN_PICKER launch verification
    const makeEvent = () => {
      const listeners: Array<(...args: any[]) => any> = [];
      return { listeners, addListener: (fn: any) => listeners.push(fn), removeListener: vi.fn() };
    };
    const makeArea = (initial?: Record<string, unknown>) => {
      const data = new Map<string, unknown>(Object.entries(initial ?? {}));
      return {
        data,
        get: vi.fn(async (keys?: string | string[] | null) => {
          const out: Record<string, unknown> = {};
          const list = keys == null ? [...data.keys()] : Array.isArray(keys) ? keys : [keys];
          for (const k of list) if (data.has(k)) out[k] = structuredClone(data.get(k));
          return out;
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
        }),
        remove: vi.fn(async (k: string) => {
          data.delete(k);
        }),
        clear: vi.fn(async () => data.clear()),
      };
    };

    // Seed raw Edge v0.1.0 storage with empty googlePickerApiKey: "" and a valid web OAuth token
    const local = makeArea({
      [STORAGE_KEYS.CONFIG]: {
        schemaVersion: 1,
        destinationMode: 'google_drive',
        googleConnected: true,
        scheduleJitterMinutes: 2,
        googlePickerApiKey: '',
        googlePickerBaseUrl: 'https://coursesync.me/picker.html',
        googleGcpProjectNumber: '293867263851',
        googleWebClientId: '293867263851-hohbfqmbjavlqit59otllqka40tskhsf.apps.googleusercontent.com',
      },
    });
    const session = makeArea({
      [STORAGE_KEYS.WEB_AUTH_TOKEN]: {
        accessToken: 'test-oauth-access-token',
        expiresAt: Date.now() + 3600_000,
      },
    });
    const windowsCreate = vi.fn(async () => ({}));
    const onInstalled = makeEvent();
    const onMessage = makeEvent();

    (globalThis as any).__DEFAULT_PICKER_API_KEY__ = 'AIzaSyTestV02RecoveredKey';
    (globalThis as any).chrome = {
      runtime: {
        id: 'edge-ext-id',
        onInstalled,
        onStartup: makeEvent(),
        onMessage,
        onMessageExternal: makeEvent(),
        onConnect: makeEvent(),
        getURL: (p: string) => `chrome-extension://edge-ext-id/${p}`,
        getContexts: vi.fn(async () => []),
        ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
        sendMessage: vi.fn(async () => ({ ok: true })),
        openOptionsPage: vi.fn(async () => {}),
      },
      storage: { local, session, onChanged: makeEvent() },
      alarms: {
        create: vi.fn(async () => {}),
        clear: vi.fn(async () => {}),
        clearAll: vi.fn(async () => {}),
        get: vi.fn(async () => undefined),
        onAlarm: makeEvent(),
      },
      downloads: {
        onChanged: makeEvent(),
        setUiOptions: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
        search: vi.fn(async () => []),
      },
      notifications: { create: vi.fn(async () => ''), clear: vi.fn(), onClicked: makeEvent() },
      action: {
        setBadgeText: vi.fn(async () => {}),
        setBadgeBackgroundColor: vi.fn(async () => {}),
        setBadgeTextColor: vi.fn(async () => {}),
        setTitle: vi.fn(async () => {}),
      },
      offscreen: {
        Reason: { DOM_PARSER: 'DOM_PARSER', BLOBS: 'BLOBS' },
        createDocument: vi.fn(async () => {}),
        closeDocument: vi.fn(async () => {}),
      },
      tabs: { create: vi.fn(async () => ({})) },
      windows: { create: windowsCreate },
      identity: {},
    };

    vi.resetModules();
    await import('../../src/background/serviceWorker');
    await new Promise((r) => setTimeout(r, 10));

    // Fire onInstalled -> cleans legacy raw keys from chrome.storage.local
    await onInstalled.listeners[0]();
    const cleanedStored = local.data.get(STORAGE_KEYS.CONFIG) as Record<string, unknown>;
    expect('googlePickerApiKey' in cleanedStored).toBe(false);
    expect('googlePickerBaseUrl' in cleanedStored).toBe(false);

    // Launch Picker -> URL hash fragment MUST contain the recovered v0.2 build apiKey!
    const send = (msg: unknown) =>
      new Promise<any>((resolve) => onMessage.listeners[0](msg, {}, resolve));
    const res = await send({ type: 'UI_GOOGLE_OPEN_PICKER' });
    expect(res.ok).toBe(true);
    expect(windowsCreate).toHaveBeenCalledTimes(1);
    const launchedUrl = new URL((windowsCreate.mock.calls[0] as any)[0].url);
    const hashParams = new URLSearchParams(launchedUrl.hash.replace(/^#/, ''));
    expect(hashParams.get('apiKey')).toBe('AIzaSyTestV02RecoveredKey');
    expect(hashParams.get('appId')).toBe('293867263851');
  });

  it('Bug 6: rejects chained dates (12/24/25, 01/25/26, 2024-25-26) while keeping code-year pairs, and deactivates expired cached courses on HTML fallback', async () => {
    expect(extractAcademicYear('COMP0010: Exam 12/24/25')).toBeNull();
    expect(extractAcademicYear('Submission 01/25/26')).toBeNull();
    expect(extractAcademicYear('Data 2024-25-26')).toBeNull();
    expect(cleanCourseTitle('COMP0010: Exam 12/24/25 (26/27)', 'COMP0010')).toBe('Exam 12/24/25');
    expect(cleanCourseTitle('COMP0010: Week 12 - 26/27', 'COMP0010')).toBe('Week 12');
    expect(extractAcademicYear('COMP0010-26/27')).toBe('26/27');
    expect(extractAcademicYear('BASC0047/26-27')).toBe('26/27');
    expect(extractAcademicYear('COMP0010: Week 12 - 26/27')).toBe('26/27');

    // WAF 403 HTML fallback with a cached course whose explicit endDate has passed
    const expiredCached = makeCourse({
      id: 301,
      fullname: 'COMP0010: Term 1 Course 25/26',
      academicYear: '25/26',
      isInProgress: true,
      endDate: Date.parse('2025-12-18T00:00:00Z') / 1000,
    });
    const mockFetch = vi.fn().mockResolvedValue(new Response('Forbidden', { status: 403 }));
    const ajax = new MoodleAjaxClient({ fetchImpl: mockFetch as unknown as typeof fetch, initialSesskey: 'SK' });
    const courses = await discoverEnrolledCourses(
      ajax,
      '<html><a href="https://moodle.ucl.ac.uk/course/view.php?id=301">COMP0010: Term 1 Course 25/26</a></html>',
      undefined,
      { previousCatalog: [expiredCached], nowMs: Date.parse('2026-02-01T12:00:00Z') }
    );
    expect(courses[0].isInProgress).toBe(false);
  });

  it('Bug 7: FsaaAdapter createWritable QuotaExceededError and DownloadsAdapter OPFS createWritable QuotaExceededError throw LocalDiskFullError and clean up', async () => {
    // 1. FSAA createWritable() throws QuotaExceededError -> cancels stream & throws LocalDiskFullError
    const cancelSpy1 = vi.fn().mockResolvedValue(undefined);
    const fakeDir = {
      getDirectoryHandle: vi.fn().mockImplementation(async () => fakeDir),
      getFileHandle: vi.fn().mockResolvedValue({
        createWritable: vi.fn().mockRejectedValue(new DOMException('No space', 'QuotaExceededError')),
      }),
    } as unknown as FileSystemDirectoryHandle;
    const fsaa = new FsaaAdapter(fakeDir);
    await expect(
      fsaa.writeStream('Course/a.pdf', {
        headerChunk: pdfBody('x'),
        restStream: { cancel: cancelSpy1 } as unknown as ReadableStream<Uint8Array>,
        mimeType: 'application/pdf',
      })
    ).rejects.toBeInstanceOf(LocalDiskFullError);
    expect(cancelSpy1).toHaveBeenCalledTimes(1);

    // 2. DownloadsAdapter OPFS createWritable() throws QuotaExceededError -> deletes temp file, cancels stream & throws LocalDiskFullError
    const cancelSpy2 = vi.fn().mockResolvedValue(undefined);
    const removeEntrySpy = vi.fn().mockResolvedValue(undefined);
    const origStorage = navigator.storage;
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        getDirectory: vi.fn().mockResolvedValue({
          getFileHandle: vi.fn().mockResolvedValue({
            createWritable: vi.fn().mockRejectedValue(new DOMException('Quota exceeded', 'QuotaExceededError')),
          }),
          removeEntry: removeEntrySpy,
        }),
      },
    });
    try {
      const dl = new DownloadsAdapter('UCL_Moodle_Sync', {
        downloadBlob: vi.fn(),
        setDownloadsUi: vi.fn(),
        searchDownloadExists: vi.fn(),
      });
      await expect(
        dl.writeStream('Course/big.pdf', {
          headerChunk: pdfBody('x'),
          restStream: { cancel: cancelSpy2 } as unknown as ReadableStream<Uint8Array>,
          expectedBytes: 20 * 1024 * 1024,
          mimeType: 'application/pdf',
        })
      ).rejects.toBeInstanceOf(LocalDiskFullError);
      expect(removeEntrySpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy2).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, 'storage', { configurable: true, value: origStorage });
    }
  });

  it('Bug 8: SW records LAST_SCHEDULED_ATTEMPT_AT when offline alarm retries exhaust', async () => {
    const makeEvent = () => {
      const listeners: Array<(...args: any[]) => any> = [];
      return { listeners, addListener: (fn: any) => listeners.push(fn), removeListener: vi.fn() };
    };
    const makeArea = (initial?: Record<string, unknown>) => {
      const data = new Map<string, unknown>(Object.entries(initial ?? {}));
      return {
        data,
        get: vi.fn(async (keys?: string | string[] | null) => {
          const out: Record<string, unknown> = {};
          const list = keys == null ? [...data.keys()] : Array.isArray(keys) ? keys : [keys];
          for (const k of list) if (data.has(k)) out[k] = structuredClone(data.get(k));
          return out;
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
        }),
        remove: vi.fn(async (k: string) => data.delete(k)),
        clear: vi.fn(async () => data.clear()),
      };
    };

    const local = makeArea({
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        discoveredCourses: [makeCourse()],
      },
    });
    const session = makeArea({ [STORAGE_KEYS.RETRY_ATTEMPT]: 99 }); // Past final retry slot
    const onAlarm = makeEvent();
    const origOnLine = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });

    (globalThis as any).chrome = {
      runtime: {
        id: 'ext-offline',
        onInstalled: makeEvent(),
        onStartup: makeEvent(),
        onMessage: makeEvent(),
        onMessageExternal: makeEvent(),
        onConnect: makeEvent(),
        getURL: (p: string) => `chrome-extension://ext-offline/${p}`,
        getContexts: vi.fn(async () => []),
        ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
        sendMessage: vi.fn(async () => ({ ok: true })),
        openOptionsPage: vi.fn(async () => {}),
      },
      storage: { local, session, onChanged: makeEvent() },
      alarms: {
        create: vi.fn(async () => {}),
        clear: vi.fn(async () => {}),
        clearAll: vi.fn(async () => {}),
        get: vi.fn(async () => undefined),
        onAlarm,
      },
      downloads: { onChanged: makeEvent(), setUiOptions: vi.fn(async () => {}), cancel: vi.fn(async () => {}), search: vi.fn(async () => []) },
      notifications: { create: vi.fn(async () => ''), clear: vi.fn(), onClicked: makeEvent() },
      action: { setBadgeText: vi.fn(async () => {}), setBadgeBackgroundColor: vi.fn(async () => {}), setBadgeTextColor: vi.fn(async () => {}), setTitle: vi.fn(async () => {}) },
      offscreen: { Reason: { DOM_PARSER: 'DOM_PARSER', BLOBS: 'BLOBS' }, createDocument: vi.fn(async () => {}), closeDocument: vi.fn(async () => {}) },
      tabs: { create: vi.fn(async () => ({})) },
      windows: { create: vi.fn(async () => ({})) },
      identity: {},
    };

    try {
      vi.resetModules();
      await import('../../src/background/serviceWorker');
      await new Promise((r) => setTimeout(r, 10));
      await onAlarm.listeners[0]({ name: ALARM_OFFLINE_RETRY, scheduledTime: Date.now() });
      expect(typeof local.data.get(STORAGE_KEYS.LAST_SCHEDULED_ATTEMPT_AT)).toBe('number');
    } finally {
      if (origOnLine) Object.defineProperty(Navigator.prototype, 'onLine', origOnLine);
      else delete (navigator as any).onLine;
    }
  });

  it('Bug 9: Options ?action=pick-fsaa dismisses stale banner after picking folder, and demo mockChrome mirrors SW Auto prefs & UI_CLEAR_CACHE', async () => {
    // 1. Demo mockChrome starts with Auto prefs ({}) and UI_CLEAR_CACHE strips pins & notifies subscribers
    const demo = installDemoChromeMock(() => {});
    expect(demo.getConfig().coursePreferences).toEqual({});
    const send = (globalThis as any).chrome.runtime.sendMessage;
    await send({
      type: 'UI_SET_COURSE_PREF',
      courseId: 101,
      pref: { pinnedSmartRoot: '2026-27/BASC0047 - Machine Reasoning', sectionFolderNames: { 'id:1': 'Week 01' } },
    });
    const subSpy = vi.fn();
    demo.subscribe(subSpy);
    const cleared = await send({ type: 'UI_CLEAR_CACHE' });
    expect(cleared.config.coursePreferences[101].pinnedSmartRoot).toBeUndefined();
    expect(cleared.config.coursePreferences[101].sectionFolderNames).toBeUndefined();
    expect(subSpy).toHaveBeenCalledTimes(1);

    // 2. Options ?action=pick-fsaa dismisses the "Local folder unavailable" alert after a folder is chosen
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.history.replaceState(null, '', '/options/index.html?action=pick-fsaa');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const origPicker = window.showDirectoryPicker;
    window.showDirectoryPicker = vi.fn().mockResolvedValue({
      name: 'NewSyncFolder',
      kind: 'directory',
    }) as any;

    let cfg: SyncConfig = { ...DEFAULT_CONFIG, destinationMode: 'local_fsaa', fsaaFolderName: 'OldFolder' };
    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          if (msg.type === 'UI_GET_STATE') return { config: cfg, progress: { ...INITIAL_PROGRESS }, nextScheduledAt: null };
          if (msg.type === 'UI_SAVE_CONFIG') {
            cfg = { ...cfg, ...msg.patch };
            return { ok: true, config: cfg };
          }
          return { ok: true, config: cfg };
        }),
        openOptionsPage: vi.fn(),
      },
    };
    try {
      await act(async () => {
        root.render(<OptionsApp />);
      });
      expect(container.textContent).toContain('Local folder unavailable');
      const alertBtn = container.querySelector<HTMLButtonElement>('.alert-warn button');
      expect(alertBtn).not.toBeNull();
      await act(async () => {
        alertBtn!.click();
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(container.textContent).not.toContain('Local folder unavailable');
    } finally {
      window.showDirectoryPicker = origPicker;
      await act(async () => {
        root.unmount();
      });
      container.remove();
      window.history.replaceState(null, '', '/options/index.html');
    }
  });

  it('auto-unchecks courses whose Moodle endDate passed, clears stale enabled:true on active->ended transition, and returns re-checked active courses to Auto (null)', async () => {
    const nowMs = Date.UTC(2027, 0, 20, 12, 0, 0); // 20 Jan 2027
    const endedYesterdaySec = Math.floor(Date.UTC(2027, 0, 19, 12, 0, 0) / 1000);
    const endsNextMonthSec = Math.floor(Date.UTC(2027, 1, 20, 12, 0, 0) / 1000);

    // 1. Explicit Moodle endDate in the past flips isInProgress -> false even if Moodle returned it under `inprogress`
    const endedCourse = normalizeCourseRecord(
      {
        id: 501,
        fullname: 'BASC0047: Machine Reasoning (Term 1) 26/27',
        shortname: 'BASC0047_26-27',
        enddate: endedYesterdaySec,
        hidden: false,
      },
      true,
      nowMs
    );
    const activeCourse = normalizeCourseRecord(
      {
        id: 502,
        fullname: 'COMP0088: Machine Learning (Term 2) 26/27',
        shortname: 'COMP0088_26-27',
        enddate: endsNextMonthSec,
        hidden: false,
      },
      true,
      nowMs
    );
    expect(endedCourse.isInProgress).toBe(false);
    expect(activeCourse.isInProgress).toBe(true);

    // 2. Active -> ended transition clears stale `enabled: true`, while manual archive opt-in on an ALREADY ended course stays checked
    const prevCatalog: DiscoveredCourse[] = [
      { ...endedCourse, isInProgress: true },
      makeCourse({ id: 503, academicYear: '24/25', isInProgress: false }),
    ];
    const nextCatalog: DiscoveredCourse[] = [
      endedCourse,
      makeCourse({ id: 503, academicYear: '24/25', isInProgress: false }),
    ];
    const reconciled = reconcileEndedCoursePreferences(prevCatalog, nextCatalog, {
      501: { courseId: 501, enabled: true, pinnedSmartRoot: '2026-27/BASC0047 - Machine Reasoning' },
      503: { courseId: 503, enabled: true },
    });
    expect(reconciled[501].enabled).toBeUndefined();
    expect(reconciled[501].pinnedSmartRoot).toBe('2026-27/BASC0047 - Machine Reasoning');
    expect(reconciled[503].enabled).toBe(true);

    // 3. OptionsApp toggleCourse saves `enabled: null` (Auto) when re-checking an active course
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const sentPrefMessages: Array<{ courseId: number; enabled: boolean | null | undefined }> = [];
    let cfg: SyncConfig = {
      ...DEFAULT_CONFIG,
      discoveredCourses: [activeCourse],
      coursePreferences: { 502: { courseId: 502, enabled: false } },
    };
    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          if (msg.type === 'UI_GET_STATE') return { config: cfg, progress: { ...INITIAL_PROGRESS }, nextScheduledAt: null };
          if (msg.type === 'UI_SET_COURSE_PREF') {
            sentPrefMessages.push({ courseId: msg.courseId, enabled: msg.pref.enabled });
            cfg = {
              ...cfg,
              coursePreferences: {
                ...cfg.coursePreferences,
                [msg.courseId]: mergeCoursePreference(
                  cfg.coursePreferences[msg.courseId] ?? { courseId: msg.courseId },
                  msg.pref
                ),
              },
            };
            return { ok: true, config: cfg };
          }
          return { ok: true, config: cfg };
        }),
        openOptionsPage: vi.fn(),
      },
    };
    try {
      await act(async () => {
        root.render(<OptionsApp />);
      });
      // Switch to Courses tab
      const coursesTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        (b) => b.textContent?.includes('Courses')
      );
      expect(coursesTab).toBeTruthy();
      await act(async () => {
        coursesTab!.click();
      });
      const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(checkbox).not.toBeNull();
      expect(checkbox!.checked).toBe(false);
      // Re-check the active course -> must send enabled: null (Auto), not enabled: true!
      await act(async () => {
        checkbox!.click();
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(sentPrefMessages).toEqual([{ courseId: 502, enabled: null }]);
      expect(cfg.coursePreferences[502]?.enabled).toBeUndefined();
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
