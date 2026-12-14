/**
 * `smart_hierarchy` folder layout (L1 academic year / optional L1.5 term / L2 course / L3 bucket / L4 unit).
 * All functions are pure and deterministic (time only enters through `nowMs`).
 */
import { KEEP_ORIGINAL_EXTENSIONS } from '../shared/constants';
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
  | '02 Seminars & Labs'
  | '03 Readings'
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

/** `_`, `.`, `+`, `-` become spaces so `\b` word boundaries work on `Week3_homework_blank` and `week10hmwk_blank`. */
function wordText(...parts: Array<string | null | undefined>): string {
  return parts
    .filter(Boolean)
    .join(' ')
    .replace(/[_.+\-–]+/g, ' ')
    .replace(/([a-z])(\d)/gi, '$1 $2')
    .replace(/(\d)([a-z]{2,})/gi, '$1 $2');
}

const ASSESSMENT_RE =
  /\b(course\s?works?|cw\s?\d+|assessments?|assessed|home\s?works?|hmwks?|hw\s?\d+|problem\s?sets?|psets?|assignments?|summative|formative|quiz\s+brief|marking\s+criteria|rubrics?|policy\s+brief|paper\s+allocations?)\b/i;
const EXAM_CORE_RE = /\b(exams?|examinations?|past\s+papers?|mock)\b/i;
const REVISION_CONTEXT_RE =
  /\b(?:revision\s+(?:week|exam|slides?|lectures?|notes?|sheet|guide|session|pack|quiz|questions?|recap|materials?|class(?:es)?|tutorial|workshop|seminar)|(?:week(?:\s+\d+)?|exam|final|module|course|term)\s+revision)\b/i;
const SECTION_REVISION_RE = /\brevision\b/i;
const LAB_RE =
  /\b(seminars?|labs?|practicals?|workshops?|tutorials?|computer\s+class(?:es)?|datasets?|data\s+files?|r\s+scripts?|python\s+scripts?|code(?!\s+of\b)|notebooks?|hot\s+questions?|mentimeter|cheat\s?sheets?|r\s?studio|installing\s+r|troubleshooting)\b/i;
/** Moodle folders holding code / data (`Data`, `Scripts`, `R code`) keep all their files in `02 Seminars & Labs`. */
const DATA_CONTAINER_RE = /\b(data|datasets?|scripts?|code(?!\s+of\b)|notebooks?|syntax)\b/i;
const READING_RE =
  /\b(readings?|reading\s+list|literature|papers|articles|bibliography|essential\s+readings?|further\s+readings?|references\s+for\s+book)\b/i;
/** Course info signals matched across ALL sections (avoid bare `information`/`outline` which false-positive on lectures). */
const COURSE_INFO_ALL_SECTIONS_RE =
  /\b(syllabus|handbook|timetable|module\s+(?:guide|information|info|outline|handbook|overview|details)|course\s+(?:information|info|outline|guide|handbook|overview|details)|general\s+info(?:rmation)?|programme|glossary|schedule|welcome|checklist|placement\s+briefing|induction|learning\s+outcomes?)\b/i;
const COURSE_INFO_SEC0_EXTRA_RE = /\b(outline|information)\b/i;
/** Section titles that are a module/course information page rather than teaching content. */
const COURSE_INFO_SECTION_RE =
  /^\s*(?:(?:module|course)\s+(?:information|info|overview|outline|guide|handbook|details)|general\s+info(?:rmation)?|syllabus|handbook|about\s+(?:this|the)\s+(?:module|course))\b/i;
/** Section titles that also name lectures are too mixed to drive a bucket (`Week 4: Lectures & Homework`). */
const LECTURE_RE = /\b(lectures?|slides?|presentations?)\b/i;
const EXPLICIT_LECTURE_FILE_RE =
  /\b(lectures?|lect|lec|slides?|handouts?|presentations?|seminars?|tutorials?|workshops?|practicals?|labs?|exams?|schedule|timetable|syllabus|handbook|welcome|induction|checklist|glossary|programme|recap)\b/i;

const PAPER_NON_AUTHOR_WORDS = new Set([
  'week', 'weeks', 'wk', 'part', 'topic', 'session', 'class', 'unit', 'module', 'course', 'term', 'semester',
  'year', 'intro', 'introduction', 'overview', 'summary', 'notes', 'note', 'material', 'materials', 'doc',
  'document', 'file', 'files', 'copy', 'final', 'updated', 'revised', 'draft', 'new', 'version', 'ver',
  'pdf', 'ppt', 'pptx', 'docx', 'the', 'and', 'for', 'with', 'from', 'into', 'january', 'february', 'march',
  'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december', 'jan', 'feb',
  'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
]);

/** Synced 1:1 with KEEP_ORIGINAL_EXTENSIONS (includes `.qsf`, `.html`, `.qmd`, `.xls`, `.csv`, `.rmd`, `.py`, etc.). */
const CODE_DATA_EXTENSIONS = KEEP_ORIGINAL_EXTENSIONS;

function matchesExam(text: string): boolean {
  return EXAM_CORE_RE.test(text) || REVISION_CONTEXT_RE.test(text);
}

function matchesCourseInfo(text: string, sectionNumber: number): boolean {
  return COURSE_INFO_ALL_SECTIONS_RE.test(text) || (sectionNumber === 0 && COURSE_INFO_SEC0_EXTRA_RE.test(text));
}

function stripAcademicYearsAndDates(text: string): string {
  return text
    .replace(/(^|[^0-9])20(\d{2})\s*[-/_]\s*(?:20)?(\d{2})(?![0-9])/g, (all, pre: string, y1: string, y2: string) =>
      Number(y2) === (Number(y1) + 1) % 100 ? `${pre} ` : all
    )
    .replace(/(^|[^0-9])(?:19|20)\d{2}[-/._](?:0?[1-9]|1[0-2])[-/._](?:0?[1-9]|[12]\d|3[01])(?![0-9])/g, '$1 ')
    .replace(/(^|[^0-9])(?:0?[1-9]|[12]\d|3[01])[-/._](?:0?[1-9]|1[0-2])[-/._](?:19|20)\d{2}(?![0-9])/g, '$1 ')
    .replace(/\b[A-Z]{3,5}\d{3,4}[A-Z]?\b/g, ' ');
}

/**
 * Detects academic journal papers & textbook chapters from activity name / filename
 * (only invoked when the item is NOT already classified as assessment/exam/lab/course-info/explicit lecture).
 */
export function isAcademicPaperOrChapter(
  activityName: string,
  resolvedFilename: string,
  opts: { sectionTitle?: string; ignoreActivityLectureWord?: boolean } = {}
): boolean {
  const cleanActivity = stripMoodleActivitySuffix(activityName);
  const { stem } = splitFilenameExt(resolvedFilename);
  const effectiveActivity = opts.ignoreActivityLectureWord ? '' : cleanActivity;
  const combinedRaw = `${effectiveActivity} ${stem}`.trim();
  if (!combinedRaw) return false;

  const combinedWords = wordText(combinedRaw);
  if (EXPLICIT_LECTURE_FILE_RE.test(combinedWords)) return false;

  // 1. Explicit `et al` / `etal` / camelCase `EtAl` (avoid false positives like `parietal`, `fetal`, `metal`)
  //    Matched even if the lecturer prefixed the file with `Week 3 - ` / `W03_`.
  if (/\bet\s+al\b/i.test(combinedWords) || /\betal\b/i.test(combinedWords) || /[a-z\p{Ll}]EtAl(?:[^a-z\p{Ll}]|$)/u.test(combinedRaw)) {
    return true;
  }

  // 2. Textbook chapters, explicit articles, dated reports, book references
  if (
    /\bchapter\s*0*\d+\b/i.test(combinedWords) ||
    /\bch\.\s*0*\d+\b/i.test(combinedRaw) ||
    /\barticle\b/i.test(combinedWords) ||
    /\breport\s+(?:19|20)\d{2}\b/i.test(combinedWords) ||
    /\breferences\s+for\s+book\b/i.test(combinedWords) ||
    /\bfurther\s+reading\b/i.test(combinedWords)
  ) {
    return true;
  }

  // 3. Year-glued CamelCase author (`2003SearsHenry`, `90AndersonKMurray`, `2019GarcíaLópez`)
  for (const candidate of [stem.trim(), effectiveActivity.trim()]) {
    if (!candidate) continue;
    if (/^(?:19\d{2}|20[0-2]\d)\p{Lu}\p{Ll}{2,}/u.test(candidate)) return true;
    if (/^[5-9]\d\p{Lu}\p{Ll}{2,}/u.test(candidate)) return true;
  }

  // Week-prefixed stems without strong paper/chapter cues (`Week 1 - Intro 2026`, `L1_2026`) stay lectures
  if (/^\s*(?:weeks?|wk|w|l)\s*0*\d{1,2}\b/i.test(stem.trim())) return false;
  if (/\b(?:term|semester)\s*\d+\b/i.test(combinedWords)) return false;

  // 4. Author + publication year (`Author (2020)`, `Glick Fiske 1996`, `Author & Author (2017)`, `Smith2020`)
  const cleaned = stripAcademicYearsAndDates(combinedRaw);
  const pubYearMatch = cleaned.match(/(?:^|[^0-9])(19\d{2}|20[0-2]\d)(?:[a-z])?(?![0-9])/i);
  if (pubYearMatch) {
    const words = cleaned
      .replace(/[_.+\-–(),&'’]+/g, ' ')
      .replace(/([a-z\p{L}])(\d)/giu, '$1 $2')
      .replace(/(\d)([a-z\p{L}])/giu, '$1 $2')
      .split(/\s+/)
      .filter((w) => /^\p{L}{3,}$/u.test(w));
    const authorWords = words.filter((w) => !PAPER_NON_AUTHOR_WORDS.has(w.toLowerCase()));
    if (authorWords.length === 0) return false;

    // Guard against dated lecture decks matching the section's own topic (`Machine Reasoning 2026.pdf` in
    // `Week 1: Machine Reasoning`), unless strong citation punctuation/author-year cues are present.
    const hasCitationCue =
      /[&,]/.test(cleaned) ||
      /\p{L}{2,}(?:19\d{2}|20[0-2]\d)\b/u.test(cleaned) ||
      /\b(?:19\d{2}|20[0-2]\d)[a-z]\b/i.test(cleaned);
    if (!hasCitationCue && opts.sectionTitle) {
      const sectionWords = new Set(
        wordText(opts.sectionTitle)
          .toLowerCase()
          .split(/\s+/)
          .filter((w) => w.length >= 3)
      );
      if (sectionWords.size > 0 && authorWords.every((w) => sectionWords.has(w.toLowerCase()))) {
        return false;
      }
    }
    return true;
  }

  return false;
}

/** Strips Moodle's screen-reader suffix (` File`, ` URL`, ` Folder`, ` Page`, ` Assignment`) from activity names. */
export function stripMoodleActivitySuffix(name: string): string {
  return name.replace(/\s+(?:File|URL|Folder|Page|Assignment)$/, '').trim();
}

/** True when a section title alone marks an assessment container (`Assessment`, `Coursework 1`), not a mixed week. */
export function isAssessmentSectionTitle(sectionTitle: string): boolean {
  const section = wordText(sectionTitle);
  return !LECTURE_RE.test(section) && ASSESSMENT_RE.test(section);
}

/**
 * L3 bucket for an item (Parent Context Lock: explicit semantic folder containers win over file extension;
 * generic/unclassified folders inspect file-level signals so CSV/Rmd/HTML/papers/hmwk never pollute `01 Lectures`).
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
  const container = wordText(isFolderFile ? item.folderName ?? item.activityName : item.folderName);
  const own = wordText(stripMoodleActivitySuffix(item.activityName), resolvedFilename);
  const { ext } = splitFilenameExt(resolvedFilename);
  const isCodeOrDataExt = CODE_DATA_EXTENSIONS.has(ext.toLowerCase());

  if (isFolderFile) {
    // Parent Context Lock for explicit semantic Moodle folders: keep all files of that folder together.
    if (ASSESSMENT_RE.test(container)) return '04 Assessments';
    if (matchesExam(container)) return '05 Exams & Revision';
    if (LAB_RE.test(container) || DATA_CONTAINER_RE.test(container)) return '02 Seminars & Labs';
    if (READING_RE.test(container)) return '03 Readings';
    if (matchesCourseInfo(container, item.sectionNumber)) return '00 Course Info';

    // Generic / weekly folder container (e.g. "Week 3 materials", "Week 10", "Observational Placement"):
    // inspect section & file-level signals so homework, datasets, seminars, course info, and papers route cleanly.
    const named = `${container} ${own}`;
    const sectionUsable = !LECTURE_RE.test(section) && !LECTURE_RE.test(named);

    if (ASSESSMENT_RE.test(own) || (sectionUsable && ASSESSMENT_RE.test(section))) return '04 Assessments';
    if (matchesExam(own) || (sectionUsable && (EXAM_CORE_RE.test(section) || SECTION_REVISION_RE.test(section)))) {
      return '05 Exams & Revision';
    }
    if (LAB_RE.test(own) || (sectionUsable && LAB_RE.test(section))) return '02 Seminars & Labs';
    if (isCodeOrDataExt) return '02 Seminars & Labs';
    if (matchesCourseInfo(own, item.sectionNumber) || COURSE_INFO_SECTION_RE.test(item.sectionTitle.replace(/\s+/g, ' '))) {
      return '00 Course Info';
    }
    if (READING_RE.test(own) || (sectionUsable && READING_RE.test(section))) return '03 Readings';
    const activityIsFolderTitle =
      Boolean(item.folderName) &&
      stripMoodleActivitySuffix(item.activityName).toLowerCase() ===
        stripMoodleActivitySuffix(item.folderName!).toLowerCase();
    if (
      isAcademicPaperOrChapter(item.activityName, resolvedFilename, {
        sectionTitle: item.sectionTitle,
        ignoreActivityLectureWord: activityIsFolderTitle,
      })
    ) {
      return '03 Readings';
    }
    return '01 Lectures';
  }

  const named = `${container} ${own}`;
  const sectionUsable = !LECTURE_RE.test(section) && !LECTURE_RE.test(named);

  if (ASSESSMENT_RE.test(named) || (sectionUsable && ASSESSMENT_RE.test(section))) return '04 Assessments';
  if (matchesExam(named) || (sectionUsable && (EXAM_CORE_RE.test(section) || SECTION_REVISION_RE.test(section)))) {
    return '05 Exams & Revision';
  }
  if (LAB_RE.test(named) || (sectionUsable && LAB_RE.test(section))) return '02 Seminars & Labs';
  if (isCodeOrDataExt) return '02 Seminars & Labs';
  if (matchesCourseInfo(named, item.sectionNumber)) return '00 Course Info';
  if (COURSE_INFO_SECTION_RE.test(item.sectionTitle.replace(/\s+/g, ' '))) return '00 Course Info';
  if (READING_RE.test(named) || (sectionUsable && READING_RE.test(section))) return '03 Readings';
  if (isAcademicPaperOrChapter(item.activityName, resolvedFilename, { sectionTitle: item.sectionTitle })) {
    return '03 Readings';
  }
  return '01 Lectures';
}
