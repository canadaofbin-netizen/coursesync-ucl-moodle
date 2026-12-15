import type { DestinationMode } from '../shared/types';

export interface StreamSource {
  readonly headerChunk: Uint8Array;
  readonly restStream: ReadableStream<Uint8Array> | null;
  readonly expectedBytes?: number;
  readonly mimeType: string;
}

export interface WriteResult {
  remoteId?: string;
  path: string;
  bytesWritten: number;
  sha256: string;
}

export interface AdapterReadyCheck {
  ready: boolean;
  reason?: 'NO_AUTH' | 'NO_FOLDER' | 'PERMISSION_PROMPT' | 'NOT_IMPLEMENTED';
  detail?: string;
}

export interface ExistingFileProbe {
  exists: boolean;
  remoteId?: string;
  bytes?: number;
}

export interface StorageAdapter {
  readonly mode: DestinationMode;
  readonly maxRelativePathLength: number;
  readonly maxSegmentLength: number;

  checkReady(): Promise<AdapterReadyCheck>;
  beginBatch?(): Promise<void>;
  endBatch?(): Promise<void>;
  fileExists(relativePath: string, remoteId?: string): Promise<boolean>;
  /**
   * Read-only existence probe returning destination metadata (`remoteId` / `bytes`) so SyncEngine
   * can adopt pre-existing files at a newly switched destination without re-downloading or overwriting.
   */
  probeExistingFile?(relativePath: string, signal?: AbortSignal): Promise<ExistingFileProbe>;
  writeStream(relativePath: string, source: StreamSource, signal?: AbortSignal): Promise<WriteResult>;
  writeText(relativePath: string, content: string, mimeType?: string): Promise<WriteResult>;
  /**
   * Removes a file THIS extension wrote earlier (PDF unification replaces a temporary original).
   * Must refuse (return `{ removed: false, reason }`, never throw for "not safe") when the file is
   * missing, was moved, or its content no longer matches `expectedSha256` (user edited it).
   * Optional: adapters without it simply never delete.
   */
  deleteOwnedFile?(opts: DeleteOwnedFileOptions): Promise<DeleteOwnedFileResult>;
}

export interface DeleteOwnedFileOptions {
  relativePath: string;
  remoteId?: string;
  /** sha256 recorded in the journal when the file was written (null = unknown, adapter must refuse unless it can verify ownership another way). */
  expectedSha256: string | null;
  /**
   * Byte count recorded when the file was written. Used by adapters whose backend may not
   * return a sha256 (Google Drive): with no checksum they only delete when the size matches.
   */
  expectedBytes?: number;
  signal?: AbortSignal;
}

export interface DeleteOwnedFileResult {
  removed: boolean;
  /** Human-readable reason when not removed (logged as "replace blocked"). */
  reason?: string;
}

/** Terminal batch-halting error when the local disk/filesystem runs out of space. */
export class LocalDiskFullError extends Error {
  constructor(message = 'Disk full — free up storage space and retry CourseSync.') {
    super(message);
    this.name = 'LocalDiskFullError';
  }
}

/**
 * Dedicated non-AbortError thrown when Chrome reports `USER_CANCELED` on a download
 * (typically because "Ask where to save each file" is turned on and the user dismissed the dialog).
 * Keeping it distinct from `AbortError` lets Offscreen preserve the actionable settings hint.
 */
export class DownloadUserCanceledError extends Error {
  constructor(
    message = 'Download cancelled by browser (turn off "Ask where to save each file" in browser Downloads settings).'
  ) {
    super(message);
    this.name = 'DownloadUserCanceledError';
  }
}

export function isLocalDiskFullError(err: unknown): boolean {
  if (err instanceof LocalDiskFullError) return true;
  const name = (err as { name?: string } | null)?.name ?? '';
  if (name === 'QuotaExceededError') return true;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /FILE_NO_SPACE|\bENOSPC\b|no space left on device|\bdisk full\b/i.test(msg);
}

/** True when a File System Access API operation failed because folder permission was revoked (`NotAllowedError`). */
export function isFsaaPermissionError(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name ?? '';
  return name === 'NotAllowedError';
}
