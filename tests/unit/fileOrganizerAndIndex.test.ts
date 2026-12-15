import { beforeEach, describe, expect, it, vi } from 'vitest';
import { organizeItemPath } from '../../src/core/fileOrganizer';
import { buildSmartCourseRoot } from '../../src/core/smartHierarchy';
import { MAX_LOCAL_RELATIVE_PATH_LENGTH } from '../../src/shared/constants';
import { clearAllDbStores } from '../../src/shared/db';
import type { DiscoveredCourse, DiscoveredItem } from '../../src/shared/types';
import { FsaaAdapter } from '../../src/storage/fsaaAdapter';

const sampleCourse: DiscoveredCourse = {
  id: 62594,
  fullname: 'PALS0045: Intermediate Statistical Methods 26/27',
  shortname: 'PALS0045_26-27',
  viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=62594',
  courseCategory: 'PALS',
  hidden: false,
  isInProgress: true,
  codes: ['PALS0045'],
  primaryCode: 'PALS0045',
  academicYear: '26/27',
  cleanTitle: 'Intermediate Statistical Methods',
  categoryType: 'credit',
};

describe('fileOrganizer & FsaaAdapter data-loss safety', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  it('nests /mod/folder items under their folder name so week7.html never collides with a section resource', () => {
    const root = buildSmartCourseRoot({
      course: sampleCourse,
      effectiveCategory: 'credit',
      nowMs: Date.UTC(2026, 10, 15),
    });
    expect(root).toBe('2026-27/PALS0045 - Intermediate Statistical Methods');

    const folderItem: DiscoveredItem = {
      resourceKey: 'url:/pluginfile.php/1/mod_folder/content/0/week7.html',
      rid: null,
      courseId: 62594,
      sectionNumber: 7,
      sectionTitle: 'Week 7: Mixed Models',
      kind: 'folder_file',
      activityName: 'week7.html',
      folderName: 'Week 7 Practical Materials',
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/pluginfile.php/1/mod_folder/content/0/week7.html',
      allyContentHash: null,
    };
    const resourceItem: DiscoveredItem = {
      ...folderItem,
      resourceKey: 'rid:9316320',
      rid: '9316320',
      kind: 'resource',
      folderName: null,
    };

    const planFolder = organizeItemPath({
      course: sampleCourse,
      courseRootFolder: root,
      item: folderItem,
      resolvedFilename: 'week7.html',
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: MAX_LOCAL_RELATIVE_PATH_LENGTH,
      maxSegmentLength: 65,
    });
    const planRes = organizeItemPath({
      course: sampleCourse,
      courseRootFolder: root,
      item: resourceItem,
      resolvedFilename: 'week7.html',
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: MAX_LOCAL_RELATIVE_PATH_LENGTH,
      maxSegmentLength: 65,
    });

    expect(planFolder.relativePath).not.toBe(planRes.relativePath);
    expect(planFolder.relativePath).toContain('/Week 7 Practical');
  });

  it('CRITICAL DATA-LOSS GUARD: FsaaAdapter calls writable.abort() on mid-stream write failure to clean up .crswap temp file', async () => {
    const abortSpy = vi.fn().mockResolvedValue(undefined);
    const closeSpy = vi.fn().mockResolvedValue(undefined);
    const writeSpy = vi.fn().mockRejectedValueOnce(new Error('Disk full'));

    const fakeDirHandle = {
      name: 'Root',
      queryPermission: vi.fn().mockResolvedValue('granted'),
      getDirectoryHandle: vi.fn().mockImplementation(async () => fakeDirHandle),
      getFileHandle: vi.fn().mockImplementation(async (name: string) => ({
        name,
        getFile: async () => new Blob([new Uint8Array(0)]),
        createWritable: async () => ({
          write: writeSpy,
          close: closeSpy,
          abort: abortSpy,
        }),
      })),
    } as unknown as FileSystemDirectoryHandle;

    const adapter = new FsaaAdapter(fakeDirHandle);

    await expect(
      adapter.writeStream('Week_01/slides.pdf', {
        headerChunk: new TextEncoder().encode('%PDF-1.7'),
        restStream: null,
        mimeType: 'application/pdf',
      })
    ).rejects.toThrow('Disk full');
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).not.toHaveBeenCalled();
  });
});

describe('organizeItemPath: smart_hierarchy', () => {
  const basc: DiscoveredCourse = {
    ...sampleCourse,
    id: 1,
    fullname: 'BASC0047: Machine Reasoning 26/27',
    codes: ['BASC0047'],
    primaryCode: 'BASC0047',
    cleanTitle: 'Machine Reasoning',
  };
  const ROOT = '2026-27/BASC0047 - Machine Reasoning';
  const mk = (over: Partial<DiscoveredItem>): DiscoveredItem => ({
    resourceKey: 'rid:1',
    rid: '1',
    courseId: 1,
    sectionNumber: 3,
    sectionTitle: 'Week 3: Propositional Logic',
    kind: 'resource',
    activityName: 'Lecture 3',
    folderName: null,
    subfolderSegments: [],
    url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=1',
    allyContentHash: null,
    ...over,
  });
  const plan = (
    item: DiscoveredItem,
    resolvedFilename: string,
    extra: Partial<Parameters<typeof organizeItemPath>[0]> = {}
  ) =>
    organizeItemPath({
      course: basc,
      courseRootFolder: ROOT,
      item,
      resolvedFilename,
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: 160,
      maxSegmentLength: 65,
      ...extra,
    });

  it('numbered-week lectures stay flat in 01 Lectures/ with Week NN - CODE prefix and still report the section folder for pinning', () => {
    const p = plan(mk({}), 'L3_prop_logic_v2_FINAL.pptx');
    expect(p.relativePath).toBe(`${ROOT}/01 Lectures/Week 03 - BASC0047 - Lecture 03.pptx`);
    expect(p.sectionFolderName).toBe('Week 03 - Propositional Logic');
    expect(p.allyPdfRelativePath).toBe(`${ROOT}/01 Lectures/Week 03 - BASC0047 - Lecture 03.pdf`);

    // Unnumbered topical lecture sections keep their section folder cleanly
    const topical = plan(mk({ sectionTitle: 'Formal Logic Foundations' }), 'slides.pdf');
    expect(topical.relativePath).toBe(`${ROOT}/01 Lectures/Formal Logic Foundations/Lecture 03.pdf`);
    expect(topical.sectionFolderName).toBe('Formal Logic Foundations');
  });

  it('uses the activity title when normalizing a resource', () => {
    const item = mk({ activityName: 'L3 Propositional logic File' });
    expect(plan(item, 'L3_prop_logic_v2_FINAL.pptx').filename).toBe(
      'Week 03 - BASC0047 - Lecture 03 - Propositional logic.pptx'
    );
  });

  it('a pinned section folder wins over a renamed Moodle section title (grouped labs & flat lectures)', () => {
    // Grouped week folder (02 Seminars & Labs) stays in the pinned week subfolder
    const lab = mk({
      kind: 'folder_file',
      folderName: 'Lab 03',
      sectionTitle: 'Week 3 - UPDATED PLEASE READ!!!',
    });
    const pLab = plan(lab, 'guide.pdf', {
      pinnedSectionFolderName: 'Week 03 - Propositional Logic',
    });
    expect(pLab.directoryPath).toBe(`${ROOT}/02 Seminars & Labs/Week 03 - Propositional Logic/Lab 03`);
    expect(pLab.sectionFolderName).toBe('Week 03 - Propositional Logic');

    // Flat week-prefixed lecture keeps Week 03 even when the lecturer drops "Week 3" from the section title
    const pLec = plan(mk({ sectionTitle: 'Propositional Logic (UPDATED PLEASE READ!!!)' }), 'slides.pdf', {
      pinnedSectionFolderName: 'Week 03 - Propositional Logic',
    });
    expect(pLec.relativePath).toBe(`${ROOT}/01 Lectures/Week 03 - BASC0047 - Lecture 03.pdf`);
    expect(pLec.sectionFolderName).toBe('Week 03 - Propositional Logic');
  });

  it('keeps a Moodle lab folder together under 02 Seminars & Labs with its subfolders', () => {
    const lab = mk({ kind: 'folder_file', folderName: 'Lab 01', sectionNumber: 1, sectionTitle: 'Week 1: Foundations' });
    expect(plan({ ...lab, activityName: 'Guide.pdf' }, 'Guide.pdf').relativePath).toBe(
      `${ROOT}/02 Seminars & Labs/Week 01 - Foundations/Lab 01/Guide.pdf`
    );
    expect(
      plan({ ...lab, activityName: 'raw.csv', subfolderSegments: ['data', 'raw'] }, 'raw.csv')
        .relativePath
    ).toBe(`${ROOT}/02 Seminars & Labs/Week 01 - Foundations/Lab 01/data/raw/raw.csv`);
  });

  it('readings: flat in 03 Readings/ with W03 prefix for weekly readings and no prefix for general', () => {
    const r = mk({ activityName: 'Essential reading: Pearl 2018' });
    const flat = plan(r, 'pearl.pdf');
    expect(flat.relativePath).toBe(`${ROOT}/03 Readings/W03 - Essential reading - Pearl 2018.pdf`);
    expect(flat.sectionFolderName).toBe('Week 03 - Propositional Logic');
    const general = mk({ kind: 'folder_file', sectionNumber: 0, sectionTitle: 'General', folderName: 'Reading List', activityName: 'a.pdf' });
    expect(plan(general, 'a.pdf').relativePath).toBe(`${ROOT}/03 Readings/A.pdf`);
  });

  it('assessments: assignment folder, Feedback/ and Solutions/ children, template preservation, no single-file wrapper folders', () => {
    const intro = mk({ kind: 'assign_intro', folderName: 'Coursework 1', activityName: 'Coursework 1 - Week1_homework_blank.Rmd' });
    const p = plan(intro, 'Week1_homework_blank.Rmd');
    expect(p.relativePath).toBe(`${ROOT}/04 Assessments/Coursework 1/Week1_homework_blank.Rmd`);
    expect(p.isHomeworkBlankTemplate).toBe(true);
    expect(p.sectionFolderName).toBeNull();

    const fb = mk({ kind: 'assign_feedback', folderName: 'Coursework 1', activityName: 'Coursework 1 - Marked_CW1.pdf' });
    expect(plan(fb, 'Marked_CW1.pdf').relativePath).toBe(`${ROOT}/04 Assessments/Coursework 1/Feedback/Coursework 01 - Marked.pdf`);

    const solFolder = mk({ kind: 'folder_file', folderName: 'Problem Set 2 Solutions', sectionNumber: 2, sectionTitle: 'Week 2', activityName: 'ps2_solutions.pdf' });
    expect(plan(solFolder, 'ps2_solutions.pdf').relativePath).toBe(`${ROOT}/04 Assessments/Problem Set 2/Solutions/Problem Set 02 - Solutions.pdf`);
    const singleSol = mk({ sectionNumber: 2, sectionTitle: 'Week 2', activityName: 'Problem Set 2 Solutions File' });
    expect(plan(singleSol, 'ps2_solutions.pdf').relativePath).toBe(`${ROOT}/04 Assessments/Solutions/Problem Set 02 - Solutions.pdf`);
    const ps = mk({ sectionNumber: 2, sectionTitle: 'Week 2', activityName: 'Problem Set 2 File' });
    expect(plan(ps, 'ps2.pdf').relativePath).toBe(`${ROOT}/04 Assessments/Problem Set 02.pdf`);
  });

  it('assessment sections keep their resources in one unit folder', () => {
    const a = mk({ sectionNumber: 9, sectionTitle: 'Coursework 1', activityName: 'Brief' });
    const p = plan(a, 'brief.pdf');
    expect(p.relativePath).toBe(`${ROOT}/04 Assessments/Coursework 1/Brief.pdf`);
    expect(p.sectionFolderName).toBe('Coursework 1');
  });

  it('exams use the folder name or section; course info has no L4', () => {
    const exam = mk({ kind: 'folder_file', folderName: 'Past Papers', activityName: '2025.pdf', sectionNumber: 11, sectionTitle: 'Exam preparation' });
    expect(plan(exam, '2025 Exam Paper.pdf').relativePath).toBe(`${ROOT}/05 Exams & Revision/Past Papers/2025 Exam Paper.pdf`);
    const rev = mk({ sectionNumber: 10, sectionTitle: 'Week 10: Revision', activityName: 'Summary' });
    expect(plan(rev, 'summary.pdf').relativePath).toBe(`${ROOT}/05 Exams & Revision/Week 10 - Revision/Summary.pdf`);
    const info = mk({ sectionNumber: 0, sectionTitle: 'General', activityName: 'Module Syllabus File' });
    const p = plan(info, 'BASC0047_syllabus_2026-27.pdf');
    expect(p.relativePath).toBe(`${ROOT}/00 Course Info/Module Syllabus.pdf`);
    expect(p.sectionFolderName).toBeNull();
  });

  it('section 0 lectures skip the L4 level while welcome goes to 00 Course Info', () => {
    expect(plan(mk({ sectionNumber: 0, sectionTitle: 'General', activityName: 'Intro Slides' }), 'intro.pdf').relativePath).toBe(
      `${ROOT}/01 Lectures/Intro.pdf`
    );
    expect(plan(mk({ sectionNumber: 0, sectionTitle: 'General', activityName: 'Welcome' }), 'welcome.pdf').relativePath).toBe(
      `${ROOT}/00 Course Info/Welcome.pdf`
    );
  });

  it('never truncates year/term/course/bucket segments, shrinks the topic first', () => {
    const root = '2026-27/Term 1/BASC0047 - Machine Reasoning';
    const item = mk({
      kind: 'folder_file',
      folderName: 'Lab 01 with an unusually long folder name here',
      activityName: 'x.pdf',
      sectionTitle: 'Week 3: An extremely long topic title that goes on and on',
      subfolderSegments: [],
    });
    const p = organizeItemPath({
      course: basc,
      courseRootFolder: root,
      item,
      resolvedFilename: 'some long lab instructions document name.pdf',
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: 114,
      maxSegmentLength: 65,
    });
    expect(p.relativePath.length).toBeLessThanOrEqual(114);
    expect(p.relativePath.startsWith(`${root}/02 Seminars & Labs/Week 03`)).toBe(true);
    expect(p.directoryPath.split('/').slice(0, 4)).toEqual(['2026-27', 'Term 1', 'BASC0047 - Machine Reasoning', '02 Seminars & Labs']);
    expect(p.relativePath.endsWith('.pdf')).toBe(true);
  });
});
