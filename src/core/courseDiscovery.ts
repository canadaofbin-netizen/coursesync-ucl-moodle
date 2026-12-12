import { MOODLE_ORIGIN, SUPPORT_COURSE_KEYWORDS, resolveFetch } from '../shared/constants';
import type { CourseCategoryType, CourseTerm, DiscoveredCourse } from '../shared/types';
import { MoodleAjaxClient } from './moodleAjax';
import { SyncAuthError, createTimeoutController, inspectMoodleHtmlResponse } from './sessionDetector';

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

/**
 * Decodes the HTML entities Moodle's `format_string()` / `s()` emit in AJAX JSON strings
 * (`&amp; &lt; &gt; &quot; &#39; &apos; &nbsp;`, decimal `&#NN;` and hex `&#xHH;`).
 * Pure string code (no DOM) so it runs in the service worker, offscreen document, and tests.
 * Single pass: `&amp;lt;` becomes `&lt;`, never `<`. Unknown or invalid entities are left as-is.
 */
export function decodeHtmlEntities(text: string): string {
  if (!text || text.indexOf('&') === -1) return text;
  return text.replace(/&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z]{2,8});/g, (whole, body: string) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const cp = isHex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return whole;
      return String.fromCodePoint(cp);
    }
    const named = NAMED_HTML_ENTITIES[body] ?? NAMED_HTML_ENTITIES[body.toLowerCase()];
    return named ?? whole;
  });
}

interface MoodleAjaxCourse {
  id: number;
  fullname: string;
  shortname: string;
  viewurl?: string;
  coursecategory?: string;
  hidden?: boolean;
  startdate?: number;
  enddate?: number;
}

interface MoodleTimelineResponse {
  courses: MoodleAjaxCourse[];
  nextoffset: number;
}

/**
 * Extracts UCL module codes using non-underscore boundaries so shortnames like
 * `BASC0047_26-27`, cross-listed `COMP0010 / COMP0101`, and `PALSTUT2` all match cleanly.
 */
const NON_MODULE_CODE_RE =
  /^(?:(?:UCL|MSC|BSC|PHD|YEAR|TERM|WEEK|COVID)20\d{2}|(?:ROOM|LAB|HALL|BLDG|FLAT)\d{3,4}|ISO\d{3,5})$/i;

export function extractUclCourseCodes(text: string): string[] {
  // Case-sensitive on purpose: UCL module codes are uppercase (COMP0010), so prose tokens like
  // `covid2019` or `iso9001` are not codes.
  const re = /(?:^|[^A-Za-z0-9])([A-Z]{3,5}\d{3,4}[A-Z]?|PALSTUT\d+)(?=$|[^A-Za-z0-9])/g;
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
  // Every branch requires consecutive years (y2 === y1 + 1 mod 100) so dates like `2024-10-01` are ignored.
  for (const full of text.matchAll(/(?:^|[^0-9])(20\d{2})\s*[-/]\s*(?:20)?(\d{2})(?=$|[^0-9])/g)) {
    const y1 = Number(full[1].slice(2));
    const y2 = Number(full[2]);
    if (y2 === (y1 + 1) % 100) {
      return `${full[1].slice(2)}/${full[2]}`;
    }
  }
  for (const short of text.matchAll(/(?:^|[^0-9])(\d{2})\s*[-/]\s*(\d{2})(?=$|[^0-9])/g)) {
    const y1 = Number(short[1]);
    const y2 = Number(short[2]);
    if (y1 >= 18 && y1 <= 40 && y2 === (y1 + 1) % 100) {
      return `${short[1]}/${short[2]}`;
    }
  }
  return null;
}

/**
 * Extracts an explicit UCL term marker (`(Term 1)`, `T2`, `Term 3`, `Full Year`) from course names.
 * Must run BEFORE cleanCourseTitle(), which strips `(Term N)`.
 */
export function extractCourseTerm(text: string): CourseTerm | null {
  // Several terms (`Terms 1-2`, `Terms 1-3`, `Terms 1 and 3`, `T1 & T2`) = a full-year module
  if (
    /\b(?:full[\s_-]?year|all[\s_-]?year)\b/i.test(text) ||
    /\bterms?\s*[1-3]\s*(?:-|–|&|and|\+|,)\s*(?:terms?\s*)?[1-3]\b/i.test(text) ||
    /(?:^|[^A-Za-z0-9])T[1-3]\s*(?:-|–|&|and|\+|,)\s*T[1-3](?=$|[^A-Za-z0-9])/.test(text)
  ) {
    return 'full_year';
  }
  // `T1-Weighted` / `T2-weighted` (MRI) is not a term marker
  const m =
    text.match(/\bTerm\s*0?([1-3])\b/i) ??
    text.match(/(?:^|[^A-Za-z0-9])T([1-3])(?!\s*-\s*[Ww][Ee][Ii][Gg][Hh][Tt][Ee][Dd])(?=$|[^A-Za-z0-9])/);
  if (!m) return null;
  return `term_${m[1]}` as CourseTerm;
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
  const term = extractCourseTerm(`${raw.fullname} ${raw.shortname}`);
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
    term,
    startDate: typeof raw.startdate === 'number' && raw.startdate > 0 ? raw.startdate : null,
    endDate: typeof raw.enddate === 'number' && raw.enddate > 0 ? raw.enddate : null,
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

/** Decodes `format_string()` HTML entities in AJAX course strings (fullname, shortname, category). */
function decodeAjaxCourse(raw: MoodleAjaxCourse): MoodleAjaxCourse {
  return {
    ...raw,
    fullname: decodeHtmlEntities(raw.fullname ?? ''),
    shortname: decodeHtmlEntities(raw.shortname ?? ''),
    coursecategory: raw.coursecategory !== undefined ? decodeHtmlEntities(raw.coursecategory) : undefined,
    viewurl: raw.viewurl !== undefined ? decodeHtmlEntities(raw.viewurl) : undefined,
  };
}

export const MOODLE_PROFILE_COURSES_URL = `${MOODLE_ORIGIN}/user/profile.php?showallcourses=1`;

/**
 * Parses the server-rendered "Course profiles" list on `/user/profile.php`. Each enrolled course is
 * linked as `/user/view.php?id={userid}&course={courseid}` (Moodle 3.x/4.x). Falls back to
 * `/course/view.php?id=` links if no course-profile links exist. Site course (id 1) is skipped.
 */
export function parseCoursesFromProfileHtml(html: string): DiscoveredCourse[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const root = doc.querySelector('#region-main') ?? doc.body ?? doc;
  const fromProfiles = new Map<number, string>();
  const fromCourseLinks = new Map<number, string>();

  root.querySelectorAll('a[href]').forEach((a) => {
    let u: URL;
    try {
      u = new URL(a.getAttribute('href') ?? '', MOODLE_ORIGIN);
    } catch {
      return;
    }
    if (u.origin !== MOODLE_ORIGIN) return;
    const title = (a.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (title.length < 2) return;
    let target: Map<number, string> | null = null;
    let idRaw: string | null = null;
    if (u.pathname === '/user/view.php') {
      target = fromProfiles;
      idRaw = u.searchParams.get('course');
    } else if (u.pathname === '/course/view.php') {
      target = fromCourseLinks;
      idRaw = u.searchParams.get('id');
    }
    if (!target || !idRaw || !/^\d+$/.test(idRaw)) return;
    const id = Number(idRaw);
    if (id <= 1 || target.has(id)) return;
    target.set(id, title);
  });

  const chosen = fromProfiles.size > 0 ? fromProfiles : fromCourseLinks;
  return Array.from(chosen.entries())
    .map(([id, title]) =>
      normalizeCourseRecord(
        { id, fullname: title, shortname: title, viewurl: `${MOODLE_ORIGIN}/course/view.php?id=${id}` },
        true
      )
    )
    .sort((a, b) => a.fullname.localeCompare(b.fullname));
}

/**
 * GET-only secondary fallback: `/my/courses.php` is client-rendered on Moodle 4.x (no course links
 * in the HTML), so read the server-rendered course list from the user's profile page instead.
 * Returns `[]` on non-auth failures; throws `SyncAuthError` on login/verification pages.
 */
export async function fetchCoursesFromProfilePage(
  fetchImpl?: typeof fetch,
  signal?: AbortSignal
): Promise<DiscoveredCourse[]> {
  const safeFetch = resolveFetch(fetchImpl);
  const timeout = createTimeoutController(signal);
  try {
    const resp = await safeFetch(MOODLE_PROFILE_COURSES_URL, {
      method: 'GET',
      credentials: 'include',
      redirect: 'follow',
      signal: timeout.signal,
    });
    const html = await resp.text();
    const check = inspectMoodleHtmlResponse(resp, html, { isContainerPage: true });
    if (check.status === 'NEEDS_LOGIN') {
      throw new SyncAuthError('needs_login', check.url, check.detail ?? 'Login required');
    }
    if (check.status === 'NEEDS_ACTION') {
      throw new SyncAuthError('needs_action', check.url, check.detail ?? 'Moodle requires an action');
    }
    if (check.status === 'NEEDS_VERIFICATION') {
      throw new SyncAuthError('needs_verification', check.url, check.detail ?? 'Verification required');
    }
    if (check.status !== 'OK') return [];
    return parseCoursesFromProfileHtml(html);
  } catch (err) {
    if (err instanceof SyncAuthError || signal?.aborted) throw err;
    return [];
  } finally {
    timeout.cleanup();
  }
}

/**
 * Discovers all enrolled UCL Moodle courses using paginated Moodle AJAX API,
 * marking `inprogress` courses as active defaults while grouping past academic
 * years separately. If AJAX fails (e.g. WAF 403 -> `MoodleAjaxBlockedError`), falls back to
 * GET-only HTML: first the already-fetched `/my/courses.php`, then `/user/profile.php`.
 * `options.fetchImpl` defaults to the AJAX client's fetch.
 */
export async function discoverEnrolledCourses(
  ajax: MoodleAjaxClient,
  coursesPageHtml: string,
  signal?: AbortSignal,
  options: { fetchImpl?: typeof fetch } = {}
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
      .map((raw) => normalizeCourseRecord(decodeAjaxCourse(raw), inProgressIds.has(raw.id) && !raw.hidden))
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
    const profileCourses = await fetchCoursesFromProfilePage(
      options.fetchImpl ?? ajax.getFetchImpl(),
      signal
    );
    if (profileCourses.length > 0) {
      return profileCourses;
    }
    throw err;
  }
}
