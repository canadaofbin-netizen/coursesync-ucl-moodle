import {
  ALLY_CONVERTIBLE_EXTENSIONS,
  ALLY_MAX_FILE_BYTES,
  ALLY_MAX_POLL_MS,
  DEFAULT_ALLY_BASE_URL,
  DEFAULT_ALLY_CLIENT_ID,
  MOODLE_ORIGIN,
  resolveFetch,
} from '../shared/constants';
import type { AllyPdfStatus } from '../shared/types';
import { computeBackoffMs, parseRetryAfterMs, sleep } from './rateLimiter';
import {
  SyncAuthError,
  createTimeoutController,
  inspectMoodleHtmlResponse,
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

  let foundBaseUrlInMain = false;
  let foundClientIdInMain = false;

  // 1. Anchored JWT extraction near filter_ally/main
  const allyBlockRe = /filter_ally\/main[\s\S]{0,1200}?amd\.init\(([\s\S]{0,800}?)\)/;
  const allyBlock = html.match(allyBlockRe);
  if (allyBlock) {
    const argStr = allyBlock[1];
    const quoted = Array.from(argStr.matchAll(/["']([^"']+)["']/g)).map((m) => m[1]);
    for (const val of quoted) {
      if (JWT_THREE_SEGMENT_RE.test(val) && !ctx.jwt) {
        ctx.jwt = val;
      } else if (/^https:\/\/[a-z0-9.-]+\.ally\.ac/i.test(val)) {
        ctx.baseUrl = val.replace(/\/+$/, '');
        foundBaseUrlInMain = true;
      }
    }
    const clientIdMatch = argStr.match(/\b(\d{2,6})\b/);
    if (clientIdMatch && argStr.includes('ally.ac')) {
      ctx.clientId = clientIdMatch[1];
      foundClientIdInMain = true;
    }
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

  // Dynamic Ally base URL / clientId fallback ONLY if not already extracted from filter_ally/main
  if (!foundBaseUrlInMain) {
    const allyProdUrl = html.match(/https:\/\/prod-[a-z0-9.-]+\.ally\.ac/i);
    if (allyProdUrl) {
      ctx.baseUrl = allyProdUrl[0].replace(/\/+$/, '');
    }
  }
  if (!foundClientIdInMain && allyBlock) {
    const allyClientCfg = allyBlock[0].match(/["']clientId["']\s*:\s*["']?(\d+)["']?/i);
    if (allyClientCfg) {
      ctx.clientId = allyClientCfg[1];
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
    } catch {
      // Malformed JSON fragment; ignore safely
    }
  }

  return ctx;
}

export function mergeAllyContexts(a: AllyCourseContext, b: AllyCourseContext): AllyCourseContext {
  return {
    courseId: a.courseId,
    baseUrl: b.baseUrl !== DEFAULT_ALLY_BASE_URL ? b.baseUrl : a.baseUrl,
    clientId: b.clientId !== DEFAULT_ALLY_CLIENT_ID ? b.clientId : a.clientId,
    jwt: b.jwt ?? a.jwt,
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
  return base
    .replace(/[\s_-]+(slides?|pdf)$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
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

export function resolveAllyContentHash(
  ctx: AllyCourseContext,
  opts: { rid: string | null; url: string; domHash: string | null }
): string | null {
  if (opts.rid && ctx.fileResources[opts.rid]) {
    return ctx.fileResources[opts.rid];
  }
  if (opts.domHash) return opts.domHash;
  const cleanPath = opts.url.split('?')[0];
  const matchesKeyBoundary = (path: string, key: string): boolean => {
    const normKey = key.replace(/^\/+/, '');
    if (!normKey) return false;
    return path === normKey || path.endsWith(`/${normKey}`) || path.includes(`/${normKey}/`);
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
    ctx = await refreshCourseContext();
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
  let refreshedOnce = false;
  let pollAttempt = 0;

  while (Date.now() - startedAt < ALLY_MAX_POLL_MS) {
    const resp = await fetchImpl(fmtUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${ctx.jwt}`,
        Accept: 'application/json',
      },
      signal,
    });

    if (resp.status === 401) {
      if (!refreshedOnce) {
        refreshedOnce = true;
        ctx = await refreshCourseContext();
        if (!ctx.jwt) {
          return { ok: false, status: 'pending_retry', reason: 'Ally JWT refresh failed after 401' };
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
      await sleep(waitMs, signal);
      continue;
    }

    if (resp.status === 404 || resp.status >= 500) {
      return {
        ok: false,
        status: 'pending_retry',
        reason: `Ally API returned HTTP ${resp.status} (will retry on next sync)`,
      };
    }

    let data: { url?: string; status?: string } = {};
    try {
      data = (await resp.json()) as { url?: string; status?: string };
    } catch {
      return { ok: false, status: 'pending_retry', reason: 'Invalid JSON from Ally API' };
    }

    if (data.url) {
      return { ok: true, pdfDownloadUrl: data.url };
    }

    if (resp.status === 202 || data.status === 'Pending' || data.status === 'InProgress') {
      const delay = pollAttempt < 5 ? 2000 : 4000;
      pollAttempt++;
      await sleep(delay, signal);
      continue;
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
      throw new SyncAuthError('needs_login', url, 'Moodle session expired while refreshing Ally JWT');
    }
    const html = await resp.text();
    const check = inspectMoodleHtmlResponse(resp, html, { isContainerPage: true });
    if (check.status === 'NEEDS_LOGIN') {
      throw new SyncAuthError('needs_login', check.url, check.detail ?? 'Login required');
    }
    if (check.status === 'NEEDS_VERIFICATION') {
      throw new SyncAuthError('needs_verification', check.url, check.detail ?? 'Verification required');
    }
    return extractAllyContextFromHtml(html, courseId);
  } finally {
    timeout.cleanup();
  }
}
