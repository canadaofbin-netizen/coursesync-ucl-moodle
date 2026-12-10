import {
  RATE_LIMIT_MAX_CONCURRENCY,
  RATE_LIMIT_MAX_JITTER_MS,
  RATE_LIMIT_MIN_JITTER_MS,
} from '../shared/constants';

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class RateLimiter {
  private active = 0;
  private queue: Array<() => void> = [];
  private lastLaunchAt = 0;

  constructor(
    private readonly maxConcurrency = RATE_LIMIT_MAX_CONCURRENCY,
    private readonly minJitterMs = RATE_LIMIT_MIN_JITTER_MS,
    private readonly maxJitterMs = RATE_LIMIT_MAX_JITTER_MS
  ) {}

  async schedule<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    // Queue behind existing waiters too (FIFO), so a new caller can never jump a handed-over slot.
    if (this.active >= this.maxConcurrency || this.queue.length > 0) {
      // On resolve, the releasing task has handed its slot to us directly (`active` unchanged).
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.queue.indexOf(release);
          if (idx >= 0) this.queue.splice(idx, 1);
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        const release = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.queue.push(release);
      });
    } else {
      this.active++;
    }

    try {
      const jitter =
        this.minJitterMs + Math.floor(Math.random() * Math.max(1, this.maxJitterMs - this.minJitterMs));
      // Reserve the launch time synchronously so parallel slots are spaced by the jitter gap
      // instead of all reading the same `lastLaunchAt`.
      const now = Date.now();
      const launchAt = this.lastLaunchAt > 0 ? Math.max(now, this.lastLaunchAt + jitter) : now;
      this.lastLaunchAt = launchAt;
      if (launchAt > now) {
        await sleep(launchAt - now, signal);
      } else if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) {
        next(); // hand the slot over directly
      } else {
        this.active--;
      }
    }
  }
}

/** Retry-After floor: `0`/past dates must not cause a hot retry loop. */
export const RETRY_AFTER_MIN_MS = 500;
/** Retry-After ceiling: never park a sync for longer than this on one response. */
export const RETRY_AFTER_MAX_MS = 60_000;

/**
 * Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) into milliseconds, clamped to
 * [RETRY_AFTER_MIN_MS, RETRY_AFTER_MAX_MS]. Returns null for missing, blank, or unparseable values
 * so callers fall back to exponential backoff.
 */
export function parseRetryAfterMs(headerValue: string | null): number | null {
  if (headerValue == null) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const clamp = (ms: number) => Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, Math.round(ms)));
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return clamp(Number(trimmed) * 1000);
  }
  // HTTP-date always contains a weekday/month name; skip bare numbers like `-5` that Date.parse accepts
  if (!/[A-Za-z]/.test(trimmed)) return null;
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return clamp(dateMs - Date.now());
  }
  return null;
}

export function computeBackoffMs(attempt: number, baseMs = 1000, maxMs = 32_000): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, attempt));
  const jitter = Math.floor(Math.random() * 750);
  return exp + jitter;
}
