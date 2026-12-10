import { HEARTBEAT_INTERVAL_MS } from './constants';
import type { OffscreenCommand, SwRpcRequest, UiToSwMessage } from './types';

export const KEEPALIVE_PORT_NAME = 'coursesync-offscreen-keepalive';
/** A heartbeat port must stay connected this long before reconnect backoff resets. */
export const HEARTBEAT_STABLE_RESET_MS = 10_000;

export async function callSwRpc<T = unknown>(message: SwRpcRequest): Promise<T> {
  return chrome.runtime.sendMessage(message) as Promise<T>;
}

export interface UiMessageFailure {
  ok: false;
  error: string;
  /** True when the background never answered (port closed, SW restarted, or timeout). */
  noResponse: true;
}

const TIMED_OUT = Symbol('timed_out');

export const UI_NO_RESPONSE_ERROR =
  'The extension background did not respond (it may have restarted). Please try again.';

/**
 * Sends a UI command to the Service Worker. Never rejects: a closed message port, missing
 * receiver, `undefined` response, or timeout resolves to a {@link UiMessageFailure} so callers can
 * show a message instead of leaving an unhandled rejection. The failure object is returned in
 * place of `T`, so response types should model optional `ok` / `error` fields.
 */
export async function sendUiMessage<T = unknown>(
  message: UiToSwMessage,
  opts: { timeoutMs?: number; noResponseError?: string } = {}
): Promise<T> {
  const failure = (error?: string): T => {
    const f: UiMessageFailure = {
      ok: false,
      error: error ?? opts.noResponseError ?? UI_NO_RESPONSE_ERROR,
      noResponse: true,
    };
    return f as unknown as T;
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const send = Promise.resolve(chrome.runtime.sendMessage(message) as Promise<T | undefined>);
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      // Suppress late rejections if the timeout wins the race.
      send.catch(() => {});
    }
    const res =
      opts.timeoutMs && opts.timeoutMs > 0
        ? await Promise.race([
            send,
            new Promise<typeof TIMED_OUT>((resolve) => {
              timer = setTimeout(() => resolve(TIMED_OUT), opts.timeoutMs);
            }),
          ])
        : await send;
    if (res === TIMED_OUT) return failure();
    if (res === undefined || res === null) return failure();
    return res as T;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/message port closed|Receiving end does not exist|Extension context invalidated/i.test(msg)) {
      return failure();
    }
    return failure(msg);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function sendOffscreenCommand<T = unknown>(command: OffscreenCommand): Promise<T> {
  return chrome.runtime.sendMessage(command) as Promise<T>;
}

/**
 * Maintains a reconnectable heartbeat port from Offscreen -> Service Worker.
 * Sends a lightweight ping every 20s to reset Chrome's 30s SW idle timer without
 * aborting long-running syncs if Chrome restarts the Service Worker.
 */
export class OffscreenHeartbeat {
  private port: chrome.runtime.Port | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private active = false;
  private reconnectAttempt = 0;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;

  start(): void {
    if (this.active) return;
    this.active = true;
    this.connect();
  }

  stop(): void {
    this.active = false;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearStableTimer();
    if (this.port) {
      try {
        this.port.disconnect();
      } catch {
        // Ignore
      }
      this.port = null;
    }
  }

  private connect(): void {
    if (!this.active) return;
    try {
      const port = chrome.runtime.connect({ name: KEEPALIVE_PORT_NAME });
      this.port = port;
      // Reset backoff only once the port has stayed up for a while; resetting right after
      // connect() would keep the backoff at its minimum during a reconnect storm.
      this.clearStableTimer();
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null;
        if (this.port === port) this.reconnectAttempt = 0;
      }, HEARTBEAT_STABLE_RESET_MS);

      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        try {
          port.postMessage({ type: 'PING', ts: Date.now() });
        } catch {
          // Disconnect handler will reconnect
        }
      }, HEARTBEAT_INTERVAL_MS);

      port.onDisconnect.addListener(() => {
        this.clearStableTimer();
        if (this.pingTimer) {
          clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        this.port = null;
        if (!this.active) return;
        const backoff = Math.min(5000, 300 * Math.pow(2, this.reconnectAttempt++));
        this.reconnectTimer = setTimeout(() => this.connect(), backoff);
      });
    } catch {
      if (!this.active) return;
      const backoff = Math.min(5000, 300 * Math.pow(2, this.reconnectAttempt++));
      this.reconnectTimer = setTimeout(() => this.connect(), backoff);
    }
  }

  private clearStableTimer(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  /** Exposed for tests. */
  get currentReconnectAttempt(): number {
    return this.reconnectAttempt;
  }
}
