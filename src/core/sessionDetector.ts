import { FETCH_TIMEOUT_MS, MOODLE_COURSES_URL, MOODLE_ORIGIN, resolveFetch } from '../shared/constants';

export type SessionCheckStatus =
  | 'OK'
  | 'NEEDS_LOGIN'
  | 'NEEDS_VERIFICATION'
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
    public readonly reason: 'needs_login' | 'needs_verification',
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

/**
 * Creates a combined AbortController that aborts either when `parentSignal` aborts
 * or when `timeoutMs` elapses. Call `cleanup()` as soon as the awaited phase finishes.
 */
export function createTimeoutController(
  parentSignal?: AbortSignal,
  timeoutMs = FETCH_TIMEOUT_MS
): { controller: AbortController; signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          controller.abort(new SyncNetworkError(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs)
      : null;

  return {
    controller,
    signal: controller.signal,
    cleanup: () => {
      if (timer !== null) clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

const LOGIN_URL_PATTERNS = [
  /\/login\//i,
  /login\.microsoftonline\.com/i,
  /shibboleth/i,
  /sso\.ucl\.ac\.uk/i,
  /auth\/oidc/i,
];

const ALLOWED_FETCH_HOST_PATTERNS = [
  /^moodle\.ucl\.ac\.uk$/i,
  /\.ally\.ac$/i,
  /\.amazonaws\.com$/i,
];

export function isLoginUrl(url: string): boolean {
  return LOGIN_URL_PATTERNS.some((re) => re.test(url));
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
    lower.includes('id="page-login-index"') ||
    lower.includes("id='page-login-index'") ||
    lower.includes('action="https://moodle.ucl.ac.uk/login/index.php"') ||
    lower.includes('action="https://login.microsoftonline.com/') ||
    (lower.includes('login/index.php') && (lower.includes('auth/oidc') || lower.includes('id="loginbtn"'))) ||
    lower.includes('"userid":0,') ||
    lower.includes('"userid": 0,') ||
    lower.includes('you are not logged in')
  );
}

/**
 * Detects an individual locked/hidden activity error page.
 * NEVER triggers on course/section container pages that happen to list one restricted future activity.
 */
export function isLockedActivityHtml(html: string): boolean {
  const lower = html.toLowerCase();
  const isContainerDom =
    lower.includes('class="course-content') ||
    lower.includes("class='course-content") ||
    lower.includes('id="page-course-view') ||
    lower.includes('id="page-my-index') ||
    lower.includes('data-for="section"');
  if (isContainerDom || lower.includes('pluginfile.php')) {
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

/**
 * Deterministic MV3 Session Preflight using `redirect: 'manual'`.
 * When authenticated, Moodle serves 200 OK directly on moodle.ucl.ac.uk.
 * When unauthenticated, Moodle immediately responds with 302/303 -> `opaqueredirect`,
 * avoiding unpermitted cross-origin redirect TypeErrors to login.microsoftonline.com.
 */
export async function preflightMoodleSession(
  fetchImpl?: typeof fetch,
  signal?: AbortSignal
): Promise<SessionCheckResult> {
  const safeFetch = resolveFetch(fetchImpl);
  const timeout = createTimeoutController(signal);
  try {
    const resp = await safeFetch(MOODLE_COURSES_URL, {
      method: 'GET',
      credentials: 'include',
      redirect: 'manual',
      signal: timeout.signal,
    });

    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      return {
        status: 'NEEDS_LOGIN',
        url: MOODLE_COURSES_URL,
        httpStatus: resp.status || 302,
        detail: 'UCL Moodle redirected to login',
      };
    }

    const html = await resp.text();
    return inspectMoodleHtmlResponse(resp, html, { isContainerPage: true });
  } catch (err) {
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
  if (preflight.status === 'NEEDS_LOGIN' || preflight.status === 'NEEDS_VERIFICATION') {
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
