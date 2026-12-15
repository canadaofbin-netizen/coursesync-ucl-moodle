import { MOODLE_COURSES_URL, MOODLE_ORIGIN } from '../shared/constants';
import { callSwRpc } from '../shared/messaging';
import type {
  AuthRequiredReason,
  MoodleBridgeEnsureResponse,
  MoodleRedirectResolveResponse,
} from '../shared/types';
import {
  BridgeTabDisconnectedError,
  ExternalRedirectError,
  SyncAuthError,
} from '../core/sessionDetector';

const PORT_CONNECT_TIMEOUT_MS = 12_000;
const REDIRECT_CACHE_TTL_MS = 10 * 60_000;
const REDIRECT_CACHE_MAX_ENTRIES = 500;

type BridgePortEvent =
  | {
      type: 'HEAD';
      reqId: string;
      status: number;
      statusText: string;
      url: string;
      responseType: ResponseType;
      redirected: boolean;
      headers: Array<[string, string]>;
    }
  | { type: 'CHUNK'; reqId: string; b64: string }
  | { type: 'END'; reqId: string }
  | { type: 'ERROR'; reqId: string; name: string; message: string };

interface PendingBridgeRequest {
  resolveHead: (resp: Response) => void;
  rejectHead: (err: unknown) => void;
  headSettled: boolean;
  enqueue?: (chunk: Uint8Array) => void;
  flushQueue?: () => void;
  closeStream?: () => void;
  errorStream?: (err: unknown) => void;
  cleanupAbort?: () => void;
}

export interface MoodleBridgeSession {
  fetch: typeof fetch;
  close: () => Promise<void>;
}

export interface MoodleBridgeDeps {
  ensureBridge?: (bridgeId: string) => Promise<MoodleBridgeEnsureResponse>;
  releaseBridge?: (tabId?: number) => Promise<void>;
  resolveRedirectUrl?: (url: string) => Promise<MoodleRedirectResolveResponse>;
  onConnectAdd?: (listener: (port: chrome.runtime.Port) => void) => void;
  onConnectRemove?: (listener: (port: chrome.runtime.Port) => void) => void;
  directFetch?: typeof fetch;
  portConnectTimeoutMs?: number;
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function extractUrlString(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

export function isMoodleOriginUrl(url: string): boolean {
  try {
    return new URL(url).origin === MOODLE_ORIGIN;
  } catch {
    return false;
  }
}

export function isLikelyMoodleRedirectDownloadUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.origin !== MOODLE_ORIGIN) return false;
    if (u.pathname === '/mod/resource/view.php' && u.searchParams.get('redirect') === '1') {
      return true;
    }
    if (/^\/(?:webservice\/)?pluginfile\.php\//i.test(u.pathname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function serializeHeaders(headersInit?: HeadersInit): Array<[string, string]> {
  if (!headersInit) return [];
  const entries: Array<[string, string]> = [];
  new Headers(headersInit).forEach((value, key) => {
    entries.push([key, value]);
  });
  return entries;
}

function createOpaqueRedirectResponse(url: string): Response {
  const headers = new Headers();
  const stub = {
    type: 'opaqueredirect' as ResponseType,
    url,
    redirected: false,
    status: 0,
    ok: false,
    statusText: '',
    headers,
    body: null,
    bodyUsed: false,
    clone: () => createOpaqueRedirectResponse(url),
    text: async () => '',
    json: async () => {
      throw new SyntaxError('Unexpected end of JSON input');
    },
    arrayBuffer: async () => new ArrayBuffer(0),
    blob: async () => new Blob([]),
    bytes: async () => new Uint8Array(0),
    formData: async () => new FormData(),
  };
  return stub as unknown as Response;
}

function makeErrorFromPayload(name: string, message: string): Error {
  if (name === 'AbortError') {
    return new DOMException(message || 'The operation was aborted.', 'AbortError');
  }
  if (name === 'TypeError') {
    return new TypeError(message || 'Failed to fetch');
  }
  const err = new Error(message || 'Moodle bridge fetch failed');
  err.name = name || 'Error';
  return err;
}

function authErrorMessage(reason: AuthRequiredReason, detail?: string): string {
  if (detail) return detail;
  if (reason === 'needs_verification') {
    return 'UCL Moodle security verification required. Complete the check on Moodle, then click Sync Now.';
  }
  if (reason === 'needs_action') {
    return 'UCL Moodle requires an action (policy or MFA). Open Moodle to continue.';
  }
  return 'UCL Moodle session expired. Sign in to Moodle, then click Sync Now.';
}

/**
 * Creates a per-sync Moodle same-site fetch session.
 * - Non-Moodle URLs (Blackboard Ally, AWS S3, Google Drive) bypass the bridge and use direct fetch.
 * - `https://moodle.ucl.ac.uk/*` URLs stream through `content/moodleBridge.js` inside a Moodle tab
 *   so Chrome attaches CHIPS-partitioned `cf_clearance` / `__cf_bm` cookies automatically.
 */
export function createMoodleBridgeSession(deps: MoodleBridgeDeps = {}): MoodleBridgeSession {
  const ensureBridge =
    deps.ensureBridge ??
    ((bridgeId: string) =>
      callSwRpc<MoodleBridgeEnsureResponse>({ type: 'RPC_ENSURE_MOODLE_BRIDGE', bridgeId }));
  const releaseBridge =
    deps.releaseBridge ??
    (async (tabId?: number) => {
      await callSwRpc({ type: 'RPC_RELEASE_MOODLE_BRIDGE', tabId }).catch(() => {});
    });
  const resolveRedirectUrl =
    deps.resolveRedirectUrl ??
    ((url: string) =>
      callSwRpc<MoodleRedirectResolveResponse>({ type: 'RPC_RESOLVE_MOODLE_REDIRECT_URL', url }));
  const onConnectAdd =
    deps.onConnectAdd ?? ((fn) => chrome.runtime.onConnect.addListener(fn));
  const onConnectRemove =
    deps.onConnectRemove ?? ((fn) => chrome.runtime.onConnect.removeListener(fn));
  const directFetch: typeof fetch =
    deps.directFetch ?? ((input, init) => globalThis.fetch(input, init));
  const portConnectTimeoutMs = deps.portConnectTimeoutMs ?? PORT_CONNECT_TIMEOUT_MS;

  let activePort: chrome.runtime.Port | null = null;
  let activeTabId: number | undefined;
  let connectingPromise: Promise<chrome.runtime.Port> | null = null;
  let closed = false;
  let reqSeq = 0;
  let proactiveRedirectResolveDisabled = false;

  const pending = new Map<string, PendingBridgeRequest>();
  const resolvedRedirectCache = new Map<string, { finalUrl: string; expiresAt: number }>();
  const sameOriginDirectUrls = new Set<string>();

  function getCachedRedirectUrl(url: string): string | null {
    const hit = resolvedRedirectCache.get(url);
    if (!hit) return null;
    if (Date.now() >= hit.expiresAt) {
      resolvedRedirectCache.delete(url);
      return null;
    }
    return hit.finalUrl;
  }

  function setCachedRedirectUrl(url: string, finalUrl: string): void {
    if (resolvedRedirectCache.size >= REDIRECT_CACHE_MAX_ENTRIES) {
      const oldestKey = resolvedRedirectCache.keys().next().value;
      if (oldestKey !== undefined) resolvedRedirectCache.delete(oldestKey);
    }
    resolvedRedirectCache.set(url, { finalUrl, expiresAt: Date.now() + REDIRECT_CACHE_TTL_MS });
  }

  function isBrowserOnline(): boolean {
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  }

  async function fetchResolvedTarget(
    sourceUrl: string,
    targetUrl: string,
    method: string,
    redirect: RequestRedirect,
    signal?: AbortSignal
  ): Promise<Response> {
    try {
      return await directFetch(targetUrl, {
        method,
        credentials: 'omit',
        redirect,
        signal,
      });
    } catch (err) {
      resolvedRedirectCache.delete(sourceUrl);
      throw err;
    }
  }

  async function tryResolveCrossOriginRedirect(
    url: string,
    method: string,
    redirect: RequestRedirect,
    signal?: AbortSignal
  ): Promise<Response | null> {
    if (!isBrowserOnline()) return null;
    const resolved = await resolveRedirectUrl(url);
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    if (resolved.ok && resolved.finalUrl) {
      setCachedRedirectUrl(url, resolved.finalUrl);
      return fetchResolvedTarget(url, resolved.finalUrl, method, redirect, signal);
    }
    if (
      resolved.reason === 'needs_login' ||
      resolved.reason === 'needs_action' ||
      resolved.reason === 'needs_verification'
    ) {
      throw new SyncAuthError(
        resolved.reason,
        resolved.finalUrl || url,
        authErrorMessage(resolved.reason, resolved.error)
      );
    }
    if (resolved.error === 'EXTERNAL_REDIRECT') {
      throw new ExternalRedirectError(resolved.finalUrl || url);
    }
    if (resolved.error === 'NO_CROSS_ORIGIN_REDIRECT') {
      if (sameOriginDirectUrls.size >= REDIRECT_CACHE_MAX_ENTRIES) {
        const oldest = sameOriginDirectUrls.values().next().value;
        if (oldest !== undefined) sameOriginDirectUrls.delete(oldest);
      }
      sameOriginDirectUrls.add(url);
    } else if (resolved.error === 'TIMEOUT' || /USER_CANCELED/i.test(resolved.error ?? '')) {
      // Circuit-break proactive chrome.downloads probes if a Save-As dialog or download manager blocked them.
      proactiveRedirectResolveDisabled = true;
    }
    return null;
  }

  function failAllPending(err: Error): void {
    for (const [reqId, entry] of pending.entries()) {
      pending.delete(reqId);
      entry.cleanupAbort?.();
      if (!entry.headSettled) {
        entry.headSettled = true;
        entry.rejectHead(err);
      } else {
        entry.errorStream?.(err);
      }
    }
  }

  function handlePortMessage(raw: unknown): void {
    const msg = raw as BridgePortEvent | null;
    if (!msg || typeof msg !== 'object' || typeof msg.reqId !== 'string') return;
    const entry = pending.get(msg.reqId);
    if (!entry) return;

    if (msg.type === 'HEAD') {
      if (entry.headSettled) return;
      entry.headSettled = true;

      if (msg.responseType === 'opaqueredirect') {
        entry.resolveHead(createOpaqueRedirectResponse(msg.url));
        return;
      }

      if (!Number.isInteger(msg.status) || msg.status < 200 || msg.status > 599) {
        pending.delete(msg.reqId);
        entry.cleanupAbort?.();
        entry.rejectHead(new TypeError(`Invalid HTTP status ${msg.status} from Moodle bridge`));
        return;
      }

      const headers = new Headers(msg.headers);
      const isNullBodyStatus = msg.status === 204 || msg.status === 205 || msg.status === 304;
      let bodyStream: ReadableStream<Uint8Array> | null = null;
      if (!isNullBodyStatus) {
        const queuedChunks: Uint8Array[] = [];
        let streamClosed = false;
        const sendPull = () => {
          if (streamClosed) return;
          try {
            activePort?.postMessage({ type: 'PULL', reqId: msg.reqId });
          } catch {
            // Port already disconnected
          }
        };
        bodyStream = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              const flushQueue = () => {
                try {
                  while (queuedChunks.length > 0 && (controller.desiredSize ?? 1) > 0) {
                    const next = queuedChunks.shift()!;
                    controller.enqueue(next);
                    sendPull();
                  }
                  if (streamClosed && queuedChunks.length === 0) {
                    controller.close();
                  }
                } catch {
                  // Stream already closed/cancelled
                }
              };
              entry.flushQueue = flushQueue;
              entry.enqueue = (chunk) => {
                try {
                  if (queuedChunks.length === 0 && (controller.desiredSize ?? 1) > 0) {
                    controller.enqueue(chunk);
                    sendPull();
                  } else {
                    queuedChunks.push(chunk);
                  }
                } catch {
                  // Stream already closed/cancelled
                }
              };
              entry.closeStream = () => {
                streamClosed = true;
                if (queuedChunks.length === 0) {
                  try {
                    controller.close();
                  } catch {
                    // Already closed
                  }
                }
              };
              entry.errorStream = (err) => {
                queuedChunks.length = 0;
                try {
                  controller.error(err);
                } catch {
                  // Already errored/closed
                }
              };
            },
            pull() {
              entry.flushQueue?.();
            },
            cancel() {
              queuedChunks.length = 0;
              pending.delete(msg.reqId);
              entry.cleanupAbort?.();
              try {
                activePort?.postMessage({ type: 'ABORT', reqId: msg.reqId });
              } catch {
                // Port already disconnected
              }
            },
          },
          new CountQueuingStrategy({ highWaterMark: 2 })
        );
      }

      const resp = new Response(bodyStream, {
        status: msg.status,
        statusText: msg.statusText,
        headers,
      });
      try {
        Object.defineProperty(resp, 'url', { value: msg.url, configurable: true });
        Object.defineProperty(resp, 'redirected', { value: msg.redirected, configurable: true });
      } catch {
        // Non-configurable in some runtimes
      }
      entry.resolveHead(resp);
      return;
    }

    if (msg.type === 'CHUNK') {
      entry.enqueue?.(base64ToUint8(msg.b64));
      return;
    }

    if (msg.type === 'END') {
      pending.delete(msg.reqId);
      entry.cleanupAbort?.();
      entry.closeStream?.();
      return;
    }

    if (msg.type === 'ERROR') {
      pending.delete(msg.reqId);
      entry.cleanupAbort?.();
      const err = makeErrorFromPayload(msg.name, msg.message);
      if (!entry.headSettled) {
        entry.headSettled = true;
        entry.rejectHead(err);
      } else {
        entry.errorStream?.(err);
      }
    }
  }

  async function ensurePort(signal?: AbortSignal): Promise<chrome.runtime.Port> {
    if (closed) {
      throw new DOMException('Moodle bridge session closed', 'AbortError');
    }
    if (activePort) return activePort;
    if (connectingPromise) return connectingPromise;

    connectingPromise = (async () => {
      const bridgeId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `mb-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const expectedName = `coursesync-moodle-bridge:${bridgeId}`;

      let resolvePort!: (port: chrome.runtime.Port) => void;
      let rejectPort!: (err: unknown) => void;
      let settled = false;

      const portPromise = new Promise<chrome.runtime.Port>((resolve, reject) => {
        resolvePort = resolve;
        rejectPort = reject;
      });

      const onConnect = (port: chrome.runtime.Port) => {
        if (port.name !== expectedName || settled) return;
        settled = true;
        cleanup();
        resolvePort(port);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPort(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPort(new TypeError('Timed out connecting to UCL Moodle page bridge'));
      }, portConnectTimeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        onConnectRemove(onConnect);
        signal?.removeEventListener('abort', onAbort);
      };

      onConnectAdd(onConnect);
      if (signal?.aborted) {
        onAbort();
      } else {
        signal?.addEventListener('abort', onAbort, { once: true });
      }

      let ensured: MoodleBridgeEnsureResponse;
      try {
        ensured = await ensureBridge(bridgeId);
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
        }
        throw err;
      }

      if (!ensured.ok) {
        if (!settled) {
          settled = true;
          cleanup();
        }
        if (ensured.reason) {
          throw new SyncAuthError(
            ensured.reason,
            ensured.url || MOODLE_COURSES_URL,
            authErrorMessage(ensured.reason, ensured.detail)
          );
        }
        throw new TypeError(ensured.detail || 'Could not establish UCL Moodle page bridge');
      }

      activeTabId = ensured.tabId;
      const port = await portPromise;
      if (closed) {
        try {
          port.disconnect();
        } catch {
          // ignore
        }
        throw new DOMException('Moodle bridge session closed', 'AbortError');
      }

      port.onMessage.addListener(handlePortMessage);
      port.onDisconnect.addListener(() => {
        if (activePort === port) {
          activePort = null;
        }
        failAllPending(new BridgeTabDisconnectedError());
      });
      activePort = port;
      return port;
    })();

    try {
      return await connectingPromise;
    } finally {
      connectingPromise = null;
    }
  }

  async function portFetch(
    url: string,
    method: string,
    headers: Array<[string, string]>,
    body: string | null,
    credentials: RequestCredentials,
    redirect: RequestRedirect,
    signal?: AbortSignal
  ): Promise<Response> {
    const port = await ensurePort(signal);
    const reqId = `r-${++reqSeq}`;

    return new Promise<Response>((resolve, reject) => {
      const entry: PendingBridgeRequest = {
        resolveHead: resolve,
        rejectHead: reject,
        headSettled: false,
      };

      const onAbort = () => {
        const abortErr = signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError');
        pending.delete(reqId);
        entry.cleanupAbort?.();
        try {
          port.postMessage({ type: 'ABORT', reqId });
        } catch {
          // ignore
        }
        if (!entry.headSettled) {
          entry.headSettled = true;
          entry.rejectHead(abortErr);
        } else {
          entry.errorStream?.(abortErr);
        }
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      pending.set(reqId, entry);

      try {
        port.postMessage({
          type: 'FETCH',
          reqId,
          url,
          method,
          headers,
          body,
          credentials,
          redirect,
        });
      } catch (err) {
        pending.delete(reqId);
        entry.cleanupAbort?.();
        reject(err instanceof Error ? err : new TypeError(String(err)));
      }
    });
  }

  async function bridgedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = extractUrlString(input);
    if (!isMoodleOriginUrl(url)) {
      return directFetch(input, init);
    }

    const signal = init?.signal ?? undefined;
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const redirect = init?.redirect ?? 'follow';
    const credentials = init?.credentials ?? 'include';
    const canResolveRedirect = method === 'GET' && redirect !== 'manual';

    if (canResolveRedirect) {
      const cachedTarget = getCachedRedirectUrl(url);
      if (cachedTarget) {
        const cachedResp = await fetchResolvedTarget(url, cachedTarget, method, redirect, signal);
        if (cachedResp.status !== 403) {
          return cachedResp;
        }
        await cachedResp.body?.cancel().catch(() => {});
        resolvedRedirectCache.delete(url);
      }
    }

    let triedRedirectResolve = false;
    if (
      canResolveRedirect &&
      !proactiveRedirectResolveDisabled &&
      !sameOriginDirectUrls.has(url) &&
      isLikelyMoodleRedirectDownloadUrl(url)
    ) {
      triedRedirectResolve = true;
      const redirectedResp = await tryResolveCrossOriginRedirect(url, method, redirect, signal);
      if (redirectedResp) {
        return redirectedResp;
      }
    }

    const headers = serializeHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body =
      typeof init?.body === 'string'
        ? init.body
        : init?.body == null
          ? null
          : String(init.body);

    try {
      return await portFetch(url, method, headers, body, credentials, redirect, signal);
    } catch (err) {
      if (err instanceof BridgeTabDisconnectedError && !closed && !signal?.aborted) {
        return await portFetch(url, method, headers, body, credentials, redirect, signal);
      }
      // Cross-origin redirect from a Moodle download URL (e.g. objectfs -> S3 without CORS headers)
      // rejects MAIN-world fetch with TypeError; resolve the final S3 URL via SW and stream directly.
      if (
        !triedRedirectResolve &&
        canResolveRedirect &&
        err instanceof TypeError &&
        !(err instanceof BridgeTabDisconnectedError) &&
        !signal?.aborted
      ) {
        const redirectedResp = await tryResolveCrossOriginRedirect(url, method, redirect, signal);
        if (redirectedResp) {
          return redirectedResp;
        }
      }
      throw err;
    }
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    resolvedRedirectCache.clear();
    sameOriginDirectUrls.clear();
    const port = activePort;
    activePort = null;
    if (port) {
      try {
        port.disconnect();
      } catch {
        // ignore
      }
    }
    failAllPending(new DOMException('Moodle bridge closed', 'AbortError'));
    await releaseBridge(activeTabId);
    activeTabId = undefined;
  }

  return {
    fetch: bridgedFetch,
    close,
  };
}
