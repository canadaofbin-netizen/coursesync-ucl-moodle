import {
  MAX_LOCAL_RELATIVE_PATH_LENGTH,
  MAX_LOCAL_SEGMENT_LENGTH,
} from '../shared/constants';
import { getFsaaRootHandle, hasCandidateCopy } from '../shared/db';
import { computeStringSha256, consumeStreamWithHash } from '../core/streamPipeline';
import type { AdapterReadyCheck, StorageAdapter, StreamSource, WriteResult } from './adapter';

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
      } catch {
        if (!create) return null;
        throw new Error(`Failed to create directory segment "${seg}"`);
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
    } catch {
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

    const dir = await this.navigateDir(parts, true);
    if (!dir) throw new Error(`Failed to resolve directory for ${relativePath}`);

    const fileHandle = await dir.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();

    try {
      const { sha256, bytesWritten } = await consumeStreamWithHash(
        source,
        async (chunk) => {
          await writable.write(chunk as Uint8Array<ArrayBuffer>);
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
      // Ensure Chrome deletes `.crswap` temporary files cleanly on error/cancellation
      await writable.abort().catch(() => {});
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
