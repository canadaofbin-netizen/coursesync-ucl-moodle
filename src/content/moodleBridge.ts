/**
 * Passive same-site fetch bridge for https://moodle.ucl.ac.uk/*
 *
 * Why this exists:
 * Cloudflare on moodle.ucl.ac.uk sets `cf_clearance` and `__cf_bm` with Chrome CHIPS
 * (`Partitioned`, topLevelSite = https://ucl.ac.uk). Requests initiated from `chrome-extension://`
 * (Service Worker / Offscreen) do not carry `https://ucl.ac.uk`-partitioned cookies and therefore
 * fail with HTTP 403 `cf-mitigated: challenge` even when the user is already signed in and verified.
 *
 * This isolated-world content script relays strictly `https://moodle.ucl.ac.uk/*` requests from
 * CourseSync's offscreen sync engine to our sibling MAIN-world script (`content/moodleMainFetch.js`)
 * over a private `MessageChannel`, so POST `/lib/ajax/service.php` and HTML GET requests carry
 * genuine `Origin: https://moodle.ucl.ac.uk`, `Sec-Fetch-Site: same-origin`, and CHIPS cookies.
 *
 * Performs ZERO DOM mutation, ZERO polling, and ZERO background work until contacted.
 */

const MOODLE_ORIGIN = 'https://moodle.ucl.ac.uk';
const MAIN_BRIDGE_INIT_EVENT = '__COURSESYNC_MAIN_BRIDGE_PORT__';
const CHUNK_SIZE_BYTES = 512 * 1024; // 512 KiB chunks keep Port messages fast & memory-bounded
const MAX_IN_FLIGHT_CHUNKS = 4;
const FRESH_DOC_MAX_AGE_MS = 60_000;
const MAIN_PING_TIMEOUT_MS = 1_000;
const PAGE_LOADED_AT_MS = Date.now();
/** Consume-once guard: freshly navigated DOM fast-path can be served at most ONCE per page load. */
let freshDocConsumed = false;

function normalizeUrlNoHash(rawUrl: string): string {
  try {
    const u = new URL(rawUrl, MOODLE_ORIGIN);
    u.hash = '';
    return u.toString();
  } catch {
    return rawUrl;
  }
}

function isCloudflareTitle(title: string): boolean {
  return /just a moment|attention required|checking your browser|security check/i.test(title);
}

/**
 * Lightweight sesskey & logged-in check (avoids serializing full `documentElement.innerHTML` on
 * every 400ms ping, and rejects logged-out pages with `"userid":0` or login forms).
 */
function pageHasSesskey(): boolean {
  try {
    if (document.body?.id === 'page-login-index') return false;
    if (document.querySelector('form[action*="/login/"]')) return false;

    let foundSesskey = false;
    const scripts = document.scripts;
    if (scripts && scripts.length > 0) {
      for (let i = 0; i < scripts.length; i++) {
        const txt = scripts[i].textContent ?? '';
        if (!txt || !txt.includes('sesskey')) continue;
        if (/"userid"\s*:\s*0(?:\s*,|\s*})/.test(txt)) return false;
        if (/"sesskey"\s*:\s*"[^"]+"/.test(txt)) {
          foundSesskey = true;
        }
      }
      if (foundSesskey) return true;
    }

    // Minimal fallback for test DOMs without <script> tags
    const bodyText = document.body?.textContent ?? '';
    if (bodyText.includes('sesskey')) {
      if (/"userid"\s*:\s*0(?:\s*,|\s*})/.test(bodyText)) return false;
      return /"sesskey"\s*:\s*"[^"]+"/.test(bodyText);
    }
    return false;
  } catch {
    return false;
  }
}

type BridgeIncomingMessage =
  | { type: 'MOODLE_BRIDGE_PING' }
  | { type: 'MOODLE_BRIDGE_CONNECT'; bridgeId: string };

type BridgePortRequest =
  | {
      type: 'FETCH';
      reqId: string;
      url: string;
      method?: string;
      headers?: Array<[string, string]>;
      body?: string | null;
      credentials?: RequestCredentials;
      redirect?: RequestRedirect;
    }
  | { type: 'ABORT'; reqId: string }
  | { type: 'PULL'; reqId: string };

type MainChannelEvent =
  | { type: 'PONG'; reqId: string }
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
  | { type: 'CHUNK'; reqId: string; buffer: ArrayBuffer }
  | { type: 'END'; reqId: string }
  | { type: 'ERROR'; reqId: string; name: string; message: string };

function uint8ToBase64(bytes: Uint8Array): string {
  // Encode in 32 KiB slices to avoid call-stack limits on String.fromCharCode
  let binary = '';
  const sliceSize = 0x8000;
  for (let i = 0; i < bytes.length; i += sliceSize) {
    const sub = bytes.subarray(i, Math.min(i + sliceSize, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function isAllowedMoodleUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl, MOODLE_ORIGIN);
    return u.origin === MOODLE_ORIGIN;
  } catch {
    return false;
  }
}

function safePost(port: chrome.runtime.Port, msg: unknown): boolean {
  try {
    port.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}

interface MainBridgeChannel {
  port: MessagePort;
  ready: boolean;
  listeners: Map<string, (ev: MainChannelEvent) => void>;
}

let cachedMainChannel: MainBridgeChannel | null = null;
let mainPingSeq = 0;

function getOrCreateMainChannel(): MainBridgeChannel {
  if (cachedMainChannel) return cachedMainChannel;

  const channel = new MessageChannel();
  const state: MainBridgeChannel = {
    port: channel.port1,
    ready: false,
    listeners: new Map(),
  };

  channel.port1.onmessage = (ev: MessageEvent<MainChannelEvent>) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object' || typeof msg.reqId !== 'string') return;
    const handler = state.listeners.get(msg.reqId);
    if (handler) handler(msg);
  };
  channel.port1.start();

  window.postMessage({ type: MAIN_BRIDGE_INIT_EVENT }, MOODLE_ORIGIN, [channel.port2]);
  cachedMainChannel = state;
  return state;
}

async function pingMainBridge(): Promise<boolean> {
  if (cachedMainChannel?.ready) return true;
  const ch = getOrCreateMainChannel();
  const reqId = `ping-${++mainPingSeq}`;

  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      ch.listeners.delete(reqId);
      // Reset unready channel on timeout so the next retry creates a fresh MessageChannel
      // after `moodleMainFetch.js` has bound its window message listener.
      if (!ch.ready && cachedMainChannel === ch) {
        cachedMainChannel = null;
        try {
          ch.port.close();
        } catch {
          // Ignore
        }
      }
      resolve(false);
    }, MAIN_PING_TIMEOUT_MS);

    ch.listeners.set(reqId, (ev) => {
      if (ev.type !== 'PONG') return;
      clearTimeout(timer);
      ch.listeners.delete(reqId);
      ch.ready = true;
      resolve(true);
    });

    ch.port.postMessage({ type: 'PING', reqId });
  });
}

function attachBridgePort(bridgeId: string): void {
  const port = chrome.runtime.connect({ name: `coursesync-moodle-bridge:${bridgeId}` });
  const activeAborts = new Map<string, () => void>();
  const activePullers = new Map<string, () => void>();
  let disconnected = false;

  port.onDisconnect.addListener(() => {
    disconnected = true;
    for (const abortFn of activeAborts.values()) {
      abortFn();
    }
    activeAborts.clear();
    activePullers.clear();
  });

  port.onMessage.addListener((raw: unknown) => {
    const msg = raw as BridgePortRequest | null;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ABORT') {
      activePullers.delete(msg.reqId);
      const abortFn = activeAborts.get(msg.reqId);
      if (abortFn) {
        activeAborts.delete(msg.reqId);
        abortFn();
      }
      return;
    }

    if (msg.type === 'PULL') {
      activePullers.get(msg.reqId)?.();
      return;
    }

    if (msg.type === 'FETCH') {
      void handlePortFetch(port, msg, activeAborts, activePullers, () => disconnected);
    }
  });
}

async function handlePortFetch(
  port: chrome.runtime.Port,
  msg: Extract<BridgePortRequest, { type: 'FETCH' }>,
  activeAborts: Map<string, () => void>,
  activePullers: Map<string, () => void>,
  isDisconnected: () => boolean
): Promise<void> {
  const { reqId } = msg;
  if (!isAllowedMoodleUrl(msg.url)) {
    safePost(port, {
      type: 'ERROR',
      reqId,
      name: 'TypeError',
      message: 'Refused non-Moodle URL in moodleBridge',
    });
    return;
  }

  const method = (msg.method ?? 'GET').toUpperCase();

  // Consume-once fast-path for freshly navigated Moodle document (e.g. initial preflight GET
  // /my/courses.php on the tab we just loaded). Always bypassed for `redirect: 'manual'` and
  // consumed after first use so offline/session-expiry/invalidsesskey re-probes hit the network.
  if (
    !freshDocConsumed &&
    method === 'GET' &&
    (msg.redirect ?? 'follow') !== 'manual' &&
    normalizeUrlNoHash(msg.url) === normalizeUrlNoHash(location.href) &&
    Date.now() - PAGE_LOADED_AT_MS <= FRESH_DOC_MAX_AGE_MS &&
    document.readyState !== 'loading' &&
    !isCloudflareTitle(document.title) &&
    pageHasSesskey()
  ) {
    freshDocConsumed = true;
    const htmlBytes = new TextEncoder().encode('<!DOCTYPE html>\n' + document.documentElement.outerHTML);
    if (
      safePost(port, {
        type: 'HEAD',
        reqId,
        status: 200,
        statusText: 'OK',
        url: location.href,
        responseType: 'basic',
        redirected: false,
        headers: [['content-type', 'text/html; charset=utf-8']],
      })
    ) {
      for (let offset = 0; offset < htmlBytes.byteLength; offset += CHUNK_SIZE_BYTES) {
        const slice = htmlBytes.subarray(offset, Math.min(offset + CHUNK_SIZE_BYTES, htmlBytes.byteLength));
        if (!safePost(port, { type: 'CHUNK', reqId, b64: uint8ToBase64(slice) })) return;
      }
      safePost(port, { type: 'END', reqId });
    }
    return;
  }

  // Prefer MAIN-world fetch relay so POST /lib/ajax/service.php and GETs send genuine
  // Origin: https://moodle.ucl.ac.uk and Sec-Fetch-Site: same-origin.
  const mainReady = await pingMainBridge();
  if (isDisconnected()) return;

  if (mainReady && cachedMainChannel) {
    const ch = cachedMainChannel;
    const relayId = `m-${reqId}-${Date.now()}`;
    let finished = false;

    const cleanup = () => {
      if (finished) return;
      finished = true;
      ch.listeners.delete(relayId);
      activeAborts.delete(reqId);
      activePullers.delete(reqId);
    };

    activeAborts.set(reqId, () => {
      cleanup();
      try {
        ch.port.postMessage({ type: 'ABORT', reqId: relayId });
      } catch {
        // Ignore
      }
    });
    activePullers.set(reqId, () => {
      if (finished) return;
      try {
        ch.port.postMessage({ type: 'PULL', reqId: relayId });
      } catch {
        // Ignore
      }
    });

    await new Promise<void>((resolve) => {
      ch.listeners.set(relayId, (ev) => {
        if (finished || isDisconnected()) {
          cleanup();
          resolve();
          return;
        }
        if (ev.type === 'HEAD') {
          if (
            !safePost(port, {
              type: 'HEAD',
              reqId,
              status: ev.status,
              statusText: ev.statusText,
              url: ev.url,
              responseType: ev.responseType,
              redirected: ev.redirected,
              headers: ev.headers,
            })
          ) {
            cleanup();
            try {
              ch.port.postMessage({ type: 'ABORT', reqId: relayId });
            } catch {
              // Ignore
            }
            resolve();
          }
          return;
        }
        if (ev.type === 'CHUNK') {
          const bytes = new Uint8Array(ev.buffer);
          if (!safePost(port, { type: 'CHUNK', reqId, b64: uint8ToBase64(bytes) })) {
            cleanup();
            try {
              ch.port.postMessage({ type: 'ABORT', reqId: relayId });
            } catch {
              // Ignore
            }
            resolve();
          }
          return;
        }
        if (ev.type === 'END') {
          cleanup();
          safePost(port, { type: 'END', reqId });
          resolve();
          return;
        }
        if (ev.type === 'ERROR') {
          cleanup();
          safePost(port, { type: 'ERROR', reqId, name: ev.name, message: ev.message });
          resolve();
        }
      });

      try {
        ch.port.postMessage({
          type: 'FETCH',
          reqId: relayId,
          url: msg.url,
          method,
          headers: msg.headers,
          body: msg.body,
          credentials: msg.credentials ?? 'include',
          redirect: msg.redirect ?? 'follow',
        });
      } catch (err) {
        cleanup();
        safePost(port, {
          type: 'ERROR',
          reqId,
          name: err instanceof Error ? err.name : 'Error',
          message: err instanceof Error ? err.message : String(err),
        });
        resolve();
      }
    });
    return;
  }

  // Defensive fallback if MAIN-world relay is unavailable in a test/custom harness
  const ac = new AbortController();
  let unackedChunks = 0;
  let pullWaiter: (() => void) | null = null;
  const wakePullWaiter = () => {
    const w = pullWaiter;
    if (w) {
      pullWaiter = null;
      w();
    }
  };
  activeAborts.set(reqId, () => {
    ac.abort(new DOMException('Aborted by offscreen caller', 'AbortError'));
    wakePullWaiter();
  });
  activePullers.set(reqId, () => {
    unackedChunks = Math.max(0, unackedChunks - 1);
    if (unackedChunks < MAX_IN_FLIGHT_CHUNKS) {
      wakePullWaiter();
    }
  });

  try {
    const init: RequestInit = {
      method,
      credentials: msg.credentials ?? 'include',
      redirect: msg.redirect ?? 'follow',
      signal: ac.signal,
    };
    if (msg.headers && msg.headers.length > 0) {
      init.headers = msg.headers;
    }
    if (msg.body !== undefined && msg.body !== null) {
      init.body = msg.body;
    }

    const resp = await window.fetch(msg.url, init);
    if (isDisconnected() || ac.signal.aborted) {
      await resp.body?.cancel().catch(() => {});
      return;
    }

    const headers: Array<[string, string]> = [];
    resp.headers.forEach((value, key) => {
      headers.push([key, value]);
    });

    if (
      !safePost(port, {
        type: 'HEAD',
        reqId,
        status: resp.status,
        statusText: resp.statusText,
        url: resp.url || msg.url,
        responseType: resp.type,
        redirected: resp.redirected,
        headers,
      })
    ) {
      await resp.body?.cancel().catch(() => {});
      return;
    }

    if (resp.type === 'opaqueredirect' || resp.status === 204 || resp.status === 304 || !resp.body) {
      safePost(port, { type: 'END', reqId });
      return;
    }

    const reader = resp.body.getReader();
    try {
      while (true) {
        if (isDisconnected() || ac.signal.aborted) {
          await reader.cancel().catch(() => {});
          return;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        for (let offset = 0; offset < value.byteLength; offset += CHUNK_SIZE_BYTES) {
          if (unackedChunks >= MAX_IN_FLIGHT_CHUNKS && !isDisconnected() && !ac.signal.aborted) {
            await new Promise<void>((resolve) => {
              pullWaiter = resolve;
            });
          }
          if (isDisconnected() || ac.signal.aborted) {
            await reader.cancel().catch(() => {});
            return;
          }
          const slice = value.subarray(offset, Math.min(offset + CHUNK_SIZE_BYTES, value.byteLength));
          unackedChunks += 1;
          if (!safePost(port, { type: 'CHUNK', reqId, b64: uint8ToBase64(slice) })) {
            await reader.cancel().catch(() => {});
            return;
          }
        }
      }
      safePost(port, { type: 'END', reqId });
    } finally {
      reader.releaseLock();
    }
  } catch (err) {
    if (isDisconnected()) return;
    const name = err instanceof Error || err instanceof DOMException ? err.name : 'Error';
    const message = err instanceof Error || err instanceof DOMException ? err.message : String(err);
    safePost(port, { type: 'ERROR', reqId, name, message });
  } finally {
    activeAborts.delete(reqId);
    activePullers.delete(reqId);
  }
}

function notifySessionReadyOnce(): void {
  try {
    if (location.origin !== MOODLE_ORIGIN) return;
    if (isCloudflareTitle(document.title) || !pageHasSesskey()) return;
    chrome.runtime?.sendMessage?.({ type: 'MOODLE_SESSION_READY' }, () => {
      void chrome.runtime?.lastError;
    });
  } catch {
    // Ignore in test harnesses or unloaded extension contexts
  }
}

const BRIDGE_FLAG = '__coursesyncMoodleBridgeInitialized';
const g = globalThis as Record<string, unknown>;
if (!g[BRIDGE_FLAG]) {
  g[BRIDGE_FLAG] = true;
  chrome.runtime.onMessage.addListener((raw: unknown, _sender, sendResponse) => {
    const msg = raw as BridgeIncomingMessage | null;
    if (!msg || typeof msg !== 'object') return false;

    if (msg.type === 'MOODLE_BRIDGE_PING') {
      void pingMainBridge().then((mainBridgeReady) => {
        sendResponse({
          ok: true,
          origin: location.origin,
          url: location.href,
          title: document.title,
          readyState: document.readyState,
          hasSesskey: pageHasSesskey(),
          mainBridgeReady,
        });
      });
      return true;
    }

    if (msg.type === 'MOODLE_BRIDGE_CONNECT' && typeof msg.bridgeId === 'string' && msg.bridgeId) {
      attachBridgePort(msg.bridgeId);
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', notifySessionReadyOnce, { once: true });
  } else {
    notifySessionReadyOnce();
  }
}
