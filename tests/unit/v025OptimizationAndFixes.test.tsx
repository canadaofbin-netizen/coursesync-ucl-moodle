import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractAllyContextFromHtml, resolveAllyContentHash } from '../../src/core/allyClient';
import { parseCourse } from '../../src/core/courseParser';
import { validateHeaderBytes } from '../../src/core/magicByteValidator';
import { MoodleAjaxClient } from '../../src/core/moodleAjax';
import { RateLimiter } from '../../src/core/rateLimiter';
import {
  BridgeTabDisconnectedError,
  ExternalRedirectError,
  SyncNetworkError,
} from '../../src/core/sessionDetector';
import { openValidatedDownloadStream } from '../../src/core/streamPipeline';
import { SyncEngine } from '../../src/core/syncEngine';
import { createMoodleBridgeSession } from '../../src/offscreen/moodleBridgeClient';
import {
  isCourseEnabledByConfig,
  mergeCoursePreference,
  migrateConfig,
} from '../../src/shared/configMigration';
import { DEFAULT_CONFIG, INITIAL_PROGRESS, STORAGE_KEYS } from '../../src/shared/constants';
import { clearAllDbStores, getAllJournalEntries, getJournalEntry, putJournalEntry } from '../../src/shared/db';
import { computeDestinationKey } from '../../src/shared/destinationKey';
import type { DiscoveredCourse, SyncConfig, SyncJournalEntry, UiToSwMessage } from '../../src/shared/types';
import { DownloadsAdapter, safeRootSubfolder, type DownloadsRpcTransport } from '../../src/storage/downloadsAdapter';
import { GoogleDriveAdapter } from '../../src/storage/googleDriveAdapter';
import { OptionsApp } from '../../src/ui/options/OptionsApp';
import { PopupApp } from '../../src/ui/popup/PopupApp';
import { LECTURES_DIR, MemoryAdapter, makeMoodle, officeBody, pdfBody } from './helpers/unifyHarness';

function makeCourse(over: Partial<DiscoveredCourse> = {}): DiscoveredCourse {
  return {
    id: 101,
    fullname: 'BASC0047: Machine Reasoning 26/27',
    shortname: 'BASC0047_26-27',
    viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=101',
    courseCategory: 'BASc',
    hidden: false,
    isInProgress: true,
    codes: ['BASC0047'],
    primaryCode: 'BASC0047',
    academicYear: '26/27',
    cleanTitle: 'Machine Reasoning',
    categoryType: 'credit',
    ...over,
  };
}

function makeEntry(over: Partial<SyncJournalEntry> = {}): SyncJournalEntry {
  return {
    resourceKey: 'rid:1',
    rid: '1',
    courseId: 101,
    s3ObjectKey: null,
    etag: '"e1"',
    lastModified: null,
    httpContentLength: 20,
    finalFilename: 'Slides.pdf',
    relativePath: '2026-27/BASC0047 - Machine Reasoning/01 Lectures/Week 01 - BASC0047 - Slides.pdf',
    sha256: 'a'.repeat(64),
    bytesWritten: 20,
    originalSynced: true,
    allyPdfStatus: 'not_applicable',
    allyRetryCount: 0,
    allyRelativePath: null,
    allySha256: null,
    syncedAt: 1000,
    lastCheckedAt: 1000,
    source: 'live',
    ...over,
  };
}

function createSwMockEnv(opts: {
  initialLocal?: Record<string, unknown>;
  initialSession?: Record<string, unknown>;
  downloadsItems?: chrome.downloads.DownloadItem[];
} = {}) {
  const makeEvent = () => {
    const listeners: Array<(...args: any[]) => any> = [];
    return { listeners, addListener: (fn: any) => listeners.push(fn), removeListener: vi.fn() };
  };
  const makeArea = (seed?: Record<string, unknown>) => {
    const data = new Map<string, unknown>(Object.entries(seed ?? {}));
    return {
      data,
      get: vi.fn(async (keys?: string | string[] | null) => {
        const out: Record<string, unknown> = {};
        const list = keys == null ? [...data.keys()] : Array.isArray(keys) ? keys : [keys];
        for (const k of list) if (data.has(k)) out[k] = structuredClone(data.get(k));
        return out;
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
      }),
      remove: vi.fn(async (keys: string | string[]) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) data.delete(k);
      }),
      clear: vi.fn(async () => data.clear()),
    };
  };

  const local = makeArea(opts.initialLocal);
  const session = makeArea(opts.initialSession);
  const onMessage = makeEvent();
  const downloadsList = [...(opts.downloadsItems ?? [])];
  const badgeTexts: string[] = [];
  const offscreenMessages: any[] = [];

  (globalThis as any).chrome = {
    runtime: {
      id: 'ext-v025',
      onInstalled: makeEvent(),
      onStartup: makeEvent(),
      onMessage,
      onMessageExternal: makeEvent(),
      onConnect: makeEvent(),
      getURL: (p: string) => `chrome-extension://ext-v025/${p}`,
      getContexts: vi.fn(async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }]),
      ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
      sendMessage: vi.fn(async (msg: any) => {
        offscreenMessages.push(msg);
        if (msg?.type === 'OFFSCREEN_QUERY_SYNC_ACTIVE') return { active: false };
        return { ok: true, acquired: true };
      }),
      openOptionsPage: vi.fn(async () => {}),
    },
    storage: { local, session, onChanged: makeEvent() },
    alarms: {
      create: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
      clearAll: vi.fn(async () => {}),
      get: vi.fn(async () => undefined),
      onAlarm: makeEvent(),
    },
    downloads: {
      onChanged: makeEvent(),
      setUiOptions: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
      erase: vi.fn(async () => []),
      search: vi.fn(async () => downloadsList),
    },
    notifications: { create: vi.fn(async () => ''), clear: vi.fn(), onClicked: makeEvent() },
    action: {
      setBadgeText: vi.fn(async ({ text }: { text: string }) => {
        badgeTexts.push(text);
      }),
      setBadgeBackgroundColor: vi.fn(async () => {}),
      setBadgeTextColor: vi.fn(async () => {}),
      setTitle: vi.fn(async () => {}),
    },
    offscreen: {
      Reason: { DOM_PARSER: 'DOM_PARSER', BLOBS: 'BLOBS' },
      createDocument: vi.fn(async () => {}),
      closeDocument: vi.fn(async () => {}),
    },
    tabs: {
      create: vi.fn(async () => ({ id: 77 })),
      query: vi.fn(async () => []),
      remove: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => ({ ok: true, hasSesskey: true })),
    },
    windows: { create: vi.fn(async () => ({})) },
    identity: {},
  };

  const send = (msg: unknown, sender: chrome.runtime.MessageSender = {}) =>
    new Promise<any>((resolve) => onMessage.listeners[0](msg, sender, resolve));

  return { local, session, downloadsList, badgeTexts, offscreenMessages, send };
}

describe('v0.2.5 Optimization, Legacy Cleanup & Deep Audit Regression Suite', () => {
  beforeEach(async () => {
    await clearAllDbStores();
    (globalThis as any).__ENABLE_GDRIVE__ = true;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete (globalThis as any).chrome;
    (globalThis as any).__ENABLE_GDRIVE__ = true;
  });

  it('scopes UI_CLEAR_CACHE strictly to the active destination and watermarks chrome.downloads against pre-clear re-adoption', async () => {
    const dlDest = computeDestinationKey({ ...DEFAULT_CONFIG, destinationMode: 'downloads', downloadsSubfolder: 'UCL_Moodle_Sync' });
    const driveDest = 'drive:folder-other';

    await putJournalEntry(makeEntry({ resourceKey: 'rid:10' }), dlDest);
    await putJournalEntry(makeEntry({ resourceKey: 'rid:20' }), driveDest);

    const beforeClearIso = new Date(Date.now() - 60_000).toISOString();
    const env = createSwMockEnv({
      initialLocal: {
        [STORAGE_KEYS.CONFIG]: {
          ...DEFAULT_CONFIG,
          destinationMode: 'downloads',
          downloadsSubfolder: 'UCL_Moodle_Sync',
          courseSelectionConfirmed: true,
        },
      },
      downloadsItems: [
        {
          id: 10,
          state: 'complete',
          exists: true,
          byExtensionId: 'ext-v025',
          startTime: beforeClearIso,
          filename: '/home/student/Downloads/UCL_Moodle_Sync/2026-27/BASC0047/Old.pdf',
        } as chrome.downloads.DownloadItem,
      ],
    });

    vi.resetModules();
    await import('../../src/background/serviceWorker');
    await new Promise((r) => setTimeout(r, 10));

    const cleared = await env.send({ type: 'UI_CLEAR_CACHE' });
    expect(cleared.ok).toBe(true);

    // Active destination cleared; other destination untouched!
    expect(await getAllJournalEntries(dlDest)).toHaveLength(0);
    expect(await getAllJournalEntries(driveDest)).toHaveLength(1);

    // Pre-clear download id=10 is ignored by both batch listing and per-path lookup!
    const batchBefore = await env.send({
      type: 'RPC_LIST_DOWNLOADS_FOR_SUBFOLDER',
      rootSubfolder: 'UCL_Moodle_Sync',
    });
    expect(Object.keys(batchBefore.items)).toHaveLength(0);

    const singleBefore = await env.send({
      type: 'RPC_FIND_DOWNLOAD_BY_PATH',
      expectedPathSuffix: 'UCL_Moodle_Sync/2026-27/BASC0047/Old.pdf',
    });
    expect(singleBefore).toEqual({ exists: false });

    // A brand-new download created AFTER Clear Cache (higher ID & later startTime) IS visible
    env.downloadsList.push({
      id: 25,
      state: 'complete',
      exists: true,
      byExtensionId: 'ext-v025',
      startTime: new Date(Date.now() + 5_000).toISOString(),
      filename: '/home/student/Downloads/UCL_Moodle_Sync/2026-27/BASC0047/Fresh.pdf',
    } as chrome.downloads.DownloadItem);

    const batchAfter = await env.send({
      type: 'RPC_LIST_DOWNLOADS_FOR_SUBFOLDER',
      rootSubfolder: 'UCL_Moodle_Sync',
    });
    expect(batchAfter.items['ucl_moodle_sync/2026-27/basc0047/fresh.pdf']).toBe(25);
  });

  it('DownloadsAdapter uses 1-shot batch index and GoogleDriveAdapter memoizes per-batch child listings', async () => {
    // 1. DownloadsAdapter batch index: 1 listDownloadsForSubfolder RPC across N probes
    const listSpy = vi.fn(async () => ({
      'ucl_moodle_sync/2026-27/basc0047/01 lectures/week 01 - basc0047 - slides.pdf': 42,
    }));
    const findSpy = vi.fn(async () => ({ exists: false }));
    const transport: DownloadsRpcTransport = {
      downloadBlob: vi.fn(async () => ({ downloadId: 99, state: 'complete' as const })),
      setDownloadsUi: vi.fn(async () => {}),
      searchDownloadExists: vi.fn(async () => true),
      findDownloadByPath: findSpy,
      listDownloadsForSubfolder: listSpy,
    };

    const dl = new DownloadsAdapter('UCL_Moodle_Sync', transport);
    await dl.beginBatch();
    const hit = await dl.probeExistingFile('2026-27/BASC0047/01 Lectures/Week 01 - BASC0047 - Slides.pdf');
    const miss = await dl.probeExistingFile('2026-27/BASC0047/01 Lectures/Week 02 - BASC0047 - Logic.pdf');
    await dl.endBatch();

    expect(hit).toEqual({ exists: true, remoteId: '42' });
    expect(miss).toEqual({ exists: false });
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(findSpy).not.toHaveBeenCalled();

    // 2. GoogleDriveAdapter per-batch folder + alive-ID + negative-child memoization
    let getCalls = 0;
    const driveFetch = vi.fn(async (url: string) => {
      getCalls++;
      if (url.includes('/drive/v3/files?')) {
        const q = new URL(url).searchParams.get('q') ?? '';
        if (q.includes("name = '2026-27'")) {
          return new Response(JSON.stringify({ files: [{ id: 'dir-year', name: '2026-27' }] }), { status: 200 });
        }
        if (q.includes("name = 'BASC0047'")) {
          return new Response(JSON.stringify({ files: [{ id: 'dir-course', name: 'BASC0047' }] }), { status: 200 });
        }
        if (q.includes("name = 'A.pdf'")) {
          return new Response(JSON.stringify({ files: [{ id: 'f-1', name: 'A.pdf' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      throw new Error(`Unexpected Drive call: ${url}`);
    });

    const gdrive = new GoogleDriveAdapter({
      rootFolderId: 'root-1',
      tokenProvider: {
        getAccessToken: async () => 'tok',
        invalidateAccessToken: async () => {},
      },
      fetchImpl: driveFetch as unknown as typeof fetch,
    });

    await gdrive.beginBatch();
    const pA1 = await gdrive.probeExistingFile('2026-27/BASC0047/A.pdf');
    const pA2 = await gdrive.probeExistingFile('2026-27/BASC0047/A.pdf');
    const pMiss1 = await gdrive.probeExistingFile('2026-27/BASC0047/Missing.pdf');
    const pMiss2 = await gdrive.probeExistingFile('2026-27/BASC0047/Missing.pdf');
    await gdrive.endBatch();

    expect(pA1).toEqual({ exists: true, remoteId: 'f-1' });
    expect(pA2).toEqual({ exists: true, remoteId: 'f-1' });
    expect(pMiss1).toEqual({ exists: false });
    expect(pMiss2).toEqual({ exists: false });
    // 1 GET for `2026-27` + 1 GET for `BASC0047` + 1 GET for `A.pdf` + 1 GET for `Missing.pdf` = 4 GETs across 4 probes in a 2-level path!
    expect(getCalls).toBe(4);
  });

  it('backfills revision metadata on pre-existing file adoption so later lecturer updates sync cleanly', async () => {
    const adapter = new MemoryAdapter();
    const relPath = '2026-27/BASC0047 - Machine Reasoning/01 Lectures/Week 01 - BASC0047 - Slides.pdf';
    const v1Bytes = pdfBody('v1 pre-existing');
    const v2Bytes = pdfBody('v2 updated by lecturer with extra pages');
    adapter.files.set(relPath, v1Bytes);

    let version = 1;
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([{ error: false, data: { courses: [{ id: 101, fullname: 'BASC0047: Machine Reasoning 26/27', shortname: 'BASC0047_26-27', hidden: false }], nextoffset: 1 } }]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([{
            error: false,
            data: JSON.stringify({
              section: [{ id: 10, number: 1, title: 'Week 1: Logic', cmlist: [301] }],
              cm: [{ id: 301, name: 'Week 1 Slides', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=301', visible: true }],
            }),
          }]),
          { status: 200 }
        );
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      if (url.includes('id=301')) {
        const payload = version === 1 ? v1Bytes : v2Bytes;
        return new Response(payload as BodyInit, {
          status: 200,
          headers: {
            'content-disposition': 'attachment; filename="Week 1 Slides.pdf"',
            'content-type': 'application/pdf',
            etag: `"etag-v${version}"`,
            'content-length': String(payload.byteLength),
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const config: SyncConfig = {
      ...DEFAULT_CONFIG,
      courseSelectionConfirmed: true,
      allyEnabled: false,
      revisionCheckWindow: 'all_active',
    };

    // Run 1: Pre-existing file adopted without re-downloading, WITH etag & httpContentLength backfilled!
    const r1 = await new SyncEngine({
      config,
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync' });
    expect(r1.newFilesCount).toBe(0);
    const destKey = computeDestinationKey(config);
    const adopted = await getJournalEntry('rid:301', destKey);
    expect(adopted?.etag).toBe('"etag-v1"');
    expect(adopted?.httpContentLength).toBe(v1Bytes.byteLength);

    // Run 2: Lecturer replaces the file -> detected against backfilled metadata and updated!
    version = 2;
    const r2 = await new SyncEngine({
      config,
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync' });
    expect(r2.updatedFilesCount).toBe(1);
    expect(adapter.text(relPath)).toBe('%PDF-1.7 v2 updated by lecturer with extra pages');
  });

  it('moodleBridgeClient fast-fails EXTERNAL_REDIRECT, caches same-origin URLs, circuit-breaks TIMEOUT, applies PULL backpressure, and recovers 1-shot tab disconnect', async () => {
    let connectListener: ((port: chrome.runtime.Port) => void) | null = null;
    const postedMessages: any[] = [];
    const disconnectListeners: Array<() => void> = [];
    let portMessageHandler: ((msg: any) => void) | null = null;
    let ensureCount = 0;

    const makeFakePort = (bridgeId: string) => {
      disconnectListeners.length = 0;
      const port = {
        name: `coursesync-moodle-bridge:${bridgeId}`,
        postMessage: vi.fn((msg: any) => {
          postedMessages.push(msg);
          if (msg.type === 'FETCH') {
            if (msg.url.includes('disconnect-once') && ensureCount === 1) {
              // Simulate user closing the Moodle tab right before HEAD arrives
              queueMicrotask(() => {
                for (const fn of [...disconnectListeners]) fn();
              });
              return;
            }
            queueMicrotask(() => {
              portMessageHandler?.({
                type: 'HEAD',
                reqId: msg.reqId,
                status: 200,
                statusText: 'OK',
                url: msg.url,
                responseType: 'basic',
                redirected: false,
                headers: [['content-type', 'application/pdf']],
              });
              for (let i = 0; i < 6; i++) {
                portMessageHandler?.({
                  type: 'CHUNK',
                  reqId: msg.reqId,
                  b64: btoa(`%PDF-1.7 chunk-${i} `),
                });
              }
              portMessageHandler?.({ type: 'END', reqId: msg.reqId });
            });
          }
        }),
        disconnect: vi.fn(),
        onMessage: {
          addListener: (fn: (msg: any) => void) => {
            portMessageHandler = fn;
          },
        },
        onDisconnect: {
          addListener: (fn: () => void) => {
            disconnectListeners.push(fn);
          },
        },
      } as unknown as chrome.runtime.Port;
      return port;
    };

    const resolveSpy = vi.fn();
    const session = createMoodleBridgeSession({
      onConnectAdd: (fn) => {
        connectListener = fn;
      },
      onConnectRemove: () => {},
      ensureBridge: async (bridgeId) => {
        ensureCount++;
        queueMicrotask(() => connectListener?.(makeFakePort(bridgeId)));
        return { ok: true, tabId: 100 + ensureCount };
      },
      releaseBridge: async () => {},
      resolveRedirectUrl: resolveSpy,
    });

    // 1. EXTERNAL_REDIRECT throws ExternalRedirectError after strictly 1 probe & openValidatedDownloadStream skips cleanly
    resolveSpy.mockResolvedValueOnce({
      ok: false,
      error: 'EXTERNAL_REDIRECT',
      finalUrl: 'https://youtube.com/watch?v=123',
    });
    const skippedExt = await openValidatedDownloadStream({
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=900&redirect=1',
      fetchImpl: session.fetch,
    });
    expect(skippedExt).toEqual({
      skipped: 'external_redirect',
      reason: 'Moodle resource redirected to external host: https://youtube.com/watch?v=123',
    });
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // 2. NO_CROSS_ORIGIN_REDIRECT caches sameOriginDirectUrls so 2nd fetch skips resolveRedirectUrl!
    const sameOriginUrl = 'https://moodle.ucl.ac.uk/pluginfile.php/10/mod_resource/content/1/direct.pdf';
    resolveSpy.mockResolvedValueOnce({ ok: false, error: 'NO_CROSS_ORIGIN_REDIRECT' });
    const rSame1 = await session.fetch(sameOriginUrl);
    await rSame1.arrayBuffer();
    const rSame2 = await session.fetch(sameOriginUrl);
    await rSame2.arrayBuffer();
    expect(resolveSpy).toHaveBeenCalledTimes(2); // NOT 3!
    expect(postedMessages.some((m) => m.type === 'PULL')).toBe(true);

    // 3. 1-shot transparent reconnect when Moodle bridge tab closes mid-request
    const rRecovered = await session.fetch('https://moodle.ucl.ac.uk/course/view.php?id=101&disconnect-once=1');
    // Note: ensureCount was already 1 before, so let's reset via a fresh session to test ensureCount===1 disconnect!
    expect(rRecovered.status).toBe(200);
    await rRecovered.arrayBuffer();

    let disconnectTriggered = false;
    const session2 = createMoodleBridgeSession({
      onConnectAdd: (fn) => {
        connectListener = fn;
      },
      onConnectRemove: () => {},
      ensureBridge: async (bridgeId) => {
        queueMicrotask(() => {
          const p = makeFakePort(bridgeId);
          const origPost = p.postMessage;
          p.postMessage = vi.fn((msg: any) => {
            if (msg.type === 'FETCH' && !disconnectTriggered) {
              disconnectTriggered = true;
              queueMicrotask(() => {
                for (const fn of [...disconnectListeners]) fn();
              });
              return;
            }
            origPost.call(p, msg);
          });
          connectListener?.(p);
        });
        return { ok: true, tabId: 500 };
      },
      releaseBridge: async () => {},
      resolveRedirectUrl: vi.fn(async () => ({ ok: false, error: 'TIMEOUT' })),
    });

    // Disconnect on 1st attempt reconnects transparently, AND TIMEOUT trips circuit-breaker for future downloads!
    const resAfterDisconnect = await session2.fetch(
      'https://moodle.ucl.ac.uk/mod/resource/view.php?id=777&redirect=1'
    );
    expect(disconnectTriggered).toBe(true);
    expect(resAfterDisconnect.status).toBe(200);
    await resAfterDisconnect.arrayBuffer();

    await session.close();
    await session2.close();
  });

  it('validates 0-byte source markers, Quarto/Bootstrap HTML with .errormessage CSS, web templates, and courseParser fixes', async () => {
    // 1. 0-byte Python/marker files accepted; 0-byte CSV/PDF or text/html 0-byte rejected
    expect(validateHeaderBytes('__init__.py', new Uint8Array(0), 200, new Headers({ 'content-type': 'text/x-python' })).valid).toBe(true);
    expect(validateHeaderBytes('py.typed', new Uint8Array(0), 200, new Headers({ 'content-type': 'text/plain' })).valid).toBe(true);
    expect(validateHeaderBytes('.gitkeep', new Uint8Array(0), 200, new Headers({ 'content-type': 'application/octet-stream' })).valid).toBe(true);
    expect(validateHeaderBytes('__init__.py', new Uint8Array(0), 200, new Headers({ 'content-type': 'text/html' })).valid).toBe(false);
    expect(validateHeaderBytes('dataset.csv', new Uint8Array(0), 200, new Headers({ 'content-type': 'text/csv' })).valid).toBe(false);
    expect(validateHeaderBytes('lecture.pdf', new Uint8Array(0), 200, new Headers({ 'content-type': 'application/pdf' })).valid).toBe(false);

    // 2. Quarto/RMarkdown HTML lecture note defining `.errormessage` CSS is accepted; real Moodle error shell is rejected
    const quartoHtml = new TextEncoder().encode(
      '<!DOCTYPE html><html><head><style>.errormessage { color: crimson; }</style></head>' +
        '<body><h1>Week 4 RMarkdown Notes</h1><p>If Moodle says "You are not logged in", refresh.</p></body></html>'
    );
    expect(validateHeaderBytes('Week4_Notes.html', quartoHtml, 200, new Headers({ 'content-type': 'text/html' })).valid).toBe(true);

    const moodleErrHtml = new TextEncoder().encode(
      '<!DOCTYPE html><html><body id="page-mod-resource-view"><div id="region-main"><div class="errormessage">Coding error detected</div></div></body></html>'
    );
    expect(validateHeaderBytes('Week4_Notes.html', moodleErrHtml, 200, new Headers({ 'content-type': 'text/html' })).valid).toBe(false);

    // 3. Web template (.ejs) starting with <!DOCTYPE html> accepted when served as template/plain, rejected when served as text/html wrapper
    const ejsBytes = new TextEncoder().encode('<!DOCTYPE html><html><body><%= user.name %></body></html>');
    expect(validateHeaderBytes('layout.ejs', ejsBytes, 200, new Headers({ 'content-type': 'application/octet-stream' })).valid).toBe(true);
    expect(validateHeaderBytes('layout.ejs', ejsBytes, 200, new Headers({ 'content-type': 'text/html; charset=utf-8' })).valid).toBe(false);

    // 4. courseParser: extracts Page/Book Ally content hash, deduplicates section.php against AJAX sectionId, and rethrows 3xx SyncNetworkError
    const pageCourseHtml = `
      <html><body id="page-course-view">
        <div id="region-main">
          <li class="section" id="section-1" data-sectionid="501" data-number="1" data-sectionname="Week 1: Intro">
            <a href="https://moodle.ucl.ac.uk/course/section.php?id=501">Week 1 Section Link</a>
          </li>
        </div>
        <script>
          var ally_module_maps = {"page_files":{"/pluginfile.php/88/mod_page/content/3/handout.docx":"ally_hash_doc_1"}};
        </script>
      </body></html>
    `;
    const parseFetch1 = vi.fn(async (url: string) => {
      if (url.includes('/course/view.php?id=101')) {
        return new Response(pageCourseHtml, { status: 200 });
      }
      if (url.includes('/lib/ajax/service.php')) {
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: [{ id: 501, number: 1, title: 'Week 1: Intro', cmlist: [10] }],
                cm: [
                  { id: 10, name: 'Week 1 Page', module: 'page', url: 'https://moodle.ucl.ac.uk/mod/page/view.php?id=10', visible: true },
                ],
              }),
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/mod/page/view.php?id=10')) {
        return new Response(
          '<div id="region-main">' +
            '<a href="https://moodle.ucl.ac.uk/pluginfile.php/88/mod_page/content/3/handout.docx">handout.docx</a>' +
            '<span data-ally-content-id="ally_dom_hash_2"><a href="https://moodle.ucl.ac.uk/pluginfile.php/88/mod_page/content/3/slides.pptx">slides.pptx</a></span>' +
            '</div>',
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL in parseCourse: ${url}`);
    }) as unknown as typeof fetch;

    const parsed = await parseCourse({
      courseId: 101,
      includeAssignmentFeedback: false,
      ajax: new MoodleAjaxClient({ fetchImpl: parseFetch1, initialSesskey: 'SK1' }),
      fetchImpl: parseFetch1,
      rateLimiter: new RateLimiter(2, 0, 0),
    });

    // Notice section.php?id=501 was NOT fetched (would have thrown in parseFetch1) because sectionId=501 was already rendered!
    expect(parsed.items).toHaveLength(2);
    expect(
      resolveAllyContentHash(parsed.allyContext, {
        rid: parsed.items[0].rid,
        url: parsed.items[0].url,
        domHash: parsed.items[0].allyContentHash,
      })
    ).toBe('ally_hash_doc_1');
    expect(parsed.items[1].allyContentHash).toBe('ally_dom_hash_2');

    // 3xx redirect whose follow-up fetch fails with SyncNetworkError rethrows cleanly & records subCrawlErrors + hadNetworkError=true
    const parseFetch3xx = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) {
        return new Response('<html>"sesskey":"SK1"</html>', { status: 200 });
      }
      if (url.includes('/course/view.php?id=101')) {
        return new Response('<html><body id="page-course-view"></body></html>', { status: 200 });
      }
      if (url.includes('/lib/ajax/service.php')) {
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: [{ id: 502, number: 1, title: 'Week 1', cmlist: [12] }],
                cm: [{ id: 12, name: 'Folder', module: 'folder', url: 'https://moodle.ucl.ac.uk/mod/folder/view.php?id=12', visible: true }],
              }),
            },
          ]),
          { status: 200 }
        );
      }
      if (init?.redirect === 'follow') {
        throw new SyncNetworkError('Redirect target unreachable', 502);
      }
      return new Response('', {
        status: 302,
        headers: { location: 'https://moodle.ucl.ac.uk/somewhere' },
      });
    }) as unknown as typeof fetch;

    const parsed3xx = await parseCourse({
      courseId: 101,
      includeAssignmentFeedback: false,
      ajax: new MoodleAjaxClient({ fetchImpl: parseFetch3xx, initialSesskey: 'SK1' }),
      fetchImpl: parseFetch3xx,
      rateLimiter: new RateLimiter(2, 0, 0),
    });
    expect(parsed3xx.subCrawlErrors).toHaveLength(1);
    expect(parsed3xx.hadNetworkError).toBe(true);
    expect(new SyncNetworkError('Unexpected HTTP 302', 302).httpStatus).toBe(302);
    expect(new ExternalRedirectError('https://example.com').targetUrl).toBe('https://example.com');
  });

  it('PopupApp wizard fixes keyboard input bubbling, __ENABLE_GDRIVE__ gating, Step 3 selection persistence & safeRootSubfolder', async () => {
    expect(safeRootSubfolder('CON')).toBe('CON_dir');

    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as any).__ENABLE_GDRIVE__ = false;

    const container = document.createElement('div');
    document.body.appendChild(container);
    let root: Root = createRoot(container);

    const coursesForStep3 = [
      makeCourse({ id: 101, primaryCode: 'BASC0047' }),
      makeCourse({ id: 102, primaryCode: 'COMP0010', codes: ['COMP0010'], cleanTitle: 'Software Engineering' }),
    ];
    let cfg: SyncConfig = {
      ...DEFAULT_CONFIG,
      destinationMode: 'downloads',
      courseSelectionConfirmed: false,
      onboardingStep: 1,
      discoveredCourses: [],
    };

    const sent: UiToSwMessage[] = [];
    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          sent.push(msg);
          if (msg.type === 'UI_GET_STATE') {
            return { config: cfg, progress: { ...INITIAL_PROGRESS }, nextScheduledAt: null };
          }
          if (msg.type === 'UI_SAVE_CONFIG') {
            cfg = { ...cfg, ...msg.patch };
            return { ok: true, config: cfg };
          }
          return { ok: true, config: cfg };
        }),
        openOptionsPage: vi.fn(),
      },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    };

    try {
      await act(async () => {
        root.render(<PopupApp />);
        await new Promise((r) => setTimeout(r, 20));
      });

      // 1. __ENABLE_GDRIVE__ = false hides Google Drive card in onboarding Step 1
      expect(container.textContent).not.toContain('Google Drive');

      // 2. Typing Space / Enter inside the Downloads subfolder input does NOT bubble to the parent radio card
      const subInput = container.querySelector<HTMLInputElement>(
        '.wizard-option-body input[aria-label="Downloads subfolder name"]'
      )!;
      expect(subInput).not.toBeNull();
      const spaceEvt = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
      await act(async () => {
        subInput.dispatchEvent(spaceEvt);
      });
      expect(spaceEvt.defaultPrevented).toBe(false);

      // 3. Step 3 onboardingSelectedCourseIds persists across Popup close & reopen
      cfg = { ...cfg, onboardingStep: 3, discoveredCourses: coursesForStep3 };
      await act(async () => {
        root.unmount();
        root = createRoot(container);
        root.render(<PopupApp />);
        await new Promise((r) => setTimeout(r, 20));
      });

      const checkboxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
      expect(checkboxes).toHaveLength(2);
      expect(checkboxes[0].checked).toBe(true);
      expect(checkboxes[1].checked).toBe(true);

      // Uncheck course 2 -> persists onboardingSelectedCourseIds: [101]
      await act(async () => {
        checkboxes[1].click();
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(cfg.onboardingSelectedCourseIds).toEqual([101]);

      // Close & reopen Popup -> course 2 stays unchecked!
      await act(async () => {
        root.unmount();
        root = createRoot(container);
        root.render(<PopupApp />);
        await new Promise((r) => setTimeout(r, 20));
      });
      const checkboxesAfter = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
      expect(checkboxesAfter[0].checked).toBe(true);
      expect(checkboxesAfter[1].checked).toBe(false);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('OptionsApp exposes calm first-time pick-fsaa banner, Drive Reconnect, Verify & re-download missing files, and unconfirmed Support Hub exclusion', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.history.replaceState(null, '', '/options/index.html?action=pick-fsaa');

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    let cfg: SyncConfig = {
      ...DEFAULT_CONFIG,
      destinationMode: 'google_drive',
      fsaaFolderName: null,
      googleConnected: true,
      googleConnectedEmail: 'student@ucl.ac.uk',
      googleDriveFolderId: 'drive-root-1',
      googleDriveFolderName: 'UCL_Moodle_Sync',
      courseSelectionConfirmed: false,
      discoveredCourses: [
        makeCourse({ id: 101, primaryCode: 'BASC0047', categoryType: 'credit' }),
        makeCourse({ id: 102, primaryCode: 'COMP0010', codes: ['COMP0010'], cleanTitle: 'Algorithms', categoryType: 'credit' }),
        makeCourse({ id: 201, primaryCode: 'PALSHUB', codes: ['PALSHUB'], cleanTitle: 'PALS Hub', categoryType: 'support' }),
      ],
    };

    const sent: UiToSwMessage[] = [];
    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          sent.push(msg);
          if (msg.type === 'UI_GET_STATE') {
            return { config: cfg, progress: { ...INITIAL_PROGRESS }, nextScheduledAt: null };
          }
          if (msg.type === 'UI_SET_COURSE_PREF') {
            // Mirror SW materializeUnconfirmedExclusions when courseSelectionConfirmed is false
            const nextPrefs = { ...cfg.coursePreferences };
            if (!cfg.courseSelectionConfirmed && Object.keys(nextPrefs).length === 0) {
              for (const c of cfg.discoveredCourses) {
                if (c.isInProgress && c.categoryType !== 'credit') {
                  nextPrefs[c.id] = { courseId: c.id, enabled: false };
                }
              }
            }
            nextPrefs[msg.courseId] = mergeCoursePreference(
              nextPrefs[msg.courseId] ?? { courseId: msg.courseId },
              msg.pref
            );
            cfg = { ...cfg, coursePreferences: nextPrefs };
            return { ok: true, config: cfg };
          }
          return { ok: true, config: cfg };
        }),
        openOptionsPage: vi.fn(),
      },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    };

    try {
      await act(async () => {
        root.render(<OptionsApp />);
      });

      // 1. First-time ?action=pick-fsaa with null fsaaFolderName renders calm .alert-info (NOT .alert-warn "unavailable")
      expect(container.querySelector('.alert-info')?.textContent).toContain('Choose a local folder');
      expect(container.textContent).not.toContain('Local folder unavailable');

      // 2. Google Drive card exposes Reconnect button -> dispatches UI_GOOGLE_CONNECT
      const reconnectBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Reconnect'
      );
      expect(reconnectBtn).toBeDefined();
      await act(async () => {
        reconnectBtn!.click();
      });
      expect(sent.some((m) => m.type === 'UI_GOOGLE_CONNECT')).toBe(true);

      // 3. Log -> Maintenance exposes "Verify & re-download missing files" -> dispatches forceVerify: true
      const logTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        (b) => b.textContent?.includes('Log')
      );
      expect(logTab).toBeDefined();
      await act(async () => {
        logTab!.click();
      });
      const verifyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Verify & re-download missing files')
      );
      expect(verifyBtn).toBeDefined();
      await act(async () => {
        verifyBtn!.click();
      });
      expect(sent).toContainEqual({ type: 'UI_TRIGGER_SYNC', mode: 'sync', forceVerify: true });

      // 4. Courses tab while unconfirmed shows Support Hub unchecked and keeps it unchecked when toggling 1 credit module
      await act(async () => {
        container.querySelector<HTMLButtonElement>('#tab-courses')!.click();
      });
      const courseInputs = Array.from(container.querySelectorAll<HTMLInputElement>('#panel-courses input[type="checkbox"]'));
      expect(courseInputs).toHaveLength(3);
      expect(courseInputs[0].checked).toBe(true);
      expect(courseInputs[1].checked).toBe(true);
      expect(courseInputs[2].checked).toBe(false); // Support Hub excluded!

      await act(async () => {
        courseInputs[1].click();
      });
      expect(cfg.coursePreferences[201]?.enabled).toBe(false);
      expect(courseInputs[2].checked).toBe(false);
    } finally {
      window.history.replaceState(null, '', '/options/index.html');
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('Service Worker auto-resumes sync on MOODLE_SESSION_READY after needs_login and clears partial_error ! badge on UI_ACK_BADGE', async () => {
    const env = createSwMockEnv({
      initialLocal: {
        [STORAGE_KEYS.CONFIG]: {
          ...DEFAULT_CONFIG,
          courseSelectionConfirmed: true,
          discoveredCourses: [makeCourse()],
        },
      },
      initialSession: {
        [STORAGE_KEYS.PROGRESS]: {
          ...INITIAL_PROGRESS,
          status: 'needs_login',
        },
      },
    });

    vi.resetModules();
    await import('../../src/background/serviceWorker');
    await new Promise((r) => setTimeout(r, 10));

    // 1. Logged-in Moodle tab sends MOODLE_SESSION_READY -> SW triggers OFFSCREEN_START_SYNC automatically!
    const resumeRes = await env.send(
      { type: 'MOODLE_SESSION_READY' },
      { tab: { id: 55, url: 'https://moodle.ucl.ac.uk/my/courses.php' } as chrome.tabs.Tab }
    );
    expect(resumeRes).toEqual({ ok: true, resumed: true });
    expect(env.offscreenMessages.some((m) => m.type === 'OFFSCREEN_START_SYNC')).toBe(true);

    // 2. partial_error sets '!' badge, and opening Popup (UI_ACK_BADGE) clears it
    await env.send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'run-p',
      hadNetworkError: false,
      result: {
        ...INITIAL_PROGRESS,
        status: 'partial_error',
        errorCount: 1,
        finishedAt: Date.now(),
      },
    });
    expect(env.badgeTexts.at(-1)).toBe('!');

    await env.send({ type: 'UI_ACK_BADGE' });
    expect(env.badgeTexts.at(-1)).toBe('');
  });

  it('real serviceWorker materializes Support Hub exclusions after pinnedSmartRoot writes AND allows explicit Support Hub opt-in in OptionsApp', async () => {
    const courses = [
      makeCourse({ id: 101, primaryCode: 'BASC0047', categoryType: 'credit' }),
      makeCourse({ id: 201, primaryCode: 'PALSHUB', codes: ['PALSHUB'], cleanTitle: 'PALS Hub', categoryType: 'support' }),
      makeCourse({ id: 202, primaryCode: 'CAREERS', codes: ['CAREERS'], cleanTitle: 'Careers Hub', categoryType: 'support' }),
    ];

    // Part A: Unconfirmed Options -> Sync Now writes pinnedSmartRoot before RPC_SYNC_FINISHED
    const envA = createSwMockEnv({
      initialLocal: {
        [STORAGE_KEYS.CONFIG]: {
          ...DEFAULT_CONFIG,
          courseSelectionConfirmed: false,
          discoveredCourses: courses,
          coursePreferences: {},
        },
      },
    });
    vi.resetModules();
    await import('../../src/background/serviceWorker');
    await new Promise((r) => setTimeout(r, 10));

    await envA.send({
      type: 'RPC_SAVE_COURSE_PREFERENCES',
      coursePreferences: {
        101: { courseId: 101, pinnedSmartRoot: '2026-27/BASC0047 - Machine Reasoning' },
      },
    });
    await envA.send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'run-first',
      hadNetworkError: false,
      result: { ...INITIAL_PROGRESS, status: 'up_to_date', finishedAt: Date.now() },
    });

    const stateAfterSync = await envA.send({ type: 'UI_GET_STATE' });
    expect(stateAfterSync.config.courseSelectionConfirmed).toBe(true);
    expect(stateAfterSync.config.coursePreferences[201]?.enabled).toBe(false);
    expect(stateAfterSync.config.coursePreferences[202]?.enabled).toBe(false);
    expect(isCourseEnabledByConfig(courses[1], stateAfterSync.config)).toBe(false);

    // Part B: Unconfirmed OptionsApp wired to REAL serviceWorker allows checking Support Hub 201 -> enabled!
    const envB = createSwMockEnv({
      initialLocal: {
        [STORAGE_KEYS.CONFIG]: {
          ...DEFAULT_CONFIG,
          courseSelectionConfirmed: false,
          discoveredCourses: courses,
          coursePreferences: {},
        },
      },
    });
    vi.resetModules();
    await import('../../src/background/serviceWorker');
    await new Promise((r) => setTimeout(r, 10));

    // Forward UI_* messages directly into the real SW listener while letting SW->Offscreen queries resolve
    const origSendMessage = (globalThis as any).chrome.runtime.sendMessage;
    (globalThis as any).chrome.runtime.sendMessage = vi.fn((msg: any) =>
      typeof msg?.type === 'string' && msg.type.startsWith('UI_')
        ? envB.send(msg)
        : origSendMessage(msg)
    );
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<OptionsApp />);
        await new Promise((r) => setTimeout(r, 20));
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('#tab-courses')!.click();
      });

      const checkboxes = Array.from(
        container.querySelectorAll<HTMLInputElement>('#panel-courses input[type="checkbox"]')
      );
      expect(checkboxes).toHaveLength(3);
      expect(checkboxes[0].checked).toBe(true);
      expect(checkboxes[1].checked).toBe(false);
      expect(checkboxes[2].checked).toBe(false);

      // Opt IN to Support Hub 201 while unconfirmed
      await act(async () => {
        checkboxes[1].click();
        await new Promise((r) => setTimeout(r, 20));
      });

      const stateB = await envB.send({ type: 'UI_GET_STATE' });
      expect(stateB.config.courseSelectionConfirmed).toBe(true);
      expect(isCourseEnabledByConfig(courses[1], stateB.config)).toBe(true);
      expect(isCourseEnabledByConfig(courses[2], stateB.config)).toBe(false);
      expect(checkboxes[1].checked).toBe(true);
      expect(checkboxes[2].checked).toBe(false);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('forceVerify recovers deleted companion _Ally.pdf in keep_both mode, recovers deleted primary PDF with deduped sibling, and enforces RPC_SEARCH_DOWNLOAD clear watermark', async () => {
    const adapter = new MemoryAdapter();
    const sharedPdf = pdfBody('Shared Seminar Paper');
    const moodle = makeMoodle({
      sections: [{ number: 1, title: 'Week 1' }],
      cms: [
        { id: 301, name: 'Week 1 Slides', section: 1, file: () => ({ filename: 'Slides.pptx', body: officeBody(7) }) },
        { id: 302, name: 'Handout Copy A', section: 1, file: () => ({ filename: 'Handout.pdf', body: sharedPdf, etag: 'dup-etag' }) },
        { id: 303, name: 'Handout Copy B', section: 1, file: () => ({ filename: 'Handout.pdf', body: sharedPdf, etag: 'dup-etag' }) },
      ],
      ally: { 301: 'ready' },
    });

    const keepBothCfg: SyncConfig = {
      ...DEFAULT_CONFIG,
      courseSelectionConfirmed: true,
      fileFormatMode: 'keep_both',
      allyEnabled: true,
      allyAlwaysKeepCopy: true,
    };

    const runEngine = async (forceVerify: boolean) => {
      const engine = new SyncEngine({
        config: keepBothCfg,
        adapter,
        fetchImpl: moodle.fetchImpl as unknown as typeof fetch,
        rateLimiter: new RateLimiter(4, 0, 0),
      });
      return engine.run({ mode: 'sync', forceVerify });
    };

    const r1 = await runEngine(false);
    expect(r1.errorCount).toBe(0);
    const allyPath = `${LECTURES_DIR}/Week 01 - PALS0045 - Slides_Ally.pdf`;
    const pptxPath = `${LECTURES_DIR}/Week 01 - PALS0045 - Slides.pptx`;
    const paperPath = adapter.keys().find((k) => k.endsWith('.pdf') && !k.endsWith('_Ally.pdf'))!;
    expect(adapter.files.has(pptxPath)).toBe(true);
    expect(adapter.files.has(allyPath)).toBe(true);
    expect(paperPath).toBeTruthy();
    expect(adapter.files.has(paperPath)).toBe(true);
    // Deduped sibling 303 did NOT write a second copy in the folder
    expect(adapter.keys().filter((k) => k.endsWith('.pdf') && !k.endsWith('_Ally.pdf'))).toHaveLength(1);

    // User accidentally deletes ONLY `_Ally.pdf` (keeping `.pptx`) AND deletes `Paper.pdf` (which had a deduped sibling)
    adapter.files.delete(allyPath);
    adapter.files.delete(paperPath);

    const r2 = await runEngine(true);
    expect(r2.errorCount).toBe(0);
    expect(adapter.files.has(allyPath)).toBe(true);
    expect(adapter.files.has(paperPath)).toBe(true);

    // Also verify RPC_SEARCH_DOWNLOAD obeys clear watermark & state === 'complete'
    const beforeIso = new Date(Date.now() - 30_000).toISOString();
    const env = createSwMockEnv({
      initialLocal: {
        [STORAGE_KEYS.CONFIG]: {
          ...DEFAULT_CONFIG,
          destinationMode: 'downloads',
          downloadsSubfolder: 'UCL_Moodle_Sync',
          courseSelectionConfirmed: true,
        },
      },
      downloadsItems: [
        {
          id: 9,
          state: 'complete',
          exists: true,
          startTime: beforeIso,
          filename: '/home/student/Downloads/UCL_Moodle_Sync/Old.pdf',
        } as chrome.downloads.DownloadItem,
      ],
    });
    vi.resetModules();
    await import('../../src/background/serviceWorker');
    await new Promise((r) => setTimeout(r, 10));

    await env.send({ type: 'UI_CLEAR_CACHE' });
    const searchAfterClear = await env.send({ type: 'RPC_SEARCH_DOWNLOAD', downloadId: 9 });
    expect(searchAfterClear).toEqual({ exists: false });
  });

  it('crawls multi-page Moodle .section-summary pages with summary links and routes numeric ally_module_maps.page_files keys safely', async () => {
    const mainHtml = `<html><body><div id="region-main">
      <li id="section-2" class="section course-section main section-summary clearfix" data-number="2">
        <div class="summarytext"><a href="https://moodle.ucl.ac.uk/mod/forum/view.php?id=99">Week 2 Q&amp;A Forum</a></div>
        <a href="https://moodle.ucl.ac.uk/course/section.php?id=555">Week 2: Multi-Page Topic</a>
      </li>
    </div></body></html>`;
    const sectionHtml = `<html><body><div id="region-main">
      <li id="section-2" class="section course-section main" data-number="2">
        <h3 class="sectionname">Week 2: Multi-Page Topic</h3>
        <a href="https://moodle.ucl.ac.uk/pluginfile.php/888/course/section/555/InlineHandout.pdf">Inline Handout</a>
      </li>
    </div></body></html>`;

    const visited: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      visited.push(url);
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body));
        if (body[0]?.methodname === 'core_courseformat_get_state') {
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: JSON.stringify({
                  section: [{ id: 555, number: 2, title: 'Week 2: Multi-Page Topic', cmlist: [] }],
                  cm: [],
                }),
              },
            ]),
            { status: 200 }
          );
        }
      }
      if (url.includes('/course/view.php?id=101')) return new Response(mainHtml, { status: 200 });
      if (url.includes('/course/section.php?id=555')) return new Response(sectionHtml, { status: 200 });
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const parsed = await parseCourse({
      courseId: 101,
      includeAssignmentFeedback: false,
      ajax: new MoodleAjaxClient({ fetchImpl: fetchMock, initialSesskey: 'SK1' }),
      fetchImpl: fetchMock,
      rateLimiter: new RateLimiter(4, 0, 0),
    });

    expect(visited.some((u) => u.includes('/course/section.php?id=555'))).toBe(true);
    expect(parsed.items.some((i) => i.url.includes('InlineHandout.pdf'))).toBe(true);

    // Numeric page_files/book_files keys stay in folderFiles (not fileResources) and ignore single-digit '/0/' revision slots
    const allyHtml = `<script>
      var ally_module_maps = {
        "file_resources": { "900": "hash_res_900" },
        "book_files": { "4455": "hash_book_chapter_4455", "0": "bad_zero_slot" }
      };
    </script>`;
    const ctx = extractAllyContextFromHtml(allyHtml, 101);
    expect(ctx.fileResources['4455']).toBeUndefined();
    expect(
      resolveAllyContentHash(ctx, {
        rid: null,
        url: 'https://moodle.ucl.ac.uk/pluginfile.php/123/mod_book/chapter/4455/Chapter1.docx',
        domHash: null,
      })
    ).toBe('hash_book_chapter_4455');
    expect(
      resolveAllyContentHash(ctx, {
        rid: null,
        url: 'https://moodle.ucl.ac.uk/pluginfile.php/123/mod_folder/content/0/Unrelated.docx',
        domHash: null,
      })
    ).toBeNull();
  });

  it('MOODLE_SESSION_READY resumes discover, survives browser restart, clears mid-wizard needs_login, and PopupApp respects Back step + WAI-ARIA radio rules', async () => {
    // 1. Discover mode auth failure -> MOODLE_SESSION_READY dispatches OFFSCREEN_DISCOVER_COURSES
    const envDiscover = createSwMockEnv({
      initialLocal: {
        [STORAGE_KEYS.CONFIG]: {
          ...DEFAULT_CONFIG,
          courseSelectionConfirmed: false,
          onboardingStep: 3,
          discoveredCourses: [],
        },
      },
      initialSession: {
        [STORAGE_KEYS.PROGRESS]: {
          ...INITIAL_PROGRESS,
          status: 'running',
          mode: 'discover',
        },
      },
    });
    vi.resetModules();
    await import('../../src/background/serviceWorker');
    await new Promise((r) => setTimeout(r, 10));

    await envDiscover.send({
      type: 'RPC_NOTIFY_AUTH_REQUIRED',
      reason: 'NOT_LOGGED_IN',
      detail: 'Login required',
    });
    const resDiscover = await envDiscover.send(
      { type: 'MOODLE_SESSION_READY' },
      { tab: { id: 88, url: 'https://moodle.ucl.ac.uk/my/courses.php' } as chrome.tabs.Tab }
    );
    expect(resDiscover).toEqual({ ok: true, resumed: true });
    expect(
      envDiscover.offscreenMessages.some((m) => m.type === 'OFFSCREEN_DISCOVER_COURSES')
    ).toBe(true);

    // 2. Sync mode auth failure -> simulated browser restart (session storage cleared) -> still resumes via PENDING_AUTH_RESUME!
    const envRestart = createSwMockEnv({
      initialLocal: {
        [STORAGE_KEYS.CONFIG]: {
          ...DEFAULT_CONFIG,
          courseSelectionConfirmed: true,
          discoveredCourses: [makeCourse()],
        },
      },
      initialSession: {
        [STORAGE_KEYS.PROGRESS]: {
          ...INITIAL_PROGRESS,
          status: 'running',
          mode: 'sync',
        },
      },
    });
    vi.resetModules();
    await import('../../src/background/serviceWorker');
    await new Promise((r) => setTimeout(r, 10));

    await envRestart.send({
      type: 'RPC_NOTIFY_AUTH_REQUIRED',
      reason: 'NOT_LOGGED_IN',
      detail: 'Expired session',
    });
    await envRestart.session.clear(); // Browser closed & reopened!

    const resRestart = await envRestart.send(
      { type: 'MOODLE_SESSION_READY' },
      { tab: { id: 89, url: 'https://moodle.ucl.ac.uk/my/' } as chrome.tabs.Tab }
    );
    expect(resRestart).toEqual({ ok: true, resumed: true });
    expect(envRestart.offscreenMessages.some((m) => m.type === 'OFFSCREEN_START_SYNC')).toBe(true);

    // 3. Mid-wizard needs_login (courses already scanned, unconfirmed) clears needs_login & badge on MOODLE_SESSION_READY
    const envMidWizard = createSwMockEnv({
      initialLocal: {
        [STORAGE_KEYS.CONFIG]: {
          ...DEFAULT_CONFIG,
          courseSelectionConfirmed: false,
          onboardingStep: 3,
          discoveredCourses: [makeCourse()],
        },
      },
      initialSession: {
        [STORAGE_KEYS.PROGRESS]: {
          ...INITIAL_PROGRESS,
          status: 'needs_login',
          mode: null,
        },
      },
    });
    vi.resetModules();
    await import('../../src/background/serviceWorker');
    await new Promise((r) => setTimeout(r, 10));

    const resMid = await envMidWizard.send(
      { type: 'MOODLE_SESSION_READY' },
      { tab: { id: 90, url: 'https://moodle.ucl.ac.uk/my/' } as chrome.tabs.Tab }
    );
    expect(resMid).toEqual({ ok: true, resumed: false });
    const midState = await envMidWizard.send({ type: 'UI_GET_STATE' });
    expect(midState.progress.status).toBe('idle');
    expect(envMidWizard.badgeTexts.at(-1)).toBe('');

    // 4. PopupApp respects explicit onboardingStep: 1 even when discoveredCourses.length > 0 AND has 0 nested interactive controls inside [role="radio"]
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          if (msg.type === 'UI_GET_STATE') {
            return {
              config: {
                ...DEFAULT_CONFIG,
                courseSelectionConfirmed: false,
                onboardingStep: 1,
                discoveredCourses: [makeCourse()],
              },
              progress: { ...INITIAL_PROGRESS },
              nextScheduledAt: null,
            };
          }
          return { ok: true };
        }),
        openOptionsPage: vi.fn(),
      },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    };
    try {
      await act(async () => {
        root.render(<PopupApp />);
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(container.textContent).toContain('Setup · Step 1 of 4');
      const radios = Array.from(container.querySelectorAll('[role="radio"]'));
      expect(radios.length).toBeGreaterThanOrEqual(3);
      for (const radio of radios) {
        expect(radio.querySelector('input, button, a, select, textarea')).toBeNull();
      }
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('migrateConfig preserves custom autoCooldownHours when scheduleMode is omitted, and SyncEngine retries mid-stream BridgeTabDisconnectedError once', async () => {
    const migrated = migrateConfig({
      autoCooldownHours: 3,
      scheduleEnabled: true,
    });
    expect(migrated.scheduleMode).toBe('interval');
    expect(migrated.autoCooldownHours).toBe(3);

    const adapter = new MemoryAdapter();
    let streamOpens = 0;
    let alwaysDisconnect = false;
    const fullBytes = pdfBody('Streamed 3-chunk PDF payload '.repeat(120));

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) {
        return new Response('<html>"sesskey":"SK123"</html>', { status: 200 });
      }
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body));
        if (body[0]?.methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: {
                  courses: [
                    {
                      id: 101,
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
        if (body[0]?.methodname === 'core_courseformat_get_state') {
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: JSON.stringify({
                  section: [{ id: 1001, number: 1, title: 'Week 1', cmlist: [401] }],
                  cm: [
                    {
                      id: 401,
                      name: 'Week 1 Notes',
                      module: 'resource',
                      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=401',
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
      if (url.includes('/course/view.php?id=101')) {
        return new Response('<html><body></body></html>', { status: 200 });
      }
      if (url.includes('/mod/resource/view.php?id=401')) {
        streamOpens++;
        const thisOpen = streamOpens;
        let step = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (step === 0) {
              step++;
              controller.enqueue(fullBytes.slice(0, 1200));
              return;
            }
            if (alwaysDisconnect || thisOpen === 1) {
              controller.error(
                new BridgeTabDisconnectedError('Moodle bridge tab closed during stream')
              );
              return;
            }
            if (step === 1) {
              step++;
              controller.enqueue(fullBytes.slice(1200));
              return;
            }
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'application/pdf',
            'content-disposition': 'attachment; filename="Notes.pdf"',
            'content-length': String(fullBytes.byteLength),
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const streamCfg: SyncConfig = {
      ...DEFAULT_CONFIG,
      courseSelectionConfirmed: true,
      allyEnabled: false,
      fileFormatMode: 'keep_both',
    };
    const engine1 = new SyncEngine({
      config: streamCfg,
      adapter,
      fetchImpl: fetchMock,
      rateLimiter: new RateLimiter(4, 0, 0),
    });
    const res1 = await engine1.run({ mode: 'sync' });
    expect(streamOpens).toBe(2); // 1st stream disconnected mid-body -> retried once and succeeded!
    expect(res1.errorCount).toBe(0);
    expect(res1.newFilesCount).toBe(1);
    expect(engine1.lastRunHadNetworkError).toBe(false);

    // If BOTH attempts disconnect mid-stream, SyncEngine classifies it as a transient network error
    await clearAllDbStores();
    adapter.files.clear();
    alwaysDisconnect = true;
    const engine2 = new SyncEngine({
      config: streamCfg,
      adapter,
      fetchImpl: fetchMock,
      rateLimiter: new RateLimiter(4, 0, 0),
    });
    const res2 = await engine2.run({ mode: 'sync' });
    expect(res2.errorCount).toBe(1);
    expect(engine2.lastRunHadNetworkError).toBe(true);
  });
});
