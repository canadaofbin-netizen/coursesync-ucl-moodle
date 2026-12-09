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
  hasCandidateCopy,
  putDriveCacheEntry,
} from '../shared/db';
import { callSwRpc } from '../shared/messaging';
import { computeBackoffMs, parseRetryAfterMs, sleep } from '../core/rateLimiter';
import { createTimeoutController } from '../core/sessionDetector';
import {
  IncrementalSha256,
  computeStringSha256,
  consumeStreamWithHash,
} from '../core/streamPipeline';
import type { AdapterReadyCheck, StorageAdapter, StreamSource, WriteResult } from './adapter';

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

/**
 * Creates a default `My Drive/UCL_Moodle_Sync` root folder (zero external Picker dependency).
 */
export async function createDefaultDriveRootFolder(
  accessToken: string,
  folderName = 'UCL_Moodle_Sync',
  fetchImpl?: typeof fetch
): Promise<{ id: string; name: string }> {
  const safeFetch = resolveFetch(fetchImpl);
  // Reuse existing app-created folder of same name in My Drive root if already present
  const q = `name = '${escapeDriveQueryValue(folderName)}' and 'root' in parents and mimeType = '${DRIVE_FOLDER_MIME}' and trashed = false`;
  const listUrl = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  const listResp = await safeFetch(listUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (listResp.ok) {
    const data = (await listResp.json()) as { files?: Array<{ id: string; name: string }> };
    if (data.files && data.files.length > 0) {
      return data.files[0];
    }
  }

  const createResp = await safeFetch(`${DRIVE_API_BASE}/files?supportsAllDrives=true&fields=id,name`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: folderName,
      mimeType: DRIVE_FOLDER_MIME,
    }),
  });
  if (!createResp.ok) {
    throw new Error(`Failed to create default Google Drive folder (HTTP ${createResp.status})`);
  }
  return (await createResp.json()) as { id: string; name: string };
}

export class GoogleDriveAdapter implements StorageAdapter {
  readonly mode = 'google_drive' as const;
  readonly maxSegmentLength = MAX_DRIVE_SEGMENT_LENGTH;
  readonly maxRelativePathLength = MAX_DRIVE_RELATIVE_PATH_LENGTH;

  private readonly rootFolderId: string;
  private readonly tokenProvider: GoogleTokenProvider;
  private readonly fetchImpl: typeof fetch;
  private readonly inflightFolderCreates = new Map<string, Promise<string>>();

  constructor(options: {
    rootFolderId: string;
    tokenProvider: GoogleTokenProvider;
    fetchImpl?: typeof fetch;
  }) {
    this.rootFolderId = options.rootFolderId;
    this.tokenProvider = options.tokenProvider;
    this.fetchImpl = resolveFetch(options.fetchImpl);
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
        `${DRIVE_API_BASE}/files/${encodeURIComponent(this.rootFolderId)}?fields=id,trashed,capabilities(canAddChildren)&supportsAllDrives=true`,
        (tok) => ({
          method: 'GET',
          headers: { Authorization: `Bearer ${tok}` },
        })
      );
      if (metaResp.status === 404) {
        await clearDriveCacheStore().catch(() => {});
        return {
          ready: false,
          reason: 'NO_FOLDER',
          detail: 'Selected Google Drive folder was deleted or is no longer accessible. Pick a folder in Settings.',
        };
      }
      if (metaResp.ok) {
        const meta = (await metaResp.json()) as {
          id?: string;
          trashed?: boolean;
          capabilities?: { canAddChildren?: boolean };
        };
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

  /**
   * Executes a Google Drive API request with:
   * - Automatic 401 token invalidation & single refresh retry
   * - HTTP 429 & HTTP 403 (`userRateLimitExceeded` / `rateLimitExceeded` / `quotaExceeded`) exponential backoff
   * - Terminal HTTP 403 `storageQuotaExceeded` / `teamDriveFileLimitExceeded` immediate halt
   */
  private async driveFetch(
    url: string,
    initFactory: (token: string) => RequestInit,
    signal?: AbortSignal,
    options: { retryServerErrors?: boolean; timeoutMs?: number } = {}
  ): Promise<Response> {
    const retryServerErrors = options.retryServerErrors ?? true;
    const timeoutMs = options.timeoutMs ?? 45_000;

    let token = await this.tokenProvider.getAccessToken(false);
    if (!token) throw new DriveAuthExpiredError();

    let refreshedOn401 = false;

    for (let attempt = 0; attempt <= MAX_DRIVE_RETRIES; attempt++) {
      const timeout = createTimeoutController(signal, timeoutMs);
      let resp: Response;
      try {
        resp = await this.fetchImpl(url, {
          ...initFactory(token),
          signal: timeout.signal,
        });
      } finally {
        timeout.cleanup();
      }

      if (resp.status === 401 && !refreshedOn401) {
        refreshedOn401 = true;
        await this.tokenProvider.invalidateAccessToken(token);
        token = await this.tokenProvider.getAccessToken(false);
        if (!token) throw new DriveAuthExpiredError();
        continue;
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

  private async verifyDriveEntityNotTrashed(driveId: string, signal?: AbortSignal): Promise<boolean> {
    const resp = await this.driveFetch(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(driveId)}?fields=id,trashed&supportsAllDrives=true`,
      (token) => ({
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      }),
      signal
    );
    if (resp.status === 404) return false;
    if (!resp.ok) return false;
    const data = (await resp.json()) as { id?: string; trashed?: boolean };
    return Boolean(data.id && !data.trashed);
  }

  private async findChildInFolder(
    parentId: string,
    name: string,
    mimeTypeFilter?: string,
    signal?: AbortSignal
  ): Promise<{ id: string; name: string } | null> {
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
      if (pageToken) params.set('pageToken', pageToken);

      const resp = await this.driveFetch(
        `${DRIVE_API_BASE}/files?${params.toString()}`,
        (token) => ({
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
        }),
        signal
      );

      if (resp.status === 404) return null;
      if (!resp.ok) {
        throw new Error(`Google Drive files.list failed (HTTP ${resp.status})`);
      }

      const data = (await resp.json()) as {
        files?: Array<{ id: string; name: string }>;
        nextPageToken?: string;
      };
      if (data.files && data.files.length > 0) {
        return data.files[0];
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }

    return null;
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
        if (existingChild) {
          parentId = existingChild.id;
        } else {
          const createResp = await this.driveFetch(
            `${DRIVE_API_BASE}/files?supportsAllDrives=true&fields=id`,
            (token) => ({
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                name: seg,
                mimeType: DRIVE_FOLDER_MIME,
                parents: [parentId],
              }),
            }),
            signal
          );
          if (!createResp.ok) {
            throw new Error(`Google Drive folder creation failed for "${seg}" (HTTP ${createResp.status})`);
          }
          const created = (await createResp.json()) as { id: string };
          parentId = created.id;
        }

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

  async fileExists(relativePath: string, remoteId?: string): Promise<boolean> {
    if (remoteId) {
      const alive = await this.verifyDriveEntityNotTrashed(remoteId);
      if (alive) return true;
      await deleteDriveCacheEntry(`file:${relativePath}`);
    }
    const cached = await getDriveCacheEntry(`file:${relativePath}`);
    if (cached) {
      const alive = await this.verifyDriveEntityNotTrashed(cached.driveId);
      if (alive) return true;
      await deleteDriveCacheEntry(`file:${relativePath}`);
    }
    const parts = relativePath.split('/').filter(Boolean);
    const filename = parts.pop();
    if (!filename) return false;
    const dirPath = parts.join('/');
    const dirCached = dirPath ? await getDriveCacheEntry(`dir:${dirPath}`) : null;
    const parentId = dirPath ? dirCached?.driveId : this.rootFolderId;
    if (!parentId) return false;
    const found = await this.findChildInFolder(parentId, filename);
    return Boolean(found);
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
      throw new Error(`Google Drive multipart POST failed for ${filename} (HTTP ${resp.status})`);
    }
    const data = (await resp.json()) as { id: string };
    return data.id;
  }

  /**
   * Shared Streaming Resumable Upload Engine (`POST` Create & `PATCH` Update):
   * - Accumulates strictly in 8 MiB (`8_388_608` B — multiple of 256 KiB) chunks (<=16 MiB RAM)
   * - Validates `Location` origin (`https://www.googleapis.com/`) before sending Bearer tokens
   * - Explicitly branches on `res.status === 308` (`response.ok === false`!) and honors `Range` & rotated `Location`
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
      signal
    );

    if (initResp.status === 404 && existingFileId) {
      return this.uploadResumableStream({ ...options, existingFileId: null });
    }
    if (!initResp.ok) {
      throw new Error(`Google Drive resumable session init failed (HTTP ${initResp.status})`);
    }

    let sessionUri = initResp.headers.get('location');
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
      const totalSizeStr = isFinal ? String(uploadedOffset + payload.byteLength) : '*';

      for (let retry = 0; retry <= MAX_DRIVE_RETRIES; retry++) {
        const slice = localStart === 0 ? payload : payload.subarray(localStart);
        const startByte = uploadedOffset + localStart;
        const endByte = startByte + slice.byteLength - 1;
        const contentRange =
          slice.byteLength === 0
            ? `bytes */${totalSizeStr}`
            : `bytes ${startByte}-${endByte}/${totalSizeStr}`;

        try {
          const resp = await this.driveFetch(
            sessionUri!,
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
            // Avoid 36x retry amplification: let this loop run the `bytes */<total>` recovery probe on 5xx
            { retryServerErrors: false, timeoutMs: 90_000 }
          );

          // CRITICAL: HTTP 308 Resume Incomplete has `resp.ok === false`! Handle BEFORE `!resp.ok`.
          if (resp.status === 308) {
            const rotatedLoc = resp.headers.get('location');
            if (isTrustedGoogleUploadLocation(rotatedLoc)) {
              sessionUri = rotatedLoc;
            }
            const persistedNext = parseDriveRangeNextOffset(resp.headers.get('range'));
            if (persistedNext !== null) {
              const targetNext = uploadedOffset + payload.byteLength;
              if (persistedNext >= targetNext) {
                uploadedOffset = targetNext;
                return;
              }
              if (persistedNext > uploadedOffset) {
                localStart = persistedNext - uploadedOffset;
                continue;
              }
              // persistedNext <= uploadedOffset: chunk was not stored yet; retry cleanly
              localStart = 0;
              if (retry < MAX_DRIVE_RETRIES) {
                await sleep(computeBackoffMs(retry), signal);
                continue;
              }
              throw new Error(`Google Drive resumable chunk made no progress at byte ${uploadedOffset}`);
            } else {
              // Per Google Drive Resumable spec, 308 with NO Range header means 0 bytes persisted so far!
              if (uploadedOffset === 0) {
                localStart = 0;
                if (retry < MAX_DRIVE_RETRIES) {
                  await sleep(computeBackoffMs(retry), signal);
                  continue;
                }
                throw new Error('Google Drive returned HTTP 308 without Range header repeatedly');
              }
              throw new Error(`Google Drive returned HTTP 308 without Range at offset ${uploadedOffset}`);
            }
          }

          if (resp.status === 200 || resp.status === 201) {
            const data = (await resp.json()) as { id: string };
            finalFileId = data.id;
            uploadedOffset += payload.byteLength;
            return;
          }

          if (resp.status === 404 || resp.status === 410) {
            throw new Error(`Google Drive resumable upload session expired (HTTP ${resp.status})`);
          }

          throw new Error(`Google Drive resumable chunk failed (HTTP ${resp.status})`);
        } catch (err) {
          if (
            err instanceof DriveQuotaExceededError ||
            err instanceof DriveAuthExpiredError ||
            signal?.aborted ||
            retry >= MAX_DRIVE_RETRIES
          ) {
            throw err;
          }

          // Query persisted byte offset via `Content-Range: bytes */<total>` after transient error
          await sleep(computeBackoffMs(retry), signal);
          try {
            const probeResp = await this.driveFetch(
              sessionUri!,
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
              uploadedOffset += payload.byteLength;
              return;
            }
            if (probeResp.status === 308) {
              const rotatedLoc = probeResp.headers.get('location');
              if (isTrustedGoogleUploadLocation(rotatedLoc)) {
                sessionUri = rotatedLoc;
              }
              const persistedNext = parseDriveRangeNextOffset(probeResp.headers.get('range'));
              if (persistedNext !== null && persistedNext >= uploadedOffset) {
                const targetNext = uploadedOffset + payload.byteLength;
                if (persistedNext >= targetNext) {
                  uploadedOffset = targetNext;
                  return;
                }
                localStart = persistedNext - uploadedOffset;
              } else if (persistedNext === null && uploadedOffset === 0) {
                localStart = 0;
              }
            } else if (probeResp.status === 404 || probeResp.status === 410) {
              throw new Error(`Resumable upload session lost during recovery probe (HTTP ${probeResp.status})`);
            }
          } catch (probeErr) {
            if (
              probeErr instanceof DriveQuotaExceededError ||
              probeErr instanceof DriveAuthExpiredError ||
              signal?.aborted ||
              (probeErr instanceof Error && probeErr.message.includes('session lost'))
            ) {
              throw probeErr;
            }
            // Probe itself hit transient network error; continue remaining retry attempts
          }
        }
      }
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

  async createIfNotExistsStream(
    relativePath: string,
    source: StreamSource,
    signal?: AbortSignal
  ): Promise<WriteResult> {
    if ((await hasCandidateCopy(relativePath)) || (await this.fileExists(relativePath))) {
      await source.restStream?.cancel().catch(() => {});
      return {
        path: relativePath,
        bytesWritten: 0,
        sha256: '',
        skippedExisting: true,
      };
    }
    return this.writeStream(relativePath, source, signal);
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
