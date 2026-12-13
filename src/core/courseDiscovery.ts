import { MOODLE_ORIGIN, SUPPORT_COURSE_KEYWORDS, resolveFetch } from '../shared/constants';
import type { CourseCategoryType, CoursePreference, CourseTerm, DiscoveredCourse } from '../shared/types';
import { MoodleAjaxBlockedError, MoodleAjaxClient } from './moodleAjax';
import {
  SyncAuthError,
  SyncNetworkError,
  createTimeoutController,
  inspectMoodleHtmlResponse,
} from './sessionDetector';
import {
  academicStartYearOfCourseStart,
  activeAcademicStartYearWithGrace,
  parseAcademicYearStart,
} from './smartHierarchy';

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
 * `MODU0001_26-27`, cross-listed `MODU0001 / MODU0002`, and `DEPTTUT2` all match cleanly.
 */
const NON_MODULE_CODE_RE =
  /^(?:(?:UCL|MSC|BSC|PHD|YEAR|TERM|WEEK|COVID)20\d{2}|(?:ROOM|LAB|HALL|BLDG|FLAT)\d{3,4}|ISO\d{3,5})$/i;

export function extractUclCourseCodes(text: string): string[] {
  // Case-sensitive on purpose: UCL module codes are uppercase (MODU0001), so prose tokens like
  // `covid2019` or `iso9001` are not codes.
  const re = /(?:^|[^A-Za-z0-9])([A-Z]{3,5}\d{3,4}[A-Z]?|[A-Z]{3,5}TUT\d+)(?=$|[^A-Za-z0-9])/g;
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

/** Preceding nouns that introduce a numeric range (e.g. "Ages 18-19", "Chapters 24-25"), never an academic year. */
const NON_YEAR_PREFIX_RE =
  /\b(?:ages?|aged|chapters?|ch\.?|pages?|pp?\.?|weeks?|wks?|units?|parts?|sections?|rooms?|levels?|grades?|scores?|items?|questions?|exercises?|lines?|verses?|figures?|figs?\.?|tables?|years?\s+old|nos?\.?|numbers?|#)\s*$/i;

/** Following nouns/units that disqualify a numeric pair from being an academic year (e.g. "19/20th Century"). */
const NON_YEAR_SUFFIX_RE =
  /^\s*(?:century|centuries|years?\s+old|y\/?o\b|percent|%|mm\b|cm\b|km\b|mg\b|kg\b|ms\b|hz\b|khz\b|mhz\b|gb\b|mb\b|kb\b|min(?:s|utes?)?\b|hours?\b|hrs?\b|days?\b|months?\b|weeks?\b|credits?\b|ects\b|cats\b|points?\b|marks?\b)/i;

function isValidAcademicYearToken(
  text: string,
  tokenStart: number,
  tokenEnd: number,
  y1Raw: string,
  y2Raw: string
): boolean {
  const isFourDigit = y1Raw.length === 4;
  if (isFourDigit && !y1Raw.startsWith('20')) return false;
  const y1 = Number(isFourDigit ? y1Raw.slice(2) : y1Raw);
  const y2 = Number(y2Raw);
  if (y2 !== (y1 + 1) % 100) return false;
  if (!isFourDigit && (y1 < 18 || y1 > 40)) return false;

  if (tokenStart > 0 && /[A-Za-z0-9]/.test(text[tokenStart - 1])) return false;
  if (tokenEnd < text.length && /[A-Za-z0-9%°]/.test(text[tokenEnd])) return false;
  const after = text.slice(tokenEnd);
  if (/^[-/]\d/.test(after)) return false;
  if (NON_YEAR_SUFFIX_RE.test(after)) return false;
  const before = text.slice(0, tokenStart);
  // Reject chained dates/ratios like "12/24/25", "01/25/26", or "2024-25-26" while still allowing
  // module-code separators like "MODU0001-26/27" or "MODU0002/26-27".
  if (/(?:^|[^A-Za-z0-9])\d{1,4}[-/]$/.test(before)) return false;
  if (!isFourDigit && NON_YEAR_PREFIX_RE.test(before.replace(/[\s(\[]+$/, ''))) return false;
  return true;
}

/**
 * Extracts academic year metadata (e.g. `26/27`, `2026/27`, `2026-2027`) into canonical `YY/YY`,
 * rejecting prose ranges like `"Ages 18-19"`, `"19/20th Century"`, `"Chapters 24-25"`, and ISO dates.
 */
export function extractAcademicYear(text: string): string | null {
  // Use lookahead matching so a failed numeric pair (e.g. `01-26` inside `MODU0001-26/27` or
  // `12 - 26` inside `Week 12 - 26/27`) never consumes the start of a real academic year token.
  // Pass 1: explicit 4-digit academic years (`2026/27`, `2026-2027`)
  for (const m of text.matchAll(/(?=((20\d{2})\s*[-/]\s*(?:20)?(\d{2})))/g)) {
    const start = m.index ?? 0;
    const end = start + m[1].length;
    if (isValidAcademicYearToken(text, start, end, m[2], m[3])) {
      return `${m[2].slice(2)}/${m[3]}`;
    }
  }
  // Pass 2: short 2-digit academic years (`26/27`, `25-26`)
  for (const m of text.matchAll(/(?=((\d{2})\s*[-/]\s*(\d{2})))/g)) {
    const start = m.index ?? 0;
    const end = start + m[1].length;
    if (isValidAcademicYearToken(text, start, end, m[2], m[3])) {
      return `${m[2]}/${m[3]}`;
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
  // Strip ONLY validated academic year tokens (preserving prose like "World War 1914-18",
  // "19/20th Century", "Ages 18-19", and balanced parentheticals like "(Core 26/27)" -> "(Core)").
  // Lookahead scan prevents a failed pair (e.g. "12 - 26" in "Week 12 - 26/27") from eating "26/27".
  const removals: Array<{ start: number; end: number; replacement: string }> = [];
  let lastAcceptedEnd = 0;
  for (const m of title.matchAll(
    /(?=((\(\s*|\[\s*)?(20\d{2}|\d{2})\s*[-/]\s*(?:20)?(\d{2})(\s*\)|\s*\])?))/g
  )) {
    const offset = m.index ?? 0;
    if (offset < lastAcceptedEnd) continue;
    const whole = m[1];
    const openWrap = m[2];
    const y1Raw = m[3];
    const y2Raw = m[4];
    const closeWrap = m[5];
    const tokenStart = offset + (openWrap ? openWrap.length : 0);
    const tokenEnd = offset + whole.length - (closeWrap ? closeWrap.length : 0);
    if (!isValidAcademicYearToken(title, tokenStart, tokenEnd, y1Raw, y2Raw)) continue;
    const isBalancedWrap =
      (openWrap?.startsWith('(') && closeWrap?.endsWith(')')) ||
      (openWrap?.startsWith('[') && closeWrap?.endsWith(']'));
    removals.push({
      start: offset,
      end: offset + whole.length,
      replacement: isBalancedWrap ? ' ' : `${openWrap ?? ''} ${closeWrap ?? ''}`,
    });
    lastAcceptedEnd = offset + whole.length;
  }
  for (let i = removals.length - 1; i >= 0; i--) {
    const r = removals[i];
    title = `${title.slice(0, r.start)}${r.replacement}${title.slice(r.end)}`;
  }
  title = title
    .replace(/\s*\(\s*Term\s*\d+\s*\)\s*/gi, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\[\s+/g, '[')
    .replace(/\s+\]/g, ']')
    .replace(/\(\s*\)|\[\s*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[:\-–\s]+|[:\-–\s]+$/g, '')
    .trim();
  return title || fullname.trim();
}

/**
 * Unambiguous hub/admin markers that override a coded module (prevents real UCL modules like
 * "Decision Support Systems", "Mental Health and Wellbeing", or "Electromagnetic Induction"
 * from being misclassified as support hubs).
 */
const CODED_SUPPORT_HUB_RE =
  /\b(?:student|information|programme|department(?:al)?)\s+hub\b|\bstudent\s+support\b|\bpersonal\s+tutor(?:ial|ing)?\b|\bhandbook\b|\bacademic\s+(?:integrity|skills|writing\s+centre)\b|\blibrary\s+skills\b|\bcareers\s+(?:service|hub)\b/i;

export function classifyCourseCategory(
  fullname: string,
  shortname: string,
  courseCategory: string,
  codes: string[]
): CourseCategoryType {
  if (codes.length === 0) {
    return 'support';
  }
  if (codes.every((c) => /^[A-Z]{3,5}TUT\d+$/i.test(c))) {
    return 'support';
  }
  const combined = `${fullname} ${shortname} ${courseCategory}`;
  if (CODED_SUPPORT_HUB_RE.test(combined)) {
    return 'support';
  }
  if (SUPPORT_COURSE_KEYWORDS.some((kw) => courseCategory.toLowerCase().includes(kw) && kw.includes('hub'))) {
    return 'support';
  }
  return 'credit';
}

/**
 * True when a course with no explicit Moodle `endDate` belongs to a strictly prior academic year
 * past the October 1 (`Europe/London`) grace cutoff (protecting MSc dissertations & LSA through Sep).
 */
function isPastAcademicYearWithoutEndDate(
  academicYear: string | null,
  startDate: number | null,
  endDate: number | null,
  nowMs = Date.now()
): boolean {
  if (endDate !== null) return false;
  const courseStartYear =
    parseAcademicYearStart(academicYear) ??
    (startDate !== null ? academicStartYearOfCourseStart(startDate * 1000) : null);
  if (courseStartYear === null) return false;
  return courseStartYear < activeAcademicStartYearWithGrace(nowMs);
}

function mergeFallbackWithCached(
  fallback: DiscoveredCourse[],
  previousCatalog: DiscoveredCourse[] | undefined,
  nowMs = Date.now()
): DiscoveredCourse[] {
  const cachedById = new Map((previousCatalog ?? []).map((c) => [c.id, c]));
  return fallback.map((c) => {
    const prev = cachedById.get(c.id);
    if (prev) {
      const merged = {
        ...prev,
        fullname: c.fullname || prev.fullname,
        viewUrl: c.viewUrl || prev.viewUrl,
      };
      if (
        merged.isInProgress &&
        ((typeof merged.endDate === 'number' && merged.endDate > 0 && merged.endDate * 1000 < nowMs) ||
          isPastAcademicYearWithoutEndDate(merged.academicYear, merged.startDate ?? null, merged.endDate ?? null, nowMs))
      ) {
        return { ...merged, isInProgress: false };
      }
      return merged;
    }
    return isPastAcademicYearWithoutEndDate(c.academicYear, c.startDate ?? null, c.endDate ?? null, nowMs)
      ? { ...c, isInProgress: false }
      : c;
  });
}

/**
 * Clears stale `enabled: true` overrides on courses that just transitioned from active
 * (`isInProgress: true`) to ended (`isInProgress: false`) when a term or academic year finishes.
 * Courses that were ALREADY ended (`prev.isInProgress === false`) keep an explicit user `enabled: true`
 * opt-in so manually archived courses stay checked until unchecked.
 */
export function reconcileEndedCoursePreferences(
  previousCourses: readonly DiscoveredCourse[],
  nextCourses: readonly DiscoveredCourse[],
  currentPrefs: Record<number, CoursePreference>
): Record<number, CoursePreference> {
  if (!previousCourses.length || !nextCourses.length) return currentPrefs;
  const prevActiveIds = new Set(previousCourses.filter((c) => c.isInProgress).map((c) => c.id));
  if (prevActiveIds.size === 0) return currentPrefs;

  let changed = false;
  const nextPrefs: Record<number, CoursePreference> = { ...currentPrefs };
  for (const course of nextCourses) {
    if (!course.isInProgress && prevActiveIds.has(course.id)) {
      const existing = nextPrefs[course.id];
      if (existing?.enabled === true) {
        const { enabled: _dropEnabled, ...rest } = existing;
        nextPrefs[course.id] = rest;
        changed = true;
      }
    }
  }
  return changed ? nextPrefs : currentPrefs;
}

export function normalizeCourseRecord(
  raw: MoodleAjaxCourse,
  isInProgress: boolean,
  nowMs = Date.now(),
  fromHtmlFallback = false
): DiscoveredCourse {
  const combinedForCode = `${raw.shortname} ${raw.fullname}`;
  const codes = extractUclCourseCodes(combinedForCode);
  const primaryCode = codes[0] ?? `COURSE_${raw.id}`;
  // Prefer Portico-maintained `shortname` (e.g. `MODU0001_26-27`) over `fullname`, which often
  // keeps last year's year suffix right after annual rollover.
  const academicYear = extractAcademicYear(raw.shortname) ?? extractAcademicYear(raw.fullname);
  const term = extractCourseTerm(`${raw.fullname} ${raw.shortname}`);
  const cleanTitle = cleanCourseTitle(raw.fullname, codes[0] ?? '');
  const categoryType = classifyCourseCategory(
    raw.fullname,
    raw.shortname,
    raw.coursecategory ?? '',
    codes
  );
  const startDate = typeof raw.startdate === 'number' && raw.startdate > 0 ? raw.startdate : null;
  const endDate = typeof raw.enddate === 'number' && raw.enddate > 0 ? raw.enddate : null;
  const hasEndedByDate = endDate !== null && endDate * 1000 < nowMs;
  const effectiveInProgress =
    isInProgress &&
    !hasEndedByDate &&
    !isPastAcademicYearWithoutEndDate(academicYear, startDate, endDate, nowMs);

  return {
    id: raw.id,
    fullname: raw.fullname.trim(),
    shortname: raw.shortname.trim(),
    viewUrl: raw.viewurl || `${MOODLE_ORIGIN}/course/view.php?id=${raw.id}`,
    courseCategory: (raw.coursecategory ?? '').trim(),
    hidden: Boolean(raw.hidden),
    isInProgress: effectiveInProgress,
    codes,
    primaryCode,
    academicYear,
    cleanTitle,
    categoryType,
    term,
    startDate,
    endDate,
    ...(fromHtmlFallback ? { fromHtmlFallback: true } : {}),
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
export function parseCoursesFromHtml(html: string, nowMs = Date.now()): DiscoveredCourse[] {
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
        true,
        nowMs,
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
export function parseCoursesFromProfileHtml(html: string, nowMs = Date.now()): DiscoveredCourse[] {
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
        true,
        nowMs,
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
  signal?: AbortSignal,
  nowMs = Date.now()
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
    return parseCoursesFromProfileHtml(html, nowMs);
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
  options: { fetchImpl?: typeof fetch; previousCatalog?: DiscoveredCourse[]; nowMs?: number } = {}
): Promise<DiscoveredCourse[]> {
  const nowMs = options.nowMs ?? Date.now();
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
      .map((raw) =>
        normalizeCourseRecord(decodeAjaxCourse(raw), inProgressIds.has(raw.id) && !raw.hidden, nowMs, false)
      )
      .sort((a, b) => {
        if (a.isInProgress !== b.isInProgress) return a.isInProgress ? -1 : 1;
        if (a.categoryType !== b.categoryType) return a.categoryType === 'credit' ? -1 : 1;
        return a.primaryCode.localeCompare(b.primaryCode);
      });
  } catch (err) {
    if (err instanceof SyncAuthError || signal?.aborted) throw err;
    // On transient network/5xx errors when we already have a cached catalog, keep the cached catalog
    // intact instead of degrading to profile HTML (which lacks startDate/endDate/inprogress metadata).
    if (
      !(err instanceof MoodleAjaxBlockedError) &&
      err instanceof SyncNetworkError &&
      options.previousCatalog &&
      options.previousCatalog.length > 0
    ) {
      throw err;
    }
    const htmlCourses = parseCoursesFromHtml(coursesPageHtml, nowMs);
    if (htmlCourses.length > 0) {
      return mergeFallbackWithCached(htmlCourses, options.previousCatalog, nowMs);
    }
    const profileCourses = await fetchCoursesFromProfilePage(
      options.fetchImpl ?? ajax.getFetchImpl(),
      signal,
      nowMs
    );
    if (profileCourses.length > 0) {
      return mergeFallbackWithCached(profileCourses, options.previousCatalog, nowMs);
    }
    throw err;
  }
}
