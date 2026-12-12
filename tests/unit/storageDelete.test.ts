import { beforeEach, describe, expect, it, vi } from 'vitest';

// Zero backoff so retry paths run instantly
vi.mock('../../src/core/rateLimiter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/rateLimiter')>()),
  computeBackoffMs: () => 0,
}));

import { computeStringSha256 } from '../../src/core/streamPipeline';
import { clearAllDbStores, getDriveCacheEntry, putDriveCacheEntry } from '../../src/shared/db';
import {
  DownloadsAdapter,
  normalizePathForCompare,
  type DownloadsRpcTransport,
} from '../../src/storage/downloadsAdapter';
import { FsaaAdapter } from '../../src/storage/fsaaAdapter';
import { GoogleDriveAdapter } from '../../src/storage/googleDriveAdapter';

// --- Downloads ---------------------------------------------------------------

function makeDownloadsAdapter() {
  const transport: DownloadsRpcTransport = {
    downloadBlob: vi.fn(),
    setDownloadsUi: vi.fn(async () => {}),
    searchDownloadExists: vi.fn(async () => true),
  };
  return { adapter: new DownloadsAdapter('UCL_Moodle_Sync', transport), transport };
}

describe('DownloadsAdapter.deleteOwnedFile', () => {
  it('never deletes, even with a matching download id and sha256', async () => {
    const removeFile = vi.fn();
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    vi.stubGlobal('chrome', { ...(prevChrome as object), downloads: { removeFile } });
    try {
      const { adapter, transport } = makeDownloadsAdapter();
      for (const opts of [
        { relativePath: 'Course/Week 1/Slides.pptx', remoteId: '42', expectedSha256: 'a'.repeat(64) },
        { relativePath: 'Course/Week 1/Slides.pptx', expectedSha256: null },
      ]) {
        const res = await adapter.deleteOwnedFile(opts);
        expect(res).toEqual({ removed: false, reason: "Downloads folder can't confirm the file wasn't edited" });
      }
      expect(removeFile).not.toHaveBeenCalled();
      expect(transport.downloadBlob).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('still honours an aborted signal', async () => {
    const { adapter } = makeDownloadsAdapter();
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      adapter.deleteOwnedFile({ relativePath: 'A/b.pptx', remoteId: '7', expectedSha256: 'x', signal: ctrl.signal })
    ).rejects.toBeTruthy();
  });

  it('path comparison normalizes separators, case and Unicode (NFD vs NFC)', () => {
    const nfd = 'C:\\Users\\Me\\Cafe\u0301\\Slides.PPTX';
    expect(normalizePathForCompare(nfd)).toBe(normalizePathForCompare('c:/users/me/caf\u00e9/slides.pptx'));
  });
});

// --- FSAA --------------------------------------------------------------------

type MemDir = { kind: 'dir'; children: Map<string, MemDir | MemFile> };
type MemFile = { kind: 'file'; bytes: Uint8Array };

function notFound(): DOMException {
  return new DOMException('not found', 'NotFoundError');
}

function wrapDir(node: MemDir): FileSystemDirectoryHandle {
  return {
    kind: 'directory',
    async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
      let child = node.children.get(name);
      if (!child) {
        if (!opts?.create) throw notFound();
        child = { kind: 'dir', children: new Map() };
        node.children.set(name, child);
      }
      if (child.kind !== 'dir') throw new DOMException('type', 'TypeMismatchError');
      return wrapDir(child);
    },
    async getFileHandle(name: string) {
      const child = node.children.get(name);
      if (!child) throw notFound();
      if (child.kind !== 'file') throw new DOMException('type', 'TypeMismatchError');
      return {
        kind: 'file',
        async getFile() {
          const bytes = child.bytes;
          return {
            size: bytes.byteLength,
            stream: () =>
              new ReadableStream<Uint8Array>({
                start(c) {
                  // Two chunks to exercise incremental hashing
                  c.enqueue(bytes.slice(0, 3));
                  c.enqueue(bytes.slice(3));
                  c.close();
                },
              }),
          } as unknown as File;
        },
      };
    },
    removeEntry: vi.fn(async (name: string) => {
      if (!node.children.delete(name)) throw notFound();
    }),
  } as unknown as FileSystemDirectoryHandle;
}

function makeFsaa(content = 'PPTX-ORIGINAL-BYTES') {
  const week: MemDir = { kind: 'dir', children: new Map() };
  week.children.set('Slides.pptx', { kind: 'file', bytes: new TextEncoder().encode(content) });
  const course: MemDir = { kind: 'dir', children: new Map([['Week 1', week]]) };
  const root: MemDir = { kind: 'dir', children: new Map([['Course', course]]) };
  return { adapter: new FsaaAdapter(wrapDir(root)), root, week, sha: computeStringSha256(content) };
}

describe('FsaaAdapter.deleteOwnedFile', () => {
  it('removes the file when the sha256 matches', async () => {
    const { adapter, week, sha } = makeFsaa();
    const res = await adapter.deleteOwnedFile({ relativePath: 'Course/Week 1/Slides.pptx', expectedSha256: sha });
    expect(res).toEqual({ removed: true });
    expect(week.children.has('Slides.pptx')).toBe(false);
  });

  it('refuses when the file or its folder is missing, without creating folders', async () => {
    const { adapter, root, sha } = makeFsaa();
    expect((await adapter.deleteOwnedFile({ relativePath: 'Course/Week 1/Other.pptx', expectedSha256: sha })).removed).toBe(false);
    expect((await adapter.deleteOwnedFile({ relativePath: 'Nope/Week 9/Slides.pptx', expectedSha256: sha })).removed).toBe(false);
    expect(root.children.has('Nope')).toBe(false);
  });

  it('refuses when the user edited the file (sha256 mismatch)', async () => {
    const { adapter, week } = makeFsaa('EDITED-BY-USER');
    const res = await adapter.deleteOwnedFile({
      relativePath: 'Course/Week 1/Slides.pptx',
      expectedSha256: computeStringSha256('PPTX-ORIGINAL-BYTES'),
    });
    expect(res.removed).toBe(false);
    expect(res.reason).toMatch(/sha256/);
    expect(week.children.has('Slides.pptx')).toBe(true);
  });

  it('refuses when no sha256 was recorded', async () => {
    const { adapter, week } = makeFsaa();
    const res = await adapter.deleteOwnedFile({ relativePath: 'Course/Week 1/Slides.pptx', expectedSha256: null });
    expect(res.removed).toBe(false);
    expect(week.children.has('Slides.pptx')).toBe(true);
  });

  it('propagates permission errors instead of refusing silently', async () => {
    const root = {
      getDirectoryHandle: vi.fn(async () => root),
      getFileHandle: vi.fn(async () => {
        throw new DOMException('denied', 'NotAllowedError');
      }),
    } as unknown as FileSystemDirectoryHandle;
    const adapter = new FsaaAdapter(root);
    await expect(
      adapter.deleteOwnedFile({ relativePath: 'A/b.pptx', expectedSha256: 'abc' })
    ).rejects.toMatchObject({ name: 'NotAllowedError' });
  });

  it('propagates NotAllowedError thrown while navigating parent folders (not "folder not found")', async () => {
    const root = {
      getDirectoryHandle: vi.fn(async () => {
        throw new DOMException('denied', 'NotAllowedError');
      }),
      getFileHandle: vi.fn(),
    } as unknown as FileSystemDirectoryHandle;
    const adapter = new FsaaAdapter(root);
    await expect(
      adapter.deleteOwnedFile({ relativePath: 'A/B/c.pptx', expectedSha256: 'abc' })
    ).rejects.toMatchObject({ name: 'NotAllowedError' });
    await expect(adapter.fileExists('A/B/c.pptx')).rejects.toMatchObject({ name: 'NotAllowedError' });
  });

  it('still treats TypeMismatchError on a parent segment as "not found"', async () => {
    const root = {
      getDirectoryHandle: vi.fn(async () => {
        throw new DOMException('type', 'TypeMismatchError');
      }),
    } as unknown as FileSystemDirectoryHandle;
    const adapter = new FsaaAdapter(root);
    const res = await adapter.deleteOwnedFile({ relativePath: 'A/c.pptx', expectedSha256: 'abc' });
    expect(res.removed).toBe(false);
    expect(await adapter.fileExists('A/c.pptx')).toBe(false);
  });

  it('cancels the hashing reader when aborted mid-read and does not delete', async () => {
    const cancel = vi.fn();
    const ctrl = new AbortController();
    const removeEntry = vi.fn();
    const root = {
      getDirectoryHandle: vi.fn(),
      getFileHandle: vi.fn(async () => ({
        async getFile() {
          return {
            size: 10,
            stream: () =>
              new ReadableStream<Uint8Array>({
                pull(c) {
                  c.enqueue(new Uint8Array([1, 2, 3]));
                  ctrl.abort();
                },
                cancel,
              }),
          } as unknown as File;
        },
      })),
      removeEntry,
    } as unknown as FileSystemDirectoryHandle;
    const adapter = new FsaaAdapter(root);
    await expect(
      adapter.deleteOwnedFile({ relativePath: 'c.pptx', expectedSha256: 'abc', signal: ctrl.signal })
    ).rejects.toBeTruthy();
    expect(cancel).toHaveBeenCalled();
    expect(removeEntry).not.toHaveBeenCalled();
  });
});

// --- Google Drive ------------------------------------------------------------

type Call = { url: string; method: string; body?: string };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function queriedName(url: string): string | null {
  const q = new URL(url).searchParams.get('q') ?? '';
  const m = q.match(/name = '((?:\\.|[^'])*)'/);
  return m ? m[1] : null;
}

const SHA = 'a'.repeat(64);

function makeDrive(
  meta: Record<string, unknown> | null,
  opts: { trashStatus?: number; metaError?: { status: number; reason: string } } = {}
) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ url, method, body: typeof init.body === 'string' ? init.body : undefined });
    if (method === 'GET' && url.includes('/files/file_pptx_1?')) {
      if (opts.metaError) {
        return json({ error: { errors: [{ reason: opts.metaError.reason }] } }, opts.metaError.status);
      }
      return meta ? json(meta) : json({ error: { code: 404 } }, 404);
    }
    if (method === 'GET' && url.includes('/drive/v3/files?')) {
      const name = queriedName(url);
      if (name === 'Course') return json({ files: [{ id: 'dir_course', name: 'Course' }] });
      if (name === 'Week 1') return json({ files: [{ id: 'dir_week1', name: 'Week 1' }] });
      return json({ files: [] });
    }
    if (method === 'GET' && /\/files\/dir_[a-z0-9]+\?/.test(url)) {
      return json({ id: 'dir', trashed: false });
    }
    if (method === 'PATCH' && url.includes('/files/file_pptx_1?')) {
      const status = opts.trashStatus ?? 200;
      return status === 200 ? json({ id: 'file_pptx_1', trashed: true }) : json({ error: {} }, status);
    }
    throw new Error(`Unexpected ${method} ${url}`);
  });
  const adapter = new GoogleDriveAdapter({
    rootFolderId: 'root_folder_12345',
    tokenProvider: { getAccessToken: async () => 'tok', invalidateAccessToken: async () => {} },
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  return { adapter, calls };
}

const goodMeta = {
  id: 'file_pptx_1',
  name: 'Slides.pptx',
  mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  trashed: false,
  sha256Checksum: SHA,
  parents: ['dir_week1'],
};
const PATH = 'Course/Week 1/Slides.pptx';

describe('GoogleDriveAdapter.deleteOwnedFile', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  it('moves the file to Trash via PATCH (never DELETE) and evicts the path cache', async () => {
    await putDriveCacheEntry({ path: `file:${PATH}`, driveId: 'file_pptx_1', mimeType: 'x', updatedAt: 1 });
    const { adapter, calls } = makeDrive(goodMeta);
    const res = await adapter.deleteOwnedFile({ relativePath: PATH, remoteId: 'file_pptx_1', expectedSha256: SHA });
    expect(res).toEqual({ removed: true });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.url).toContain('supportsAllDrives=true');
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ trashed: true });
    expect(await getDriveCacheEntry(`file:${PATH}`)).toBeUndefined();
  });

  it('without sha256Checksum: trashes only when Drive size equals expectedBytes', async () => {
    const { sha256Checksum: _omit, ...noSha } = goodMeta;
    const ok = makeDrive({ ...noSha, size: '1234' });
    const res = await ok.adapter.deleteOwnedFile({
      relativePath: PATH,
      remoteId: 'file_pptx_1',
      expectedSha256: SHA,
      expectedBytes: 1234,
    });
    expect(res.removed).toBe(true);
    expect(ok.calls.some((c) => c.method === 'PATCH')).toBe(true);

    const mismatch = makeDrive({ ...noSha, size: '999' });
    const r2 = await mismatch.adapter.deleteOwnedFile({
      relativePath: PATH,
      remoteId: 'file_pptx_1',
      expectedSha256: SHA,
      expectedBytes: 1234,
    });
    expect(r2.removed).toBe(false);
    expect(r2.reason).toMatch(/size/);

    // No expected byte count (or no Drive size) => cannot verify => refuse
    const unknown = makeDrive({ ...noSha, size: '1234' });
    expect(
      (await unknown.adapter.deleteOwnedFile({ relativePath: PATH, remoteId: 'file_pptx_1', expectedSha256: SHA })).removed
    ).toBe(false);
    const noSize = makeDrive(noSha);
    expect(
      (
        await noSize.adapter.deleteOwnedFile({
          relativePath: PATH,
          remoteId: 'file_pptx_1',
          expectedSha256: SHA,
          expectedBytes: 1234,
        })
      ).removed
    ).toBe(false);
    for (const d of [mismatch, unknown, noSize]) expect(d.calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('refuses (no throw) on a non-rate-limit 403 from the metadata lookup', async () => {
    const { adapter, calls } = makeDrive(goodMeta, { metaError: { status: 403, reason: 'insufficientFilePermissions' } });
    const res = await adapter.deleteOwnedFile({ relativePath: PATH, remoteId: 'file_pptx_1', expectedSha256: SHA });
    expect(res.removed).toBe(false);
    expect(res.reason).toMatch(/insufficientFilePermissions/);
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('a cache-eviction failure after a successful trash still reports removed', async () => {
    await putDriveCacheEntry({ path: `file:${PATH}`, driveId: 'file_pptx_1', mimeType: 'x', updatedAt: 1 });
    const db = await import('../../src/shared/db');
    const spy = vi.spyOn(db, 'deleteDriveCacheEntry').mockRejectedValue(new Error('idb closed'));
    try {
      const { adapter } = makeDrive(goodMeta);
      const res = await adapter.deleteOwnedFile({ relativePath: PATH, remoteId: 'file_pptx_1', expectedSha256: SHA });
      expect(res).toEqual({ removed: true });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses without a remoteId or recorded sha256 and makes no requests', async () => {
    const { adapter, calls } = makeDrive(goodMeta);
    expect((await adapter.deleteOwnedFile({ relativePath: PATH, expectedSha256: SHA })).removed).toBe(false);
    expect(
      (await adapter.deleteOwnedFile({ relativePath: PATH, remoteId: 'file_pptx_1', expectedSha256: null })).removed
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('refuses when the file is gone (404) or already trashed', async () => {
    await putDriveCacheEntry({ path: `file:${PATH}`, driveId: 'file_pptx_1', mimeType: 'x', updatedAt: 1 });
    const missing = makeDrive(null);
    expect((await missing.adapter.deleteOwnedFile({ relativePath: PATH, remoteId: 'file_pptx_1', expectedSha256: SHA })).removed).toBe(false);
    expect(await getDriveCacheEntry(`file:${PATH}`)).toBeUndefined();

    const trashed = makeDrive({ ...goodMeta, trashed: true });
    expect((await trashed.adapter.deleteOwnedFile({ relativePath: PATH, remoteId: 'file_pptx_1', expectedSha256: SHA })).removed).toBe(false);
    for (const d of [missing, trashed]) expect(d.calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('refuses on sha256 mismatch (user edited in Drive)', async () => {
    const { adapter, calls } = makeDrive({ ...goodMeta, sha256Checksum: 'b'.repeat(64) });
    const res = await adapter.deleteOwnedFile({ relativePath: PATH, remoteId: 'file_pptx_1', expectedSha256: SHA });
    expect(res.removed).toBe(false);
    expect(res.reason).toMatch(/sha256/);
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('refuses when the file was moved or renamed', async () => {
    const moved = makeDrive({ ...goodMeta, parents: ['some_other_folder'] });
    expect((await moved.adapter.deleteOwnedFile({ relativePath: PATH, remoteId: 'file_pptx_1', expectedSha256: SHA })).removed).toBe(false);
    const renamed = makeDrive({ ...goodMeta, name: 'My notes.pptx' });
    expect((await renamed.adapter.deleteOwnedFile({ relativePath: PATH, remoteId: 'file_pptx_1', expectedSha256: SHA })).removed).toBe(false);
    for (const d of [moved, renamed]) expect(d.calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('refuses (no throw) when Drive forbids trashing', async () => {
    const { adapter } = makeDrive(goodMeta, { trashStatus: 403 });
    const res = await adapter.deleteOwnedFile({ relativePath: PATH, remoteId: 'file_pptx_1', expectedSha256: SHA });
    expect(res.removed).toBe(false);
  });
});
