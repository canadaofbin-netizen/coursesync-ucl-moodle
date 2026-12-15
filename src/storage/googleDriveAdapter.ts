import {
  DRIVE_RESUMABLE_CHUNK_BYTES,
  DRIVE_SIMPLE_UPLOAD_MAX_BYTES,
  MAX_DRIVE_RELATIVE_PATH_LENGTH,
  MAX_DRIVE_SEGMENT_LENGTH,
  resolveFetch,
} from '../shared/constants';
import {
  clearDriveCacheStore,
  deleteDriveCacheEntry,
  getDriveCacheEntry,
  putDriveCacheEntry,
} from '../shared/db';
import { callSwRpc } from '../shared/messaging';
import { computeBackoffMs, parseRetryAfterMs, sleep } from '../core/rateLimiter';
import { SyncNetworkError, createTimeoutController } from '../core/sessionDetector';
import {
  IncrementalSha256,
  computeStringSha256,
  consumeStreamWithHash,
} from '../core/streamPipeline';
import type {
  AdapterReadyCheck,
  DeleteOwnedFileOptions,
  DeleteOwnedFileResult,
  ExistingFileProbe,
  StorageAdapter,
  StreamSource,
  WriteResult,
} from './adapter';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const MAX_DRIVE_RETRIES = 5;

export interface GoogleTokenProvider {
  getAccessToken(interactive: boolean): Promise<string | null>;
  invalidateAccessToken(staleToken: string): Promise<void>;
}

export class DriveQuotaExceededError extends Error {
  constructor(message = 'Google Drive storage quota is full.') {
    super(message);
    this.name = 'DriveQuotaExceededError';
  }
}

/** Non-retryable resumable upload failure (session gone / server lost committed bytes). */
class DriveResumableFatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveResumableFatalError';
  }
}

/** Transient 5xx response on a non-idempotent POST create (retried only after re-checking existence). */
class DriveServerError extends Error {
  constructor(
    message: string,
    public readonly status: number
  ) {
    super(message);
    this.name = 'DriveServerError';
  }
}

export class DriveAuthExpiredError extends Error {
  constructor(message = 'Google Drive authorization expired. Please reconnect in Settings.') {
    super(message);
    this.name = 'DriveAuthExpiredError';
  }
}

/**
 * Escapes backslashes and single quotes for Google Drive API v3 `q=` search queries
 * (prevents query syntax errors on filenames like `Lecturer's Notes.pdf`).
 */
export function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Defense-in-depth validation: ensures any Google Drive Resumable Upload `Location`
 * header stays strictly on `https://www.googleapis.com/` before sending Bearer tokens.
 */
export function isTrustedGoogleUploadLocation(locationUrl: string | null): locationUrl is string {
  if (!locationUrl) return false;
  try {
    const u = new URL(locationUrl);
    return u.protocol === 'https:' && u.hostname === 'www.googleapis.com';
  } catch {
    return false;
  }
}

/**
 * Parses Google Drive's `Range: bytes=0-<lastByte>` header on HTTP `308 Resume Incomplete`
 * and returns the next byte offset to send (`lastByte + 1`).
 */
export function parseDriveRangeNextOffset(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const m = rangeHeader.match(/bytes=0-(\d+)/i);
  if (!m) return null;
  return Number(m[1]) + 1;
}

async function parseDriveErrorReason(resp: Response): Promise<string | null> {
  try {
    const cloned = resp.clone();
    const json = (await cloned.json()) as {
      error?: { errors?: Array<{ reason?: string }>; message?: string };
    };
    return json.error?.errors?.[0]?.reason ?? null;
  } catch {
    return null;
  }
}

/** Minimum assumed uplink throughput used to scale per-chunk upload timeouts (64 KiB/s). */
const MIN_UPLOAD_BYTES_PER_SEC = 64 * 1024;
const MIN_CHUNK_TIMEOUT_MS = 90_000;

/**
 * Per-request timeout for a resumable chunk PUT: never below 90 s, otherwise long enough
 * for `bytes` at 64 KiB/s, growing linearly with each retry for persistently slow links.
 */
export function computeChunkTimeoutMs(bytes: number, retry = 0): number {
  const base = Math.max(MIN_CHUNK_TIMEOUT_MS, Math.ceil((bytes / MIN_UPLOAD_BYTES_PER_SEC) * 1000));
  return base * (1 + Math.max(0, retry));
}

/**
 * True for transport-level failures worth retrying: fetch `TypeError` (DNS/TCP/TLS drop),
 * our own timeout abort (`SyncNetworkError` / `TimeoutError`), or an `AbortError` that did
 * NOT originate from the caller's (user) signal.
 */
export function isTransientDriveNetworkError(err: unknown, userSignal?: AbortSignal): boolean {
  if (userSignal?.aborted) return false;
  if (err instanceof TypeError) return true;
  if (err instanceof SyncNetworkError) return true;
  if (
    err instanceof DOMException &&
    (err.name === 'TimeoutError' || err.name === 'NetworkError' || err.name === 'AbortError')
  ) {
    return true;
  }
  return false;
}

export interface DriveFetchOptions {
  /** Retry 5xx responses with backoff (default true). */
  retryServerErrors?: boolean;
  /** Per-attempt timeout in ms (default 45 s). */
  timeoutMs?: number;
  /**
   * Retry transport errors/timeouts with backoff. Defaults to true for every method except
   * POST (non-idempotent creates must re-check existence themselves before retrying).
   */
  retryNetworkErrors?: boolean;
}

/**
 * Executes a Google Drive API request with:
 * - Automatic 401 token invalidation & single refresh retry
 * - HTTP 429 & HTTP 403 (`userRateLimitExceeded` / `rateLimitExceeded` / `quotaExceeded`) exponential backoff
 * - Terminal HTTP 403 `storageQuotaExceeded` / `teamDriveFileLimitExceeded` immediate halt
 * - Network error / timeout backoff for idempotent requests (never for caller aborts)
 */
async function driveFetchWithRetry(
  fetchImpl: typeof fetch,
  tokenProvider: GoogleTokenProvider,
  url: string,
  initFactory: (token: string) => RequestInit,
  signal?: AbortSignal,
  options: DriveFetchOptions = {}
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 45_000;

  let token = await tokenProvider.getAccessToken(false);
  if (!token) throw new DriveAuthExpiredError();

  let refreshedOn401 = false;

  for (let attempt = 0; attempt <= MAX_DRIVE_RETRIES; attempt++) {
    const init = initFactory(token);
    const method = (init.method ?? 'GET').toUpperCase();
    const retryNetworkErrors = options.retryNetworkErrors ?? method !== 'POST';
    // Non-idempotent POST creates (folders/files) should not blindly retry on 5xx because
    // a 504 after server commit would create duplicates; callers handle post-error re-check.
    const retryServerErrors = options.retryServerErrors ?? method !== 'POST';

    const timeout = createTimeoutController(signal, timeoutMs);
    let resp: Response;
    try {
      resp = await fetchImpl(url, { ...init, signal: timeout.signal });
    } catch (err) {
      if (
        retryNetworkErrors &&
        attempt < MAX_DRIVE_RETRIES &&
        isTransientDriveNetworkError(err, signal)
      ) {
        await sleep(computeBackoffMs(attempt), signal);
        continue;
      }
      throw err;
    } finally {
      timeout.cleanup();
    }

    if (resp.status === 401) {
      if (!refreshedOn401) {
        refreshedOn401 = true;
        await tokenProvider.invalidateAccessToken(token);
        token = await tokenProvider.getAccessToken(false);
        if (!token) throw new DriveAuthExpiredError();
        // Do not consume a retry slot so a 401 on the final retry still executes with the refreshed token
        attempt--;
        continue;
      }
      throw new DriveAuthExpiredError();
    }

    if (resp.status === 403) {
      const reason = await parseDriveErrorReason(resp);
      if (reason === 'storageQuotaExceeded' || reason === 'teamDriveFileLimitExceeded') {
        throw new DriveQuotaExceededError(
          reason === 'teamDriveFileLimitExceeded'
            ? 'Google Shared Drive file limit reached.'
            : 'Google Drive storage quota is full.'
        );
      }
      if (
        (reason === 'userRateLimitExceeded' ||
          reason === 'rateLimitExceeded' ||
          reason === 'quotaExceeded') &&
        attempt < MAX_DRIVE_RETRIES
      ) {
        const waitMs =
          parseRetryAfterMs(resp.headers.get('retry-after')) ?? computeBackoffMs(attempt);
        await sleep(waitMs, signal);
        continue;
      }
    }

    if (
      (resp.status === 429 || (retryServerErrors && resp.status >= 500)) &&
      attempt < MAX_DRIVE_RETRIES
    ) {
      const waitMs =
        parseRetryAfterMs(resp.headers.get('retry-after')) ?? computeBackoffMs(attempt);
      await sleep(waitMs, signal);
      continue;
    }

    return resp;
  }

  throw new Error(`Google Drive API request exhausted retries: ${url}`);
}

/**
 * Token provider for a single pre-fetched access token: after a 401 invalidation it yields
 * `null`, so callers surface `DriveAuthExpiredError` instead of re-sending a dead token.
 */
function staticTokenProvider(accessToken: string): GoogleTokenProvider {
  let current: string | null = accessToken;
  return {
    async getAccessToken() {
      return current;
    },
    async invalidateAccessToken(stale) {
      if (stale === current) current = null;
    },
  };
}

/**
 * Creates a default `My Drive/UCL_Moodle_Sync` root folder (zero external Picker dependency).
 *
 * Pass a `GoogleTokenProvider` (preferred) to get a real token refresh on HTTP 401; a raw
 * access token string is still accepted for backward compatibility (401 then surfaces as
 * `DriveAuthExpiredError`). A failed existence lookup throws instead of creating a duplicate.
 */
export async function createDefaultDriveRootFolder(
  auth: string | GoogleTokenProvider,
  folderName = 'UCL_Moodle_Sync',
  fetchImpl?: typeof fetch,
  signal?: AbortSignal
): Promise<{ id: string; name: string }> {
  const safeFetch = resolveFetch(fetchImpl);
  const tokenProvider = typeof auth === 'string' ? staticTokenProvider(auth) : auth;
  const q = `name = '${escapeDriveQueryValue(folderName)}' and 'root' in parents and mimeType = '${DRIVE_FOLDER_MIME}' and trashed = false`;
  const listUrl = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`;

  const findExisting = async (): Promise<{ id: string; name: string } | null> => {
    const listResp = await driveFetchWithRetry(
      safeFetch,
      tokenProvider,
      listUrl,
      (tok) => ({ method: 'GET', headers: { Authorization: `Bearer ${tok}` } }),
      signal
    );
    if (!listResp.ok) {
      throw new Error(`Failed to look up existing Google Drive folder (HTTP ${listResp.status})`);
    }
    const data = (await listResp.json()) as { files?: Array<{ id: string; name: string }> };
    return data.files && data.files.length > 0 ? data.files[0] : null;
  };

  // Reuse existing app-created folder of same name in My Drive root if already present
  const existing = await findExisting();
  if (existing) return existing;

  for (let attempt = 0; ; attempt++) {
    try {
      const createResp = await driveFetchWithRetry(
        safeFetch,
        tokenProvider,
        `${DRIVE_API_BASE}/files?supportsAllDrives=true&fields=id,name`,
        (tok) => ({
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tok}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: folderName, mimeType: DRIVE_FOLDER_MIME }),
        }),
        signal
      );
      if (!createResp.ok) {
        const msg = `Failed to create default Google Drive folder (HTTP ${createResp.status})`;
        if (createResp.status >= 500) throw new DriveServerError(msg, createResp.status);
        throw new Error(msg);
      }
      return (await createResp.json()) as { id: string; name: string };
    } catch (err) {
      const retryable = err instanceof DriveServerError || isTransientDriveNetworkError(err, signal);
      if (attempt >= MAX_DRIVE_RETRIES || !retryable) throw err;
      await sleep(computeBackoffMs(attempt), signal);
      // The lost/5xx POST may have succeeded server-side: re-check before creating again
      const afterDrop = await findExisting();
      if (afterDrop) return afterDrop;
    }
  }
}

export class GoogleDriveAdapter implements StorageAdapter {
  readonly mode = 'google_drive' as const;
  readonly maxSegmentLength = MAX_DRIVE_SEGMENT_LENGTH;
  readonly maxRelativePathLength = MAX_DRIVE_RELATIVE_PATH_LENGTH;

  private readonly rootFolderId: string;
  private readonly tokenProvider: GoogleTokenProvider;
  private readonly fetchImpl: typeof fetch;
  private readonly inflightFolderCreates = new Map<string, Promise<string>>();
  private inBatch = false;
  private readonly batchVerifiedAliveIds = new Set<string>();
  private readonly batchFolderChildCache = new Map<string, { id: string; name: string } | null>();
  /**
   * Shared drive containing `rootFolderId` (null for My Drive). Taken from the constructor
   * (`config.googleDriveSharedDriveId`) or learned from the root folder's `driveId` in `checkReady()`.
   */
  private sharedDriveId: string | null;

  constructor(options: {
    rootFolderId: string;
    tokenProvider: GoogleTokenProvider;
    fetchImpl?: typeof fetch;
    sharedDriveId?: string | null;
  }) {
    this.rootFolderId = options.rootFolderId;
    this.sharedDriveId = options.sharedDriveId || null;
    this.tokenProvider = options.tokenProvider;
    this.fetchImpl = resolveFetch(options.fetchImpl);
  }

  async beginBatch(): Promise<void> {
    this.inBatch = true;
    this.batchVerifiedAliveIds.clear();
    this.batchFolderChildCache.clear();
  }

  async endBatch(): Promise<void> {
    this.inBatch = false;
    this.batchVerifiedAliveIds.clear();
    this.batchFolderChildCache.clear();
  }

  private childCacheKey(parentId: string, name: string, mimeTypeFilter?: string): string {
    return `${parentId}::${mimeTypeFilter ?? '*'}::${name}`;
  }

  private invalidateChildCacheForName(parentId: string, name: string): void {
    this.batchFolderChildCache.delete(this.childCacheKey(parentId, name, undefined));
    this.batchFolderChildCache.delete(this.childCacheKey(parentId, name, DRIVE_FOLDER_MIME));
  }

  async checkReady(): Promise<AdapterReadyCheck> {
    if (!this.rootFolderId) {
      return {
        ready: false,
        reason: 'NO_FOLDER',
        detail: 'No Google Drive folder selected yet. Create a default folder or pick one in Settings.',
      };
    }
    const token = await this.tokenProvider.getAccessToken(false);
    if (!token) {
      return {
        ready: false,
        reason: 'NO_AUTH',
        detail: 'Google Drive is not connected or your token expired. Sign in via Settings.',
      };
    }

    // Verify selected root folder still exists, is not trashed, and allows creating files
    try {
      const metaResp = await this.driveFetch(
        `${DRIVE_API_BASE}/files/${encodeURIComponent(this.rootFolderId)}?fields=id,trashed,driveId,capabilities(canAddChildren)&supportsAllDrives=true`,
        (tok) => ({
          method: 'GET',
          headers: { Authorization: `Bearer ${tok}` },
        })
      );
      if (metaResp.status === 404 || metaResp.status === 403) {
        if (metaResp.status === 404) {
          await clearDriveCacheStore().catch(() => {});
        }
        return {
          ready: false,
          reason: 'NO_FOLDER',
          detail:
            metaResp.status === 403
              ? 'Selected Google Drive folder is no longer accessible (permission denied). Pick a folder in Settings.'
              : 'Selected Google Drive folder was deleted or is no longer accessible. Pick a folder in Settings.',
        };
      }
      if (metaResp.ok) {
        const meta = (await metaResp.json()) as {
          id?: string;
          trashed?: boolean;
          driveId?: string;
          capabilities?: { canAddChildren?: boolean };
        };
        if (typeof meta.driveId === 'string' && meta.driveId) {
          this.sharedDriveId = meta.driveId;
        }
        if (meta.trashed) {
          await clearDriveCacheStore().catch(() => {});
          return {
            ready: false,
            reason: 'NO_FOLDER',
            detail: 'Selected Google Drive folder is in Trash. Restore it or select a new folder in Settings.',
          };
        }
        if (meta.capabilities?.canAddChildren === false) {
          return {
            ready: false,
            reason: 'NO_FOLDER',
            detail: 'Selected Google Drive folder is read-only. Choose a folder where you have edit access.',
          };
        }
      }
    } catch (err) {
      if (err instanceof DriveAuthExpiredError) {
        return {
          ready: false,
          reason: 'NO_AUTH',
          detail: err.message,
        };
      }
      // Transient network errors shouldn't misreport folder deletion
    }

    return { ready: true };
  }

  /** See `driveFetchWithRetry` for 401 refresh, 403/429/5xx and network-error retry policy. */
  private driveFetch(
    url: string,
    initFactory: (token: string) => RequestInit,
    signal?: AbortSignal,
    options: DriveFetchOptions = {}
  ): Promise<Response> {
    return driveFetchWithRetry(this.fetchImpl, this.tokenProvider, url, initFactory, signal, options);
  }

  private async verifyDriveEntityNotTrashed(driveId: string, signal?: AbortSignal): Promise<boolean> {
    if (this.inBatch && this.batchVerifiedAliveIds.has(driveId)) {
      return true;
    }
    const resp = await this.driveFetch(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(driveId)}?fields=id,trashed&supportsAllDrives=true`,
      (token) => ({
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      }),
      signal
    );
    // Only a definitive 404 / trashed=true means "gone"; 403 rate limits, 5xx, etc. must not
    // evict the cache (that would trigger duplicate folder/file creation).
    if (resp.status === 404) {
      this.batchVerifiedAliveIds.delete(driveId);
      return false;
    }
    if (!resp.ok) {
      throw new Error(`Google Drive metadata lookup failed for ${driveId} (HTTP ${resp.status})`);
    }
    const data = (await resp.json()) as { id?: string; trashed?: boolean };
    const alive = Boolean(data.id && !data.trashed);
    if (alive && this.inBatch) {
      this.batchVerifiedAliveIds.add(driveId);
    } else if (!alive) {
      this.batchVerifiedAliveIds.delete(driveId);
    }
    return alive;
  }

  private async findChildInFolder(
    parentId: string,
    name: string,
    mimeTypeFilter?: string,
    signal?: AbortSignal
  ): Promise<{ id: string; name: string } | null> {
    const cacheKey = this.childCacheKey(parentId, name, mimeTypeFilter);
    if (this.inBatch && this.batchFolderChildCache.has(cacheKey)) {
      return this.batchFolderChildCache.get(cacheKey) ?? null;
    }

    let q = `name = '${escapeDriveQueryValue(name)}' and '${escapeDriveQueryValue(parentId)}' in parents and trashed = false`;
    if (mimeTypeFilter) {
      q += ` and mimeType = '${escapeDriveQueryValue(mimeTypeFilter)}'`;
    }

    let pageToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const params = new URLSearchParams({
        q,
        fields: 'nextPageToken,files(id,name)',
        pageSize: '1000',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      if (this.sharedDriveId) {
        // Shared drive items are only reliably listed with corpora=drive + driveId
        params.set('corpora', 'drive');
        params.set('driveId', this.sharedDriveId);
      }
      if (pageToken) params.set('pageToken', pageToken);

      const resp = await this.driveFetch(
        `${DRIVE_API_BASE}/files?${params.toString()}`,
        (token) => ({
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
        }),
        signal
      );

      if (resp.status === 404) {
        if (this.inBatch) this.batchFolderChildCache.set(cacheKey, null);
        return null;
      }
      if (!resp.ok) {
        throw new Error(`Google Drive files.list failed (HTTP ${resp.status})`);
      }

      const data = (await resp.json()) as {
        files?: Array<{ id: string; name: string }>;
        nextPageToken?: string;
      };
      if (data.files && data.files.length > 0) {
        const hit = data.files[0];
        if (this.inBatch) {
          this.batchVerifiedAliveIds.add(hit.id);
          this.batchFolderChildCache.set(cacheKey, hit);
        }
        return hit;
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }

    if (this.inBatch) this.batchFolderChildCache.set(cacheKey, null);
    return null;
  }

  /**
   * Creates one folder. POST is not idempotent, so after a dropped connection / timeout we
   * re-query Drive for the folder (the lost request may have succeeded) before retrying.
   */
  private async createFolder(parentId: string, name: string, signal?: AbortSignal): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      try {
        const createResp = await this.driveFetch(
          `${DRIVE_API_BASE}/files?supportsAllDrives=true&fields=id`,
          (token) => ({
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              name,
              mimeType: DRIVE_FOLDER_MIME,
              parents: [parentId],
            }),
          }),
          signal
        );
        if (!createResp.ok) {
          const msg = `Google Drive folder creation failed for "${name}" (HTTP ${createResp.status})`;
          if (createResp.status >= 500) throw new DriveServerError(msg, createResp.status);
          throw new Error(msg);
        }
        const created = (await createResp.json()) as { id: string };
        if (this.inBatch) {
          this.batchVerifiedAliveIds.add(created.id);
          this.batchFolderChildCache.set(
            this.childCacheKey(parentId, name, DRIVE_FOLDER_MIME),
            { id: created.id, name }
          );
        }
        return created.id;
      } catch (err) {
        const retryable = err instanceof DriveServerError || isTransientDriveNetworkError(err, signal);
        if (attempt >= MAX_DRIVE_RETRIES || !retryable) throw err;
        await sleep(computeBackoffMs(attempt), signal);
        this.invalidateChildCacheForName(parentId, name);
        const existing = await this.findChildInFolder(parentId, name, DRIVE_FOLDER_MIME, signal);
        if (existing) return existing.id;
      }
    }
  }

  /**
   * Resolves a folder path to its Drive ID WITHOUT creating anything (cache first, then
   * `files.list` per segment). Returns null if any segment does not exist in Drive.
   */
  private async resolveDirectoryReadOnly(relativeDirPath: string, signal?: AbortSignal): Promise<string | null> {
    const cleanDir = relativeDirPath.replace(/^\/+|\/+$/g, '');
    if (!cleanDir) return this.rootFolderId;

    const cached = await getDriveCacheEntry(`dir:${cleanDir}`);
    if (cached) {
      if (await this.verifyDriveEntityNotTrashed(cached.driveId, signal)) return cached.driveId;
      await deleteDriveCacheEntry(`dir:${cleanDir}`);
    }

    let parentId = this.rootFolderId;
    let prefix = '';
    for (const seg of cleanDir.split('/').filter(Boolean)) {
      prefix = prefix ? `${prefix}/${seg}` : seg;
      const segCached = await getDriveCacheEntry(`dir:${prefix}`);
      if (segCached) {
        if (await this.verifyDriveEntityNotTrashed(segCached.driveId, signal)) {
          parentId = segCached.driveId;
          continue;
        }
        await deleteDriveCacheEntry(`dir:${prefix}`);
      }
      const child = await this.findChildInFolder(parentId, seg, DRIVE_FOLDER_MIME, signal);
      if (!child) return null;
      parentId = child.id;
      await putDriveCacheEntry({
        path: `dir:${prefix}`,
        driveId: parentId,
        mimeType: DRIVE_FOLDER_MIME,
        updatedAt: Date.now(),
      });
    }
    return parentId;
  }

  /**
   * Serialized folder hierarchy creation with IndexedDB cache + 404/trashed eviction.
   */
  async ensureDirectory(relativeDirPath: string, signal?: AbortSignal): Promise<string> {
    const cleanDir = relativeDirPath.replace(/^\/+|\/+$/g, '');
    if (!cleanDir) return this.rootFolderId;

    const existingPromise = this.inflightFolderCreates.get(cleanDir);
    if (existingPromise) return existingPromise;

    const promise = (async () => {
      const cached = await getDriveCacheEntry(`dir:${cleanDir}`);
      if (cached) {
        const alive = await this.verifyDriveEntityNotTrashed(cached.driveId, signal);
        if (alive) return cached.driveId;
        await deleteDriveCacheEntry(`dir:${cleanDir}`);
      }

      const segments = cleanDir.split('/').filter(Boolean);
      let parentId = this.rootFolderId;
      let prefix = '';

      for (const seg of segments) {
        prefix = prefix ? `${prefix}/${seg}` : seg;
        const segCached = await getDriveCacheEntry(`dir:${prefix}`);
        if (segCached) {
          const alive = await this.verifyDriveEntityNotTrashed(segCached.driveId, signal);
          if (alive) {
            parentId = segCached.driveId;
            continue;
          }
          await deleteDriveCacheEntry(`dir:${prefix}`);
        }

        const existingChild = await this.findChildInFolder(parentId, seg, DRIVE_FOLDER_MIME, signal);
        parentId = existingChild ? existingChild.id : await this.createFolder(parentId, seg, signal);

        await putDriveCacheEntry({
          path: `dir:${prefix}`,
          driveId: parentId,
          mimeType: DRIVE_FOLDER_MIME,
          updatedAt: Date.now(),
        });
      }

      return parentId;
    })().finally(() => {
      this.inflightFolderCreates.delete(cleanDir);
    });

    this.inflightFolderCreates.set(cleanDir, promise);
    return promise;
  }

  async fileExists(relativePath: string, remoteId?: string, signal?: AbortSignal): Promise<boolean> {
    if (remoteId) {
      const alive = await this.verifyDriveEntityNotTrashed(remoteId, signal);
      if (alive) return true;
      await deleteDriveCacheEntry(`file:${relativePath}`);
    }
    const probe = await this.probeExistingFile(relativePath, signal);
    return probe.exists;
  }

  async probeExistingFile(relativePath: string, signal?: AbortSignal): Promise<ExistingFileProbe> {
    const cached = await getDriveCacheEntry(`file:${relativePath}`);
    if (cached) {
      const alive = await this.verifyDriveEntityNotTrashed(cached.driveId, signal);
      if (alive) return { exists: true, remoteId: cached.driveId };
      await deleteDriveCacheEntry(`file:${relativePath}`);
    }
    const parts = relativePath.split('/').filter(Boolean);
    const filename = parts.pop();
    if (!filename) return { exists: false };
    // Resolve the parent via Drive even when the `dir:` cache was reset (never creates folders)
    const parentId = await this.resolveDirectoryReadOnly(parts.join('/'), signal);
    if (!parentId) return { exists: false };
    const found = await this.findChildInFolder(parentId, filename, undefined, signal);
    if (!found) return { exists: false };
    await putDriveCacheEntry({
      path: `file:${relativePath}`,
      driveId: found.id,
      mimeType: 'application/octet-stream',
      updatedAt: Date.now(),
    }).catch(() => {});
    return { exists: true, remoteId: found.id };
  }

  /**
   * Resolves an existing app-created Drive file ID for in-place PATCH updates,
   * evicting stale cache entries if the user permanently deleted the file in Drive.
   */
  private async resolveExistingFileId(
    relativePath: string,
    parentId: string,
    filename: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    const cached = await getDriveCacheEntry(`file:${relativePath}`);
    if (cached) {
      if (await this.verifyDriveEntityNotTrashed(cached.driveId, signal)) {
        return cached.driveId;
      }
      await deleteDriveCacheEntry(`file:${relativePath}`);
    }
    const found = await this.findChildInFolder(parentId, filename, undefined, signal);
    return found?.id ?? null;
  }

  /**
   * Small file (<= 5 MiB) upload: multipart POST for creates, media PATCH for content updates.
   */
  private async uploadSmallBuffer(options: {
    existingFileId: string | null;
    parentId: string;
    filename: string;
    bytes: Uint8Array;
    mimeType: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const { existingFileId, parentId, filename, bytes, mimeType, signal } = options;

    if (existingFileId) {
      const resp = await this.driveFetch(
        `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingFileId)}?uploadType=media&supportsAllDrives=true&fields=id`,
        (token) => ({
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': mimeType,
          },
          body: bytes as Uint8Array<ArrayBuffer>,
        }),
        signal
      );
      if (resp.status === 404) {
        // File vanished concurrently; recreate cleanly
        return this.uploadSmallBuffer({ ...options, existingFileId: null });
      }
      if (!resp.ok) {
        throw new Error(`Google Drive small PATCH failed for ${filename} (HTTP ${resp.status})`);
      }
      const data = (await resp.json()) as { id: string };
      return data.id;
    }

    const boundary = `coursesync_${crypto.randomUUID().replace(/-/g, '')}`;
    const metaPart = new TextEncoder().encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({
        name: filename,
        parents: [parentId],
      })}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`
    );
    const endPart = new TextEncoder().encode(`\r\n--${boundary}--`);
    const body = new Uint8Array(metaPart.byteLength + bytes.byteLength + endPart.byteLength);
    body.set(metaPart, 0);
    body.set(bytes, metaPart.byteLength);
    body.set(endPart, metaPart.byteLength + bytes.byteLength);

    for (let attempt = 0; ; attempt++) {
      try {
        const resp = await this.driveFetch(
          `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&supportsAllDrives=true&fields=id`,
          (token) => ({
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body,
          }),
          signal
        );
        if (!resp.ok) {
          const msg = `Google Drive multipart POST failed for ${filename} (HTTP ${resp.status})`;
          if (resp.status >= 500) throw new DriveServerError(msg, resp.status);
          throw new Error(msg);
        }
        const data = (await resp.json()) as { id: string };
        return data.id;
      } catch (err) {
        const retryable = err instanceof DriveServerError || isTransientDriveNetworkError(err, signal);
        if (attempt >= MAX_DRIVE_RETRIES || !retryable) throw err;
        await sleep(computeBackoffMs(attempt), signal);
        // Multipart create is atomic: if the dropped/5xx POST landed, the complete file now exists.
        // Callers only reach this branch after confirming no same-named file existed beforehand.
        const landed = await this.findChildInFolder(parentId, filename, undefined, signal);
        if (landed) return landed.id;
      }
    }
  }

  /**
   * Shared Streaming Resumable Upload Engine (`POST` Create & `PATCH` Update):
   * - Accumulates strictly in 8 MiB (`8_388_608` B — multiple of 256 KiB) chunks (<=16 MiB RAM)
   * - Validates `Location` origin (`https://www.googleapis.com/`) before sending Bearer tokens
   * - Explicitly branches on `res.status === 308` (`response.ok === false`!) and honors `Range`
   * - A final chunk answered with 308 covering the whole file is completed via a `bytes *\/<total>` query
   * - Queries persisted offset via `Content-Range: bytes *\/<total>` after `5xx`/network drop
   */
  private async uploadResumableStream(options: {
    existingFileId: string | null;
    parentId: string;
    filename: string;
    source: StreamSource;
    signal?: AbortSignal;
  }): Promise<{ fileId: string; sha256: string; bytesWritten: number }> {
    const { existingFileId, parentId, filename, source, signal } = options;

    const initUrl = existingFileId
      ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingFileId)}?uploadType=resumable&supportsAllDrives=true&fields=id`
      : `${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&supportsAllDrives=true&fields=id`;

    const initResp = await this.driveFetch(
      initUrl,
      (token) => {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': source.mimeType,
        };
        if (source.expectedBytes !== undefined) {
          headers['X-Upload-Content-Length'] = String(source.expectedBytes);
        }
        return {
          method: existingFileId ? 'PATCH' : 'POST',
          headers,
          body: JSON.stringify(
            existingFileId ? { name: filename } : { name: filename, parents: [parentId] }
          ),
        };
      },
      signal,
      // Session initiation creates no file until the upload completes: safe to repeat on transient errors
      { retryNetworkErrors: true, retryServerErrors: true }
    );

    if (initResp.status === 404 && existingFileId) {
      return this.uploadResumableStream({ ...options, existingFileId: null });
    }
    if (!initResp.ok) {
      throw new Error(`Google Drive resumable session init failed (HTTP ${initResp.status})`);
    }

    const sessionUri = initResp.headers.get('location');
    if (!isTrustedGoogleUploadLocation(sessionUri)) {
      throw new Error(`Untrusted or missing Google Drive Resumable Location header: ${sessionUri}`);
    }

    const hasher = new IncrementalSha256();
    let chunkBuf = new Uint8Array(DRIVE_RESUMABLE_CHUNK_BYTES);
    let chunkLen = 0;
    let uploadedOffset = 0;
    let finalFileId: string | null = null;

    const sendChunk = async (payload: Uint8Array, isFinal: boolean): Promise<void> => {
      let localStart = 0;
      const targetNext = uploadedOffset + payload.byteLength;
      const totalSizeStr = isFinal ? String(targetNext) : '*';

      // NOTE on `Location`: fetch() uses `redirect: 'follow'`, so a 308 that carried a
      // `Location` header would be followed transparently and never reach this code. Drive's
      // "Resume Incomplete" 308 carries only `Range`, so the session URI never rotates here.

      /**
       * Applies a 308 `Range` (absent Range = 0 bytes persisted) to local state.
       * - 'done': this non-final chunk is fully persisted
       * - 'resend': continue from `localStart` (for a fully persisted FINAL chunk this is an
       *   empty `bytes *\/<total>` status query, which returns the 200/201 file resource with `id`)
       * - 'stalled': nothing new persisted; back off and resend the whole chunk
       */
      const applyResumeIncomplete = (resp: Response): 'done' | 'resend' | 'stalled' => {
        const persistedNext = parseDriveRangeNextOffset(resp.headers.get('range')) ?? 0;
        if (persistedNext >= targetNext) {
          if (!isFinal) {
            uploadedOffset = targetNext;
            return 'done';
          }
          localStart = payload.byteLength;
          return 'resend';
        }
        if (persistedNext > uploadedOffset) {
          localStart = persistedNext - uploadedOffset;
          return 'resend';
        }
        if (persistedNext === uploadedOffset) {
          localStart = 0;
          return 'stalled';
        }
        // Bytes from earlier chunks (no longer buffered) are missing server-side
        throw new DriveResumableFatalError(
          `Google Drive resumable session persisted only ${persistedNext} of ${uploadedOffset} committed bytes`
        );
      };

      for (let retry = 0; retry <= MAX_DRIVE_RETRIES; retry++) {
        const slice = payload.subarray(localStart);
        const startByte = uploadedOffset + localStart;
        const endByte = startByte + slice.byteLength - 1;
        const contentRange =
          slice.byteLength === 0
            ? `bytes */${totalSizeStr}`
            : `bytes ${startByte}-${endByte}/${totalSizeStr}`;

        try {
          const resp = await this.driveFetch(
            sessionUri,
            (token) => ({
              method: 'PUT',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': source.mimeType,
                'Content-Range': contentRange,
              },
              body: slice as Uint8Array<ArrayBuffer>,
            }),
            signal,
            // This loop owns retries: on 5xx / network drop it runs the `bytes */<total>` probe
            // to learn the persisted offset instead of blindly resending (avoids 36x amplification).
            {
              retryServerErrors: false,
              retryNetworkErrors: false,
              timeoutMs: computeChunkTimeoutMs(slice.byteLength, retry),
            }
          );

          // CRITICAL: HTTP 308 Resume Incomplete has `resp.ok === false`! Handle BEFORE `!resp.ok`.
          if (resp.status === 308) {
            const outcome = applyResumeIncomplete(resp);
            if (outcome === 'done') return;
            if (outcome === 'stalled') {
              if (retry < MAX_DRIVE_RETRIES) {
                await sleep(computeBackoffMs(retry), signal);
                continue;
              }
              throw new DriveResumableFatalError(
                `Google Drive resumable chunk made no progress at byte ${uploadedOffset}`
              );
            }
            continue;
          }

          if (resp.status === 200 || resp.status === 201) {
            const data = (await resp.json()) as { id: string };
            finalFileId = data.id;
            uploadedOffset = targetNext;
            return;
          }

          if (resp.status === 404 || resp.status === 410) {
            throw new DriveResumableFatalError(
              `Google Drive resumable upload session expired (HTTP ${resp.status})`
            );
          }

          throw new Error(`Google Drive resumable chunk failed (HTTP ${resp.status})`);
        } catch (err) {
          if (
            err instanceof DriveQuotaExceededError ||
            err instanceof DriveAuthExpiredError ||
            err instanceof DriveResumableFatalError ||
            signal?.aborted ||
            retry >= MAX_DRIVE_RETRIES
          ) {
            throw err;
          }

          // Query persisted byte offset via `Content-Range: bytes */<total>` after transient error
          await sleep(computeBackoffMs(retry), signal);
          try {
            const probeResp = await this.driveFetch(
              sessionUri,
              (token) => ({
                method: 'PUT',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Range': `bytes */${totalSizeStr}`,
                },
              }),
              signal,
              { retryServerErrors: false }
            );
            if (probeResp.status === 200 || probeResp.status === 201) {
              const data = (await probeResp.json()) as { id: string };
              finalFileId = data.id;
              uploadedOffset = targetNext;
              return;
            }
            if (probeResp.status === 308) {
              if (applyResumeIncomplete(probeResp) === 'done') return;
            } else if (probeResp.status === 404 || probeResp.status === 410) {
              throw new DriveResumableFatalError(
                `Resumable upload session lost during recovery probe (HTTP ${probeResp.status})`
              );
            }
          } catch (probeErr) {
            if (
              probeErr instanceof DriveQuotaExceededError ||
              probeErr instanceof DriveAuthExpiredError ||
              probeErr instanceof DriveResumableFatalError ||
              signal?.aborted
            ) {
              throw probeErr;
            }
            // Probe itself hit transient network error; continue remaining retry attempts
          }
        }
      }

      throw new Error(
        `Google Drive resumable chunk failed after ${MAX_DRIVE_RETRIES + 1} attempts at byte ${uploadedOffset}`
      );
    };

    const appendBytes = async (incoming: Uint8Array): Promise<void> => {
      hasher.update(incoming);
      let pos = 0;
      while (pos < incoming.byteLength) {
        const space = DRIVE_RESUMABLE_CHUNK_BYTES - chunkLen;
        const take = Math.min(space, incoming.byteLength - pos);
        chunkBuf.set(incoming.subarray(pos, pos + take), chunkLen);
        chunkLen += take;
        pos += take;

        // Flush full 8 MiB chunk ONLY when we know more bytes follow (keep final bytes for final PUT!)
        if (chunkLen === DRIVE_RESUMABLE_CHUNK_BYTES && pos < incoming.byteLength) {
          await sendChunk(chunkBuf, false);
          chunkBuf = new Uint8Array(DRIVE_RESUMABLE_CHUNK_BYTES);
          chunkLen = 0;
        }
      }
    };

    if (source.headerChunk.byteLength > 0) {
      await appendBytes(source.headerChunk);
    }

    if (source.restStream) {
      const reader = source.restStream.getReader();
      let streamCompleted = false;
      try {
        while (true) {
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            throw signal.reason ?? new DOMException('Aborted', 'AbortError');
          }
          const { done, value } = await reader.read();
          if (done) {
            streamCompleted = true;
            break;
          }
          if (value && value.byteLength > 0) {
            if (chunkLen === DRIVE_RESUMABLE_CHUNK_BYTES) {
              await sendChunk(chunkBuf, false);
              chunkBuf = new Uint8Array(DRIVE_RESUMABLE_CHUNK_BYTES);
              chunkLen = 0;
            }
            await appendBytes(value);
          }
        }
      } finally {
        if (!streamCompleted) {
          await reader.cancel().catch(() => {});
        }
        reader.releaseLock();
      }
    }

    // Send final chunk (may be < 8 MiB, including 0..8 MiB tail) with exact total byte count
    await sendChunk(chunkBuf.subarray(0, chunkLen), true);

    if (!finalFileId) {
      throw new Error(`Google Drive resumable upload finished without returning file ID for ${filename}`);
    }

    return {
      fileId: finalFileId,
      sha256: hasher.digestHex(),
      bytesWritten: hasher.getBytesHashed(),
    };
  }

  async writeStream(
    relativePath: string,
    source: StreamSource,
    signal?: AbortSignal
  ): Promise<WriteResult> {
    const parts = relativePath.split('/').filter(Boolean);
    const filename = parts.pop();
    if (!filename) throw new Error(`Invalid relativePath: ${relativePath}`);

    const dirPath = parts.join('/');
    const parentId = await this.ensureDirectory(dirPath, signal);
    const existingFileId = await this.resolveExistingFileId(relativePath, parentId, filename, signal);

    let fileId: string;
    let sha256: string;
    let bytesWritten: number;

    if (
      source.expectedBytes !== undefined &&
      source.expectedBytes <= DRIVE_SIMPLE_UPLOAD_MAX_BYTES
    ) {
      const chunks: Uint8Array[] = [];
      const hashRes = await consumeStreamWithHash(
        source,
        async (chunk) => {
          chunks.push(chunk);
        },
        signal
      );
      const buf = new Uint8Array(hashRes.bytesWritten);
      let off = 0;
      for (const c of chunks) {
        buf.set(c, off);
        off += c.byteLength;
      }
      fileId = await this.uploadSmallBuffer({
        existingFileId,
        parentId,
        filename,
        bytes: buf,
        mimeType: source.mimeType,
        signal,
      });
      sha256 = hashRes.sha256;
      bytesWritten = hashRes.bytesWritten;
    } else {
      const res = await this.uploadResumableStream({
        existingFileId,
        parentId,
        filename,
        source,
        signal,
      });
      fileId = res.fileId;
      sha256 = res.sha256;
      bytesWritten = res.bytesWritten;
    }

    if (this.inBatch) {
      this.batchVerifiedAliveIds.add(fileId);
      this.batchFolderChildCache.set(
        this.childCacheKey(parentId, filename, undefined),
        { id: fileId, name: filename }
      );
    }

    await putDriveCacheEntry({
      path: `file:${relativePath}`,
      driveId: fileId,
      mimeType: source.mimeType,
      updatedAt: Date.now(),
    });

    return {
      remoteId: fileId,
      path: relativePath,
      bytesWritten,
      sha256,
    };
  }

  /**
   * Moves a temporary original we uploaded (PDF unification) to Drive Trash (recoverable for
   * 30 days; never a hard DELETE). Refuses unless:
   * - `remoteId` (our journal's file id) and `expectedSha256` are present,
   * - the file exists, is not trashed, is not a Google-native doc, still has the expected
   *   name and still sits in the folder that `relativePath` resolves to (not moved/renamed),
   * - Drive's `sha256Checksum`, when returned, equals `expectedSha256` (user edit => refuse).
   * When Drive omits `sha256Checksum` (not guaranteed for every file) we fall back to the size:
   * Drive's `size` must equal the caller's `expectedBytes`; with either missing we refuse.
   * (md5 is not compared: the journal does not record one.)
   */
  async deleteOwnedFile(opts: DeleteOwnedFileOptions): Promise<DeleteOwnedFileResult> {
    const { relativePath, remoteId, expectedSha256, expectedBytes, signal } = opts;
    signal?.throwIfAborted();
    if (!remoteId) return { removed: false, reason: 'no Drive file id recorded' };
    if (!expectedSha256) return { removed: false, reason: 'no recorded sha256 to verify ownership' };

    const parts = relativePath.split('/').filter(Boolean);
    const filename = parts.pop();
    if (!filename) return { removed: false, reason: 'invalid relative path' };

    const evictCacheIfOurs = async (knownParentId?: string): Promise<void> => {
      this.batchVerifiedAliveIds.delete(remoteId);
      if (knownParentId) this.invalidateChildCacheForName(knownParentId, filename);
      try {
        const cached = await getDriveCacheEntry(`file:${relativePath}`);
        if (cached?.driveId === remoteId) await deleteDriveCacheEntry(`file:${relativePath}`);
      } catch {
        /* ignore */
      }
    };

    const metaResp = await this.driveFetch(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(remoteId)}?fields=id,name,mimeType,trashed,sha256Checksum,size,parents&supportsAllDrives=true`,
      (token) => ({ method: 'GET', headers: { Authorization: `Bearer ${token}` } }),
      signal
    );
    if (metaResp.status === 404) {
      await evictCacheIfOurs();
      return { removed: false, reason: 'file not found in Drive' };
    }
    if (metaResp.status === 403) {
      // e.g. file now owned by someone else / no access; only rate limits should abort the run
      const reason = await parseDriveErrorReason(metaResp);
      if (reason === 'userRateLimitExceeded' || reason === 'rateLimitExceeded' || reason === 'quotaExceeded') {
        throw new Error(`Google Drive rate limit while checking ${remoteId} (${reason})`);
      }
      return { removed: false, reason: `Drive refused metadata access (${reason ?? 'forbidden'})` };
    }
    if (!metaResp.ok) {
      throw new Error(`Google Drive metadata lookup failed for ${remoteId} (HTTP ${metaResp.status})`);
    }
    const meta = (await metaResp.json()) as {
      id?: string;
      name?: string;
      mimeType?: string;
      trashed?: boolean;
      sha256Checksum?: string;
      size?: string;
      parents?: string[];
    };
    if (!meta.id || meta.trashed) {
      await evictCacheIfOurs();
      return { removed: false, reason: 'file already trashed or missing' };
    }
    if (meta.mimeType?.startsWith('application/vnd.google-apps.')) {
      return { removed: false, reason: 'file is a Google-native document (converted or edited)' };
    }
    if (meta.name !== filename) {
      return { removed: false, reason: 'file was renamed in Drive' };
    }
    if (meta.sha256Checksum) {
      if (meta.sha256Checksum.toLowerCase() !== expectedSha256.toLowerCase()) {
        return { removed: false, reason: 'file content changed since upload (sha256 mismatch)' };
      }
    } else {
      const driveSize = meta.size !== undefined ? Number(meta.size) : NaN;
      if (typeof expectedBytes !== 'number' || !Number.isFinite(driveSize)) {
        return { removed: false, reason: 'Drive returned no checksum and size cannot be verified' };
      }
      if (driveSize !== expectedBytes) {
        return { removed: false, reason: 'file content changed since upload (size mismatch)' };
      }
    }

    const parentId = await this.resolveDirectoryReadOnly(parts.join('/'), signal);
    if (!parentId || !meta.parents?.includes(parentId)) {
      return { removed: false, reason: 'file was moved to a different folder' };
    }

    signal?.throwIfAborted();
    const trashResp = await this.driveFetch(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(remoteId)}?fields=id,trashed&supportsAllDrives=true`,
      (token) => ({
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashed: true }),
      }),
      signal
    );
    if (trashResp.status === 404) {
      await evictCacheIfOurs(parentId);
      return { removed: false, reason: 'file not found in Drive' };
    }
    if (trashResp.status === 403) {
      // e.g. shared-drive role without trash rights; not an auth failure for the whole run
      const reason = await parseDriveErrorReason(trashResp);
      if (reason === 'userRateLimitExceeded' || reason === 'rateLimitExceeded' || reason === 'quotaExceeded') {
        throw new Error(`Google Drive rate limit while trashing ${remoteId} (${reason})`);
      }
      return { removed: false, reason: `Drive refused to trash file (${reason ?? 'forbidden'})` };
    }
    if (!trashResp.ok) {
      throw new Error(`Google Drive trash failed for ${remoteId} (HTTP ${trashResp.status})`);
    }
    await evictCacheIfOurs(parentId).catch(() => {});
    return { removed: true };
  }

  async writeText(
    relativePath: string,
    content: string,
    mimeType = 'text/markdown;charset=utf-8'
  ): Promise<WriteResult> {
    const bytes = new TextEncoder().encode(content);
    const sha256 = computeStringSha256(content);
    const res = await this.writeStream(relativePath, {
      headerChunk: bytes,
      restStream: null,
      expectedBytes: bytes.byteLength,
      mimeType,
    });
    return { ...res, sha256 };
  }
}

/**
 * Offscreen-side token provider that delegates all `chrome.identity` operations to the Service Worker.
 */
export function createSwRpcTokenProvider(): GoogleTokenProvider {
  return {
    async getAccessToken(interactive) {
      const res = await callSwRpc<{ token: string | null }>({
        type: 'RPC_GOOGLE_GET_TOKEN',
        interactive,
      });
      return res?.token ?? null;
    },
    async invalidateAccessToken(token) {
      await callSwRpc({
        type: 'RPC_GOOGLE_INVALIDATE_TOKEN',
        token,
      });
    },
  };
}
