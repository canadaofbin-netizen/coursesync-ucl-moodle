import {
  MOODLE_ORIGIN,
  PLUGINFILE_ALLOWLIST,
  PLUGINFILE_DENYLIST,
  resolveFetch,
} from '../shared/constants';
import type { DiscoveredItem, ParsedSection } from '../shared/types';
import {
  AllyCourseContext,
  extractAllyContextFromHtml,
  mergeAllyContexts,
} from './allyClient';
import { MoodleAjaxBlockedError, MoodleAjaxClient } from './moodleAjax';
import { RateLimiter } from './rateLimiter';
import {
  SyncAuthError,
  SyncNetworkError,
  createTimeoutController,
  inspectMoodleHtmlResponse,
  normalizeMoodleUrl,
  preflightMoodleSession,
} from './sessionDetector';
import type { TimeoutController } from './sessionDetector';
import { decodeHtmlEntities } from './courseDiscovery';

interface CourseFormatStateRaw {
  section?: Array<{
    id: number;
    number: number;
    title?: string;
    name?: string;
    sectionurl?: string;
    cmlist?: Array<number | string>;
    visible?: boolean;
  }>;
  cm?: Array<{
    id: number;
    name: string;
    module: string;
    url?: string;
    visible?: boolean;
    uservisible?: boolean;
    hascmrestrictions?: boolean;
    sectionnumber?: number;
    sectionid?: number;
  }>;
}

export interface ParsedCourseResult {
  courseId: number;
  sections: ParsedSection[];
  items: DiscoveredItem[];
  allyContext: AllyCourseContext;
  /** Non-fatal sub-page crawl errors (section/folder/assign/page/book) so syncEngine records them accurately. */
  subCrawlErrors?: Array<{ url: string; message: string }>;
  hadNetworkError?: boolean;
}

export interface ParseCourseOptions {
  courseId: number;
  includeAssignmentFeedback: boolean;
  ajax: MoodleAjaxClient;
  rateLimiter: RateLimiter;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/**
 * Checks whether a `pluginfile.php` URL is allowed by the strict component allowlist
 * and not excluded by the denylist (blocks avatars, banners, and peer submissions).
 */
export function isAllowedPluginfileUrl(url: string, includeFeedback: boolean): boolean {
  const lower = url.toLowerCase();
  if (!lower.includes('pluginfile.php')) return false;
  if (PLUGINFILE_DENYLIST.some((denied) => lower.includes(denied))) return false;
  if (lower.includes('/assignfeedback_file/') && !includeFeedback) return false;
  return PLUGINFILE_ALLOWLIST.some((allowed) => lower.includes(allowed));
}

export function withQueryParam(rawUrl: string, key: string, value: string): string {
  const url = new URL(rawUrl, MOODLE_ORIGIN);
  url.hash = '';
  url.searchParams.delete('forceview');
  url.searchParams.set(key, value);
  return url.toString();
}

export function extractModFolderSubpath(pluginfileUrl: string): {
  subfolderSegments: string[];
  filename: string;
} {
  try {
    const u = new URL(pluginfileUrl, MOODLE_ORIGIN);
    const m = u.pathname.match(/\/mod_folder\/content\/\d+\/(.+)$/i);
    if (!m) {
      const segs = u.pathname.split('/').filter(Boolean);
      return {
        subfolderSegments: [],
        filename: decodeURIComponent(segs[segs.length - 1] ?? ''),
      };
    }
    const parts = m[1]
      .split('/')
      .filter(Boolean)
      .map((p) => {
        try {
          return decodeURIComponent(p);
        } catch {
          return p;
        }
      });
    const filename = parts.pop() ?? '';
    return { subfolderSegments: parts, filename };
  } catch {
    return { subfolderSegments: [], filename: '' };
  }
}

export function extractResourceIdFromUrl(url: string): string | null {
  try {
    const u = new URL(url, MOODLE_ORIGIN);
    return u.searchParams.get('id');
  } catch {
    const m = url.match(/[?&]id=(\d+)/);
    return m?.[1] ?? null;
  }
}

function extractPluginfileFilenameHint(absUrl: string): string | null {
  try {
    const u = new URL(absUrl, MOODLE_ORIGIN);
    const lastSeg = u.pathname.split('/').filter(Boolean).pop() ?? '';
    if (!lastSeg) return null;
    try {
      return decodeURIComponent(lastSeg);
    } catch {
      return lastSeg;
    }
  } catch {
    return null;
  }
}

/**
 * Text of an element without Moodle's screen-reader `.accesshide` labels (` Folder`, ` File`), so a folder
 * really named `Nested Lab Folder` keeps its name while the accesshide type label is dropped.
 */
function visibleText(el: Element | null): string | null {
  if (!el) return null;
  const clone = el.cloneNode(true) as Element;
  clone.querySelectorAll('.accesshide').forEach((n) => n.remove());
  const text = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
  return text || null;
}

/**
 * Strips Moodle's cache-busting `$revision` integer from `/mod_folder|mod_page|mod_resource/content/<rev>/`
 * pluginfile paths so adding a new file to an existing Moodle Folder never mints new resourceKeys for old files.
 */
export function normalizePluginfileRevision(pathname: string): string {
  return pathname.replace(/\/(mod_folder|mod_page|mod_resource)\/content\/\d+\//i, '/$1/content/0/');
}

function stablePluginfileKey(url: string): string {
  try {
    const u = new URL(url, MOODLE_ORIGIN);
    u.search = '';
    u.hash = '';
    return `url:${normalizePluginfileRevision(u.pathname)}`;
  } catch {
    return `url:${normalizePluginfileRevision(url.split('?')[0])}`;
  }
}

/** Reads `resp.text()` while `timeout` is still armed, then releases it. */
async function readBodyWithTimeout(
  resp: Response,
  timeout: TimeoutController,
  signal?: AbortSignal
): Promise<string> {
  try {
    return await resp.text();
  } catch (err) {
    if (signal?.aborted) throw err;
    if (err instanceof SyncNetworkError) throw err;
    throw new SyncNetworkError(
      timeout.signal.aborted
        ? `Timed out reading Moodle page ${resp.url || ''}`.trim()
        : err instanceof Error
          ? err.message
          : String(err)
    );
  } finally {
    timeout.cleanup();
  }
}

async function fetchMoodleHtml(
  url: string,
  rateLimiter: RateLimiter,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  isContainerPage = false
): Promise<{ ok: true; html: string; finalUrl: string } | { ok: false; locked: boolean }> {
  return rateLimiter.schedule(async () => {
    // Each request's timeout stays armed until its body has been read (see `readBodyWithTimeout`).
    let activeTimeout: TimeoutController = createTimeoutController(signal);
    let resp: Response;
    try {
      resp = await fetchImpl(url, {
        method: 'GET',
        credentials: 'include',
        redirect: 'manual',
        signal: activeTimeout.signal,
      });
    } catch (err) {
      activeTimeout.cleanup();
      if (err instanceof SyncAuthError || signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        throw err;
      }
      throw new SyncNetworkError(err instanceof Error ? err.message : String(err));
    }

    // Disambiguate benign same-origin Moodle 3xx redirects (e.g. /mod/book, single-activity, /enrol) vs login expiry
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      activeTimeout.cleanup();
      await resp.body?.cancel().catch(() => {});
      const preflight = await preflightMoodleSession(fetchImpl, signal);
      if (preflight.status === 'NEEDS_LOGIN') {
        throw new SyncAuthError('needs_login', url, 'Moodle session expired during course crawl');
      }
      if (preflight.status === 'NEEDS_ACTION') {
        throw new SyncAuthError('needs_action', preflight.url, preflight.detail ?? 'Moodle requires an action');
      }
      if (preflight.status === 'NEEDS_VERIFICATION') {
        throw new SyncAuthError('needs_verification', preflight.url, preflight.detail ?? 'Verification required');
      }
      if (preflight.status !== 'OK') {
        throw new SyncNetworkError(preflight.detail ?? 'Transient error verifying Moodle redirect', preflight.httpStatus);
      }

      // Session is still valid; follow same-origin redirect once cleanly
      activeTimeout = createTimeoutController(signal);
      try {
        resp = await fetchImpl(url, {
          method: 'GET',
          credentials: 'include',
          redirect: 'follow',
          signal: activeTimeout.signal,
        });
      } catch (err) {
        activeTimeout.cleanup();
        if (
          err instanceof SyncAuthError ||
          err instanceof SyncNetworkError ||
          signal?.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          throw err;
        }
        throw new SyncNetworkError(
          err instanceof Error ? err.message : 'Network error following Moodle redirect'
        );
      }
      if ((resp.url || '').includes('/enrol/')) {
        activeTimeout.cleanup();
        await resp.body?.cancel().catch(() => {});
        return { ok: false, locked: true };
      }
    }

    const html = await readBodyWithTimeout(resp, activeTimeout, signal);
    const check = inspectMoodleHtmlResponse(resp, html, { isContainerPage });
    if (check.status === 'NEEDS_LOGIN') {
      throw new SyncAuthError('needs_login', check.url, check.detail ?? 'Login required');
    }
    if (check.status === 'NEEDS_ACTION') {
      throw new SyncAuthError('needs_action', check.url, check.detail ?? 'Moodle requires an action');
    }
    if (check.status === 'NEEDS_VERIFICATION') {
      throw new SyncAuthError('needs_verification', check.url, check.detail ?? 'Verification required');
    }
    if (check.status === 'OFFLINE_OR_NETWORK_ERROR') {
      throw new SyncNetworkError(check.detail ?? 'Moodle temporarily unavailable', check.httpStatus);
    }
    if (check.status === 'LOCKED_ACTIVITY') {
      return { ok: false, locked: true };
    }
    if (!resp.ok || check.status !== 'OK') {
      return { ok: false, locked: false };
    }
    return { ok: true, html, finalUrl: resp.url || url };
  }, signal);
}

/**
 * True for `/course/section.php?id=N` or `/course/view.php?id={courseId}&section=N` on the Moodle origin.
 * Compares the `id` query param exactly (so course 12 never matches `id=123`).
 */
export function isCourseSectionUrl(absUrl: string, courseId: number): boolean {
  let u: URL;
  try {
    u = new URL(absUrl, MOODLE_ORIGIN);
  } catch {
    return false;
  }
  if (u.origin !== MOODLE_ORIGIN) return false;
  const path = u.pathname.replace(/\/+$/, '');
  if (path === '/course/section.php') {
    return /^\d+$/.test(u.searchParams.get('id') ?? '');
  }
  if (path === '/course/view.php') {
    return u.searchParams.get('id') === String(courseId) && /^\d+$/.test(u.searchParams.get('section') ?? '');
  }
  return false;
}

/**
 * Extracts resources, folders, inline pluginfile links, and assignment/page/book links from a course or section DOM.
 */
export function extractLinksFromCourseHtml(
  html: string,
  courseId: number,
  defaultSection: { number: number; title: string },
  includeFeedback: boolean
): {
  sectionUrls: string[];
  renderedSectionNumbers: number[];
  folderPages: Array<{ url: string; name: string; sectionNumber: number; sectionTitle: string }>;
  assignPages: Array<{ url: string; name: string; sectionNumber: number; sectionTitle: string }>;
  pageBookPages: Array<{
    url: string;
    name: string;
    kind: 'page' | 'book';
    sectionNumber: number;
    sectionTitle: string;
  }>;
  items: DiscoveredItem[];
} {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  const sectionUrls = new Set<string>();
  const renderedSectionNumbers = new Set<number>();
  const folderPages: Array<{ url: string; name: string; sectionNumber: number; sectionTitle: string }> = [];
  const assignPages: Array<{ url: string; name: string; sectionNumber: number; sectionTitle: string }> = [];
  const pageBookPages: Array<{
    url: string;
    name: string;
    kind: 'page' | 'book';
    sectionNumber: number;
    sectionTitle: string;
  }> = [];
  const items: DiscoveredItem[] = [];
  const seenKeys = new Set<string>();

  const root = doc.querySelector('#region-main, .course-content') ?? doc.body ?? doc;

  // Track which sections already have their module activities rendered on this page (avoids redundant section.php crawls,
  // while ensuring multi-page summary stubs with only a summary image/link still get crawled in full)
  root
    .querySelectorAll('[data-number], li.section, div.course-section, section.section, [data-for="section"]')
    .forEach((secEl) => {
      const attrNum =
        secEl.getAttribute('data-number') ||
        secEl.getAttribute('id')?.match(/section-(\d+)/)?.[1];
      if (attrNum !== undefined && attrNum !== null && /^\d+$/.test(attrNum)) {
        if (secEl.classList.contains('section-summary')) return;
        const hasRenderedActivity =
          Boolean(secEl.querySelector('.activity, [data-for="cmitem"]')) ||
          Array.from(secEl.querySelectorAll('a[href*="/mod/"]')).some(
            (a) => !a.closest('.summary, .summarytext, [data-for="sectioninfo"]')
          );
        if (hasRenderedActivity) {
          renderedSectionNumbers.add(Number(attrNum));
        }
      }
    });

  // Discover distinct /course/section.php?id=... and /course/view.php?id=...&section=... links
  root.querySelectorAll('a[href]').forEach((a) => {
    const rawHref = a.getAttribute('href') ?? '';
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;
    let absUrl: string;
    try {
      absUrl = normalizeMoodleUrl(rawHref);
    } catch {
      return;
    }

    if (isCourseSectionUrl(absUrl, courseId)) {
      sectionUrls.add(absUrl);
    }
  });

  // Walk anchor elements with section context
  root.querySelectorAll('a[href]').forEach((a) => {
    const rawHref = a.getAttribute('href') ?? '';
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;
    if (rawHref.includes('download_folder.php')) return; // Ignore folder zip button

    let absUrl: string;
    try {
      absUrl = normalizeMoodleUrl(rawHref);
    } catch {
      return;
    }

    // Resolve enclosing section metadata (NEVER read data-sectionid which is Moodle's DB primary key!)
    const secEl = a.closest(
      '[data-sectionname], li.section, div.course-section, section.section, [data-for="section"]'
    );
    let secNum = defaultSection.number;
    let secTitle = defaultSection.title;
    if (secEl) {
      const attrNum =
        secEl.getAttribute('data-number') ||
        secEl.getAttribute('id')?.match(/section-(\d+)/)?.[1];
      if (attrNum !== undefined && attrNum !== null && /^\d+$/.test(attrNum)) {
        secNum = Number(attrNum);
      }
      const attrName = secEl.getAttribute('data-sectionname');
      const heading = secEl.querySelector('.sectionname, h3.sectionname, h2, h3');
      const candidateTitle = (attrName || visibleText(heading) || '').replace(/\s+/g, ' ').trim();
      if (candidateTitle) secTitle = candidateTitle;
    }

    const linkText = visibleText(a) ?? '';

    if (absUrl.includes('/mod/resource/view.php')) {
      const rid = extractResourceIdFromUrl(absUrl);
      if (!rid) return;
      const resourceKey = `rid:${rid}`;
      if (seenKeys.has(resourceKey)) return;
      seenKeys.add(resourceKey);

      items.push({
        resourceKey,
        rid,
        courseId,
        sectionNumber: secNum,
        sectionTitle: secTitle,
        kind: 'resource',
        activityName: linkText || `Resource ${rid}`,
        folderName: null,
        subfolderSegments: [],
        url: withQueryParam(absUrl, 'redirect', '1'),
        allyContentHash: a.closest('[data-ally-content-id]')?.getAttribute('data-ally-content-id') ?? null,
      });
    } else if (absUrl.includes('/mod/folder/view.php')) {
      folderPages.push({
        url: absUrl,
        name: linkText || 'Folder',
        sectionNumber: secNum,
        sectionTitle: secTitle,
      });
    } else if (absUrl.includes('/mod/assign/view.php') || absUrl.includes('/mod/coursework/view.php')) {
      assignPages.push({
        url: absUrl,
        name: linkText || 'Assignment',
        sectionNumber: secNum,
        sectionTitle: secTitle,
      });
    } else if (absUrl.includes('/mod/page/view.php')) {
      pageBookPages.push({
        url: absUrl,
        name: linkText || 'Page',
        kind: 'page',
        sectionNumber: secNum,
        sectionTitle: secTitle,
      });
    } else if (absUrl.includes('/mod/book/view.php')) {
      pageBookPages.push({
        url: absUrl,
        name: linkText || 'Book',
        kind: 'book',
        sectionNumber: secNum,
        sectionTitle: secTitle,
      });
    } else if (isAllowedPluginfileUrl(absUrl, includeFeedback)) {
      const resourceKey = stablePluginfileKey(absUrl);
      if (seenKeys.has(resourceKey)) return;
      seenKeys.add(resourceKey);

      const isFolder = absUrl.toLowerCase().includes('/mod_folder/content/');
      const { subfolderSegments, filename } = isFolder
        ? extractModFolderSubpath(absUrl)
        : { subfolderSegments: [], filename: '' };

      const folderEl = a.closest('.activity.folder, .modtype_folder');
      const inlineFolderName = visibleText(folderEl?.querySelector('.instancename, .activityname') ?? null);

      const urlFilenameHint = filename || extractPluginfileFilenameHint(absUrl);
      items.push({
        resourceKey,
        rid: null,
        courseId,
        sectionNumber: secNum,
        sectionTitle: secTitle,
        kind: isFolder ? 'folder_file' : 'inline_pluginfile',
        activityName: linkText || filename || 'File',
        folderName: inlineFolderName,
        subfolderSegments,
        url: withQueryParam(absUrl, 'forcedownload', '1'),
        filenameHint: urlFilenameHint,
        allyContentHash: a.closest('[data-ally-content-id]')?.getAttribute('data-ally-content-id') ?? null,
      });
    }
  });

  return {
    sectionUrls: Array.from(sectionUrls),
    renderedSectionNumbers: Array.from(renderedSectionNumbers),
    folderPages,
    assignPages,
    pageBookPages,
    items,
  };
}

/**
 * Parses `/mod/folder/view.php` HTML, preserving nested subfolder segments.
 */
export function parseFolderPageHtml(
  html: string,
  courseId: number,
  folderMeta: { name: string; sectionNumber: number; sectionTitle: string }
): DiscoveredItem[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const items: DiscoveredItem[] = [];
  const seen = new Set<string>();

  doc.querySelectorAll('a[href]').forEach((a) => {
    const rawHref = a.getAttribute('href') ?? '';
    if (!rawHref.includes('pluginfile.php') || !rawHref.toLowerCase().includes('/mod_folder/content/')) {
      return;
    }
    if (rawHref.includes('download_folder.php')) return;

    const absUrl = normalizeMoodleUrl(rawHref);
    const resourceKey = stablePluginfileKey(absUrl);
    if (seen.has(resourceKey)) return;
    seen.add(resourceKey);

    const { subfolderSegments, filename } = extractModFolderSubpath(absUrl);
    items.push({
      resourceKey,
      rid: null,
      courseId,
      sectionNumber: folderMeta.sectionNumber,
      sectionTitle: folderMeta.sectionTitle,
      kind: 'folder_file',
      activityName: visibleText(a) || filename,
      folderName: folderMeta.name,
      subfolderSegments,
      url: withQueryParam(absUrl, 'forcedownload', '1'),
      filenameHint: filename || extractPluginfileFilenameHint(absUrl),
      allyContentHash: a.closest('[data-ally-content-id]')?.getAttribute('data-ally-content-id') ?? null,
    });
  });

  return items;
}

/**
 * Parses `/mod/assign/view.php` HTML for intro attachments (default ON) and optional feedback files.
 */
export function parseAssignPageHtml(
  html: string,
  courseId: number,
  assignMeta: { name: string; sectionNumber: number; sectionTitle: string },
  includeFeedback: boolean
): DiscoveredItem[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const items: DiscoveredItem[] = [];
  const seen = new Set<string>();

  doc.querySelectorAll('a[href*="pluginfile.php"]').forEach((a) => {
    const rawHref = a.getAttribute('href') ?? '';
    const lower = rawHref.toLowerCase();
    const isIntro =
      lower.includes('/mod_assign/introattachment/') ||
      lower.includes('/mod_assign/intro/') ||
      (lower.includes('/mod_coursework/') && !lower.includes('/feedback'));
    const isFeedback =
      includeFeedback &&
      (lower.includes('/assignfeedback_file/feedback_files/') ||
        (lower.includes('/mod_coursework/') && lower.includes('/feedback')));
    if (!isIntro && !isFeedback) return;

    const absUrl = normalizeMoodleUrl(rawHref);
    const resourceKey = stablePluginfileKey(absUrl);
    if (seen.has(resourceKey)) return;
    seen.add(resourceKey);

    items.push({
      resourceKey,
      rid: null,
      courseId,
      sectionNumber: assignMeta.sectionNumber,
      sectionTitle: assignMeta.sectionTitle,
      kind: isFeedback ? 'assign_feedback' : 'assign_intro',
      activityName: `${assignMeta.name} - ${visibleText(a) ?? ''}`.trim(),
      folderName: assignMeta.name,
      subfolderSegments: [],
      url: withQueryParam(absUrl, 'forcedownload', '1'),
      filenameHint: extractPluginfileFilenameHint(absUrl),
      allyContentHash: a.closest('[data-ally-content-id]')?.getAttribute('data-ally-content-id') ?? null,
    });
  });

  return items;
}

/**
 * Parses `/mod/page/view.php` or `/mod/book/view.php` HTML for embedded allowlisted `pluginfile.php` links.
 */
export function parsePageOrBookHtml(
  html: string,
  courseId: number,
  meta: { name: string; kind: 'page' | 'book'; sectionNumber: number; sectionTitle: string }
): DiscoveredItem[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const root = doc.querySelector('#region-main') ?? doc.body ?? doc;
  const items: DiscoveredItem[] = [];
  const seen = new Set<string>();

  root.querySelectorAll('a[href*="pluginfile.php"]').forEach((a) => {
    const rawHref = a.getAttribute('href') ?? '';
    if (!isAllowedPluginfileUrl(rawHref, false)) return;
    const absUrl = normalizeMoodleUrl(rawHref);
    const resourceKey = stablePluginfileKey(absUrl);
    if (seen.has(resourceKey)) return;
    seen.add(resourceKey);

    items.push({
      resourceKey,
      rid: null,
      courseId,
      sectionNumber: meta.sectionNumber,
      sectionTitle: meta.sectionTitle,
      kind: meta.kind === 'book' ? 'book_pluginfile' : 'page_pluginfile',
      activityName: visibleText(a) || meta.name,
      folderName: meta.name,
      subfolderSegments: [],
      url: withQueryParam(absUrl, 'forcedownload', '1'),
      filenameHint: extractPluginfileFilenameHint(absUrl),
      allyContentHash:
        a.closest('[data-ally-content-id]')?.getAttribute('data-ally-content-id') ??
        a.getAttribute('data-ally-content-id') ??
        null,
    });
  });

  return items;
}

export function extractBookChapterUrls(html: string, currentUrl: string): string[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const urls = new Set<string>();
  const normCurrent = normalizeMoodleUrl(currentUrl);
  let currentBookId: string | null = null;
  try {
    currentBookId = new URL(normCurrent, MOODLE_ORIGIN).searchParams.get('id');
  } catch {
    currentBookId = null;
  }
  doc.querySelectorAll('a[href*="/mod/book/view.php"]').forEach((a) => {
    const href = a.getAttribute('href') ?? '';
    if (!href.includes('chapterid=')) return;
    try {
      const abs = normalizeMoodleUrl(href);
      const parsed = new URL(abs, MOODLE_ORIGIN);
      if (currentBookId && parsed.searchParams.get('id') !== currentBookId) return;
      if (abs !== normCurrent) urls.add(abs);
    } catch {
      // Ignore malformed link
    }
  });
  return Array.from(urls).slice(0, 30);
}

/**
 * Full authoritative multi-format UCL Moodle course crawler:
 * 1. Fetches `/course/view.php?id={cid}`
 * 2. Calls `core_courseformat_get_state` for authoritative sections & modules across
 *    Topics, Weekly, UCL Format, Grid, Tiles, and Collapsed Topics
 * 3. Crawls distinct `/course/section.php?id={sid}` / `&section={n}` pages (skipping already-rendered single-page sections)
 * 4. Expands `/mod/folder`, `/mod/assign`, `/mod/coursework`, `/mod/page`, `/mod/book` (all chapters)
 * 5. Merges per-page Blackboard Ally JWT & `ally_module_maps`
 */
export async function parseCourse(options: ParseCourseOptions): Promise<ParsedCourseResult> {
  const { courseId, includeAssignmentFeedback, ajax, rateLimiter, signal } = options;
  const fetchImpl = resolveFetch(options.fetchImpl);

  const courseUrl = `${MOODLE_ORIGIN}/course/view.php?id=${courseId}`;
  const mainPage = await fetchMoodleHtml(courseUrl, rateLimiter, fetchImpl, signal, true);
  if (!mainPage.ok) {
    throw new Error(`Unable to load course ${courseId} main page`);
  }

  let allyContext = extractAllyContextFromHtml(mainPage.html, courseId);
  const sectionsMap = new Map<number, ParsedSection>();
  const itemsMap = new Map<string, DiscoveredItem>();
  const folderQueue = new Map<string, { url: string; name: string; sectionNumber: number; sectionTitle: string }>();
  const assignQueue = new Map<string, { url: string; name: string; sectionNumber: number; sectionTitle: string }>();
  const pageBookQueue = new Map<
    string,
    { url: string; name: string; kind: 'page' | 'book'; sectionNumber: number; sectionTitle: string }
  >();
  const sectionUrlsToVisit = new Set<string>();
  const subCrawlErrors: Array<{ url: string; message: string }> = [];
  let hadNetworkError = false;

  const handleSubCrawlError = (err: unknown, url: string) => {
    if (err instanceof SyncAuthError || signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      throw err;
    }
    if (err instanceof SyncNetworkError) {
      hadNetworkError = true;
    }
    subCrawlErrors.push({
      url,
      message: err instanceof Error ? err.message : String(err),
    });
  };

  const registerItems = (list: DiscoveredItem[]) => {
    for (const it of list) {
      const secId = it.sectionId ?? sectionsMap.get(it.sectionNumber)?.id ?? null;
      const enriched = secId !== null && it.sectionId == null ? { ...it, sectionId: secId } : it;
      const existing = itemsMap.get(enriched.resourceKey);
      if (!existing) {
        itemsMap.set(enriched.resourceKey, enriched);
      } else {
        if (!existing.allyContentHash && enriched.allyContentHash) {
          // Enrich AJAX-discovered items with DOM `data-ally-content-id` attributes
          existing.allyContentHash = enriched.allyContentHash;
        }
        if (existing.sectionId == null && secId !== null) {
          existing.sectionId = secId;
        }
        // Backfill mod_folder container & nested subfolder hierarchy if first seen via a flat/inline link
        if (!existing.folderName && enriched.folderName) {
          existing.folderName = enriched.folderName;
        }
        if (existing.subfolderSegments.length === 0 && enriched.subfolderSegments.length > 0) {
          existing.subfolderSegments = enriched.subfolderSegments;
        }
        if (existing.kind === 'inline_pluginfile' && enriched.kind === 'folder_file') {
          existing.kind = 'folder_file';
        }
      }
    }
  };

  // Step 1: Authoritative Moodle 4.x state via core_courseformat_get_state
  try {
    const rawStateStrOrObj = await ajax.call<string | CourseFormatStateRaw>(
      'core_courseformat_get_state',
      { courseid: courseId },
      signal
    );
    const state: CourseFormatStateRaw =
      typeof rawStateStrOrObj === 'string'
        ? (JSON.parse(rawStateStrOrObj) as CourseFormatStateRaw)
        : rawStateStrOrObj;

    const sectionById = new Map<number, ParsedSection>();
    const cmById = new Map<number, NonNullable<CourseFormatStateRaw['cm']>[number]>();

    for (const cm of state?.cm ?? []) {
      cmById.set(Number(cm.id), cm);
    }

    for (const sec of state?.section ?? []) {
      if (sec.visible === false) continue;
      // AJAX strings are format_string() output (HTML-entity escaped); URLs may carry `&amp;`
      const secTitle = decodeHtmlEntities(sec.title || sec.name || `Section ${sec.number}`)
        .replace(/\s+/g, ' ')
        .trim();
      const secUrl = sec.sectionurl ? normalizeMoodleUrl(decodeHtmlEntities(sec.sectionurl)) : null;
      const parsedSec: ParsedSection = {
        id: Number(sec.id),
        number: Number(sec.number),
        title: secTitle,
        sectionUrl: secUrl,
      };
      sectionsMap.set(parsedSec.number, parsedSec);
      sectionById.set(parsedSec.id, parsedSec);
      if (secUrl && secUrl !== courseUrl) {
        sectionUrlsToVisit.add(secUrl);
      }

      for (const cmIdRaw of sec.cmlist ?? []) {
        const cm = cmById.get(Number(cmIdRaw));
        if (!cm || cm.visible === false || !cm.url) continue;
        const absUrl = normalizeMoodleUrl(decodeHtmlEntities(cm.url));
        const cmName = decodeHtmlEntities(cm.name ?? '').replace(/\s+/g, ' ').trim();
        const modName = (cm.module || '').toLowerCase();

        if (modName === 'resource' || absUrl.includes('/mod/resource/view.php')) {
          const rid = extractResourceIdFromUrl(absUrl);
          if (!rid) continue;
          const resourceKey = `rid:${rid}`;
          registerItems([
            {
              resourceKey,
              rid,
              courseId,
              sectionNumber: parsedSec.number,
              sectionTitle: parsedSec.title,
              kind: 'resource',
              activityName: cmName,
              folderName: null,
              subfolderSegments: [],
              url: withQueryParam(absUrl, 'redirect', '1'),
              allyContentHash: null,
              // Only treat as locked if Moodle explicitly marked `uservisible: false`; `hascmrestrictions: true` still allows eligible students!
              isLocked: cm.uservisible === false,
            },
          ]);
        } else if (cm.uservisible === false) {
          // Skip restricted/locked folder/assign/page/book containers before issuing wasted GETs
          continue;
        } else if (modName === 'folder' || absUrl.includes('/mod/folder/view.php')) {
          folderQueue.set(absUrl, {
            url: absUrl,
            name: cmName,
            sectionNumber: parsedSec.number,
            sectionTitle: parsedSec.title,
          });
        } else if (
          modName === 'assign' ||
          modName === 'coursework' ||
          absUrl.includes('/mod/assign/view.php') ||
          absUrl.includes('/mod/coursework/view.php')
        ) {
          assignQueue.set(absUrl, {
            url: absUrl,
            name: cmName,
            sectionNumber: parsedSec.number,
            sectionTitle: parsedSec.title,
          });
        } else if (modName === 'page' || absUrl.includes('/mod/page/view.php')) {
          pageBookQueue.set(absUrl, {
            url: absUrl,
            name: cmName,
            kind: 'page',
            sectionNumber: parsedSec.number,
            sectionTitle: parsedSec.title,
          });
        } else if (modName === 'book' || absUrl.includes('/mod/book/view.php')) {
          pageBookQueue.set(absUrl, {
            url: absUrl,
            name: cmName,
            kind: 'book',
            sectionNumber: parsedSec.number,
            sectionTitle: parsedSec.title,
          });
        }
      }
    }
  } catch (err) {
    if (err instanceof SyncAuthError || signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      throw err;
    }
    // Fallback gracefully to HTML parsing if core_courseformat_get_state unavailable or AJAX blocked
    if (!(err instanceof MoodleAjaxBlockedError)) {
      // Non-fatal: continue with HTML extraction
    }
  }

  // Step 2: Parse main course page HTML (captures inline pluginfile links, section links & GET-only fallback)
  const mainExtracted = extractLinksFromCourseHtml(
    mainPage.html,
    courseId,
    { number: 0, title: 'General' },
    includeAssignmentFeedback
  );
  for (const sUrl of mainExtracted.sectionUrls) {
    if (sUrl !== courseUrl) sectionUrlsToVisit.add(sUrl);
  }
  registerItems(mainExtracted.items);
  for (const f of mainExtracted.folderPages) {
    if (!folderQueue.has(f.url)) folderQueue.set(f.url, f);
  }
  for (const a of mainExtracted.assignPages) {
    if (!assignQueue.has(a.url)) assignQueue.set(a.url, a);
  }
  for (const p of mainExtracted.pageBookPages) {
    if (!pageBookQueue.has(p.url)) pageBookQueue.set(p.url, p);
  }

  // Step 3: Detect Tiles format lazy sections if section URLs are absent
  if (sectionUrlsToVisit.size === 0 && mainPage.html.includes('format_tiles') && !ajax.isAjaxBlocked()) {
    for (const sec of sectionsMap.values()) {
      if (sec.number === 0) continue;
      try {
        // format_tiles' `sectionid` arg is actually the section NUMBER: the plugin passes it to
        // course_output($course, true, $sectionid) -> modinfo->get_section_info($sectionnum), and its
        // own amd/src/course.js sends `sectionid: sectionNum`. Passing sec.number is correct.
        const tileRes = await ajax.call<{ html?: string }>(
          'format_tiles_get_single_section_page_html',
          { courseid: courseId, sectionid: sec.number, setjsusedsession: false },
          signal
        );
        if (tileRes?.html) {
          allyContext = mergeAllyContexts(
            allyContext,
            extractAllyContextFromHtml(tileRes.html, courseId)
          );
          const tileExtracted = extractLinksFromCourseHtml(
            tileRes.html,
            courseId,
            { number: sec.number, title: sec.title },
            includeAssignmentFeedback
          );
          registerItems(tileExtracted.items);
          for (const f of tileExtracted.folderPages) if (!folderQueue.has(f.url)) folderQueue.set(f.url, f);
          for (const a of tileExtracted.assignPages) if (!assignQueue.has(a.url)) assignQueue.set(a.url, a);
          for (const p of tileExtracted.pageBookPages) if (!pageBookQueue.has(p.url)) pageBookQueue.set(p.url, p);
        }
      } catch (err) {
        handleSubCrawlError(err, `${courseUrl}#tile-${sec.number}`);
      }
    }
  }

  // Step 4: Crawl distinct multi-page section URLs ONLY when not already rendered on the main page
  const renderedSections = new Set<number>(mainExtracted.renderedSectionNumbers);
  const visitedSectionNumbers = new Set<number>();
  const matchSectionForUrl = (sUrl: string): ParsedSection | undefined => {
    const direct = Array.from(sectionsMap.values()).find((s) => s.sectionUrl === sUrl);
    if (direct) return direct;
    try {
      const u = new URL(sUrl, MOODLE_ORIGIN);
      const path = u.pathname.replace(/\/+$/, '');
      if (path === '/course/section.php') {
        const sid = Number(u.searchParams.get('id'));
        if (Number.isInteger(sid) && sid > 0) {
          return Array.from(sectionsMap.values()).find((s) => s.id === sid);
        }
      }
      if (path === '/course/view.php' && u.searchParams.get('id') === String(courseId)) {
        const sNum = Number(u.searchParams.get('section'));
        if (Number.isInteger(sNum) && sNum >= 0) {
          return sectionsMap.get(sNum);
        }
      }
    } catch {
      // Fall back to undefined
    }
    return undefined;
  };

  for (const sUrl of sectionUrlsToVisit) {
    const matchedSec = matchSectionForUrl(sUrl);
    if (matchedSec) {
      if (renderedSections.has(matchedSec.number) || visitedSectionNumbers.has(matchedSec.number)) {
        continue;
      }
      visitedSectionNumbers.add(matchedSec.number);
    }
    try {
      const secPage = await fetchMoodleHtml(sUrl, rateLimiter, fetchImpl, signal, true);
      if (!secPage.ok) continue;

      allyContext = mergeAllyContexts(allyContext, extractAllyContextFromHtml(secPage.html, courseId));
      const secExtracted = extractLinksFromCourseHtml(
        secPage.html,
        courseId,
        matchedSec ? { number: matchedSec.number, title: matchedSec.title } : { number: 0, title: 'General' },
        includeAssignmentFeedback
      );
      registerItems(secExtracted.items);
      for (const f of secExtracted.folderPages) if (!folderQueue.has(f.url)) folderQueue.set(f.url, f);
      for (const a of secExtracted.assignPages) if (!assignQueue.has(a.url)) assignQueue.set(a.url, a);
      for (const p of secExtracted.pageBookPages) if (!pageBookQueue.has(p.url)) pageBookQueue.set(p.url, p);
    } catch (err) {
      handleSubCrawlError(err, sUrl);
    }
  }

  // Step 5: Expand /mod/folder pages (preserving nested subfolders & merging folder Ally maps)
  for (const folder of folderQueue.values()) {
    try {
      const fPage = await fetchMoodleHtml(folder.url, rateLimiter, fetchImpl, signal, false);
      if (!fPage.ok) continue;
      allyContext = mergeAllyContexts(allyContext, extractAllyContextFromHtml(fPage.html, courseId));
      registerItems(parseFolderPageHtml(fPage.html, courseId, folder));
    } catch (err) {
      handleSubCrawlError(err, folder.url);
    }
  }

  // Step 6: Inspect /mod/assign and /mod/coursework pages (intro attachments + optional feedback files)
  for (const assign of assignQueue.values()) {
    try {
      const aPage = await fetchMoodleHtml(assign.url, rateLimiter, fetchImpl, signal, false);
      if (!aPage.ok) continue;
      allyContext = mergeAllyContexts(allyContext, extractAllyContextFromHtml(aPage.html, courseId));
      registerItems(parseAssignPageHtml(aPage.html, courseId, assign, includeAssignmentFeedback));
    } catch (err) {
      handleSubCrawlError(err, assign.url);
    }
  }

  // Step 7: Inspect /mod/page and /mod/book (including multi-chapter TOC) for embedded allowlisted pluginfile attachments
  for (const pb of pageBookQueue.values()) {
    try {
      const pPage = await fetchMoodleHtml(pb.url, rateLimiter, fetchImpl, signal, false);
      if (!pPage.ok) continue;
      allyContext = mergeAllyContexts(allyContext, extractAllyContextFromHtml(pPage.html, courseId));
      registerItems(parsePageOrBookHtml(pPage.html, courseId, pb));
      if (pb.kind === 'book') {
        const chapterUrls = extractBookChapterUrls(pPage.html, pPage.finalUrl);
        for (const chUrl of chapterUrls) {
          try {
            const chPage = await fetchMoodleHtml(chUrl, rateLimiter, fetchImpl, signal, false);
            if (!chPage.ok) continue;
            allyContext = mergeAllyContexts(allyContext, extractAllyContextFromHtml(chPage.html, courseId));
            registerItems(parsePageOrBookHtml(chPage.html, courseId, pb));
          } catch (chErr) {
            handleSubCrawlError(chErr, chUrl);
          }
        }
      }
    } catch (err) {
      handleSubCrawlError(err, pb.url);
    }
  }

  // Ensure every item's section appears in sectionsMap
  for (const it of itemsMap.values()) {
    if (!sectionsMap.has(it.sectionNumber)) {
      sectionsMap.set(it.sectionNumber, {
        id: it.sectionNumber,
        number: it.sectionNumber,
        title: it.sectionTitle,
        sectionUrl: null,
      });
    }
  }

  return {
    courseId,
    sections: Array.from(sectionsMap.values()).sort((a, b) => a.number - b.number),
    items: Array.from(itemsMap.values()),
    allyContext,
    ...(subCrawlErrors.length > 0 ? { subCrawlErrors } : {}),
    ...(hadNetworkError ? { hadNetworkError } : {}),
  };
}
