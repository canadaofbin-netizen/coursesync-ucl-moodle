import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAcademicDayKey } from '../../src/background/scheduler';
import { DEMO_COURSES, installDemoChromeMock } from '../../src/demo/mockChrome';
import { DEFAULT_CONFIG, INITIAL_PROGRESS, STORAGE_KEYS } from '../../src/shared/constants';
import {
  clearAllDbStores,
  getAllJournalEntries,
  getJournalEntry,
  migrateLegacyJournalToDestination,
  putDriveCacheEntry,
  putJournalEntry,
} from '../../src/shared/db';
import {
  appendGoogleAuthUser,
  computeDestinationKey,
  mergeDailySummaries,
} from '../../src/shared/destinationKey';
import type {
  DiscoveredCourse,
  SyncConfig,
  SyncJournalEntry,
  SyncProgressState,
  UiToSwMessage,
} from '../../src/shared/types';
import { DownloadsAdapter } from '../../src/storage/downloadsAdapter';
import { FsaaAdapter } from '../../src/storage/fsaaAdapter';
import { GoogleDriveAdapter } from '../../src/storage/googleDriveAdapter';
import { OptionsApp } from '../../src/ui/options/OptionsApp';
import { PopupApp } from '../../src/ui/popup/PopupApp';
import {
  COURSE,
  LECTURES_DIR,
  MemoryAdapter,
  WEEK1,
  config as unifyConfig,
  engine,
  makeMoodle,
  pdf,
  ppt,
} from './helpers/unifyHarness';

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
  const downloadItems = new Map<number, any>();

  const chromeMock = {
    runtime: {
      id: 'ext-boost-test',
      lastError: null as any,
      onInstalled: makeEvent(),
      onStartup: makeEvent(),
      onMessage,
      onMessageExternal: makeEvent(),
      onConnect: makeEvent(),
      getURL: (p: string) => `chrome-extension://ext-boost-test/${p}`,
      getManifest: () => ({ version: '0.2.4' }),
      getContexts: vi.fn(async () => []),
      ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
      sendMessage: vi.fn(async () => ({ ok: true, acquired: true })),
      openOptionsPage: vi.fn(async () => {}),
    },
    storage: { local, session, onChanged: makeEvent() },
    alarms: {
      create: vi.fn(async (name: string, info: any) => alarms.set(name, { name, ...info })),
      clear: vi.fn(async (name: string) => alarms.delete(name)),
      clearAll: vi.fn(async () => alarms.clear()),
      get: vi.fn(async (name: string) => alarms.get(name)),
      onAlarm: makeEvent(),
    },
    downloads: {
      onCreated: makeEvent(),
      onChanged: makeEvent(),
      setUiOptions: vi.fn(async () => {}),
      download: vi.fn(async () => 1),
      cancel: vi.fn(async () => {}),
      search: vi.fn(async (q: { id?: number; exists?: boolean; state?: string }) => {
        if (q.id !== undefined) {
          return downloadItems.has(q.id) ? [downloadItems.get(q.id)] : [];
        }
        return [...downloadItems.values()].filter((it) => {
          if (q.exists !== undefined && Boolean(it.exists) !== q.exists) return false;
          if (q.state !== undefined && it.state !== q.state) return false;
          return true;
        });
      }),
      show: vi.fn(),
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
      createDocument: vi.fn(async () => {}),
      closeDocument: vi.fn(async () => {}),
    },
    tabs: {
      query: vi.fn(async () => []),
      create: vi.fn(async (opts: any) => ({ id: 900, url: opts.url, status: 'complete' })),
      get: vi.fn(async () => ({ id: 900, url: 'https://moodle.ucl.ac.uk/my/courses.php', status: 'complete' })),
      remove: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => ({ ok: true })),
    },
    windows: { create: vi.fn(async () => ({})) },
    identity: {},
  };

  (globalThis as any).chrome = chromeMock;

  const send = (msg: any) =>
    new Promise<any>((resolve) => {
      onMessage.listeners[0](msg, { id: 'ext-boost-test' }, resolve);
    });

  return { chrome: chromeMock, local, session, downloadItems, send };
}

const SAMPLE_COURSE: DiscoveredCourse = {
  id: 101,
  fullname: 'MODU0001_26-27: Research Methods (Term 1)',
  shortname: 'MODU0001_26-27',
  viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=101',
  courseCategory: 'Faculty Modules',
  hidden: false,
  isInProgress: true,
  codes: ['MODU0001'],
  primaryCode: 'MODU0001',
  academicYear: '26/27',
  cleanTitle: 'Research Methods',
  categoryType: 'credit',
  term: 'term_1',
  startDate: 1790553600,
  endDate: 1797552000,
};

function makeLegacyEntry(over: Partial<SyncJournalEntry> = {}): SyncJournalEntry {
  return {
    resourceKey: 'rid:101',
    rid: '101',
    courseId: COURSE.id,
    s3ObjectKey: null,
    etag: '"v1"',
    lastModified: null,
    httpContentLength: 100,
    finalFilename: 'Lecture1.pdf',
    relativePath: 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro/Lecture1.pdf',
    sha256: 'abc123',
    bytesWritten: 100,
    originalSynced: true,
    allyPdfStatus: 'not_applicable',
    allyRetryCount: 0,
    allyRelativePath: null,
    allySha256: null,
    syncedAt: 1_700_000_000_000,
    lastCheckedAt: 1_700_000_000_000,
    source: 'live',
    ...over,
  };
}

describe('Academic-day boundary & same-day summary persistence', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as any).chrome;
  });

  it('getAcademicDayKey anchors strictly to local 05:00 boundary across midnight and month rollover', () => {
    expect(getAcademicDayKey(new Date(2026, 9, 15, 4, 59, 59))).toBe('2026-10-14');
    expect(getAcademicDayKey(new Date(2026, 9, 15, 5, 0, 0))).toBe('2026-10-15');
    expect(getAcademicDayKey(new Date(2026, 9, 15, 23, 59, 59))).toBe('2026-10-15');
    expect(getAcademicDayKey(new Date(2026, 9, 16, 2, 30, 0))).toBe('2026-10-15');
    expect(getAcademicDayKey(new Date(2026, 9, 16, 5, 0, 0))).toBe('2026-10-16');
    // Jan 1 03:00 belongs to Dec 31 of previous year
    expect(getAcademicDayKey(new Date(2027, 0, 1, 3, 0, 0))).toBe('2026-12-31');
  });

  it('mergeDailySummaries preserves files on 0-new re-sync, accumulates new files, drops swapped-out originals, and resets on next day or dest change', () => {
    const dest = 'downloads:UCL_Moodle_Sync';
    const run1: SyncProgressState = {
      ...INITIAL_PROGRESS,
      status: 'up_to_date',
      mode: 'sync',
      newFilesCount: 2,
      lastSuccessAt: 1000,
      recentFiles: [{ path: 'a/Lec1.pptx', bytes: 10, kind: 'original', timestamp: 1000, remoteId: '10' }],
      courseSummaries: [
        {
          courseId: 101,
          courseCode: 'MODU0001',
          courseTitle: 'Research Methods',
          newFilesCount: 2,
          files: ['a/Lec1.pptx', 'a/Reading1.pdf'],
          fileRefs: [
            { path: 'a/Lec1.pptx', remoteId: '10' },
            { path: 'a/Reading1.pdf', remoteId: '11' },
          ],
        },
      ],
    };

    const s1 = mergeDailySummaries(null, run1, '2026-10-15', dest, 1000);
    expect(s1.newFilesCount).toBe(2);
    expect(s1.courseSummaries[0].fileRefs).toHaveLength(2);

    // Same-day 0-new re-sync preserves today's synced list intact
    const run2Zero: SyncProgressState = {
      ...INITIAL_PROGRESS,
      status: 'up_to_date',
      mode: 'sync',
      newFilesCount: 0,
      lastSuccessAt: 2000,
      courseSummaries: [
        { courseId: 101, courseCode: 'MODU0001', courseTitle: 'Research Methods', newFilesCount: 0, files: [], fileRefs: [] },
      ],
    };
    const s2 = mergeDailySummaries(s1, run2Zero, '2026-10-15', dest, 2000);
    expect(s2.newFilesCount).toBe(2);
    expect(s2.lastSuccessAt).toBe(2000);
    expect(s2.courseSummaries[0].newFilesCount).toBe(2);
    expect(s2.courseSummaries[0].fileRefs?.map((r) => r.path)).toEqual(['a/Lec1.pptx', 'a/Reading1.pdf']);

    // Same-day Ally swap: removes temporary Lec1.pptx and adds Lec1.pdf + brand new Lab1.csv
    const run3Swap: SyncProgressState = {
      ...INITIAL_PROGRESS,
      status: 'up_to_date',
      mode: 'sync',
      newFilesCount: 1,
      updatedFilesCount: 1,
      lastSuccessAt: 3000,
      recentFiles: [{ path: 'a/Lec1.pdf', bytes: 8, kind: 'ally_pdf', timestamp: 3000, remoteId: '12' }],
      courseSummaries: [
        {
          courseId: 101,
          courseCode: 'MODU0001',
          courseTitle: 'Research Methods',
          newFilesCount: 2,
          files: ['a/Lec1.pdf', 'a/Lab1.csv'],
          fileRefs: [
            { path: 'a/Lec1.pdf', remoteId: '12' },
            { path: 'a/Lab1.csv', remoteId: '13' },
          ],
          removedFiles: ['a/Lec1.pptx'],
        },
      ],
    };
    const s3 = mergeDailySummaries(s2, run3Swap, '2026-10-15', dest, 3000);
    expect(s3.courseSummaries[0].newFilesCount).toBe(3);
    expect(s3.newFilesCount + s3.updatedFilesCount).toBe(3);
    expect(s3.courseSummaries[0].fileRefs).toEqual([
      { path: 'a/Lec1.pdf', remoteId: '12' },
      { path: 'a/Lab1.csv', remoteId: '13' },
      { path: 'a/Reading1.pdf', remoteId: '11' },
    ]);
    expect(s3.recentFiles.some((f) => f.path === 'a/Lec1.pptx')).toBe(false);

    // Same-day in-place revision of Reading1.pdf updates remoteId without double-counting header/course totals
    const run4Rev: SyncProgressState = {
      ...INITIAL_PROGRESS,
      status: 'up_to_date',
      mode: 'sync',
      newFilesCount: 0,
      updatedFilesCount: 1,
      lastSuccessAt: 3500,
      courseSummaries: [
        {
          courseId: 101,
          courseCode: 'MODU0001',
          courseTitle: 'Research Methods',
          newFilesCount: 1,
          files: ['a/Reading1.pdf'],
          fileRefs: [{ path: 'a/Reading1.pdf', remoteId: '14' }],
        },
      ],
    };
    const s4 = mergeDailySummaries(s3, run4Rev, '2026-10-15', dest, 3500);
    expect(s4.courseSummaries[0].newFilesCount).toBe(3);
    expect(s4.newFilesCount + s4.updatedFilesCount).toBe(3);
    expect(s4.courseSummaries[0].fileRefs?.[0]).toEqual({ path: 'a/Reading1.pdf', remoteId: '14' });

    // Next academic day resets cleanly
    const sNextDay = mergeDailySummaries(s3, run2Zero, '2026-10-16', dest, 4000);
    expect(sNextDay.newFilesCount).toBe(0);
    expect(sNextDay.courseSummaries[0].newFilesCount).toBe(0);
    expect(sNextDay.courseSummaries[0].fileRefs).toEqual([]);

    // Different destination resets cleanly
    const sOtherDest = mergeDailySummaries(s3, run2Zero, '2026-10-15', 'drive:folder_xyz', 4000);
    expect(sOtherDest.newFilesCount).toBe(0);
    expect(sOtherDest.courseSummaries[0].fileRefs).toEqual([]);
  });

  it('Service Worker persists today summary across Chrome restart, preserves it on 0-new re-sync without re-notifying, and resets at 05:00 / dest change / clear cache', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 15, 9, 30, 0)); // 09:30 same academic day

    vi.resetModules();
    const h = makeSwHarness({
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        discoveredCourses: [SAMPLE_COURSE],
      },
    });
    await import('../../src/background/serviceWorker');

    // Sync #1 downloads 2 files
    const now1 = Date.now();
    await h.send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'run-1',
      hadNetworkError: false,
      result: {
        ...INITIAL_PROGRESS,
        status: 'up_to_date',
        mode: 'sync',
        finishedAt: now1,
        lastSuccessAt: now1,
        newFilesCount: 2,
        courseSummaries: [
          {
            courseId: 101,
            courseCode: 'MODU0001',
            courseTitle: 'Research Methods',
            newFilesCount: 2,
            files: ['2026-27/MODU0001/01 Lectures/Lec1.pdf', '2026-27/MODU0001/03 Readings/Paper1.pdf'],
            fileRefs: [
              { path: '2026-27/MODU0001/01 Lectures/Lec1.pdf', remoteId: '41' },
              { path: '2026-27/MODU0001/03 Readings/Paper1.pdf', remoteId: '42' },
            ],
          },
        ],
      },
    });
    expect(h.chrome.notifications.create).toHaveBeenCalledTimes(1);
    expect(h.chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '2' });

    // Simulate Chrome restart: chrome.storage.session is completely wiped while chrome.storage.local survives!
    await h.session.clear();
    const afterRestart = await h.send({ type: 'UI_GET_STATE' });
    expect(afterRestart.progress.status).toBe('up_to_date');
    expect(afterRestart.progress.newFilesCount).toBe(2);
    expect(afterRestart.progress.courseSummaries[0].fileRefs).toHaveLength(2);

    // Sync #2 same academic day (11:00) with 0 new files: preserves today's list, ZERO duplicate notif, ZERO green badge flash!
    vi.setSystemTime(new Date(2026, 9, 15, 11, 0, 0));
    h.chrome.notifications.create.mockClear();
    h.chrome.action.setBadgeText.mockClear();
    const now2 = Date.now();
    await h.send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'run-2',
      hadNetworkError: false,
      result: {
        ...INITIAL_PROGRESS,
        status: 'up_to_date',
        mode: 'sync',
        finishedAt: now2,
        lastSuccessAt: now2,
        newFilesCount: 0,
        courseSummaries: [
          { courseId: 101, courseCode: 'MODU0001', courseTitle: 'Research Methods', newFilesCount: 0, files: [], fileRefs: [] },
        ],
      },
    });
    expect(h.chrome.notifications.create).not.toHaveBeenCalled();
    expect(h.chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
    const afterResync = await h.send({ type: 'UI_GET_STATE' });
    expect(afterResync.progress.newFilesCount).toBe(2);
    expect(afterResync.progress.courseSummaries[0].fileRefs).toHaveLength(2);

    // Overnight past 05:00 next academic day (Chrome still open AND after restart): resets cleanly!
    vi.setSystemTime(new Date(2026, 9, 16, 5, 5, 0));
    const nextDayOpen = await h.send({ type: 'UI_GET_STATE' });
    expect(nextDayOpen.progress.newFilesCount).toBe(0);
    expect(nextDayOpen.progress.courseSummaries).toEqual([]);
    expect(nextDayOpen.progress.lastSuccessAt).toBe(now2);

    await h.session.clear();
    const nextDayRestart = await h.send({ type: 'UI_GET_STATE' });
    expect(nextDayRestart.progress.newFilesCount).toBe(0);
    expect(nextDayRestart.progress.courseSummaries).toEqual([]);

    // Re-seed today (Oct 16) summary, then verify destination switch resets transient progress & clears DAILY_SUMMARY
    const now3 = Date.now();
    await h.send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'run-3',
      hadNetworkError: false,
      result: {
        ...INITIAL_PROGRESS,
        status: 'up_to_date',
        mode: 'sync',
        finishedAt: now3,
        lastSuccessAt: now3,
        newFilesCount: 1,
        courseSummaries: [
          {
            courseId: 101,
            courseCode: 'MODU0001',
            courseTitle: 'Research Methods',
            newFilesCount: 1,
            files: ['a/New.pdf'],
            fileRefs: [{ path: 'a/New.pdf', remoteId: '55' }],
          },
        ],
      },
    });
    expect(h.local.data.has(STORAGE_KEYS.DAILY_SUMMARY)).toBe(true);

    await h.send({
      type: 'UI_SAVE_CONFIG',
      patch: { downloadsSubfolder: 'UCL_Second_Folder' },
    });
    expect(h.local.data.has(STORAGE_KEYS.DAILY_SUMMARY)).toBe(false);
    const afterDestSwitch = await h.send({ type: 'UI_GET_STATE' });
    expect(afterDestSwitch.progress.status).toBe('idle');
    expect(afterDestSwitch.progress.courseSummaries).toEqual([]);
    expect(afterDestSwitch.progress.lastSuccessAt).toBeNull();

    // Switching BACK to UCL_Moodle_Sync restores its own lastSuccessAt cleanly (still idle with no stale files)
    await h.send({
      type: 'UI_SAVE_CONFIG',
      patch: { downloadsSubfolder: 'UCL_Moodle_Sync' },
    });
    const backToFirst = await h.send({ type: 'UI_GET_STATE' });
    expect(backToFirst.progress.status).toBe('idle');
    expect(backToFirst.progress.lastSuccessAt).toBe(now3);

    // UI_CLEAR_CACHE clears DAILY_SUMMARY and resets progress
    await h.send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'run-4',
      hadNetworkError: false,
      result: {
        ...INITIAL_PROGRESS,
        status: 'up_to_date',
        mode: 'sync',
        finishedAt: Date.now(),
        lastSuccessAt: Date.now(),
        newFilesCount: 1,
        courseSummaries: [{ courseId: 101, courseCode: 'MODU0001', courseTitle: 'Research Methods', newFilesCount: 1, files: ['a/X.pdf'] }],
      },
    });
    await h.send({ type: 'UI_CLEAR_CACHE' });
    expect(h.local.data.has(STORAGE_KEYS.DAILY_SUMMARY)).toBe(false);
    const afterClear = await h.send({ type: 'UI_GET_STATE' });
    expect(afterClear.progress.status).toBe('idle');
    expect(afterClear.progress.courseSummaries).toEqual([]);

    // UI_RESET_ALL_DATA also clears DAILY_SUMMARY and resets progress
    await h.send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'run-5',
      hadNetworkError: false,
      result: {
        ...INITIAL_PROGRESS,
        status: 'up_to_date',
        mode: 'sync',
        finishedAt: Date.now(),
        lastSuccessAt: Date.now(),
        newFilesCount: 1,
        courseSummaries: [{ courseId: 101, courseCode: 'MODU0001', courseTitle: 'Research Methods', newFilesCount: 1, files: ['a/Y.pdf'] }],
      },
    });
    expect(h.local.data.has(STORAGE_KEYS.DAILY_SUMMARY)).toBe(true);
    await h.send({ type: 'UI_RESET_ALL_DATA' });
    expect(h.local.data.has(STORAGE_KEYS.DAILY_SUMMARY)).toBe(false);
    const afterReset = await h.send({ type: 'UI_GET_STATE' });
    expect(afterReset.progress.status).toBe('idle');
    expect(afterReset.progress.courseSummaries).toEqual([]);
  });
});

describe('Clickable dropdown files (UI_OPEN_FILE) & improved UI_OPEN_DESTINATION', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  afterEach(() => {
    delete (globalThis as any).chrome;
  });

  it('appendGoogleAuthUser safely attaches ?authuser= only when email is non-empty', () => {
    expect(appendGoogleAuthUser('https://drive.google.com/file/d/abc/view', 'student@ucl.ac.uk')).toBe(
      'https://drive.google.com/file/d/abc/view?authuser=student%40ucl.ac.uk'
    );
    expect(appendGoogleAuthUser('https://drive.google.com/file/d/abc/view', null)).toBe(
      'https://drive.google.com/file/d/abc/view'
    );
  });

  it('Service Worker handles UI_OPEN_FILE across downloads (verified + normalized fallback + missing error), google_drive (?authuser= + folder fallback), and local_fsaa', async () => {
    vi.resetModules();
    const h = makeSwHarness({
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        destinationMode: 'downloads',
        downloadsSubfolder: 'UCL_Moodle_Sync',
        courseSelectionConfirmed: true,
        discoveredCourses: [SAMPLE_COURSE],
      },
    });
    await import('../../src/background/serviceWorker');

    // 1. Downloads: direct valid remoteId -> verifies exists & calls downloads.show(41)
    h.downloadItems.set(41, {
      id: 41,
      exists: true,
      state: 'complete',
      byExtensionId: 'ext-boost-test',
      filename: 'C:\\Users\\Student\\Downloads\\UCL_Moodle_Sync\\2026-27\\MODU0001\\Lecture 01.pdf',
    });
    const okDl = await h.send({
      type: 'UI_OPEN_FILE',
      path: '2026-27/MODU0001/Lecture 01.pdf',
      remoteId: '41',
    });
    expect(okDl).toEqual({ ok: true, action: 'shown_in_folder' });
    expect(h.chrome.downloads.show).toHaveBeenCalledWith(41);

    // 2. Downloads: stale remoteId -> cross-platform normalized path fallback (Windows \ + macOS NFD), ignores foreign extension!
    h.chrome.downloads.show.mockClear();
    h.downloadItems.set(88, {
      id: 88,
      exists: true,
      state: 'complete',
      byExtensionId: 'foreign-other-ext',
      filename: '/Users/stu/Downloads/UCL_Moodle_Sync/2026-27/MODU0001/Café.pdf',
    });
    h.downloadItems.set(89, {
      id: 89,
      exists: true,
      state: 'complete',
      byExtensionId: 'ext-boost-test',
      // macOS NFD decomposed "e + combining acute"
      filename: '/Users/stu/Downloads/UCL_Moodle_Sync/2026-27/MODU0001/Cafe\u0301.pdf',
    });
    const fallbackDl = await h.send({
      type: 'UI_OPEN_FILE',
      path: '2026-27/MODU0001/Caf\u00e9.pdf',
      remoteId: '9999',
    });
    expect(fallbackDl).toEqual({ ok: true, action: 'shown_in_folder' });
    expect(h.chrome.downloads.show).toHaveBeenCalledWith(89);

    // 3. Downloads: file moved/deleted (exists: false) -> returns clear error WITHOUT calling show/showDefaultFolder!
    h.chrome.downloads.show.mockClear();
    h.chrome.downloads.showDefaultFolder.mockClear();
    h.downloadItems.set(41, { ...h.downloadItems.get(41), exists: false });
    const missingDl = await h.send({
      type: 'UI_OPEN_FILE',
      path: '2026-27/MODU0001/Lecture 01.pdf',
      remoteId: '41',
    });
    expect(missingDl.ok).toBe(false);
    expect(missingDl.error).toMatch(/moved|removed/i);
    expect(h.chrome.downloads.show).not.toHaveBeenCalled();
    expect(h.chrome.downloads.showDefaultFolder).not.toHaveBeenCalled();

    // 4. UI_OPEN_DESTINATION on downloads reveals latest valid file in current subfolder (89), or default folder if none
    await h.send({ type: 'UI_OPEN_DESTINATION' });
    expect(h.chrome.downloads.show).toHaveBeenCalledWith(89);
    h.chrome.downloads.show.mockClear();
    h.downloadItems.clear();
    await h.send({ type: 'UI_OPEN_DESTINATION' });
    expect(h.chrome.downloads.show).not.toHaveBeenCalled();
    expect(h.chrome.downloads.showDefaultFolder).toHaveBeenCalledTimes(1);

    // 5. Google Drive: opens file viewer with ?authuser=<email>, falls back to parent dir cache -> root folder
    await h.send({
      type: 'UI_SAVE_CONFIG',
      patch: {
        destinationMode: 'google_drive',
        googleConnected: true,
        googleConnectedEmail: 'ucl.student@gmail.com',
        googleDriveFolderId: 'rootDriveFolder12345',
        googleDriveFolderName: 'UCL_Moodle_Sync',
      },
    });
    h.chrome.tabs.create.mockClear();
    const okDrive = await h.send({
      type: 'UI_OPEN_FILE',
      path: '2026-27/MODU0001/Lecture 01.pdf',
      remoteId: 'driveFileId987654321',
    });
    expect(okDrive).toEqual({ ok: true, action: 'opened_drive_file' });
    expect(h.chrome.tabs.create).toHaveBeenCalledWith({
      url: 'https://drive.google.com/file/d/driveFileId987654321/view?authuser=ucl.student%40gmail.com',
    });

    // Folder fallback via driveCache dir: entry
    h.chrome.tabs.create.mockClear();
    await putDriveCacheEntry({
      path: 'dir:2026-27/MODU0001',
      driveId: 'parentDirDriveId1234',
      mimeType: 'application/vnd.google-apps.folder',
      updatedAt: Date.now(),
    });
    const fallbackDrive = await h.send({
      type: 'UI_OPEN_FILE',
      path: '2026-27/MODU0001/UnknownId.pdf',
    });
    expect(fallbackDrive).toEqual({ ok: true, action: 'opened_drive_folder' });
    expect(h.chrome.tabs.create).toHaveBeenCalledWith({
      url: 'https://drive.google.com/drive/folders/parentDirDriveId1234?authuser=ucl.student%40gmail.com',
    });

    // UI_OPEN_DESTINATION on Google Drive appends ?authuser=
    h.chrome.tabs.create.mockClear();
    await h.send({ type: 'UI_OPEN_DESTINATION' });
    expect(h.chrome.tabs.create).toHaveBeenCalledWith({
      url: 'https://drive.google.com/drive/folders/rootDriveFolder12345?authuser=ucl.student%40gmail.com',
    });

    // 6. local_fsaa returns clean fsaa_local_only displayPath (zero blob: URLs)
    await h.send({
      type: 'UI_SAVE_CONFIG',
      patch: {
        destinationMode: 'local_fsaa',
        fsaaFolderName: 'My_UCL_Notes',
        fsaaFolderToken: 'tok-abc',
      },
    });
    const fsaaRes = await h.send({
      type: 'UI_OPEN_FILE',
      path: '2026-27/MODU0001/Lecture 01.pdf',
    });
    expect(fsaaRes).toEqual({
      ok: true,
      action: 'fsaa_local_only',
      displayPath: 'My_UCL_Notes/2026-27/MODU0001/Lecture 01.pdf',
    });
  });

  it('SyncEngine populates accurate { path, remoteId } in fileRefs for keep_both and drops swapped-out originals', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [ppt(101, 'Lecture 1', 'Lecture1.pptx')],
      ally: { 101: 'ready' },
    });

    // keep_both: BOTH .pptx and _Ally.pdf appear with their distinct remoteIds
    const resKeepBoth = await engine(
      unifyConfig({ fileFormatMode: 'keep_both', allyEnabled: true, allyAlwaysKeepCopy: true }),
      adapter,
      moodle
    ).run({ mode: 'sync' });
    const refs = resKeepBoth.courseSummaries?.[0]?.fileRefs ?? [];
    expect(refs).toHaveLength(2);
    expect(refs[0].path.endsWith('Lecture 01.pptx')).toBe(true);
    expect(refs[0].remoteId).toBe(`id:${refs[0].path}`);
    expect(refs[1].path.endsWith('Lecture 01_Ally.pdf')).toBe(true);
    expect(refs[1].remoteId).toBe(`id:${refs[1].path}`);

    // pdf_unified: pending Ally fallback -> later Phase B swap records removedFiles & new PDF remoteId
    await clearAllDbStores();
    const swapAdapter = new MemoryAdapter();
    const swapMoodle = makeMoodle({
      sections: [WEEK1],
      cms: [ppt(201, 'Deck 2', 'Deck2.pptx')],
      ally: { 201: 'pending' },
    });
    const runPending = await engine(
      unifyConfig({ fileFormatMode: 'pdf_unified', allyEnabled: true, allyAlwaysKeepCopy: false }),
      swapAdapter,
      swapMoodle
    ).run({ mode: 'sync' });
    const pendingRef = runPending.courseSummaries?.[0]?.fileRefs?.[0];
    expect(pendingRef?.path.endsWith('Deck 2.pptx')).toBe(true);

    const swapMoodleReady = makeMoodle({
      sections: [WEEK1],
      cms: [ppt(201, 'Deck 2', 'Deck2.pptx')],
      ally: { 201: 'ready' },
    });
    const runSwapped = await engine(
      unifyConfig({ fileFormatMode: 'pdf_unified', allyEnabled: true, allyAlwaysKeepCopy: false }),
      swapAdapter,
      swapMoodleReady
    ).run({ mode: 'sync' });
    const swappedSummary = runSwapped.courseSummaries?.[0];
    expect(swappedSummary?.fileRefs).toHaveLength(1);
    expect(swappedSummary?.fileRefs?.[0].path.endsWith('Deck 2.pdf')).toBe(true);
    expect(swappedSummary?.fileRefs?.[0].remoteId).toBe(`id:${swappedSummary?.fileRefs?.[0].path}`);
    expect(swappedSummary?.removedFiles).toEqual([pendingRef!.path]);
  });
});

describe('Per-destination isolated journal, legacy migration, and pre-existing file adoption', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  afterEach(() => {
    delete (globalThis as any).chrome;
  });

  it('migrates legacy v0.2.4 journal entries to current destination (0 re-downloads) and isolates destinations across switches', async () => {
    // Seed a pre-v0.2.5 unscoped legacy entry for rid:101
    const legacyPath = 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro/Lecture1.pdf';
    await putJournalEntry(makeLegacyEntry({ resourceKey: 'rid:101', rid: '101', relativePath: legacyPath }));

    const dlAdapter = new MemoryAdapter();
    const driveAdapter = new MemoryAdapter();
    const moodle = makeMoodle({ sections: [WEEK1], cms: [pdf(101, 'Lecture 1', 'Lecture1.pdf')], ally: {} });

    // 1. Sync #1 on Downloads (default): migrates legacy entry under downloads:UCL_Moodle_Sync -> ZERO re-downloads!
    const dlCfg = unifyConfig({ destinationMode: 'downloads', downloadsSubfolder: 'UCL_Moodle_Sync' });
    const dlRun1 = await engine(dlCfg, dlAdapter, moodle).run({ mode: 'sync' });
    expect(dlRun1.newFilesCount).toBe(0);
    expect(dlAdapter.files.size).toBe(0);
    expect(moodle.urlsFor(101)).toBe(0);

    // 2. Switch to Google Drive folder -> isolated empty journal -> downloads into Drive without touching Downloads journal!
    const driveCfg = unifyConfig({
      destinationMode: 'google_drive',
      googleDriveFolderId: 'driveFolderAlpha123',
    });
    const driveRun1 = await engine(driveCfg, driveAdapter, moodle).run({ mode: 'sync' });
    expect(driveRun1.newFilesCount).toBe(1);
    expect(driveAdapter.files.size).toBe(1);
    expect(moodle.urlsFor(101)).toBe(1);

    // 3. Switch BACK to Downloads -> Downloads journal is still intact -> ZERO re-downloads!
    const dlRun2 = await engine(dlCfg, dlAdapter, moodle).run({ mode: 'sync' });
    expect(dlRun2.newFilesCount).toBe(0);
    expect(moodle.urlsFor(101)).toBe(1);

    // 4. Switch BACK to Google Drive -> Drive journal is still intact -> ZERO re-downloads!
    const driveRun2 = await engine(driveCfg, driveAdapter, moodle).run({ mode: 'sync' });
    expect(driveRun2.newFilesCount).toBe(0);
    expect(moodle.urlsFor(101)).toBe(1);

    // Both destination entries coexist cleanly in IndexedDB
    const dlEntries = await getAllJournalEntries(computeDestinationKey(dlCfg));
    const driveEntries = await getAllJournalEntries(computeDestinationKey(driveCfg));
    expect(dlEntries).toHaveLength(1);
    expect(driveEntries).toHaveLength(1);
  });

  it('Service Worker migrates legacy v0.2.4 journal to old destination BEFORE switching destinations (zero journal wipe)', async () => {
    await putJournalEntry(makeLegacyEntry({ resourceKey: 'rid:501', rid: '501' }));

    vi.resetModules();
    const h = makeSwHarness({
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        destinationMode: 'downloads',
        downloadsSubfolder: 'UCL_Moodle_Sync',
        courseSelectionConfirmed: true,
        discoveredCourses: [SAMPLE_COURSE],
      },
    });
    await import('../../src/background/serviceWorker');

    // Immediately switch to Google Drive BEFORE ever syncing in v0.2.5
    await h.send({
      type: 'UI_SAVE_CONFIG',
      patch: {
        destinationMode: 'google_drive',
        googleConnected: true,
        googleDriveFolderId: 'newDriveFolder99999',
        googleDriveFolderName: 'My UCL Drive',
      },
    });

    // Legacy entry was preserved under downloads:UCL_Moodle_Sync, NOT wiped and NOT leaked into Drive!
    const dlEntry = await getJournalEntry('rid:501', 'downloads:UCL_Moodle_Sync');
    const driveEntry = await getJournalEntry('rid:501', 'drive:newDriveFolder99999');
    expect(dlEntry?.relativePath).toContain('Lecture1.pdf');
    expect(driveEntry).toBeUndefined();
  });

  it('adopts pre-existing user-annotated PDFs & Ally-unified lecture PDFs at a new destination with ZERO overwrite and ZERO Ally calls', async () => {
    const adapter = new MemoryAdapter();
    const annotatedNative = new TextEncoder().encode('%PDF-1.7 STUDENT ANNOTATIONS ON NATIVE PDF');
    const annotatedSlides = new TextEncoder().encode('%PDF-1.7 STUDENT ANNOTATIONS ON SLIDES PDF');
    const handoutPath = `${LECTURES_DIR}/Week 01 - PALS0045 - Handout.pdf`;
    const deckPath = `${LECTURES_DIR}/Week 01 - PALS0045 - Deck.pdf`;
    adapter.files.set(handoutPath, annotatedNative);
    adapter.files.set(deckPath, annotatedSlides);

    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [
        pdf(101, 'Handout', 'Handout.pdf'),
        ppt(102, 'Deck', 'Deck.pptx'),
      ],
      ally: { 102: 'ready' },
    });

    // Brand-new destination (zero journal entries)
    const cfg = unifyConfig({
      destinationMode: 'local_fsaa',
      fsaaFolderName: 'Moved_Folder',
      fsaaFolderToken: 'tok-moved-1',
      fileFormatMode: 'pdf_unified',
    });

    const writeSpy = vi.spyOn(adapter, 'writeStream');
    const res = await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    expect(res.status).toBe('up_to_date');
    expect(res.newFilesCount).toBe(0);
    expect(res.skippedCount).toBe(2);
    // ZERO writes -> user-annotated files are 100% untouched!
    expect(writeSpy).not.toHaveBeenCalled();
    expect(moodle.allyApiCalls).toEqual([]);
    expect(new TextDecoder().decode(adapter.files.get(handoutPath)!)).toBe(
      '%PDF-1.7 STUDENT ANNOTATIONS ON NATIVE PDF'
    );
    expect(new TextDecoder().decode(adapter.files.get(deckPath)!)).toBe(
      '%PDF-1.7 STUDENT ANNOTATIONS ON SLIDES PDF'
    );

    // Adopted entries are recorded in the journal so Sync #2 does zero network probes
    const e101 = await getJournalEntry('rid:101', 'fsaa:tok-moved-1');
    const e102 = await getJournalEntry('rid:102', 'fsaa:tok-moved-1');
    expect(e101?.originalSynced).toBe(true);
    expect(e101?.sha256).toBeNull();
    expect(e102?.pdfUnification).toBe('unified_by_ally_pdf');
    expect(e102?.relativePath).toBe(deckPath);
  });

  it('does NOT adopt a sibling item file when two distinct Moodle resources share the same natural filename', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [
        pdf(201, 'Notes', 'Notes.pdf'),
        pdf(202, 'Notes', 'Notes.pdf'),
      ],
      ally: {},
    });
    const cfg = unifyConfig({ destinationMode: 'local_fsaa', fsaaFolderName: 'Clean', fsaaFolderToken: 'tok-clean-2' });
    const res = await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    expect(res.newFilesCount).toBe(2);
    expect(adapter.files.size).toBe(2);
  });

  it('DownloadsAdapter.probeExistingFile, FsaaAdapter.probeExistingFile, and GoogleDriveAdapter.probeExistingFile adopt pre-existing files read-only', async () => {
    // 1. DownloadsAdapter
    const dlAdapter = new DownloadsAdapter('UCL_Moodle_Sync', {
      downloadBlob: vi.fn(),
      setDownloadsUi: vi.fn(async () => {}),
      searchDownloadExists: vi.fn(async () => true),
      findDownloadByPath: vi.fn(async (suffix: string) =>
        suffix === 'UCL_Moodle_Sync/Course/Lec1.pdf'
          ? { exists: true, downloadId: 777 }
          : { exists: false }
      ),
    });
    expect(await dlAdapter.probeExistingFile('Course/Lec1.pdf')).toEqual({
      exists: true,
      remoteId: '777',
    });
    expect(await dlAdapter.probeExistingFile('Course/Missing.pdf')).toEqual({ exists: false });

    // 2. FsaaAdapter (non-empty file adopted, 0-byte stub NOT adopted)
    const makeFakeDir = (files: Record<string, number>): FileSystemDirectoryHandle =>
      ({
        getDirectoryHandle: async () => makeFakeDir(files),
        getFileHandle: async (name: string) => {
          if (!(name in files)) throw new DOMException('Not found', 'NotFoundError');
          return { getFile: async () => ({ size: files[name] }) };
        },
      }) as unknown as FileSystemDirectoryHandle;
    const fsaa = new FsaaAdapter(makeFakeDir({ 'Exists.pdf': 4096, 'EmptyStub.pdf': 0 }));
    expect(await fsaa.probeExistingFile('Course/Exists.pdf')).toEqual({ exists: true, bytes: 4096 });
    expect(await fsaa.probeExistingFile('Course/EmptyStub.pdf')).toEqual({ exists: false });
    expect(await fsaa.probeExistingFile('Course/Missing.pdf')).toEqual({ exists: false });

    // 3. GoogleDriveAdapter (read-only lookup returns Drive file ID without creating folders)
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.method ?? 'GET').toBe('GET');
      const q = new URL(url).searchParams.get('q') ?? '';
      if (q.includes("name = 'Course'")) {
        return new Response(JSON.stringify({ files: [{ id: 'dirCourse1', name: 'Course' }] }), { status: 200 });
      }
      if (q.includes("name = 'Lec1.pdf'")) {
        return new Response(JSON.stringify({ files: [{ id: 'driveFileAdopted1', name: 'Lec1.pdf' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    });
    const drive = new GoogleDriveAdapter({
      rootFolderId: 'root1234567890',
      tokenProvider: { getAccessToken: async () => 'tok', invalidateAccessToken: async () => {} },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(await drive.probeExistingFile('Course/Lec1.pdf')).toEqual({
      exists: true,
      remoteId: 'driveFileAdopted1',
    });
  });

  it('RPC_FIND_DOWNLOAD_BY_PATH in SW matches extension downloads case/slash-insensitively and ignores foreign downloads', async () => {
    vi.resetModules();
    const h = makeSwHarness();
    await import('../../src/background/serviceWorker');

    h.downloadItems.set(1, {
      id: 1,
      exists: true,
      state: 'complete',
      byExtensionId: 'someone-else',
      filename: 'C:\\Users\\A\\Downloads\\UCL_Moodle_Sync\\a\\Lec1.pdf',
    });
    h.downloadItems.set(2, {
      id: 2,
      exists: true,
      state: 'complete',
      byExtensionId: 'ext-boost-test',
      filename: 'C:\\Users\\A\\Downloads\\UCL_Moodle_Sync\\a\\Lec1.pdf',
    });

    const found = await h.send({
      type: 'RPC_FIND_DOWNLOAD_BY_PATH',
      expectedPathSuffix: 'UCL_Moodle_Sync/a/Lec1.pdf',
    });
    expect(found).toEqual({ exists: true, downloadId: 2 });
  });
});

describe('Popup & Options UI: clickable files, 0-course state, safe radio cards, clarified copy', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await clearAllDbStores();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as any).chrome;
  });

  it('PopupApp makes expanded file items clickable, surfaces inline error when moved/deleted, and copies path cleanly in local_fsaa', async () => {
    const sent: UiToSwMessage[] = [];
    let mode: SyncConfig['destinationMode'] = 'downloads';
    let openFileReply: any = { ok: false, error: 'File was moved, renamed, or removed from your Downloads folder.' };
    const clipboardWrite = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWrite },
    });

    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          sent.push(msg);
          if (msg.type === 'UI_GET_STATE') {
            return {
              config: {
                ...DEFAULT_CONFIG,
                destinationMode: mode,
                fsaaFolderName: 'My_UCL_Folder',
                courseSelectionConfirmed: true,
                discoveredCourses: [SAMPLE_COURSE],
              },
              progress: {
                ...INITIAL_PROGRESS,
                status: 'up_to_date',
                newFilesCount: 1,
                lastSuccessAt: Date.now(),
                courseSummaries: [
                  {
                    courseId: 101,
                    courseCode: 'MODU0001',
                    courseTitle: 'Research Methods',
                    newFilesCount: 1,
                    files: ['2026-27/MODU0001/01 Lectures/Lec1.pdf'],
                    fileRefs: [{ path: '2026-27/MODU0001/01 Lectures/Lec1.pdf', remoteId: '41' }],
                  },
                ],
              },
              nextScheduledAt: Date.now() + 3600_000,
            };
          }
          if (msg.type === 'UI_OPEN_FILE') return openFileReply;
          return { ok: true };
        }),
        openOptionsPage: vi.fn(),
      },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    };

    await act(async () => {
      root.render(<PopupApp />);
    });

    // Expand course row -> click file item -> sends UI_OPEN_FILE with remoteId -> shows inline notice on missing file
    const courseBtn = container.querySelector<HTMLButtonElement>('.course-row-btn')!;
    await act(async () => {
      courseBtn.click();
    });
    const fileBtn = container.querySelector<HTMLButtonElement>('.course-subfile-btn')!;
    expect(fileBtn.textContent).toBe('Lec1.pdf');
    await act(async () => {
      fileBtn.click();
    });
    expect(sent).toContainEqual({
      type: 'UI_OPEN_FILE',
      path: '2026-27/MODU0001/01 Lectures/Lec1.pdf',
      remoteId: '41',
    });
    expect(container.textContent).toContain('moved, renamed, or removed');

    // local_fsaa mode: copies displayPath to clipboard & displays inline info notice (zero blob URL)
    mode = 'local_fsaa';
    openFileReply = {
      ok: true,
      action: 'fsaa_local_only',
      displayPath: 'My_UCL_Folder/2026-27/MODU0001/01 Lectures/Lec1.pdf',
    };
    await act(async () => {
      fileBtn.click();
    });
    expect(clipboardWrite).toHaveBeenCalledWith('My_UCL_Folder/2026-27/MODU0001/01 Lectures/Lec1.pdf');
    expect(container.textContent).toContain('Copied path: My_UCL_Folder/2026-27/MODU0001/01 Lectures/Lec1.pdf');
  });

  it('PopupApp displays clear 0-course selected guidance (Paused / disabled Sync Now) and SW rejects 0-course manual sync', async () => {
    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          if (msg.type === 'UI_GET_STATE') {
            return {
              config: {
                ...DEFAULT_CONFIG,
                courseSelectionConfirmed: true,
                discoveredCourses: [SAMPLE_COURSE],
                coursePreferences: { 101: { courseId: 101, enabled: false } },
              },
              progress: { ...INITIAL_PROGRESS },
              nextScheduledAt: Date.now() + 3600_000,
            };
          }
          return { ok: true };
        }),
        openOptionsPage: vi.fn(),
      },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    };

    await act(async () => {
      root.render(<PopupApp />);
    });

    expect(container.textContent).toContain('No courses selected');
    expect(container.textContent).toContain('Paused (no courses)');
    const syncBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Sync Now'
    )!;
    expect(syncBtn.disabled).toBe(true);

    // Service Worker also returns a clear error instead of silent no-op
    vi.resetModules();
    const h = makeSwHarness({
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        courseSelectionConfirmed: true,
        discoveredCourses: [SAMPLE_COURSE],
        coursePreferences: { 101: { courseId: 101, enabled: false } },
      },
    });
    await import('../../src/background/serviceWorker');
    const trig = await h.send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
    expect(trig.ok).toBe(false);
    expect(trig.error).toMatch(/No courses selected/i);
  });

  it('OptionsApp does NOT switch destinationMode when clicking unconfigured FSAA/Drive radio cards, and clarifies destination & Files toggle copy', async () => {
    const sent: UiToSwMessage[] = [];
    const cfg: SyncConfig = {
      ...DEFAULT_CONFIG,
      destinationMode: 'downloads',
      fsaaFolderName: null,
      googleConnected: false,
      googleDriveFolderId: null,
    };

    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          sent.push(msg);
          if (msg.type === 'UI_GET_STATE') {
            return { config: cfg, progress: { ...INITIAL_PROGRESS }, nextScheduledAt: null };
          }
          return { ok: true, config: cfg };
        }),
        openOptionsPage: vi.fn(),
      },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    };

    await act(async () => {
      root.render(<OptionsApp />);
    });

    // Storage tab explains existing files stay untouched and already-present files are detected automatically
    expect(container.textContent).toContain('existing files untouched');
    expect(container.textContent).toContain('detected automatically');

    // Click unconfigured Custom local folder radio card -> MUST NOT send UI_SAVE_CONFIG!
    const customCard = Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (el) => el.textContent?.includes('Custom local folder')
    )!;
    await act(async () => {
      customCard.click();
    });
    expect(sent.some((m) => m.type === 'UI_SAVE_CONFIG')).toBe(false);
    expect(container.textContent).toContain('Choose a local folder below');

    // Click unconfigured Google Drive radio card -> MUST NOT send UI_SAVE_CONFIG!
    const driveCard = Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (el) => el.textContent?.includes('Google Drive')
    )!;
    await act(async () => {
      driveCard.click();
    });
    expect(sent.some((m) => m.type === 'UI_SAVE_CONFIG')).toBe(false);
    expect(container.textContent).toContain('Connect Google Drive and choose a folder below');

    // Files tab clarifies Keep original slides applies to newly synced files while existing files stay untouched
    await act(async () => {
      container.querySelector<HTMLButtonElement>('#tab-organization')!.click();
    });
    expect(container.textContent).toContain('Applies to newly synced files');
    expect(container.textContent).toContain('already-synced files');
  });
});

describe('Demo mockChrome: clickable files, same-day persistence, destination isolation, 0-course feedback', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as any).chrome;
  });

  it('demonstrates clickable dropdown files, same-day persistence across re-syncs, destination switch without losing prior history, and 0-course guard', async () => {
    vi.useFakeTimers();
    const demo = installDemoChromeMock(() => {});
    const send = (globalThis as any).chrome.runtime.sendMessage as (m: UiToSwMessage) => Promise<any>;

    // 1. Sync Downloads -> produces clickable fileRefs
    await send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
    await vi.advanceTimersByTimeAsync(15_000);
    const state1 = await send({ type: 'UI_GET_STATE' });
    expect(state1.progress.newFilesCount).toBeGreaterThan(0);
    const firstCourse = state1.progress.courseSummaries.find((c: any) => c.newFilesCount > 0);
    expect(firstCourse.fileRefs.length).toBeGreaterThan(0);
    const firstRef = firstCourse.fileRefs[0];

    // Clickable file in Downloads works
    const openDl = await send({ type: 'UI_OPEN_FILE', path: firstRef.path, remoteId: firstRef.remoteId });
    expect(openDl.ok).toBe(true);
    expect(openDl.action).toBe('shown_in_folder');

    // 2. Re-sync SAME day (0 new files) -> preserves today's already-synced list!
    const dlCountBefore = demo.getVirtualFiles().length;
    await send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
    await vi.advanceTimersByTimeAsync(15_000);
    const state2 = await send({ type: 'UI_GET_STATE' });
    expect(state2.progress.newFilesCount).toBe(state1.progress.newFilesCount);
    expect(state2.progress.courseSummaries.find((c: any) => c.courseId === firstCourse.courseId).fileRefs.length).toBe(
      firstCourse.fileRefs.length
    );

    // 3. Switch to Google Drive -> resets transient progress cleanly, then syncs Drive
    await send({ type: 'UI_GOOGLE_CREATE_DEFAULT_FOLDER' });
    const afterSwitch = await send({ type: 'UI_GET_STATE' });
    expect(afterSwitch.progress.status).toBe('idle');
    expect(afterSwitch.progress.courseSummaries).toEqual([]);
    expect(demo.getVirtualFiles()).toEqual([]);

    await send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
    await vi.advanceTimersByTimeAsync(15_000);
    const driveState = await send({ type: 'UI_GET_STATE' });
    const driveRef = driveState.progress.courseSummaries.find((c: any) => c.newFilesCount > 0).fileRefs[0];
    const openDrive = await send({ type: 'UI_OPEN_FILE', path: driveRef.path, remoteId: driveRef.remoteId });
    expect(openDrive).toMatchObject({ ok: true, action: 'opened_drive_file' });

    // Switch BACK to Downloads -> Downloads history is preserved (0 re-downloads!)
    await send({ type: 'UI_SAVE_CONFIG', patch: { destinationMode: 'downloads' } });
    expect(demo.getVirtualFiles().length).toBe(dlCountBefore);
    await send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
    await vi.advanceTimersByTimeAsync(15_000);
    const backDl = await send({ type: 'UI_GET_STATE' });
    expect(backDl.progress.newFilesCount).toBe(0);

    // 4. Uncheck all courses -> UI_TRIGGER_SYNC returns clear error
    await send({
      type: 'UI_SET_COURSE_PREFS',
      prefs: Object.fromEntries(DEMO_COURSES.map((c) => [c.id, { enabled: false }])),
    });
    const zeroRes = await send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
    expect(zeroRes.ok).toBe(false);
    expect(zeroRes.error).toMatch(/No courses selected/i);
  });

  it('demo mockChrome preserves same-day summary on cancel and expires past 05:00 boundary', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 15, 9, 0, 0));
    installDemoChromeMock(() => {});
    const send = (globalThis as any).chrome.runtime.sendMessage as (m: UiToSwMessage) => Promise<any>;

    await send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
    await vi.advanceTimersByTimeAsync(15_000);
    const state1 = await send({ type: 'UI_GET_STATE' });
    expect(state1.progress.newFilesCount).toBeGreaterThan(0);

    // Start a second sync and cancel it immediately -> today's synced list stays intact!
    await send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
    await send({ type: 'UI_CANCEL_SYNC' });
    const afterCancel = await send({ type: 'UI_GET_STATE' });
    expect(afterCancel.progress.newFilesCount).toBe(state1.progress.newFilesCount);
    expect(afterCancel.progress.courseSummaries.length).toBeGreaterThan(0);

    // Advance past next 05:00 academic-day boundary -> expires cleanly
    vi.setSystemTime(new Date(2026, 9, 16, 5, 10, 0));
    const nextDay = await send({ type: 'UI_GET_STATE' });
    expect(nextDay.progress.newFilesCount).toBe(0);
    expect(nextDay.progress.courseSummaries).toEqual([]);
  });
});

describe('Review hardening regressions: Options banners, DB precedence, Candidate isolation, keep_both counts & lookup, collision adoption, cancel/discovery persistence', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await clearAllDbStores();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as any).chrome;
  });

  it('OptionsApp error & folder-unavailable alerts do NOT render stray destination-switching copy', async () => {
    for (const status of ['error', 'needs_folder_selection'] as const) {
      (globalThis as any).chrome = {
        runtime: {
          sendMessage: vi.fn(async (msg: UiToSwMessage) => {
            if (msg.type === 'UI_GET_STATE') {
              return {
                config: { ...DEFAULT_CONFIG, destinationMode: 'local_fsaa', fsaaFolderName: 'MyDir' },
                progress: {
                  ...INITIAL_PROGRESS,
                  status,
                  errorMessage: status === 'error' ? 'Network timeout' : 'Folder missing',
                },
                nextScheduledAt: null,
              };
            }
            return { ok: true };
          }),
          openOptionsPage: vi.fn(),
        },
        storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
      };

      await act(async () => {
        root.render(<OptionsApp />);
      });

      const alerts = Array.from(container.querySelectorAll('.alert'));
      expect(alerts.length).toBeGreaterThan(0);
      for (const alert of alerts) {
        expect(alert.textContent).not.toContain('Switching destinations leaves existing files untouched');
      }
      // Storage tab still shows it exactly once
      const storageMatches = (container.textContent ?? '').match(
        /Switching destinations leaves existing files untouched/g
      );
      expect(storageMatches).toHaveLength(1);
    }
  });

  it('db.ts prefers destination-scoped entries over stale legacy entries and isolates destinations cleanly', async () => {
    const destA = 'downloads:UCL_Moodle_Sync';
    const destB = 'drive:folderB12345';

    // Seed BOTH an older unscoped legacy entry and a newer scoped entry for rid:101
    await putJournalEntry(
      makeLegacyEntry({
        resourceKey: 'rid:101',
        relativePath: 'old/Legacy.pdf',
        syncedAt: 1000,
        lastCheckedAt: 1000,
      })
    );
    await putJournalEntry(
      makeLegacyEntry({
        resourceKey: 'rid:101',
        relativePath: 'new/Scoped.pdf',
        syncedAt: 2000,
        lastCheckedAt: 2000,
      }),
      destA
    );

    const got = await getJournalEntry('rid:101', destA, { includeLegacy: true });
    expect(got?.relativePath).toBe('new/Scoped.pdf');
    const all = await getAllJournalEntries(destA, { includeLegacy: true });
    expect(all.find((e) => e.resourceKey === 'rid:101')?.relativePath).toBe('new/Scoped.pdf');

    // Scoped entry in destA does NOT leak into destB when legacy is migrated
    await migrateLegacyJournalToDestination(destA);
    expect(await getJournalEntry('rid:101', destB, { includeLegacy: true })).toBeUndefined();
  });

  it('mergeDailySummaries keeps header and course totals aligned in keep_both mode (2 fileRefs per 1 item)', () => {
    const dest = 'downloads:UCL_Moodle_Sync';
    const run1: SyncProgressState = {
      ...INITIAL_PROGRESS,
      status: 'up_to_date',
      mode: 'sync',
      newFilesCount: 1,
      allyPdfsCount: 1,
      lastSuccessAt: 1000,
      courseSummaries: [
        {
          courseId: 101,
          courseCode: 'MODU0001',
          courseTitle: 'Research Methods',
          newFilesCount: 1,
          files: ['a/Lec1.pptx', 'a/Lec1_Ally.pdf'],
          fileRefs: [
            { path: 'a/Lec1.pptx', remoteId: '10' },
            { path: 'a/Lec1_Ally.pdf', remoteId: '11' },
          ],
        },
      ],
    };
    const s1 = mergeDailySummaries(null, run1, '2026-10-15', dest, 1000);

    // Run 2 same day: 1 new pptx + its Ally PDF (2 fileRefs, 1 Moodle item)
    const run2: SyncProgressState = {
      ...INITIAL_PROGRESS,
      status: 'up_to_date',
      mode: 'sync',
      newFilesCount: 1,
      allyPdfsCount: 1,
      lastSuccessAt: 2000,
      courseSummaries: [
        {
          courseId: 101,
          courseCode: 'MODU0001',
          courseTitle: 'Research Methods',
          newFilesCount: 1,
          files: ['a/Lec2.pptx', 'a/Lec2_Ally.pdf'],
          fileRefs: [
            { path: 'a/Lec2.pptx', remoteId: '12' },
            { path: 'a/Lec2_Ally.pdf', remoteId: '13' },
          ],
        },
      ],
    };
    const s2 = mergeDailySummaries(s1, run2, '2026-10-15', dest, 2000);
    expect(s2.newFilesCount).toBe(2);
    expect(s2.courseSummaries[0].newFilesCount).toBe(2);
    expect(s2.courseSummaries[0].fileRefs).toHaveLength(4);

    // Run 3 same day: in-place revision of Lec1 (both .pptx and _Ally.pdf overlap, 1 updated item)
    const run3Rev: SyncProgressState = {
      ...INITIAL_PROGRESS,
      status: 'up_to_date',
      mode: 'sync',
      newFilesCount: 0,
      updatedFilesCount: 1,
      allyPdfsCount: 1,
      lastSuccessAt: 3000,
      courseSummaries: [
        {
          courseId: 101,
          courseCode: 'MODU0001',
          courseTitle: 'Research Methods',
          newFilesCount: 1,
          files: ['a/Lec1.pptx', 'a/Lec1_Ally.pdf'],
          fileRefs: [
            { path: 'a/Lec1.pptx', remoteId: '14' },
            { path: 'a/Lec1_Ally.pdf', remoteId: '15' },
          ],
        },
      ],
    };
    const s3 = mergeDailySummaries(s2, run3Rev, '2026-10-15', dest, 3000);
    expect(s3.newFilesCount + s3.updatedFilesCount).toBe(2);
    expect(s3.courseSummaries[0].newFilesCount).toBe(2);
  });

  it('UI_OPEN_FILE in keep_both never opens the original .pptx remoteId when clicking an Ally PDF whose allyRemoteId is missing, and walks ancestor Drive folders', async () => {
    vi.resetModules();
    const h = makeSwHarness({
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        destinationMode: 'downloads',
        downloadsSubfolder: 'UCL_Moodle_Sync',
        courseSelectionConfirmed: true,
        discoveredCourses: [SAMPLE_COURSE],
      },
    });
    await import('../../src/background/serviceWorker');

    // Journal entry in keep_both where original has remoteId='41' and Ally PDF has allyRemoteId=null
    await putJournalEntry(
      makeLegacyEntry({
        resourceKey: 'rid:301',
        rid: '301',
        finalFilename: 'Slides.pptx',
        relativePath: '2026-27/MODU0001/01 Lectures/Slides.pptx',
        remoteId: '41',
        allyPdfStatus: 'synced',
        allyRelativePath: '2026-27/MODU0001/01 Lectures/Slides_Ally.pdf',
        allyRemoteId: null,
      }),
      'downloads:UCL_Moodle_Sync'
    );
    h.downloadItems.set(41, {
      id: 41,
      exists: true,
      state: 'complete',
      byExtensionId: 'ext-boost-test',
      filename: '/Users/stu/Downloads/UCL_Moodle_Sync/2026-27/MODU0001/01 Lectures/Slides.pptx',
    });
    h.downloadItems.set(42, {
      id: 42,
      exists: true,
      state: 'complete',
      byExtensionId: 'ext-boost-test',
      filename: '/Users/stu/Downloads/UCL_Moodle_Sync/2026-27/MODU0001/01 Lectures/Slides_Ally.pdf',
    });

    const openAllyDl = await h.send({
      type: 'UI_OPEN_FILE',
      path: '2026-27/MODU0001/01 Lectures/Slides_Ally.pdf',
    });
    expect(openAllyDl).toEqual({ ok: true, action: 'shown_in_folder' });
    // MUST reveal 42 (Slides_Ally.pdf), NOT 41 (Slides.pptx)!
    expect(h.chrome.downloads.show).toHaveBeenCalledWith(42);

    // Same guard for Google Drive + ancestor dir fallback when immediate parent isn't cached
    await h.send({
      type: 'UI_SAVE_CONFIG',
      patch: {
        destinationMode: 'google_drive',
        googleConnected: true,
        googleConnectedEmail: 'stu@ucl.ac.uk',
        googleDriveFolderId: 'driveRoot999999999',
        googleDriveFolderName: 'UCL_Moodle_Sync',
      },
    });
    await putJournalEntry(
      makeLegacyEntry({
        resourceKey: 'rid:302',
        rid: '302',
        finalFilename: 'Deck.pptx',
        relativePath: '2026-27/MODU0001/01 Lectures/Deck.pptx',
        remoteId: 'drivePptxFileId12345',
        allyPdfStatus: 'synced',
        allyRelativePath: '2026-27/MODU0001/01 Lectures/Deck_Ally.pdf',
        allyRemoteId: null,
      }),
      'drive:driveRoot999999999'
    );
    // Cache ONLY the course ancestor folder (not 01 Lectures)
    await putDriveCacheEntry({
      path: 'dir:2026-27/MODU0001',
      driveId: 'courseAncestorDir123',
      mimeType: 'application/vnd.google-apps.folder',
      updatedAt: Date.now(),
    });
    h.chrome.tabs.create.mockClear();
    const openAllyDrive = await h.send({
      type: 'UI_OPEN_FILE',
      path: '2026-27/MODU0001/01 Lectures/Deck_Ally.pdf',
    });
    // MUST NOT open drivePptxFileId12345; falls back cleanly to closest cached ancestor folder!
    expect(openAllyDrive).toEqual({ ok: true, action: 'opened_drive_folder' });
    expect(h.chrome.tabs.create).toHaveBeenCalledWith({
      url: 'https://drive.google.com/drive/folders/courseAncestorDir123?authuser=stu%40ucl.ac.uk',
    });
  });

  it('adopts BOTH natural and collision-disambiguated pre-existing annotated files (Notes.pdf & Notes_rid202.pdf) with zero overwrite', async () => {
    const adapter = new MemoryAdapter();
    const notes1 = `${LECTURES_DIR}/Week 01 - PALS0045 - Notes.pdf`;
    const notes2 = `${LECTURES_DIR}/Week 01 - PALS0045 - Notes_rid202.pdf`;
    adapter.files.set(notes1, new TextEncoder().encode('%PDF-1.7 USER EDIT 1'));
    adapter.files.set(notes2, new TextEncoder().encode('%PDF-1.7 USER EDIT 2'));

    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [
        pdf(201, 'Notes', 'Notes.pdf'),
        pdf(202, 'Notes', 'Notes.pdf'),
      ],
      ally: {},
    });
    const cfg = unifyConfig({
      destinationMode: 'local_fsaa',
      fsaaFolderName: 'Annotated_Moved',
      fsaaFolderToken: 'tok-disambig-adopt',
    });
    const writeSpy = vi.spyOn(adapter, 'writeStream');
    const res = await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    expect(res.newFilesCount).toBe(0);
    expect(res.skippedCount).toBe(2);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(new TextDecoder().decode(adapter.files.get(notes1)!)).toBe('%PDF-1.7 USER EDIT 1');
    expect(new TextDecoder().decode(adapter.files.get(notes2)!)).toBe('%PDF-1.7 USER EDIT 2');
  });

  it('SW preserves same-day summary in session.PROGRESS across cancelled sync & course discovery without flashing badge, and backfills pre-upgrade lastSuccessAt on dest switch', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 15, 10, 0, 0));

    vi.resetModules();
    const legacyLastTs = Date.now() - 3600_000;
    const h = makeSwHarness({
      [STORAGE_KEYS.LAST_SUCCESS_AT]: legacyLastTs,
      [STORAGE_KEYS.CONFIG]: {
        ...DEFAULT_CONFIG,
        destinationMode: 'downloads',
        downloadsSubfolder: 'UCL_Moodle_Sync',
        courseSelectionConfirmed: true,
        discoveredCourses: [SAMPLE_COURSE],
      },
    });
    await import('../../src/background/serviceWorker');

    // Switch destination BEFORE any v0.2.5 sync -> backfills legacy lastSuccessAt under old dest, then switch back!
    await h.send({ type: 'UI_SAVE_CONFIG', patch: { downloadsSubfolder: 'UCL_Other' } });
    expect((await h.send({ type: 'UI_GET_STATE' })).progress.lastSuccessAt).toBeNull();
    await h.send({ type: 'UI_SAVE_CONFIG', patch: { downloadsSubfolder: 'UCL_Moodle_Sync' } });
    expect((await h.send({ type: 'UI_GET_STATE' })).progress.lastSuccessAt).toBe(legacyLastTs);

    // Sync #1 downloads 1 file
    const t1 = Date.now();
    await h.send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'r-sync-1',
      hadNetworkError: false,
      result: {
        ...INITIAL_PROGRESS,
        status: 'up_to_date',
        mode: 'sync',
        finishedAt: t1,
        lastSuccessAt: t1,
        newFilesCount: 1,
        courseSummaries: [
          {
            courseId: 101,
            courseCode: 'MODU0001',
            courseTitle: 'Research Methods',
            newFilesCount: 1,
            files: ['a/Lec1.pdf'],
            fileRefs: [{ path: 'a/Lec1.pdf', remoteId: '71' }],
          },
        ],
      },
    });

    // Cancelled second sync -> session.PROGRESS still keeps today's list, badge is cleared (NOT '1')
    h.chrome.action.setBadgeText.mockClear();
    await h.send({
      type: 'RPC_SYNC_FINISHED',
      runId: 'r-cancel-2',
      hadNetworkError: false,
      result: {
        ...INITIAL_PROGRESS,
        status: 'idle',
        mode: 'sync',
        finishedAt: Date.now(),
        newFilesCount: 0,
        courseSummaries: [],
      },
    });
    expect(h.chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
    const sessAfterCancel = h.session.data.get(STORAGE_KEYS.PROGRESS) as SyncProgressState;
    expect(sessAfterCancel.newFilesCount).toBe(1);
    expect(sessAfterCancel.courseSummaries).toHaveLength(1);

    // Course refresh (`RPC_DISCOVERY_FINISHED`) -> session.PROGRESS ALSO keeps today's list, badge stays ''
    h.chrome.action.setBadgeText.mockClear();
    await h.send({
      type: 'RPC_DISCOVERY_FINISHED',
      runId: 'r-disc-3',
      progress: {
        status: 'idle',
        mode: null,
        currentStep: 'Found 1 courses',
        finishedAt: Date.now(),
      },
    });
    expect(h.chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
    const sessAfterDisc = h.session.data.get(STORAGE_KEYS.PROGRESS) as SyncProgressState;
    expect(sessAfterDisc.newFilesCount).toBe(1);
    expect(sessAfterDisc.courseSummaries).toHaveLength(1);
  });

  it('PopupApp with 0 selected courses and prior lastSuccessAt does NOT show contradictory "Everything is up to date."', async () => {
    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          if (msg.type === 'UI_GET_STATE') {
            return {
              config: {
                ...DEFAULT_CONFIG,
                courseSelectionConfirmed: true,
                discoveredCourses: [SAMPLE_COURSE],
                coursePreferences: { 101: { courseId: 101, enabled: false } },
              },
              progress: {
                ...INITIAL_PROGRESS,
                status: 'up_to_date',
                lastSuccessAt: Date.now() - 60_000,
                courseSummaries: [],
              },
              nextScheduledAt: Date.now() + 3600_000,
            };
          }
          return { ok: true };
        }),
        openOptionsPage: vi.fn(),
      },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    };

    await act(async () => {
      root.render(<PopupApp />);
    });

    expect(container.textContent).toContain('No courses selected');
    expect(container.textContent).toContain('Paused (no courses)');
    expect(container.textContent).not.toContain('Everything is up to date.');
  });
});
