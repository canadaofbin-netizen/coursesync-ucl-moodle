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
    if (this.active >= this.maxConcurrency) {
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
    }

    this.active++;
    try {
      const jitter =
        this.minJitterMs + Math.floor(Math.random() * Math.max(1, this.maxJitterMs - this.minJitterMs));
      const elapsed = Date.now() - this.lastLaunchAt;
      if (this.lastLaunchAt > 0 && elapsed < jitter) {
        await sleep(jitter - elapsed, signal);
      }
      this.lastLaunchAt = Date.now();
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

export function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (!Number.isNaN(seconds) && seconds >= 0) {
    return Math.min(60_000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.min(60_000, Math.max(0, dateMs - Date.now()));
  }
  return null;
}

export function computeBackoffMs(attempt: number, baseMs = 1000, maxMs = 32_000): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, attempt));
  const jitter = Math.floor(Math.random() * 750);
  return exp + jitter;
}
