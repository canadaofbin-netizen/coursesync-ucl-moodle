import { MOODLE_AJAX_URL, MOODLE_COURSES_URL, resolveFetch } from '../shared/constants';
import {
  SyncAuthError,
  SyncNetworkError,
  createTimeoutController,
  disambiguateFetchError,
  isCloudflareChallengeResponse,
  isLoginUrl,
  isMoodleLoginHtml,
  preflightMoodleSession,
} from './sessionDetector';

export interface MoodleAjaxErrorInfo {
  errorcode?: string;
  message?: string;
}

export class MoodleAjaxBlockedError extends Error {
  constructor(public readonly httpStatus: number, message: string) {
    super(message);
    this.name = 'MoodleAjaxBlockedError';
  }
}

/**
 * Extracts Moodle `sesskey` from Moodle's JSON M.cfg script payload.
 */
export function extractSesskey(html: string): string | null {
  const jsonMatch = html.match(/"sesskey"\s*:\s*"([^"]+)"/);
  if (jsonMatch?.[1]) return jsonMatch[1];
  const paramMatch = html.match(/[?&]sesskey=([A-Za-z0-9_-]+)/);
  return paramMatch?.[1] ?? null;
}

export interface MoodleAjaxClientOptions {
  fetchImpl?: typeof fetch;
  initialSesskey?: string | null;
}

export class MoodleAjaxClient {
  private sesskey: string | null;
  private readonly fetchImpl: typeof fetch;
  private ajaxBlocked = false;

  constructor(options: MoodleAjaxClientOptions = {}) {
    this.fetchImpl = resolveFetch(options.fetchImpl);
    this.sesskey = options.initialSesskey ?? null;
  }

  setSesskey(key: string | null): void {
    this.sesskey = key;
  }

  getSesskey(): string | null {
    return this.sesskey;
  }

  isAjaxBlocked(): boolean {
    return this.ajaxBlocked;
  }

  /** The fetch implementation this client uses (lets GET-only fallbacks share the injected fetch). */
  getFetchImpl(): typeof fetch {
    return this.fetchImpl;
  }

  async ensureSesskey(signal?: AbortSignal): Promise<string> {
    if (this.sesskey) return this.sesskey;
    const preflight = await preflightMoodleSession(this.fetchImpl, signal);
    if (preflight.status === 'NEEDS_LOGIN' || preflight.status === 'NEEDS_ACTION') {
      throw new SyncAuthError(preflight.status === 'NEEDS_ACTION' ? 'needs_action' : 'needs_login', preflight.url, preflight.detail ?? 'Login required');
    }
    if (preflight.status === 'NEEDS_VERIFICATION') {
      throw new SyncAuthError(
        'needs_verification',
        preflight.url,
        preflight.detail ?? 'Verification challenge detected'
      );
    }
    if (preflight.status === 'OFFLINE_OR_NETWORK_ERROR') {
      throw new SyncNetworkError(
        preflight.detail ?? 'Failed to reach UCL Moodle for sesskey',
        preflight.httpStatus
      );
    }
    if (preflight.status !== 'OK' || !preflight.html) {
      throw new Error(preflight.detail ?? 'Failed to fetch Moodle page for sesskey');
    }
    const key = extractSesskey(preflight.html);
    if (!key) {
      throw new Error('Could not extract Moodle sesskey from /my/courses.php');
    }
    this.sesskey = key;
    return key;
  }

  /**
   * Calls Moodle `/lib/ajax/service.php` with HTTP 200 error-envelope inspection,
   * 1-shot `invalidsesskey` refresh, and graceful `MoodleAjaxBlockedError` signaling
   * if UCL WAF rejects cross-origin `Origin: chrome-extension://` POSTs.
   */
  async call<T>(
    methodname: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    allowSesskeyRetry = true
  ): Promise<T> {
    if (this.ajaxBlocked) {
      throw new MoodleAjaxBlockedError(403, 'Moodle AJAX blocked previously; using GET-only fallback');
    }

    const sesskey = await this.ensureSesskey(signal);
    const url = `${MOODLE_AJAX_URL}?sesskey=${encodeURIComponent(sesskey)}&info=${encodeURIComponent(methodname)}`;

    const timeout = createTimeoutController(signal);
    let resp: Response;
    try {
      resp = await this.fetchImpl(url, {
        method: 'POST',
        credentials: 'include',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify([{ index: 0, methodname, args }]),
        signal: timeout.signal,
      });
    } catch (err) {
      timeout.cleanup();
      if (err instanceof SyncAuthError || signal?.aborted) throw err;
      const disambig = await disambiguateFetchError(url, this.fetchImpl, signal);
      if (disambig.status === 'NEEDS_LOGIN' || disambig.status === 'NEEDS_ACTION') {
        throw new SyncAuthError(disambig.status === 'NEEDS_ACTION' ? 'needs_action' : 'needs_login', disambig.url, disambig.detail ?? 'Session expired');
      }
      if (disambig.status === 'NEEDS_VERIFICATION') {
        throw new SyncAuthError('needs_verification', disambig.url, disambig.detail ?? 'Challenge detected');
      }
      throw new SyncNetworkError(err instanceof Error ? err.message : String(err));
    }

    // Keep the request timeout armed until the body has been read: a server that sends headers
    // and then stalls must still time out.
    let rawText: string;
    try {
      rawText = await this.readResponseText(resp, methodname);
    } catch (err) {
      if (!signal?.aborted && timeout.signal.aborted && !(err instanceof SyncNetworkError)) {
        throw new SyncNetworkError(`Moodle AJAX ${methodname} timed out while reading the response`);
      }
      throw err;
    } finally {
      timeout.cleanup();
    }
    return this.parseEnvelope<T>(rawText, methodname, args, signal, allowSesskeyRetry);
  }

  private async readResponseText(resp: Response, methodname: string): Promise<string> {
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      throw new SyncAuthError('needs_login', MOODLE_COURSES_URL, 'Moodle AJAX redirected to login');
    }

    if (resp.status === 401 || isLoginUrl(resp.url || '')) {
      throw new SyncAuthError('needs_login', MOODLE_COURSES_URL, 'Moodle AJAX returned HTTP 401');
    }

    if (resp.status === 403 || resp.status === 405 || resp.status === 503) {
      const bodyText = await resp.text().catch(() => '');
      if (isCloudflareChallengeResponse(resp.status, resp.headers, bodyText)) {
        throw new SyncAuthError(
          'needs_verification',
          MOODLE_COURSES_URL,
          'Cloudflare challenge detected on Moodle AJAX endpoint'
        );
      }
      if (resp.status === 503) {
        throw new SyncNetworkError(`Moodle AJAX temporarily unavailable (HTTP 503)`, 503);
      }
      this.ajaxBlocked = true;
      throw new MoodleAjaxBlockedError(
        resp.status,
        `Moodle AJAX rejected POST with HTTP ${resp.status}; falling back to GET HTML`
      );
    }

    if (resp.status === 429 || resp.status >= 500) {
      throw new SyncNetworkError(`Moodle AJAX ${methodname} failed with HTTP ${resp.status}`, resp.status);
    }

    if (!resp.ok) {
      throw new Error(`Moodle AJAX ${methodname} failed with HTTP ${resp.status}`);
    }

    const rawText = await resp.text();
    if (isCloudflareChallengeResponse(resp.status, resp.headers, rawText)) {
      throw new SyncAuthError(
        'needs_verification',
        MOODLE_COURSES_URL,
        'Cloudflare challenge returned from Moodle AJAX'
      );
    }
    if (isMoodleLoginHtml(rawText)) {
      throw new SyncAuthError('needs_login', MOODLE_COURSES_URL, 'Moodle AJAX returned login HTML');
    }
    return rawText;
  }

  private async parseEnvelope<T>(
    rawText: string,
    methodname: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    allowSesskeyRetry: boolean
  ): Promise<T> {
    let payload: Array<{
      error?: boolean;
      data?: T;
      exception?: MoodleAjaxErrorInfo;
    }>;
    try {
      payload = JSON.parse(rawText) as Array<{
        error?: boolean;
        data?: T;
        exception?: MoodleAjaxErrorInfo;
      }>;
    } catch {
      throw new Error(`Invalid JSON from Moodle AJAX ${methodname}`);
    }

    if (!Array.isArray(payload) || payload.length === 0) {
      throw new Error(`Unexpected Moodle AJAX response shape for ${methodname}`);
    }

    const first = payload[0];
    if (first.error) {
      const code = first.exception?.errorcode ?? 'unknown';
      if (code === 'servicerequireslogin' || code === 'requireloginerror') {
        throw new SyncAuthError(
          'needs_login',
          MOODLE_COURSES_URL,
          first.exception?.message ?? 'Moodle session expired'
        );
      }
      if (code === 'invalidsesskey' && allowSesskeyRetry) {
        this.sesskey = null;
        return this.call<T>(methodname, args, signal, false);
      }
      throw new Error(`Moodle AJAX ${methodname} error [${code}]: ${first.exception?.message ?? ''}`);
    }

    return first.data as T;
  }
}
