import {
  MAX_LOCAL_RELATIVE_PATH_LENGTH,
  MAX_LOCAL_SEGMENT_LENGTH,
} from '../shared/constants';
import { getFsaaRootHandle, hasCandidateCopy } from '../shared/db';
import {
  IncrementalSha256,
  computeStringSha256,
  consumeStreamWithHash,
} from '../core/streamPipeline';
import {
  type AdapterReadyCheck,
  type DeleteOwnedFileOptions,
  type DeleteOwnedFileResult,
  LocalDiskFullError,
  type StorageAdapter,
  type StreamSource,
  type WriteResult,
  isLocalDiskFullError,
} from './adapter';

interface PermissionCapableHandle extends FileSystemDirectoryHandle {
  queryPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
}

export class FsaaAdapter implements StorageAdapter {
  readonly mode = 'local_fsaa' as const;
  readonly maxSegmentLength = MAX_LOCAL_SEGMENT_LENGTH;
  readonly maxRelativePathLength = MAX_LOCAL_RELATIVE_PATH_LENGTH;

  private rootHandle: PermissionCapableHandle | null;

  constructor(rootHandle?: FileSystemDirectoryHandle | null) {
    this.rootHandle = (rootHandle as PermissionCapableHandle | null | undefined) ?? null;
  }

  private async resolveRoot(): Promise<PermissionCapableHandle | null> {
    if (this.rootHandle) return this.rootHandle;
    const loaded = await getFsaaRootHandle();
    this.rootHandle = loaded as PermissionCapableHandle | null;
    return this.rootHandle;
  }

  async checkReady(): Promise<AdapterReadyCheck> {
    const root = await this.resolveRoot();
    if (!root) {
      return {
        ready: false,
        reason: 'NO_FOLDER',
        detail: 'No local folder selected yet. Choose a folder in CourseSync Settings.',
      };
    }

    if (typeof root.queryPermission === 'function') {
      const state = await root.queryPermission({ mode: 'readwrite' });
      if (state !== 'granted') {
        return {
          ready: false,
          reason: 'PERMISSION_PROMPT',
          detail: 'Local folder write permission requires 1-click re-authorization in a full tab.',
        };
      }
    }

    // Verify selected folder still exists on disk (catches unplugged external drives or deleted folders)
    try {
      const keysIter = (root as unknown as { keys?: () => AsyncIterableIterator<string> }).keys?.();
      if (keysIter) {
        await keysIter.next();
      }
    } catch (err) {
      const name = (err as { name?: string } | null)?.name ?? '';
      if (name === 'NotFoundError') {
        return {
          ready: false,
          reason: 'NO_FOLDER',
          detail: 'Selected local folder was moved, deleted, or disconnected. Pick a folder in Settings.',
        };
      }
      if (name === 'NotAllowedError') {
        return {
          ready: false,
          reason: 'PERMISSION_PROMPT',
          detail: 'Local folder write permission requires 1-click re-authorization in a full tab.',
        };
      }
    }

    return { ready: true };
  }

  private async navigateDir(
    dirSegments: string[],
    create: boolean
  ): Promise<FileSystemDirectoryHandle | null> {
    const root = await this.resolveRoot();
    if (!root) throw new Error('FSAA root handle not configured');
    let current: FileSystemDirectoryHandle = root;
    for (const seg of dirSegments) {
      if (!seg) continue;
      try {
        current = await current.getDirectoryHandle(seg, { create });
      } catch (err) {
        const name = (err as { name?: string } | null)?.name ?? '';
        // Only a genuinely missing (or file-not-folder) segment means "not there"; permission
        // loss (NotAllowedError) and other failures must surface so the user can re-grant.
        if (!create && (name === 'NotFoundError' || name === 'TypeMismatchError')) return null;
        throw err;
      }
    }
    return current;
  }

  async fileExists(relativePath: string): Promise<boolean> {
    const parts = relativePath.split('/').filter(Boolean);
    const filename = parts.pop();
    if (!filename) return false;
    const dir = await this.navigateDir(parts, false);
    if (!dir) return false;
    try {
      const fh = await dir.getFileHandle(filename, { create: false });
      const file = await fh.getFile();
      return file.size > 0;
    } catch (err) {
      const name = (err as { name?: string } | null)?.name ?? '';
      if (name === 'NotAllowedError') throw err;
      return false;
    }
  }

  async writeStream(
    relativePath: string,
    source: StreamSource,
    signal?: AbortSignal
  ): Promise<WriteResult> {
    const parts = relativePath.split('/').filter(Boolean);
    const filename = parts.pop();
    if (!filename) throw new Error(`Invalid relativePath: ${relativePath}`);

    let writable: FileSystemWritableFileStream | null = null;
    try {
      const dir = await this.navigateDir(parts, true);
      if (!dir) throw new Error(`Failed to resolve directory for ${relativePath}`);

      const fileHandle = await dir.getFileHandle(filename, { create: true });
      writable = await fileHandle.createWritable();

      const { sha256, bytesWritten } = await consumeStreamWithHash(
        source,
        async (chunk) => {
          await writable!.write(chunk as Uint8Array<ArrayBuffer>);
        },
        signal
      );
      await writable.close();
      return {
        path: relativePath,
        bytesWritten,
        sha256,
      };
    } catch (err) {
      if (writable) {
        // Ensure Chrome deletes `.crswap` temporary files cleanly on error/cancellation
        await writable.abort().catch(() => {});
      } else {
        await source.restStream?.cancel().catch(() => {});
      }
      if (isLocalDiskFullError(err) && !(err instanceof LocalDiskFullError)) {
        throw new LocalDiskFullError(`Disk full while saving ${relativePath}`);
      }
      throw err;
    }
  }

  /**
   * True filesystem-level create-once guard for Candidate Number coursework copies.
   * Checks BOTH IndexedDB registry and actual on-disk existence before creating.
   */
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

  /**
   * Deletes a temporary original we wrote (PDF unification) only if it is still at
   * `relativePath` and its bytes hash to the journal's `expectedSha256` (a user edit or a
   * different file at that path => refuse). Never creates directories. Permission errors
   * (`NotAllowedError`) propagate like they do for writes; the user re-grants via checkReady.
   */
  async deleteOwnedFile(opts: DeleteOwnedFileOptions): Promise<DeleteOwnedFileResult> {
    const { relativePath, expectedSha256, signal } = opts;
    signal?.throwIfAborted();
    if (!expectedSha256) return { removed: false, reason: 'no recorded sha256 to verify ownership' };

    const parts = relativePath.split('/').filter(Boolean);
    const filename = parts.pop();
    if (!filename || [...parts, filename].some((seg) => seg === '.' || seg === '..')) {
      return { removed: false, reason: 'invalid relative path' };
    }

    const dir = await this.navigateDir(parts, false);
    if (!dir) return { removed: false, reason: 'parent folder not found' };

    let file: File;
    try {
      const fh = await dir.getFileHandle(filename, { create: false });
      file = await fh.getFile();
    } catch (err) {
      const name = (err as { name?: string } | null)?.name ?? '';
      if (name === 'NotFoundError' || name === 'TypeMismatchError') {
        return { removed: false, reason: 'file not found' };
      }
      throw err;
    }

    const hasher = new IncrementalSha256();
    const reader = file.stream().getReader();
    try {
      for (;;) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        if (value) hasher.update(value);
      }
    } catch (err) {
      // Abort/read error: cancel the underlying stream before releasing the lock.
      await reader.cancel(err).catch(() => {});
      throw err;
    } finally {
      reader.releaseLock();
    }
    if (hasher.digestHex() !== expectedSha256.toLowerCase()) {
      return { removed: false, reason: 'file content changed since it was written (sha256 mismatch)' };
    }

    signal?.throwIfAborted();
    try {
      await dir.removeEntry(filename);
    } catch (err) {
      const name = (err as { name?: string } | null)?.name ?? '';
      if (name === 'NotFoundError') return { removed: false, reason: 'file not found' };
      throw err;
    }
    return { removed: true };
  }

  async writeText(relativePath: string, content: string): Promise<WriteResult> {
    const bytes = new TextEncoder().encode(content);
    const sha256 = computeStringSha256(content);
    const res = await this.writeStream(relativePath, {
      headerChunk: bytes,
      restStream: null,
      expectedBytes: bytes.byteLength,
      mimeType: 'text/markdown;charset=utf-8',
    });
    return { ...res, sha256 };
  }
}
