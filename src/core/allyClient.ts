import {
  ALLY_CONVERTIBLE_EXTENSIONS,
  ALLY_MAX_FILE_BYTES,
  ALLY_MAX_POLL_MS,
  DEFAULT_ALLY_BASE_URL,
  DEFAULT_ALLY_CLIENT_ID,
  FETCH_TIMEOUT_MS,
  MOODLE_ORIGIN,
  resolveFetch,
} from '../shared/constants';
import type { AllyPdfStatus } from '../shared/types';
import { computeBackoffMs, parseRetryAfterMs, sleep } from './rateLimiter';
import {
  SyncAuthError,
  SyncNetworkError,
  createTimeoutController,
  inspectMoodleHtmlResponse,
  preflightMoodleSession,
} from './sessionDetector';

export interface AllyCourseContext {
  courseId: number;
  baseUrl: string;
  clientId: string;
  jwt: string | null;
  fileResources: Record<string, string>; // rid -> contentHash
  folderFiles: Record<string, string>; // pathname/fileId -> contentHash
  assignmentFiles: Record<string, string>; // key -> contentHash
  domContentHashes: Record<string, string>; // fallback key -> contentHash
}

const JWT_THREE_SEGMENT_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Extracts a balanced `{ ... }` JSON literal starting at `openBraceIdx` in `source`,
 * respecting string literals and escape sequences.
 */
function extractBalancedJsonObject(source: string, openBraceIdx: number): string | null {
  let depth = 0;
  let inString = false;
  let quoteChar = '';
  let escaped = false;

  for (let i = openBraceIdx; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quoteChar) {
        inString = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      quoteChar = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(openBraceIdx, i + 1);
      }
    }
  }
  return null;
}

const ALLY_BASE_URL_RE = /^https:\/\/[a-z0-9.-]+\.ally\.ac\/?$/i;
const CLIENT_ID_KEYS = new Set(['clientid', 'client_id']);

function unescapeJsonSlashes(value: string): string {
  return value.replace(/\\\//g, '/');
}

/**
 * Parses the `amd.init(...)` argument list of filter_ally/main.
 * clientId precedence: a named `clientId` / `client_id` key anywhere in the args, then the
 * argument immediately after the Ally base URL (positional `init(jwt, baseUrl, clientId)` form).
 * Free-floating digits elsewhere (course ids, JWT fragments) are never used.
 */
function extractAllyInitArgs(argStr: string): {
  jwt: string | null;
  baseUrl: string | null;
  clientId: string | null;
} {
  const out: { jwt: string | null; baseUrl: string | null; clientId: string | null } = {
    jwt: null,
    baseUrl: null,
    clientId: null,
  };

  let args: unknown[] | null = null;
  try {
    // JSON.parse also un-escapes `\/` inside strings
    const parsed = JSON.parse(`[${argStr}]`) as unknown;
    if (Array.isArray(parsed)) args = parsed;
  } catch {
    args = null;
  }

  if (args) {
    let namedClientId: string | null = null;
    const visit = (val: unknown, depth: number): void => {
      if (depth > 4) return;
      if (typeof val === 'string') {
        if (!out.jwt && JWT_THREE_SEGMENT_RE.test(val)) out.jwt = val;
        else if (!out.baseUrl && ALLY_BASE_URL_RE.test(val)) out.baseUrl = val.replace(/\/+$/, '');
        return;
      }
      if (Array.isArray(val)) {
        for (const v of val) visit(v, depth + 1);
        return;
      }
      if (val && typeof val === 'object') {
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          if (!namedClientId && CLIENT_ID_KEYS.has(k.toLowerCase()) && /^\d+$/.test(String(v))) {
            namedClientId = String(v);
          } else {
            visit(v, depth + 1);
          }
        }
      }
    };
    for (const arg of args) visit(arg, 0);

    let positionalClientId: string | null = null;
    const baseIdx = args.findIndex((arg) => typeof arg === 'string' && ALLY_BASE_URL_RE.test(arg));
    if (baseIdx !== -1 && baseIdx + 1 < args.length) {
      const next = args[baseIdx + 1];
      if ((typeof next === 'number' && Number.isInteger(next)) || (typeof next === 'string' && /^\d+$/.test(next))) {
        positionalClientId = String(next);
      }
    }
    out.clientId = namedClientId ?? positionalClientId;
    return out;
  }

  // Not valid JSON (e.g. single-quoted JS literals): regex over the un-escaped argument text.
  const text = unescapeJsonSlashes(argStr);
  for (const m of text.matchAll(/["']([^"']+)["']/g)) {
    const val = m[1];
    if (!out.jwt && JWT_THREE_SEGMENT_RE.test(val)) out.jwt = val;
    else if (!out.baseUrl && ALLY_BASE_URL_RE.test(val)) out.baseUrl = val.replace(/\/+$/, '');
  }
  const named = text.match(/["']?client_?id["']?\s*:\s*["']?(\d+)["']?/i);
  if (named) {
    out.clientId = named[1];
  } else {
    const positional = text.match(/["']https:\/\/[a-z0-9.-]+\.ally\.ac\/?["']\s*,\s*["']?(\d+)["']?\s*(?:,|$)/i);
    if (positional) out.clientId = positional[1];
  }
  return out;
}

/**
 * Extracts Blackboard Ally JWT anchored specifically to `filter_ally/main`,
 * plus dynamic Ally baseUrl/clientId and multi-section `ally_module_maps`.
 */
export function extractAllyContextFromHtml(html: string, courseId: number): AllyCourseContext {
  const ctx: AllyCourseContext = {
    courseId,
    baseUrl: DEFAULT_ALLY_BASE_URL,
    clientId: DEFAULT_ALLY_CLIENT_ID,
    jwt: null,
    fileResources: {},
    folderFiles: {},
    assignmentFiles: {},
    domContentHashes: {},
  };

  // 1. Anchored extraction from the filter_ally/main amd.init(...) argument list.
  // Moodle's js_call_amd() JSON-encodes args, so URLs arrive as `https:\/\/prod-...ally.ac`.
  const allyBlockRe = /filter_ally\/main[\s\S]{0,1200}?amd\.init\(([\s\S]{0,800}?)\)/;
  const allyBlock = html.match(allyBlockRe);
  let foundBaseUrlInMain = false;
  if (allyBlock) {
    const fromArgs = extractAllyInitArgs(allyBlock[1]);
    if (fromArgs.jwt) ctx.jwt = fromArgs.jwt;
    if (fromArgs.baseUrl) {
      ctx.baseUrl = fromArgs.baseUrl;
      foundBaseUrlInMain = true;
    }
    if (fromArgs.clientId) ctx.clientId = fromArgs.clientId;
  }

  // Secondary anchored fallback: standalone amd.init("eyJ...") when filter_ally is present on page
  if (!ctx.jwt && html.includes('ally_module_maps')) {
    const allInits = html.matchAll(/amd\.init\(\s*["'](eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)["']/g);
    for (const m of allInits) {
      if (JWT_THREE_SEGMENT_RE.test(m[1])) {
        ctx.jwt = m[1];
        break;
      }
    }
  }

  // Dynamic Ally base URL fallback ONLY if not already extracted from filter_ally/main
  if (!foundBaseUrlInMain) {
    const allyProdUrl = html.match(/https:(?:\\?\/){2}prod-[a-z0-9.-]+\.ally\.ac/i);
    if (allyProdUrl) {
      ctx.baseUrl = unescapeJsonSlashes(allyProdUrl[0]).replace(/\/+$/, '');
    }
  }

  // 2. Brace-balanced `ally_module_maps` extraction
  const mapAnchorRe = /(?:var|let|const|window\.)\s*ally_module_maps\s*=\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = mapAnchorRe.exec(html)) !== null) {
    const braceIdx = m.index + m[0].length - 1;
    const rawJson = extractBalancedJsonObject(html, braceIdx);
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson) as Record<string, Record<string, unknown>>;
      const extractHash = (val: unknown): string | null => {
        if (typeof val === 'string') return val;
        if (val && typeof val === 'object' && typeof (val as { content?: unknown }).content === 'string') {
          return (val as { content: string }).content;
        }
        return null;
      };

      for (const [k, v] of Object.entries(parsed.file_resources ?? {})) {
        const h = extractHash(v);
        if (h) ctx.fileResources[String(k)] = h;
      }
      for (const [k, v] of Object.entries(parsed.folder_files ?? {})) {
        const h = extractHash(v);
        if (h) ctx.folderFiles[String(k)] = h;
      }
      for (const [k, v] of Object.entries(parsed.assignment_files ?? {})) {
        const h = extractHash(v);
        if (h) ctx.assignmentFiles[String(k)] = h;
      }
      // Capture additional Moodle module maps (page_files, book_files, label_files, section_files, etc.)
      for (const [groupName, groupMap] of Object.entries(parsed)) {
        if (
          groupName === 'file_resources' ||
          groupName === 'folder_files' ||
          groupName === 'assignment_files' ||
          !groupMap ||
          typeof groupMap !== 'object'
        ) {
          continue;
        }
        for (const [k, v] of Object.entries(groupMap)) {
          const h = extractHash(v);
          if (!h) continue;
          // Non-resource module maps (`page_files`, `book_files`, `label_files`, `section_files`)
          // belong in `folderFiles` (content/pathname lookup for `rid === null` pluginfile items),
          // even when Moodle keys them by numeric Moodle file entry ID, so they never collide with
          // `fileResources` (`mod_resource` cmid keys) or get skipped when `item.rid === null`.
          if (!ctx.folderFiles[String(k)]) {
            ctx.folderFiles[String(k)] = h;
          }
        }
      }
    } catch {
      // Malformed JSON fragment; ignore safely
    }
  }

  return ctx;
}

/**
 * Merges Ally context `b` into `a`. By default a missing JWT in `b` keeps `a.jwt` (sub-pages often
 * lack the filter_ally block). Pass `{ isRefresh: true }` when `b` comes from a JWT refresh so the
 * refreshed value always wins, even `null`; otherwise an expired JWT would survive a failed refresh.
 */
export function mergeAllyContexts(
  a: AllyCourseContext,
  b: AllyCourseContext,
  options: { isRefresh?: boolean } = {}
): AllyCourseContext {
  return {
    courseId: a.courseId,
    baseUrl: b.baseUrl !== DEFAULT_ALLY_BASE_URL ? b.baseUrl : a.baseUrl,
    clientId: b.clientId !== DEFAULT_ALLY_CLIENT_ID ? b.clientId : a.clientId,
    jwt: options.isRefresh ? b.jwt : (b.jwt ?? a.jwt),
    fileResources: { ...a.fileResources, ...b.fileResources },
    folderFiles: { ...a.folderFiles, ...b.folderFiles },
    assignmentFiles: { ...a.assignmentFiles, ...b.assignmentFiles },
    domContentHashes: { ...a.domContentHashes, ...b.domContentHashes },
  };
}

/**
 * Decodes JWT `exp` claim locally (seconds since epoch) without verifying signature.
 */
export function decodeJwtExp(jwt: string | null): number | null {
  if (!jwt || !JWT_THREE_SEGMENT_RE.test(jwt)) return null;
  try {
    const parts = jwt.split('.');
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const decoded = atob(padded);
    const payload = JSON.parse(decoded) as { exp?: number };
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

export function isJwtExpiringSoon(jwt: string | null, bufferSeconds = 120, nowMs = Date.now()): boolean {
  if (!jwt) return true;
  const exp = decodeJwtExp(jwt);
  if (exp === null) return false; // Non-expiring or opaque JWT
  return exp * 1000 - nowMs < bufferSeconds * 1000;
}

export function isAllyConvertibleExtension(extWithDot: string): boolean {
  return ALLY_CONVERTIBLE_EXTENSIONS.has(extWithDot.toLowerCase());
}

/**
 * Normalizes a filename stem for 2-Phase Native-PDF deduplication.
 * Trims trailing spaces before extension, collapses punctuation/whitespace, and strips ONLY
 * strictly equivalent `_slides` / `_pdf` markers — NEVER treating `_notes`, `_handout`,
 * `_study_guide`, or `_answers` as replacing a slide deck.
 */
export function normalizeStemForNativePdfMatch(filename: string): string {
  const dot = filename.lastIndexOf('.');
  const base = (dot > 0 ? filename.slice(0, dot) : filename).trim().toLowerCase();
  const stem = base
    .replace(/[\s_-]+(slides?|pdf)$/iu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  // A stem with no letters at all (`1`, `2024`) carries no identity: `강의1` vs `과제1` must never pair.
  return /\p{L}/u.test(stem) ? stem : '';
}

export function hasMatchingNativePdf(officeFilename: string, sectionNativePdfFilenames: string[]): boolean {
  const targetStem = normalizeStemForNativePdfMatch(officeFilename);
  if (!targetStem) return false;
  return sectionNativePdfFilenames.some((pdfName) => {
    const lower = pdfName.toLowerCase();
    // Explicitly exclude companion documents that are NOT slide deck exports
    if (/(notes|handout|study[\s_-]?guide|answers?|solutions?|rubric|questions?)\.pdf$/i.test(lower)) {
      return false;
    }
    return normalizeStemForNativePdfMatch(pdfName) === targetStem;
  });
}

/** One side of a PDF-unification pair check (Moodle file name + activity link text + container). */
export interface SameContentFile {
  /** Name Moodle served, including extension. */
  filename: string;
  activityName: string;
  /** Moodle folder / assignment container (null = directly in the section). */
  folderName: string | null;
  /** Activity-name matching is only trusted between two plain `/mod/resource` items when provided. */
  kind?: string;
  /** Moodle sub-folder path inside `folderName` (from `DiscoveredItem.subfolderSegments`). */
  subfolderPath?: string | null;
}

/** PDFs that are companions to a deck rather than an export of it (never treated as the same content). */
const COMPANION_PDF_WORDS_RE =
  /\b(notes?|handouts?|study\s?guides?|answers?|solutions?|rubrics?|questions?|worksheets?|transcripts?)\b/i;

function companionWordsText(text: string): string {
  return text.replace(/[_.+\-]+/g, ' ');
}

/** Moodle activity name without format labels (`(PDF)`, `(PowerPoint)`, `pptx version`, `slides`) or accesshide ` File`. */
export function normalizeActivityNameForPdfMatch(name: string): string {
  let t = name.replace(/\s+/g, ' ').trim();
  t = t.replace(/\s+(?:File|URL|Folder|Page)$/, '');
  t = t.toLowerCase();
  t = t.replace(/\.(?:pdf|pptx?|pptm|ppsx?|docx?|docm)$/, '');
  const FORMAT = '(?:pdf|pptx?|pptm|ppsx?|docx?|docm|powerpoint|word|keynote)';
  t = t.replace(new RegExp(`[([]\\s*${FORMAT}(?:\\s+(?:version|format|file|slides?))?\\s*[)\\]]`, 'g'), ' ');
  t = t.replace(new RegExp(`\\b${FORMAT}\\s+(?:version|format|file)\\b`, 'g'), ' ');
  t = t.replace(new RegExp(`\\b(?:as|in)\\s+${FORMAT}\\b`, 'g'), ' ');
  t = t.replace(new RegExp(`\\b${FORMAT}\\b`, 'g'), ' ');
  t = t.replace(/\b(?:slides?|slide\s+deck)\b/g, ' ');
  return t.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * True when an Office file and a lecturer PDF in the SAME Moodle section are the same document, so only
 * the PDF needs to be kept. Conservative by design: a missed duplicate is better than a lost document.
 * - Both must sit in the same container (`folderName`, null == null).
 * - PDFs named like companion material (notes, handout, solutions, questions, ...) never match.
 * - Match on normalized filename stems, or on normalized activity names (plain resources only).
 */
function companionWordSet(text: string): Set<string> {
  const out = new Set<string>();
  const re = new RegExp(COMPANION_PDF_WORDS_RE.source, 'gi');
  for (const m of companionWordsText(text).matchAll(re)) {
    out.add(m[1].toLowerCase().replace(/\s+/g, '').replace(/s$/, ''));
  }
  return out;
}

function companionWordsOf(file: SameContentFile): Set<string> {
  return new Set([
    ...companionWordSet(file.filename.replace(/\.[^.]+$/, '')),
    ...companionWordSet(file.activityName ?? ''),
  ]);
}

/**
 * True when either side carries a companion word (notes, handout, solutions, ...) the other side does not
 * share: `Lecture 3.pptx` vs `Lecture 3 Notes.pdf` (or `Lecture 3 Notes.docx` vs `Lecture 3.pdf`) are
 * different documents, while `Lecture 3 Notes.docx` vs `Lecture 3 Notes.pdf` are the same one.
 */
function hasUnsharedCompanionWord(office: SameContentFile, pdf: SameContentFile): boolean {
  const a = companionWordsOf(office);
  const b = companionWordsOf(pdf);
  if (a.size !== b.size) return true;
  for (const w of a) if (!b.has(w)) return true;
  return false;
}

export function isSameContentPair(office: SameContentFile, pdf: SameContentFile): boolean {
  if ((office.folderName ?? null) !== (pdf.folderName ?? null)) return false;
  if ((office.subfolderPath ?? '') !== (pdf.subfolderPath ?? '')) return false;
  if (!/\.pdf$/i.test(pdf.filename)) return false;
  if (hasUnsharedCompanionWord(office, pdf)) return false;

  const officeStem = normalizeStemForNativePdfMatch(office.filename);
  if (officeStem && officeStem === normalizeStemForNativePdfMatch(pdf.filename)) return true;

  const bothResources =
    (office.kind === undefined || office.kind === 'resource') && (pdf.kind === undefined || pdf.kind === 'resource');
  if (!bothResources) return false;
  const a = normalizeActivityNameForPdfMatch(office.activityName);
  const b = normalizeActivityNameForPdfMatch(pdf.activityName);
  // Require a non-trivial name: generic labels (`Slides`, `File`) normalize to nothing
  return a.length >= 3 && /\p{L}/u.test(a) && a === b;
}

export function resolveAllyContentHash(
  ctx: AllyCourseContext,
  opts: { rid: string | null; url: string; domHash: string | null }
): string | null {
  if (opts.rid && ctx.fileResources[opts.rid]) {
    return ctx.fileResources[opts.rid];
  }
  if (opts.domHash) return opts.domHash;
  const cleanPath = opts.url.split('?')[0];
  let decodedPath = cleanPath;
  try {
    decodedPath = decodeURIComponent(cleanPath);
  } catch {
    decodedPath = cleanPath;
  }
  const matchesKeyBoundary = (path: string, key: string): boolean => {
    const normKey = key.replace(/^\/+/, '');
    if (!normKey) return false;
    // Never match single-digit Moodle `/content/0/` revision numbers against unrelated pluginfile URLs
    if (/^\d+$/.test(normKey) && Number(normKey) <= 9) return false;
    let decodedKey = normKey;
    try {
      decodedKey = decodeURIComponent(normKey);
    } catch {
      decodedKey = normKey;
    }
    return (
      path === normKey ||
      path.endsWith(`/${normKey}`) ||
      path.includes(`/${normKey}/`) ||
      decodedPath === decodedKey ||
      decodedPath.endsWith(`/${decodedKey}`) ||
      decodedPath.includes(`/${decodedKey}/`)
    );
  };
  for (const [k, h] of Object.entries(ctx.folderFiles)) {
    if (matchesKeyBoundary(cleanPath, k)) return h;
  }
  for (const [k, h] of Object.entries(ctx.assignmentFiles)) {
    if (matchesKeyBoundary(cleanPath, k)) return h;
  }
  return null;
}

export type AllyConversionResult =
  | { ok: true; pdfDownloadUrl: string }
  | { ok: false; status: AllyPdfStatus; reason: string };

export async function requestAllyTaggedPdfUrl(options: {
  ctx: AllyCourseContext;
  contentHash: string;
  originalBytes: number;
  refreshCourseContext: () => Promise<AllyCourseContext>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<AllyConversionResult> {
  const { contentHash, originalBytes, refreshCourseContext, signal } = options;
  const fetchImpl = resolveFetch(options.fetchImpl);

  if (originalBytes > ALLY_MAX_FILE_BYTES) {
    return {
      ok: false,
      status: 'unsupported_too_large',
      reason: `Original file (${Math.round(originalBytes / (1024 * 1024))} MiB) exceeds Ally 100 MiB ceiling`,
    };
  }

  let ctx = options.ctx;
  if (isJwtExpiringSoon(ctx.jwt)) {
    const staleJwt = ctx.jwt;
    const staleExp = decodeJwtExp(staleJwt);
    const stillUsable = Boolean(staleJwt && (staleExp === null || staleExp * 1000 > Date.now()));
    try {
      ctx = await refreshCourseContext();
    } catch (err) {
      if (err instanceof SyncNetworkError && stillUsable) {
        // Keep using the still-valid JWT when a proactive refresh hits transient 5xx/network errors
      } else {
        throw err;
      }
    }
    // A refresh that yields nothing, or the same already-expired token, is a failed refresh.
    const exp = decodeJwtExp(ctx.jwt);
    if (ctx.jwt && ctx.jwt === staleJwt && exp !== null && exp * 1000 <= Date.now()) {
      return {
        ok: false,
        status: 'pending_retry',
        reason: 'Blackboard Ally JWT refresh failed (course page still returns the expired token)',
      };
    }
  }
  if (!ctx.jwt) {
    return {
      ok: false,
      status: 'pending_retry',
      reason: 'Blackboard Ally JWT unavailable on course page',
    };
  }

  const fmtUrl = `${ctx.baseUrl}/api/v1/${ctx.clientId}/formats/${ctx.courseId}/${encodeURIComponent(contentHash)}/Pdf?acceptTOU=true&asAttachment=true`;

  const startedAt = Date.now();
  const deadline = startedAt + ALLY_MAX_POLL_MS;
  let refreshedOnce = false;
  let pollAttempt = 0;

  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    // Per-request timeout bounded by the overall polling deadline; held until the body is read.
    const timeout = createTimeoutController(signal, Math.max(1, Math.min(FETCH_TIMEOUT_MS, remainingMs)));
    let resp: Response;
    let bodyText: string;
    try {
      resp = await fetchImpl(fmtUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${ctx.jwt}`,
          Accept: 'application/json',
        },
        signal: timeout.signal,
      });
      bodyText = await resp.text();
    } catch (err) {
      if (signal?.aborted) throw err;
      if (timeout.signal.aborted) {
        // This poll hung; try again while the overall deadline allows
        continue;
      }
      throw err instanceof SyncNetworkError
        ? err
        : new SyncNetworkError(`Ally API request failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      timeout.cleanup();
    }

    if (resp.status === 401) {
      if (!refreshedOnce) {
        refreshedOnce = true;
        const rejectedJwt: string | null = ctx.jwt;
        ctx = await refreshCourseContext();
        if (!ctx.jwt) {
          return { ok: false, status: 'pending_retry', reason: 'Ally JWT refresh failed after 401' };
        }
        if (ctx.jwt === rejectedJwt) {
          return {
            ok: false,
            status: 'pending_retry',
            reason: 'Ally JWT refresh failed after 401 (course page returned the same rejected token)',
          };
        }
        continue;
      }
      return { ok: false, status: 'pending_retry', reason: 'Ally API rejected refreshed JWT (HTTP 401)' };
    }

    if (resp.status === 403) {
      return { ok: false, status: 'disabled', reason: 'Ally alternative formats disabled for this resource (403)' };
    }

    if (resp.status === 429) {
      const waitMs = parseRetryAfterMs(resp.headers.get('retry-after')) ?? computeBackoffMs(pollAttempt++);
      await sleep(Math.min(waitMs, Math.max(0, deadline - Date.now())), signal);
      continue;
    }

    if (resp.status === 413) {
      return { ok: false, status: 'unsupported_too_large', reason: 'Ally rejected the file as too large (HTTP 413)' };
    }

    if (resp.status === 400 || resp.status === 415 || resp.status === 422) {
      return {
        ok: false,
        status: 'failed_permanent',
        reason: `Ally cannot convert this file (HTTP ${resp.status})`,
      };
    }

    if (resp.status === 404 || resp.status >= 500) {
      return {
        ok: false,
        status: 'pending_retry',
        reason: `Ally API returned HTTP ${resp.status} (will retry on next sync)`,
      };
    }

    let data: { url?: string; status?: string } | null = null;
    try {
      data = bodyText.trim() ? (JSON.parse(bodyText) as { url?: string; status?: string }) : null;
    } catch {
      data = null;
    }

    if (data?.url) {
      return { ok: true, pdfDownloadUrl: data.url };
    }

    // 202 Accepted means "conversion in progress"; its body may be empty or non-JSON, so check it
    // before treating a parse failure as an error.
    if (resp.status === 202 || data?.status === 'Pending' || data?.status === 'InProgress') {
      const delay = pollAttempt < 5 ? 2000 : 4000;
      pollAttempt++;
      await sleep(Math.min(delay, Math.max(0, deadline - Date.now())), signal);
      continue;
    }

    if (data === null) {
      return { ok: false, status: 'pending_retry', reason: 'Invalid JSON from Ally API' };
    }

    return {
      ok: false,
      status: 'pending_retry',
      reason: `Unexpected Ally response status=${resp.status} bodyStatus=${data.status ?? 'unknown'}`,
    };
  }

  return {
    ok: false,
    status: 'pending_retry',
    reason: `Ally PDF conversion timed out after ${Math.round(ALLY_MAX_POLL_MS / 1000)}s`,
  };
}

export async function refreshAllyCourseContext(
  courseId: number,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal
): Promise<AllyCourseContext> {
  const safeFetch = resolveFetch(fetchImpl);
  const url = `${MOODLE_ORIGIN}/course/view.php?id=${courseId}`;
  const timeout = createTimeoutController(signal);
  try {
    const resp = await safeFetch(url, {
      method: 'GET',
      credentials: 'include',
      redirect: 'manual',
      signal: timeout.signal,
    });
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      // A 3xx can also be a policy/MFA interstitial for a still-valid session; let the preflight decide.
      await resp.body?.cancel().catch(() => {});
      const preflight = await preflightMoodleSession(safeFetch, signal);
      if (preflight.status === 'NEEDS_ACTION') {
        throw new SyncAuthError('needs_action', preflight.url, preflight.detail ?? 'Moodle requires an action');
      }
      if (preflight.status === 'NEEDS_VERIFICATION') {
        throw new SyncAuthError('needs_verification', preflight.url, preflight.detail ?? 'Verification required');
      }
      if (preflight.status === 'NEEDS_LOGIN') {
        throw new SyncAuthError('needs_login', url, 'Moodle session expired while refreshing Ally JWT');
      }
      throw new SyncNetworkError(
        preflight.detail ?? 'Unexpected redirect while refreshing Ally JWT',
        preflight.httpStatus
      );
    }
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
    if (check.status === 'OFFLINE_OR_NETWORK_ERROR' || !resp.ok) {
      throw new SyncNetworkError(
        check.detail ?? `Failed to refresh Ally context (HTTP ${resp.status})`,
        resp.status
      );
    }
    return extractAllyContextFromHtml(html, courseId);
  } catch (err) {
    if (err instanceof SyncAuthError || err instanceof SyncNetworkError || signal?.aborted) {
      throw err;
    }
    throw new SyncNetworkError(
      `Failed to refresh Ally context: ${err instanceof Error ? err.message : String(err)}`
    );
  } finally {
    timeout.cleanup();
  }
}
