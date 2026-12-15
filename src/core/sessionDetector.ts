import { FETCH_TIMEOUT_MS, MOODLE_COURSES_URL, MOODLE_ORIGIN, resolveFetch } from '../shared/constants';

export type SessionCheckStatus =
  | 'OK'
  | 'NEEDS_LOGIN'
  | 'NEEDS_VERIFICATION'
  /**
   * Signed in, but Moodle forces an interstitial first (site policy acceptance, MFA, forced
   * password change, mandatory profile fields). The user must complete it at `url` in a tab.
   */
  | 'NEEDS_ACTION'
  | 'LOCKED_ACTIVITY'
  | 'EXTERNAL_REDIRECT'
  | 'HTTP_ERROR'
  | 'OFFLINE_OR_NETWORK_ERROR';

export interface SessionCheckResult {
  status: SessionCheckStatus;
  url: string;
  httpStatus?: number;
  html?: string;
  detail?: string;
}

export class SyncAuthError extends Error {
  constructor(
    public readonly reason: 'needs_login' | 'needs_verification' | 'needs_action',
    public readonly authUrl: string,
    message: string
  ) {
    super(message);
    this.name = 'SyncAuthError';
  }
}

export class SyncNetworkError extends Error {
  constructor(
    message: string,
    public readonly httpStatus?: number
  ) {
    super(message);
    this.name = 'SyncNetworkError';
  }
}

export class ExternalRedirectError extends Error {
  constructor(
    public readonly targetUrl: string,
    message = `Moodle resource redirected to external host: ${targetUrl}`
  ) {
    super(message);
    this.name = 'ExternalRedirectError';
  }
}

export class BridgeTabDisconnectedError extends TypeError {
  readonly isBridgeDisconnect = true;
  constructor(message = 'UCL Moodle bridge tab disconnected') {
    super(message);
    this.name = 'BridgeTabDisconnectedError';
  }
}

export interface TimeoutController {
  controller: AbortController;
  signal: AbortSignal;
  /**
   * Stops ONLY the timeout timer. The parent-signal link stays active, so callers can stop the
   * connect/headers timeout once headers arrive while the body read stays cancellable.
   */
  clearTimer: () => void;
  /** Stops the timer AND detaches from `parentSignal`. Call once the whole request (incl. body) is done. */
  cleanup: () => void;
}

/**
 * Creates a combined AbortController that aborts either when `parentSignal` aborts
 * or when `timeoutMs` elapses. Call `clearTimer()` when only the timed phase ends
 * (e.g. headers received) and `cleanup()` once the response body has been fully consumed.
 */
export function createTimeoutController(
  parentSignal?: AbortSignal,
  timeoutMs = FETCH_TIMEOUT_MS
): TimeoutController {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  let timer: ReturnType<typeof setTimeout> | null =
    timeoutMs > 0
      ? setTimeout(() => {
          controller.abort(new SyncNetworkError(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs)
      : null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return {
    controller,
    signal: controller.signal,
    clearTimer,
    cleanup: () => {
      clearTimer();
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

const MOODLE_HOSTNAME = new URL(MOODLE_ORIGIN).hostname.toLowerCase();

/** Moodle-origin paths that are sign-in pages. `/login/change_password.php` is a forced action, not a login. */
const MOODLE_LOGIN_PATH_RE = /^\/(?:login\/(?!change_password\.php)|auth\/oidc\/|auth\/shibboleth\/|auth\/saml2\/)/i;

const SSO_HOSTS = new Set(['login.microsoftonline.com', 'login.microsoft.com', 'sso.ucl.ac.uk']);

/**
 * Moodle-origin pages Moodle forces a signed-in user through before `/my/` is reachable
 * (site policy acceptance, MFA, forced password change, mandatory profile fields).
 */
const MOODLE_ACTION_PATH_RE =
  /^\/(?:admin\/tool\/policy\/|admin\/tool\/mfa\/|login\/change_password\.php|user\/edit\.php|user\/policy\.php)/i;

const ALLOWED_FETCH_HOST_PATTERNS = [
  /^moodle\.ucl\.ac\.uk$/i,
  /\.ally\.ac$/i,
  /\.amazonaws\.com$/i,
];

function parseUrlLoose(url: string): URL | null {
  if (!url) return null;
  try {
    return new URL(url, MOODLE_ORIGIN);
  } catch {
    return null;
  }
}

/**
 * True only for Moodle sign-in paths (`^/login/`, OIDC/Shibboleth/SAML auth plugins) on the
 * Moodle origin, or known SSO identity-provider hosts. A file named `.../login/...` inside a
 * pluginfile path or an S3 key does NOT count.
 */
export function isLoginUrl(url: string): boolean {
  const parsed = parseUrlLoose(url);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  if (host === MOODLE_HOSTNAME) {
    return MOODLE_LOGIN_PATH_RE.test(parsed.pathname);
  }
  if (SSO_HOSTS.has(host)) return true;
  if (/(^|\.)shibboleth\./i.test(host) || /^shib[a-z0-9-]*\.ucl\.ac\.uk$/i.test(host)) return true;
  return false;
}

/** True for Moodle-origin interstitials that need the user to act in a browser tab (policy, MFA, password). */
export function isMoodleActionRequiredUrl(url: string): boolean {
  const parsed = parseUrlLoose(url);
  if (!parsed || parsed.hostname.toLowerCase() !== MOODLE_HOSTNAME) return false;
  return MOODLE_ACTION_PATH_RE.test(parsed.pathname);
}

export function isAllowedMoodleOrStorageHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ALLOWED_FETCH_HOST_PATTERNS.some((re) => re.test(parsed.hostname));
  } catch {
    return false;
  }
}

export function isCloudflareChallengeResponse(
  httpStatus: number,
  headers: Headers | null,
  html?: string
): boolean {
  const cfMitigated = headers?.get('cf-mitigated')?.toLowerCase() ?? '';
  if (cfMitigated.includes('challenge')) return true;

  if (!html) {
    return false;
  }
  const lower = html.toLowerCase();
  const hasMarker =
    lower.includes('challenges.cloudflare.com') ||
    lower.includes('cf-turnstile') ||
    lower.includes('id="challenge-running"') ||
    lower.includes("id='challenge-running'") ||
    lower.includes('id="challenge-stage"') ||
    lower.includes('<title>just a moment') ||
    lower.includes('verify you are human');

  if (hasMarker && (httpStatus === 403 || httpStatus === 503 || lower.includes('cloudflare'))) {
    return true;
  }
  return false;
}

export function isMoodleLoginHtml(html: string): boolean {
  const lower = html.toLowerCase();
  return (
    isStrongMoodleLoginPageHtml(html) ||
    lower.includes('action="https://login.microsoftonline.com/') ||
    (lower.includes('login/index.php') && (lower.includes('auth/oidc') || lower.includes('id="loginbtn"'))) ||
    lower.includes('"userid":0,') ||
    lower.includes('"userid": 0,') ||
    lower.includes('you are not logged in')
  );
}

/**
 * Strict DOM-marker check for an actual Moodle sign-in page: `<body id="page-login-index">` or a
 * `<form>` that posts to Moodle's `/login/` endpoint. Weak text markers ("You are not logged in",
 * `"userid":0`) are deliberately NOT used because user-uploaded HTML/XML files (saved Moodle pages,
 * tutorials) commonly contain them. Use this when classifying file-download bodies.
 */
export function isStrongMoodleLoginPageHtml(html: string): boolean {
  const lower = html.toLowerCase();
  if (/<body\b[^>]*\bid\s*=\s*["']page-login-index["']/.test(lower)) return true;
  if (lower.includes('id="page-login-index"') || lower.includes("id='page-login-index'")) return true;
  const formRe = /<form\b[^>]*\baction\s*=\s*["']([^"']*)["']/g;
  let m: RegExpExecArray | null;
  while ((m = formRe.exec(lower)) !== null) {
    const action = m[1].replace(/&amp;/g, '&');
    if (/^(?:https:\/\/moodle\.ucl\.ac\.uk)?\/login\/(?:index\.php)?(?:[?#]|$)/.test(action)) return true;
  }
  return false;
}

/** pluginfile component/filearea pairs that appear on every page chrome (avatars, site/theme logos). */
function isChromePluginfileUrl(url: string): boolean {
  const m = url.match(/pluginfile\.php\/\d+\/([a-z0-9_]+)\/([a-z0-9_]+)/i);
  if (!m) return false;
  const component = m[1].toLowerCase();
  const area = m[2].toLowerCase();
  if (component === 'user' && area === 'icon') return true;
  if (component === 'core_admin' && (area === 'logo' || area === 'logocompact' || area === 'favicon')) return true;
  if (component.startsWith('theme_')) return true;
  if (component === 'course' && area === 'overviewfiles') return true;
  return false;
}

/** Slices the HTML to Moodle's main content region when present (`#region-main`, `<main>`, `role="main"`). */
function sliceMainContent(lower: string): string {
  const markers = ['id="region-main"', "id='region-main'", 'role="main"', "role='main'", '<main'];
  let start = -1;
  for (const marker of markers) {
    const idx = lower.indexOf(marker);
    if (idx !== -1 && (start === -1 || idx < start)) start = idx;
  }
  if (start === -1) return lower;
  const footerIdx = lower.indexOf('id="page-footer"', start);
  return footerIdx !== -1 ? lower.slice(start, footerIdx) : lower.slice(start);
}

function hasContentPluginfileLink(lower: string): boolean {
  const region = sliceMainContent(lower);
  const re = /pluginfile\.php\/[^"'\s<>)]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(region)) !== null) {
    if (!isChromePluginfileUrl(m[0])) return true;
  }
  return false;
}

/**
 * Detects an individual locked/hidden activity error page.
 * NEVER triggers on course/section container pages that happen to list one restricted future activity.
 * A page whose main content links real course files (not avatars/logos) is treated as accessible.
 */
export function isLockedActivityHtml(html: string): boolean {
  const lower = html.toLowerCase();
  const isContainerDom =
    lower.includes('class="course-content') ||
    lower.includes("class='course-content") ||
    lower.includes('id="page-course-view') ||
    lower.includes('id="page-my-index') ||
    lower.includes('data-for="section"');
  if (isContainerDom || hasContentPluginfileLink(lower)) {
    return false;
  }
  return (
    lower.includes('this activity is currently hidden') ||
    lower.includes('sorry, this activity is currently hidden') ||
    (lower.includes('class="availabilityinfo') && lower.includes('not available unless:')) ||
    (lower.includes('not available unless:') &&
      (lower.includes('errormessage') || lower.includes('alert-danger') || lower.includes('generalbox')))
  );
}

export function isMoodleErrorHtml(html: string): boolean {
  const lower = html.toLowerCase();
  return (
    isMoodleLoginHtml(html) ||
    isLockedActivityHtml(html) ||
    (lower.includes('id="page-site-index"') && lower.includes('alert-danger')) ||
    lower.includes('class="errormessage"') ||
    lower.includes('errormessage alert alert-danger')
  );
}

/**
 * Strict DOM-marker check for an actual Moodle error/restricted page when validating downloaded
 * `.html`/template files so Quarto/RMarkdown/Bootstrap lecture notes that define `.errormessage`
 * CSS or mention `"you are not logged in"` in tutorial prose are never falsely blocked.
 */
export function isStrongMoodleErrorPageHtml(html: string): boolean {
  const lower = html.toLowerCase();
  if (isStrongMoodleLoginPageHtml(html)) return true;
  const hasMoodlePageShell =
    /<body\b[^>]*\bid\s*=\s*["']page-[a-z0-9_-]+["']/.test(lower) ||
    lower.includes('m.cfg') ||
    lower.includes('moodle.ucl.ac.uk/theme/') ||
    lower.includes('id="region-main"');
  if (!hasMoodlePageShell) return false;
  return (
    isLockedActivityHtml(html) ||
    lower.includes('id="page-site-index"') ||
    /<div\b[^>]*\bclass\s*=\s*["'][^"']*\berrormessage\b/.test(lower) ||
    lower.includes('data-rel="fatalerror"') ||
    /"userid"\s*:\s*0\b/.test(lower)
  );
}

/**
 * Inspects a fetched Moodle HTML response for login redirects, Cloudflare Turnstile
 * challenges, external redirects, or locked activity pages.
 * NEVER attempts to bypass or wait out anti-bot challenges.
 */
export function inspectMoodleHtmlResponse(
  response: Response,
  html: string,
  options: { isContainerPage?: boolean } = {}
): SessionCheckResult {
  const finalUrl = response.url || MOODLE_COURSES_URL;

  if (response.type === 'opaqueredirect') {
    return {
      status: 'NEEDS_LOGIN',
      url: MOODLE_COURSES_URL,
      httpStatus: 302,
      detail: 'Moodle redirected (session expired or login required)',
    };
  }

  if (isCloudflareChallengeResponse(response.status, response.headers, html)) {
    return {
      status: 'NEEDS_VERIFICATION',
      url: finalUrl,
      httpStatus: response.status,
      detail: 'Cloudflare verification challenge detected on UCL Moodle',
    };
  }

  if (response.status === 401 || isLoginUrl(finalUrl) || isMoodleLoginHtml(html)) {
    return {
      status: 'NEEDS_LOGIN',
      url: finalUrl,
      httpStatus: response.status,
      detail: 'UCL Moodle session requires sign-in',
    };
  }

  if (isMoodleActionRequiredUrl(finalUrl)) {
    return {
      status: 'NEEDS_ACTION',
      url: finalUrl,
      httpStatus: response.status,
      detail: 'UCL Moodle requires you to complete an action in the browser (e.g. policy acceptance or MFA)',
    };
  }

  if (response.status === 429 || response.status >= 500) {
    return {
      status: 'OFFLINE_OR_NETWORK_ERROR',
      url: finalUrl,
      httpStatus: response.status,
      detail: `UCL Moodle temporarily unavailable (HTTP ${response.status})`,
    };
  }

  if (!response.ok) {
    if (response.status === 403 && !options.isContainerPage) {
      return {
        status: 'LOCKED_ACTIVITY',
        url: finalUrl,
        httpStatus: response.status,
        detail: 'Access restricted (HTTP 403)',
      };
    }
    return {
      status: 'HTTP_ERROR',
      url: finalUrl,
      httpStatus: response.status,
      detail: `UCL Moodle returned HTTP ${response.status}`,
    };
  }

  if (finalUrl && !isAllowedMoodleOrStorageHost(finalUrl)) {
    return {
      status: 'EXTERNAL_REDIRECT',
      url: finalUrl,
      httpStatus: response.status,
      detail: `Redirected to external host: ${finalUrl}`,
    };
  }

  if (!options.isContainerPage && isLockedActivityHtml(html)) {
    return {
      status: 'LOCKED_ACTIVITY',
      url: finalUrl,
      httpStatus: response.status,
      detail: 'Activity is currently restricted/hidden on Moodle',
    };
  }

  return {
    status: 'OK',
    url: finalUrl,
    httpStatus: response.status,
    html,
  };
}

function sessionCheckResultFromAuthError(err: SyncAuthError): SessionCheckResult {
  const status: SessionCheckStatus =
    err.reason === 'needs_verification'
      ? 'NEEDS_VERIFICATION'
      : err.reason === 'needs_action'
        ? 'NEEDS_ACTION'
        : 'NEEDS_LOGIN';
  return {
    status,
    url: err.authUrl || MOODLE_COURSES_URL,
    detail: err.message,
  };
}

function isPreflightTargetUrl(url: string): boolean {
  const parsed = parseUrlLoose(url);
  if (!parsed) return true;
  return parsed.hostname.toLowerCase() === MOODLE_HOSTNAME && /^\/my(?:\/|$)/i.test(parsed.pathname);
}

/**
 * Deterministic MV3 Session Preflight using `redirect: 'follow'` + final-URL inspection:
 * - final URL on `/my/...` -> normal HTML inspection (OK / NEEDS_LOGIN / NEEDS_VERIFICATION ...)
 * - final URL is a Moodle `/login/` path or SSO host -> NEEDS_LOGIN
 * - final URL is a same-origin interstitial (policy, MFA, change password, profile edit) -> NEEDS_ACTION
 * - `TypeError` (cross-origin redirect to an unpermitted SSO host) -> confirmed with a
 *   `redirect: 'manual'` re-probe: redirect => NEEDS_LOGIN, still failing => OFFLINE_OR_NETWORK_ERROR.
 */
export async function preflightMoodleSession(
  fetchImpl?: typeof fetch,
  signal?: AbortSignal
): Promise<SessionCheckResult> {
  const safeFetch = resolveFetch(fetchImpl);
  const timeout = createTimeoutController(signal);
  try {
    let resp: Response;
    try {
      resp = await safeFetch(MOODLE_COURSES_URL, {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        signal: timeout.signal,
      });
    } catch (err) {
      if (err instanceof SyncAuthError) {
        return sessionCheckResultFromAuthError(err);
      }
      if (signal?.aborted) throw err;
      if (timeout.signal.aborted) {
        return {
          status: 'OFFLINE_OR_NETWORK_ERROR',
          url: MOODLE_COURSES_URL,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
      return await confirmLoginRedirectAfterFetchError(safeFetch, err, signal);
    }

    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      await resp.body?.cancel().catch(() => {});
      return {
        status: 'NEEDS_LOGIN',
        url: MOODLE_COURSES_URL,
        httpStatus: resp.status || 302,
        detail: 'UCL Moodle redirected to login',
      };
    }

    const finalUrl = resp.url || MOODLE_COURSES_URL;
    if (isLoginUrl(finalUrl)) {
      await resp.body?.cancel().catch(() => {});
      return {
        status: 'NEEDS_LOGIN',
        url: finalUrl,
        httpStatus: resp.status,
        detail: 'UCL Moodle redirected to login',
      };
    }
    if (isMoodleActionRequiredUrl(finalUrl)) {
      await resp.body?.cancel().catch(() => {});
      return needsActionResult(finalUrl, resp.status);
    }

    const html = await resp.text();
    const inspected = inspectMoodleHtmlResponse(resp, html, { isContainerPage: true });
    if (inspected.status === 'OK' && !isPreflightTargetUrl(finalUrl)) {
      const parsed = parseUrlLoose(finalUrl);
      if (parsed && parsed.hostname.toLowerCase() === MOODLE_HOSTNAME) {
        return needsActionResult(finalUrl, resp.status);
      }
      return {
        status: 'NEEDS_LOGIN',
        url: finalUrl,
        httpStatus: resp.status,
        detail: `UCL Moodle redirected to an unexpected host (${finalUrl})`,
      };
    }
    return inspected;
  } catch (err) {
    if (err instanceof SyncAuthError) {
      return sessionCheckResultFromAuthError(err);
    }
    if (signal?.aborted) throw err;
    return {
      status: 'OFFLINE_OR_NETWORK_ERROR',
      url: MOODLE_COURSES_URL,
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    timeout.cleanup();
  }
}

function needsActionResult(url: string, httpStatus: number): SessionCheckResult {
  return {
    status: 'NEEDS_ACTION',
    url,
    httpStatus,
    detail:
      'UCL Moodle needs you to complete a step in the browser first (e.g. accept the site policy, ' +
      `finish MFA, or change your password): ${url}`,
  };
}

/**
 * A `redirect: 'follow'` fetch threw (MV3 throws `TypeError` when Moodle redirects to an
 * unpermitted SSO host, but also when offline). Re-probe with `redirect: 'manual'` to tell them apart.
 */
async function confirmLoginRedirectAfterFetchError(
  safeFetch: typeof fetch,
  originalErr: unknown,
  signal?: AbortSignal
): Promise<SessionCheckResult> {
  const probeTimeout = createTimeoutController(signal);
  try {
    const resp = await safeFetch(MOODLE_COURSES_URL, {
      method: 'GET',
      credentials: 'include',
      redirect: 'manual',
      signal: probeTimeout.signal,
    });
    await resp.body?.cancel().catch(() => {});
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      return {
        status: 'NEEDS_LOGIN',
        url: MOODLE_COURSES_URL,
        httpStatus: resp.status || 302,
        detail: 'UCL Moodle redirected to an SSO sign-in page',
      };
    }
    return {
      status: 'OFFLINE_OR_NETWORK_ERROR',
      url: MOODLE_COURSES_URL,
      httpStatus: resp.status,
      detail: originalErr instanceof Error ? originalErr.message : String(originalErr),
    };
  } catch (err) {
    if (err instanceof SyncAuthError) {
      return sessionCheckResultFromAuthError(err);
    }
    if (signal?.aborted) throw err;
    return {
      status: 'OFFLINE_OR_NETWORK_ERROR',
      url: MOODLE_COURSES_URL,
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    probeTimeout.cleanup();
  }
}

/**
 * Disambiguates a `TypeError: Failed to fetch` thrown during a resource download
 * (`redirect: 'follow'`). In Chrome MV3, redirecting from moodle.ucl.ac.uk to an
 * unpermitted host (either Microsoft SSO login OR an external link like YouTube/MediaCentral)
 * throws TypeError instead of returning a Response.
 */
export async function disambiguateFetchError(
  failedUrl: string,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal
): Promise<SessionCheckResult> {
  const preflight = await preflightMoodleSession(resolveFetch(fetchImpl), signal);
  if (
    preflight.status === 'NEEDS_LOGIN' ||
    preflight.status === 'NEEDS_VERIFICATION' ||
    preflight.status === 'NEEDS_ACTION'
  ) {
    return preflight;
  }
  if (preflight.status === 'OFFLINE_OR_NETWORK_ERROR') {
    return preflight;
  }
  // Session is healthy (200 OK on /my/courses.php), so the TypeError came from an unpermitted external host redirect
  return {
    status: 'EXTERNAL_REDIRECT',
    url: failedUrl,
    detail: `Resource redirected to external non-Moodle host (${failedUrl})`,
  };
}

export function normalizeMoodleUrl(rawUrl: string): string {
  const url = new URL(rawUrl, MOODLE_ORIGIN);
  url.hash = '';
  url.searchParams.delete('forceview');
  return url.toString();
}
