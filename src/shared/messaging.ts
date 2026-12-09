import { HEARTBEAT_INTERVAL_MS } from './constants';
import type { OffscreenCommand, SwRpcRequest, UiToSwMessage } from './types';

export const KEEPALIVE_PORT_NAME = 'coursesync-offscreen-keepalive';

export async function callSwRpc<T = unknown>(message: SwRpcRequest): Promise<T> {
  return chrome.runtime.sendMessage(message) as Promise<T>;
}

export async function sendUiMessage<T = unknown>(message: UiToSwMessage): Promise<T> {
  return chrome.runtime.sendMessage(message) as Promise<T>;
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
      this.reconnectAttempt = 0;

      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        try {
          port.postMessage({ type: 'PING', ts: Date.now() });
        } catch {
          // Disconnect handler will reconnect
        }
      }, HEARTBEAT_INTERVAL_MS);

      port.onDisconnect.addListener(() => {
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
}
