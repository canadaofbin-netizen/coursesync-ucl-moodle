import {
  MOODLE_ORIGIN,
  PLUGINFILE_ALLOWLIST,
  PLUGINFILE_DENYLIST,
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
  inspectMoodleHtmlResponse,
  normalizeMoodleUrl,
} from './sessionDetector';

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

function stablePluginfileKey(url: string): string {
  try {
    const u = new URL(url, MOODLE_ORIGIN);
    u.search = '';
    u.hash = '';
    return `url:${u.pathname}`;
  } catch {
    return `url:${url.split('?')[0]}`;
  }
}

async function fetchMoodleHtml(
  url: string,
  rateLimiter: RateLimiter,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<{ ok: true; html: string; finalUrl: string } | { ok: false; locked: boolean }> {
  return rateLimiter.schedule(async () => {
    const resp = await fetchImpl(url, {
      method: 'GET',
      credentials: 'include',
      redirect: 'manual',
      signal,
    });

    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      throw new SyncAuthError('needs_login', url, 'Moodle session expired during course crawl');
    }

    const html = await resp.text();
    const check = inspectMoodleHtmlResponse(resp, html);
    if (check.status === 'NEEDS_LOGIN') {
      throw new SyncAuthError('needs_login', check.url, check.detail ?? 'Login required');
    }
    if (check.status === 'NEEDS_VERIFICATION') {
      throw new SyncAuthError('needs_verification', check.url, check.detail ?? 'Verification required');
    }
    if (check.status === 'LOCKED_ACTIVITY') {
      return { ok: false, locked: true };
    }
    if (!resp.ok) {
      return { ok: false, locked: false };
    }
    return { ok: true, html, finalUrl: resp.url || url };
  }, signal);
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

    if (
      absUrl.includes('/course/section.php?id=') ||
      (absUrl.includes(`/course/view.php?id=${courseId}`) && absUrl.includes('section='))
    ) {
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

    // Resolve enclosing section metadata
    const secEl = a.closest(
      '[data-sectionname], li.section, div.course-section, section.section, [data-for="section"]'
    );
    let secNum = defaultSection.number;
    let secTitle = defaultSection.title;
    if (secEl) {
      const attrNum =
        secEl.getAttribute('data-sectionid') ||
        secEl.getAttribute('data-number') ||
        secEl.getAttribute('id')?.match(/section-(\d+)/)?.[1];
      if (attrNum !== undefined && attrNum !== null && /^\d+$/.test(attrNum)) {
        secNum = Number(attrNum);
      }
      const attrName = secEl.getAttribute('data-sectionname');
      const heading = secEl.querySelector('.sectionname, h3.sectionname, h2, h3');
      const candidateTitle = (attrName || heading?.textContent || '').replace(/\s+/g, ' ').trim();
      if (candidateTitle) secTitle = candidateTitle;
    }

    const linkText = (a.textContent ?? '').replace(/\s+/g, ' ').trim();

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
    } else if (absUrl.includes('/mod/assign/view.php')) {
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
      const inlineFolderName =
        folderEl?.querySelector('.instancename, .activityname')?.textContent?.replace(/\s+/g, ' ').trim() ??
        null;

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
        allyContentHash: a.closest('[data-ally-content-id]')?.getAttribute('data-ally-content-id') ?? null,
      });
    }
  });

  return {
    sectionUrls: Array.from(sectionUrls),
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
      activityName: (a.textContent ?? '').replace(/\s+/g, ' ').trim() || filename,
      folderName: folderMeta.name,
      subfolderSegments,
      url: withQueryParam(absUrl, 'forcedownload', '1'),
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
    const isIntro = lower.includes('/mod_assign/introattachment/');
    const isFeedback = includeFeedback && lower.includes('/assignfeedback_file/feedback_files/');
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
      activityName: `${assignMeta.name} - ${(a.textContent ?? '').replace(/\s+/g, ' ').trim()}`.trim(),
      folderName: assignMeta.name,
      subfolderSegments: [],
      url: withQueryParam(absUrl, 'forcedownload', '1'),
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
      activityName: (a.textContent ?? '').replace(/\s+/g, ' ').trim() || meta.name,
      folderName: meta.name,
      subfolderSegments: [],
      url: withQueryParam(absUrl, 'forcedownload', '1'),
      allyContentHash: null,
    });
  });

  return items;
}

/**
 * Full authoritative multi-format UCL Moodle course crawler:
 * 1. Fetches `/course/view.php?id={cid}`
 * 2. Calls `core_courseformat_get_state` for authoritative sections & modules across
 *    Topics, Weekly, UCL Format, Grid, Tiles, and Collapsed Topics
 * 3. Crawls distinct `/course/section.php?id={sid}` / `&section={n}` pages (and Tiles AJAX if needed)
 * 4. Expands `/mod/folder`, `/mod/assign`, `/mod/page`, `/mod/book`
 * 5. Merges per-page Blackboard Ally JWT & `ally_module_maps`
 */
export async function parseCourse(options: ParseCourseOptions): Promise<ParsedCourseResult> {
  const { courseId, includeAssignmentFeedback, ajax, rateLimiter, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;

  const courseUrl = `${MOODLE_ORIGIN}/course/view.php?id=${courseId}`;
  const mainPage = await fetchMoodleHtml(courseUrl, rateLimiter, fetchImpl, signal);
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

  const registerItems = (list: DiscoveredItem[]) => {
    for (const it of list) {
      if (!itemsMap.has(it.resourceKey)) {
        itemsMap.set(it.resourceKey, it);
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
      const secTitle = (sec.title || sec.name || `Section ${sec.number}`).replace(/\s+/g, ' ').trim();
      const secUrl = sec.sectionurl ? normalizeMoodleUrl(sec.sectionurl) : null;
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
        const absUrl = normalizeMoodleUrl(cm.url);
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
              activityName: cm.name.trim(),
              folderName: null,
              subfolderSegments: [],
              url: withQueryParam(absUrl, 'redirect', '1'),
              allyContentHash: null,
              isLocked: Boolean(cm.hascmrestrictions),
            },
          ]);
        } else if (modName === 'folder' || absUrl.includes('/mod/folder/view.php')) {
          folderQueue.set(absUrl, {
            url: absUrl,
            name: cm.name.trim(),
            sectionNumber: parsedSec.number,
            sectionTitle: parsedSec.title,
          });
        } else if (modName === 'assign' || absUrl.includes('/mod/assign/view.php')) {
          assignQueue.set(absUrl, {
            url: absUrl,
            name: cm.name.trim(),
            sectionNumber: parsedSec.number,
            sectionTitle: parsedSec.title,
          });
        } else if (modName === 'page' || absUrl.includes('/mod/page/view.php')) {
          pageBookQueue.set(absUrl, {
            url: absUrl,
            name: cm.name.trim(),
            kind: 'page',
            sectionNumber: parsedSec.number,
            sectionTitle: parsedSec.title,
          });
        } else if (modName === 'book' || absUrl.includes('/mod/book/view.php')) {
          pageBookQueue.set(absUrl, {
            url: absUrl,
            name: cm.name.trim(),
            kind: 'book',
            sectionNumber: parsedSec.number,
            sectionTitle: parsedSec.title,
          });
        }
      }
    }
  } catch (err) {
    if (err instanceof SyncAuthError) throw err;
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
        if (err instanceof SyncAuthError) throw err;
      }
    }
  }

  // Step 4: Crawl distinct multi-page section URLs (/course/section.php?id=... & /course/view.php?id=...&section=...)
  for (const sUrl of sectionUrlsToVisit) {
    const matchedSec = Array.from(sectionsMap.values()).find((s) => s.sectionUrl === sUrl);
    const secPage = await fetchMoodleHtml(sUrl, rateLimiter, fetchImpl, signal);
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
  }

  // Step 5: Expand /mod/folder pages (preserving nested subfolders & merging folder Ally maps)
  for (const folder of folderQueue.values()) {
    const fPage = await fetchMoodleHtml(folder.url, rateLimiter, fetchImpl, signal);
    if (!fPage.ok) continue;
    allyContext = mergeAllyContexts(allyContext, extractAllyContextFromHtml(fPage.html, courseId));
    registerItems(parseFolderPageHtml(fPage.html, courseId, folder));
  }

  // Step 6: Inspect /mod/assign pages (intro attachments + optional feedback files)
  for (const assign of assignQueue.values()) {
    const aPage = await fetchMoodleHtml(assign.url, rateLimiter, fetchImpl, signal);
    if (!aPage.ok) continue;
    allyContext = mergeAllyContexts(allyContext, extractAllyContextFromHtml(aPage.html, courseId));
    registerItems(parseAssignPageHtml(aPage.html, courseId, assign, includeAssignmentFeedback));
  }

  // Step 7: Inspect /mod/page and /mod/book pages for embedded allowlisted pluginfile attachments
  for (const pb of pageBookQueue.values()) {
    const pPage = await fetchMoodleHtml(pb.url, rateLimiter, fetchImpl, signal);
    if (!pPage.ok) continue;
    registerItems(parsePageOrBookHtml(pPage.html, courseId, pb));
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
  };
}
