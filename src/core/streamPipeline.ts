import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import {
  FETCH_TIMEOUT_MS,
  HTML_STREAM_HEADER_BYTES,
  LARGE_MEDIA_EXTENSIONS,
  STREAM_HEADER_BYTES,
  STREAM_STALL_TIMEOUT_MS,
  resolveFetch,
} from '../shared/constants';
import type { SyncJournalEntry } from '../shared/types';
import type { StreamSource } from '../storage/adapter';
import { extractS3ObjectKey, resolveFilenameFromResponse, splitFilenameExt } from './filenameResolver';
import { validateHeaderBytes } from './magicByteValidator';
import {
  BridgeTabDisconnectedError,
  ExternalRedirectError,
  SyncAuthError,
  SyncNetworkError,
  createTimeoutController,
  disambiguateFetchError,
  isCloudflareChallengeResponse,
  isLoginUrl,
  isMoodleActionRequiredUrl,
  isStrongMoodleLoginPageHtml,
} from './sessionDetector';
import type { TimeoutController } from './sessionDetector';

export interface ResourceProbeResult {
  status: 'ok' | 'external_redirect' | 'not_found' | 'error';
  finalUrl: string;
  resolvedFilename: string | null;
  s3ObjectKey: string | null;
  etag: string | null;
  lastModified: string | null;
  httpContentLength: number | null;
  mimeType: string;
  httpStatus?: number;
}

export interface OpenedDownloadStream {
  source: StreamSource;
  finalUrl: string;
  resolvedFilename: string;
  s3ObjectKey: string | null;
  etag: string | null;
  lastModified: string | null;
  httpContentLength: number | null;
}

export class IncrementalSha256 {
  private readonly hash = sha256.create();
  private bytes = 0;

  update(chunk: Uint8Array): void {
    this.hash.update(chunk);
    this.bytes += chunk.byteLength;
  }

  digestHex(): string {
    return bytesToHex(this.hash.digest());
  }

  getBytesHashed(): number {
    return this.bytes;
  }
}

export function computeStringSha256(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return bytesToHex(sha256(bytes));
}

function concatUint8Arrays(chunks: Uint8Array[], totalLen: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export interface SplitStreamHeaderOptions {
  /** Aborts header buffering and the continuation stream reads. */
  signal?: AbortSignal;
  /** Max idle time per read before the stream is cancelled with `SyncNetworkError`. `<= 0` disables. */
  stallTimeoutMs?: number;
  /**
   * Called exactly once when the underlying body is finished: EOF, read error, stall, abort,
   * or `restStream.cancel()`. Lets callers release per-request resources (timeouts, listeners).
   */
  onFinish?: () => void;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

/**
 * Buffers only the first `>= minBytes` (default 1024 B) from a `ReadableStream`
 * and returns a continuation `ReadableStream` for the remaining unread bytes.
 * Guarantees magic-byte validation happens BEFORE any destination file is created.
 * Every read (header phase and continuation) is guarded by `readWithStallTimeout`.
 */
export async function splitStreamHeader(
  body: ReadableStream<Uint8Array>,
  minBytes = STREAM_HEADER_BYTES,
  options: SplitStreamHeaderOptions = {}
): Promise<{ headerChunk: Uint8Array; restStream: ReadableStream<Uint8Array> | null }> {
  const { signal, onFinish } = options;
  const stallTimeoutMs = options.stallTimeoutMs ?? STREAM_STALL_TIMEOUT_MS;
  const reader = body.getReader();
  const buffered: Uint8Array[] = [];
  let total = 0;
  let reachedEof = false;
  let finished = false;

  const finish = () => {
    if (finished) return;
    finished = true;
    try {
      reader.releaseLock();
    } catch {
      // Lock already released or a read is still settling; nothing else to clean up
    }
    onFinish?.();
  };

  try {
    while (total < minBytes) {
      const { done, value } = await readWithStallTimeout(reader, stallTimeoutMs, signal);
      if (done) {
        reachedEof = true;
        break;
      }
      if (value && value.byteLength > 0) {
        buffered.push(value);
        total += value.byteLength;
      }
    }
  } catch (err) {
    await reader.cancel(err).catch(() => {});
    finish();
    throw err;
  }

  const headerChunk = concatUint8Arrays(buffered, total);

  if (reachedEof) {
    finish();
    return { headerChunk, restStream: null };
  }

  const restStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // Loop until a non-empty chunk or EOF: resolving pull() without enqueueing would
        // leave a consumer's pending read() waiting forever on zero-length chunks.
        while (true) {
          const { done, value } = await readWithStallTimeout(reader, stallTimeoutMs, signal);
          if (done) {
            controller.close();
            finish();
            return;
          }
          if (value && value.byteLength > 0) {
            controller.enqueue(value);
            return;
          }
        }
      } catch (err) {
        controller.error(err);
        finish();
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        finish();
      }
    },
  });

  return { headerChunk, restStream };
}

async function readBodyTextSnippet(resp: Response, maxBytes = 8192, signal?: AbortSignal): Promise<string> {
  try {
    if (!resp.body) {
      const text = await resp.text();
      return text.slice(0, maxBytes);
    }
    const { headerChunk, restStream } = await splitStreamHeader(resp.body, maxBytes, { signal });
    await restStream?.cancel().catch(() => {});
    return new TextDecoder('utf-8', { fatal: false }).decode(headerChunk);
  } catch {
    return '';
  }
}

/**
 * Reads one chunk, rejecting with `SyncNetworkError` if no data arrives within `timeoutMs`
 * or with the abort reason if `signal` aborts first. Either way the reader is cancelled so the
 * underlying connection is released. Use for every `reader.read()` on a network body.
 */
export async function readWithStallTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = STREAM_STALL_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal?.aborted) {
    void reader.cancel(signal.reason).catch(() => {});
    throw abortReason(signal);
  }
  if (timeoutMs <= 0 && !signal) return reader.read();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  try {
    const racers: Array<Promise<ReadableStreamReadResult<Uint8Array>>> = [reader.read()];
    if (timeoutMs > 0) {
      racers.push(
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // Reject BEFORE cancelling: cancel() resolves the pending read() with `done: true`
            // synchronously, which would otherwise win the race and look like a clean EOF.
            reject(new SyncNetworkError(`Download stream stalled for ${Math.round(timeoutMs / 1000)}s`));
            void reader.cancel().catch(() => {});
          }, timeoutMs);
        })
      );
    }
    if (signal) {
      racers.push(
        new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(abortReason(signal));
            void reader.cancel(signal.reason).catch(() => {});
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      );
    }
    return await Promise.race(racers);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * A `StreamSource` returned by `openValidatedDownloadStream`. Callers that decide NOT to consume
 * it (file already exists, quota error, dedupe skip ...) MUST call `cancel()` so the HTTP body is
 * released. `cancel()` is safe to call at any time, including after a reader was acquired or the
 * stream was fully consumed.
 */
export interface CancellableStreamSource extends StreamSource {
  cancel(reason?: unknown): Promise<void>;
}

/** Cancels any `StreamSource`: uses `source.cancel()` when present, else `restStream.cancel()`. */
export async function cancelStreamSource(source: StreamSource, reason?: unknown): Promise<void> {
  const maybe = source as Partial<CancellableStreamSource>;
  if (typeof maybe.cancel === 'function') {
    await maybe.cancel(reason).catch(() => {});
    return;
  }
  await source.restStream?.cancel(reason).catch(() => {});
}

/**
 * Helper to iterate every chunk of a `StreamSource` (headerChunk followed by restStream)
 * while computing incremental SHA-256 without loading the file into RAM.
 * On ANY failure (abort, `onChunk` throwing, stall) the remaining stream is cancelled.
 */
export async function consumeStreamWithHash(
  source: StreamSource,
  onChunk: (chunk: Uint8Array) => Promise<void>,
  signal?: AbortSignal,
  stallTimeoutMs = STREAM_STALL_TIMEOUT_MS
): Promise<{ sha256: string; bytesWritten: number }> {
  const hasher = new IncrementalSha256();

  try {
    if (signal?.aborted) throw abortReason(signal);
    if (source.headerChunk.byteLength > 0) {
      hasher.update(source.headerChunk);
      await onChunk(source.headerChunk);
    }
  } catch (err) {
    await cancelStreamSource(source, err);
    throw err;
  }

  if (source.restStream) {
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      reader = source.restStream.getReader();
    } catch (err) {
      await cancelStreamSource(source, err);
      throw err;
    }
    try {
      while (true) {
        if (signal?.aborted) {
          throw abortReason(signal);
        }
        const { done, value } = await readWithStallTimeout(reader, stallTimeoutMs, signal);
        if (done) break;
        if (value && value.byteLength > 0) {
          hasher.update(value);
          await onChunk(value);
        }
      }
    } catch (err) {
      await reader.cancel(err).catch(() => {});
      throw err;
    } finally {
      reader.releaseLock();
    }
  }

  return { sha256: hasher.digestHex(), bytesWritten: hasher.getBytesHashed() };
}

function parseContentLength(headers: Headers): number | null {
  const raw = headers.get('content-length');
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Performs a zero-body aborted-GET metadata probe (NEVER HTTP HEAD against S3 presigned URLs!).
 * Clean teardown order: read headers -> `await response.body?.cancel()` -> `controller.abort()`.
 */
export async function probeResourceMetadata(
  url: string,
  fetchImpl?: typeof fetch,
  parentSignal?: AbortSignal,
  fallbackName?: string
): Promise<ResourceProbeResult> {
  const safeFetch = resolveFetch(fetchImpl);
  const { controller, signal, cleanup } = createTimeoutController(parentSignal, FETCH_TIMEOUT_MS);

  try {
    const resp = await safeFetch(url, {
      method: 'GET',
      credentials: 'include',
      redirect: 'follow',
      signal,
    });

    const finalUrl = resp.url || url;
    const status = resp.status;
    const etag = resp.headers.get('etag');
    const lastModified = resp.headers.get('last-modified');
    const httpContentLength = parseContentLength(resp.headers);
    const contentDisposition = resp.headers.get('content-disposition');
    const mimeType = resp.headers.get('content-type') || 'application/octet-stream';

    if (isCloudflareChallengeResponse(status, resp.headers)) {
      await resp.body?.cancel().catch(() => {});
      controller.abort();
      throw new SyncAuthError('needs_verification', finalUrl, 'Cloudflare challenge on probe');
    }

    if (status === 403 || status === 503) {
      const snippet = await readBodyTextSnippet(resp, 8192, signal);
      controller.abort();
      if (isCloudflareChallengeResponse(status, resp.headers, snippet)) {
        throw new SyncAuthError('needs_verification', finalUrl, 'Cloudflare challenge on probe');
      }
      if (status === 503) {
        throw new SyncNetworkError(`UCL Moodle temporarily unavailable on probe (HTTP 503)`, 503);
      }
      return {
        status: 'error',
        finalUrl,
        resolvedFilename: null,
        s3ObjectKey: null,
        etag,
        lastModified,
        httpContentLength,
        mimeType,
        httpStatus: status,
      };
    }

    if (status === 401 || isLoginUrl(finalUrl)) {
      await resp.body?.cancel().catch(() => {});
      controller.abort();
      throw new SyncAuthError('needs_login', finalUrl, 'Moodle session expired during resource probe');
    }

    if (isMoodleActionRequiredUrl(finalUrl)) {
      await resp.body?.cancel().catch(() => {});
      controller.abort();
      throw new SyncAuthError(
        'needs_action',
        finalUrl,
        'UCL Moodle requires you to complete an action in the browser (e.g. policy or MFA)'
      );
    }

    if (status === 429 || status >= 500) {
      await resp.body?.cancel().catch(() => {});
      controller.abort();
      throw new SyncNetworkError(`Transient HTTP ${status} during resource probe`, status);
    }

    // Cancel body FIRST, then abort controller cleanly
    await resp.body?.cancel().catch(() => {});
    controller.abort();

    if (status === 404 || status === 410) {
      return {
        status: 'not_found',
        finalUrl,
        resolvedFilename: null,
        s3ObjectKey: null,
        etag,
        lastModified,
        httpContentLength,
        mimeType,
        httpStatus: status,
      };
    }
    if (!resp.ok) {
      return {
        status: 'error',
        finalUrl,
        resolvedFilename: null,
        s3ObjectKey: null,
        etag,
        lastModified,
        httpContentLength,
        mimeType,
        httpStatus: status,
      };
    }

    const resolvedFilename = resolveFilenameFromResponse({
      contentDispositionHeader: contentDisposition,
      finalUrl,
      fallbackName,
    });

    return {
      status: 'ok',
      finalUrl,
      resolvedFilename,
      s3ObjectKey: extractS3ObjectKey(finalUrl),
      etag,
      lastModified,
      httpContentLength,
      mimeType,
      httpStatus: status,
    };
  } catch (err) {
    if (err instanceof SyncAuthError || err instanceof SyncNetworkError) throw err;
    if (parentSignal?.aborted) throw err;
    if (err instanceof ExternalRedirectError) {
      return {
        status: 'external_redirect',
        finalUrl: err.targetUrl || url,
        resolvedFilename: null,
        s3ObjectKey: null,
        etag: null,
        lastModified: null,
        httpContentLength: null,
        mimeType: 'text/html',
      };
    }
    if (err instanceof BridgeTabDisconnectedError) {
      throw new SyncNetworkError(err.message);
    }

    // Catch-path MV3 disambiguation for unpermitted cross-origin redirect TypeErrors
    const disambig = await disambiguateFetchError(url, safeFetch, parentSignal);
    if (disambig.status === 'NEEDS_LOGIN' || disambig.status === 'NEEDS_ACTION') {
      throw new SyncAuthError(disambig.status === 'NEEDS_ACTION' ? 'needs_action' : 'needs_login', disambig.url, disambig.detail ?? 'Session expired');
    }
    if (disambig.status === 'NEEDS_VERIFICATION') {
      throw new SyncAuthError('needs_verification', disambig.url, disambig.detail ?? 'Challenge detected');
    }
    if (disambig.status === 'OFFLINE_OR_NETWORK_ERROR') {
      throw new SyncNetworkError(disambig.detail ?? 'Network error during resource probe', disambig.httpStatus);
    }
    if (disambig.status === 'EXTERNAL_REDIRECT') {
      return {
        status: 'external_redirect',
        finalUrl: url,
        resolvedFilename: null,
        s3ObjectKey: null,
        etag: null,
        lastModified: null,
        httpContentLength: null,
        mimeType: 'text/html',
      };
    }
    throw err;
  } finally {
    cleanup();
  }
}

/**
 * Detects whether a lecturer replaced a file in-place under the same Moodle `resource_id`.
 * Compares HTTP `Content-Length` strictly against previous HTTP `Content-Length` (never local bytesWritten,
 * avoiding false positives on gzip-encoded HTML/CSV/Rmd responses).
 */
export function detectInPlaceRevision(
  existing: SyncJournalEntry,
  probe: ResourceProbeResult
): boolean {
  if (probe.status !== 'ok') return false;
  if (existing.s3ObjectKey && probe.s3ObjectKey && existing.s3ObjectKey !== probe.s3ObjectKey) {
    return true;
  }
  if (existing.etag && probe.etag && existing.etag !== probe.etag) {
    return true;
  }
  if (
    existing.httpContentLength !== null &&
    probe.httpContentLength !== null &&
    existing.httpContentLength !== probe.httpContentLength
  ) {
    return true;
  }
  if (probe.resolvedFilename && existing.finalFilename && probe.resolvedFilename !== existing.finalFilename) {
    return true;
  }
  return false;
}

/**
 * Opens a validated streaming download in a single GET request:
 * 1. Resolves real filename from response headers / S3 query / path
 * 2. Reads first `<= 1024` bytes
 * 3. Validates magic bytes + HTML auth/error wrapper BEFORE returning the stream
 */
export async function openValidatedDownloadStream(options: {
  url: string;
  credentials?: RequestCredentials;
  fallbackFilename?: string;
  forceFilename?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Per-read idle timeout for the body (defaults to `STREAM_STALL_TIMEOUT_MS`). */
  stallTimeoutMs?: number;
}): Promise<
  | (OpenedDownloadStream & { source: CancellableStreamSource })
  | { skipped: 'external_redirect' | 'invalid_header' | 'http_error' | 'media'; reason: string }
> {
  const fetchImpl = resolveFetch(options.fetchImpl);
  const stallTimeoutMs = options.stallTimeoutMs ?? STREAM_STALL_TIMEOUT_MS;

  // The timer only bounds connect + headers. The parent-abort link stays alive until the body
  // is finished (EOF / error / cancel) so a sync cancel still tears down a large download.
  const requestCtl = createTimeoutController(options.signal, FETCH_TIMEOUT_MS);
  let resp: Response;
  try {
    resp = await fetchImpl(options.url, {
      method: 'GET',
      credentials: options.credentials ?? 'include',
      redirect: 'follow',
      signal: requestCtl.signal,
    });
  } catch (err) {
    requestCtl.cleanup();
    if (options.signal?.aborted) throw err;
    if (err instanceof SyncAuthError || err instanceof SyncNetworkError) throw err;
    if (err instanceof ExternalRedirectError) {
      return { skipped: 'external_redirect', reason: err.message };
    }
    if (err instanceof BridgeTabDisconnectedError) {
      throw new SyncNetworkError(err.message);
    }
    if ((options.credentials ?? 'include') === 'include') {
      const disambig = await disambiguateFetchError(options.url, fetchImpl, options.signal);
      if (disambig.status === 'NEEDS_LOGIN' || disambig.status === 'NEEDS_ACTION') {
        throw new SyncAuthError(disambig.status === 'NEEDS_ACTION' ? 'needs_action' : 'needs_login', disambig.url, disambig.detail ?? 'Session expired');
      }
      if (disambig.status === 'NEEDS_VERIFICATION') {
        throw new SyncAuthError('needs_verification', disambig.url, disambig.detail ?? 'Challenge detected');
      }
      if (disambig.status === 'OFFLINE_OR_NETWORK_ERROR') {
        throw new SyncNetworkError(disambig.detail ?? 'Network error during download', disambig.httpStatus);
      }
      if (disambig.status === 'EXTERNAL_REDIRECT') {
        return { skipped: 'external_redirect', reason: disambig.detail ?? 'External host redirect' };
      }
    }
    throw new SyncNetworkError(err instanceof Error ? err.message : String(err));
  }
  // Headers arrived: stop the connect timeout (large downloads must not be cut at 30s); body reads
  // are bounded by the per-read stall timeout instead.
  requestCtl.clearTimer();

  let handedOff = false;
  try {
    return await validateOpenedResponse(resp, options, requestCtl, stallTimeoutMs, () => {
      handedOff = true;
    });
  } finally {
    if (!handedOff) requestCtl.cleanup();
  }
}

async function validateOpenedResponse(
  resp: Response,
  options: { url: string; fallbackFilename?: string; forceFilename?: string; signal?: AbortSignal },
  requestCtl: TimeoutController,
  stallTimeoutMs: number,
  markHandedOff: () => void
): Promise<
  | (OpenedDownloadStream & { source: CancellableStreamSource })
  | { skipped: 'external_redirect' | 'invalid_header' | 'http_error' | 'media'; reason: string }
> {
  const bodySignal = requestCtl.signal;
  const finalUrl = resp.url || options.url;
  if (isCloudflareChallengeResponse(resp.status, resp.headers)) {
    await resp.body?.cancel().catch(() => {});
    throw new SyncAuthError('needs_verification', finalUrl, 'Cloudflare challenge on download');
  }
  if (resp.status === 403 || resp.status === 503) {
    const snippet = await readBodyTextSnippet(resp, 8192, bodySignal);
    if (isCloudflareChallengeResponse(resp.status, resp.headers, snippet)) {
      throw new SyncAuthError('needs_verification', finalUrl, 'Cloudflare challenge on download');
    }
    if (resp.status === 503) {
      throw new SyncNetworkError(`Transient HTTP 503 downloading ${options.url}`, 503);
    }
    return { skipped: 'http_error', reason: `HTTP ${resp.status} downloading ${options.url}` };
  }
  if (resp.status === 401 || isLoginUrl(finalUrl)) {
    await resp.body?.cancel().catch(() => {});
    throw new SyncAuthError('needs_login', finalUrl, 'Moodle session expired during file download');
  }
  if (isMoodleActionRequiredUrl(finalUrl)) {
    await resp.body?.cancel().catch(() => {});
    throw new SyncAuthError(
      'needs_action',
      finalUrl,
      'UCL Moodle requires you to complete an action in the browser (e.g. policy or MFA)'
    );
  }
  if (resp.status === 429 || resp.status >= 500) {
    await resp.body?.cancel().catch(() => {});
    throw new SyncNetworkError(`Transient HTTP ${resp.status} downloading ${options.url}`, resp.status);
  }
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    return { skipped: 'http_error', reason: `HTTP ${resp.status} downloading ${options.url}` };
  }

  const resolvedFilename =
    options.forceFilename ??
    resolveFilenameFromResponse({
      contentDispositionHeader: resp.headers.get('content-disposition'),
      finalUrl,
      fallbackName: options.fallbackFilename,
    });

  if (!resolvedFilename) {
    await resp.body?.cancel().catch(() => {});
    return { skipped: 'invalid_header', reason: `Could not resolve filename for ${finalUrl}` };
  }

  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  const lowerName = resolvedFilename.toLowerCase();

  // Skip video/audio files unconditionally right after resolving headers (before reading any body bytes),
  // matching either extension OR Content-Type (`video/*`, `audio/*`) when no media extension is present.
  const resolvedExt = splitFilenameExt(resolvedFilename).ext.toLowerCase();
  const isMediaMime = /^(?:video|audio)\//i.test(contentType);
  if (!contentType.includes('text/html') && ((resolvedExt && LARGE_MEDIA_EXTENSIONS.has(resolvedExt)) || isMediaMime)) {
    await resp.body?.cancel().catch(() => {});
    return { skipped: 'media', reason: `Skipped video/audio file (${resolvedFilename})` };
  }

  const needsLargeHeaderScan =
    contentType.includes('text/html') ||
    lowerName.endsWith('.html') ||
    lowerName.endsWith('.htm') ||
    lowerName.endsWith('.svg') ||
    lowerName.endsWith('.xml') ||
    lowerName.endsWith('.xhtml');
  const headerScanBytes = needsLargeHeaderScan ? HTML_STREAM_HEADER_BYTES : STREAM_HEADER_BYTES;

  let headerChunk: Uint8Array;
  let restStream: ReadableStream<Uint8Array> | null = null;
  let bodyFinished = false;
  if (resp.body) {
    const split = await splitStreamHeader(resp.body, headerScanBytes, {
      signal: bodySignal,
      stallTimeoutMs,
      onFinish: () => {
        bodyFinished = true;
        requestCtl.cleanup();
      },
    });
    headerChunk = split.headerChunk;
    restStream = split.restStream;
  } else {
    headerChunk = new Uint8Array(await resp.arrayBuffer());
    bodyFinished = true;
  }

  if (needsLargeHeaderScan) {
    const sample = new TextDecoder('utf-8', { fatal: false }).decode(headerChunk);
    if (isCloudflareChallengeResponse(resp.status, resp.headers, sample)) {
      await restStream?.cancel().catch(() => {});
      throw new SyncAuthError('needs_verification', finalUrl, 'Cloudflare challenge in HTML body');
    }
    // Only a real login page (DOM markers) aborts the sync. Weak text markers such as
    // "You are not logged in" or `"userid":0` inside a user-uploaded HTML file fall through to
    // `validateHeaderBytes`, which skips just this file as `invalid_header`.
    if (isStrongMoodleLoginPageHtml(sample)) {
      await restStream?.cancel().catch(() => {});
      throw new SyncAuthError('needs_login', finalUrl, 'Moodle login HTML returned instead of file');
    }
  }

  const check = validateHeaderBytes(resolvedFilename, headerChunk, resp.status, resp.headers);
  if (!check.valid) {
    await restStream?.cancel().catch(() => {});
    return { skipped: 'invalid_header', reason: check.reason ?? 'Magic-byte validation failed' };
  }

  const contentEncoding = (resp.headers.get('content-encoding') || '').toLowerCase();
  const httpContentLength = parseContentLength(resp.headers);

  // From here the stream owns `requestCtl`: it is cleaned up when the body finishes or on cancel().
  if (!bodyFinished) markHandedOff();
  const rest = restStream;
  const source: CancellableStreamSource = {
    headerChunk,
    restStream: rest,
    expectedBytes: !contentEncoding && httpContentLength !== null ? httpContentLength : undefined,
    mimeType: resp.headers.get('content-type') || 'application/octet-stream',
    async cancel(reason?: unknown) {
      try {
        if (rest && !rest.locked) await rest.cancel(reason).catch(() => {});
      } finally {
        // Covers the case where a consumer already holds a reader: aborting the fetch errors the body.
        if (!bodyFinished) requestCtl.controller.abort(reason);
        requestCtl.cleanup();
      }
    },
  };

  return {
    source,
    finalUrl,
    resolvedFilename,
    s3ObjectKey: extractS3ObjectKey(finalUrl),
    etag: resp.headers.get('etag'),
    lastModified: resp.headers.get('last-modified'),
    httpContentLength,
  };
}
