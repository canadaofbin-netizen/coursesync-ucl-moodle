import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildHostedPickerUrl,
  createPickerSessionNonce,
  handleExternalPickerMessage,
  type PickerNonceRecord,
} from '../../src/background/externalBridge';
import { DRIVE_RESUMABLE_CHUNK_BYTES } from '../../src/shared/constants';
import { clearAllDbStores } from '../../src/shared/db';
import {
  DriveQuotaExceededError,
  GoogleDriveAdapter,
  escapeDriveQueryValue,
  isTrustedGoogleUploadLocation,
  parseDriveRangeNextOffset,
} from '../../src/storage/googleDriveAdapter';

describe('externalBridge (2-state single-use 5m TTL Picker Nonce)', () => {
  it('encodes Picker params in #hash (zero query string) and enforces 2-state transitions, origin+URL prefix, replay rejection, TTL, and folderId regex', async () => {
    let store: Record<string, PickerNonceRecord> = {};
    const loadNonces = async () => store;
    const saveNonces = async (m: Record<string, PickerNonceRecord>) => {
      store = m;
    };

    const pickerUrl = 'https://user.github.io/coursesync-ucl/picker.html';
    const rec = await createPickerSessionNonce(pickerUrl, loadNonces, saveNonces, 100_000);
    const launch = buildHostedPickerUrl(pickerUrl, 'a'.repeat(32), rec.nonce, '123456789', 'AIzaKey');
    expect(new URL(launch).search).toBe(''); // Zero query params!
    expect(new URL(launch).hash).toContain(`nonce=${rec.nonce}`);

    const selectedFolders: Array<{ folderId: string; folderName: string; driveId: string | null }> = [];
    const deps = {
      loadNonces,
      saveNonces,
      getAccessToken: async () => 'ya29.fake_token',
      onFolderSelected: async (sel: { folderId: string; folderName: string; driveId: string | null }) => {
        selectedFolders.push(sel);
      },
      nowMs: () => 105_000,
    };

    // Reject different repo on same github.io host!
    const evilSender = await handleExternalPickerMessage(
      { type: 'REQUEST_PICKER_TOKEN', nonce: rec.nonce },
      { origin: 'https://user.github.io', url: 'https://user.github.io/other-repo/picker.html' },
      deps
    );
    expect(evilSender.ok).toBe(false);

    // Valid State 1: REQUEST_PICKER_TOKEN
    const validSender = { origin: 'https://user.github.io', url: pickerUrl };
    const tokRes = await handleExternalPickerMessage(
      { type: 'REQUEST_PICKER_TOKEN', nonce: rec.nonce },
      validSender,
      deps
    );
    expect(tokRes).toEqual({ ok: true, accessToken: 'ya29.fake_token' });

    // Replay of REQUEST_PICKER_TOKEN MUST be rejected
    const replayRes = await handleExternalPickerMessage(
      { type: 'REQUEST_PICKER_TOKEN', nonce: rec.nonce },
      validSender,
      deps
    );
    expect(replayRes.ok).toBe(false);

    // Invalid folderId regex MUST be rejected (and consumes nonce)
    const badIdRec = await createPickerSessionNonce(pickerUrl, loadNonces, saveNonces, 100_000);
    await handleExternalPickerMessage({ type: 'REQUEST_PICKER_TOKEN', nonce: badIdRec.nonce }, validSender, deps);
    const badFolder = await handleExternalPickerMessage(
      { type: 'PICKER_FOLDER_SELECTED', nonce: badIdRec.nonce, folderId: '../../etc', folderName: 'bad' },
      validSender,
      deps
    );
    expect(badFolder.ok).toBe(false);

    // Valid State 2: PICKER_FOLDER_SELECTED on original nonce
    const selRes = await handleExternalPickerMessage(
      {
        type: 'PICKER_FOLDER_SELECTED',
        nonce: rec.nonce,
        folderId: '1AbCdEfGhIjKlMnOpQr',
        folderName: 'UCL 2026-27',
        driveId: '0AMnOpQrStUvWxYz123',
      },
      validSender,
      deps
    );
    expect(selRes.ok).toBe(true);
    expect(selectedFolders).toEqual([
      { folderId: '1AbCdEfGhIjKlMnOpQr', folderName: 'UCL 2026-27', driveId: '0AMnOpQrStUvWxYz123' },
    ]);
    // Nonce deleted immediately after use
    expect(store[rec.nonce]).toBeUndefined();

    // Expired TTL (> 5 min) rejected
    const expRec = await createPickerSessionNonce(pickerUrl, loadNonces, saveNonces, 100_000);
    const expiredRes = await handleExternalPickerMessage(
      { type: 'REQUEST_PICKER_TOKEN', nonce: expRec.nonce },
      validSender,
      { ...deps, nowMs: () => 100_000 + 6 * 60 * 1000 }
    );
    expect(expiredRes.ok).toBe(false);
  });
});

describe('GoogleDriveAdapter (8MiB Resumable, 308/Range, supportsAllDrives, 403/429/quota, query escape)', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  it('escapes Drive queries, validates googleapis Location origin, and parses 308 Range offset', () => {
    expect(escapeDriveQueryValue("Lecturer's \\Notes.pdf")).toBe("Lecturer\\'s \\\\Notes.pdf");
    expect(isTrustedGoogleUploadLocation('https://www.googleapis.com/upload/drive/v3/files?upload_id=1')).toBe(true);
    expect(isTrustedGoogleUploadLocation('https://evil.example.com/steal')).toBe(false);
    expect(parseDriveRangeNextOffset('bytes=0-8388607')).toBe(8388608);
  });

  it('streams >8MiB file in exact 8MiB (8_388_608 B) chunks, handles HTTP 308 + Range + supportsAllDrives=true', async () => {
    const calls: Array<{ url: string; method: string; contentRange?: string | null }> = [];
    const totalBytes = DRIVE_RESUMABLE_CHUNK_BYTES + 1024; // 8 MiB + 1 KiB -> 2 PUTs

    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      calls.push({ url, method, contentRange: headers.get('content-range') });

      // files.list (folder check & existing file check)
      if (url.includes('/drive/v3/files?') && method === 'GET') {
        expect(url).toContain('supportsAllDrives=true');
        expect(url).toContain('includeItemsFromAllDrives=true');
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      // Folder creation
      if (url.includes('/drive/v3/files?supportsAllDrives=true') && method === 'POST') {
        return new Response(JSON.stringify({ id: 'folder_1234567890' }), { status: 200 });
      }
      // Resumable init
      if (url.includes('uploadType=resumable') && method === 'POST') {
        expect(url).toContain('supportsAllDrives=true');
        return new Response(null, {
          status: 200,
          headers: {
            location: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=sess1',
          },
        });
      }
      // Chunk 1 -> HTTP 308 Resume Incomplete (`resp.ok === false`!)
      if (url.includes('upload_id=sess1') && method === 'PUT') {
        const cr = headers.get('content-range') ?? '';
        if (cr.startsWith('bytes 0-8388607/')) {
          return new Response(null, {
            status: 308,
            headers: { range: 'bytes=0-8388607' },
          });
        }
        return new Response(JSON.stringify({ id: 'file_resumable_999' }), { status: 200 });
      }
      return new Response('Unexpected', { status: 500 });
    });

    const adapter = new GoogleDriveAdapter({
      rootFolderId: 'root_folder_12345',
      tokenProvider: {
        getAccessToken: async () => 'tok_1',
        invalidateAccessToken: async () => {},
      },
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const headerChunk = new Uint8Array(1024).fill(0x25);
    const restBody = new Uint8Array(DRIVE_RESUMABLE_CHUNK_BYTES).fill(0x41);
    const restStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(restBody);
        controller.close();
      },
    });

    const res = await adapter.writeStream('Week_01/LargeDeck.pptx', {
      headerChunk,
      restStream,
      expectedBytes: totalBytes,
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    });

    expect(res.remoteId).toBe('file_resumable_999');
    expect(res.bytesWritten).toBe(totalBytes);
    const putCalls = calls.filter((c) => c.method === 'PUT');
    expect(putCalls).toHaveLength(2);
    expect(putCalls[0].contentRange).toBe('bytes 0-8388607/*');
    expect(putCalls[1].contentRange).toBe(`bytes 8388608-${totalBytes - 1}/${totalBytes}`);
  });

  it('halts immediately with DriveQuotaExceededError on HTTP 403 storageQuotaExceeded (zero wasted retries)', async () => {
    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/drive/v3/files?q=')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (init?.method === 'POST' && url.includes('uploadType=multipart')) {
        return new Response(
          JSON.stringify({ error: { errors: [{ reason: 'storageQuotaExceeded' }] } }),
          { status: 403 }
        );
      }
      return new Response(JSON.stringify({ id: 'folder_ok' }), { status: 200 });
    });

    const adapter = new GoogleDriveAdapter({
      rootFolderId: 'root_folder_12345',
      tokenProvider: {
        getAccessToken: async () => 'tok_1',
        invalidateAccessToken: async () => {},
      },
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    await expect(
      adapter.writeText('INDEX.md', '# Hello')
    ).rejects.toBeInstanceOf(DriveQuotaExceededError);
  });
});
