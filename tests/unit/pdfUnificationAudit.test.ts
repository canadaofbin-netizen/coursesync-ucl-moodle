import { beforeEach, describe, expect, it } from 'vitest';
import { RateLimiter } from '../../src/core/rateLimiter';
import { SyncEngine } from '../../src/core/syncEngine';
import { clearAllDbStores, getJournalEntry, getSyncLogs, putJournalEntry } from '../../src/shared/db';
import type { CoursePreference, SyncJournalEntry } from '../../src/shared/types';
import {
  COURSE,
  MemoryAdapter,
  type MoodleState,
  WEEK1,
  config,
  engine,
  makeMoodle,
  officeBody,
  pdf,
  pdfBody,
  ppt,
  sha256Of,
} from './helpers/unifyHarness';

const DIR = 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro';
const DOWNLOADS_REFUSAL = "PDF saved; original kept because the Downloads folder can't confirm it wasn't edited";

/** Downloads-mode destination: every delete is refused (user edits cannot be verified). */
function downloadsAdapter(): MemoryAdapter {
  const a = new MemoryAdapter();
  a.mode = 'downloads';
  a.deleteOwnedFile = async () => ({ removed: false, reason: 'cannot verify the file was not edited' });
  return a;
}

beforeEach(async () => {
  await clearAllDbStores();
});

describe('late lecturer PDF colliding with our Ally PDF (P1)', () => {
  it('the lecturer PDF takes the Ally PDF path itself (never stranded at _ridNNN)', async () => {
    const adapter = new MemoryAdapter();
    const state: MoodleState = { sections: [WEEK1], cms: [ppt(101, 'Lecture 3', 'Lecture3.pptx')], ally: { 101: 'ready' } };
    const moodle = makeMoodle(state);
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(adapter.keys()).toEqual([`${DIR}/Lecture3.pdf`]);
    expect((await getJournalEntry('rid:101'))?.allyRemoteId).toBe(`id:${DIR}/Lecture3.pdf`);

    state.cms.push(pdf(102, 'Lecture 3 PDF', 'Lecture3.pdf'));
    const run2 = await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(run2.errorCount).toBe(0);
    expect((await getJournalEntry('rid:102'))?.relativePath).toBe(`${DIR}/Lecture3.pdf`);
    expect(adapter.keys()).toEqual([`${DIR}/Lecture3.pdf`]);
    expect(adapter.text(`${DIR}/Lecture3.pdf`)).toBe('%PDF-1.7 lecturer 102');
    expect(await getJournalEntry('rid:101')).toMatchObject({
      pdfUnification: 'unified_by_native_pdf',
      relativePath: '',
      allyRelativePath: null,
      allyRemoteId: null,
    });

    // Stable afterwards
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(adapter.keys()).toEqual([`${DIR}/Lecture3.pdf`]);
    expect(moodle.allyApiCalls).toEqual([101]);
  });

  it('delete refused (Downloads): both kept, Office entry replace_blocked, one info line, no retry loop', async () => {
    const adapter = downloadsAdapter();
    const state: MoodleState = { sections: [WEEK1], cms: [ppt(101, 'Lecture 3', 'Lecture3.pptx')], ally: { 101: 'ready' } };
    const moodle = makeMoodle(state);
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    state.cms.push(pdf(102, 'Lecture 3 PDF', 'Lecture3.pdf'));
    await engine(config(), adapter, moodle).run({ mode: 'sync' });

    const native = await getJournalEntry('rid:102');
    expect(native?.relativePath).not.toBe(`${DIR}/Lecture3.pdf`);
    expect(adapter.files.has(`${DIR}/Lecture3.pdf`)).toBe(true); // Ally PDF never deleted
    expect(adapter.text(native!.relativePath)).toBe('%PDF-1.7 lecturer 102');
    expect((await getJournalEntry('rid:101'))?.pdfUnification).toBe('replace_blocked');
    const infos = (await getSyncLogs()).filter((l) => l.message === DOWNLOADS_REFUSAL);
    expect(infos).toHaveLength(1);
    expect(infos[0].level).toBe('info');

    const opensBefore = moodle.fetchImpl.mock.calls.length;
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect((await getSyncLogs()).filter((l) => l.message === DOWNLOADS_REFUSAL)).toHaveLength(1);
    expect(moodle.urlsFor(101)).toBe(1);
    expect(moodle.urlsFor(102)).toBe(1);
    expect(moodle.fetchImpl.mock.calls.length - opensBefore).toBeLessThan(10);
  });
});

describe('Ally permanent HTTP errors (P1)', () => {
  it('413 -> unsupported_too_large, 400 -> failed_permanent; originals kept, never retried', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [ppt(101, 'Deck A', 'DeckA.pptx'), ppt(102, 'Deck B', 'DeckB.pptx')],
      ally: { 101: 'too_large', 102: 'bad_request' },
    });
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(await getJournalEntry('rid:101')).toMatchObject({
      allyPdfStatus: 'unsupported_too_large',
      pdfUnification: 'original_kept_permanent',
    });
    expect(await getJournalEntry('rid:102')).toMatchObject({
      allyPdfStatus: 'failed_permanent',
      pdfUnification: 'original_kept_permanent',
    });
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(moodle.allyApiCalls).toEqual([101, 102]);
  });
});

describe('in-place revision that can no longer be converted (P1)', () => {
  const setup = () => {
    let etag = 'v1';
    const state: MoodleState = {
      sections: [WEEK1],
      cms: [{ id: 101, name: 'Deck', section: 1, file: () => ({ filename: 'Deck.pptx', body: officeBody(101), etag }) }],
      ally: { 101: 'ready' },
    };
    return { state, moodle: makeMoodle(state), bump: () => (etag = 'v2') };
  };

  it('removes the stale v1 Ally PDF when the revision becomes original_kept_permanent', async () => {
    const adapter = new MemoryAdapter();
    const { state, moodle, bump } = setup();
    const cfg = config({ revisionCheckWindow: 'all_active' });
    await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    bump();
    state.ally[101] = 'forbidden';
    await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    expect(adapter.keys()).toEqual([`${DIR}/Deck.pptx`]);
    expect(adapter.deleted).toEqual([`${DIR}/Deck.pdf`]);
    expect(await getJournalEntry('rid:101')).toMatchObject({
      pdfUnification: 'original_kept_permanent',
      relativePath: `${DIR}/Deck.pptx`,
      allyRelativePath: null,
      allySha256: null,
      allyRemoteId: null,
    });
  });

  it('stale v1 PDF that cannot be removed: replace_blocked, both kept', async () => {
    const adapter = downloadsAdapter();
    const { state, moodle, bump } = setup();
    const cfg = config({ revisionCheckWindow: 'all_active' });
    await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    bump();
    state.ally[101] = 'forbidden';
    await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    expect(adapter.keys()).toEqual([`${DIR}/Deck.pdf`, `${DIR}/Deck.pptx`]);
    expect(await getJournalEntry('rid:101')).toMatchObject({
      pdfUnification: 'replace_blocked',
      allyRelativePath: `${DIR}/Deck.pdf`,
    });
  });

  it('pdf_pending revision exhausting retries also cleans up the stale v1 PDF', async () => {
    const adapter = new MemoryAdapter();
    const { state, moodle, bump } = setup();
    const cfg = config({ revisionCheckWindow: 'all_active' });
    await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    bump();
    state.ally[101] = 'pending';
    for (let i = 0; i < 6; i++) await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    expect(await getJournalEntry('rid:101')).toMatchObject({
      pdfUnification: 'original_kept_permanent',
      allyPdfStatus: 'failed_permanent',
      allyRelativePath: null,
    });
    expect(adapter.keys()).toEqual([`${DIR}/Deck.pptx`]);
  });

  it('a revised unified deck is deferred with the probe headers (no extra GET when Ally succeeds)', async () => {
    const adapter = new MemoryAdapter();
    const { moodle, bump } = setup();
    const cfg = config({ revisionCheckWindow: 'all_active' });
    await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    expect(moodle.urlsFor(101)).toBe(1);
    bump();
    const run2 = await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    expect(run2.updatedFilesCount).toBe(1);
    expect(moodle.urlsFor(101)).toBe(2); // the probe only
    expect(await getJournalEntry('rid:101')).toMatchObject({ etag: '"v2"', pdfUnification: 'unified_by_ally_pdf' });
  });
});

describe('journaled lecturer PDF whose refresh fails this run (P1)', () => {
  it('still suppresses its Office sibling (no re-download)', async () => {
    const adapter = new MemoryAdapter();
    let pdfEtag = 'p1';
    const state: MoodleState = {
      sections: [WEEK1],
      cms: [
        ppt(101, 'Lecture 3', 'Lecture3.pptx'),
        { id: 102, name: 'Lecture 3 PDF', section: 1, file: () => ({ filename: 'Lecture3.pdf', body: pdfBody('lecturer 102'), etag: pdfEtag }) },
      ],
      ally: { 101: 'ready' },
    };
    const moodle = makeMoodle(state);
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect((await getJournalEntry('rid:101'))?.pdfUnification).toBe('unified_by_native_pdf');

    // The lecturer PDF is revised but writing it fails this run
    pdfEtag = 'p2';
    adapter.failWrites.add(`${DIR}/Lecture3.pdf`);
    const run2 = await engine(config({ revisionCheckWindow: 'all_active' }), adapter, moodle).run({ mode: 'sync' });
    expect(run2.errorCount).toBe(1);
    expect(adapter.keys()).toEqual([`${DIR}/Lecture3.pdf`]);
    expect((await getJournalEntry('rid:101'))?.pdfUnification).toBe('unified_by_native_pdf');
    expect(moodle.allyApiCalls).toEqual([]);
  });
});

describe('unified_by_native_pdf honours the revision window (P1)', () => {
  it('probes under all_active and records the revised Office metadata; manual_only does not probe', async () => {
    const adapter = new MemoryAdapter();
    let etag = 'v1';
    const state: MoodleState = {
      sections: [WEEK1],
      cms: [
        { id: 101, name: 'Lecture 3', section: 1, file: () => ({ filename: 'Lecture3.pptx', body: officeBody(101), etag }) },
        pdf(102, 'Lecture 3 PDF', 'Lecture3.pdf'),
      ],
      ally: { 101: 'ready' },
    };
    const moodle = makeMoodle(state);
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    etag = 'v2';
    await engine(config({ revisionCheckWindow: 'manual_only' }), adapter, moodle).run({ mode: 'sync' });
    expect(moodle.urlsFor(101)).toBe(1);
    expect((await getJournalEntry('rid:101'))?.etag).toBe('"v1"');

    await engine(config({ revisionCheckWindow: 'all_active' }), adapter, moodle).run({ mode: 'sync' });
    expect(moodle.urlsFor(101)).toBe(2); // one header-only probe, no download
    expect(await getJournalEntry('rid:101')).toMatchObject({ etag: '"v2"', pdfUnification: 'unified_by_native_pdf' });
    expect(adapter.keys()).toEqual([`${DIR}/Lecture3.pdf`]);
  });
});

describe('Phase B pdf_pending swap (P1)', () => {
  it('finalizes to unified_by_ally_pdf with allyRetryCount reset and the Ally remoteId recorded', async () => {
    const adapter = new MemoryAdapter();
    const state: MoodleState = { sections: [WEEK1], cms: [ppt(101, 'Deck', 'Deck.pptx')], ally: { 101: 'pending' } };
    const moodle = makeMoodle(state);
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    state.ally[101] = 'ready';
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(await getJournalEntry('rid:101')).toMatchObject({
      pdfUnification: 'unified_by_ally_pdf',
      allyRetryCount: 0,
      allyRemoteId: `id:${DIR}/Deck.pdf`,
      remoteId: `id:${DIR}/Deck.pdf`,
    });
  });

  it('journals replace_blocked (not pdf_pending) while the delete is in flight', async () => {
    const adapter = new MemoryAdapter();
    const state: MoodleState = { sections: [WEEK1], cms: [ppt(101, 'Deck', 'Deck.pptx')], ally: { 101: 'pending' } };
    const moodle = makeMoodle(state);
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    state.ally[101] = 'ready';
    const seen: Array<string | undefined> = [];
    const del = adapter.deleteOwnedFile!;
    adapter.deleteOwnedFile = async (opts) => {
      seen.push((await getJournalEntry('rid:101'))?.pdfUnification);
      return del(opts);
    };
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(seen).toEqual(['replace_blocked']);
  });

  it('retries the cleanup of a leftover `pdf_pending` + synced entry (interrupted older swap)', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({ sections: [WEEK1], cms: [ppt(101, 'Deck', 'Deck.pptx')], ally: { 101: 'ready' } });
    const pptPath = `${DIR}/Deck.pptx`;
    const pdfPath = `${DIR}/Deck.pdf`;
    const pdfBytes = pdfBody('Ally 101');
    adapter.files.set(pptPath, officeBody(101));
    adapter.files.set(pdfPath, pdfBytes);
    const leftover: SyncJournalEntry = {
      resourceKey: 'rid:101',
      rid: '101',
      courseId: COURSE.id,
      s3ObjectKey: null,
      etag: '"101-v1"',
      lastModified: null,
      httpContentLength: officeBody(101).byteLength,
      finalFilename: 'Deck.pptx',
      relativePath: pptPath,
      sha256: sha256Of(officeBody(101)),
      bytesWritten: officeBody(101).byteLength,
      originalSynced: true,
      allyPdfStatus: 'synced',
      allyRetryCount: 1,
      allyRelativePath: pdfPath,
      allySha256: sha256Of(pdfBytes),
      pdfUnification: 'pdf_pending',
      syncedAt: Date.now(),
      lastCheckedAt: Date.now(),
      remoteId: `id:${pptPath}`,
      source: 'live',
    };
    await putJournalEntry(leftover);
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(adapter.keys()).toEqual([pdfPath]);
    expect(await getJournalEntry('rid:101')).toMatchObject({
      pdfUnification: 'unified_by_ally_pdf',
      relativePath: pdfPath,
      allyRetryCount: 0,
    });
    expect(moodle.allyApiCalls).toEqual([]);
  });
});

describe('smart_hierarchy pins survive a mid-course abort (P1)', () => {
  it('flushes newly pinned week folders even when the run is cancelled', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1, { number: 2, title: 'Week 2: Regression' }],
      cms: [pdf(102, 'Lecture 1', 'Lecture1.pdf', 1), pdf(202, 'Lecture 2', 'Lecture2.pdf', 2)],
      ally: {},
    });
    const ctrl = new AbortController();
    const write = adapter.writeStream.bind(adapter);
    adapter.writeStream = async (p, s) => {
      const r = await write(p, s);
      ctrl.abort(new DOMException('Aborted', 'AbortError'));
      return r;
    };
    const patches: Array<Record<number, Partial<CoursePreference>>> = [];
    const eng = new SyncEngine({
      config: config({ namingPreset: 'smart_hierarchy' }),
      adapter,
      fetchImpl: moodle.fetchImpl as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
      onCoursePreferencesUpdated: async (p) => {
        patches.push(p);
      },
    });
    await expect(eng.run({ mode: 'sync', signal: ctrl.signal })).rejects.toBeTruthy();
    expect(patches).toHaveLength(1);
    expect(patches[0][COURSE.id]?.sectionFolderNames?.['id:1001']).toBeTruthy();
    expect(patches[0][COURSE.id]?.pinnedSmartRoot).toBeTruthy();
    expect(patches[0][COURSE.id]).not.toHaveProperty('enabled');
  });
});
