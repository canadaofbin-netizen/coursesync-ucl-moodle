/**
 * Passive MAIN-world same-origin fetch/XHR relay for https://moodle.ucl.ac.uk/*
 *
 * Why MAIN world (`"world": "MAIN"`, `"run_at": "document_start"`):
 * 1. In Chrome MV3, requests from an isolated-world content script send
 *    `Origin: chrome-extension://<id>` on POST, which Cloudflare rejects with HTTP 403.
 * 2. Running in the page's MAIN world uses the user's existing same-origin Moodle session,
 *    sending `Origin: https://moodle.ucl.ac.uk`, `Sec-Fetch-Site: same-origin`, canonicalized
 *    headers, and Chrome's CHIPS-partitioned `cf_clearance` cookie.
 * 3. Same-origin POST AJAX calls (`/lib/ajax/service.php`) run via `XMLHttpRequest` just like
 *    Moodle's own `core/ajax` client (preserving browser/page hooks and canonical headers),
 *    avoiding intermittent Cloudflare 403 challenges on raw `window.fetch` POSTs.
 *
 * Security & privacy invariants:
 * - Exposes ZERO properties on `window` and performs ZERO DOM mutations or background work.
 * - Strictly refuses any URL whose origin is not `https://moodle.ucl.ac.uk`.
 * - Only responds to `MessagePort` channels transferred by `content/moodleBridge.js`.
 */

(() => {
  const MOODLE_ORIGIN = 'https://moodle.ucl.ac.uk';
  const INIT_EVENT_TYPE = '__COURSESYNC_MAIN_BRIDGE_PORT__';
  const CHUNK_SIZE_BYTES = 512 * 1024;
  const MAX_IN_FLIGHT_CHUNKS = 4;

  if (typeof window === 'undefined' || window.location?.origin !== MOODLE_ORIGIN) {
    return;
  }

  type MainPortRequest =
    | { type: 'PING'; reqId: string }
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

  const CANONICAL_HEADER_NAMES: Record<string, string> = {
    accept: 'Accept',
    'content-type': 'Content-Type',
    'x-requested-with': 'X-Requested-With',
  };

  function canonicalHeaderName(name: string): string {
    return CANONICAL_HEADER_NAMES[name.toLowerCase()] ?? name;
  }

  function isAllowedMoodleUrl(rawUrl: string): boolean {
    try {
      const u = new URL(rawUrl, MOODLE_ORIGIN);
      return u.origin === MOODLE_ORIGIN;
    } catch {
      return false;
    }
  }

  function parseXhrHeaders(rawHeaders: string): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    if (!rawHeaders) return out;
    for (const line of rawHeaders.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim();
      if (key) out.push([key, val]);
    }
    return out;
  }

  function attachChannelPort(port: MessagePort): void {
    const activeAborts = new Map<string, () => void>();
    const activePullers = new Map<string, () => void>();

    const handlePostViaXhr = (msg: Extract<MainPortRequest, { type: 'FETCH' }>): void => {
      const { reqId } = msg;
      const xhr = new XMLHttpRequest();
      let done = false;

      const finish = () => {
        done = true;
        activeAborts.delete(reqId);
      };

      activeAborts.set(reqId, () => {
        if (done) return;
        finish();
        try {
          xhr.abort();
        } catch {
          // Ignore
        }
      });

      try {
        xhr.open((msg.method ?? 'POST').toUpperCase(), msg.url, true);
        xhr.withCredentials = (msg.credentials ?? 'include') !== 'omit';
        xhr.responseType = 'arraybuffer';
        if (msg.headers) {
          for (const [key, value] of msg.headers) {
            xhr.setRequestHeader(canonicalHeaderName(key), value);
          }
        }

        xhr.onload = () => {
          if (done) return;
          finish();
          const finalUrl = xhr.responseURL || msg.url;
          const redirected = Boolean(xhr.responseURL && xhr.responseURL !== msg.url);
          // Preserve `redirect: 'manual'` semantics when Moodle redirected (e.g. session expiry -> /login/)
          if (msg.redirect === 'manual' && redirected) {
            port.postMessage({
              type: 'HEAD',
              reqId,
              status: 0,
              statusText: '',
              url: finalUrl,
              responseType: 'opaqueredirect',
              redirected: false,
              headers: [],
            });
            port.postMessage({ type: 'END', reqId });
            return;
          }

          port.postMessage({
            type: 'HEAD',
            reqId,
            status: xhr.status,
            statusText: xhr.statusText || '',
            url: finalUrl,
            responseType: 'basic',
            redirected,
            headers: parseXhrHeaders(xhr.getAllResponseHeaders()),
          });

          const buf = xhr.response instanceof ArrayBuffer ? xhr.response : new ArrayBuffer(0);
          if (buf.byteLength > 0 && xhr.status !== 204 && xhr.status !== 304) {
            const view = new Uint8Array(buf);
            for (let offset = 0; offset < view.byteLength; offset += CHUNK_SIZE_BYTES) {
              const slice = view.subarray(offset, Math.min(offset + CHUNK_SIZE_BYTES, view.byteLength));
              const copy = new Uint8Array(slice.byteLength);
              copy.set(slice);
              const chunkBuf = copy.buffer;
              port.postMessage({ type: 'CHUNK', reqId, buffer: chunkBuf }, [chunkBuf]);
            }
          }
          port.postMessage({ type: 'END', reqId });
        };

        xhr.onerror = () => {
          if (done) return;
          finish();
          port.postMessage({
            type: 'ERROR',
            reqId,
            name: 'TypeError',
            message: 'Failed to fetch',
          });
        };

        xhr.onabort = () => {
          if (done) return;
          finish();
          port.postMessage({
            type: 'ERROR',
            reqId,
            name: 'AbortError',
            message: 'The operation was aborted.',
          });
        };

        xhr.send(msg.body ?? null);
      } catch (err) {
        if (done) return;
        finish();
        const name = err instanceof Error || err instanceof DOMException ? err.name : 'Error';
        const message = err instanceof Error || err instanceof DOMException ? err.message : String(err);
        port.postMessage({ type: 'ERROR', reqId, name, message });
      }
    };

    const handleFetch = async (msg: Extract<MainPortRequest, { type: 'FETCH' }>): Promise<void> => {
      const { reqId } = msg;
      if (!isAllowedMoodleUrl(msg.url)) {
        port.postMessage({
          type: 'ERROR',
          reqId,
          name: 'TypeError',
          message: 'Refused non-Moodle URL in MAIN fetch bridge',
        });
        return;
      }

      const method = (msg.method ?? 'GET').toUpperCase();
      if (method === 'POST') {
        handlePostViaXhr(msg);
        return;
      }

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
        ac.abort(new DOMException('Aborted by caller', 'AbortError'));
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
          const headerObj: Record<string, string> = {};
          for (const [k, v] of msg.headers) {
            headerObj[canonicalHeaderName(k)] = v;
          }
          init.headers = headerObj;
        }
        if (msg.body !== undefined && msg.body !== null) {
          init.body = msg.body;
        }

        // Use current page window.fetch so legitimate page/browser hooks stay intact.
        const resp = await window.fetch(msg.url, init);
        if (ac.signal.aborted) {
          await resp.body?.cancel().catch(() => {});
          return;
        }

        const headers: Array<[string, string]> = [];
        resp.headers.forEach((value, key) => {
          headers.push([key, value]);
        });

        port.postMessage({
          type: 'HEAD',
          reqId,
          status: resp.status,
          statusText: resp.statusText,
          url: resp.url || msg.url,
          responseType: resp.type,
          redirected: resp.redirected,
          headers,
        });

        if (resp.type === 'opaqueredirect' || resp.status === 204 || resp.status === 304 || !resp.body) {
          port.postMessage({ type: 'END', reqId });
          return;
        }

        const reader = resp.body.getReader();
        try {
          while (true) {
            if (ac.signal.aborted) {
              await reader.cancel().catch(() => {});
              return;
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;

            for (let offset = 0; offset < value.byteLength; offset += CHUNK_SIZE_BYTES) {
              if (unackedChunks >= MAX_IN_FLIGHT_CHUNKS && !ac.signal.aborted) {
                await new Promise<void>((resolve) => {
                  pullWaiter = resolve;
                });
              }
              if (ac.signal.aborted) {
                await reader.cancel().catch(() => {});
                return;
              }
              const slice = value.subarray(offset, Math.min(offset + CHUNK_SIZE_BYTES, value.byteLength));
              const copy = new Uint8Array(slice.byteLength);
              copy.set(slice);
              const buf = copy.buffer;
              unackedChunks += 1;
              port.postMessage({ type: 'CHUNK', reqId, buffer: buf }, [buf]);
            }
          }
          port.postMessage({ type: 'END', reqId });
        } finally {
          reader.releaseLock();
        }
      } catch (err) {
        const name = err instanceof Error || err instanceof DOMException ? err.name : 'Error';
        const message = err instanceof Error || err instanceof DOMException ? err.message : String(err);
        try {
          port.postMessage({ type: 'ERROR', reqId, name, message });
        } catch {
          // Port closed
        }
      } finally {
        activeAborts.delete(reqId);
        activePullers.delete(reqId);
      }
    };

    port.onmessage = (ev: MessageEvent<MainPortRequest>) => {
      const msg = ev.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'PING') {
        port.postMessage({ type: 'PONG', reqId: msg.reqId });
        return;
      }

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
        void handleFetch(msg);
      }
    };

    port.start();
  }

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window || event.origin !== MOODLE_ORIGIN) return;
    const data = event.data as { type?: string } | null;
    if (!data || data.type !== INIT_EVENT_TYPE) return;
    const port = event.ports?.[0];
    if (!port) return;
    attachChannelPort(port);
  });
})();
