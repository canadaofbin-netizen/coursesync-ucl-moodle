import { describe, expect, it } from 'vitest';
import {
  buildSmartCourseRoot,
  buildSmartSectionFolderName,
  classifySmartBucket,
  resolveAcademicYearFolder,
  resolveCourseTerm,
  termFolderName,
} from '../../src/core/smartHierarchy';
import type { DiscoveredCourse, DiscoveredItem } from '../../src/shared/types';

const utc = (y: number, m: number, d = 1) => Date.UTC(y, m - 1, d) / 1000;
const NOW = Date.UTC(2026, 10, 15); // 15 Nov 2026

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
  academicYear: null,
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

describe('resolveAcademicYearFolder', () => {
  it('prefers the override, then the title year', () => {
    const c = course({ academicYear: '25/26', startDate: utc(2024, 9, 20) });
    expect(resolveAcademicYearFolder(c, { courseId: 1, enabled: true, academicYearOverride: '27/28' }, NOW)).toBe('2027-28');
    expect(resolveAcademicYearFolder(c, undefined, NOW)).toBe('2025-26');
  });

  it('infers from startDate with the 1 August rollover', () => {
    expect(resolveAcademicYearFolder(course({ startDate: utc(2026, 9, 28) }), undefined, NOW)).toBe('2026-27');
    expect(resolveAcademicYearFolder(course({ startDate: utc(2027, 1, 11) }), undefined, NOW)).toBe('2026-27');
    expect(resolveAcademicYearFolder(course({ startDate: utc(2027, 7, 31) }), undefined, NOW)).toBe('2026-27');
    // Courses opening in August (pre-sessional / early release) already belong to the coming year
    expect(resolveAcademicYearFolder(course({ startDate: utc(2027, 8, 1) }), undefined, NOW)).toBe('2027-28');
    expect(resolveAcademicYearFolder(course({ startDate: utc(2027, 8, 31) }), undefined, NOW)).toBe('2027-28');
  });

  it('falls back to the academic year containing now', () => {
    expect(resolveAcademicYearFolder(course(), undefined, NOW)).toBe('2026-27');
    expect(resolveAcademicYearFolder(course(), undefined, Date.UTC(2027, 2, 1))).toBe('2026-27');
    expect(resolveAcademicYearFolder(course(), undefined, Date.UTC(2099, 8, 1))).toBe('2099-00');
  });

  it('ignores malformed overrides', () => {
    expect(resolveAcademicYearFolder(course(), { courseId: 1, enabled: true, academicYearOverride: 'soon' }, NOW)).toBe('2026-27');
  });
});

describe('resolveCourseTerm / termFolderName', () => {
  it('override > title marker > dates', () => {
    const c = course({ term: 'term_2', startDate: utc(2026, 9, 28), endDate: utc(2026, 12, 18) });
    expect(resolveCourseTerm(c, { courseId: 1, enabled: true, termOverride: 'term_3' })).toBe('term_3');
    expect(resolveCourseTerm(c, { courseId: 1, enabled: true, termOverride: null })).toBe('term_2');
    expect(resolveCourseTerm({ ...c, term: null }, undefined)).toBe('term_1');
  });

  it('infers from start/end dates', () => {
    expect(resolveCourseTerm(course({ startDate: utc(2027, 1, 11), endDate: utc(2027, 3, 26) }), undefined)).toBe('term_2');
    expect(resolveCourseTerm(course({ startDate: utc(2027, 4, 26), endDate: utc(2027, 6, 12) }), undefined)).toBe('term_3');
    expect(resolveCourseTerm(course({ startDate: utc(2026, 9, 28), endDate: utc(2027, 6, 1) }), undefined)).toBe('full_year');
    expect(resolveCourseTerm(course({ startDate: utc(2026, 9, 28), endDate: utc(2027, 1, 20) }), undefined)).toBe('term_1');
    expect(resolveCourseTerm(course({ startDate: utc(2026, 9, 28), endDate: null }), undefined)).toBeNull();
    expect(resolveCourseTerm(course(), undefined)).toBeNull();
    expect(resolveCourseTerm(course({ startDate: utc(2026, 7, 1), endDate: utc(2026, 8, 30) }), undefined)).toBeNull();
  });

  it('names term folders', () => {
    expect(termFolderName('term_1')).toBe('Term 1');
    expect(termFolderName('term_2')).toBe('Term 2');
    expect(termFolderName('term_3')).toBe('Term 3');
    expect(termFolderName('full_year')).toBe('Full Year');
  });
});

describe('buildSmartCourseRoot', () => {
  const base = { effectiveCategory: 'credit' as const, yearGrouping: 'academic_year' as const, pref: undefined, nowMs: NOW };

  it('builds year/course for credit courses', () => {
    expect(buildSmartCourseRoot({ ...base, course: course({ academicYear: '26/27' }) })).toBe(
      '2026-27/BASC0047 - Machine Reasoning'
    );
  });

  it('adds the term level only with year_and_term and a known term', () => {
    const c = course({ academicYear: '26/27', term: 'term_1' });
    expect(buildSmartCourseRoot({ ...base, course: c, yearGrouping: 'year_and_term' })).toBe(
      '2026-27/Term 1/BASC0047 - Machine Reasoning'
    );
    expect(buildSmartCourseRoot({ ...base, course: { ...c, term: null }, yearGrouping: 'year_and_term' })).toBe(
      '2026-27/BASC0047 - Machine Reasoning'
    );
  });

  it('puts support courses under 99 Department & Hubs without a year', () => {
    const hub = course({ codes: [], primaryCode: '', cleanTitle: 'PALS Student Hub', fullname: 'PALS Student Hub' });
    expect(buildSmartCourseRoot({ ...base, course: hub, effectiveCategory: 'support' })).toBe('99 Department & Hubs/PALS Student Hub');
  });

  it('custom folder name replaces only the course segment and cannot nest', () => {
    const pref = { courseId: 1, enabled: true, customFolderName: 'My/Reasoning' };
    expect(buildSmartCourseRoot({ ...base, course: course({ academicYear: '26/27' }), pref })).toBe('2026-27/My_Reasoning');
  });

  it('clamps long course titles to 60 chars', () => {
    const c = course({ academicYear: '26/27', cleanTitle: 'A'.repeat(100) });
    const seg = buildSmartCourseRoot({ ...base, course: c }).split('/')[1];
    expect(seg.length).toBeLessThanOrEqual(60);
    expect(seg.startsWith('BASC0047 - ')).toBe(true);
  });
});

describe('buildSmartSectionFolderName', () => {
  it.each([
    [3, 'Week 3: Propositional Logic', 'Week 03 - Propositional Logic'],
    [4, 'Week 4 - UPDATED PLEASE READ!!!', 'Week 04'],
    [3, 'Wk 3 Logic', 'Week 03 - Logic'],
    [3, 'W3 - Logic', 'Week 03 - Logic'],
    [7, 'Lecture 7 - Bayes [Oct 12]', 'Week 07 - Bayes'],
    [9, 'NEW!!! Week 9: Revision', 'Week 09 - Revision'],
    [5, 'Topic 2 (Week 5)', 'Week 05 - Topic 2'],
    [3, 'Weeks 3-4: Probability', 'Week 03-04 - Probability'],
    [12, 'Essential Readings', 'Essential Readings'],
    [13, 'Assessment (updated 12/10/2026)', 'Assessment'],
    [6, 'Reading Week', 'Reading Week'],
  ])('section %i %j -> %j', (num, title, expected) => {
    expect(buildSmartSectionFolderName(num, title)).toBe(expected);
  });

  it('returns null for section 0, General and empty titles', () => {
    expect(buildSmartSectionFolderName(0, 'Welcome to the module')).toBeNull();
    expect(buildSmartSectionFolderName(2, 'General')).toBeNull();
    expect(buildSmartSectionFolderName(2, '   ')).toBeNull();
    expect(buildSmartSectionFolderName(2, 'UPDATED!!!')).toBeNull();
  });

  it('keeps the week number when the topic is too long', () => {
    const out = buildSmartSectionFolderName(3, `Week 3: ${'Very long topic name '.repeat(6)}`)!;
    expect(out.length).toBeLessThanOrEqual(55);
    expect(out.startsWith('Week 03 - Very long')).toBe(true);
  });
});

describe('classifySmartBucket', () => {
  it('sends assignment files to 04 regardless of extension', () => {
    expect(classifySmartBucket(item({ kind: 'assign_intro', folderName: 'Essay 1', activityName: 'Essay 1 - data.csv' }), 'data.csv')).toBe('04 Assessments');
    expect(classifySmartBucket(item({ kind: 'assign_feedback', folderName: 'Essay 1' }), 'Marked.pdf')).toBe('04 Assessments');
  });

  it('detects assessment, exam, lab, readings and course info signals', () => {
    expect(classifySmartBucket(item({ activityName: 'Problem Set 2 File' }), 'ps2.pdf')).toBe('04 Assessments');
    expect(classifySmartBucket(item({ activityName: 'Week3_homework_blank' }), 'Week3_homework_blank.Rmd')).toBe('04 Assessments');
    expect(classifySmartBucket(item({ activityName: '2025 Past Paper' }), 'exam2025.pdf')).toBe('05 Exams & Revision');
    expect(classifySmartBucket(item({ sectionTitle: 'Revision', activityName: 'Summary' }), 'summary.pdf')).toBe('05 Exams & Revision');
    expect(classifySmartBucket(item({ activityName: 'Lab 1 instructions' }), 'lab1.pdf')).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(item({ activityName: 'Dataset' }), 'survey.csv')).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(item({ activityName: 'Analysis script' }), 'analysis.R')).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(item({ activityName: 'Essential reading: Pearl (2018)' }), 'pearl.pdf')).toBe('03 Readings');
    expect(classifySmartBucket(item({ sectionNumber: 12, sectionTitle: 'Further Readings', activityName: 'Pearl 2018' }), 'pearl.pdf')).toBe('03 Readings');
    expect(classifySmartBucket(item({ sectionNumber: 0, sectionTitle: 'General', activityName: 'Module Syllabus' }), 'syllabus.pdf')).toBe('00 Course Info');
  });

  it('defaults to 01 Lectures when ambiguous and recognizes course info across all sections', () => {
    expect(classifySmartBucket(item(), 'L3.pdf')).toBe('01 Lectures');
    expect(classifySmartBucket(item({ sectionNumber: 0, sectionTitle: 'General', activityName: 'Overview slides' }), 'overview.pdf')).toBe('01 Lectures');
    // Course info keywords (welcome, syllabus, handbook, schedule) match across ALL sections in v0.2.3
    expect(classifySmartBucket(item({ sectionNumber: 0, sectionTitle: 'General', activityName: 'Welcome' }), 'welcome.pdf')).toBe('00 Course Info');
    expect(classifySmartBucket(item({ activityName: 'Syllabus' }), 'syllabus.pdf')).toBe('00 Course Info');
  });

  it('ignores mixed section titles that also name lectures', () => {
    const sec = { sectionTitle: 'Week 4: Lectures & Homework' };
    expect(classifySmartBucket(item({ ...sec, activityName: 'Lecture 4 slides' }), 'L4.pdf')).toBe('01 Lectures');
    expect(classifySmartBucket(item({ ...sec, activityName: 'Homework 4' }), 'hw4.pdf')).toBe('04 Assessments');
    expect(classifySmartBucket(item({ sectionTitle: 'Week 2: Readings and Lectures', activityName: 'Intro' }), 'intro.pdf')).toBe('01 Lectures');
  });

  it('section-level assessment signal applies to plain resources', () => {
    expect(classifySmartBucket(item({ sectionTitle: 'Assessment', activityName: 'Essay guidelines' }), 'guide.pdf')).toBe('04 Assessments');
  });

  it('Parent Context Lock: explicit semantic folders keep all children together, while generic folders route code/data & papers cleanly', () => {
    const lab = { kind: 'folder_file' as const, folderName: 'Lab 01', activityName: '' };
    expect(classifySmartBucket(item({ ...lab, activityName: 'Instructions.pdf' }), 'Instructions.pdf')).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(item({ ...lab, activityName: 'script.R' }), 'script.R')).toBe('02 Seminars & Labs');
    const cw = { kind: 'folder_file' as const, folderName: 'Coursework 1 materials' };
    expect(classifySmartBucket(item({ ...cw, activityName: 'cw1_dataset.csv' }), 'cw1_dataset.csv')).toBe('04 Assessments');
    const plain = { kind: 'folder_file' as const, folderName: 'Week 3 materials' };
    expect(classifySmartBucket(item({ ...plain, activityName: 'slides.pdf' }), 'slides.pdf')).toBe('01 Lectures');
    // Code/data extensions inside a generic folder route to 02 Seminars & Labs in v0.2.3
    expect(classifySmartBucket(item({ ...plain, activityName: 'data.csv' }), 'data.csv')).toBe('02 Seminars & Labs');
    // Reading files inside a generic folder route to 03 Readings in v0.2.3
    expect(classifySmartBucket(item({ ...plain, activityName: 'reading.pdf' }), 'reading.pdf')).toBe('03 Readings');
  });
});
