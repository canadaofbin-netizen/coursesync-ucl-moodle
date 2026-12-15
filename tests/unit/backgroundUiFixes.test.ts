import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALARM_DAILY_SYNC,
  ALARM_WAKE_STABILIZE,
  DEFAULT_CONFIG,
  INITIAL_PROGRESS,
  OFFSCREEN_IDLE_CLOSE_MS,
  STORAGE_KEYS,
} from '../../src/shared/constants';
import type { SyncProgressState } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Minimal in-memory chrome.* fake, enough to load the real Service Worker module
// ---------------------------------------------------------------------------

type Listener = (...args: any[]) => any;

function makeEvent() {
  const listeners: Listener[] = [];
  return {
    listeners,
    addListener: (fn: Listener) => listeners.push(fn),
    removeListener: (fn: Listener) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
  };
}

function makeArea() {
  const data = new Map<string, unknown>();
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
    remove: vi.fn(async (k: string) => {
      data.delete(k);
    }),
    clear: vi.fn(async () => data.clear()),
  };
}

interface Harness {
  chrome: any;
  local: ReturnType<typeof makeArea>;
  session: ReturnType<typeof makeArea>;
  alarms: Map<string, { name: string; scheduledTime: number }>;
  state: { offscreenOpen: boolean };
  /** Handles messages the SW sends via chrome.runtime.sendMessage (i.e. to the offscreen doc). */
  offscreenHandler: ReturnType<typeof vi.fn>;
  send: (msg: unknown) => Promise<any>;
}

function createHarness(): Omit<Harness, 'send'> {
  const local = makeArea();
  const session = makeArea();
  const alarms = new Map<string, { name: string; scheduledTime: number }>();
  const state = { offscreenOpen: false };
  const offscreenHandler = vi.fn(async (_msg: any): Promise<any> => ({ ok: true, acquired: true }));

  const chrome = {
    runtime: {
      id: 'test-extension',
      onInstalled: makeEvent(),
      onStartup: makeEvent(),
      onMessage: makeEvent(),
      onMessageExternal: makeEvent(),
      onConnect: makeEvent(),
      getURL: (p: string) => `chrome-extension://test-extension/${p}`,
      getContexts: vi.fn(async () => (state.offscreenOpen ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [])),
      ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
      sendMessage: vi.fn((msg: any) => offscreenHandler(msg)),
      openOptionsPage: vi.fn(async () => {}),
    },
    storage: { local, session, onChanged: makeEvent() },
    alarms: {
      create: vi.fn(async (name: string, info: { when?: number; delayInMinutes?: number }) => {
        alarms.set(name, {
          name,
          scheduledTime: info.when ?? Date.now() + (info.delayInMinutes ?? 0) * 60_000,
        });
      }),
      clear: vi.fn(async (name: string) => alarms.delete(name)),
      clearAll: vi.fn(async () => {
        alarms.clear();
        return true;
      }),
      get: vi.fn(async (name: string) => alarms.get(name)),
      onAlarm: makeEvent(),
    },
    downloads: {
      onChanged: makeEvent(),
      download: vi.fn(async () => 1),
      search: vi.fn(async () => [{ state: 'in_progress', exists: true }]),
      cancel: vi.fn(async () => {}),
      setUiOptions: vi.fn(async () => {}),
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
        state.offscreenOpen = true;
      }),
      closeDocument: vi.fn(async () => {
        state.offscreenOpen = false;
      }),
    },
    tabs: { create: vi.fn(async () => ({})) },
    windows: { create: vi.fn(async () => ({})) },
    identity: {},
  };
  return { chrome, local, session, alarms, state, offscreenHandler };
}

async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
}

async function loadServiceWorker(): Promise<Harness> {
  const h = createHarness();
  (globalThis as any).chrome = h.chrome;
  vi.resetModules();
  await import('../../src/background/serviceWorker');
  await flush();
  const listener = h.chrome.runtime.onMessage.listeners[0] as Listener;
  const send = (msg: unknown) =>
    new Promise<any>((resolve) => {
      listener(msg, {}, resolve);
    });
  return { ...h, send };
}

function runningProgress(overrides: Partial<SyncProgressState> = {}): SyncProgressState {
  return {
    status: 'running',
    mode: 'sync',
    startedAt: Date.now() - 1000,
    finishedAt: null,
    lastSuccessAt: null,
    currentCourse: 'COMP0001',
    currentStep: 'Downloading',
    completedItems: 1,
    totalItems: 10,
    newFilesCount: 0,
    updatedFilesCount: 0,
    allyPdfsCount: 0,
    skippedCount: 0,
    errorCount: 0,
    bytesDownloaded: 0,
    recentFiles: [],
    ...overrides,
  };
}

describe('Service Worker background fixes', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await loadServiceWorker();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as any).chrome;
  });

  it('merges RPC_SAVE_COURSE_PREFERENCES and UI_SET_COURSE_PREF per course instead of replacing the map', async () => {
    await h.local.set({
      [STORAGE_KEYS.CONFIG]: {
        coursePreferences: {
          1: { courseId: 1, enabled: true, sectionFolderNames: { 1: 'Week 01 - Keep Me' } },
          2: { courseId: 2, enabled: false },
        },
        discoveredCourses: [{ id: 3, isInProgress: true }],
      },
    });

    // Engine sends a partial map containing only course 1's pinned smart root
    await h.send({
      type: 'RPC_SAVE_COURSE_PREFERENCES',
      coursePreferences: { 1: { courseId: 1, pinnedSmartRoot: '2026-27/COMP0001 - Intro' } },
    });
    // Rapid UI clicks fired concurrently must both survive
    await Promise.all([
      h.send({ type: 'UI_SET_COURSE_PREF', courseId: 2, pref: { enabled: true } }),
      h.send({ type: 'UI_SET_COURSE_PREF', courseId: 3, pref: { academicYearOverride: '26/27' } }),
    ]);

    const prefs = (h.local.data.get(STORAGE_KEYS.CONFIG) as any).coursePreferences;
    expect(prefs[1]).toEqual({
      courseId: 1,
      enabled: true,
      sectionFolderNames: { 1: 'Week 01 - Keep Me' },
      pinnedSmartRoot: '2026-27/COMP0001 - Intro',
    });
    expect(prefs[2]).toEqual({ courseId: 2, enabled: true });
    // Non-toggle updates omit `enabled` so the course keeps following `course.isInProgress` across academic years
    expect(prefs[3]).toEqual({ courseId: 3, academicYearOverride: '26/27' });

    const bulk = await h.send({
      type: 'UI_SET_COURSE_PREFS',
      prefs: { 1: { enabled: false }, 2: { enabled: null } },
    });
    expect(bulk.ok).toBe(true);
    expect(bulk.config.coursePreferences[1].sectionFolderNames).toEqual({ 1: 'Week 01 - Keep Me' });
    expect(bulk.config.coursePreferences[1].enabled).toBe(false);
    // `enabled: null` clears manual override back to Auto (omitted)
    expect('enabled' in bulk.config.coursePreferences[2]).toBe(false);
    expect('enabled' in bulk.config.coursePreferences[3]).toBe(false);
  });

  it('deep-merges sectionFolderNames and ignores explicit undefined keys', async () => {
    await h.local.set({
      [STORAGE_KEYS.CONFIG]: {
        coursePreferences: {
          1: {
            courseId: 1,
            enabled: true,
            pinnedSmartRoot: '2026-27/COMP0001 - Keep Me',
            sectionFolderNames: { 1: 'Week 01 - Intro' },
          },
        },
        discoveredCourses: [],
      },
    });
    await h.send({
      type: 'RPC_SAVE_COURSE_PREFERENCES',
      coursePreferences: { 1: { courseId: 1, sectionFolderNames: { 2: 'Week 02 - Logic' } } },
    });
    await h.send({
      type: 'UI_SET_COURSE_PREF',
      courseId: 1,
      pref: { pinnedSmartRoot: undefined, academicYearOverride: null },
    });
    const prefs = (h.local.data.get(STORAGE_KEYS.CONFIG) as any).coursePreferences;
    expect(prefs[1].sectionFolderNames).toEqual({ 1: 'Week 01 - Intro', 2: 'Week 02 - Logic' });
    expect(prefs[1].pinnedSmartRoot).toBe('2026-27/COMP0001 - Keep Me');
    expect(prefs[1].academicYearOverride).toBeNull();
    expect(prefs[1].enabled).toBe(true);
  });

  it('UI_SAVE_CONFIG keeps fileFormatMode and the legacy Ally flags consistent', async () => {
    let res = await h.send({ type: 'UI_SAVE_CONFIG', patch: { fileFormatMode: 'keep_both' } });
    expect(res.config).toMatchObject({ fileFormatMode: 'keep_both', allyEnabled: true, allyAlwaysKeepCopy: true });

    // A contradictory patch: the mode wins and the flags are re-derived from it
    res = await h.send({
      type: 'UI_SAVE_CONFIG',
      patch: { fileFormatMode: 'pdf_unified', allyEnabled: false, allyAlwaysKeepCopy: true },
    });
    expect(res.config).toMatchObject({ fileFormatMode: 'pdf_unified', allyEnabled: true, allyAlwaysKeepCopy: false });

    // Legacy-only patch is translated into a supported mode (`allyEnabled: false` -> `keep_both` so originals survive)
    res = await h.send({ type: 'UI_SAVE_CONFIG', patch: { allyEnabled: false } });
    expect(res.config).toMatchObject({ fileFormatMode: 'keep_both', allyEnabled: true, allyAlwaysKeepCopy: true });
    res = await h.send({ type: 'UI_SAVE_CONFIG', patch: { allyAlwaysKeepCopy: false } });
    expect(res.config).toMatchObject({ fileFormatMode: 'pdf_unified', allyEnabled: true, allyAlwaysKeepCopy: false });
    res = await h.send({ type: 'UI_SAVE_CONFIG', patch: { allyAlwaysKeepCopy: true } });
    expect(res.config).toMatchObject({ fileFormatMode: 'keep_both', allyEnabled: true, allyAlwaysKeepCopy: true });

    // Invalid mode is ignored (current mode kept), unrelated patches never desync the flags
    res = await h.send({ type: 'UI_SAVE_CONFIG', patch: { fileFormatMode: 'bogus' } });
    expect(res.config).toMatchObject({ fileFormatMode: 'keep_both', allyEnabled: true, allyAlwaysKeepCopy: true });
    res = await h.send({ type: 'UI_SAVE_CONFIG', patch: { notificationsEnabled: false } });
    expect(res.config).toMatchObject({ fileFormatMode: 'keep_both', allyEnabled: true, allyAlwaysKeepCopy: true });
    const stored = h.local.data.get(STORAGE_KEYS.CONFIG) as any;
    expect(stored.fileFormatMode).toBe('keep_both');
  });

  it('completion notification does not double-count Ally-first PDFs in pdf_unified mode', async () => {
    const { buildCompletionMessage } = await import('../../src/background/serviceWorker');
    expect(buildCompletionMessage({ newFilesCount: 3, updatedFilesCount: 0, allyPdfsCount: 1 }, 'pdf_unified')).toBe(
      'Synced 3 new files.'
    );
    expect(buildCompletionMessage({ newFilesCount: 1, updatedFilesCount: 2, allyPdfsCount: 0 }, 'pdf_unified')).toBe(
      'Synced 1 new and 2 updated files.'
    );
    expect(buildCompletionMessage({ newFilesCount: 1, updatedFilesCount: 0, allyPdfsCount: 0 }, 'keep_both')).toBe(
      'Synced 1 new file.'
    );
    expect(buildCompletionMessage({ newFilesCount: 3, updatedFilesCount: 0, allyPdfsCount: 2 }, 'keep_both')).toBe(
      'Synced 3 new files, plus 2 Ally PDFs.'
    );
  });

  it('rejects destination changes while a sync is genuinely running, and allows them when idle', async () => {
    h.state.offscreenOpen = true;
    await h.session.set({ [STORAGE_KEYS.PROGRESS]: runningProgress() });
    h.offscreenHandler.mockImplementation(async (msg: any) =>
      msg.type === 'OFFSCREEN_QUERY_SYNC_ACTIVE' ? { active: true } : { ok: true }
    );

    const rejected = await h.send({ type: 'UI_SAVE_CONFIG', patch: { downloadsSubfolder: 'Other' } });
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toMatch(/Cannot change the destination while a sync is running/);
    expect((h.local.data.get(STORAGE_KEYS.CONFIG) as any)?.downloadsSubfolder).toBeUndefined();

    // Non-destination settings still save during a sync
    const ok = await h.send({ type: 'UI_SAVE_CONFIG', patch: { notificationsEnabled: false } });
    expect(ok.ok).toBe(true);

    await h.session.set({ [STORAGE_KEYS.PROGRESS]: runningProgress({ status: 'up_to_date', finishedAt: Date.now() }) });
    const accepted = await h.send({ type: 'UI_SAVE_CONFIG', patch: { downloadsSubfolder: 'Other' } });
    expect(accepted.ok).toBe(true);
    expect(accepted.config.downloadsSubfolder).toBe('Other');
  });

  it('heals a stuck running state when the offscreen document is alive but no longer holds the sync Web Lock', async () => {
    h.state.offscreenOpen = true;
    await h.session.set({ [STORAGE_KEYS.PROGRESS]: runningProgress({ runId: 'dead-run' }) });

    h.offscreenHandler.mockImplementation(async (msg: any) =>
      msg.type === 'OFFSCREEN_QUERY_SYNC_ACTIVE' ? { active: true } : { ok: true }
    );
    let state = await h.send({ type: 'UI_GET_STATE' });
    expect(state.progress.status).toBe('running');

    h.offscreenHandler.mockImplementation(async (msg: any) =>
      msg.type === 'OFFSCREEN_QUERY_SYNC_ACTIVE' ? { active: false } : { ok: true }
    );
    state = await h.send({ type: 'UI_GET_STATE' });
    expect(state.progress.status).toBe('idle');
    expect(h.chrome.downloads.setUiOptions).toHaveBeenCalledWith({ enabled: true });

    // Late heartbeat from the healed run is ignored
    await h.send({ type: 'RPC_UPDATE_PROGRESS', runId: 'dead-run', progress: runningProgress() });
    expect((h.session.data.get(STORAGE_KEYS.PROGRESS) as SyncProgressState).status).toBe('idle');

    // No/unknown answer from offscreen: never heal
    await h.session.set({ [STORAGE_KEYS.PROGRESS]: runningProgress({ runId: 'other' }) });
    h.offscreenHandler.mockImplementation(async () => undefined);
    state = await h.send({ type: 'UI_GET_STATE' });
    expect(state.progress.status).toBe('running');
  });

  it('ignores late RPC_UPDATE_PROGRESS from a finished run even though failedState has startedAt=null', async () => {
    await h.send({ type: 'RPC_UPDATE_PROGRESS', runId: 'run-A', progress: runningProgress() });
    await h.send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'run-A',
      hadNetworkError: false,
      result: runningProgress({
        status: 'error',
        startedAt: null,
        finishedAt: Date.now(),
        errorMessage: 'boom',
      }),
    });
    await h.send({ type: 'RPC_UPDATE_PROGRESS', runId: 'run-A', progress: runningProgress() });
    let stored = h.session.data.get(STORAGE_KEYS.PROGRESS) as SyncProgressState;
    expect(stored.status).toBe('error');
    expect(stored.runId).toBe('run-A');

    // A brand-new run is accepted
    await h.send({ type: 'RPC_UPDATE_PROGRESS', runId: 'run-B', progress: runningProgress() });
    stored = h.session.data.get(STORAGE_KEYS.PROGRESS) as SyncProgressState;
    expect(stored.status).toBe('running');
    expect(stored.runId).toBe('run-B');

    // While run-B is active, stray progress from another run id is dropped
    await h.send({
      type: 'RPC_UPDATE_PROGRESS',
      runId: 'run-C',
      progress: runningProgress({ currentCourse: 'STRAY' }),
    });
    stored = h.session.data.get(STORAGE_KEYS.PROGRESS) as SyncProgressState;
    expect(stored.currentCourse).toBe('COMP0001');
  });

  it('reports "A sync is already running" when the offscreen Web Lock is busy', async () => {
    h.offscreenHandler.mockImplementation(async (msg: any) =>
      msg.type === 'OFFSCREEN_START_SYNC' ? { ok: true, acquired: false } : { ok: true }
    );
    const res = await h.send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
    expect(res).toEqual({ ok: false, alreadyRunning: true, error: 'A sync is already running.' });

    h.offscreenHandler.mockImplementation(async () => ({ ok: true, acquired: true }));
    expect(await h.send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' })).toEqual({ ok: true });

    h.offscreenHandler.mockImplementation(async (msg: any) =>
      msg.type === 'OFFSCREEN_DISCOVER_COURSES' ? { ok: true, acquired: false } : { ok: true }
    );
    expect((await h.send({ type: 'UI_DISCOVER_COURSES' })).alreadyRunning).toBe(true);
  });

  it('reset restores the downloads shelf, cancels pending downloads, and re-creates the default daily alarm', async () => {
    h.state.offscreenOpen = true;
    await h.session.set({
      [STORAGE_KEYS.PENDING_DOWNLOADS]: {
        '42': {
          downloadId: 42,
          requestId: 'r1',
          blobUrl: 'blob:x',
          opfsTempName: null,
          relativePath: 'a.pdf',
          createdAt: Date.now(),
        },
      },
    });
    const res = await h.send({ type: 'UI_RESET_ALL_DATA' });
    expect(res.ok).toBe(true);
    expect(h.chrome.downloads.cancel).toHaveBeenCalledWith(42);
    expect(h.chrome.downloads.setUiOptions).toHaveBeenCalledWith({ enabled: true });
    expect(h.chrome.offscreen.closeDocument).toHaveBeenCalled();
    expect(h.alarms.has(ALARM_DAILY_SYNC)).toBe(true);
    const cfg = h.local.data.get(STORAGE_KEYS.CONFIG) as any;
    expect(cfg.scheduleEnabled).toBe(true);
    expect(typeof cfg.scheduleJitterMinutes).toBe('number');
  });

  it('persists a per-install jitter on install so the first once_daily alarm is jittered around 05:00', async () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.75); // -> 8 minutes
    try {
      await h.chrome.runtime.onInstalled.listeners[0]({ reason: 'install' });
    } finally {
      randomSpy.mockRestore();
    }
    const cfg = h.local.data.get(STORAGE_KEYS.CONFIG) as any;
    expect(cfg.scheduleMode).toBe('once_daily');
    expect(cfg.scheduleJitterMinutes).toBe(8);
    const alarm = h.alarms.get(ALARM_DAILY_SYNC)!;
    expect(alarm).toBeTruthy();
    const dt = new Date(alarm.scheduledTime);
    expect(dt.getHours()).toBe(5);
    expect(dt.getMinutes()).toBe(8);
  });

  it('resets RETRY_ATTEMPT before deferring a late (wake-from-sleep) daily alarm', async () => {
    await h.local.set({
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        discoveredCourses: [
          {
            id: 101,
            fullname: 'MODU0001_26-27: Research Methods',
            shortname: 'MODU0001_26-27',
            viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=101',
            courseCategory: 'Faculty',
            hidden: false,
            isInProgress: true,
            codes: ['MODU0001'],
            primaryCode: 'MODU0001',
            academicYear: '26/27',
            cleanTitle: 'Research Methods',
            categoryType: 'credit',
            term: 'term_1',
            startDate: null,
            endDate: null,
          },
        ],
      },
    });
    await h.session.set({ [STORAGE_KEYS.RETRY_ATTEMPT]: 3 });
    await h.chrome.alarms.onAlarm.listeners[0]({
      name: ALARM_DAILY_SYNC,
      scheduledTime: Date.now() - 10 * 60_000,
    });
    expect(h.session.data.get(STORAGE_KEYS.RETRY_ATTEMPT)).toBe(0);
    expect(h.alarms.has(ALARM_WAKE_STABILIZE)).toBe(true);
  });

  it('once_daily schedule syncs once per day on startup (skips rest of day) and interval mode honors 6h cooldown', async () => {
    const course = {
      id: 101,
      fullname: 'MODU0001_26-27: Research Methods',
      shortname: 'MODU0001_26-27',
      viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=101',
      courseCategory: 'Faculty',
      hidden: false,
      isInProgress: true,
      codes: ['MODU0001'],
      primaryCode: 'MODU0001',
      academicYear: '26/27',
      cleanTitle: 'Research Methods',
      categoryType: 'credit' as const,
      term: 'term_1' as const,
      startDate: null,
      endDate: null,
    };

    // Part A: once_daily mode
    await h.local.set({
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        scheduleMode: 'once_daily',
        scheduleJitterMinutes: 0,
        courseSelectionConfirmed: true,
        discoveredCourses: [course],
      },
    });
    const now = Date.now();
    // 1. Already synced today -> startup skips catch-up
    h.local.data.set(STORAGE_KEYS.LAST_SCHEDULED_ATTEMPT_AT, now - 30 * 60_000);
    await h.chrome.runtime.onStartup.listeners[0]();
    expect(h.alarms.has(ALARM_WAKE_STABILIZE)).toBe(false);

    // 2. Last synced 26 hours ago (previous academic day) -> startup triggers 30s catch-up once
    h.local.data.set(STORAGE_KEYS.LAST_SCHEDULED_ATTEMPT_AT, now - 26 * 3_600_000);
    await h.chrome.runtime.onStartup.listeners[0]();
    expect(h.alarms.has(ALARM_WAKE_STABILIZE)).toBe(true);

    // 3. Finishing a sync pushes the next once_daily alarm to tomorrow's 05:00 reset
    h.alarms.clear();
    await h.send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'once-daily-done',
      hadNetworkError: false,
      result: { ...INITIAL_PROGRESS, status: 'up_to_date', mode: 'sync', finishedAt: Date.now() },
    });
    const nextOnceAlarm = h.alarms.get(ALARM_DAILY_SYNC)!;
    expect(nextOnceAlarm).toBeTruthy();
    expect(new Date(nextOnceAlarm.scheduledTime).getHours()).toBe(5);

    // Part B: interval mode still honors 6h cooldown
    h.alarms.clear();
    await h.local.set({
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        scheduleMode: 'interval',
        autoCooldownHours: 6,
        scheduleJitterMinutes: 0,
        courseSelectionConfirmed: true,
        discoveredCourses: [course],
      },
    });
    h.local.data.set(STORAGE_KEYS.LAST_SCHEDULED_ATTEMPT_AT, now - 1 * 3_600_000);
    await h.chrome.runtime.onStartup.listeners[0]();
    expect(h.alarms.has(ALARM_WAKE_STABILIZE)).toBe(false);

    h.local.data.set(STORAGE_KEYS.LAST_SCHEDULED_ATTEMPT_AT, now - 7 * 3_600_000);
    await h.chrome.runtime.onStartup.listeners[0]();
    expect(h.alarms.has(ALARM_WAKE_STABILIZE)).toBe(true);
  });

  it('does not record early completions for unrelated browser downloads', async () => {
    h.chrome.runtime.onMessage.listeners; // SW loaded
    const onChanged = h.chrome.downloads.onChanged.listeners[0] as Listener;
    // Unrelated user download completes while no RPC_DOWNLOAD_BLOB is in flight
    onChanged({ id: 7, state: { current: 'complete' } });
    await flush();
    h.chrome.downloads.download.mockResolvedValueOnce(7);
    h.state.offscreenOpen = true;
    const res = await h.send({
      type: 'RPC_DOWNLOAD_BLOB',
      requestId: 'req',
      blobUrl: 'blob:y',
      filename: 'UCL/a.pdf',
      conflictAction: 'overwrite',
      opfsTempName: null,
    });
    expect(res).toEqual({ ok: true, downloadId: 7 }); // Not short-circuited by a stale early entry
  });

  it('idle close does not kill a sync dispatched while the close check was in progress', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    h.state.offscreenOpen = true;
    await h.send({
      type: 'RPC_DISCOVERY_FINISHED',
      progress: { status: 'idle', mode: null, finishedAt: Date.now() },
    });

    // When the idle-close timer checks for the document, a UI_TRIGGER_SYNC arrives concurrently
    let injected = false;
    h.chrome.runtime.getContexts.mockImplementation(async () => {
      if (!injected) {
        injected = true;
        void h.send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
      }
      return h.state.offscreenOpen ? [{}] : [];
    });
    await vi.advanceTimersByTimeAsync(OFFSCREEN_IDLE_CLOSE_MS + 10);
    vi.useRealTimers();
    await flush();
    expect(injected).toBe(true);
    expect(h.chrome.offscreen.closeDocument).not.toHaveBeenCalled();
  });

  it('heals stale running runId before dispatching a new sync so new progress updates are accepted', async () => {
    // Prior run crashed and its offscreen doc is gone, leaving a stale running runId
    h.state.offscreenOpen = false;
    await h.session.set({
      [STORAGE_KEYS.PROGRESS]: runningProgress({ runId: 'dead-run-A', completedItems: 2 }),
    });

    const trig = await h.send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
    expect(trig).toEqual({ ok: true });

    // New run sends progress under a fresh runId — must NOT be dropped by dead-run-A
    await h.send({
      type: 'RPC_UPDATE_PROGRESS',
      runId: 'fresh-run-B',
      progress: runningProgress({
        runId: 'fresh-run-B',
        startedAt: Date.now(),
        completedItems: 5,
        currentStep: 'Syncing B',
      }),
    });
    const stored = h.session.data.get(STORAGE_KEYS.PROGRESS) as SyncProgressState;
    expect(stored.runId).toBe('fresh-run-B');
    expect(stored.completedItems).toBe(5);
    expect(stored.currentStep).toBe('Syncing B');
  });

  it('allows UI_GOOGLE_DISCONNECT while an active Downloads sync is running without wiping Downloads state', async () => {
    h.state.offscreenOpen = true;
    await h.local.set({
      [STORAGE_KEYS.CONFIG]: {
        destinationMode: 'downloads',
        downloadsSubfolder: 'UCL_Moodle_Sync',
        googleConnected: true,
        googleConnectedEmail: 'student@example.com',
        googleDriveFolderId: 'old_drive_folder_123',
        googleDriveFolderName: 'Old Drive',
      },
    });
    await h.session.set({
      [STORAGE_KEYS.PROGRESS]: runningProgress({ runId: 'dl-run-1' }),
    });

    const res = await h.send({ type: 'UI_GOOGLE_DISCONNECT' });
    expect(res.ok).toBe(true);
    expect(res.config.googleConnected).toBe(false);
    expect(res.config.googleDriveFolderId).toBeNull();
    expect(res.config.destinationMode).toBe('downloads');
  });
});

describe('shared messaging fixes', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as any).chrome;
  });

  it('sendUiMessage resolves to a failure object on closed port, undefined response, or timeout', async () => {
    const sendMessage = vi.fn();
    (globalThis as any).chrome = { runtime: { sendMessage } };
    vi.resetModules();
    const { sendUiMessage } = await import('../../src/shared/messaging');

    sendMessage.mockRejectedValueOnce(
      new Error('The message port closed before a response was received.')
    );
    const closed = await sendUiMessage<any>({ type: 'UI_GOOGLE_CONNECT' });
    expect(closed).toMatchObject({ ok: false, noResponse: true });

    sendMessage.mockResolvedValueOnce(undefined);
    expect(await sendUiMessage<any>({ type: 'UI_GET_STATE' })).toMatchObject({ ok: false });

    sendMessage.mockReturnValueOnce(new Promise(() => {}));
    const timedOut = await sendUiMessage<any>(
      { type: 'UI_GOOGLE_CONNECT' },
      { timeoutMs: 20, noResponseError: 'Google sign-in did not finish' }
    );
    expect(timedOut).toEqual({ ok: false, error: 'Google sign-in did not finish', noResponse: true });

    sendMessage.mockResolvedValueOnce({ ok: true });
    expect(await sendUiMessage<any>({ type: 'UI_GET_STATE' })).toEqual({ ok: true });
  });

  it('heartbeat reconnect backoff grows until the port stays up long enough', async () => {
    vi.useFakeTimers();
    const ports: Array<{ fire: () => void }> = [];
    const connect = vi.fn(() => {
      const disconnect = makeEvent();
      const port = {
        postMessage: vi.fn(),
        disconnect: vi.fn(),
        onDisconnect: disconnect,
      };
      ports.push({ fire: () => disconnect.listeners.forEach((l) => l()) });
      return port;
    });
    (globalThis as any).chrome = { runtime: { connect, sendMessage: vi.fn() } };
    vi.resetModules();
    const { OffscreenHeartbeat, HEARTBEAT_STABLE_RESET_MS } = await import('../../src/shared/messaging');
    const hb = new OffscreenHeartbeat();
    hb.start();

    // Port drops immediately three times: attempts must accumulate (300, 600, 1200ms ...)
    ports[0].fire();
    expect(hb.currentReconnectAttempt).toBe(1);
    await vi.advanceTimersByTimeAsync(300);
    ports[1].fire();
    expect(hb.currentReconnectAttempt).toBe(2);
    await vi.advanceTimersByTimeAsync(599);
    expect(connect).toHaveBeenCalledTimes(2); // Backoff really is 600ms now
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(3);

    // Port stays up long enough -> backoff resets
    await vi.advanceTimersByTimeAsync(HEARTBEAT_STABLE_RESET_MS);
    expect(hb.currentReconnectAttempt).toBe(0);
    hb.stop();
  });
});

describe('offscreen terminal-state and Web Lock reporting', () => {
  const held = new Set<string>();
  const fakeLocks = {
    request: async (name: string, _opts: unknown, cb: (lock: unknown) => Promise<void>) => {
      if (held.has(name)) return cb(null);
      held.add(name);
      try {
        return await cb({ name });
      } finally {
        held.delete(name);
      }
    },
    query: async () => ({ held: [...held].map((name) => ({ name })), pending: [] }),
  };

  let engineRun: ReturnType<typeof vi.fn>;
  let appendSyncLog: ReturnType<typeof vi.fn>;
  let rpcCalls: any[];
  let onMessage: Listener;

  beforeEach(async () => {
    held.clear();
    rpcCalls = [];
    engineRun = vi.fn();
    appendSyncLog = vi.fn(async () => {
      throw new Error('IndexedDB is broken');
    });
    Object.defineProperty(globalThis.navigator, 'locks', { value: fakeLocks, configurable: true });
    const runtimeOnMessage = makeEvent();
    (globalThis as any).chrome = {
      runtime: {
        onMessage: runtimeOnMessage,
        connect: vi.fn(() => ({ postMessage: vi.fn(), disconnect: vi.fn(), onDisconnect: makeEvent() })),
        sendMessage: vi.fn(async (msg: any) => {
          rpcCalls.push(msg);
          if (msg.type === 'RPC_GET_CONFIG') return { destinationMode: 'downloads', downloadsSubfolder: 'X' };
          return { ok: true };
        }),
      },
    };
    vi.resetModules();
    vi.doMock('../../src/shared/db', () => ({
      appendSyncLog,
      requestPersistentStorage: vi.fn(async () => true),
    }));
    vi.doMock('../../src/storage/downloadsAdapter', () => ({
      DownloadsAdapter: class {},
      createOffscreenDownloadsTransport: () => ({}),
      sweepOrphanedOpfsTempFiles: vi.fn(async () => {}),
    }));
    vi.doMock('../../src/core/syncEngine', () => ({
      SyncEngine: class {
        lastRunHadNetworkError = false;
        run = engineRun;
        discoverCoursesOnly = vi.fn(async () => []);
      },
    }));
    await import('../../src/offscreen/offscreen');
    onMessage = runtimeOnMessage.listeners[0] as Listener;
  });

  afterEach(() => {
    vi.doUnmock('../../src/shared/db');
    vi.doUnmock('../../src/storage/downloadsAdapter');
    vi.doUnmock('../../src/core/syncEngine');
    delete (globalThis as any).chrome;
  });

  const start = () =>
    new Promise<any>((resolve) => {
      const keepOpen = onMessage({ type: 'OFFSCREEN_START_SYNC', mode: 'sync' }, {}, resolve);
      expect(keepOpen).toBe(true);
    });

  it('still sends RPC_SYNC_FINISHED (with runId) when logging throws inside the error path', async () => {
    engineRun.mockRejectedValue(new Error('engine exploded'));
    const res = await start();
    expect(res).toEqual({ ok: true, acquired: true });
    await flush(10);
    const finished = rpcCalls.filter((m) => m.type === 'RPC_SYNC_FINISHED');
    expect(finished).toHaveLength(1);
    expect(finished[0].result.status).toBe('error');
    expect(typeof finished[0].runId).toBe('string');
    expect(held.size).toBe(0);
  });

  it('answers acquired:false when the sync Web Lock is busy, and reports lock state on query', async () => {
    let release!: () => void;
    engineRun.mockImplementation(
      () => new Promise((r) => (release = () => r({ status: 'up_to_date', finishedAt: Date.now() })))
    );
    expect(await start()).toEqual({ ok: true, acquired: true });
    await flush();
    expect(await start()).toEqual({ ok: true, acquired: false });

    const query = () =>
      new Promise<any>((resolve) => {
        expect(onMessage({ type: 'OFFSCREEN_QUERY_SYNC_ACTIVE' }, {}, resolve)).toBe(true);
      });
    expect(await query()).toEqual({ active: true });
    release();
    await flush(10);
    expect(await query()).toEqual({ active: false });
    const finished = rpcCalls.filter((m) => m.type === 'RPC_SYNC_FINISHED');
    expect(finished).toHaveLength(1);
    expect(finished[0].result.status).toBe('up_to_date');
  });
});
