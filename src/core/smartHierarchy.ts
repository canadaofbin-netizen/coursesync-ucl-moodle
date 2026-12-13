/**
 * `smart_hierarchy` folder layout (L1 academic year / optional L1.5 term / L2 course / L3 bucket / L4 unit).
 * All functions are pure and deterministic (time only enters through `nowMs`).
 */
import { PRESERVED_DATASET_EXTENSIONS } from '../shared/constants';
import type {
  CourseCategoryType,
  CoursePreference,
  CourseTerm,
  DiscoveredCourse,
  DiscoveredItem,
  YearGrouping,
} from '../shared/types';
import { sanitizePathSegment, splitFilenameExt } from './filenameResolver';

export type SmartBucket =
  | '00 Course Info'
  | '01 Lectures'
  | '02 Readings'
  | '03 Labs & Data'
  | '04 Assessments'
  | '05 Exams & Revision';

export const SUPPORT_HUB_FOLDER = '99 Department & Hubs';

// ---------------------------------------------------------------------------
// L1: academic year (Europe/London calendar — matches UCL Moodle server TZ)
// ---------------------------------------------------------------------------

const LONDON_DATE_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
});

/** Calendar year, month (1–12), and day (1–31) in `Europe/London` (BST/GMT aware). */
export function getLondonDateParts(ms: number): { year: number; month: number; day: number } {
  const parts = LONDON_DATE_FORMATTER.formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
  }
  return { year, month, day };
}

/** Start calendar year of a `YY/YY` (or `YYYY/YY`, `YY-YY`) academic year label, or null. */
export function parseAcademicYearStart(label: string | null | undefined): number | null {
  if (!label) return null;
  const m = label.trim().match(/^(?:20)?(\d{2})\s*[/-]\s*(?:20)?(\d{2})$/);
  if (!m) return null;
  const y1 = Number(m[1]);
  const y2 = Number(m[2]);
  if (y2 !== (y1 + 1) % 100) return null;
  return 2000 + y1;
}

/**
 * Academic year start containing `ms` under UCL's 1 August rollover in `Europe/London`.
 * Both `nowMs` and Moodle `startDate` use the same August 1 UK boundary so BST midnight
 * (`2026-07-31T23:00Z` = `2026-08-01 00:00 BST`) classifies consistently as `2026-27`.
 */
export function academicStartYearOfCourseStart(ms: number): number {
  const { year, month } = getLondonDateParts(ms);
  return month >= 8 ? year : year - 1;
}

/**
 * Active academic year start with an October 1 (`Europe/London`) grace cutoff.
 * Courses with unset Moodle `enddate = 0` from the prior year stay active through August and
 * September so MSc dissertations and Late Summer Assessments (LSA) keep syncing until 1 Oct.
 */
export function activeAcademicStartYearWithGrace(nowMs: number = Date.now()): number {
  const { year, month } = getLondonDateParts(nowMs);
  return month >= 10 ? year : year - 1;
}

function formatAcademicYear(startYear: number): string {
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

/**
 * Known academic year of a course (`2026-27`): override > title/shortname year > start date.
 * Null when none of them is known (no guess from the current date).
 */
export function resolveKnownAcademicYear(course: DiscoveredCourse, pref: CoursePreference | undefined): string | null {
  const fromOverride = parseAcademicYearStart(pref?.academicYearOverride);
  if (fromOverride !== null) return formatAcademicYear(fromOverride);
  const fromTitle = parseAcademicYearStart(course.academicYear);
  if (fromTitle !== null) return formatAcademicYear(fromTitle);
  if (typeof course.startDate === 'number' && course.startDate > 0) {
    return formatAcademicYear(academicStartYearOfCourseStart(course.startDate * 1000));
  }
  return null;
}

/** `2026-27` style academic-year folder. Order: override > title/shortname year > startDate > current year at `nowMs`. */
export function resolveAcademicYearFolder(
  course: DiscoveredCourse,
  pref: CoursePreference | undefined,
  nowMs: number
): string {
  return resolveKnownAcademicYear(course, pref) ?? formatAcademicYear(academicStartYearOfCourseStart(nowMs));
}

// ---------------------------------------------------------------------------
// L1.5: term
// ---------------------------------------------------------------------------

const SIX_MONTHS_SECONDS = 183 * 24 * 3600;

/** Months since September of the academic year that `startSec` belongs to (Aug = -1, Sep = 0, Jan = 4, Jun = 9). */
function academicMonthIndex(sec: number, academicStartYear: number): number {
  const { year, month } = getLondonDateParts(sec * 1000);
  return (year - academicStartYear) * 12 + (month - 1) - 8;
}

/** Term: override > title marker (`course.term`) > inferred from startDate/endDate > null. */
export function resolveCourseTerm(course: DiscoveredCourse, pref: CoursePreference | undefined): CourseTerm | null {
  if (pref?.termOverride) return pref.termOverride;
  if (course.term) return course.term;

  const start = course.startDate;
  const end = course.endDate;
  if (typeof start !== 'number' || start <= 0 || typeof end !== 'number' || end <= start) return null;

  if (end - start > SIX_MONTHS_SECONDS) return 'full_year';
  const ayStart = academicStartYearOfCourseStart(start * 1000);
  const s = academicMonthIndex(start, ayStart);
  const e = academicMonthIndex(end, ayStart);
  if (s >= -1 && s <= 2 && e <= 4) return 'term_1'; // start Aug–Nov, end by Jan
  if (s >= 3 && s <= 5 && e <= 8) return 'term_2'; // start Dec–Feb, end by May
  if (s === 6) return e <= 7 ? 'term_2' : 'term_3'; // start Mar: ends by Apr = late Term 2, else Term 3
  if (s >= 7 && s <= 9) return 'term_3'; // start Apr–Jun
  return null;
}

export function termFolderName(term: CourseTerm): string {
  switch (term) {
    case 'term_1':
      return 'Term 1';
    case 'term_2':
      return 'Term 2';
    case 'term_3':
      return 'Term 3';
    case 'full_year':
      return 'Full Year';
  }
}

// ---------------------------------------------------------------------------
// L2: course root
// ---------------------------------------------------------------------------

/** Default cap of the L2 course folder name (callers pass a budget-derived cap for short-path destinations). */
export const SMART_COURSE_SEGMENT_MAX = 60;

/**
 * Course-folder cap derived from a destination's relative-path limit, so year/term/course plus a bucket,
 * a week folder and a filename still fit (e.g. Downloads 114 -> 39 chars, local 130 -> 45).
 */
export function smartCourseSegmentMaxFor(maxRelativePathLength: number): number {
  return Math.max(24, Math.min(SMART_COURSE_SEGMENT_MAX, Math.floor(maxRelativePathLength * 0.35)));
}

/** Cuts an over-long label at a word boundary when that keeps most of it (`... Computational` not `... Computati`). */
function fitLabelAtWord(label: string, maxLength: number): string {
  const clean = label.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLength) return clean;
  const head = clean.slice(0, maxLength + 1);
  const lastSpace = head.lastIndexOf(' ');
  return lastSpace >= Math.floor(maxLength * 0.6) ? head.slice(0, lastSpace) : clean;
}

function courseSegment(course: DiscoveredCourse, pref: CoursePreference | undefined, maxLength: number): string {
  const custom = pref?.customFolderName?.trim();
  if (custom) return sanitizePathSegment(fitLabelAtWord(custom, maxLength), { maxLength });
  const label =
    course.codes.length > 0 && course.cleanTitle
      ? `${course.primaryCode} - ${course.cleanTitle}`
      : course.cleanTitle || course.fullname;
  return sanitizePathSegment(fitLabelAtWord(label, maxLength), { maxLength });
}

/**
 * Course root relative to the sync root, e.g. `2026-27/MODU0001 - Research Methods`,
 * `2026-27/Term 1/MODU0001 - Research Methods`, or `99 Department & Hubs/Department Student Hub`.
 * A non-empty `pref.customFolderName` replaces only the course segment (L2).
 */
export function buildSmartCourseRoot(opts: {
  course: DiscoveredCourse;
  effectiveCategory: CourseCategoryType;
  yearGrouping: YearGrouping;
  pref: CoursePreference | undefined;
  nowMs: number;
  /** Cap of the course segment (see `smartCourseSegmentMaxFor`). Default 60. */
  maxCourseSegmentLength?: number;
}): string {
  const { course, effectiveCategory, yearGrouping, pref, nowMs } = opts;
  const seg = courseSegment(
    course,
    pref,
    Math.max(8, Math.min(SMART_COURSE_SEGMENT_MAX, opts.maxCourseSegmentLength ?? SMART_COURSE_SEGMENT_MAX))
  );
  if (effectiveCategory === 'support') return `${SUPPORT_HUB_FOLDER}/${seg}`;

  const parts = [resolveAcademicYearFolder(course, pref, nowMs)];
  if (yearGrouping === 'year_and_term') {
    const term = resolveCourseTerm(course, pref);
    if (term) parts.push(termFolderName(term));
  }
  parts.push(seg);
  return parts.join('/');
}

// ---------------------------------------------------------------------------
// L4: section folder
// ---------------------------------------------------------------------------

/** Week number of a section title (`Week 3`, `Lecture 3`, `Wk 3`, `W3 ...` at the start), or null. */
export function extractSmartWeekNumber(title: string): number | null {
  const m = matchWeekToken(title);
  return m ? m.week : null;
}

interface WeekTokenMatch {
  week: number;
  weekEnd: number | null;
  index: number;
  length: number;
}

function matchWeekToken(title: string): WeekTokenMatch | null {
  const anywhere = title.match(/\b(?:Weeks?|Wk|Lecture)\s*0*(\d{1,2})(?:\s*[-–&]\s*0*(\d{1,2}))?\b/i);
  const atStart = title.match(/^\s*W\s*0*(\d{1,2})(?:\s*[-–&]\s*0*(\d{1,2}))?\b/i);
  const m = anywhere ?? atStart;
  if (!m || m.index === undefined) return null;
  const week = Number(m[1]);
  const end = m[2] !== undefined ? Number(m[2]) : null;
  // A range needs an ascending second number; otherwise ignore it (keep it in the topic)
  if (end !== null && end <= week) {
    const single = m[0].replace(/\s*[-–&]\s*0*\d{1,2}$/, '');
    return { week, weekEnd: null, index: m.index, length: single.length };
  }
  return { week, weekEnd: end, index: m.index, length: m[0].length };
}

const MONTH_WORD =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const BRACKET_DATE_RE = new RegExp(
  `\\s*[([][^)\\]]*(?:\\d{1,2}[/.-]\\d{1,2}(?:[/.-]\\d{2,4})?|\\b${MONTH_WORD}\\b|\\b\\d{4}\\b)[^)\\]]*[)\\]]\\s*$`,
  'i'
);
const TRAILING_DATE_RE = /[\s,-]*\b\d{1,2}[/.]\d{1,2}(?:[/.]\d{2,4})?\s*$/;

/** Removes lecturer noise (`UPDATED`, `PLEASE READ!!!`, `(new)`, trailing dates) from a section title. */
export function cleanSectionTitleNoise(title: string): string {
  let t = title.replace(/\s+/g, ' ').trim();
  t = t.replace(/[([]\s*(?:updated|new|revised|please\s+read|important|draft)\s*[)\]]/gi, ' ');
  t = t.replace(/\bplease\s+read\b/gi, ' ');
  t = t.replace(/\bupdated\b/gi, ' ');
  // Shouty NEW / IMPORTANT markers are noise only inside a mixed-case title; an ALL-CAPS title keeps its words
  if (/\p{Ll}/u.test(t)) t = t.replace(/\b(?:NEW|IMPORTANT)\b/g, ' ');
  t = t.replace(/[!?*★☆]+/g, ' ');
  // Trailing dates (possibly several bracket groups)
  for (let i = 0; i < 3; i++) {
    const next = t.replace(BRACKET_DATE_RE, '').replace(TRAILING_DATE_RE, '');
    if (next === t) break;
    t = next;
  }
  return tidySeparators(t);
}

/** Collapses whitespace and separator runs, turns `:`/`|`/en-dash into ` - `, trims edge separators. */
function tidySeparators(input: string): string {
  return input
    .replace(/[([][\s\-–—:|]*[)\]]/g, ' ') // empty brackets
    .replace(/\s*[:|–—]\s*/g, ' - ')
    .replace(/\s+-\s+/g, ' - ')
    .replace(/(?:\s*-\s*){2,}/g, ' - ')
    .replace(/[([][\s\-]*[)\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-,.;]+|[\s\-,.;]+$/g, '')
    .trim();
}

/** L4 folder name for a Moodle section (`Week 03 - Logic`), or null for section 0 / General. */
export function buildSmartSectionFolderName(sectionNumber: number, sectionTitle: string): string | null {
  if (sectionNumber === 0) return null;
  const cleaned = cleanSectionTitleNoise(sectionTitle ?? '');
  if (!cleaned || /^general$/i.test(cleaned)) return null;

  const wk = matchWeekToken(cleaned);
  if (wk) {
    const label =
      `Week ${String(wk.week).padStart(2, '0')}` +
      (wk.weekEnd !== null ? `-${String(wk.weekEnd).padStart(2, '0')}` : '');
    const topic = tidySeparators(
      `${cleaned.slice(0, wk.index)} - ${cleaned.slice(wk.index + wk.length)}`
    );
    return sanitizePathSegment(topic ? `${label} - ${topic}` : label, { maxLength: 55 });
  }
  return sanitizePathSegment(cleaned, { maxLength: 55 });
}

// ---------------------------------------------------------------------------
// L3: bucket classification
// ---------------------------------------------------------------------------

/** `_`, `.`, `+`, `-` become spaces so `\b` word boundaries work on `Week3_homework_blank`. */
function wordText(...parts: Array<string | null | undefined>): string {
  return parts
    .filter(Boolean)
    .join(' ')
    .replace(/[_.+\-–]+/g, ' ')
    .replace(/([a-z])(\d)/gi, '$1 $2');
}

const ASSESSMENT_RE =
  /\b(course\s?works?|cw\s?\d+|assessments?|assessed|home\s?works?|hw\s?\d+|problem\s?sets?|psets?|assignments?|summative|formative|quiz\s+brief)\b/i;
const EXAM_RE = /\b(exams?|examinations?|past\s+papers?|revision|mock)\b/i;
const LAB_RE =
  /\b(labs?|practicals?|workshops?|tutorials?|computer\s+class(?:es)?|datasets?|data\s+files?|r\s+scripts?|python\s+scripts?|code(?!\s+of\b)|notebooks?)\b/i;
/** Moodle folders holding code / data (`Data`, `Scripts`, `R code`) keep all their files in `03 Labs & Data`. */
const DATA_CONTAINER_RE = /\b(data|datasets?|scripts?|code(?!\s+of\b)|notebooks?|syntax)\b/i;
const READING_RE =
  /\b(readings?|reading\s+list|literature|papers|articles|bibliography|essential\s+readings?|further\s+readings?)\b/i;
const COURSE_INFO_RE =
  /\b(syllabus|handbook|module\s+(?:guide|information|info|outline|handbook|overview)|timetable|course\s+(?:information|info|outline|guide)|outline|information)\b/i;
/** Section-1 titles that are a module/course information page rather than teaching content. */
const COURSE_INFO_SECTION_RE =
  /^\s*(?:(?:module|course)\s+(?:information|info|overview|outline|guide|handbook|details)|syllabus|handbook|about\s+(?:this|the)\s+(?:module|course))\b/i;
/** Section titles that also name lectures are too mixed to drive a bucket (`Week 4: Lectures & Homework`). */
const LECTURE_RE = /\b(lectures?|slides?|presentations?)\b/i;

const CODE_DATA_EXTENSIONS = new Set<string>([
  ...PRESERVED_DATASET_EXTENSIONS,
  '.jl',
  '.sql',
  '.do',
  '.sas',
  '.dta',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.7z',
  '.rar',
]);

/** Strips Moodle's screen-reader suffix (` File`, ` URL`, ` Folder`, ` Page`) from activity names. */
export function stripMoodleActivitySuffix(name: string): string {
  return name.replace(/\s+(?:File|URL|Folder|Page|Assignment)$/, '').trim();
}

/** True when a section title alone marks an assessment container (`Assessment`, `Coursework 1`), not a mixed week. */
export function isAssessmentSectionTitle(sectionTitle: string): boolean {
  const section = wordText(sectionTitle);
  return !LECTURE_RE.test(section) && ASSESSMENT_RE.test(section);
}

/**
 * L3 bucket for an item (Parent Context Lock: assignment/lab containers win over extension).
 * Support hubs (`isSupportCourse`) never get `01 Lectures`: their guides go to `00 Course Info`.
 */
export function classifySmartBucket(
  item: DiscoveredItem,
  resolvedFilename: string,
  opts: { isSupportCourse?: boolean } = {}
): SmartBucket {
  const bucket = classifyCreditBucket(item, resolvedFilename);
  return opts.isSupportCourse && bucket === '01 Lectures' ? '00 Course Info' : bucket;
}

function classifyCreditBucket(item: DiscoveredItem, resolvedFilename: string): SmartBucket {
  if (item.kind === 'assign_intro' || item.kind === 'assign_feedback') return '04 Assessments';

  const section = wordText(item.sectionTitle);
  const isFolderFile = item.kind === 'folder_file';
  // Parent Context Lock: a Moodle folder is classified by its own name only, so all its files share a bucket.
  const container = wordText(isFolderFile ? item.folderName ?? item.activityName : item.folderName);
  const own = isFolderFile ? '' : wordText(stripMoodleActivitySuffix(item.activityName), resolvedFilename);
  const named = `${container} ${own}`;
  const sectionUsable = !LECTURE_RE.test(section) && !LECTURE_RE.test(named);

  if (ASSESSMENT_RE.test(named) || (sectionUsable && ASSESSMENT_RE.test(section))) return '04 Assessments';
  if (EXAM_RE.test(named) || (sectionUsable && EXAM_RE.test(section))) return '05 Exams & Revision';
  if (LAB_RE.test(named) || (sectionUsable && LAB_RE.test(section))) return '03 Labs & Data';
  if (isFolderFile && DATA_CONTAINER_RE.test(container)) return '03 Labs & Data';
  if (!isFolderFile) {
    const { ext } = splitFilenameExt(resolvedFilename);
    if (CODE_DATA_EXTENSIONS.has(ext.toLowerCase())) return '03 Labs & Data';
  }
  if (READING_RE.test(named) || (sectionUsable && READING_RE.test(section))) return '02 Readings';
  if (item.sectionNumber === 0 && COURSE_INFO_RE.test(named)) return '00 Course Info';
  if (item.sectionNumber === 1 && COURSE_INFO_SECTION_RE.test(item.sectionTitle.replace(/\s+/g, ' '))) {
    return '00 Course Info';
  }
  return '01 Lectures';
}
