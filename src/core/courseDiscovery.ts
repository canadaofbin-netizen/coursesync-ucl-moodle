import { MOODLE_ORIGIN, SUPPORT_COURSE_KEYWORDS } from '../shared/constants';
import type { CourseCategoryType, DiscoveredCourse } from '../shared/types';
import { MoodleAjaxClient } from './moodleAjax';
import { SyncAuthError } from './sessionDetector';

interface MoodleAjaxCourse {
  id: number;
  fullname: string;
  shortname: string;
  viewurl?: string;
  coursecategory?: string;
  hidden?: boolean;
}

interface MoodleTimelineResponse {
  courses: MoodleAjaxCourse[];
  nextoffset: number;
}

/**
 * Extracts UCL module codes using non-underscore boundaries so shortnames like
 * `BASC0047_26-27`, cross-listed `COMP0010 / COMP0101`, and `PALSTUT2` all match cleanly.
 */
const NON_MODULE_CODE_RE = /^(?:(?:UCL|MSC|BSC|PHD|YEAR|TERM|WEEK)20\d{2}|(?:ROOM|LAB|HALL|BLDG|FLAT)\d{3,4})$/i;

export function extractUclCourseCodes(text: string): string[] {
  const re = /(?:^|[^A-Za-z0-9])([A-Z]{3,5}\d{3,4}[A-Z]?|PALSTUT\d+)(?=$|[^A-Za-z0-9])/gi;
  const codes: string[] = [];
  const seen = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const code = match[1].toUpperCase();
    // Skip bare year patterns or common non-module tokens like UCL2026 / MSC2026 / ROOM305
    if (/^\d+$/.test(code) || NON_MODULE_CODE_RE.test(code)) continue;
    if (!seen.has(code)) {
      seen.add(code);
      codes.push(code);
    }
  }
  return codes;
}

/**
 * Extracts academic year metadata (e.g. `26/27`, `2026/27`, `2026-2027`) into canonical `YY/YY`.
 */
export function extractAcademicYear(text: string): string | null {
  const full = text.match(/(?:^|[^0-9])(20\d{2})\s*[-/]\s*(?:20)?(\d{2})(?=$|[^0-9])/);
  if (full) {
    return `${full[1].slice(2)}/${full[2]}`;
  }
  const short = text.match(/(?:^|[^0-9])(\d{2})\s*[-/]\s*(\d{2})(?=$|[^0-9])/);
  if (short) {
    const y1 = Number(short[1]);
    const y2 = Number(short[2]);
    if (y1 >= 18 && y1 <= 40 && y2 === (y1 + 1) % 100) {
      return `${short[1]}/${short[2]}`;
    }
  }
  return null;
}

export function cleanCourseTitle(fullname: string, primaryCode: string): string {
  let title = fullname.trim();
  // Strip leading code + separator
  if (primaryCode) {
    const escaped = primaryCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    title = title.replace(new RegExp(`^${escaped}\\s*[:\\-–_/]?\\s*`, 'i'), '');
  }
  // Strip trailing or bracketed academic year suffixes
  title = title
    .replace(/\s*\(?\s*(?:20)?\d{2}\s*[-/]\s*(?:20)?\d{2}\s*\)?\s*/g, ' ')
    .replace(/\s*\(\s*Term\s*\d+\s*\)\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[:\-–\s]+|[:\-–\s]+$/g, '')
    .trim();
  return title || fullname.trim();
}

export function classifyCourseCategory(
  fullname: string,
  shortname: string,
  courseCategory: string,
  codes: string[]
): CourseCategoryType {
  const combined = `${fullname} ${shortname} ${courseCategory}`.toLowerCase();
  if (SUPPORT_COURSE_KEYWORDS.some((kw) => combined.includes(kw))) {
    return 'support';
  }
  if (codes.length === 0) {
    return 'support';
  }
  if (codes.every((c) => /^PALSTUT\d+$/i.test(c))) {
    return 'support';
  }
  return 'credit';
}

export function normalizeCourseRecord(
  raw: MoodleAjaxCourse,
  isInProgress: boolean
): DiscoveredCourse {
  const combinedForCode = `${raw.shortname} ${raw.fullname}`;
  const codes = extractUclCourseCodes(combinedForCode);
  const primaryCode = codes[0] ?? `COURSE_${raw.id}`;
  const academicYear = extractAcademicYear(`${raw.fullname} ${raw.shortname}`);
  const cleanTitle = cleanCourseTitle(raw.fullname, codes[0] ?? '');
  const categoryType = classifyCourseCategory(
    raw.fullname,
    raw.shortname,
    raw.coursecategory ?? '',
    codes
  );

  return {
    id: raw.id,
    fullname: raw.fullname.trim(),
    shortname: raw.shortname.trim(),
    viewUrl: raw.viewurl || `${MOODLE_ORIGIN}/course/view.php?id=${raw.id}`,
    courseCategory: (raw.coursecategory ?? '').trim(),
    hidden: Boolean(raw.hidden),
    isInProgress,
    codes,
    primaryCode,
    academicYear,
    cleanTitle,
    categoryType,
  };
}

async function fetchPaginatedClassification(
  ajax: MoodleAjaxClient,
  classification: 'inprogress' | 'allincludinghidden',
  signal?: AbortSignal
): Promise<MoodleAjaxCourse[]> {
  const limit = 50;
  let offset = 0;
  const collected: MoodleAjaxCourse[] = [];
  const seenIds = new Set<number>();

  for (let page = 0; page < 20; page++) {
    const res = await ajax.call<MoodleTimelineResponse>(
      'core_course_get_enrolled_courses_by_timeline_classification',
      {
        offset,
        limit,
        classification,
        sort: 'fullname',
        customfieldname: '',
        customfieldvalue: '',
      },
      signal
    );

    const batch = Array.isArray(res?.courses) ? res.courses : [];
    for (const c of batch) {
      if (!seenIds.has(c.id)) {
        seenIds.add(c.id);
        collected.push(c);
      }
    }

    // Do NOT break on `batch.length < limit` because Moodle SQL LIMIT + PHP filtering can return fewer items before EOF
    if (batch.length === 0) break;
    const nextOffset = typeof res?.nextoffset === 'number' ? res.nextoffset : offset + batch.length;
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  return collected;
}

/**
 * Fallback GET-only HTML course extraction if Moodle AJAX POST is blocked by WAF.
 */
export function parseCoursesFromHtml(html: string): DiscoveredCourse[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const map = new Map<number, DiscoveredCourse>();

  doc.querySelectorAll('a[href*="/course/view.php?id="]').forEach((a) => {
    const href = a.getAttribute('href') ?? '';
    const m = href.match(/[?&]id=(\d+)/);
    if (!m) return;
    const id = Number(m[1]);
    if (!id || map.has(id)) return;
    const title = (a.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!title || title.length < 2) return;
    map.set(
      id,
      normalizeCourseRecord(
        {
          id,
          fullname: title,
          shortname: title,
          viewurl: `${MOODLE_ORIGIN}/course/view.php?id=${id}`,
        },
        true
      )
    );
  });

  return Array.from(map.values()).sort((a, b) => a.fullname.localeCompare(b.fullname));
}

/**
 * Discovers all enrolled UCL Moodle courses using paginated Moodle AJAX API,
 * marking `inprogress` courses as active defaults while grouping past academic
 * years separately. Automatically falls back to GET-only HTML parsing if AJAX is blocked.
 */
export async function discoverEnrolledCourses(
  ajax: MoodleAjaxClient,
  coursesPageHtml: string,
  signal?: AbortSignal
): Promise<DiscoveredCourse[]> {
  try {
    const [inProgressList, allList] = await Promise.all([
      fetchPaginatedClassification(ajax, 'inprogress', signal),
      fetchPaginatedClassification(ajax, 'allincludinghidden', signal),
    ]);

    const inProgressIds = new Set(inProgressList.map((c) => c.id));
    const merged = new Map<number, MoodleAjaxCourse>();
    for (const c of allList) merged.set(c.id, c);
    for (const c of inProgressList) merged.set(c.id, c);

    return Array.from(merged.values())
      .map((raw) => normalizeCourseRecord(raw, inProgressIds.has(raw.id) && !raw.hidden))
      .sort((a, b) => {
        if (a.isInProgress !== b.isInProgress) return a.isInProgress ? -1 : 1;
        if (a.categoryType !== b.categoryType) return a.categoryType === 'credit' ? -1 : 1;
        return a.primaryCode.localeCompare(b.primaryCode);
      });
  } catch (err) {
    if (err instanceof SyncAuthError || signal?.aborted) throw err;
    const htmlCourses = parseCoursesFromHtml(coursesPageHtml);
    if (htmlCourses.length > 0) {
      return htmlCourses;
    }
    throw err;
  }
}
