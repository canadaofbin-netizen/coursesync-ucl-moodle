import { beforeEach, describe, expect, it, vi } from 'vitest';

// Zero backoff so retry paths run instantly
vi.mock('../../src/core/rateLimiter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/rateLimiter')>()),
  computeBackoffMs: () => 0,
}));

import {
  createPickerSessionNonce,
  handleExternalPickerMessage,
  type PickerNonceRecord,
} from '../../src/background/externalBridge';
import { PICKER_NONCE_TTL_MS } from '../../src/shared/constants';
import { clearAllDbStores, getDriveCacheEntry, putDriveCacheEntry } from '../../src/shared/db';
import { buildDownloadsFilename } from '../../src/storage/downloadsAdapter';
import {
  GoogleDriveAdapter,
  computeChunkTimeoutMs,
  createDefaultDriveRootFolder,
} from '../../src/storage/googleDriveAdapter';

type Call = { url: string; method: string; headers: Headers };

function queriedName(url: string): string | null {
  const q = new URL(url).searchParams.get('q') ?? '';
  const m = q.match(/name = '((?:\\.|[^'])*)'/);
  return m ? m[1] : null;
}

function makeAdapter(
  route: (url: string, init: RequestInit, calls: Call[]) => Response | Promise<Response>,
  extra: { sharedDriveId?: string | null } = {}
) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit = {}) => {
    const call = { url, method: init.method ?? 'GET', headers: new Headers(init.headers) };
    calls.push(call);
    return route(url, init, calls);
  });
  const adapter = new GoogleDriveAdapter({
    rootFolderId: 'root_folder_12345',
    tokenProvider: { getAccessToken: async () => 'tok', invalidateAccessToken: async () => {} },
    fetchImpl: fetchImpl as unknown as typeof fetch,
    ...extra,
  });
  return { adapter, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('GoogleDriveAdapter fixes', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  it('fileExists resolves the parent folder via read-only Drive lookups when the dir: cache is empty', async () => {
    const { adapter, calls } = makeAdapter((url, init) => {
      if ((init.method ?? 'GET') === 'GET' && url.includes('/drive/v3/files?')) {
        const name = queriedName(url);
        if (name === 'Course') return json({ files: [{ id: 'dir_course_1', name: 'Course' }] });
        if (name === 'Week 1') return json({ files: [{ id: 'dir_week_1', name: 'Week 1' }] });
        if (name === 'Copy.pdf') return json({ files: [{ id: 'file_copy_1', name: 'Copy.pdf' }] });
      }
      throw new Error(`Unexpected ${init.method} ${url}`);
    });

    expect(await adapter.fileExists('Course/Week 1/Copy.pdf')).toBe(true);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    expect((await getDriveCacheEntry('dir:Course/Week 1'))?.driveId).toBe('dir_week_1');
  });

  it('fileExists returns false without creating folders when a parent folder is missing', async () => {
    const { adapter, calls } = makeAdapter((url, init) => {
      if ((init.method ?? 'GET') === 'GET') return json({ files: [] });
      throw new Error(`Unexpected ${init.method} ${url}`);
    });
    expect(await adapter.fileExists('Missing/Copy.pdf')).toBe(false);
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  it('createIfNotExistsStream never PATCHes: a file appearing between the check and the upload is skipped', async () => {
    let fileListCalls = 0;
    const { adapter, calls } = makeAdapter((url, init) => {
      const method = init.method ?? 'GET';
      if (method === 'GET' && url.includes('/drive/v3/files?')) {
        if (queriedName(url) === 'Candidate.pdf') {
          fileListCalls++;
          // First (fileExists) sees nothing, re-check right before creating sees the file
          return json({ files: fileListCalls === 1 ? [] : [{ id: 'user_edited_1', name: 'Candidate.pdf' }] });
        }
        return json({ files: [] });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    });

    const res = await adapter.createIfNotExistsStream('Candidate.pdf', {
      headerChunk: new TextEncoder().encode('%PDF-1.7'),
      restStream: null,
      expectedBytes: 8,
      mimeType: 'application/pdf',
    });
    expect(res.skippedExisting).toBe(true);
    expect(calls.some((c) => c.method === 'PATCH' || c.method === 'POST')).toBe(false);
  });

  it('createIfNotExistsStream creates via POST (never PATCH) even when a stale file: cache entry exists', async () => {
    await putDriveCacheEntry({ path: 'file:New.pdf', driveId: 'gone_file_1', mimeType: 'application/pdf', updatedAt: 1 });
    const { adapter, calls } = makeAdapter((url, init) => {
      const method = init.method ?? 'GET';
      if (method === 'GET' && url.includes('/files/gone_file_1')) return new Response('', { status: 404 });
      if (method === 'GET') return json({ files: [] });
      if (method === 'POST' && url.includes('uploadType=multipart')) return json({ id: 'created_1' });
      throw new Error(`Unexpected ${method} ${url}`);
    });
    const res = await adapter.createIfNotExistsStream('New.pdf', {
      headerChunk: new TextEncoder().encode('%PDF-1.7'),
      restStream: null,
      expectedBytes: 8,
      mimeType: 'application/pdf',
    });
    expect(res.remoteId).toBe('created_1');
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('retries idempotent GETs after a network TypeError', async () => {
    let attempts = 0;
    const { adapter } = makeAdapter((url, init) => {
      if ((init.method ?? 'GET') === 'GET') {
        attempts++;
        if (attempts === 1) throw new TypeError('Failed to fetch');
        return json({ files: [{ id: 'f1', name: 'A.pdf' }] });
      }
      throw new Error(`Unexpected ${init.method} ${url}`);
    });
    expect(await adapter.fileExists('A.pdf')).toBe(true);
    expect(attempts).toBe(2);
  });

  it('does not blindly re-POST a folder after a network drop: re-checks and adopts the created folder', async () => {
    let folderLookups = 0;
    let posts = 0;
    const { adapter } = makeAdapter((url, init) => {
      const method = init.method ?? 'GET';
      if (method === 'GET' && queriedName(url) === 'Week 2') {
        folderLookups++;
        return json({ files: folderLookups === 1 ? [] : [{ id: 'dir_week2_landed', name: 'Week 2' }] });
      }
      if (method === 'POST' && url.includes('/drive/v3/files?')) {
        posts++;
        throw new TypeError('network changed');
      }
      throw new Error(`Unexpected ${method} ${url}`);
    });
    expect(await adapter.ensureDirectory('Week 2')).toBe('dir_week2_landed');
    expect(posts).toBe(1);
  });

  it('does not evict a cached folder on HTTP 5xx metadata errors (no duplicate folder creation)', async () => {
    await putDriveCacheEntry({ path: 'dir:Course', driveId: 'dir_cached_1', mimeType: 'x', updatedAt: 1 });
    const { adapter, calls } = makeAdapter((url, init) => {
      if ((init.method ?? 'GET') === 'GET' && url.includes('/files/dir_cached_1')) {
        return new Response('', { status: 503 });
      }
      throw new Error(`Unexpected ${init.method} ${url}`);
    });
    await expect(adapter.ensureDirectory('Course')).rejects.toThrow(/HTTP 503/);
    expect((await getDriveCacheEntry('dir:Course'))?.driveId).toBe('dir_cached_1');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('completes a final chunk answered with 308 (full Range) via a bytes */total status query', async () => {
    const total = 6_000_000;
    const puts: string[] = [];
    const { adapter } = makeAdapter((url, init) => {
      const method = init.method ?? 'GET';
      if (method === 'GET') return json({ files: [] });
      if (method === 'POST' && url.includes('uploadType=resumable')) {
        return new Response(null, {
          status: 200,
          headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=s1' },
        });
      }
      if (method === 'PUT') {
        const cr = new Headers(init.headers).get('content-range') ?? '';
        puts.push(cr);
        if (cr === `bytes */${total}`) return json({ id: 'file_done_1' });
        return new Response(null, { status: 308, headers: { range: `bytes=0-${total - 1}` } });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    });
    const res = await adapter.writeStream('Big.pdf', {
      headerChunk: new Uint8Array(total),
      restStream: null,
      expectedBytes: total,
      mimeType: 'application/pdf',
    });
    expect(res.remoteId).toBe('file_done_1');
    expect(puts).toEqual([`bytes 0-${total - 1}/${total}`, `bytes */${total}`]);
  });

  it('scales the chunk timeout with size and retry count', () => {
    expect(computeChunkTimeoutMs(1024)).toBe(90_000);
    expect(computeChunkTimeoutMs(8 * 1024 * 1024)).toBe(128_000);
    expect(computeChunkTimeoutMs(8 * 1024 * 1024, 1)).toBe(256_000);
  });

  it('scopes files.list to the shared drive learned from checkReady (corpora=drive&driveId)', async () => {
    const { adapter, calls } = makeAdapter((url, init) => {
      const method = init.method ?? 'GET';
      if (method === 'GET' && url.includes('/files/root_folder_12345')) {
        return json({ id: 'root_folder_12345', trashed: false, driveId: '0ASharedDrive123', capabilities: { canAddChildren: true } });
      }
      if (method === 'GET') return json({ files: [] });
      throw new Error(`Unexpected ${method} ${url}`);
    });
    expect((await adapter.checkReady()).ready).toBe(true);
    await adapter.fileExists('X.pdf');
    const list = new URL(calls.find((c) => c.url.includes('/drive/v3/files?'))!.url);
    expect(list.searchParams.get('corpora')).toBe('drive');
    expect(list.searchParams.get('driveId')).toBe('0ASharedDrive123');
    expect(list.searchParams.get('includeItemsFromAllDrives')).toBe('true');
    expect(list.searchParams.get('supportsAllDrives')).toBe('true');
  });

  it('omits corpora/driveId for My Drive roots', async () => {
    const { adapter, calls } = makeAdapter(() => json({ files: [] }));
    await adapter.fileExists('X.pdf');
    expect(new URL(calls[0].url).searchParams.has('corpora')).toBe(false);
  });
});

describe('createDefaultDriveRootFolder', () => {
  it('throws (and creates nothing) when the existence lookup fails', async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit = {}) =>
      (init.method ?? 'GET') === 'GET' ? new Response('', { status: 400 }) : json({ id: 'dup', name: 'x' })
    );
    await expect(
      createDefaultDriveRootFolder('tok', 'UCL_Moodle_Sync', fetchImpl as unknown as typeof fetch)
    ).rejects.toThrow(/look up/);
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('refreshes the token on 401 when given a token provider', async () => {
    let current = 'stale';
    const provider = {
      getAccessToken: vi.fn(async () => current),
      invalidateAccessToken: vi.fn(async () => {
        current = 'fresh';
      }),
    };
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit = {}) => {
      const auth = new Headers(init.headers).get('authorization');
      if (auth === 'Bearer stale') return new Response('', { status: 401 });
      return json({ files: [{ id: 'existing_root_1', name: 'UCL_Moodle_Sync' }] });
    });
    const folder = await createDefaultDriveRootFolder(provider, 'UCL_Moodle_Sync', fetchImpl as unknown as typeof fetch);
    expect(folder.id).toBe('existing_root_1');
    expect(provider.invalidateAccessToken).toHaveBeenCalledWith('stale');
  });
});

describe('externalBridge nonce atomicity & TTL', () => {
  const pickerUrl = 'https://coursesync.me/picker.html';
  const sender = { origin: 'https://coursesync.me', url: pickerUrl };

  function makeStore() {
    let store: Record<string, PickerNonceRecord> = {};
    return {
      // Async load/save with a yield in between, like chrome.storage.session
      loadNonces: async () => {
        await Promise.resolve();
        return structuredClone(store);
      },
      saveNonces: async (m: Record<string, PickerNonceRecord>) => {
        await Promise.resolve();
        store = structuredClone(m);
      },
      get: () => store,
    };
  }

  it('hands out exactly one token for concurrent same-nonce REQUEST_PICKER_TOKEN messages', async () => {
    const s = makeStore();
    const rec = await createPickerSessionNonce(pickerUrl, s.loadNonces, s.saveNonces, 1_000);
    const deps = {
      loadNonces: s.loadNonces,
      saveNonces: s.saveNonces,
      getAccessToken: async () => 'ya29.token',
      onFolderSelected: async () => {},
      nowMs: () => 2_000,
    };
    const results = await Promise.all(
      [0, 1, 2].map(() => handleExternalPickerMessage({ type: 'REQUEST_PICKER_TOKEN', nonce: rec.nonce }, sender, deps))
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it('restarts the TTL when the token is issued so slow Picker browsing does not expire the selection', async () => {
    const s = makeStore();
    const rec = await createPickerSessionNonce(pickerUrl, s.loadNonces, s.saveNonces, 0);
    let now = PICKER_NONCE_TTL_MS - 1_000; // token requested just before the original TTL
    const selected: string[] = [];
    const deps = {
      loadNonces: s.loadNonces,
      saveNonces: s.saveNonces,
      getAccessToken: async () => 'ya29.token',
      onFolderSelected: async (sel: { folderId: string }) => {
        selected.push(sel.folderId);
      },
      nowMs: () => now,
    };
    expect((await handleExternalPickerMessage({ type: 'REQUEST_PICKER_TOKEN', nonce: rec.nonce }, sender, deps)).ok).toBe(true);
    now += 4 * 60 * 1000; // 4 more minutes browsing: > 5 min since creation, < 5 min since token
    const sel = await handleExternalPickerMessage(
      { type: 'PICKER_FOLDER_SELECTED', nonce: rec.nonce, folderId: '1AbCdEfGhIjKlMnOpQr', folderName: 'F' },
      sender,
      deps
    );
    expect(sel.ok).toBe(true);
    expect(selected).toEqual(['1AbCdEfGhIjKlMnOpQr']);
  });
});

describe('DownloadsAdapter path joining', () => {
  it('joins root + relative path and rejects traversal / absolute shapes', () => {
    expect(buildDownloadsFilename('UCL_Moodle_Sync', 'Course//Week 1/a.pdf')).toBe('UCL_Moodle_Sync/Course/Week 1/a.pdf');
    for (const bad of ['../x.pdf', 'a/../../x.pdf', './x', '/etc/x', 'C:/x', 'a\\b.pdf', '', 'a/\u0000.pdf']) {
      expect(() => buildDownloadsFilename('UCL_Moodle_Sync', bad)).toThrow(/Unsafe/);
    }
  });
});
