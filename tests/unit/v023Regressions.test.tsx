import 'fake-indexeddb/auto';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALARM_DAILY_SYNC,
  ALARM_OFFLINE_RETRY,
  ALARM_WAKE_STABILIZE,
  DEFAULT_CONFIG,
  INITIAL_PROGRESS,
  LARGE_MEDIA_EXTENSIONS,
  MAX_LOCAL_RELATIVE_PATH_LENGTH,
  STORAGE_KEYS,
} from '../../src/shared/constants';
import { migrateConfig } from '../../src/shared/configMigration';
import { clearAllDbStores, getJournalByCourse, getJournalEntry } from '../../src/shared/db';
import type {
  DiscoveredCourse,
  DiscoveredItem,
  SyncConfig,
  SyncProgressState,
  UiToSwMessage,
} from '../../src/shared/types';
import { classifySmartBucket } from '../../src/core/smartHierarchy';
import {
  detectMediaFromItemHint,
  isLargeMediaSkipped,
  isMediaFilename,
  organizeItemPath,
} from '../../src/core/fileOrganizer';
import {
  mustKeepOriginalFilename,
  normalizeLectureFilename,
} from '../../src/core/filenameNormalizer';
import { clampRelativePath, sanitizePathSegment } from '../../src/core/filenameResolver';
import {
  isSameContentPair,
  refreshAllyCourseContext,
  requestAllyTaggedPdfUrl,
  type AllyCourseContext,
} from '../../src/core/allyClient';
import {
  extractBookChapterUrls,
  extractLinksFromCourseHtml,
  parseCourse,
} from '../../src/core/courseParser';
import { openValidatedDownloadStream } from '../../src/core/streamPipeline';
import { SyncAuthError, SyncNetworkError } from '../../src/core/sessionDetector';
import { SyncEngine } from '../../src/core/syncEngine';
import { RateLimiter } from '../../src/core/rateLimiter';
import {
  DownloadUserCanceledError,
  type DeleteOwnedFileOptions,
  type StorageAdapter,
  type StreamSource,
  type WriteResult,
} from '../../src/storage/adapter';
import { DownloadsAdapter, safeRootSubfolder } from '../../src/storage/downloadsAdapter';
import { FsaaAdapter } from '../../src/storage/fsaaAdapter';
import { GoogleDriveAdapter } from '../../src/storage/googleDriveAdapter';
import { createMoodleBridgeSession } from '../../src/offscreen/moodleBridgeClient';
import { PopupApp } from '../../src/ui/popup/PopupApp';
import { OptionsApp } from '../../src/ui/options/OptionsApp';
import { buildFolderPreviewPaths } from '../../src/ui/options/FolderTreePreview';

// ---------------------------------------------------------------------------
// Shared fixtures (synthetic codes only, zero personal data)
// ---------------------------------------------------------------------------

const COURSE_CREDIT: DiscoveredCourse = {
  id: 501,
  fullname: 'MODU0047_26-27: Machine Reasoning (Term 1)',
  shortname: 'MODU0047_26-27',
  viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=501',
  courseCategory: 'Faculty Modules',
  hidden: false,
  isInProgress: true,
  codes: ['MODU0047'],
  primaryCode: 'MODU0047',
  academicYear: '26/27',
  cleanTitle: 'Machine Reasoning',
  categoryType: 'credit',
  term: 'term_1',
  startDate: 1790553600,
  endDate: 1797552000,
};

const COURSE_CREDIT_2: DiscoveredCourse = {
  ...COURSE_CREDIT,
  id: 502,
  fullname: 'MODU0045_26-27: Statistical Methods',
  shortname: 'MODU0045_26-27',
  viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=502',
  codes: ['MODU0045'],
  primaryCode: 'MODU0045',
  cleanTitle: 'Statistical Methods',
};

const COURSE_HUB: DiscoveredCourse = {
  ...COURSE_CREDIT,
  id: 503,
  fullname: 'Department Student Support Hub',
  shortname: 'DEPTTUT1',
  viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=503',
  codes: ['DEPTTUT1'],
  primaryCode: 'DEPTTUT1',
  academicYear: null,
  cleanTitle: 'Department Student Support Hub',
  categoryType: 'support',
  term: null,
};

const COURSE_PAST: DiscoveredCourse = {
  ...COURSE_CREDIT,
  id: 504,
  fullname: 'MODU0010_25-26: Past Foundations',
  shortname: 'MODU0010_25-26',
  viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=504',
  codes: ['MODU0010'],
  primaryCode: 'MODU0010',
  academicYear: '25/26',
  cleanTitle: 'Past Foundations',
  isInProgress: false,
};

function makeItem(over: Partial<DiscoveredItem> = {}): DiscoveredItem {
  return {
    resourceKey: 'rid:1',
    rid: '1',
    courseId: COURSE_CREDIT.id,
    sectionNumber: 1,
    sectionTitle: 'Week 1: Foundations',
    kind: 'resource',
    activityName: 'Lecture 1 Slides',
    folderName: null,
    subfolderSegments: [],
    url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=1',
    allyContentHash: null,
    ...over,
  };
}

class MemoryAdapter implements StorageAdapter {
  readonly mode = 'local_fsaa' as const;
  readonly maxRelativePathLength = MAX_LOCAL_RELATIVE_PATH_LENGTH;
  readonly maxSegmentLength = 65;
  readonly files = new Map<string, Uint8Array>();
  readonly deleted: string[] = [];
  failOnWrite?: Error;

  async checkReady() {
    return { ready: true as const };
  }
  async fileExists(relPath: string): Promise<boolean> {
    return this.files.has(relPath);
  }
  async writeStream(relPath: string, source: StreamSource): Promise<WriteResult> {
    if (this.failOnWrite) throw this.failOnWrite;
    const chunks: Uint8Array[] = [];
    if (source.headerChunk.byteLength > 0) chunks.push(source.headerChunk);
    if (source.restStream) {
      const reader = source.restStream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
    }
    const total = chunks.reduce((n, c) => n + c.byteLength, 0);
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      buf.set(c, offset);
      offset += c.byteLength;
    }
    this.files.set(relPath, buf);
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const { bytesToHex } = await import('@noble/hashes/utils.js');
    return { path: relPath, bytesWritten: total, sha256: bytesToHex(sha256(buf)) };
  }
  async createIfNotExistsStream(relPath: string, source: StreamSource): Promise<WriteResult> {
    if (this.files.has(relPath)) {
      return { path: relPath, bytesWritten: this.files.get(relPath)!.byteLength, sha256: 'existing', skippedExisting: true };
    }
    return this.writeStream(relPath, source);
  }
  async writeText(relPath: string, text: string): Promise<WriteResult> {
    const bytes = new TextEncoder().encode(text);
    this.files.set(relPath, bytes);
    return { path: relPath, bytesWritten: bytes.byteLength, sha256: 'text' };
  }
  async deleteOwnedFile(opts: DeleteOwnedFileOptions) {
    this.files.delete(opts.relativePath);
    this.deleted.push(opts.relativePath);
    return { removed: true };
  }
  async dispose() {}
}

type Listener = (...args: any[]) => any;

function makeSwHarness(initialLocal: Record<string, unknown> = {}) {
  const makeEvent = () => {
    const listeners: Listener[] = [];
    return {
      listeners,
      addListener: (fn: Listener) => listeners.push(fn),
      removeListener: (fn: Listener) => {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      },
    };
  };
  const makeArea = (init?: Record<string, unknown>) => {
    const data = new Map<string, unknown>(Object.entries(init ?? {}));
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

  const local = makeArea(initialLocal);
  const session = makeArea();
  const alarms = new Map<string, any>();
  const onMessage = makeEvent();
  const onAlarm = makeEvent();
  const onStartup = makeEvent();
  const onInstalled = makeEvent();
  const downloadsOnCreated = makeEvent();
  const downloadsOnChanged = makeEvent();
  const tabsOnRemoved = makeEvent();
  const tabsOnUpdated = makeEvent();
  const callOrder: string[] = [];

  let offscreenOpen = false;
  let offscreenSyncActive = false;
  const offscreenHandler = vi.fn(async (msg: any) => {
    callOrder.push(`offscreen:${msg.type}`);
    if (msg.type === 'OFFSCREEN_PING' || msg.type === 'OFFSCREEN_QUERY_SYNC_ACTIVE') {
      return { ok: true, active: offscreenSyncActive };
    }
    if (msg.type === 'OFFSCREEN_CANCEL' || msg.type === 'OFFSCREEN_CANCEL_SYNC') return { ok: true };
    if (msg.type === 'OFFSCREEN_START_SYNC' || msg.type === 'OFFSCREEN_DISCOVER_COURSES') {
      return { ok: true, acquired: true };
    }
    return { ok: true };
  });

  const downloadItems = new Map<number, any>();
  let nextDownloadId = 100;

  const chromeMock = {
    runtime: {
      id: 'ext-v023-test',
      lastError: null as any,
      onInstalled,
      onStartup,
      onMessage,
      onMessageExternal: makeEvent(),
      onConnect: makeEvent(),
      getURL: (p: string) => `chrome-extension://ext-v023-test/${p}`,
      getManifest: () => ({ version: '0.2.3' }),
      getContexts: vi.fn(async () => (offscreenOpen ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [])),
      ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
      sendMessage: vi.fn(async (msg: any) => offscreenHandler(msg)),
      openOptionsPage: vi.fn(async () => {}),
    },
    storage: { local, session, onChanged: makeEvent() },
    alarms: {
      create: vi.fn(async (name: string, info: any) => {
        alarms.set(name, { name, ...info });
      }),
      clear: vi.fn(async (name: string) => {
        alarms.delete(name);
        return true;
      }),
      clearAll: vi.fn(async () => alarms.clear()),
      get: vi.fn(async (name: string) => alarms.get(name)),
      onAlarm,
    },
    downloads: {
      onCreated: downloadsOnCreated,
      onChanged: downloadsOnChanged,
      setUiOptions: vi.fn(async () => {}),
      download: vi.fn((opts: any, cb?: (id: number) => void) => {
        const id = ++nextDownloadId;
        downloadItems.set(id, { id, url: opts.url, finalUrl: opts.url, state: 'in_progress', byExtensionId: 'ext-v023-test' });
        cb?.(id);
        return Promise.resolve(id);
      }),
      cancel: vi.fn((id: number, cb?: () => void) => {
        const it = downloadItems.get(id);
        if (it && it.state === 'in_progress') it.state = 'interrupted';
        cb?.();
        return Promise.resolve();
      }),
      search: vi.fn((q: { id?: number }, cb?: (items: any[]) => void) => {
        const res =
          q.id !== undefined
            ? downloadItems.has(q.id)
              ? [downloadItems.get(q.id)]
              : []
            : [...downloadItems.values()];
        cb?.(res);
        return Promise.resolve(res);
      }),
      removeFile: vi.fn((_id: number, cb?: () => void) => {
        cb?.();
      }),
      erase: vi.fn((_q: any, cb?: (ids: number[]) => void) => {
        cb?.([]);
        return Promise.resolve([]);
      }),
      showDefaultFolder: vi.fn(),
    },
    notifications: { create: vi.fn(async () => ''), clear: vi.fn(), onClicked: makeEvent() },
    action: {
      setBadgeText: vi.fn(async () => {}),
      setBadgeBackgroundColor: vi.fn(async () => {}),
      setBadgeTextColor: vi.fn(async () => {}),
      setTitle: vi.fn(async () => {}),
    },
    offscreen: {
      Reason: { DOM_PARSER: 'DOM_PARSER', BLOBS: 'BLOBS' },
      createDocument: vi.fn(async () => {
        offscreenOpen = true;
      }),
      closeDocument: vi.fn(async () => {
        offscreenOpen = false;
      }),
    },
    tabs: {
      query: vi.fn(async () => []),
      create: vi.fn(async (opts: any) => ({ id: 777, url: opts.url, status: 'complete' })),
      get: vi.fn(async (id: number) => ({ id, url: 'https://moodle.ucl.ac.uk/my/courses.php', status: 'complete' })),
      remove: vi.fn(async (id: number) => {
        callOrder.push(`tabs.remove:${id}`);
      }),
      sendMessage: vi.fn(async () => ({ ok: true, hasSesskey: true, mainBridgeReady: true })),
      onRemoved: tabsOnRemoved,
      onUpdated: tabsOnUpdated,
    },
    windows: { create: vi.fn(async () => ({})) },
    identity: {},
  };

  (globalThis as any).chrome = chromeMock;

  const send = (msg: any, sender?: any) => {
    const resolvedSender =
      sender ??
      (typeof msg?.type === 'string' && msg.type.startsWith('RPC_')
        ? { id: 'ext-v023-test', url: 'chrome-extension://ext-v023-test/offscreen/offscreen.html' }
        : { id: 'ext-v023-test', url: 'chrome-extension://ext-v023-test/popup/index.html' });
    return new Promise<any>((resolve) => {
      const handled = onMessage.listeners[0](msg, resolvedSender, (res: any) => resolve(res));
      if (handled === false) resolve({ __unhandled: true });
    });
  };

  return {
    chrome: chromeMock,
    local,
    session,
    alarms,
    onMessage,
    onAlarm,
    onStartup,
    onInstalled,
    downloadsOnCreated,
    downloadsOnChanged,
    downloadItems,
    offscreenHandler,
    callOrder,
    send,
    setOffscreen: (open: boolean, active = false) => {
      offscreenOpen = open;
      offscreenSyncActive = active;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. First-Run Course Selection Onboarding (A1)
// ---------------------------------------------------------------------------

describe('v0.2.3 A1: First-run course selection onboarding & gating', () => {
  it('configMigration sets courseSelectionConfirmed=false on fresh install and true on upgrades', () => {
    expect(DEFAULT_CONFIG.courseSelectionConfirmed).toBe(false);
    expect(migrateConfig({}).courseSelectionConfirmed).toBe(false);
    expect(
      migrateConfig({ discoveredCourses: [COURSE_CREDIT] }).courseSelectionConfirmed
    ).toBe(true);
    expect(
      migrateConfig({
        discoveredCourses: [],
        coursePreferences: { 501: { courseId: 501, enabled: true } },
      }).courseSelectionConfirmed
    ).toBe(true);
    expect(
      migrateConfig({
        discoveredCourses: [COURSE_CREDIT],
        courseSelectionConfirmed: false,
      }).courseSelectionConfirmed
    ).toBe(false);
  });

  it('Service Worker gates startup & scheduled alarms until courseSelectionConfirmed=true AND >=1 course enabled', async () => {
    vi.resetModules();
    const h = makeSwHarness({
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: false,
        discoveredCourses: [COURSE_CREDIT],
      },
      [STORAGE_KEYS.LAST_SCHEDULED_ATTEMPT_AT]: Date.now() - 10 * 3_600_000,
    });
    await import('../../src/background/serviceWorker');

    await h.onStartup.listeners[0]();
    await h.onAlarm.listeners[0]({ name: ALARM_DAILY_SYNC, scheduledTime: Date.now() });
    await h.onAlarm.listeners[0]({ name: ALARM_WAKE_STABILIZE, scheduledTime: Date.now() });
    await h.onAlarm.listeners[0]({ name: ALARM_OFFLINE_RETRY, scheduledTime: Date.now() });
    expect(h.alarms.has(ALARM_WAKE_STABILIZE)).toBe(false);
    expect(h.offscreenHandler).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'OFFSCREEN_START_SYNC' })
    );

    // Confirmed, but 0 courses enabled -> STILL gated!
    await h.local.set({
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        discoveredCourses: [COURSE_CREDIT],
        coursePreferences: { 501: { courseId: 501, enabled: false } },
      },
    });
    await h.onStartup.listeners[0]();
    await h.onAlarm.listeners[0]({ name: ALARM_DAILY_SYNC, scheduledTime: Date.now() });
    expect(h.alarms.has(ALARM_WAKE_STABILIZE)).toBe(false);
    expect(h.offscreenHandler).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'OFFSCREEN_START_SYNC' })
    );

    // UI_SAVE_CONFIG with coursePreferences sets courseSelectionConfirmed=true
    const saveRes = await h.send({
      type: 'UI_SAVE_CONFIG',
      patch: { coursePreferences: { 501: { courseId: 501, enabled: true } } },
    });
    expect(saveRes.ok).toBe(true);
    expect(saveRes.config.courseSelectionConfirmed).toBe(true);
  });

  it('PopupApp runs gated 4-step setup wizard (Storage -> Schedule -> Scan/Courses -> Start First Sync) with Next locked when incomplete', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    let stateConfig: SyncConfig = {
      ...DEFAULT_CONFIG,
      courseSelectionConfirmed: false,
      onboardingStep: 1,
      discoveredCourses: [],
    };
    const sent: UiToSwMessage[] = [];
    const sendMessage = vi.fn(async (msg: UiToSwMessage) => {
      sent.push(msg);
      if (msg.type === 'UI_GET_STATE') {
        return { config: stateConfig, progress: { ...INITIAL_PROGRESS }, nextScheduledAt: null };
      }
      if (msg.type === 'UI_DISCOVER_COURSES') {
        stateConfig = {
          ...stateConfig,
          discoveredCourses: [COURSE_CREDIT, COURSE_CREDIT_2, COURSE_HUB, COURSE_PAST],
        };
        return { ok: true };
      }
      if (msg.type === 'UI_SAVE_CONFIG') {
        stateConfig = { ...stateConfig, ...msg.patch };
        return { ok: true, config: stateConfig };
      }
      if (msg.type === 'UI_GOOGLE_CONNECT') {
        stateConfig = { ...stateConfig, googleConnected: true, googleConnectedEmail: 'ucl@gmail.com' };
        return { ok: true, config: stateConfig };
      }
      if (msg.type === 'UI_GOOGLE_CREATE_DEFAULT_FOLDER') {
        stateConfig = {
          ...stateConfig,
          destinationMode: 'google_drive',
          googleDriveFolderId: 'drive_folder_123',
          googleDriveFolderName: 'UCL_Moodle_Sync',
        };
        return { ok: true, config: stateConfig };
      }
      return { ok: true };
    });

    (globalThis as any).chrome = {
      runtime: { sendMessage, openOptionsPage: vi.fn() },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    };

    const getBtn = (label: string) =>
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === label
      );

    try {
      // Step 1: Storage (Downloads default ready -> Next enabled; Custom local folder unset -> Next locked!)
      await act(async () => {
        root.render(<PopupApp />);
      });
      expect(container.textContent).toContain('Setup · Step 1 of 4');
      expect(container.textContent).not.toContain('Sync Now');
      expect(getBtn('Back')).toBeUndefined();
      expect(getBtn('Next')?.disabled).toBe(false);

      // Switch to Custom local folder without picking a folder -> Next MUST be locked!
      const customRadio = Array.from(container.querySelectorAll('[role="radio"]')).find((r) =>
        r.textContent?.includes('Custom local folder')
      ) as HTMLElement;
      await act(async () => {
        customRadio.click();
      });
      expect(getBtn('Next')?.disabled).toBe(true);
      expect(container.textContent).toContain('Choose a local folder first to continue.');

      // Switch to Google Drive -> locked until connected AND folder created
      const driveRadio = Array.from(container.querySelectorAll('[role="radio"]')).find((r) =>
        r.textContent?.includes('Google Drive')
      ) as HTMLElement;
      await act(async () => {
        driveRadio.click();
      });
      expect(getBtn('Next')?.disabled).toBe(true);
      await act(async () => {
        getBtn('Connect Google Drive')!.click();
      });
      expect(getBtn('Next')?.disabled).toBe(true);
      await act(async () => {
        getBtn('Create UCL_Moodle_Sync')!.click();
      });
      expect(getBtn('Next')?.disabled).toBe(false);

      // Switch back to Downloads and proceed to Step 2
      const downloadsRadio = Array.from(container.querySelectorAll('[role="radio"]')).find((r) =>
        r.textContent?.includes('Downloads folder')
      ) as HTMLElement;
      await act(async () => {
        downloadsRadio.click();
      });
      await act(async () => {
        getBtn('Next')!.click();
      });

      // Step 2: Schedule (3 crisp options: Auto, Daily time, Manual only -> Next unlocked; Back works)
      expect(container.textContent).toContain('Setup · Step 2 of 4');
      expect(container.textContent).toContain('Auto');
      expect(container.querySelectorAll('[role="radio"]').length).toBe(3);
      expect(getBtn('Back')).toBeTruthy();
      expect(getBtn('Next')?.disabled).toBe(false);

      // Advance to Step 3: Courses
      await act(async () => {
        getBtn('Next')!.click();
      });
      expect(container.textContent).toContain('Setup · Step 3 of 4');
      // Before scanning, Next MUST be locked!
      expect(getBtn('Next')?.disabled).toBe(true);
      expect(container.textContent).toContain('Scan your Moodle courses first to unlock Next.');

      // Click Scan My Courses -> transitions to inline checklist (active credit pre-checked, hubs & past unchecked)
      const scanBtn = getBtn('Scan My Courses');
      expect(scanBtn).toBeTruthy();
      await act(async () => {
        scanBtn!.click();
      });
      expect(sent.some((m) => m.type === 'UI_DISCOVER_COURSES')).toBe(true);

      const checkboxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
      expect(checkboxes).toHaveLength(4);
      expect(checkboxes[0].checked).toBe(true);
      expect(checkboxes[1].checked).toBe(true);
      expect(checkboxes[2].checked).toBe(false);
      expect(checkboxes[3].checked).toBe(false);
      expect(getBtn('Next')?.disabled).toBe(false);

      // Clear disables Next (0 courses selected)!
      await act(async () => {
        getBtn('Clear')!.click();
      });
      expect(getBtn('Next')?.disabled).toBe(true);
      expect(container.textContent).toContain('Select at least 1 course to continue.');

      // Select active restores active credit modules and unlocks Next
      await act(async () => {
        getBtn('Select active')!.click();
      });
      expect(getBtn('Next')?.disabled).toBe(false);

      // Uncheck course 502 and advance to Step 4: Review & Start
      await act(async () => {
        checkboxes[1].click();
      });
      await act(async () => {
        getBtn('Next')!.click();
      });
      expect(container.textContent).toContain('Setup · Step 4 of 4');
      expect(container.textContent).toContain('Auto (once a day)');

      const startBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        /^Start First Sync \(\d+\)$/.test(b.textContent?.trim() ?? '')
      );
      expect(startBtn?.textContent?.trim()).toBe('Start First Sync (1)');
      expect(startBtn?.disabled).toBe(false);

      await act(async () => {
        startBtn!.click();
      });

      const confirmCall = [...sent]
        .reverse()
        .find((m) => m.type === 'UI_SAVE_CONFIG' && (m as any).patch?.courseSelectionConfirmed === true) as any;
      expect(confirmCall).toBeTruthy();
      expect(confirmCall.patch.courseSelectionConfirmed).toBe(true);
      expect(confirmCall.patch.coursePreferences[501].enabled).toBe(true);
      expect(confirmCall.patch.coursePreferences[502].enabled).toBe(false);
      expect(confirmCall.patch.coursePreferences[503].enabled).toBe(false);
      expect(confirmCall.patch.coursePreferences[504].enabled).toBe(false);
      expect(sent.some((m) => m.type === 'UI_TRIGGER_SYNC' && m.mode === 'sync')).toBe(true);
      // After confirmation, Popup switches to normal Sync Now!
      expect(container.textContent).toContain('Sync Now');
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('SyncEngine returns status="idle" with no fake lastSuccessAt when 0 courses are enabled or in scan mode', async () => {
    await clearAllDbStores();
    const adapter = new MemoryAdapter();
    const mockFetch = vi.fn(async (url: string) => {
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK1"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: {
                courses: [{ id: 501, fullname: COURSE_CREDIT.fullname, shortname: COURSE_CREDIT.shortname, hidden: false }],
                nextoffset: 1,
              },
            },
          ]),
          { status: 200 }
        );
      }
      return new Response('<html></html>', { status: 200 });
    });

    // 0 courses enabled
    const zeroRes = await new SyncEngine({
      config: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        discoveredCourses: [COURSE_CREDIT],
        coursePreferences: { 501: { courseId: 501, enabled: false } },
      },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync' });
    expect(zeroRes.status).toBe('idle');
    expect(zeroRes.lastSuccessAt).toBeNull();

    // Scan mode never writes fake up_to_date or lastSuccessAt
    const scanRes = await new SyncEngine({
      config: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        discoveredCourses: [COURSE_CREDIT],
        coursePreferences: { 501: { courseId: 501, enabled: true } },
      },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'scan' });
    expect(scanRes.status).toBe('idle');
    expect(scanRes.lastSuccessAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. Video & Audio Auto-Skip + Minimal Settings -> Files
// ---------------------------------------------------------------------------

describe('v0.2.3: Unconditional video & audio auto-skip + Settings -> Files (2 checkboxes)', () => {
  it('skips ALL 20 video & audio extensions regardless of size or missing Content-Length while preserving TypeScript .ts code', () => {
    const expected = [
      '.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv', '.flv', '.mpeg', '.mpg',
      '.ogv', '.3gp', '.mp3', '.m4a', '.wav', '.aac', '.flac', '.ogg', '.opus', '.wma',
    ];
    for (const ext of expected) {
      expect(LARGE_MEDIA_EXTENSIONS.has(ext)).toBe(true);
      expect(isMediaFilename(`sample${ext}`)).toBe(true);
      expect(isMediaFilename(`SAMPLE${ext.toUpperCase()}`)).toBe(true);
      expect(isLargeMediaSkipped(`clip${ext}`, 128)).toBe(true);
      expect(isLargeMediaSkipped(`clip${ext}`, null)).toBe(true);
    }
    expect(isMediaFilename('app.ts')).toBe(false);
    expect(isMediaFilename('Lecture_01.pdf')).toBe(false);
    expect(isMediaFilename('survey.qsf')).toBe(false);
    expect(isLargeMediaSkipped('slides.pptx', 500_000_000)).toBe(false);
    expect(detectMediaFromItemHint({ url: 'https://moodle.ucl.ac.uk/pluginfile.php/1/02JNJJJY.mp4' })).toBe('02JNJJJY.mp4');
    expect(detectMediaFromItemHint({ activityName: 'Group Podcast.mp3 File' })).toBe('Group Podcast.mp3');
  });

  it('pre-skips obvious media URLs with ZERO network requests and post-probe skips /mod/resource media', async () => {
    await clearAllDbStores();
    const adapter = new MemoryAdapter();
    const requestedUrls: string[] = [];

    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      requestedUrls.push(url);
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK1"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([{ error: false, data: { courses: [{ id: 501, fullname: COURSE_CREDIT.fullname, shortname: COURSE_CREDIT.shortname, hidden: false }], nextoffset: 1 } }]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: [{ id: 1, number: 1, title: 'Week 1: Media Test', cmlist: [10, 11, 12] }],
                cm: [
                  { id: 10, name: 'Podcasts Folder', module: 'folder', url: 'https://moodle.ucl.ac.uk/mod/folder/view.php?id=10', visible: true },
                  { id: 11, name: 'Demo Video', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=11', visible: true },
                  { id: 12, name: 'Lecture 1 Slides', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=12', visible: true },
                ],
              }),
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/mod/folder/view.php?id=10')) {
        return new Response(
          `<div id="region-main"><div class="foldertree">
            <a href="https://moodle.ucl.ac.uk/pluginfile.php/9/mod_folder/content/0/16MXXJY.mp3">16MXXJY.mp3</a>
          </div></div>`,
          { status: 200 }
        );
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      if (url.includes('id=11')) {
        // Post-probe media with small size and no Content-Length
        return new Response(new Uint8Array([0x00, 0x00, 0x00, 0x20]), {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="34NMEAHP.mov"' },
        });
      }
      if (url.includes('id=12')) {
        return new Response(new TextEncoder().encode('%PDF-1.7 slides'), {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="Lecture1.pdf"', 'content-type': 'application/pdf' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const res = await new SyncEngine({
      config: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        allyEnabled: false,
        discoveredCourses: [COURSE_CREDIT],
      },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync' });

    // Pre-skipped .mp3 URL NEVER triggered a fetch!
    expect(requestedUrls.some((u) => u.includes('16MXXJY.mp3'))).toBe(false);
    // Post-probe .mov was skipped without saving!
    expect(adapter.files.size).toBe(1);
    expect([...adapter.files.keys()][0]).toMatch(/Week 01 - MODU0047 - Lecture 01\.pdf$/);
    expect(res.skippedCount).toBeGreaterThanOrEqual(2);
    expect(res.newFilesCount).toBe(1);
  });

  it('OptionsApp Files tab has strictly 2 checkboxes and FolderTreePreview defaults includeAssignmentFeedback to false', async () => {
    const defaultPreview = buildFolderPreviewPaths({
      namingPreset: 'smart_hierarchy',
      fileFormatMode: 'pdf_unified',
      normalizeFilenames: true,
      yearGrouping: 'academic_year',
      readingsLayout: 'flat_tagged',
    });
    expect(defaultPreview.some((f) => f.path.includes('/Feedback/'))).toBe(false);
    expect(defaultPreview.some((f) => f.path.includes('/02 Seminars & Labs/'))).toBe(true);
    expect(defaultPreview.some((f) => f.path.includes('/03 Readings/'))).toBe(true);
    expect(defaultPreview.some((f) => f.path.includes('/01 Lectures/Week 01 - MODU0001 -'))).toBe(true);

    const withFeedback = buildFolderPreviewPaths({
      namingPreset: 'smart_hierarchy',
      fileFormatMode: 'pdf_unified',
      normalizeFilenames: true,
      yearGrouping: 'academic_year',
      readingsLayout: 'flat_tagged',
      includeAssignmentFeedback: true,
    });
    expect(withFeedback.some((f) => f.path.includes('/Feedback/'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Clean 6-Folder Structure (A2) & Naming Fixes (A3)
// ---------------------------------------------------------------------------

describe('v0.2.3 A2 & A3: 6-folder routing, real-world folder fixes & lecture naming', () => {
  const ROOT = '2026-27/MODU0047 - Machine Reasoning';
  const plan = (itemOver: Partial<DiscoveredItem>, filename: string, extra: Record<string, unknown> = {}) =>
    organizeItemPath({
      course: COURSE_CREDIT,
      courseRootFolder: ROOT,
      item: makeItem(itemOver),
      resolvedFilename: filename,
      preset: 'smart_hierarchy',
      candidateNumber: '',
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: MAX_LOCAL_RELATIVE_PATH_LENGTH,
      maxSegmentLength: 65,
      normalizeFilenames: true,
      ...extra,
    });

  it('routes 00 Course Info across ALL sections without false positives on "Information Theory"', () => {
    for (const [secNum, secTitle, act, file] of [
      [2, 'General Info and Programme', 'Glossary', 'Glossary.pdf'],
      [3, 'Week 3', 'Lecture schedule Term 1', 'Lecture schedule Term 1.pdf'],
      [4, 'Observational Placement', 'Placement Briefing', 'Placement Briefing.pdf'],
      [1, 'Week 1', 'Welcome to introduction', 'Welcome.pdf'],
      [2, 'Week 2', 'Module Handbook', 'handbook.pdf'],
      [5, 'Week 5', 'Checklist & Learning Outcomes', 'checklist.pdf'],
    ] as const) {
      expect(
        classifySmartBucket(makeItem({ sectionNumber: secNum, sectionTitle: secTitle, activityName: act }), file)
      ).toBe('00 Course Info');
    }
    expect(
      classifySmartBucket(makeItem({ sectionNumber: 2, sectionTitle: 'Week 2', activityName: 'Information Theory' }), 'Information_Theory.pdf')
    ).toBe('01 Lectures');
  });

  it('routes seminars, hot questions, cheatsheets, RStudio, .qsf, and generic-folder code/data to 02 Seminars & Labs', () => {
    expect(classifySmartBucket(makeItem({ activityName: 'Seminar 3 Slides' }), 'Seminar3.pdf')).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(makeItem({ activityName: 'Answers to Hot Questions' }), 'Hot_Questions.pdf')).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(makeItem({ activityName: 'Mentimeter Q&A' }), 'menti.pdf')).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(makeItem({ activityName: 'Installing R and RStudio Troubleshooting' }), 'install.pdf')).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(makeItem({ activityName: 'R Cheatsheet' }), 'cheatsheet.pdf')).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(makeItem({ activityName: 'Survey Template' }), 'qualtrics_survey.qsf')).toBe('02 Seminars & Labs');

    // isFolderFile fix: generic folder routes code/data to 02 Seminars & Labs, hmwk to 04 Assessments, explicit CW folder stays in 04 Assessments
    const genericFolder = { kind: 'folder_file' as const, folderName: 'Week 2 Resources' };
    expect(classifySmartBucket(makeItem({ ...genericFolder, activityName: 'adelie_penguins.csv' }), 'adelie_penguins.csv')).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(makeItem({ ...genericFolder, activityName: 'Test_your_R_packages.html' }), 'Test_your_R_packages.html')).toBe('02 Seminars & Labs');
    expect(classifySmartBucket(makeItem({ ...genericFolder, activityName: 'week10hmwk_blank.Rmd' }), 'week10hmwk_blank.Rmd')).toBe('04 Assessments');
    const cwFolder = { kind: 'folder_file' as const, folderName: 'Coursework 1 materials' };
    expect(classifySmartBucket(makeItem({ ...cwFolder, activityName: 'cw1_data.csv' }), 'cw1_data.csv')).toBe('04 Assessments');
  });

  it('auto-detects academic papers & chapters into 03 Readings without false positives on Parietal / Lecture (2026)', () => {
    for (const [act, file] of [
      ['Bernard et al 2018', 'Bernard_et_al_2018.pdf'],
      ['Blascovich etal 1999', 'Blascovich etal 1999.pdf'],
      ['charmanEtAl', 'charmanEtAl2016.pdf'],
      ['Glick Fiske 1996', 'Glick Fiske 1996.pdf'],
      ['2003SearsHenry', '2003SearsHenry.pdf'],
      ['90AndersonKMurray', '90AndersonKMurray.pdf'],
      ['Chapter 06 - Memory', 'Chapter_06.pdf'],
      ['References for book', 'refs.pdf'],
    ] as const) {
      expect(classifySmartBucket(makeItem({ activityName: act }), file)).toBe('03 Readings');
    }
    // Negative cases: MUST NOT land in 03 Readings
    expect(classifySmartBucket(makeItem({ activityName: 'Parietal Cortex' }), 'Parietal_Cortex.pdf')).toBe('01 Lectures');
    expect(classifySmartBucket(makeItem({ activityName: 'Lecture 1 (2026)' }), 'Lecture1_2026.pdf')).toBe('01 Lectures');
    expect(classifySmartBucket(makeItem({ activityName: 'Slides 2026-27' }), 'Slides_2026-27.pdf')).toBe('01 Lectures');
  });

  it('eliminates "Revision" false positive on paper titles and removes single-file wrapper folders in 04 Assessments', () => {
    // Academic paper with "Revision" in title MUST NOT go to 05 Exams & Revision!
    expect(
      classifySmartBucket(
        makeItem({ sectionNumber: 5, sectionTitle: 'Week 5: Social Cognition', activityName: 'Revision and Change of Stereotypic Beliefs (1995)' }),
        'Revision and Change of Stereotypic Beliefs.pdf'
      )
    ).not.toBe('05 Exams & Revision');

    // Genuine exam/revision items DO go to 05 Exams & Revision
    expect(
      classifySmartBucket(makeItem({ sectionTitle: 'Revision Week', activityName: 'Recap' }), 'recap.pdf')
    ).toBe('05 Exams & Revision');
    expect(
      classifySmartBucket(makeItem({ activityName: 'Exam Revision Slides' }), 'revision_slides.pdf')
    ).toBe('05 Exams & Revision');

    // Single-file assessments NEVER create `.Rmd/` or `.csv/` wrapper folders
    expect(
      plan({ activityName: 'Week2_homework_blank.Rmd' }, 'Week2_homework_blank.Rmd').relativePath
    ).toBe(`${ROOT}/04 Assessments/Week2_homework_blank.Rmd`);
    expect(
      plan({ activityName: 'homework4_data.csv' }, 'homework4_data.csv').relativePath
    ).toBe(`${ROOT}/04 Assessments/homework4_data.csv`);
    expect(
      plan({ activityName: 'week10hmwk_blank.Rmd' }, 'week10hmwk_blank.Rmd').relativePath
    ).toBe(`${ROOT}/04 Assessments/week10hmwk_blank.Rmd`);
    // Multi-file containers STILL get their unit folder
    expect(
      plan({ kind: 'assign_intro', folderName: 'Coursework 1', activityName: 'Brief' }, 'Brief.pdf').relativePath
    ).toBe(`${ROOT}/04 Assessments/Coursework 1/Brief.pdf`);
  });

  it('standardizes 01 Lectures to Week NN - CODE - Title.pdf and fixes all normalizer & truncation edge cases', () => {
    expect(
      plan({ sectionNumber: 1, sectionTitle: 'Week 1: Machine Reasoning', activityName: 'Machine Reasoning' }, 'intro.pdf').filename
    ).toBe('Week 01 - MODU0047 - Machine Reasoning.pdf');

    // Zero double week tags
    expect(
      plan({ sectionNumber: 6, sectionTitle: 'Week 6: Recap', activityName: 'W06 - Week 05-06 - Recap' }, 'recap.pdf').filename
    ).toBe('Week 05-06 - MODU0047 - Recap.pdf');
    expect(
      plan({ sectionNumber: 5, sectionTitle: 'Week 5: Logic', activityName: 'W05 - Week-5 Lecture' }, 'lec5.pdf').filename
    ).toBe('Week 05 - MODU0047 - Lecture.pdf');

    // Full dates stripped BEFORE lecture number extraction (never `Lecture 06`!)
    const dated = normalizeLectureFilename({
      resolvedFilename: 'slides.pdf',
      activityName: 'Week 1 - Lecture 06/10/2026',
      kind: 'resource',
      courseCodes: ['MODU0047'],
      sectionWeek: 1,
    });
    expect(dated).not.toContain('Lecture 06');

    // (pdf version) / (pptx format) stripped cleanly; mathematical PDF preserved!
    expect(
      normalizeLectureFilename({
        resolvedFilename: 'Lecture_1_(pdf_version).pdf',
        activityName: 'Lecture 1 (pdf version)',
        kind: 'resource',
        courseCodes: [],
        sectionWeek: 1,
      })
    ).toBe('Lecture 01.pdf');
    expect(
      normalizeLectureFilename({
        resolvedFilename: 'Normal_PDF_and_CDF.pdf',
        activityName: 'Normal PDF and CDF',
        kind: 'resource',
        courseCodes: [],
        sectionWeek: null,
      })
    ).toBe('Normal PDF and CDF.pdf');

    // CW1.1 / CW1.2 preserved cleanly
    expect(
      normalizeLectureFilename({
        resolvedFilename: 'CW1.1_Brief.pdf',
        activityName: 'CW1.1 Brief',
        kind: 'resource',
        courseCodes: [],
        sectionWeek: null,
      })
    ).toBe('Coursework 1.1 - Brief.pdf');

    // Possessive punctuation + (v2) + Assignment suffix + inner paren whitespace
    const poss = normalizeLectureFilename({
      resolvedFilename: 'article.pdf',
      activityName: "Catherine Barrows' copy, October 2019 (v2) Assignment",
      kind: 'resource',
      courseCodes: [],
      sectionWeek: null,
    });
    expect(poss).not.toContain("' ,");
    expect(poss).not.toContain('Assignment');
    expect(poss).not.toContain('(v2)');
    expect(poss).toContain("Catherine Barrows' copy");

    // .qsf preserved
    expect(mustKeepOriginalFilename('survey_v1.qsf', 'Survey File')).toBe(true);
    expect(
      normalizeLectureFilename({
        resolvedFilename: 'survey_v1.qsf',
        activityName: 'Survey File',
        kind: 'resource',
        courseCodes: [],
        sectionWeek: null,
      })
    ).toBe('survey_v1.qsf');

    // Word-boundary filename truncation (never mid-word like `Discussio.pdf` or `Categoris.pdf`)
    const truncated = sanitizePathSegment(
      'Long Discussion of Categorisation and Developmental Pathways.pdf',
      { isFile: true, maxLength: 32 }
    );
    expect(truncated.length).toBeLessThanOrEqual(32);
    expect(truncated.endsWith('.pdf')).toBe(true);
    expect(truncated).not.toMatch(/Discussio\.pdf|Categoris\.pdf|Developmen\.pdf/);
    expect(truncated).toBe('Long Discussion of.pdf');

    expect(MAX_LOCAL_RELATIVE_PATH_LENGTH).toBe(160);
    const clamped = clampRelativePath(
      '2026-27/MODU0047 - Machine Reasoning/01 Lectures/Week 01 - MODU0047 - Very Long Lecture Title About Categorisation and Development.pdf',
      95,
      65,
      2
    );
    expect(clamped.length).toBeLessThanOrEqual(95);
    expect(clamped).not.toMatch(/Categoris\.pdf|Developmen\.pdf/);
  });
});

// ---------------------------------------------------------------------------
// 4. Same-Folder SHA-256 Content Deduplication
// ---------------------------------------------------------------------------

describe('v0.2.3: Same-folder SHA-256 deduplication (no _rid / _Ally duplicates)', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  it('skips byte-identical duplicate linked with two resource IDs in the same folder while keeping distinct content', async () => {
    const adapter = new MemoryAdapter();
    const sameHtml = new TextEncoder().encode('<!doctype html><html><body>Practical Solutions</body></html>');
    const diffHtml = new TextEncoder().encode('<!doctype html><html><body>Different Practical Version 2</body></html>');

    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK1"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([{ error: false, data: { courses: [{ id: 501, fullname: COURSE_CREDIT.fullname, shortname: COURSE_CREDIT.shortname, hidden: false }], nextoffset: 1 } }]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: [{ id: 1, number: 2, title: 'Week 2: Practical', cmlist: [601, 602, 603] }],
                cm: [
                  { id: 601, name: 'Week 2 Solutions', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=601', visible: true },
                  { id: 602, name: 'Week 2 Solutions', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=602', visible: true },
                  { id: 603, name: 'Week 2 Solutions', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=603', visible: true },
                ],
              }),
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      if (url.includes('id=601') || url.includes('id=602')) {
        return new Response(sameHtml, {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="Week2_practical_solutions.html"', 'content-type': 'text/html' },
        });
      }
      if (url.includes('id=603')) {
        return new Response(diffHtml, {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="Week2_practical_solutions.html"', 'content-type': 'text/html' },
        });
      }
      return new Response('404', { status: 404 });
    });

    const res = await new SyncEngine({
      config: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, allyEnabled: false, discoveredCourses: [COURSE_CREDIT] },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync' });

    const paths = [...adapter.files.keys()];
    expect(paths).toHaveLength(2);
    expect(paths.some((p) => p.includes('_rid602'))).toBe(false);
    expect(paths.some((p) => p.includes('_rid603'))).toBe(true);
    expect(res.skippedCount).toBe(1);
    expect(res.newFilesCount).toBe(2);
    const entries = await getJournalByCourse(501);
    expect(entries).toHaveLength(3);
  });

  it('never writes _Ally.pdf alongside an active native PDF in pdf_unified mode', async () => {
    const adapter = new MemoryAdapter();
    const pptBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
    const nativePdf = new TextEncoder().encode('%PDF-1.7 Clinical Psychology native');

    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK1"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([{ error: false, data: { courses: [{ id: 501, fullname: COURSE_CREDIT.fullname, shortname: COURSE_CREDIT.shortname, hidden: false }], nextoffset: 1 } }]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: [{ id: 1, number: 1, title: 'Week 1: Clinical', cmlist: [701, 702] }],
                cm: [
                  { id: 701, name: 'Clinical Psychology', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=701', visible: true },
                  { id: 702, name: 'Clinical Psychology', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=702', visible: true },
                ],
              }),
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      if (url.includes('id=701')) {
        return new Response(nativePdf, {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="Clinical_Psychology_PDF.pdf"', 'content-type': 'application/pdf' },
        });
      }
      if (url.includes('id=702')) {
        return new Response(pptBytes, {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="Clinical_Psychology_Slides_v1.pptx"', 'content-type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
        });
      }
      return new Response('404', { status: 404 });
    });

    await new SyncEngine({
      config: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, fileFormatMode: 'pdf_unified', discoveredCourses: [COURSE_CREDIT] },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync' });

    const paths = [...adapter.files.keys()];
    expect(paths).toHaveLength(1);
    expect(paths.some((p) => p.includes('_Ally'))).toBe(false);
    expect((await getJournalEntry('rid:702'))?.pdfUnification).toBe('unified_by_native_pdf');
  });
});

// ---------------------------------------------------------------------------
// 5. P0 / P1 / P2 Audit Fixes
// ---------------------------------------------------------------------------

describe('v0.2.3: P0/P1/P2 correctness & reliability fixes', () => {
  it('P0-2: openValidatedDownloadStream rethrows SyncAuthError instead of swallowing it', async () => {
    const authFetch = vi.fn(async () => {
      throw new SyncAuthError('needs_login', 'https://moodle.ucl.ac.uk/login/index.php', 'Session expired');
    });
    await expect(
      openValidatedDownloadStream({
        url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=1',
        fetchImpl: authFetch as unknown as typeof fetch,
      })
    ).rejects.toBeInstanceOf(SyncAuthError);
  });

  it('P0-2: moodleBridgeClient handles needs_verification, guards status=0 without RangeError, and skips redirect resolver for HEAD/manual', async () => {
    const resolveRedirectUrl = vi.fn(async (url: string) =>
      url.includes('/opaque')
        ? { ok: false as const, reason: 'needs_verification' as const, error: 'Cloudflare check' }
        : { ok: false as const, error: 'Not a redirect' }
    );
    let connectListener: ((port: chrome.runtime.Port) => void) | null = null;
    const msgListeners: Array<(msg: any) => void> = [];
    const posted: any[] = [];
    const fakePort = {
      name: '',
      postMessage: (msg: any) => {
        posted.push(msg);
        if (msg.type === 'FETCH' && msg.url.includes('/bad-status')) {
          setTimeout(() => {
            for (const fn of msgListeners) {
              fn({
                type: 'HEAD',
                reqId: msg.reqId,
                status: 0,
                statusText: '',
                url: msg.url,
                responseType: 'basic',
                redirected: false,
                headers: [],
              });
            }
          }, 0);
        } else if (msg.type === 'FETCH' && msg.url.includes('/opaque')) {
          setTimeout(() => {
            for (const fn of msgListeners) {
              fn({
                type: 'ERROR',
                reqId: msg.reqId,
                name: 'TypeError',
                message: 'Failed to fetch',
              });
            }
          }, 0);
        }
      },
      disconnect: vi.fn(),
      onMessage: { addListener: (fn: any) => msgListeners.push(fn), removeListener: vi.fn() },
      onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
    };

    const session = createMoodleBridgeSession({
      ensureBridge: async (bridgeId) => {
        fakePort.name = `coursesync-moodle-bridge:${bridgeId}`;
        setTimeout(() => connectListener?.(fakePort as unknown as chrome.runtime.Port), 0);
        return { ok: true, tabId: 1 };
      },
      releaseBridge: async () => {},
      resolveRedirectUrl,
      onConnectAdd: (fn) => {
        connectListener = fn;
      },
      onConnectRemove: () => {
        connectListener = null;
      },
    });

    try {
      // Invalid status 0 rejects cleanly (NOT uncaught RangeError)
      await expect(session.fetch('https://moodle.ucl.ac.uk/bad-status')).rejects.toThrow(/Invalid HTTP status 0/i);
      resolveRedirectUrl.mockClear();

      // GET with cross-origin redirect TypeError invokes resolveRedirectUrl -> maps needs_verification to SyncAuthError
      await expect(session.fetch('https://moodle.ucl.ac.uk/opaque')).rejects.toMatchObject({
        name: 'SyncAuthError',
        reason: 'needs_verification',
      });
      expect(resolveRedirectUrl).toHaveBeenCalledTimes(1);

      // HEAD and redirect:'manual' NEVER invoke resolveRedirectUrl
      resolveRedirectUrl.mockClear();
      await expect(session.fetch('https://moodle.ucl.ac.uk/opaque', { method: 'HEAD' })).rejects.toThrow();
      await expect(session.fetch('https://moodle.ucl.ac.uk/opaque', { redirect: 'manual' })).rejects.toThrow();
      expect(resolveRedirectUrl).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it('P0-3/4: moodleBridge rejects userid:0, uses consume-once DOM fast-path, bypasses on redirect:manual, and resets timed-out MAIN channel', async () => {
    vi.resetModules();
    const origLocation = window.location;
    const origFetch = globalThis.fetch;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    // Set up Moodle page URL & DOM with valid sesskey (and verify userid:0 rejection first)
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { href: 'https://moodle.ucl.ac.uk/my/courses.php', origin: 'https://moodle.ucl.ac.uk' },
    });
    document.title = 'My courses | UCL Moodle';
    document.body.innerHTML = '<script>M.cfg={"sesskey":"LOGOUT_KEY","userid":0};</script>';

    let msgListener: ((msg: any, sender: any, sendResponse: (r: any) => void) => boolean) | null = null;
    const portMessages: any[] = [];
    const portListeners: Array<(msg: any) => void> = [];
    const mockPort = {
      postMessage: vi.fn((m: any) => portMessages.push(m)),
      disconnect: vi.fn(),
      onMessage: { addListener: (fn: any) => portListeners.push(fn) },
      onDisconnect: { addListener: vi.fn() },
    };

    (globalThis as any).chrome = {
      runtime: {
        onMessage: {
          addListener: (fn: any) => {
            msgListener = fn;
          },
        },
        connect: vi.fn(() => mockPort),
      },
    };
    const netFetch = vi.fn(async () => new Response('<html>network-body</html>', { status: 200 }));
    (globalThis as any).fetch = netFetch;

    try {
      const bridgePath = '../../src/content/moodleBridge';
      await import(/* @vite-ignore */ bridgePath);
      expect(msgListener).toBeTruthy();

      const ping = () =>
        new Promise<any>((resolve) => {
          msgListener!({ type: 'MOODLE_BRIDGE_PING' }, {}, resolve);
        });

      // Logged-out page ("userid":0) MUST return hasSesskey: false
      const loggedOutPing = await ping();
      expect(loggedOutPing.hasSesskey).toBe(false);

      // Logged-in page ("userid":42) returns hasSesskey: true
      document.body.innerHTML = '<script>M.cfg={"sesskey":"VALID_KEY","userid":42};</script>';
      const loggedInPing = await ping();
      expect(loggedInPing.hasSesskey).toBe(true);

      // Connect bridge port
      await new Promise<void>((resolve) => {
        msgListener!({ type: 'MOODLE_BRIDGE_CONNECT', bridgeId: 'b1' }, {}, () => resolve());
      });

      // 1. redirect:'manual' bypasses DOM fast-path and hits network fetch!
      portMessages.length = 0;
      portListeners[0]({
        type: 'FETCH',
        reqId: 'r-manual',
        url: 'https://moodle.ucl.ac.uk/my/courses.php',
        method: 'GET',
        redirect: 'manual',
      });
      await new Promise((r) => setTimeout(r, 1150)); // allows 1s MAIN ping timeout -> channel reset -> fallback fetch
      expect(netFetch).toHaveBeenCalledTimes(1);

      // 2. First normal GET consumes the freshly-loaded DOM fast-path (ZERO additional network fetch!)
      portMessages.length = 0;
      portListeners[0]({
        type: 'FETCH',
        reqId: 'r-dom-1',
        url: 'https://moodle.ucl.ac.uk/my/courses.php',
        method: 'GET',
        redirect: 'follow',
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(netFetch).toHaveBeenCalledTimes(1);
      expect(portMessages.some((m) => m.reqId === 'r-dom-1' && m.type === 'HEAD' && m.status === 200)).toBe(true);
      expect(portMessages.some((m) => m.reqId === 'r-dom-1' && m.type === 'END')).toBe(true);

      // 3. Second normal GET to the exact same URL MUST NOT reuse DOM fast-path (consume-once!)
      // Intercept window.postMessage now to prove cachedMainChannel was reset after timeout and re-created!
      let mainBoundCount = 0;
      const postMsgSpy = vi.spyOn(window, 'postMessage').mockImplementation(((data: any, _origin: any, transfer?: Transferable[]) => {
        if (data?.type !== '__COURSESYNC_MAIN_BRIDGE_PORT__') return;
        mainBoundCount++;
        const port2 = transfer?.[0] as MessagePort | undefined;
        if (!port2) return;
        port2.onmessage = (me) => {
          const d = me.data;
          if (d?.type === 'PING') port2.postMessage({ type: 'PONG', reqId: d.reqId });
          else if (d?.type === 'FETCH') {
            port2.postMessage({
              type: 'HEAD',
              reqId: d.reqId,
              status: 200,
              statusText: 'OK',
              url: d.url,
              responseType: 'basic',
              redirected: false,
              headers: [['content-type', 'text/html']],
            });
            port2.postMessage({ type: 'END', reqId: d.reqId });
          }
        };
      }) as any);
      try {
        portMessages.length = 0;
        portListeners[0]({
          type: 'FETCH',
          reqId: 'r-dom-2',
          url: 'https://moodle.ucl.ac.uk/my/courses.php',
          method: 'GET',
          redirect: 'follow',
        });
        await new Promise((r) => setTimeout(r, 80));
        expect(mainBoundCount).toBe(1);
        expect(portMessages.some((m) => m.reqId === 'r-dom-2' && m.type === 'END')).toBe(true);
      } finally {
        postMsgSpy.mockRestore();
      }
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: origLocation });
      (globalThis as any).fetch = origFetch;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('P1: DownloadsAdapter throws non-AbortError DownloadUserCanceledError on USER_CANCELED', async () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:test-url');
    URL.revokeObjectURL = vi.fn();
    try {
      const adapter = new DownloadsAdapter('UCL_Moodle_Sync', {
        setDownloadsUi: vi.fn(async () => {}),
        searchDownloadExists: vi.fn(async () => true),
        downloadBlob: vi.fn(async () => ({
          downloadId: 1,
          state: 'interrupted' as const,
          error: 'USER_CANCELED',
        })),
      });
      const source: StreamSource = {
        headerChunk: new TextEncoder().encode('%PDF-1.7 test'),
        restStream: null,
        expectedBytes: 13,
        mimeType: 'application/pdf',
      };
      try {
        await adapter.writeStream('a/b.pdf', source);
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(DownloadUserCanceledError);
        expect((err as Error).name).not.toBe('AbortError');
        expect((err as Error).message).toContain('Ask where to save each file');
      }
      expect(safeRootSubfolder('CON')).toBe('CON_dir');
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('P1: FsaaAdapter.fileExists propagates NotAllowedError and SyncEngine halts mid-sync with needs_folder_permission', async () => {
    const permErr = new DOMException('Permission revoked', 'NotAllowedError');
    const fakeRoot = {
      getDirectoryHandle: vi.fn(async () => {
        throw permErr;
      }),
      getFileHandle: vi.fn(async () => {
        throw permErr;
      }),
    } as unknown as FileSystemDirectoryHandle;

    const fsaa = new FsaaAdapter(fakeRoot);
    await expect(fsaa.fileExists('2026-27/a.pdf')).rejects.toThrow();

    await clearAllDbStores();
    const adapter = new MemoryAdapter();
    adapter.failOnWrite = permErr;
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK1"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([{ error: false, data: { courses: [{ id: 501, fullname: COURSE_CREDIT.fullname, shortname: COURSE_CREDIT.shortname, hidden: false }], nextoffset: 1 } }]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([{ error: false, data: JSON.stringify({ section: [{ id: 1, number: 1, title: 'Week 1', cmlist: [801] }], cm: [{ id: 801, name: 'Lec 1', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=801', visible: true }] }) }]),
          { status: 200 }
        );
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      return new Response(new TextEncoder().encode('%PDF-1.7 hi'), {
        status: 200,
        headers: { 'content-disposition': 'attachment; filename="Lec1.pdf"', 'content-type': 'application/pdf' },
      });
    });

    const res = await new SyncEngine({
      config: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, allyEnabled: false, discoveredCourses: [COURSE_CREDIT] },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync' });
    expect(res.status).toBe('needs_folder_permission');
  });

  it('P1: GoogleDriveAdapter retries 5xx POST creates idempotently and treats 403 in checkReady as NO_FOLDER', async () => {
    // 1. 403 -> NO_FOLDER
    const fetch403 = vi.fn(async () => new Response('Forbidden', { status: 403 }));
    const drive403 = new GoogleDriveAdapter({
      rootFolderId: 'root123',
      tokenProvider: { getAccessToken: async () => 'tok', invalidateAccessToken: async () => {} },
      fetchImpl: fetch403 as unknown as typeof fetch,
    });
    expect(await drive403.checkReady()).toMatchObject({ ready: false, reason: 'NO_FOLDER' });

    // 2. 503 on POST createFolder -> retries and finds/creates folder cleanly via writeText
    let folderPosts = 0;
    const fetch500 = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.includes('/upload/drive/v3/files')) {
        return new Response(JSON.stringify({ id: 'file-1', size: '5' }), { status: 200 });
      }
      if (init?.method === 'POST' && url.includes('/drive/v3/files')) {
        folderPosts++;
        if (folderPosts === 1) return new Response('Backend Error', { status: 503 });
        return new Response(JSON.stringify({ id: 'folder-created-1' }), { status: 200 });
      }
      if (url.includes('/drive/v3/files?')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: 'root123', capabilities: { canAddChildren: true } }), { status: 200 });
    });
    const driveRetry = new GoogleDriveAdapter({
      rootFolderId: 'root123',
      tokenProvider: { getAccessToken: async () => 'tok', invalidateAccessToken: async () => {} },
      fetchImpl: fetch500 as unknown as typeof fetch,
    });
    const written = await driveRetry.writeText('2026-27/INDEX.md', 'hello');
    expect(written.remoteId).toBe('file-1');
    expect(folderPosts).toBe(2);
  });

  it('P1: AllyClient isSameContentPair matches identical companion stems & preserves valid JWT on transient 5xx refresh', async () => {
    expect(
      isSameContentPair(
        { filename: 'Lecture 3 Notes.docx', activityName: 'Lecture 3 Notes', folderName: null, kind: 'resource' },
        { filename: 'Lecture 3 Notes.pdf', activityName: 'Lecture 3 Notes', folderName: null, kind: 'resource' }
      )
    ).toBe(true);
    expect(
      isSameContentPair(
        { filename: 'Lecture 3.pptx', activityName: 'Lecture 3', folderName: null, kind: 'resource' },
        { filename: 'Lecture 3 Notes.pdf', activityName: 'Lecture 3 Notes', folderName: null, kind: 'resource' }
      )
    ).toBe(false);

    // Valid JWT expiring in 20s (< 60s proactive buffer, > 5s minimum usability)
    const expSec = Math.floor(Date.now() / 1000) + 20;
    const payload = btoa(JSON.stringify({ exp: expSec })).replace(/=+$/, '');
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
    const ctx: AllyCourseContext = {
      courseId: 501,
      baseUrl: 'https://prod-eu-central-1.ally.ac',
      clientId: 'c1',
      jwt,
      fileResources: {},
      folderFiles: {},
      assignmentFiles: {},
      domContentHashes: {},
    };

    const allyFetch = vi.fn(async () =>
      new Response(JSON.stringify({ status: 'READY', url: 'https://s3.eu-central-1.amazonaws.com/ally/doc.pdf' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    const res = await requestAllyTaggedPdfUrl({
      ctx,
      contentHash: 'hash123',
      originalBytes: 1024,
      refreshCourseContext: async () => {
        throw new SyncNetworkError('Transient 503');
      },
      fetchImpl: allyFetch as unknown as typeof fetch,
    });
    expect(res.ok).toBe(true);
  });

  it('P1: courseParser strips .accesshide labels, validates book chapter id, and records sub-crawl errors', async () => {
    const html = `
      <div id="region-main">
        <li id="section-1" class="section">
          <h3 class="sectionname">Week 1</h3>
          <a href="https://moodle.ucl.ac.uk/mod/folder/view.php?id=10">Readings <span class="accesshide"> Folder</span></a>
          <a href="https://moodle.ucl.ac.uk/mod/assign/view.php?id=20">Coursework 1 <span class="accesshide"> Assignment</span></a>
        </li>
      </div>`;
    const { folderPages, assignPages } = extractLinksFromCourseHtml(html, 501, { number: 0, title: 'General' }, false);
    expect(folderPages[0]?.name).toBe('Readings');
    expect(assignPages[0]?.name).toBe('Coursework 1');

    const bookHtml = `
      <div class="block_book_toc">
        <a href="https://moodle.ucl.ac.uk/mod/book/view.php?id=42&chapterid=101">Ch 1</a>
        <a href="https://moodle.ucl.ac.uk/mod/book/view.php?id=99&chapterid=202">Other Book</a>
      </div>`;
    const chapters = extractBookChapterUrls(bookHtml, 'https://moodle.ucl.ac.uk/mod/book/view.php?id=42');
    expect(chapters).toHaveLength(1);
    expect(chapters[0]).toContain('id=42');

    // Sub-crawl SyncNetworkError is recorded on parsed result
    const failingSubFetch = vi.fn(async (url: string) => {
      if (url.includes('/mod/folder/view.php')) throw new SyncNetworkError('Folder timeout');
      return new Response('<html><div id="region-main"></div></html>', { status: 200 });
    });
    const parsed = await parseCourse({
      courseId: COURSE_CREDIT.id,
      includeAssignmentFeedback: false,
      ajax: {
        call: vi.fn(async () => ({
          section: [{ id: 1, number: 1, title: 'Week 1', cmlist: [10] }],
          cm: [{ id: 10, name: 'Readings', module: 'folder', url: 'https://moodle.ucl.ac.uk/mod/folder/view.php?id=10', visible: true }],
        })),
      } as any,
      fetchImpl: failingSubFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    });
    expect(parsed.hadNetworkError).toBe(true);
    expect(parsed.subCrawlErrors?.length ?? 0).toBeGreaterThanOrEqual(1);
  });

  it('P0/P2: SW cleans completed redirect probe orphans, guards byExtensionId, rejects evil host, cancels Offscreen before closing tab, and returns false on unknown message', async () => {
    vi.resetModules();
    const h = makeSwHarness({
      [STORAGE_KEYS.CONFIG]: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, discoveredCourses: [COURSE_CREDIT] },
    });
    await import('../../src/background/serviceWorker');

    // Unknown message returns unhandled (false)
    const unknownRes = await h.send({ type: 'NOT_A_REAL_MESSAGE' });
    expect(unknownRes).toEqual({ __unhandled: true });

    // Downloads UI suppression persists in chrome.storage.session via real `{ enabled: false/true }` RPC
    // Wait for cold-boot restoreDownloadsUiIfIdle() to settle first so we test the RPC itself (never a race).
    await new Promise((r) => setTimeout(r, 20));
    await h.send({ type: 'RPC_SET_DOWNLOADS_UI', enabled: false });
    expect(h.session.data.get(STORAGE_KEYS.DOWNLOADS_UI_SUPPRESSED)).toBe(true);
    expect(h.chrome.downloads.setUiOptions).toHaveBeenLastCalledWith({ enabled: false });
    await h.send({ type: 'RPC_SET_DOWNLOADS_UI', enabled: true });
    expect(h.session.data.get(STORAGE_KEYS.DOWNLOADS_UI_SUPPRESSED)).toBeFalsy();
    expect(h.chrome.downloads.setUiOptions).toHaveBeenLastCalledWith({ enabled: true });

    // UI_CLEAR_CACHE strips assignedFolderName alongside sectionFolderNames & pinnedSmartRoot
    await h.local.set({
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        discoveredCourses: [COURSE_CREDIT],
        coursePreferences: {
          501: {
            courseId: 501,
            enabled: true,
            pinnedSmartRoot: '2026-27/MODU0047 - Machine Reasoning',
            assignedFolderName: '01_MODU0047',
            sectionFolderNames: { 'id:1': 'Week 01 - Intro' },
          },
        },
      },
    });
    const clearRes = await h.send({ type: 'UI_CLEAR_CACHE' });
    expect(clearRes.ok).toBe(true);
    expect(clearRes.config.coursePreferences[501].assignedFolderName).toBeUndefined();
    expect(clearRes.config.coursePreferences[501].pinnedSmartRoot).toBeUndefined();
    expect(clearRes.config.coursePreferences[501].sectionFolderNames).toBeUndefined();

    // Offline in RPC_ENSURE_MOODLE_BRIDGE returns network error WITHOUT fake reason:'needs_login'
    const origOnLine = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    try {
      const offlineBridge = await h.send({ type: 'RPC_ENSURE_MOODLE_BRIDGE', bridgeId: 'b-offline' });
      expect(offlineBridge.ok).toBe(false);
      expect(offlineBridge.reason).toBeUndefined();
    } finally {
      if (origOnLine) Object.defineProperty(Navigator.prototype, 'onLine', origOnLine);
      else delete (navigator as any).onLine;
    }

    // Redirect resolver: saveAs=false, foreign extension download ignored, in_progress->complete race BEFORE cancel()
    // still triggers search() -> removeFile(301) -> erase(301), and evil redirect host is rejected.
    h.chrome.downloads.download.mockImplementationOnce((opts: any, cb?: (id: number) => void) => {
      expect(opts.saveAs).toBe(false);
      const id = 301;
      // Foreign download fires first -> MUST NOT be cancelled!
      h.downloadsOnCreated.listeners[0]({
        id: 999,
        url: 'https://other.example/manual.zip',
        byExtensionId: 'other-extension',
      });
      // Starts as in_progress at onCreated, then completes BEFORE cancel() runs!
      h.downloadItems.set(id, {
        id,
        url: opts.url,
        finalUrl: 'https://ucl-files.s3.eu-west-2.amazonaws.com/bucket/file.pdf',
        state: 'in_progress',
        exists: true,
        byExtensionId: 'ext-v023-test',
      });
      h.chrome.downloads.cancel.mockImplementationOnce((cancelId: number, cancelCb?: () => void) => {
        const it = h.downloadItems.get(cancelId);
        if (it) it.state = 'complete'; // simulates fast file completing before cancel reached IO thread
        cancelCb?.();
        return Promise.resolve();
      });
      cb?.(id);
      setTimeout(() => {
        h.downloadsOnCreated.listeners[0](h.downloadItems.get(id));
      }, 0);
      return Promise.resolve(id);
    });

    const okRedirect = await h.send({
      type: 'RPC_RESOLVE_MOODLE_REDIRECT_URL',
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=1',
    });
    expect(okRedirect.ok).toBe(true);
    expect(okRedirect.finalUrl).toContain('s3.eu-west-2.amazonaws.com');
    expect(h.chrome.downloads.cancel).not.toHaveBeenCalledWith(999);
    expect(h.chrome.downloads.cancel).toHaveBeenCalledWith(301, expect.any(Function));
    expect(h.chrome.downloads.search).toHaveBeenCalledWith({ id: 301 }, expect.any(Function));
    expect(h.chrome.downloads.removeFile).toHaveBeenCalledWith(301, expect.any(Function));
    expect(h.chrome.downloads.erase).toHaveBeenCalledWith({ id: 301 }, expect.any(Function));

    // Late onChanged(state: complete) for a resolving probe id also calls removeFile + erase
    h.chrome.downloads.removeFile.mockClear();
    h.downloadsOnChanged.listeners[0]({ id: 301, state: { current: 'complete' } });
    expect(h.chrome.downloads.removeFile).toHaveBeenCalledWith(301, expect.any(Function));

    // Evil redirect host rejected
    h.chrome.downloads.download.mockImplementationOnce((_opts: any, cb?: (id: number) => void) => {
      const id = 302;
      h.downloadItems.set(id, {
        id,
        url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=2',
        finalUrl: 'https://evil.example/steal.pdf',
        state: 'in_progress',
        byExtensionId: 'ext-v023-test',
      });
      cb?.(id);
      setTimeout(() => {
        h.downloadsOnCreated.listeners[0](h.downloadItems.get(id));
      }, 0);
      return Promise.resolve(id);
    });
    const badRedirect = await h.send({
      type: 'RPC_RESOLVE_MOODLE_REDIRECT_URL',
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=2',
    });
    expect(badRedirect.ok).toBe(false);

    // UI_CANCEL_SYNC cancels Offscreen BEFORE releasing bridge tab, and healStuckProgress does not close tab while active
    await h.session.set({ [STORAGE_KEYS.BRIDGE_TAB_ID]: 777 });
    h.setOffscreen(true, true);
    await h.session.set({
      [STORAGE_KEYS.PROGRESS]: { ...INITIAL_PROGRESS, status: 'running', mode: 'sync' },
    });
    await h.send({ type: 'UI_GET_STATE' });
    expect(h.chrome.tabs.remove).not.toHaveBeenCalled();

    h.callOrder.length = 0;
    await h.send({ type: 'UI_CANCEL_SYNC' });
    const cancelIdx = h.callOrder.indexOf('offscreen:OFFSCREEN_CANCEL_SYNC');
    const removeIdx = h.callOrder.indexOf('tabs.remove:777');
    expect(cancelIdx).toBeGreaterThanOrEqual(0);
    expect(removeIdx).toBeGreaterThan(cancelIdx);

    // scan mode & disabled schedule do NOT schedule ALARM_OFFLINE_RETRY
    h.alarms.clear();
    await h.send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'scan-net-err',
      hadNetworkError: true,
      result: { ...INITIAL_PROGRESS, status: 'idle', mode: 'scan' },
    });
    expect(h.alarms.has(ALARM_OFFLINE_RETRY)).toBe(false);
  });

  it('UI fixes: hides Open UCL Moodle on disk-full error, shows OptionsApp partial_error & folder banners, aligns Popup Phase B Ally count', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    let mockProgress: SyncProgressState = {
      ...INITIAL_PROGRESS,
      status: 'error',
      errorMessage: 'Local disk space is full. Free up space and retry.',
    };
    const sendMessage = vi.fn(async (msg: UiToSwMessage) => {
      if (msg.type === 'UI_GET_STATE') {
        return {
          config: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, discoveredCourses: [COURSE_CREDIT] },
          progress: mockProgress,
          nextScheduledAt: null,
        };
      }
      return { ok: true };
    });
    (globalThis as any).chrome = {
      runtime: { sendMessage, openOptionsPage: vi.fn(), getManifest: () => ({ version: '0.2.3' }) },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    };

    try {
      // Popup hides Open UCL Moodle on disk-full error
      await act(async () => {
        root.render(<PopupApp />);
      });
      expect(container.textContent).toContain('Local disk space is full');
      expect(container.textContent).not.toContain('Open UCL Moodle');

      // Popup aligns Phase B Ally count in header when newFilesCount=0, updatedFilesCount=0, allyPdfsCount=2
      mockProgress = {
        ...INITIAL_PROGRESS,
        status: 'up_to_date',
        newFilesCount: 0,
        updatedFilesCount: 0,
        allyPdfsCount: 2,
        lastSuccessAt: Date.now(),
        courseSummaries: [
          {
            courseId: 501,
            courseCode: 'MODU0047',
            courseTitle: 'Machine Reasoning',
            newFilesCount: 2,
            files: ['a.pdf', 'b.pdf'],
          },
        ],
      };
      await act(async () => {
        root.unmount();
      });
      const root2 = createRoot(container);
      await act(async () => {
        root2.render(<PopupApp />);
      });
      expect(container.textContent).toContain('2 new files');
      await act(async () => {
        root2.unmount();
      });

      // OptionsApp renders partial_error WITHOUT errorMessage AND hides Open UCL Moodle on disk-full
      mockProgress = {
        ...INITIAL_PROGRESS,
        status: 'partial_error',
        errorCount: 3,
        errorMessage: null,
      };
      const root3 = createRoot(container);
      await act(async () => {
        root3.render(<OptionsApp />);
      });
      expect(container.textContent).toContain('Sync finished with some errors');
      expect(container.textContent).toContain('3 failed item(s)');
      await act(async () => {
        root3.unmount();
      });

      // OptionsApp renders needs_folder_selection banner from progress.status
      mockProgress = {
        ...INITIAL_PROGRESS,
        status: 'needs_folder_selection',
        errorMessage: 'Folder missing.',
      };
      const root4 = createRoot(container);
      await act(async () => {
        root4.render(<OptionsApp />);
      });
      expect(container.textContent).toContain('Local folder unavailable');
      await act(async () => {
        root4.unmount();
      });
    } finally {
      container.remove();
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Deep-Review Edge-Case & Timing Regression Fixes
// ---------------------------------------------------------------------------

describe('v0.2.3 deep-review edge-case fixes', () => {
  const ROOT = '2026-27/MODU0047 - Machine Reasoning';
  const plan = (
    itemOver: Partial<DiscoveredItem>,
    filename: string,
    extra: Record<string, unknown> = {},
    course: DiscoveredCourse = COURSE_CREDIT
  ) =>
    organizeItemPath({
      course,
      courseRootFolder: ROOT,
      item: makeItem(itemOver),
      resolvedFilename: filename,
      preset: 'smart_hierarchy',
      candidateNumber: '',
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: MAX_LOCAL_RELATIVE_PATH_LENGTH,
      maxSegmentLength: 65,
      normalizeFilenames: true,
      ...extra,
    });

  it('smartHierarchy handles week-prefixed papers, papers inside Lecture folders, Unicode authors, and dated topic lectures without false positives', () => {
    // Papers prefixed with Week/W still go to 03 Readings
    expect(
      classifySmartBucket(
        makeItem({ sectionTitle: 'Week 3: Social Cognition', activityName: 'Week 3 - Bernard et al 2018' }),
        'Week 3 - Bernard et al 2018.pdf'
      )
    ).toBe('03 Readings');
    expect(
      classifySmartBucket(makeItem({ activityName: 'W05 Chapter 06' }), 'W05_Chapter_06.pdf')
    ).toBe('03 Readings');
    // Paper inside a folder named "Week 3 Lecture Materials" still goes to 03 Readings
    expect(
      classifySmartBucket(
        makeItem({
          kind: 'folder_file',
          folderName: 'Week 3 Lecture Materials',
          activityName: 'Week 3 Lecture Materials',
        }),
        'Bernard et al 2018.pdf'
      )
    ).toBe('03 Readings');
    // Unicode glued author-year papers
    expect(classifySmartBucket(makeItem({ activityName: '2019GarcíaLópez' }), '2019GarcíaLópez.pdf')).toBe('03 Readings');
    expect(classifySmartBucket(makeItem({ activityName: '90Østergaard' }), '90Østergaard.pdf')).toBe('03 Readings');
    // Plural hmwks -> 04 Assessments
    expect(classifySmartBucket(makeItem({ activityName: 'Term 1 Hmwks' }), 'hmwks.pdf')).toBe('04 Assessments');
    // Revision paper title WITHOUT year still NEVER lands in 05 Exams & Revision
    expect(
      classifySmartBucket(
        makeItem({
          sectionNumber: 5,
          sectionTitle: 'Week 5: Social Cognition',
          activityName: 'Revision and Change of Stereotypic Beliefs',
        }),
        'Revision and Change of Stereotypic Beliefs.pdf'
      )
    ).not.toBe('05 Exams & Revision');
    // Dated lecture slides matching section topic stay in 01 Lectures (NOT misclassified as papers!)
    expect(
      classifySmartBucket(
        makeItem({ sectionNumber: 1, sectionTitle: 'Week 1: Machine Reasoning', activityName: 'Machine Reasoning 2026' }),
        'Machine_Reasoning_2026.pdf'
      )
    ).toBe('01 Lectures');
    expect(
      classifySmartBucket(
        makeItem({ sectionNumber: 3, sectionTitle: 'Week 3: Social Cognition', activityName: 'Social Cognition (2025)' }),
        'Social_Cognition_2025.pdf'
      )
    ).toBe('01 Lectures');
  });

  it('formatSmartLectureFilename eliminates inline double week tags, unnumbered-section W01/Week 4 mixing, and cross-listed double codes', () => {
    // Inline week range emitted after Lecture NN by normalizer -> promoted cleanly, zero double week tag
    expect(
      plan(
        { sectionNumber: 6, sectionTitle: 'Week 6: Recap', activityName: 'Lecture 5 - Week 5-6 Recap' },
        'L5_W5-6_Recap.pdf'
      ).filename
    ).toBe('Week 05-06 - MODU0047 - Lecture 05 - Recap.pdf');

    // Unnumbered "Lectures" section with W01 and Week 4 files -> uniform Week NN - CODE - Title.pdf
    expect(
      plan(
        { sectionNumber: 1, sectionTitle: 'Lectures', activityName: 'W01 - Machine Reasoning' },
        'W01_Machine_Reasoning.pdf',
        { normalizeFilenames: false }
      ).filename
    ).toBe('Week 01 - MODU0047 - Machine_Reasoning.pdf');
    expect(
      plan(
        { sectionNumber: 1, sectionTitle: 'Lectures', activityName: 'W01 - Machine Reasoning' },
        'W01_Machine_Reasoning.pdf',
        { normalizeFilenames: true }
      ).filename
    ).toBe('Week 01 - MODU0047 - Machine Reasoning.pdf');
    expect(
      plan(
        { sectionNumber: 1, sectionTitle: 'Lectures', activityName: 'Week 4 - Logic' },
        'Week 4 - Logic.pdf',
        { normalizeFilenames: false }
      ).filename
    ).toBe('Week 04 - MODU0047 - Logic.pdf');

    // Cross-listed multi-code course strips secondary leading code too
    const crossListed: DiscoveredCourse = {
      ...COURSE_CREDIT,
      codes: ['MODA0001', 'MODB0002'],
      primaryCode: 'MODA0001',
    };
    expect(
      plan(
        { sectionNumber: 1, sectionTitle: 'Week 1: Intro', activityName: 'MODB0002 - Week 1 - Intro' },
        'MODB0002 - Week 1 - Intro.pdf',
        { normalizeFilenames: false },
        crossListed
      ).filename
    ).toBe('Week 01 - MODA0001 - Intro.pdf');
  });

  it('filenameNormalizer preserves possessive Presentation/PowerPoint/slides, math PDF in Probability Distribution PDF, and dotted versions', () => {
    expect(
      normalizeLectureFilename({
        resolvedFilename: 'file.pdf',
        activityName: "Catherine Barrows' Presentation, October 2019",
        kind: 'resource',
        courseCodes: [],
        sectionWeek: null,
      })
    ).toBe("Catherine Barrows' Presentation, October 2019.pdf");

    expect(
      normalizeLectureFilename({
        resolvedFilename: 'file.pdf',
        activityName: "Catherine Barrows' PowerPoint, October 2019",
        kind: 'resource',
        courseCodes: [],
        sectionWeek: null,
      })
    ).toBe("Catherine Barrows' PowerPoint, October 2019.pdf");

    expect(
      normalizeLectureFilename({
        resolvedFilename: 'file.pdf',
        activityName: "Dr Smith's updated slides",
        kind: 'resource',
        courseCodes: [],
        sectionWeek: null,
      })
    ).toBe("Dr Smith's updated slides.pdf");

    expect(
      normalizeLectureFilename({
        resolvedFilename: 'Probability_Distribution_PDF.pdf',
        activityName: 'Probability Distribution PDF',
        kind: 'resource',
        courseCodes: [],
        sectionWeek: null,
      })
    ).toBe('Probability Distribution PDF.pdf');

    // Dotted version numbers are NOT stripped as dates; US MM/DD/YYYY dates ARE stripped
    expect(
      normalizeLectureFilename({
        resolvedFilename: 'Software_1.2.24_Guide.pdf',
        activityName: 'Software 1.2.24 Guide',
        kind: 'resource',
        courseCodes: [],
        sectionWeek: null,
      })
    ).toContain('1.2.24');

    const usDated = normalizeLectureFilename({
      resolvedFilename: 'slides.pdf',
      activityName: 'Week 1 - Lecture 10/27/2026',
      kind: 'resource',
      courseCodes: [],
      sectionWeek: 1,
    });
    expect(usDated).not.toContain('Lecture 10');
  });

  it('streamPipeline skips extensionless video/* and audio/* responses by Content-Type', async () => {
    const videoFetch = vi.fn(async () =>
      new Response(new Uint8Array([0, 0, 0, 24]), {
        status: 200,
        headers: {
          'content-disposition': 'attachment; filename="recording_stream"',
          'content-type': 'video/mp4',
        },
      })
    );
    const res = await openValidatedDownloadStream({
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=999',
      fetchImpl: videoFetch as unknown as typeof fetch,
    });
    expect('skipped' in res && res.skipped).toBe('media');
  });

  it('refreshAllyCourseContext wraps raw fetch TypeError in SyncNetworkError so valid JWT is preserved', async () => {
    const failingFetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(refreshAllyCourseContext(501, failingFetch as unknown as typeof fetch)).rejects.toBeInstanceOf(
      SyncNetworkError
    );

    const expSec = Math.floor(Date.now() / 1000) + 20;
    const payload = btoa(JSON.stringify({ exp: expSec })).replace(/=+$/, '');
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
    const ctx: AllyCourseContext = {
      courseId: 501,
      baseUrl: 'https://prod-eu-central-1.ally.ac',
      clientId: 'c1',
      jwt,
      fileResources: {},
      folderFiles: {},
      assignmentFiles: {},
      domContentHashes: {},
    };
    const allyFetch = vi.fn(async () =>
      new Response(JSON.stringify({ status: 'READY', url: 'https://s3.eu-central-1.amazonaws.com/ally/doc.pdf' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    const res = await requestAllyTaggedPdfUrl({
      ctx,
      contentHash: 'hash999',
      originalBytes: 512,
      refreshCourseContext: () => refreshAllyCourseContext(501, failingFetch as unknown as typeof fetch),
      fetchImpl: allyFetch as unknown as typeof fetch,
    });
    expect(res.ok).toBe(true);
  });

  it('Ally SHA-256 deduplication in Phase A2 is 0-network append-only on Sync #2 (no repeated Ally API calls)', async () => {
    await clearAllDbStores();
    const adapter = new MemoryAdapter();
    const pptBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
    const allyPdfBytes = new TextEncoder().encode('%PDF-1.7 identical converted slides');
    const expSec = Math.floor(Date.now() / 1000) + 3600;
    const jwtPayload = btoa(JSON.stringify({ exp: expSec })).replace(/=+$/, '');
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${jwtPayload}.sig`;
    const allyCourseHtml = `<html><script>require(['filter_ally/main'],function(amd){amd.init("${jwt}","https://prod-eu-central-1.ally.ac",206);});var ally_module_maps=${JSON.stringify({ file_resources: { 901: { content: 'h901' }, 902: { content: 'h902' } } })};</script></html>`;

    let allyApiCalls = 0;
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('<html>"sesskey":"SK1"</html>', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([{ error: false, data: { courses: [{ id: 501, fullname: COURSE_CREDIT.fullname, shortname: COURSE_CREDIT.shortname, hidden: false }], nextoffset: 1 } }]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: [{ id: 1, number: 1, title: 'Week 1: Foundations', cmlist: [901, 902] }],
                cm: [
                  { id: 901, name: 'Deck A', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=901', visible: true },
                  { id: 902, name: 'Deck B', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=902', visible: true },
                ],
              }),
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/course/view.php')) return new Response(allyCourseHtml, { status: 200 });
      if (url.includes('ally.ac/api/v1/')) {
        allyApiCalls++;
        return new Response(JSON.stringify({ status: 'READY', url: 'https://s3.eu-central-1.amazonaws.com/ally/out.pdf' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('s3.eu-central-1.amazonaws.com/ally/out.pdf')) {
        return new Response(allyPdfBytes, { status: 200, headers: { 'content-type': 'application/pdf' } });
      }
      if (url.includes('id=901')) {
        return new Response(pptBytes, {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="DeckA.pptx"' },
        });
      }
      if (url.includes('id=902')) {
        return new Response(pptBytes, {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="DeckB.pptx"' },
        });
      }
      return new Response('404', { status: 404 });
    });

    const cfg: SyncConfig = {
      ...DEFAULT_CONFIG,
      courseSelectionConfirmed: true,
      fileFormatMode: 'pdf_unified',
      allyEnabled: true,
      allyAlwaysKeepCopy: false,
      discoveredCourses: [COURSE_CREDIT],
    };

    // Sync #1: writes 1 PDF and deduplicates the byte-identical 2nd Ally PDF
    await new SyncEngine({
      config: cfg,
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync' });
    expect(adapter.files.size).toBe(1);
    const callsAfterSync1 = allyApiCalls;
    expect(callsAfterSync1).toBeGreaterThanOrEqual(2);

    // Sync #2: MUST make ZERO Ally API calls (true append-only, no re-conversion loop!)
    await new SyncEngine({
      config: cfg,
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    }).run({ mode: 'sync' });
    expect(allyApiCalls).toBe(callsAfterSync1);
  });

  it('Service Worker persists DOWNLOADS_UI_SUPPRESSED across MV3 SW module restart during an active sync', async () => {
    vi.resetModules();
    const h1 = makeSwHarness({
      [STORAGE_KEYS.CONFIG]: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, discoveredCourses: [COURSE_CREDIT] },
    });
    h1.setOffscreen(true, true);
    await h1.session.set({
      [STORAGE_KEYS.PROGRESS]: { ...INITIAL_PROGRESS, status: 'running', mode: 'sync' },
    });
    await import('../../src/background/serviceWorker');
    await h1.send({ type: 'RPC_SET_DOWNLOADS_UI', enabled: false });
    expect(h1.session.data.get(STORAGE_KEYS.DOWNLOADS_UI_SUPPRESSED)).toBe(true);

    // Simulate MV3 SW restart while sync is still running, preserving session storage
    const savedSession = Object.fromEntries(h1.session.data.entries());
    vi.resetModules();
    const h2 = makeSwHarness({
      [STORAGE_KEYS.CONFIG]: { ...DEFAULT_CONFIG, courseSelectionConfirmed: true, discoveredCourses: [COURSE_CREDIT] },
    });
    for (const [k, v] of Object.entries(savedSession)) {
      h2.session.data.set(k, structuredClone(v));
    }
    h2.setOffscreen(true, true);
    await import('../../src/background/serviceWorker');
    await new Promise((r) => setTimeout(r, 20));

    // Suppression flag survived SW restart; redirect probe finishing MUST keep UI suppressed (enabled: false)!
    expect(h2.session.data.get(STORAGE_KEYS.DOWNLOADS_UI_SUPPRESSED)).toBe(true);
    h2.chrome.downloads.download.mockImplementationOnce((opts: any, cb?: (id: number) => void) => {
      const id = 405;
      h2.downloadItems.set(id, {
        id,
        url: opts.url,
        finalUrl: 'https://ucl-files.s3.eu-west-2.amazonaws.com/bucket/a.pdf',
        state: 'in_progress',
        byExtensionId: 'ext-v023-test',
      });
      cb?.(id);
      setTimeout(() => h2.downloadsOnCreated.listeners[0](h2.downloadItems.get(id)), 0);
      return Promise.resolve(id);
    });
    await h2.send({
      type: 'RPC_RESOLVE_MOODLE_REDIRECT_URL',
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=55',
    });
    expect(h2.chrome.downloads.setUiOptions).toHaveBeenLastCalledWith({ enabled: false });
  });
});
