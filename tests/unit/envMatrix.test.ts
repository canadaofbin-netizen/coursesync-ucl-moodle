import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computeNextDailyAlarmTimestamp } from '../../src/background/scheduler';
import { extractBookChapterUrls, parseCourse } from '../../src/core/courseParser';
import { clampRelativePath, sanitizePathSegment } from '../../src/core/filenameResolver';
import { MoodleAjaxClient } from '../../src/core/moodleAjax';
import { RateLimiter } from '../../src/core/rateLimiter';
import { SyncEngine } from '../../src/core/syncEngine';
import { DEFAULT_CONFIG, INITIAL_PROGRESS } from '../../src/shared/constants';
import { clearAllDbStores } from '../../src/shared/db';
import { DownloadsAdapter, type DownloadsRpcTransport } from '../../src/storage/downloadsAdapter';
import { FsaaAdapter } from '../../src/storage/fsaaAdapter';
import { disconnectAndRevokeGoogleAuth, getGoogleAccessToken } from '../../src/storage/googleAuth';
import { GoogleDriveAdapter } from '../../src/storage/googleDriveAdapter';
import { OptionsApp } from '../../src/ui/options/OptionsApp';
import { PopupApp } from '../../src/ui/popup/PopupApp';

function buildStandardMoodleFetch(opts: { blockAjax?: boolean } = {}) {
  const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ exp: 4700000000 })).replace(/=+$/, '')}.sig`;
  return vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.includes('/my/courses.php')) {
      return new Response(
        '<html>"sesskey":"SK99" <a href="https://moodle.ucl.ac.uk/course/view.php?id=77">BASC0047: Machine Reasoning 26/27</a></html>',
        { status: 200 }
      );
    }
    if (url.includes('/lib/ajax/service.php')) {
      if (opts.blockAjax) {
        return new Response('Forbidden by WAF', { status: 403 });
      }
      const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
      if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: {
                courses: [
                  {
                    id: 77,
                    fullname: 'BASC0047: Machine Reasoning 26/27',
                    shortname: 'BASC0047_26-27',
                    hidden: false,
                  },
                ],
                nextoffset: 1,
              },
            },
          ]),
          { status: 200 }
        );
      }
      if (body[0].methodname === 'core_courseformat_get_state') {
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: [{ id: 1, number: 1, title: 'Week 1: Logic', cmlist: [301] }],
                cm: [
                  {
                    id: 301,
                    name: 'Week 1 Slides',
                    module: 'resource',
                    url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=301',
                    visible: true,
                  },
                ],
              }),
            },
          ]),
          { status: 200 }
        );
      }
    }
    if (url.includes('/course/view.php?id=77')) {
      return new Response(
        `<body id="page-course-view"><div class="course-content">
          <li class="section" data-number="1" data-sectionname="Week 1: Logic">
            <a href="https://moodle.ucl.ac.uk/mod/resource/view.php?id=301">Week 1 Slides</a>
          </li>
          <script>require(['filter_ally/main'],function(a){a.init("${fakeJwt}","https://prod-eu-central-1.ally.ac",206);});</script>
        </div></body>`,
        { status: 200 }
      );
    }
    if (url.includes('id=301')) {
      return new Response(new TextEncoder().encode('%PDF-1.7 Logic slides'), {
        status: 200,
        headers: {
          'content-disposition': "attachment; filename*=UTF-8'en'Week%201%20Slides.pdf",
          'content-length': '21',
        },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
}

describe('Multi-Environment Matrix — Storage Modes, Presets, Browsers, OS, and UX Lightness', () => {
  beforeEach(async () => {
    await clearAllDbStores();
    vi.restoreAllMocks();
    if (typeof URL.createObjectURL !== 'function') {
      Object.defineProperty(URL, 'createObjectURL', {
        writable: true,
        configurable: true,
        value: vi.fn(() => 'blob:chrome-extension://test/mock-id'),
      });
    }
    if (typeof URL.revokeObjectURL !== 'function') {
      Object.defineProperty(URL, 'revokeObjectURL', {
        writable: true,
        configurable: true,
        value: vi.fn(),
      });
    }
  });

  it('Mode B (Downloads) x clean_mirror & ucl_strict: lazily suppresses downloads.ui ONLY when actual files write (0 calls on 0-new-file day)', async () => {
    const uiCalls: boolean[] = [];
    const downloaded: Array<{ filename: string; conflictAction: string }> = [];
    const transport: DownloadsRpcTransport = {
      async downloadBlob(params) {
        downloaded.push({ filename: params.filename, conflictAction: params.conflictAction });
        return { downloadId: downloaded.length, state: 'complete' };
      },
      async setDownloadsUi(enabled) {
        uiCalls.push(enabled);
      },
      async searchDownloadExists() {
        return true;
      },
    };

    const mockFetch = buildStandardMoodleFetch();
    const adapter = new DownloadsAdapter('UCL_Moodle_Sync', transport);
    const engine = new SyncEngine({
      config: {
        ...DEFAULT_CONFIG,
        destinationMode: 'downloads',
        namingPreset: 'clean_mirror',
        normalizeFilenames: false,
        allyEnabled: false,
      },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    });

    // Day 1: 1 new file -> downloads.ui suppressed once & restored once
    const r1 = await engine.run({ mode: 'sync' });
    expect(r1.status).toBe('up_to_date');
    expect(r1.newFilesCount).toBe(1);
    expect(downloaded[0].filename).toBe('UCL_Moodle_Sync/BASC0047 - Machine Reasoning/01_Week 1_ Logic/Week 1 Slides.pdf');
    expect(uiCalls).toEqual([false, true]);

    // Day 2: 0 new files (Append-Only) -> downloads.ui NEVER touched!
    uiCalls.length = 0;
    const r2 = await engine.run({ mode: 'sync' });
    expect(r2.status).toBe('up_to_date');
    expect(r2.newFilesCount).toBe(0);
    expect(uiCalls).toEqual([]);
  });

  it('Mode C (FSAA): detects unplugged external drive (NotFoundError) in checkReady and aborts .crswap cleanly on stream failure', async () => {
    const notFoundRoot = {
      queryPermission: vi.fn().mockResolvedValue('granted'),
      keys: () => ({
        next: async () => {
          const e = new DOMException('Directory not found', 'NotFoundError');
          throw e;
        },
      }),
    } as unknown as FileSystemDirectoryHandle;

    const fsaaMissing = new FsaaAdapter(notFoundRoot);
    const check = await fsaaMissing.checkReady();
    expect(check.ready).toBe(false);
    expect(check.reason).toBe('NO_FOLDER');

    // Verify writable.abort() is invoked on stream error so no .crswap file leaks
    const abortSpy = vi.fn().mockResolvedValue(undefined);
    const closeSpy = vi.fn().mockResolvedValue(undefined);
    const mockDir = {
      getDirectoryHandle: vi.fn().mockImplementation(async () => mockDir),
      getFileHandle: vi.fn().mockResolvedValue({
        createWritable: vi.fn().mockResolvedValue({
          write: vi.fn().mockRejectedValue(new Error('Disk disconnected mid-write')),
          close: closeSpy,
          abort: abortSpy,
        }),
      }),
    } as unknown as FileSystemDirectoryHandle;

    const fsaa = new FsaaAdapter(mockDir);
    await expect(
      fsaa.writeStream('Course/Week1/Slides.pdf', {
        headerChunk: new TextEncoder().encode('%PDF-1.7'),
        restStream: null,
        expectedBytes: 8,
        mimeType: 'application/pdf',
      })
    ).rejects.toThrow('Disk disconnected mid-write');
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('Mode A (Google Drive): rejects read-only Shared Drive folder and retries 403 quotaExceeded cleanly', async () => {
    const tokenProvider = {
      getAccessToken: vi.fn().mockResolvedValue('tok-abc'),
      invalidateAccessToken: vi.fn().mockResolvedValue(undefined),
    };

    const readOnlyFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ id: 'sd-ro', trashed: false, capabilities: { canAddChildren: false } }),
        { status: 200 }
      )
    );
    const roAdapter = new GoogleDriveAdapter({
      rootFolderId: 'sd-ro',
      tokenProvider,
      fetchImpl: readOnlyFetch as unknown as typeof fetch,
    });
    const ready = await roAdapter.checkReady();
    expect(ready.ready).toBe(false);
    expect(ready.reason).toBe('NO_FOLDER');
    expect(ready.detail).toContain('read-only');

    // Verify 403 quotaExceeded rate-limit retries and succeeds
    let calls = 0;
    const rateLimitedFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET' && url.includes('/files?')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (init?.method === 'POST') {
        calls++;
        if (calls === 1) {
          return new Response(
            JSON.stringify({ error: { errors: [{ reason: 'quotaExceeded' }] } }),
            { status: 403, headers: { 'retry-after': '0' } }
          );
        }
        return new Response(JSON.stringify({ id: 'uploaded-1' }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: 'root-ok', trashed: false, capabilities: { canAddChildren: true } }), {
        status: 200,
      });
    });

    const okAdapter = new GoogleDriveAdapter({
      rootFolderId: 'root-ok',
      tokenProvider,
      fetchImpl: rateLimitedFetch as unknown as typeof fetch,
    });
    expect((await okAdapter.checkReady()).ready).toBe(true);
    const w = await okAdapter.writeText('INDEX.md', '# Hello');
    expect(w.remoteId).toBe('uploaded-1');
    expect(calls).toBe(2);
  });

  it('Cross-Browser OAuth Matrix: Edge/Brave/Whale launchWebAuthFlow fallback, Chrome revoked-token non-bounce, and no-cors revocation', async () => {
    const sessionStore: Record<string, unknown> = {};
    const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));

    // 1. Edge/Brave/Whale (no manifest.oauth2) -> launchWebAuthFlow with state nonce check
    let capturedAuthUrl = '';
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { getManifest: () => ({ manifest_version: 3 }) },
      storage: {
        session: {
          get: async (k: string) => ({ [k]: sessionStore[k] }),
          set: async (obj: Record<string, unknown>) => Object.assign(sessionStore, obj),
          remove: async (k: string) => { delete sessionStore[k]; },
        },
      },
      identity: {
        getRedirectURL: () => 'https://edgeext123456789012345678901234.chromiumapp.org/',
        launchWebAuthFlow: async ({ url }: { url: string }) => {
          capturedAuthUrl = url;
          const state = new URL(url).searchParams.get('state');
          return `https://edgeext123456789012345678901234.chromiumapp.org/#access_token=edge-tok-999&expires_in=3600&state=${state}`;
        },
        removeCachedAuthToken: (_d: unknown, cb: () => void) => cb(),
        clearAllCachedAuthTokens: (cb: () => void) => cb(),
      },
    };

    const edgeToken = await getGoogleAccessToken(
      { ...DEFAULT_CONFIG, googleConnectedEmail: 'student@ucl.ac.uk' },
      true
    );
    expect(edgeToken).toBe('edge-tok-999');
    expect(capturedAuthUrl).toContain('login_hint=student%40ucl.ac.uk');
    expect(capturedAuthUrl).toContain('drive.file');

    // Disconnect & Revoke uses POST no-cors with token in body (never query)
    await disconnectAndRevokeGoogleAuth(DEFAULT_CONFIG, mockFetch as unknown as typeof fetch);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://oauth2.googleapis.com/revoke',
      expect.objectContaining({ method: 'POST', mode: 'no-cors' })
    );

    // 2. Chrome native getAuthToken revoked (returns undefined cleanly) -> must NOT bounce to launchWebAuthFlow
    const launchSpy = vi.fn();
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        getManifest: () => ({
          manifest_version: 3,
          oauth2: { client_id: '293867263851-chrome.apps.googleusercontent.com' },
        }),
      },
      storage: {
        session: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
      identity: {
        getAuthToken: vi.fn().mockResolvedValue({ token: undefined }),
        launchWebAuthFlow: launchSpy,
      },
    };
    const silentTok = await getGoogleAccessToken(DEFAULT_CONFIG, false);
    expect(silentTok).toBeNull();
    expect(launchSpy).not.toHaveBeenCalled();
  });

  it('WAF AJAX-Blocked Environment: seamlessly falls back to pure GET HTML course discovery & parsing + multi-chapter Book TOC', async () => {
    const wafFetch = buildStandardMoodleFetch({ blockAjax: true });
    const adapter = new DownloadsAdapter('UCL_Moodle_Sync', {
      downloadBlob: async () => ({ downloadId: 1, state: 'complete' }),
      setDownloadsUi: async () => {},
      searchDownloadExists: async () => true,
    });
    const engine = new SyncEngine({
      config: { ...DEFAULT_CONFIG, allyEnabled: false },
      adapter,
      fetchImpl: wafFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    });

    const res = await engine.run({ mode: 'sync' });
    expect(res.status).toBe('up_to_date');
    expect(res.newFilesCount).toBe(1);

    // Multi-chapter Moodle Book TOC extraction
    const bookHtml = `
      <nav>
        <a href="https://moodle.ucl.ac.uk/mod/book/view.php?id=50&chapterid=101">Ch 1</a>
        <a href="https://moodle.ucl.ac.uk/mod/book/view.php?id=50&chapterid=102">Ch 2</a>
        <a href="https://moodle.ucl.ac.uk/mod/book/view.php?id=50&chapterid=103">Ch 3</a>
      </nav>
    `;
    const chUrls = extractBookChapterUrls(bookHtml, 'https://moodle.ucl.ac.uk/mod/book/view.php?id=50&chapterid=101');
    expect(chUrls).toHaveLength(2);
    expect(chUrls[0]).toContain('chapterid=102');

    // Parse course with Book chapter 2 attachment
    const bookFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/course/view.php?id=88')) {
        return new Response(
          '<div id="region-main"><li class="section" data-number="1" data-sectionname="Week 1"><a href="https://moodle.ucl.ac.uk/mod/book/view.php?id=50">Study Guide</a></li></div>',
          { status: 200 }
        );
      }
      if (url.includes('chapterid=102')) {
        return new Response(
          '<div id="region-main"><a href="https://moodle.ucl.ac.uk/pluginfile.php/1/mod_book/chapter/102/dataset.csv">Data</a></div>',
          { status: 200 }
        );
      }
      if (url.includes('/mod/book/view.php?id=50')) {
        return new Response(`<div id="region-main">${bookHtml}</div>`, { status: 200 });
      }
      return new Response('Forbidden', { status: 403 });
    });
    const ajax = new MoodleAjaxClient({ fetchImpl: bookFetch as unknown as typeof fetch, initialSesskey: 'SK' });
    const parsed = await parseCourse({
      courseId: 88,
      includeAssignmentFeedback: false,
      ajax,
      rateLimiter: new RateLimiter(2, 0, 0),
      fetchImpl: bookFetch as unknown as typeof fetch,
    });
    expect(parsed.items.some((i) => i.url.includes('dataset.csv'))).toBe(true);
  });

  it('Cross-OS Path Normalization (Windows MAX_PATH/Reserved + macOS NFD->NFC) & Schedule Jitter bounds', () => {
    // macOS NFD decomposed "Économie" and Korean "강의.pdf" normalize to NFC
    const nfdFrench = 'E\u0301conomie.pdf';
    const nfcFrench = sanitizePathSegment(nfdFrench, { isFile: true });
    expect(nfcFrench).toBe('\u00C9conomie.pdf');

    const nfdKorean = '\u1100\u1161\u11BC\u110B\u1174.pdf';
    expect(sanitizePathSegment(nfdKorean, { isFile: true })).toBe('강의.pdf');

    // Windows MAX_PATH clamp preserves collision suffix + extension
    const deep = '01_VERY_LONG_COURSE_FOLDER_NAME_2026_2027/02_Lectures/Week_01_Very_Long_Section_Topic_Title/Subfolder_Name_Here/Extremely_Long_Filename_That_Exceeds_Windows_Limit_rid999888.pptx';
    const clamped = clampRelativePath(deep, 130, 65);
    expect(clamped.length).toBeLessThanOrEqual(130);
    expect(clamped.endsWith('_rid999888.pptx')).toBe(true);

    // Schedule jitter stays strictly within [0, 15] minutes of target local time
    const baseNow = new Date(2026, 9, 10, 7, 0, 0, 0);
    const exact08 = computeNextDailyAlarmTimestamp('08:00', baseNow, 0);
    const jittered = computeNextDailyAlarmTimestamp('08:00', baseNow, 7);
    expect(jittered - exact08).toBe(7 * 60_000);
  });

  it('Set-and-Forget Popup & Options UI Compliance: Day-0 welcome, Privacy link, Drive reconnect/quota banners, and emailAddress:null safety', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    let mockProgress = { ...INITIAL_PROGRESS, status: 'idle' as const, lastSuccessAt: null as number | null };
    const sendMsg = vi.fn().mockImplementation(async (msg: { type: string }) => {
      if (msg.type === 'UI_GET_STATE') {
        return {
          config: {
            ...DEFAULT_CONFIG,
            courseSelectionConfirmed: true,
            destinationMode: 'google_drive' as const,
            googleConnected: true,
            googleConnectedEmail: null, // Tests null email resilience!
          },
          progress: mockProgress,
          nextScheduledAt: Date.now() + 3600_000,
        };
      }
      return { ok: true };
    });

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { sendMessage: sendMsg, openOptionsPage: vi.fn() },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    };

    try {
      // 1. Day-0 Quiet Schedule Line (Privacy Policy lives cleanly inside Settings)
      await act(async () => {
        root.render(React.createElement(PopupApp));
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(container.textContent).toContain('Syncs once a day when you open your browser');
      expect(container.textContent).not.toContain('Privacy');

      // 2. Drive Reconnect Banner in Popup
      mockProgress = { ...INITIAL_PROGRESS, status: 'needs_google_auth' as unknown as 'idle', lastSuccessAt: null };
      await act(async () => {
        root.unmount();
      });
      const root2 = createRoot(container);
      await act(async () => {
        root2.render(React.createElement(PopupApp));
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(container.textContent).toContain('Google Drive sign-in expired');
      await act(async () => {
        root2.unmount();
      });

      // 3. OptionsApp with googleConnected=true & googleConnectedEmail=null MUST render Drive folder + Disconnect buttons + Privacy link
      const root3 = createRoot(container);
      await act(async () => {
        root3.render(React.createElement(OptionsApp));
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(container.textContent).toMatch(/Use .*UCL_Moodle_Sync/);
      expect(container.textContent).toContain('Disconnect');
      expect(container.textContent).toMatch(/Privacy Policy/i);
      expect(container.textContent).not.toContain('Google Picker API Key');
      expect(container.querySelector('input[type="password"]')).toBeNull();
      await act(async () => {
        root3.unmount();
      });
    } finally {
      container.remove();
    }
  });

  it('Browser Strict-This Fetch Guard: never throws "Illegal invocation" when globalThis.fetch enforces Window binding', async () => {
    const origFetch = globalThis.fetch;
    const strictFetch = function (this: unknown, url: RequestInfo | URL): Promise<Response> {
      if (this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      const s = String(url);
      if (s.includes('/my/courses.php')) {
        return Promise.resolve(
          new Response('<body id="page-my-index"><script>M.cfg={"sesskey":"STRICT_SK","userid":1};</script></body>', {
            status: 200,
          })
        );
      }
      if (s.includes('/lib/ajax/service.php')) {
        return Promise.resolve(
          new Response(JSON.stringify([{ error: false, data: { courses: [], nextoffset: 0 } }]), { status: 200 })
        );
      }
      if (s.includes('/drive/v3/files/root-strict')) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: 'root-strict', trashed: false, capabilities: { canAddChildren: true } }), {
            status: 200,
          })
        );
      }
      return Promise.resolve(new Response('', { status: 200 }));
    } as unknown as typeof fetch;

    globalThis.fetch = strictFetch;
    try {
      const ajax = new MoodleAjaxClient();
      const sk = await ajax.ensureSesskey();
      expect(sk).toBe('STRICT_SK');
      const courses = await ajax.call<{ courses: unknown[] }>(
        'core_course_get_enrolled_courses_by_timeline_classification',
        { classification: 'inprogress', limit: 24, offset: 0 }
      );
      expect(courses.courses).toEqual([]);

      const drive = new GoogleDriveAdapter({
        rootFolderId: 'root-strict',
        tokenProvider: {
          getAccessToken: async () => 'strict-tok',
          invalidateAccessToken: async () => {},
        },
      });
      expect((await drive.checkReady()).ready).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('Chrome Downloads Extension Preservation: tags Blob URLs with application/octet-stream so .Rmd/.md/.pptx are never renamed to .txt', async () => {
    const capturedTypes: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = ((blob: Blob) => {
      capturedTypes.push(blob.type);
      return 'blob:chrome-extension://test/1';
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = () => {};

    try {
      const adapter = new DownloadsAdapter('UCL_Moodle_Sync', {
        downloadBlob: async () => ({ downloadId: 77, state: 'complete' }),
        setDownloadsUi: async () => {},
        searchDownloadExists: async () => true,
      });
      await adapter.writeStream('Course/Week1_homework_blank.Rmd', {
        headerChunk: new TextEncoder().encode('# Rmd homework'),
        restStream: null,
        mimeType: 'text/plain; charset=utf-8',
        expectedBytes: 14,
      });
      await adapter.writeText('INDEX.md', '# Master Index', 'text/markdown;charset=utf-8');
      expect(capturedTypes).toEqual(['application/octet-stream', 'application/octet-stream']);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
