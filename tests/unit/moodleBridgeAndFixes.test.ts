import { describe, expect, it, vi } from 'vitest';
import {
  createMoodleBridgeSession,
  isLikelyMoodleRedirectDownloadUrl,
  isMoodleOriginUrl,
} from '../../src/offscreen/moodleBridgeClient';
import { SyncAuthError } from '../../src/core/sessionDetector';
import { parseCourse } from '../../src/core/courseParser';
import { RateLimiter } from '../../src/core/rateLimiter';

interface MockPort {
  name: string;
  posted: unknown[];
  disconnected: boolean;
  postMessage: (msg: unknown) => void;
  disconnect: () => void;
  onMessage: { addListener: (fn: (msg: unknown) => void) => void };
  onDisconnect: { addListener: (fn: () => void) => void };
  emitMessage: (msg: unknown) => void;
  emitDisconnect: () => void;
}

function makeMockPort(name: string): MockPort {
  const msgListeners: Array<(msg: unknown) => void> = [];
  const discListeners: Array<() => void> = [];
  const port: MockPort = {
    name,
    posted: [],
    disconnected: false,
    postMessage(msg: unknown) {
      if (port.disconnected) throw new Error('Port disconnected');
      port.posted.push(msg);
    },
    disconnect() {
      port.disconnected = true;
    },
    onMessage: {
      addListener(fn) {
        msgListeners.push(fn);
      },
    },
    onDisconnect: {
      addListener(fn) {
        discListeners.push(fn);
      },
    },
    emitMessage(msg: unknown) {
      for (const fn of [...msgListeners]) fn(msg);
    },
    emitDisconnect() {
      port.disconnected = true;
      for (const fn of [...discListeners]) fn();
    },
  };
  return port;
}

describe('v0.2.2 moodleBridgeClient (CHIPS-safe same-site fetch bridge)', () => {
  it('routes non-Moodle URLs (Ally, S3, Google Drive) to directFetch without opening a bridge tab', async () => {
    const ensureBridge = vi.fn();
    const releaseBridge = vi.fn(async () => {});
    const directFetch = vi.fn(async () => new Response('ally-ok', { status: 200 }));

    const session = createMoodleBridgeSession({
      ensureBridge,
      releaseBridge,
      onConnectAdd: () => {},
      onConnectRemove: () => {},
      directFetch: directFetch as unknown as typeof fetch,
    });

    expect(isMoodleOriginUrl('https://moodle.ucl.ac.uk/my/courses.php')).toBe(true);
    expect(isMoodleOriginUrl('https://prod-eu-central-1.ally.ac/api/v2/clients/206/content')).toBe(false);
    expect(isMoodleOriginUrl('https://www.googleapis.com/drive/v3/files')).toBe(false);

    const resp = await session.fetch('https://prod-eu-central-1.ally.ac/api/v2/test');
    expect(await resp.text()).toBe('ally-ok');
    expect(directFetch).toHaveBeenCalledTimes(1);
    expect(ensureBridge).not.toHaveBeenCalled();

    await session.close();
    expect(releaseBridge).toHaveBeenCalledWith(undefined);
  });

  it('streams multi-chunk binary Moodle responses over Port with exact headers, url, and bytes', async () => {
    const connectListeners: Array<(port: chrome.runtime.Port) => void> = [];
    let mockPort!: MockPort;
    const releaseBridge = vi.fn(async () => {});

    const session = createMoodleBridgeSession({
      ensureBridge: async (bridgeId) => {
        mockPort = makeMockPort(`coursesync-moodle-bridge:${bridgeId}`);
        queueMicrotask(() => {
          for (const fn of [...connectListeners]) fn(mockPort as unknown as chrome.runtime.Port);
        });
        return { ok: true, tabId: 42, created: true };
      },
      releaseBridge,
      resolveRedirectUrl: async () => ({ ok: false, error: 'NO_CROSS_ORIGIN_REDIRECT' }),
      onConnectAdd: (fn) => connectListeners.push(fn),
      onConnectRemove: (fn) => {
        const idx = connectListeners.indexOf(fn);
        if (idx >= 0) connectListeners.splice(idx, 1);
      },
    });

    const fetchPromise = session.fetch('https://moodle.ucl.ac.uk/mod/resource/view.php?id=99&redirect=1', {
      credentials: 'include',
    });

    await vi.waitFor(() => expect(mockPort?.posted.length).toBe(1));
    const req = mockPort.posted[0] as { type: string; reqId: string; url: string };
    expect(req.type).toBe('FETCH');
    expect(req.url).toBe('https://moodle.ucl.ac.uk/mod/resource/view.php?id=99&redirect=1');

    mockPort.emitMessage({
      type: 'HEAD',
      reqId: req.reqId,
      status: 200,
      statusText: 'OK',
      url: 'https://moodle.ucl.ac.uk/pluginfile.php/123/mod_resource/content/1/Lecture01.pdf',
      responseType: 'basic',
      redirected: true,
      headers: [['content-type', 'application/pdf']],
    });
    mockPort.emitMessage({ type: 'CHUNK', reqId: req.reqId, b64: btoa('%PDF-1.7\n') });
    mockPort.emitMessage({ type: 'CHUNK', reqId: req.reqId, b64: btoa('%%EOF') });
    mockPort.emitMessage({ type: 'END', reqId: req.reqId });

    const resp = await fetchPromise;
    expect(resp.status).toBe(200);
    expect(resp.headers.get('content-type')).toBe('application/pdf');
    expect(resp.url).toBe('https://moodle.ucl.ac.uk/pluginfile.php/123/mod_resource/content/1/Lecture01.pdf');
    expect(await resp.text()).toBe('%PDF-1.7\n%%EOF');

    await session.close();
    expect(mockPort.disconnected).toBe(true);
    expect(releaseBridge).toHaveBeenCalledWith(42);
  });

  it('throws SyncAuthError directly when SW reports needs_login or needs_verification', async () => {
    const session = createMoodleBridgeSession({
      ensureBridge: async () => ({
        ok: false,
        reason: 'needs_verification',
        url: 'https://moodle.ucl.ac.uk/my/courses.php',
        detail: 'Cloudflare security check active',
      }),
      releaseBridge: async () => {},
      onConnectAdd: () => {},
      onConnectRemove: () => {},
    });

    await expect(session.fetch('https://moodle.ucl.ac.uk/my/courses.php')).rejects.toSatisfy(
      (err: unknown) => err instanceof SyncAuthError && err.reason === 'needs_verification'
    );
    await session.close();
  });

  it('sends ABORT over Port when caller cancels response stream (e.g. probeResourceMetadata)', async () => {
    const connectListeners: Array<(port: chrome.runtime.Port) => void> = [];
    let mockPort!: MockPort;

    const session = createMoodleBridgeSession({
      ensureBridge: async (bridgeId) => {
        mockPort = makeMockPort(`coursesync-moodle-bridge:${bridgeId}`);
        queueMicrotask(() => {
          for (const fn of [...connectListeners]) fn(mockPort as unknown as chrome.runtime.Port);
        });
        return { ok: true, tabId: 7, created: false };
      },
      releaseBridge: async () => {},
      resolveRedirectUrl: async () => ({ ok: false, error: 'NO_CROSS_ORIGIN_REDIRECT' }),
      onConnectAdd: (fn) => connectListeners.push(fn),
      onConnectRemove: (fn) => {
        const idx = connectListeners.indexOf(fn);
        if (idx >= 0) connectListeners.splice(idx, 1);
      },
    });

    const p = session.fetch('https://moodle.ucl.ac.uk/pluginfile.php/1/a.pdf');
    await vi.waitFor(() => expect(mockPort?.posted.length).toBe(1));
    const req = mockPort.posted[0] as { reqId: string };
    mockPort.emitMessage({
      type: 'HEAD',
      reqId: req.reqId,
      status: 200,
      statusText: 'OK',
      url: 'https://moodle.ucl.ac.uk/pluginfile.php/1/a.pdf',
      responseType: 'basic',
      redirected: false,
      headers: [['content-type', 'application/pdf']],
    });

    const resp = await p;
    await resp.body?.cancel();
    expect(mockPort.posted).toContainEqual({ type: 'ABORT', reqId: req.reqId });
    await session.close();
  });

  it('proactively resolves objectfs S3 redirect URLs once and caches them for subsequent download stream', async () => {
    const s3Url =
      'https://ucl-eu-west-2-moodle-sitedata.s3.eu-west-2.amazonaws.com/3c/7f/abc123?response-content-disposition=inline%3B%20filename%3D%22Week1.pdf%22';
    const ensureBridge = vi.fn();
    const resolveRedirectUrl = vi.fn(async () => ({
      ok: true,
      finalUrl: s3Url,
      mime: 'application/pdf',
    }));
    const directFetch = vi.fn(async () => new Response('%PDF-1.7', { status: 200 }));

    expect(isLikelyMoodleRedirectDownloadUrl('https://moodle.ucl.ac.uk/mod/resource/view.php?id=88&redirect=1')).toBe(
      true
    );
    expect(isLikelyMoodleRedirectDownloadUrl('https://moodle.ucl.ac.uk/pluginfile.php/12/mod_resource/a.pdf')).toBe(
      true
    );
    expect(isLikelyMoodleRedirectDownloadUrl('https://moodle.ucl.ac.uk/course/view.php?id=100')).toBe(false);

    const session = createMoodleBridgeSession({
      ensureBridge,
      releaseBridge: async () => {},
      resolveRedirectUrl,
      onConnectAdd: () => {},
      onConnectRemove: () => {},
      directFetch: directFetch as unknown as typeof fetch,
    });

    const moodleUrl = 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=88&redirect=1';
    const probeResp = await session.fetch(moodleUrl, { method: 'GET', credentials: 'include' });
    const dlResp = await session.fetch(moodleUrl, { method: 'GET', credentials: 'include' });

    expect(await probeResp.text()).toBe('%PDF-1.7');
    expect(await dlResp.text()).toBe('%PDF-1.7');
    expect(resolveRedirectUrl).toHaveBeenCalledTimes(1);
    expect(directFetch).toHaveBeenCalledTimes(2);
    expect(directFetch).toHaveBeenCalledWith(
      s3Url,
      expect.objectContaining({ credentials: 'omit', method: 'GET' })
    );
    expect(ensureBridge).not.toHaveBeenCalled();

    await session.close();
  });

  it('reactively resolves S3 redirect when MAIN-world fetch rejects with TypeError and bypasses resolver for redirect=manual', async () => {
    const connectListeners: Array<(port: chrome.runtime.Port) => void> = [];
    let mockPort!: MockPort;
    const s3ZipUrl = 'https://ucl-eu-west-2-moodle-sitedata.s3.eu-west-2.amazonaws.com/zip/bundle.zip';
    const resolveRedirectUrl = vi.fn(async () => ({ ok: true, finalUrl: s3ZipUrl }));
    const directFetch = vi.fn(async () => new Response('PK\x03\x04', { status: 200 }));

    const session = createMoodleBridgeSession({
      ensureBridge: async (bridgeId) => {
        mockPort = makeMockPort(`coursesync-moodle-bridge:${bridgeId}`);
        queueMicrotask(() => {
          for (const fn of [...connectListeners]) fn(mockPort as unknown as chrome.runtime.Port);
        });
        return { ok: true, tabId: 9, created: false };
      },
      releaseBridge: async () => {},
      resolveRedirectUrl,
      onConnectAdd: (fn) => connectListeners.push(fn),
      onConnectRemove: (fn) => {
        const idx = connectListeners.indexOf(fn);
        if (idx >= 0) connectListeners.splice(idx, 1);
      },
      directFetch: directFetch as unknown as typeof fetch,
    });

    // 1. Non-pattern URL fails MAIN fetch with TypeError -> falls back to resolveRedirectUrl -> S3 directFetch
    const p1 = session.fetch('https://moodle.ucl.ac.uk/mod/folder/download_folder.php?id=55');
    await vi.waitFor(() => expect(mockPort?.posted.length).toBe(1));
    const req1 = mockPort.posted[0] as { reqId: string };
    mockPort.emitMessage({ type: 'ERROR', reqId: req1.reqId, name: 'TypeError', message: 'Failed to fetch' });
    const r1 = await p1;
    expect(r1.status).toBe(200);
    expect(resolveRedirectUrl).toHaveBeenCalledTimes(1);

    // 2. redirect: 'manual' (used by disambiguateFetchError) bypasses resolveRedirectUrl
    const p2 = session.fetch('https://moodle.ucl.ac.uk/mod/resource/view.php?id=88&redirect=1', {
      redirect: 'manual',
    });
    await vi.waitFor(() => expect(mockPort?.posted.length).toBe(2));
    const req2 = mockPort.posted[1] as { reqId: string };
    mockPort.emitMessage({
      type: 'HEAD',
      reqId: req2.reqId,
      status: 0,
      statusText: '',
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=88&redirect=1',
      responseType: 'opaqueredirect',
      redirected: false,
      headers: [],
    });
    mockPort.emitMessage({ type: 'END', reqId: req2.reqId });
    const r2 = await p2;
    expect(r2.type).toBe('opaqueredirect');
    expect(resolveRedirectUrl).toHaveBeenCalledTimes(1);

    await session.close();
  });

  it('throws SyncAuthError when redirect resolver sees a login redirect', async () => {
    const session = createMoodleBridgeSession({
      ensureBridge: vi.fn(),
      releaseBridge: async () => {},
      resolveRedirectUrl: async () => ({
        ok: false,
        reason: 'needs_login',
        finalUrl: 'https://login.microsoftonline.com/ucl/oauth2/authorize',
      }),
      onConnectAdd: () => {},
      onConnectRemove: () => {},
    });

    await expect(
      session.fetch('https://moodle.ucl.ac.uk/mod/resource/view.php?id=123&redirect=1')
    ).rejects.toSatisfy((err: unknown) => err instanceof SyncAuthError && err.reason === 'needs_login');
    await session.close();
  });
});

describe('v0.2.2 courseParser hidden/locked container pre-filtering', () => {
  it('skips hidden sections and uservisible=false folder/assign/page/book without issuing wasted GETs', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      requestedUrls.push(u);
      return new Response('<html><head><title>Course: Test</title></head><body>"sesskey":"abc123"</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    });

    const fakeAjax = {
      call: vi.fn(async () =>
        JSON.stringify({
          section: [
            { id: 1, number: 1, title: 'Hidden Section', visible: false, cmlist: [101] },
            { id: 2, number: 2, title: 'Visible Section', visible: true, cmlist: [102, 103] },
          ],
          cm: [
            {
              id: 101,
              name: 'Secret Folder',
              module: 'folder',
              visible: true,
              uservisible: true,
              url: 'https://moodle.ucl.ac.uk/mod/folder/view.php?id=101',
            },
            {
              id: 102,
              name: 'Locked Folder',
              module: 'folder',
              visible: true,
              uservisible: false,
              url: 'https://moodle.ucl.ac.uk/mod/folder/view.php?id=102',
            },
            {
              id: 103,
              name: 'Locked Assignment',
              module: 'assign',
              visible: true,
              uservisible: false,
              url: 'https://moodle.ucl.ac.uk/mod/assign/view.php?id=103',
            },
          ],
        })
      ),
    };

    await parseCourse({
      courseId: 10001,
      includeAssignmentFeedback: false,
      ajax: fakeAjax as never,
      rateLimiter: new RateLimiter(2, 0, 0),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(requestedUrls.some((u) => u.includes('/mod/folder/view.php'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/mod/assign/view.php'))).toBe(false);
  });
});
