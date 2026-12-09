import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { STREAM_HEADER_BYTES } from '../shared/constants';
import type { SyncJournalEntry } from '../shared/types';
import type { StreamSource } from '../storage/adapter';
import { extractS3ObjectKey, resolveFilenameFromResponse } from './filenameResolver';
import { validateHeaderBytes } from './magicByteValidator';
import { SyncAuthError, disambiguateFetchError, isCloudflareChallengeResponse } from './sessionDetector';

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

/**
 * Buffers only the first `>= minBytes` (default 1024 B) from a `ReadableStream`
 * and returns a continuation `ReadableStream` for the remaining unread bytes.
 * Guarantees magic-byte validation happens BEFORE any destination file is created.
 */
export async function splitStreamHeader(
  body: ReadableStream<Uint8Array>,
  minBytes = STREAM_HEADER_BYTES
): Promise<{ headerChunk: Uint8Array; restStream: ReadableStream<Uint8Array> | null }> {
  const reader = body.getReader();
  const buffered: Uint8Array[] = [];
  let total = 0;
  let reachedEof = false;

  try {
    while (total < minBytes) {
      const { done, value } = await reader.read();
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
    reader.releaseLock();
    throw err;
  }

  const headerChunk = concatUint8Arrays(buffered, total);

  if (reachedEof) {
    reader.releaseLock();
    return { headerChunk, restStream: null };
  }

  const restStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          reader.releaseLock();
        } else if (value && value.byteLength > 0) {
          controller.enqueue(value);
        }
      } catch (err) {
        controller.error(err);
        reader.releaseLock();
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    },
  });

  return { headerChunk, restStream };
}

/**
 * Helper to iterate every chunk of a `StreamSource` (headerChunk followed by restStream)
 * while computing incremental SHA-256 without loading the file into RAM.
 */
export async function consumeStreamWithHash(
  source: StreamSource,
  onChunk: (chunk: Uint8Array) => Promise<void>,
  signal?: AbortSignal
): Promise<{ sha256: string; bytesWritten: number }> {
  const hasher = new IncrementalSha256();

  if (source.headerChunk.byteLength > 0) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    hasher.update(source.headerChunk);
    await onChunk(source.headerChunk);
  }

  if (source.restStream) {
    const reader = source.restStream.getReader();
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          hasher.update(value);
          await onChunk(value);
        }
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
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
  fetchImpl: typeof fetch = fetch,
  parentSignal?: AbortSignal,
  fallbackName?: string
): Promise<ResourceProbeResult> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const resp = await fetchImpl(url, {
      method: 'GET',
      credentials: 'include',
      redirect: 'follow',
      signal: controller.signal,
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

    // Cancel body FIRST, then abort controller cleanly
    await resp.body?.cancel().catch(() => {});
    controller.abort();

    if (status === 401) {
      throw new SyncAuthError('needs_login', finalUrl, 'HTTP 401 during resource probe');
    }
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
    if (err instanceof SyncAuthError) throw err;
    if (parentSignal?.aborted) throw err;

    // Catch-path MV3 disambiguation for unpermitted cross-origin redirect TypeErrors
    const disambig = await disambiguateFetchError(url, fetchImpl, parentSignal);
    if (disambig.status === 'NEEDS_LOGIN') {
      throw new SyncAuthError('needs_login', disambig.url, disambig.detail ?? 'Session expired');
    }
    if (disambig.status === 'NEEDS_VERIFICATION') {
      throw new SyncAuthError('needs_verification', disambig.url, disambig.detail ?? 'Challenge detected');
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
    parentSignal?.removeEventListener('abort', onParentAbort);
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
  if (existing.source === 'legacy_import') {
    // Legacy import lacks ETag/S3 key; only trigger revision if filename itself changed
    return Boolean(probe.resolvedFilename && probe.resolvedFilename !== existing.finalFilename);
  }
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
}): Promise<OpenedDownloadStream | { skipped: 'external_redirect' | 'invalid_header' | 'http_error'; reason: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;

  let resp: Response;
  try {
    resp = await fetchImpl(options.url, {
      method: 'GET',
      credentials: options.credentials ?? 'include',
      redirect: 'follow',
      signal: options.signal,
    });
  } catch (err) {
    if (options.signal?.aborted) throw err;
    if ((options.credentials ?? 'include') === 'include') {
      const disambig = await disambiguateFetchError(options.url, fetchImpl, options.signal);
      if (disambig.status === 'NEEDS_LOGIN') {
        throw new SyncAuthError('needs_login', disambig.url, disambig.detail ?? 'Session expired');
      }
      if (disambig.status === 'NEEDS_VERIFICATION') {
        throw new SyncAuthError('needs_verification', disambig.url, disambig.detail ?? 'Challenge detected');
      }
      if (disambig.status === 'EXTERNAL_REDIRECT') {
        return { skipped: 'external_redirect', reason: disambig.detail ?? 'External host redirect' };
      }
    }
    throw err;
  }

  const finalUrl = resp.url || options.url;
  if (isCloudflareChallengeResponse(resp.status, resp.headers)) {
    await resp.body?.cancel().catch(() => {});
    throw new SyncAuthError('needs_verification', finalUrl, 'Cloudflare challenge on download');
  }
  if (resp.status === 401) {
    await resp.body?.cancel().catch(() => {});
    throw new SyncAuthError('needs_login', finalUrl, 'HTTP 401 during file download');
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

  let headerChunk: Uint8Array;
  let restStream: ReadableStream<Uint8Array> | null = null;
  if (resp.body) {
    const split = await splitStreamHeader(resp.body, STREAM_HEADER_BYTES);
    headerChunk = split.headerChunk;
    restStream = split.restStream;
  } else {
    headerChunk = new Uint8Array(await resp.arrayBuffer());
  }

  const check = validateHeaderBytes(resolvedFilename, headerChunk, resp.status, resp.headers);
  if (!check.valid) {
    await restStream?.cancel().catch(() => {});
    return { skipped: 'invalid_header', reason: check.reason ?? 'Magic-byte validation failed' };
  }

  const contentEncoding = (resp.headers.get('content-encoding') || '').toLowerCase();
  const httpContentLength = parseContentLength(resp.headers);

  return {
    source: {
      headerChunk,
      restStream,
      expectedBytes: !contentEncoding && httpContentLength !== null ? httpContentLength : undefined,
      mimeType: resp.headers.get('content-type') || 'application/octet-stream',
    },
    finalUrl,
    resolvedFilename,
    s3ObjectKey: extractS3ObjectKey(finalUrl),
    etag: resp.headers.get('etag'),
    lastModified: resp.headers.get('last-modified'),
    httpContentLength,
  };
}
