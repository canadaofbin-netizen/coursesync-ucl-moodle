import { describe, expect, it, vi } from 'vitest';
import {
  isSameContentPair,
  normalizeStemForNativePdfMatch,
  requestAllyTaggedPdfUrl,
  type AllyCourseContext,
} from '../../src/core/allyClient';
import { extractCourseTerm } from '../../src/core/courseDiscovery';
import { clampCourseRootFolder, clampRelativePath } from '../../src/core/filenameResolver';
import { normalizeLectureFilename } from '../../src/core/filenameNormalizer';
import { disambiguateCollisionPath, organizeItemPath } from '../../src/core/fileOrganizer';
import { buildCourseIndexMarkdown } from '../../src/core/indexGenerator';
import {
  buildSmartCourseRoot,
  buildSmartSectionFolderName,
  classifySmartBucket,
  resolveCourseTerm,
  smartCourseSegmentMaxFor,
} from '../../src/core/smartHierarchy';
import type { DiscoveredCourse, DiscoveredItem } from '../../src/shared/types';

const utc = (y: number, m: number, d = 1) => Date.UTC(y, m - 1, d) / 1000;
const NOW = Date.UTC(2026, 10, 15);

const course = (over: Partial<DiscoveredCourse> = {}): DiscoveredCourse => ({
  id: 1,
  fullname: 'BASC0047: Machine Reasoning',
  shortname: 'BASC0047',
  viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=1',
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
});

const item = (over: Partial<DiscoveredItem> = {}): DiscoveredItem => ({
  resourceKey: 'rid:1',
  rid: '1',
  courseId: 1,
  sectionNumber: 3,
  sectionTitle: 'Week 3: Logic',
  kind: 'resource',
  activityName: 'Lecture 3',
  folderName: null,
  subfolderSegments: [],
  url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=1',
  allyContentHash: null,
  ...over,
});

const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/'));

// ---------------------------------------------------------------------------
// allyClient
// ---------------------------------------------------------------------------

describe('native-PDF stem matching (P1)', () => {
  it('is Unicode aware and never pairs letter-less stems', () => {
    expect(normalizeStemForNativePdfMatch('강의1.pptx')).toBe('강의1');
    expect(normalizeStemForNativePdfMatch('1.pptx')).toBe('');
    expect(normalizeStemForNativePdfMatch('2024.pdf')).toBe('');
    const f = (filename: string) => ({ filename, activityName: filename, folderName: null, kind: 'resource' });
    expect(isSameContentPair(f('강의1.pptx'), f('과제1.pdf'))).toBe(false);
    expect(isSameContentPair(f('강의1.pptx'), f('강의1.pdf'))).toBe(true);
    expect(isSameContentPair(f('1.pptx'), f('1.pdf'))).toBe(false);
  });

  it('requires the same Moodle sub-folder and rejects companion-named Office files', () => {
    const f = (filename: string, subfolderPath = '', activityName = filename) => ({
      filename,
      activityName,
      folderName: 'Week 3',
      kind: 'folder_file',
      subfolderPath,
    });
    expect(isSameContentPair(f('Deck.pptx', 'A'), f('Deck.pdf', 'B'))).toBe(false);
    expect(isSameContentPair(f('Deck.pptx', 'A'), f('Deck.pdf', 'A'))).toBe(true);
    expect(isSameContentPair(f('Lecture 3 notes.docx'), f('Lecture 3.pdf'))).toBe(false);
    expect(isSameContentPair(f('Lecture 3 handout.pptx'), f('Lecture 3.pdf'))).toBe(false);
    const r = (filename: string, activityName: string) => ({ filename, activityName, folderName: null, kind: 'resource' });
    expect(isSameContentPair(r('x.docx', 'Lecture 3 transcript (Word)'), r('y.pdf', 'Lecture 3 (PDF)'))).toBe(false);
  });
});

describe('Ally HTTP status mapping (P1)', () => {
  const ctx: AllyCourseContext = {
    courseId: 1,
    baseUrl: 'https://prod-eu-central-1.ally.ac',
    clientId: '206',
    jwt: `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ exp: 4700000000 })).replace(/=+$/, '')}.sig`,
    fileResources: {},
    folderFiles: {},
    assignmentFiles: {},
    domContentHashes: {},
  };
  const call = (status: number) =>
    requestAllyTaggedPdfUrl({
      ctx,
      contentHash: 'h1',
      originalBytes: 10,
      refreshCourseContext: async () => ctx,
      fetchImpl: vi.fn().mockResolvedValue(new Response('', { status })) as unknown as typeof fetch,
    });

  it('413 -> unsupported_too_large; 400/415/422 -> failed_permanent; 404/5xx stay retryable', async () => {
    expect(await call(413)).toMatchObject({ ok: false, status: 'unsupported_too_large' });
    for (const s of [400, 415, 422]) expect(await call(s)).toMatchObject({ ok: false, status: 'failed_permanent' });
    expect(await call(404)).toMatchObject({ ok: false, status: 'pending_retry' });
    expect(await call(503)).toMatchObject({ ok: false, status: 'pending_retry' });
  });
});

// ---------------------------------------------------------------------------
// Path clamping: one course root and one week folder across depths
// ---------------------------------------------------------------------------

describe('course root / week folder never split by truncation (P1-9)', () => {
  const DOWNLOADS = { maxRelativePathLength: 114, maxSegmentLength: 65 };
  const longCourse = course({
    cleanTitle: 'Advanced Topics in Computational Neuroscience and Machine Learning',
  });
  const plan = (it: Partial<DiscoveredItem>, rootFolder: string, filename = 'file.pdf') =>
    organizeItemPath({
      course: longCourse,
      courseRootFolder: rootFolder,
      item: item({ sectionNumber: 1, sectionTitle: 'Week 1: Foundations', ...it }),
      resolvedFilename: filename,
      preset: 'smart_hierarchy',
      candidateNumber: '',
      allyAlwaysKeepCopy: false,
      ...DOWNLOADS,
    });

  it('the smart course segment is capped from the destination budget', () => {
    expect(smartCourseSegmentMaxFor(114)).toBeLessThanOrEqual(40);
    const root = buildSmartCourseRoot({
      course: longCourse,
      effectiveCategory: 'credit',
      yearGrouping: 'year_and_term',
      pref: { courseId: 1, enabled: true, termOverride: 'term_1' },
      nowMs: NOW,
      maxCourseSegmentLength: smartCourseSegmentMaxFor(114),
    });
    expect(root.split('/')[2].length).toBeLessThanOrEqual(40);
  });

  it('every file of a 60-char course (uncapped root) shares one course root at every depth', () => {
    const rawRoot = `2026-27/Term 1/${'BASC0047 - Advanced Topics in Computational Neuroscience and ML'.slice(0, 60)}`;
    const root = clampCourseRootFolder(rawRoot, DOWNLOADS.maxRelativePathLength, DOWNLOADS.maxSegmentLength);
    const paths = [
      plan({ activityName: 'Intro' }, rawRoot, 'Intro.pdf').relativePath,
      plan({ kind: 'folder_file', folderName: 'Lab data', activityName: 'x' }, rawRoot, 'a.csv').relativePath,
      plan(
        { kind: 'folder_file', folderName: 'Lab data', subfolderSegments: ['Session 1 raw recordings', 'Participant 07'] },
        rawRoot,
        'b.csv'
      ).relativePath,
      plan({ sectionNumber: 9, sectionTitle: 'Exam revision', activityName: 'Past paper 2025' }, rawRoot, 'p.pdf').relativePath,
      plan({ kind: 'assign_feedback', folderName: 'Coursework 1 - Neural decoding essay' }, rawRoot, 'f.pdf').relativePath,
    ];
    for (const p of paths) {
      expect(p.length).toBeLessThanOrEqual(114);
      expect(p.startsWith(`${root}/`)).toBe(true);
    }
    // INDEX.md written at the clamped root sits in the same course folder as the files
    const idx = buildCourseIndexMarkdown(longCourse, root, []);
    expect(dirOf(idx.relativePath)).toBe(root);
  });

  it('a week folder is identical for files directly inside it and files in nested folders below it', () => {
    const root = buildSmartCourseRoot({
      course: longCourse,
      effectiveCategory: 'credit',
      yearGrouping: 'academic_year',
      pref: undefined,
      nowMs: NOW,
      maxCourseSegmentLength: smartCourseSegmentMaxFor(114),
    });
    const lab = (extra: Partial<DiscoveredItem>, filename: string) =>
      plan({ activityName: 'Lab 1 practical', sectionTitle: 'Week 01 - Foundations', ...extra }, root, filename);
    const direct = lab({}, 'Lab1.pdf').relativePath;
    const nested = lab(
      { kind: 'folder_file', folderName: 'Lab 1 practical materials', subfolderSegments: ['Very long nested folder name'] },
      'data.csv'
    ).relativePath;
    const nested2 = lab({ kind: 'folder_file', folderName: 'Lab 1 practical materials' }, 'readme.txt').relativePath;
    const weekOf = (p: string) => p.split('/')[3];
    expect(direct.split('/')[2]).toBe('02 Seminars & Labs');
    expect(weekOf(nested)).toBe(weekOf(direct));
    expect(weekOf(nested2)).toBe(weekOf(direct));
    for (const p of [direct, nested, nested2]) expect(p.length).toBeLessThanOrEqual(114);
  });

  it('clamping is idempotent and a collision suffix keeps the same directory', () => {
    const p = plan({ activityName: 'x' }, '2026-27/BASC0047 - Advanced Topics in Computational Neuro', 'Lecture.pdf');
    expect(clampRelativePath(p.relativePath, 114, 65, 2)).toBe(p.relativePath);
    const d = disambiguateCollisionPath(p.relativePath, 'rid123', 114, 65, 2);
    expect(dirOf(d)).toBe(dirOf(p.relativePath));
    expect(d.endsWith('_rid123.pdf')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// smartHierarchy classification, names, years, terms
// ---------------------------------------------------------------------------

describe('smart bucket classification (P1)', () => {
  it('lab-like section titles and code/data folders go to 02 Seminars & Labs', () => {
    expect(classifySmartBucket(item({ sectionTitle: 'Practical 2', activityName: 'Instructions' }), 'Instructions.pdf')).toBe(
      '02 Seminars & Labs'
    );
    expect(
      classifySmartBucket(item({ kind: 'folder_file', folderName: 'R scripts', activityName: 'R scripts' }), 'notes.txt')
    ).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(item({ kind: 'folder_file', folderName: 'Data', activityName: 'Data' }), 'readme.pdf')).toBe(
      '02 Seminars & Labs'
    );
    expect(classifySmartBucket(item({ activityName: 'Datasets for week 3' }), 'datasets.pdf')).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(item({ activityName: 'Code of Conduct' }), 'conduct.pdf')).not.toBe('02 Seminars & Labs');
  });

  it('an exam-named section only drives the bucket when it does not also name lectures', () => {
    expect(classifySmartBucket(item({ sectionTitle: 'Week 10: Lecture & Revision', activityName: 'Slides' }), 'L10.pdf')).toBe(
      '01 Lectures'
    );
    expect(classifySmartBucket(item({ sectionTitle: 'Revision', activityName: 'Summary' }), 'summary.pdf')).toBe(
      '05 Exams & Revision'
    );
  });

  it('section 1 titled "Module Information" is Course Info; support hubs never get 01 Lectures', () => {
    expect(
      classifySmartBucket(item({ sectionNumber: 1, sectionTitle: 'Module Information', activityName: 'Welcome' }), 'w.pdf')
    ).toBe('00 Course Info');
    expect(
      classifySmartBucket(item({ sectionNumber: 2, sectionTitle: 'Wellbeing', activityName: 'Guide' }), 'guide.pdf', {
        isSupportCourse: true,
      })
    ).toBe('00 Course Info');
  });

  it('only real month names count as bracket dates; ALL-CAPS titles keep NEW/IMPORTANT', () => {
    expect(buildSmartSectionFolderName(3, 'Week 3: Choice (Decision Theory)')).toBe('Week 03 - Choice (Decision Theory)');
    expect(buildSmartSectionFolderName(3, 'Week 3: Choice (Marketing)')).toBe('Week 03 - Choice (Marketing)');
    expect(buildSmartSectionFolderName(3, 'Week 3: Logic (12 March)')).toBe('Week 03 - Logic');
    expect(buildSmartSectionFolderName(4, 'NEW MEDIA STUDIES')).toBe('NEW MEDIA STUDIES');
    expect(buildSmartSectionFolderName(4, 'Week 4: Media NEW')).toBe('Week 04 - Media');
  });
});

describe('academic year & term (P1)', () => {
  it('closes the March gap and treats an August start as Term 1 of the coming year', () => {
    expect(resolveCourseTerm(course({ startDate: utc(2027, 3, 2), endDate: utc(2027, 4, 20) }), undefined)).toBe('term_2');
    expect(resolveCourseTerm(course({ startDate: utc(2027, 3, 20), endDate: utc(2027, 6, 10) }), undefined)).toBe('term_3');
    expect(resolveCourseTerm(course({ startDate: utc(2026, 8, 25), endDate: utc(2026, 12, 18) }), undefined)).toBe('term_1');
  });

  it('extractCourseTerm: multi-term ranges are full year, T1-weighted is not a term', () => {
    expect(extractCourseTerm('NEUR0001 Imaging (Terms 1-3)')).toBe('full_year');
    expect(extractCourseTerm('Statistics (Terms 1 and 3)')).toBe('full_year');
    expect(extractCourseTerm('Statistics T1 & T2')).toBe('full_year');
    expect(extractCourseTerm('MRI: T1-Weighted Imaging')).toBeNull();
    expect(extractCourseTerm('MRI: T2-weighted contrast')).toBeNull();
    expect(extractCourseTerm('Econometrics (Term 2)')).toBe('term_2');
    expect(extractCourseTerm('ECON0001 T1')).toBe('term_1');
  });

  it('INDEX.md uses the override / start-date academic year', () => {
    const idx = buildCourseIndexMarkdown(course({ academicYear: null }), 'X', [], { academicYear: '2027-28' });
    expect(idx.content).toContain('academic_year: 2027-28');
    const fallback = buildCourseIndexMarkdown(course({ academicYear: null }), 'X', []);
    expect(fallback.content).toContain('academic_year: unknown');
  });
});

// ---------------------------------------------------------------------------
// fileOrganizer
// ---------------------------------------------------------------------------

describe('fileOrganizer fixes (P1)', () => {
  const smart = (it: Partial<DiscoveredItem>, filename: string, readingsLayout: 'by_week' | 'flat_tagged' = 'by_week') =>
    organizeItemPath({
      course: course(),
      courseRootFolder: '2026-27/BASC0047 - Machine Reasoning',
      item: item(it),
      resolvedFilename: filename,
      preset: 'smart_hierarchy',
      candidateNumber: '',
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: 200,
      maxSegmentLength: 80,
      readingsLayout,
    });

  it('`Problem set 1 (Solutions)` container folder has no empty brackets, and single-file solutions avoid wrapper folders', () => {
    const folderSol = smart(
      { kind: 'folder_file', folderName: 'Problem set 1 (Solutions)', sectionTitle: 'Week 3: Logic', activityName: 'ps1_sol.pdf' },
      'ps1_sol.pdf'
    );
    expect(folderSol.relativePath).toContain('/04 Assessments/Problem set 1/Solutions/');
    expect(folderSol.relativePath).not.toContain('()');
    const singleSol = smart({ sectionTitle: 'Week 3: Logic', activityName: 'Problem set 1 (Solutions)' }, 'ps1_sol.pdf');
    expect(singleSol.relativePath).toContain('/04 Assessments/Solutions/ps1_sol.pdf');
    expect(singleSol.relativePath).not.toContain('()');
  });

  it('flat_tagged readings never prefix a preserved filename', () => {
    const data = smart({ sectionTitle: 'Week 3: Logic', activityName: 'Reading data' }, 'reading_scores.csv', 'flat_tagged');
    expect(data.filename).toBe('reading_scores.csv');
    const pdf = smart({ sectionTitle: 'Week 3: Logic', activityName: 'Essential reading' }, 'Smith2020.pdf', 'flat_tagged');
    expect(pdf.filename).toBe('W03 - Smith2020.pdf');
  });
});

// ---------------------------------------------------------------------------
// filenameNormalizer
// ---------------------------------------------------------------------------

describe('filenameNormalizer fixes (P1)', () => {
  const n = (resolvedFilename: string, activityName = 'File') =>
    normalizeLectureFilename({ resolvedFilename, activityName, kind: 'resource', courseCodes: [], sectionWeek: null });

  it('slides, notes and handout of one lecture stay distinct', () => {
    const out = ['Lecture_3_Slides.pdf', 'Lecture_3_Notes.pdf', 'Lecture_3_Handout.pdf', 'Lecture_3_Materials.pdf'].map((f) =>
      n(f)
    );
    expect(new Set(out).size).toBe(4);
  });

  it('`Lecture_1_1` and `Lecture_1_2` stay distinct', () => {
    expect(n('Lecture_1_1.pdf')).not.toBe(n('Lecture_1_2.pdf'));
  });

  it('keeps meaning: 3D Vision, W3C, CH4, V1/V2; versions only stripped at the end', () => {
    expect(n('Lecture 1 - 3D Vision.pdf')).toBe('Lecture 01 - 3D Vision.pdf');
    expect(n('W3C_Standards.pdf')).toBe('W3C Standards.pdf');
    expect(n('CH4_Methane.pdf')).toBe('CH4 Methane.pdf');
    expect(n('Visual_Cortex_V1_and_V2.pdf')).toBe('Visual Cortex V1 and V2.pdf');
    expect(n('L3_prop_logic_v2_FINAL.pptx')).toBe('Lecture 03 - Prop Logic.pptx');
    expect(n('Deck (1).pptx')).toBe('Deck.pptx');
    expect(n('Part (2) Intro.pdf')).toBe('Part (2) Intro.pdf');
  });

  it('ranges need a tight separator and a small span; `Part a` is capitalised', () => {
    expect(n('Weeks 1-3 overview.pdf')).toBe('Week 01-03 - Overview.pdf');
    expect(n('Week 1 - 3 overview.pdf')).not.toContain('01-03');
    expect(n('Lecture 1-30 notes.pdf')).not.toContain('01-30');
    expect(n('tutorial part a.pdf')).toBe(n('Tutorial Part A.pdf'));
  });

  it('new preserved extensions keep their exact name', () => {
    for (const f of ['my_data.xls', 'thesis_main.tex', 'refs_2024.bib', 'config.yaml', 'run_all.sh', 'model_v2.pkl', 'map.geojson']) {
      expect(n(f)).toBe(f);
    }
  });
});

// ---------------------------------------------------------------------------
// Real Chrome E2E-5 fixture: default Downloads budget must keep the full hierarchy
// ---------------------------------------------------------------------------

import { downloadsMaxRelativePathLength } from '../../src/storage/downloadsAdapter';
import { MAX_LOCAL_RELATIVE_PATH_LENGTH, MAX_LOCAL_SEGMENT_LENGTH } from '../../src/shared/constants';

describe('Downloads path budget keeps the smart_hierarchy structure (E2E-5)', () => {
  const maxRel = downloadsMaxRelativePathLength('UCL_Moodle_Sync');
  const mr = course({ cleanTitle: 'Machine Reasoning' });
  const root = buildSmartCourseRoot({
    course: mr,
    effectiveCategory: 'credit',
    yearGrouping: 'academic_year',
    pref: undefined,
    nowMs: NOW,
    maxCourseSegmentLength: smartCourseSegmentMaxFor(maxRel),
  });
  const plan = (it: Partial<DiscoveredItem>, filename: string, limit = maxRel) =>
    organizeItemPath({
      course: mr,
      courseRootFolder: clampCourseRootFolder(root, limit, MAX_LOCAL_SEGMENT_LENGTH),
      item: item({ sectionNumber: 1, sectionTitle: 'Week 1: Foundations', ...it }),
      resolvedFilename: filename,
      preset: 'smart_hierarchy',
      candidateNumber: 'ABCD1',
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: limit,
      maxSegmentLength: MAX_LOCAL_SEGMENT_LENGTH,
      normalizeFilenames: true,
    });

  it('budget derives from MAX_LOCAL_RELATIVE_PATH_LENGTH (160)', () => {
    expect(MAX_LOCAL_RELATIVE_PATH_LENGTH).toBe(160);
    expect(maxRel).toBe(160 - 'UCL_Moodle_Sync/'.length);
    expect(root).toBe('2026-27/BASC0047 - Machine Reasoning');
  });

  it('nested Moodle folder keeps its full name and every subfolder', () => {
    const p = plan(
      { kind: 'folder_file', folderName: 'Nested Lab Folder', activityName: 'Nested Lab Folder', subfolderSegments: ['Lab1', 'SubA'] },
      'notes.pdf'
    ).relativePath;
    expect(p).toMatch(
      /^2026-27\/BASC0047 - Machine Reasoning\/02 Seminars & Labs\/Week 01 - Foundations\/Nested Lab Folder\/Lab1\/SubA\/(?:notes|Notes)\.pdf$/
    );
  });

  it('single-file homework template sits cleanly in 04 Assessments without a wrapper folder', () => {
    const p = plan({ activityName: 'Week 1 Homework Blank Template' }, 'Week1_homework_blank.Rmd');
    expect(p.relativePath).toBe(
      '2026-27/BASC0047 - Machine Reasoning/04 Assessments/Week1_homework_blank.Rmd'
    );
  });

  it('under a very tight budget folders are cut at word boundaries and subfolders shortened, not dropped', () => {
    const tight = 134; // tight budget (matching slack for `02 Seminars & Labs`)
    const nested = plan(
      { kind: 'folder_file', folderName: 'Nested Lab Folder', activityName: 'Nested Lab Folder', subfolderSegments: ['Lab1', 'SubA'] },
      'notes.pdf',
      tight
    ).relativePath;
    expect(nested.length).toBeLessThanOrEqual(tight);
    expect(nested).toMatch(/\/Lab1\/SubA\/[^/]+$/);
    const direct = plan({ kind: 'folder_file', folderName: 'Nested Lab Folder', activityName: 'Nested Lab Folder' }, 'x.pdf', tight)
      .relativePath;
    // Parents identical regardless of depth
    expect(nested.split('/').slice(0, 5)).toEqual(direct.split('/').slice(0, 5));
    const hw = plan(
      { kind: 'assign_intro', folderName: 'Week 1 Homework Blank Template Extended Version', activityName: 'Week 1 Homework Blank Template Extended Version' },
      'hw.Rmd',
      90
    ).relativePath;
    const unit = hw.split('/')[3];
    expect(unit).not.toMatch(/\s\S{1,3}$/); // no mid-word stub like `Blan`
    expect('Week 1 Homework Blank Template Extended Version'.startsWith(unit)).toBe(true);
    expect(unit).not.toMatch(/[\s\-_]$/);
  });
});
