import {
  MAX_LOCAL_RELATIVE_PATH_LENGTH,
  MAX_LOCAL_SEGMENT_LENGTH,
  OPFS_SPOOL_THRESHOLD_BYTES,
  OPFS_TEMP_PREFIX,
} from '../shared/constants';
import { callSwRpc } from '../shared/messaging';
import { sanitizePathSegment } from '../core/filenameResolver';
import { computeStringSha256, consumeStreamWithHash } from '../core/streamPipeline';
import {
  type AdapterReadyCheck,
  type DeleteOwnedFileOptions,
  type DeleteOwnedFileResult,
  DownloadUserCanceledError,
  type ExistingFileProbe,
  LocalDiskFullError,
  type StorageAdapter,
  type StreamSource,
  type WriteResult,
  isLocalDiskFullError,
} from './adapter';

export { DownloadUserCanceledError };

export interface DownloadsRpcTransport {
  downloadBlob(
    params: {
      requestId: string;
      blobUrl: string;
      filename: string;
      conflictAction: 'overwrite' | 'uniquify';
      opfsTempName: string | null;
    },
    signal?: AbortSignal
  ): Promise<{ downloadId: number; state: 'complete' | 'interrupted'; error?: string }>;
  setDownloadsUi(enabled: boolean): Promise<void>;
  searchDownloadExists(downloadId: number): Promise<boolean>;
  findDownloadByPath?(expectedPathSuffix: string): Promise<{ exists: boolean; downloadId?: number }>;
  listDownloadsForSubfolder?(rootSubfolder: string): Promise<Record<string, number>>;
}

/** Separator-, case- and Unicode-normalized (NFC; macOS reports NFD) path for comparisons. */
export function normalizePathForCompare(path: string): string {
  return path.normalize('NFC').replace(/\\/g, '/').replace(/\/{2,}/g, '/').toLowerCase();
}

/**
 * Removes any orphaned `opfs-spool-*` temporary files left behind if Chrome crashed
 * mid-download during a prior sync. Call strictly after acquiring the Web Lock when
 * no downloads are currently in flight.
 */
export async function sweepOrphanedOpfsTempFiles(): Promise<number> {
  let removed = 0;
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return 0;
    const root = await navigator.storage.getDirectory();
    const iter = (root as unknown as { keys?: () => AsyncIterableIterator<string> }).keys?.();
    if (!iter) return 0;
    for await (const name of iter) {
      if (name.startsWith(OPFS_TEMP_PREFIX)) {
        await root.removeEntry(name).catch(() => {});
        removed++;
      }
    }
  } catch {
    // OPFS unavailable or permission restricted
  }
  return removed;
}

async function createOpfsFileHandle(tempName: string): Promise<FileSystemFileHandle | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
    const root = await navigator.storage.getDirectory();
    return await root.getFileHandle(tempName, { create: true });
  } catch {
    return null;
  }
}

async function deleteOpfsFile(tempName: string): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return;
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(tempName);
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Joins the Downloads root subfolder with an organizer-produced relative path for
 * `chrome.downloads.download({ filename })`. Segment sanitization (reserved names, leading
 * dots, extensions) is owned by `filenameResolver`; this only refuses shapes that could
 * escape the Downloads subfolder or that Chrome rejects outright, so the adapter never
 * introduces unsafe segments of its own.
 */
export function buildDownloadsFilename(rootSubfolder: string, relativePath: string): string {
  if (/^[\\/]|^[A-Za-z]:|\\/.test(relativePath) || /[\x00-\x1f\x7f]/.test(relativePath)) {
    throw new Error(`Unsafe Downloads path rejected: ${JSON.stringify(relativePath)}`);
  }
  const segments = relativePath.split('/').filter((seg) => seg !== '');
  if (segments.length === 0 || segments.some((seg) => seg === '.' || seg === '..')) {
    throw new Error(`Unsafe Downloads path rejected: ${JSON.stringify(relativePath)}`);
  }
  return [rootSubfolder, ...segments].join('/');
}

export function safeRootSubfolder(rootSubfolder: string): string {
  const sanitized = sanitizePathSegment(rootSubfolder || 'UCL_Moodle_Sync', { maxLength: 35 });
  // Never let the root collapse to '', '.', '..' or a hidden dot-folder
  if (!sanitized || sanitized.startsWith('.')) return 'UCL_Moodle_Sync';
  return sanitized;
}

/**
 * Relative-path budget for a Downloads subfolder: the MAX_LOCAL_RELATIVE_PATH_LENGTH Windows-safe budget minus
 * `<rootSubfolder>/` (never below 75). Shared with the Options folder preview.
 */
export function downloadsMaxRelativePathLength(rootSubfolder: string): number {
  return Math.max(75, MAX_LOCAL_RELATIVE_PATH_LENGTH - (safeRootSubfolder(rootSubfolder).length + 1));
}

export class DownloadsAdapter implements StorageAdapter {
  readonly mode = 'downloads' as const;
  readonly maxSegmentLength = MAX_LOCAL_SEGMENT_LENGTH;
  readonly maxRelativePathLength: number;
  private readonly rootSubfolder: string;
  private readonly transport: DownloadsRpcTransport;
  private downloadsUiSuppressed = false;
  private inBatch = false;
  private batchPathIndex: Map<string, number> | null = null;
  private batchIndexPromise: Promise<Map<string, number> | null> | null = null;

  constructor(rootSubfolder: string, transport: DownloadsRpcTransport) {
    this.rootSubfolder = safeRootSubfolder(rootSubfolder);
    // Reserve rootSubfolder + '/' out of MAX_LOCAL_RELATIVE_PATH_LENGTH (160-char Windows MAX_PATH budget)
    this.maxRelativePathLength = downloadsMaxRelativePathLength(this.rootSubfolder);
    this.transport = transport;
  }

  async checkReady(): Promise<AdapterReadyCheck> {
    return { ready: true };
  }

  private async suppressDownloadsUiOnce(): Promise<void> {
    if (this.downloadsUiSuppressed) return;
    this.downloadsUiSuppressed = true;
    await this.transport.setDownloadsUi(false).catch(() => {});
  }

  async beginBatch(): Promise<void> {
    // Lazy suppression & lazy 1-shot path indexing: 0-new-file mornings make ZERO downloads API calls
    this.downloadsUiSuppressed = false;
    this.inBatch = true;
    this.batchPathIndex = null;
    this.batchIndexPromise = null;
  }

  async endBatch(): Promise<void> {
    this.inBatch = false;
    this.batchPathIndex = null;
    this.batchIndexPromise = null;
    if (this.downloadsUiSuppressed) {
      this.downloadsUiSuppressed = false;
      await this.transport.setDownloadsUi(true).catch(() => {});
    }
  }

  private async ensureBatchPathIndex(): Promise<Map<string, number> | null> {
    if (!this.inBatch || !this.transport.listDownloadsForSubfolder) return null;
    if (this.batchPathIndex) return this.batchPathIndex;
    if (this.batchIndexPromise) return this.batchIndexPromise;
    this.batchIndexPromise = (async () => {
      try {
        const raw = await this.transport.listDownloadsForSubfolder!(this.rootSubfolder);
        const map = new Map<string, number>();
        for (const [normSuffix, id] of Object.entries(raw ?? {})) {
          if (typeof id === 'number' && id > 0) {
            map.set(normalizePathForCompare(normSuffix).replace(/^\/+/, ''), id);
          }
        }
        this.batchPathIndex = map;
        return map;
      } catch {
        return null;
      } finally {
        this.batchIndexPromise = null;
      }
    })();
    return this.batchIndexPromise;
  }

  async fileExists(relativePath: string, remoteId?: string): Promise<boolean> {
    if (!remoteId) {
      if (this.transport.findDownloadByPath || this.transport.listDownloadsForSubfolder) {
        const probe = await this.probeExistingFile(relativePath);
        return probe.exists;
      }
      return true; // IndexedDB journal tracks existence when no downloadId is stored
    }
    const idNum = Number(remoteId);
    if (!Number.isInteger(idNum) || idNum <= 0) return true;
    try {
      return await this.transport.searchDownloadExists(idNum);
    } catch {
      return true;
    }
  }

  async probeExistingFile(relativePath: string): Promise<ExistingFileProbe> {
    let fullFilename: string;
    try {
      fullFilename = buildDownloadsFilename(this.rootSubfolder, relativePath);
    } catch {
      return { exists: false };
    }

    const index = await this.ensureBatchPathIndex();
    if (index) {
      const key = normalizePathForCompare(fullFilename).replace(/^\/+/, '');
      const hitId = index.get(key);
      return typeof hitId === 'number' && hitId > 0
        ? { exists: true, remoteId: String(hitId) }
        : { exists: false };
    }

    if (!this.transport.findDownloadByPath) return { exists: false };
    try {
      const res = await this.transport.findDownloadByPath(fullFilename);
      if (res?.exists) {
        return {
          exists: true,
          ...(typeof res.downloadId === 'number' && res.downloadId > 0
            ? { remoteId: String(res.downloadId) }
            : {}),
        };
      }
      return { exists: false };
    } catch {
      return { exists: false };
    }
  }

  /**
   * Never deletes. Extensions cannot read files back from the Downloads folder, so there is no
   * way to confirm the user didn't edit the original in place, and `chrome.downloads.removeFile`
   * is irreversible (no Trash). PDF unification therefore keeps the original in this mode.
   */
  async deleteOwnedFile(opts: DeleteOwnedFileOptions): Promise<DeleteOwnedFileResult> {
    opts.signal?.throwIfAborted();
    return { removed: false, reason: "Downloads folder can't confirm the file wasn't edited" };
  }

  async writeStream(
    relativePath: string,
    source: StreamSource,
    signal?: AbortSignal
  ): Promise<WriteResult> {
    const res = await this.executeDownload(relativePath, source, 'overwrite', signal);
    if (this.batchPathIndex && res.remoteId) {
      try {
        const full = buildDownloadsFilename(this.rootSubfolder, relativePath);
        const key = normalizePathForCompare(full).replace(/^\/+/, '');
        const idNum = Number(res.remoteId);
        if (Number.isInteger(idNum) && idNum > 0) this.batchPathIndex.set(key, idNum);
      } catch {
        // Ignore index update error
      }
    }
    return res;
  }

  async writeText(
    relativePath: string,
    content: string,
    _mimeType = 'text/markdown;charset=utf-8'
  ): Promise<WriteResult> {
    const fullFilename = buildDownloadsFilename(this.rootSubfolder, relativePath);
    const bytes = new TextEncoder().encode(content);
    const sha256 = computeStringSha256(content);
    // Always use application/octet-stream for chrome.downloads blob URLs so Chromium's
    // EnsureSafeExtension never rewrites .md/.Rmd/.R/.py/.ipynb extensions to .txt.
    const blob = new Blob([bytes], { type: 'application/octet-stream' });
    const blobUrl = URL.createObjectURL(blob);
    const requestId = crypto.randomUUID();

    try {
      await this.suppressDownloadsUiOnce();
      const res = await this.transport.downloadBlob({
        requestId,
        blobUrl,
        filename: fullFilename,
        conflictAction: 'overwrite',
        opfsTempName: null,
      });
      if (res.state !== 'complete') {
        if (res.error === 'FILE_NO_SPACE') {
          throw new LocalDiskFullError(`Disk full (FILE_NO_SPACE) saving ${relativePath}`);
        }
        throw new Error(`Download interrupted for ${relativePath}: ${res.error ?? 'unknown'}`);
      }
      return {
        remoteId: String(res.downloadId),
        path: relativePath,
        bytesWritten: bytes.byteLength,
        sha256,
      };
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  }

  private async executeDownload(
    relativePath: string,
    source: StreamSource,
    conflictAction: 'overwrite' | 'uniquify',
    signal?: AbortSignal
  ): Promise<WriteResult> {
    let fullFilename: string;
    try {
      fullFilename = buildDownloadsFilename(this.rootSubfolder, relativePath);
    } catch (err) {
      await source.restStream?.cancel().catch(() => {});
      throw err;
    }
    const shouldSpoolToOpfs =
      (source.expectedBytes !== undefined && source.expectedBytes > OPFS_SPOOL_THRESHOLD_BYTES) ||
      (source.expectedBytes === undefined && source.restStream !== null);

    let opfsTempName: string | null = null;
    let opfsHandle: FileSystemFileHandle | null = null;
    let opfsWritable: FileSystemWritableFileStream | null = null;

    if (shouldSpoolToOpfs) {
      opfsTempName = `${OPFS_TEMP_PREFIX}${crypto.randomUUID()}`;
      opfsHandle = await createOpfsFileHandle(opfsTempName);
      if (opfsHandle) {
        try {
          opfsWritable = await opfsHandle.createWritable();
        } catch (err) {
          await deleteOpfsFile(opfsTempName);
          if (isLocalDiskFullError(err)) {
            await source.restStream?.cancel().catch(() => {});
            throw err instanceof LocalDiskFullError
              ? err
              : new LocalDiskFullError(`Disk full while spooling ${relativePath}`);
          }
          opfsHandle = null;
          opfsTempName = null;
        }
      } else {
        opfsTempName = null;
      }
    }

    const memChunks: Uint8Array[] = [];
    let sha256 = '';
    let bytesWritten = 0;

    try {
      const hashRes = await consumeStreamWithHash(
        source,
        async (chunk) => {
          if (opfsWritable) {
            await opfsWritable.write(chunk as Uint8Array<ArrayBuffer>);
          } else {
            memChunks.push(chunk);
          }
        },
        signal
      );
      sha256 = hashRes.sha256;
      bytesWritten = hashRes.bytesWritten;

      if (opfsWritable) {
        await opfsWritable.close();
        opfsWritable = null;
      }
    } catch (err) {
      if (opfsWritable) {
        await opfsWritable.abort().catch(() => {});
      }
      if (opfsTempName) {
        await deleteOpfsFile(opfsTempName);
      }
      if (isLocalDiskFullError(err) && !(err instanceof LocalDiskFullError)) {
        throw new LocalDiskFullError(`Disk full while spooling ${relativePath}`);
      }
      throw err;
    }

    let blobUrl: string | null = null;
    try {
      // Always tag chrome.downloads blob URLs with application/octet-stream (zero-copy .slice()
      // for disk-backed OPFS Files!) so Chromium never rewrites .pptx/.Rmd/.R/.py/.md to .txt.
      let blob: Blob;
      if (opfsHandle) {
        const opfsFile = await opfsHandle.getFile();
        blob = opfsFile.slice(0, opfsFile.size, 'application/octet-stream');
      } else {
        blob = new Blob(memChunks as BlobPart[], { type: 'application/octet-stream' });
      }
      blobUrl = URL.createObjectURL(blob);

      const requestId = crypto.randomUUID();
      await this.suppressDownloadsUiOnce();
      const res = await this.transport.downloadBlob(
        {
          requestId,
          blobUrl,
          filename: fullFilename,
          conflictAction,
          opfsTempName,
        },
        signal
      );

      if (res.state !== 'complete') {
        const errCode = res.error ?? 'unknown';
        if (errCode === 'FILE_NO_SPACE') {
          throw new LocalDiskFullError(`Disk full (FILE_NO_SPACE) saving ${relativePath}`);
        }
        if (errCode === 'USER_CANCELED') {
          throw new DownloadUserCanceledError(
            'Download cancelled by user (turn off Chrome "Ask where to save each file" setting)'
          );
        }
        if (errCode === 'FILE_FAILED' || errCode === 'FILE_ACCESS_DENIED') {
          throw new Error(
            `Could not write ${relativePath} (${errCode} — close the file if open in Word/PowerPoint/PDF viewer)`
          );
        }
        throw new Error(`Chrome download interrupted for ${relativePath}: ${errCode}`);
      }

      return {
        remoteId: String(res.downloadId),
        path: relativePath,
        bytesWritten,
        sha256,
      };
    } finally {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      if (opfsTempName) await deleteOpfsFile(opfsTempName);
    }
  }
}

/**
 * Builds the default SW RPC transport used inside the Offscreen Document.
 */
export function createOffscreenDownloadsTransport(
  waitForCompletion: (
    requestId: string,
    signal?: AbortSignal
  ) => Promise<{
    downloadId: number;
    state: 'complete' | 'interrupted';
    error?: string;
  }>,
  cancelPendingWait?: (requestId: string) => void
): DownloadsRpcTransport {
  return {
    async downloadBlob(params, signal) {
      const pendingPromise = waitForCompletion(params.requestId, signal);
      // Prevent unhandled rejection if RPC start fails before awaiting pendingPromise
      pendingPromise.catch(() => {});
      const startRes = await callSwRpc<{
        ok: boolean;
        downloadId?: number;
        completedState?: 'complete' | 'interrupted';
        completedError?: string;
        error?: string;
      }>({
        type: 'RPC_DOWNLOAD_BLOB',
        requestId: params.requestId,
        blobUrl: params.blobUrl,
        filename: params.filename,
        conflictAction: params.conflictAction,
        opfsTempName: params.opfsTempName,
      });
      if (!startRes?.ok) {
        cancelPendingWait?.(params.requestId);
        throw new Error(startRes?.error ?? 'Service Worker rejected chrome.downloads.download');
      }
      // Fast-path: tiny local blob downloads can finish before onChanged fires
      if (startRes.completedState && startRes.downloadId !== undefined) {
        cancelPendingWait?.(params.requestId);
        return {
          downloadId: startRes.downloadId,
          state: startRes.completedState,
          error: startRes.completedError,
        };
      }
      return pendingPromise;
    },
    async setDownloadsUi(enabled) {
      await callSwRpc({ type: 'RPC_SET_DOWNLOADS_UI', enabled });
    },
    async searchDownloadExists(downloadId) {
      const res = await callSwRpc<{ exists: boolean }>({
        type: 'RPC_SEARCH_DOWNLOAD',
        downloadId,
      });
      return Boolean(res?.exists);
    },
    async findDownloadByPath(expectedPathSuffix) {
      const res = await callSwRpc<{ exists: boolean; downloadId?: number }>({
        type: 'RPC_FIND_DOWNLOAD_BY_PATH',
        expectedPathSuffix,
      });
      return { exists: Boolean(res?.exists), downloadId: res?.downloadId };
    },
    async listDownloadsForSubfolder(rootSubfolder) {
      const res = await callSwRpc<{ items?: Record<string, number> }>({
        type: 'RPC_LIST_DOWNLOADS_FOR_SUBFOLDER',
        rootSubfolder,
      });
      return res?.items ?? {};
    },
  };
}
