import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/shared/constants';
import { DEMO_COURSES, installDemoChromeMock, type DemoController } from '../../src/demo/mockChrome';
import type { SyncConfig, SyncProgressState } from '../../src/shared/types';

type Send = (msg: unknown) => Promise<any>;

describe('demo mock chrome mirrors the service worker', () => {
  let demo: DemoController;
  let send: Send;

  beforeEach(() => {
    demo = installDemoChromeMock(() => {});
    send = (globalThis as unknown as { chrome: { runtime: { sendMessage: Send } } }).chrome.runtime.sendMessage;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as { chrome?: unknown }).chrome;
  });

  it('UI_SAVE_CONFIG normalizes legacy Ally flags into a consistent fileFormatMode', async () => {
    let res = await send({ type: 'UI_SAVE_CONFIG', patch: { allyAlwaysKeepCopy: true } });
    expect(res.config).toMatchObject({ fileFormatMode: 'keep_both', allyEnabled: true, allyAlwaysKeepCopy: true });
    res = await send({ type: 'UI_SAVE_CONFIG', patch: { allyEnabled: false } });
    expect(res.config).toMatchObject({ fileFormatMode: 'originals_only', allyEnabled: false, allyAlwaysKeepCopy: false });
    res = await send({ type: 'UI_SAVE_CONFIG', patch: { fileFormatMode: 'pdf_unified', allyEnabled: false } });
    expect(res.config).toMatchObject({ fileFormatMode: 'pdf_unified', allyEnabled: true, allyAlwaysKeepCopy: false });
  });

  it('course prefs: deep-merge sectionFolderNames, ignore undefined, omit enabled on non-toggle updates & reset via null', async () => {
    const past = DEMO_COURSES.find((c) => !c.isInProgress)!;
    // Drop the stored pref so the course is "unknown"
    const cfg = demo.getConfig();
    const { [past.id]: _drop, ...rest } = cfg.coursePreferences;
    await send({ type: 'UI_SAVE_CONFIG', patch: { coursePreferences: rest } as Partial<SyncConfig> });

    let res = await send({ type: 'UI_SET_COURSE_PREF', courseId: past.id, pref: { sectionFolderNames: { 1: 'Week 01' } } });
    // Non-toggle updates keep `enabled` omitted (Auto -> follows course.isInProgress)
    expect('enabled' in res.config.coursePreferences[past.id]).toBe(false);
    res = await send({
      type: 'UI_SET_COURSE_PREFS',
      prefs: { [past.id]: { sectionFolderNames: { 2: 'Week 02' }, customFolderName: undefined, enabled: true } },
    });
    expect(res.config.coursePreferences[past.id].sectionFolderNames).toEqual({ 1: 'Week 01', 2: 'Week 02' });
    expect('customFolderName' in res.config.coursePreferences[past.id]).toBe(false);
    expect(res.config.coursePreferences[past.id].enabled).toBe(true);
    // Resetting via `enabled: null` clears manual override back to Auto
    res = await send({ type: 'UI_SET_COURSE_PREF', courseId: past.id, pref: { enabled: null } });
    expect('enabled' in res.config.coursePreferences[past.id]).toBe(false);
  });

  it('UI_RESET_ALL_DATA returns the reset config', async () => {
    await send({ type: 'UI_SAVE_CONFIG', patch: { fileFormatMode: 'keep_both' } });
    const res = await send({ type: 'UI_RESET_ALL_DATA' });
    expect(res.ok).toBe(true);
    expect(res.config.fileFormatMode).toBe(DEFAULT_CONFIG.fileFormatMode);
    expect(res.config.discoveredCourses).toEqual(DEMO_COURSES);
  });

  it('scan preview marks only items with nothing to write as unified_pdf (Ally-first items are new)', async () => {
    vi.useFakeTimers();
    await send({ type: 'UI_SAVE_CONFIG', patch: { fileFormatMode: 'pdf_unified' } });
    // Enable every demo course so the native-sibling sample is planned
    await send({
      type: 'UI_SET_COURSE_PREFS',
      prefs: Object.fromEntries(DEMO_COURSES.map((c) => [c.id, { enabled: true }])),
    });
    await send({ type: 'UI_TRIGGER_SYNC', mode: 'scan' });
    await vi.advanceTimersByTimeAsync(1000);
    const state = await send({ type: 'UI_GET_STATE' });
    const preview = (state.progress as SyncProgressState).scanPreview ?? [];
    expect(preview.length).toBeGreaterThan(0);
    const allyFirst = preview.filter((p) => p.willGenerateAllyPdf);
    expect(allyFirst.length).toBeGreaterThan(0);
    for (const p of allyFirst) {
      expect(p.status).toBe('new');
      expect(p.relativePath.endsWith('.pdf')).toBe(true);
    }
    const merged = preview.filter((p) => p.status === 'unified_pdf');
    expect(merged.length).toBeGreaterThan(0);
    for (const p of merged) expect(p.relativePath).toBe('');
  });

  it('master manifest is written whenever generateIndexMd is on (not only for ucl_strict)', async () => {
    vi.useFakeTimers();
    await send({ type: 'UI_SAVE_CONFIG', patch: { generateIndexMd: true, namingPreset: 'smart_hierarchy' } });
    await send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
    await vi.advanceTimersByTimeAsync(20_000);
    const paths = demo.getVirtualFiles().map((f) => f.path);
    expect(paths).toContain('INDEX.md');
    expect(paths).toContain('99_System_and_Reports/00_COURSE_MATERIALS_MASTER_MANIFEST.md');
  });

  it('destination changes for FSAA folder / Drive folder clear the virtual files', async () => {
    vi.useFakeTimers();
    await send({ type: 'UI_SAVE_CONFIG', patch: { destinationMode: 'local_fsaa', fsaaFolderName: 'A' } });
    await send({ type: 'UI_TRIGGER_SYNC', mode: 'sync' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(demo.getVirtualFiles().length).toBeGreaterThan(0);
    await send({ type: 'UI_SAVE_CONFIG', patch: { fsaaFolderName: 'B' } });
    expect(demo.getVirtualFiles()).toEqual([]);
  });
});
