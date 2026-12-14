import { beforeEach, describe, expect, it } from 'vitest';
import { isSameContentPair } from '../../src/core/allyClient';
import {
  clearAllDbStores,
  getJournalByCourse,
  getJournalEntry,
  getSyncLogs,
  putJournalEntry,
} from '../../src/shared/db';
import type { CoursePreference, SyncJournalEntry } from '../../src/shared/types';
import {
  COURSE,
  MemoryAdapter,
  type MoodleState,
  WEEK1,
  WEEK2,
  config,
  engine,
  makeMoodle,
  officeBody,
  pdf,
  ppt,
  sha256Of,
} from './helpers/unifyHarness';

beforeEach(async () => {
  await clearAllDbStores();
});

// ---------------------------------------------------------------------------

describe('isSameContentPair', () => {
  const f = (filename: string, activityName = filename, folderName: string | null = null) => ({
    filename,
    activityName,
    folderName,
    kind: 'resource',
  });

  it('matches equal stems and format-labelled activity names', () => {
    expect(isSameContentPair(f('Lecture3.pptx'), f('Lecture3.pdf'))).toBe(true);
    expect(isSameContentPair(f('Lecture3_slides.pptx'), f('Lecture3.pdf'))).toBe(true);
    expect(isSameContentPair(f('L3.pptx', 'Lecture 3 (PPT) File'), f('export.pdf', 'Lecture 3 (PDF) File'))).toBe(true);
    expect(isSameContentPair(f('a.pptx', 'Lecture 3 - PowerPoint version'), f('b.pdf', 'Lecture 3 - PDF version'))).toBe(true);
  });

  it('never pairs asymmetric companion PDFs, other containers, or generic names (while matching identical companion stems)', () => {
    expect(isSameContentPair(f('Lecture 3.pptx'), f('Lecture 3 notes.pdf'))).toBe(false);
    expect(isSameContentPair(f('Lecture 3 Notes.docx'), f('Lecture 3 Notes.pdf'))).toBe(true);
    expect(isSameContentPair(f('Week1_questions.pptx'), f('Week1_questions.pdf'))).toBe(true);
    expect(isSameContentPair(f('x.pptx', 'Lecture 3 (PPT)'), f('y.pdf', 'Lecture 3 solutions (PDF)'))).toBe(false);
    expect(isSameContentPair(f('Deck.pptx', 'Deck', 'Folder A'), f('Deck.pdf', 'Deck', null))).toBe(false);
    expect(isSameContentPair(f('x.pptx', 'Slides File'), f('y.pdf', 'PDF File'))).toBe(false);
    expect(
      isSameContentPair(
        { filename: 'x.pptx', activityName: 'Week 3', folderName: 'F', kind: 'folder_file' },
        { filename: 'y.pdf', activityName: 'Week 3', folderName: 'F', kind: 'folder_file' }
      )
    ).toBe(false);
  });
});

describe('PDF unification (pdf_unified)', () => {
  it('PPT listed before its PDF: only the PDF is stored, PPT body released after the header; 2nd sync does not re-download', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [ppt(101, 'Lecture 3 slides', 'Lecture3.pptx'), pdf(102, 'Lecture 3 PDF', 'Lecture3.pdf')],
      ally: { 101: 'ready' },
    });
    const run = await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(run.status).toBe('up_to_date');
    expect(adapter.keys()).toEqual(['PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro/Lecture3.pdf']);
    expect(adapter.text(adapter.keys()[0])).toBe('%PDF-1.7 lecturer 102');
    expect(moodle.bodyStats.get(101)).toMatchObject({ cancelled: true, opens: 1 });
    expect(moodle.bodyStats.get(101)!.chunksServed).toBeLessThan(3);
    expect(moodle.allyApiCalls).toEqual([]);
    const e = await getJournalEntry('rid:101');
    expect(e).toMatchObject({
      originalSynced: false,
      relativePath: '',
      pdfUnification: 'unified_by_native_pdf',
      allyPdfStatus: 'skipped_native_pdf',
      finalFilename: 'Lecture3.pptx',
      etag: '"101-v1"',
    });
    expect(run.newFilesCount).toBe(1);
    expect(run.skippedCount).toBe(1);

    const run2 = await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(run2.newFilesCount).toBe(0);
    expect(moodle.urlsFor(101)).toBe(1);
    expect(adapter.keys()).toHaveLength(1);
    expect((await getJournalEntry('rid:101'))?.pdfUnification).toBe('unified_by_native_pdf');
  });

  it('pairs by activity name only (`Lecture 3 (PPT)` / `Lecture 3 (PDF)`)', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [ppt(101, 'Lecture 3 (PPT)', 'L3_final_v2.pptx'), pdf(102, 'Lecture 3 (PDF)', 'lec03-export.pdf')],
      ally: { 101: 'ready' },
    });
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(adapter.keys()).toEqual(['PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro/lec03-export.pdf']);
    expect((await getJournalEntry('rid:101'))?.pdfUnification).toBe('unified_by_native_pdf');
  });

  it('`Lecture 3 notes.pdf` is not the deck: the PPT goes Ally-first instead', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [ppt(101, 'Lecture 3', 'Lecture 3.pptx'), pdf(102, 'Lecture 3 notes', 'Lecture 3 notes.pdf')],
      ally: { 101: 'ready' },
    });
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    const dir = 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro';
    expect(adapter.keys()).toEqual([`${dir}/Lecture 3 notes.pdf`, `${dir}/Lecture 3.pdf`]);
    expect(adapter.text(`${dir}/Lecture 3.pdf`)).toBe('%PDF-1.7 Ally 101');
    expect((await getJournalEntry('rid:101'))?.pdfUnification).toBe('unified_by_ally_pdf');
  });

  it('same file name in different sections is not a pair', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1, WEEK2],
      cms: [ppt(101, 'Intro', 'Intro.pptx', 1), pdf(201, 'Intro', 'Intro.pdf', 2)],
      ally: { 101: 'ready' },
    });
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(adapter.keys()).toEqual([
      'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro/Intro.pdf',
      'PALS0045 - Intermediate Statistical Methods/02_Week 2_ Regression/Intro.pdf',
    ]);
    expect((await getJournalEntry('rid:101'))?.pdfUnification).toBe('unified_by_ally_pdf');
  });

  it('PPT alone with Ally ready: only `<stem>.pdf` is stored, the PPT is never written', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({ sections: [WEEK1], cms: [ppt(101, 'Deck', 'Deck.pptx')], ally: { 101: 'ready' } });
    const run = await engine(config(), adapter, moodle).run({ mode: 'sync' });
    const path = 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro/Deck.pdf';
    expect(adapter.keys()).toEqual([path]);
    expect(moodle.bodyStats.get(101)).toMatchObject({ cancelled: true, opens: 1 });
    expect(run).toMatchObject({ newFilesCount: 1, allyPdfsCount: 1, errorCount: 0 });
    expect(run.recentFiles[0]).toMatchObject({ path, kind: 'ally_pdf' });
    const e = await getJournalEntry('rid:101');
    expect(e).toMatchObject({
      relativePath: path,
      allyRelativePath: path,
      finalFilename: 'Deck.pptx',
      originalSynced: true,
      allyPdfStatus: 'synced',
      pdfUnification: 'unified_by_ally_pdf',
      etag: '"101-v1"',
      httpContentLength: officeBody(101).byteLength,
    });
    expect(e?.sha256).toBe(sha256Of(adapter.files.get(path)!));
    expect(e?.allySha256).toBe(e?.sha256);

    // Unchanged second sync: nothing requested again
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(moodle.allyApiCalls).toEqual([101]);
    expect(moodle.urlsFor(101)).toBe(1);
  });

  it('in-place revision of a unified deck re-requests Ally and overwrites the same PDF; the PPT is still never stored', async () => {
    const adapter = new MemoryAdapter();
    let etag = 'v1';
    const state: MoodleState = {
      sections: [WEEK1],
      cms: [{ id: 101, name: 'Deck', section: 1, file: () => ({ filename: 'Deck.pptx', body: officeBody(101), etag }) }],
      ally: { 101: 'ready' },
    };
    const moodle = makeMoodle(state);
    const cfg = config({ revisionCheckWindow: 'all_active' });
    await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    etag = 'v2';
    const run2 = await engine(cfg, adapter, moodle).run({ mode: 'sync' });
    expect(run2.updatedFilesCount).toBe(1);
    expect(moodle.allyApiCalls).toEqual([101, 101]);
    expect(adapter.keys()).toEqual(['PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro/Deck.pdf']);
    expect((await getJournalEntry('rid:101'))).toMatchObject({ etag: '"v2"', pdfUnification: 'unified_by_ally_pdf' });
  });

  it('PPT alone with Ally pending: PPT kept temporarily, replaced by the PDF on the next sync', async () => {
    const adapter = new MemoryAdapter();
    const state: MoodleState = { sections: [WEEK1], cms: [ppt(101, 'Deck', 'Deck.pptx')], ally: { 101: 'pending' } };
    const moodle = makeMoodle(state);
    const dir = 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro';

    const run1 = await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(adapter.keys()).toEqual([`${dir}/Deck.pptx`]);
    expect(run1.newFilesCount).toBe(1);
    expect(moodle.allyApiCalls).toEqual([101]); // not queued again for Phase B in the same run
    expect(await getJournalEntry('rid:101')).toMatchObject({
      pdfUnification: 'pdf_pending',
      allyPdfStatus: 'pending_retry',
      allyRetryCount: 1,
      relativePath: `${dir}/Deck.pptx`,
    });

    state.ally[101] = 'ready';
    const run2 = await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(run2.allyPdfsCount).toBe(1);
    expect(adapter.keys()).toEqual([`${dir}/Deck.pdf`]);
    expect(adapter.deleted).toEqual([`${dir}/Deck.pptx`]);
    const e = await getJournalEntry('rid:101');
    expect(e).toMatchObject({
      pdfUnification: 'unified_by_ally_pdf',
      relativePath: `${dir}/Deck.pdf`,
      allyRelativePath: `${dir}/Deck.pdf`,
      remoteId: `id:${dir}/Deck.pdf`,
      originalSynced: true,
    });
    expect(e?.sha256).toBe(sha256Of(adapter.files.get(`${dir}/Deck.pdf`)!));
    expect(moodle.urlsFor(101)).toBe(2); // header open in run 1 + temporary original in run 1, nothing in run 2
  });

  it('a temporary PPT the user edited is never deleted (replace_blocked, both kept)', async () => {
    const adapter = new MemoryAdapter();
    const state: MoodleState = { sections: [WEEK1], cms: [ppt(101, 'Deck', 'Deck.pptx')], ally: { 101: 'pending' } };
    const moodle = makeMoodle(state);
    const dir = 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro';
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    adapter.files.set(`${dir}/Deck.pptx`, new Uint8Array([0x50, 0x4b, 3, 4, 9, 9, 9]));

    state.ally[101] = 'ready';
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(adapter.keys()).toEqual([`${dir}/Deck.pdf`, `${dir}/Deck.pptx`]);
    expect(adapter.deleted).toEqual([]);
    expect(await getJournalEntry('rid:101')).toMatchObject({
      pdfUnification: 'replace_blocked',
      relativePath: `${dir}/Deck.pptx`,
      allyRelativePath: `${dir}/Deck.pdf`,
      allyPdfStatus: 'synced',
    });
    const logs = await getSyncLogs();
    expect(logs.some((l) => l.level === 'warn' && l.message.startsWith('PDF saved but original kept:'))).toBe(true);
  });

  it('adapter without deleteOwnedFile: PDF saved, original kept (replace_blocked)', async () => {
    const adapter = new MemoryAdapter();
    adapter.deleteOwnedFile = undefined;
    const state: MoodleState = { sections: [WEEK1], cms: [ppt(101, 'Deck', 'Deck.pptx')], ally: { 101: 'pending' } };
    const moodle = makeMoodle(state);
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    state.ally[101] = 'ready';
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(adapter.keys()).toHaveLength(2);
    expect((await getJournalEntry('rid:101'))?.pdfUnification).toBe('replace_blocked');
  });

  it('Ally 403 or > 100 MiB: original kept permanently, no further Ally requests', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [
        ppt(101, 'Deck A', 'DeckA.pptx'),
        ppt(102, 'Deck B', 'DeckB.pptx', 1, { contentLength: 200 * 1024 * 1024 }),
      ],
      ally: { 101: 'forbidden', 102: 'ready' },
    });
    const dir = 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro';
    const run = await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(run.errorCount).toBe(0);
    expect(adapter.keys()).toEqual([`${dir}/DeckA.pptx`, `${dir}/DeckB.pptx`]);
    expect(await getJournalEntry('rid:101')).toMatchObject({
      pdfUnification: 'original_kept_permanent',
      allyPdfStatus: 'disabled',
    });
    expect(await getJournalEntry('rid:102')).toMatchObject({
      pdfUnification: 'original_kept_permanent',
      allyPdfStatus: 'unsupported_too_large',
    });
    expect(moodle.allyApiCalls).toEqual([101]); // too-large never hits the Ally API

    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(moodle.allyApiCalls).toEqual([101]);
  });

  it('Ally still pending after the retry budget: the temporary original becomes permanent', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({ sections: [WEEK1], cms: [ppt(101, 'Deck', 'Deck.pptx')], ally: { 101: 'pending' } });
    for (let i = 0; i < 6; i++) await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(await getJournalEntry('rid:101')).toMatchObject({
      pdfUnification: 'original_kept_permanent',
      allyPdfStatus: 'failed_permanent',
      allyRetryCount: 5,
    });
    expect(moodle.allyApiCalls).toHaveLength(5);
    expect(adapter.keys()).toEqual(['PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro/Deck.pptx']);
  });

  it('lecturer PDF added later replaces the Ally PDF; removed later, the deck comes back via Ally', async () => {
    const adapter = new MemoryAdapter();
    const state: MoodleState = { sections: [WEEK1], cms: [ppt(101, 'Lecture 3', 'Lecture3.pptx')], ally: { 101: 'ready' } };
    const moodle = makeMoodle(state);
    const dir = 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro';

    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(adapter.keys()).toEqual([`${dir}/Lecture3.pdf`]);

    // Lecturer uploads the PDF export
    state.cms.push(pdf(102, 'Lecture 3 PDF', 'Lecture3.pdf'));
    const run2 = await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(run2.errorCount).toBe(0);
    const native = await getJournalEntry('rid:102');
    expect(native?.relativePath).toBeTruthy();
    expect(adapter.keys()).toEqual([native!.relativePath]);
    expect(adapter.text(native!.relativePath)).toBe('%PDF-1.7 lecturer 102');
    expect(adapter.deleted).toEqual([`${dir}/Lecture3.pdf`]);
    expect(await getJournalEntry('rid:101')).toMatchObject({
      pdfUnification: 'unified_by_native_pdf',
      originalSynced: false,
      relativePath: '',
      allyRelativePath: null,
    });

    // Lecturer removes the PDF again: the deck must not go missing
    state.cms = state.cms.filter((c) => c.id !== 102);
    const run3 = await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(run3.allyPdfsCount).toBe(1);
    const back = await getJournalEntry('rid:101');
    expect(back?.pdfUnification).toBe('unified_by_ally_pdf');
    expect(adapter.text(back!.relativePath)).toBe('%PDF-1.7 Ally 101');
  });

  it('lecturer PDF added later replaces a temporary original (pdf_pending)', async () => {
    const adapter = new MemoryAdapter();
    const state: MoodleState = { sections: [WEEK1], cms: [ppt(101, 'Lecture 3', 'Lecture3.pptx')], ally: { 101: 'pending' } };
    const moodle = makeMoodle(state);
    const dir = 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro';
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    state.cms.push(pdf(102, 'Lecture 3 PDF', 'Lecture3.pdf'));
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(adapter.keys()).toEqual([`${dir}/Lecture3.pdf`]);
    expect(adapter.deleted).toEqual([`${dir}/Lecture3.pptx`]);
    expect((await getJournalEntry('rid:101'))?.pdfUnification).toBe('unified_by_native_pdf');
    expect(moodle.allyApiCalls).toEqual([101]); // the pending retry was dropped, no new Ally request
  });

  it('editable `.docx` homework template keeps its original and the Candidate copy', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [ppt(101, 'Week 1 Homework Blank Template', 'Week1_homework_blank.docx')],
      ally: { 101: 'ready' },
    });
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    const keys = adapter.keys();
    expect(keys.some((k) => k.endsWith('/Week1_homework_blank.docx'))).toBe(true);
    expect(keys.some((k) => /\/ABCD1_[^/]*\.docx$/.test(k))).toBe(true);
    expect(keys.some((k) => k.endsWith('.pdf'))).toBe(false);
    expect(moodle.allyApiCalls).toEqual([]);
    expect(await getJournalEntry('rid:101')).toMatchObject({ pdfUnification: 'not_applicable', originalSynced: true });
  });

  it('legacy entry (no pdfUnification) pending Ally is still retried in unify mode; the original is never deleted', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({ sections: [WEEK1], cms: [ppt(101, 'Deck', 'Deck.pptx')], ally: { 101: 'ready' } });
    const path = 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro/Deck.pptx';
    adapter.files.set(path, officeBody(101));
    const legacy: SyncJournalEntry = {
      resourceKey: 'rid:101',
      rid: '101',
      courseId: COURSE.id,
      s3ObjectKey: null,
      etag: '"101-v1"',
      lastModified: null,
      httpContentLength: officeBody(101).byteLength,
      finalFilename: 'Deck.pptx',
      relativePath: path,
      sha256: sha256Of(officeBody(101)),
      bytesWritten: officeBody(101).byteLength,
      originalSynced: true,
      allyPdfStatus: 'pending_retry',
      allyRetryCount: 1,
      allyRelativePath: null,
      allySha256: null,
      syncedAt: 1,
      lastCheckedAt: 1,
      source: 'live',
    };
    await putJournalEntry(legacy);
    const run = await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(run.errorCount).toBe(0);
    expect(moodle.allyApiCalls).toEqual([101]);
    expect(adapter.deleted).toEqual([]);
    const pdfPath = path.replace(/\.pptx$/, '.pdf');
    expect(adapter.keys()).toEqual([pdfPath, path]);
    expect(await getJournalEntry('rid:101')).toMatchObject({
      relativePath: path,
      allyPdfStatus: 'synced',
      allyRelativePath: pdfPath,
      allyRemoteId: `id:${pdfPath}`,
      allyRetryCount: 0,
    });
    expect((await getJournalEntry('rid:101'))?.pdfUnification).toBeUndefined();

    // Scan preview uses the same queueing rule
    await putJournalEntry(legacy);
    const scan = await engine(config(), adapter, moodle).run({ mode: 'scan' });
    expect(scan.scanPreview?.find((p) => p.filename === 'Deck.pptx')).toMatchObject({
      status: 'ally_pending',
      willGenerateAllyPdf: true,
    });
    const scanOriginalsOnly = await engine(
      config({ fileFormatMode: 'originals_only', allyEnabled: false, allyAlwaysKeepCopy: false }),
      adapter,
      moodle
    ).run({ mode: 'scan' });
    expect(scanOriginalsOnly.scanPreview?.find((p) => p.filename === 'Deck.pptx')).toMatchObject({
      status: 'exists',
      willGenerateAllyPdf: false,
    });
  });

  it('scan mode mirrors decisions without writing or calling Ally', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [ppt(101, 'Lecture 3', 'Lecture3.pptx'), pdf(102, 'Lecture 3 PDF', 'Lecture3.pdf'), ppt(103, 'Deck', 'Deck.pptx')],
      ally: { 101: 'ready', 103: 'ready' },
    });
    const run = await engine(config(), adapter, moodle).run({ mode: 'scan' });
    expect(adapter.files.size).toBe(0);
    expect(moodle.allyApiCalls).toEqual([]);
    const byName = Object.fromEntries((run.scanPreview ?? []).map((p) => [p.filename, p]));
    expect(byName['Lecture3.pptx']).toMatchObject({ status: 'unified_pdf', willGenerateAllyPdf: false });
    expect(byName['Lecture3.pdf']).toMatchObject({ status: 'new', willGenerateAllyPdf: false });
    expect(byName['Deck.pptx']).toMatchObject({ status: 'new', willGenerateAllyPdf: true });
    expect(byName['Deck.pptx'].relativePath).toMatch(/Deck\.pdf$/);
    expect(run.completedItems).toBe(3);
  });
});

describe('other file format modes keep today\'s behaviour', () => {
  it('keep_both: original + `_Ally.pdf`', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [ppt(101, 'Deck', 'Deck.pptx'), ppt(102, 'Lecture 3', 'Lecture3.pptx'), pdf(103, 'Lecture 3', 'Lecture3.pdf')],
      ally: { 101: 'ready', 102: 'ready' },
    });
    await engine(config({ fileFormatMode: 'keep_both', allyEnabled: true, allyAlwaysKeepCopy: true }), adapter, moodle).run({
      mode: 'sync',
    });
    const dir = 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro';
    expect(adapter.keys()).toEqual([
      `${dir}/Deck.pptx`,
      `${dir}/Deck_Ally.pdf`,
      `${dir}/Lecture3.pdf`,
      `${dir}/Lecture3.pptx`,
      `${dir}/Lecture3_Ally.pdf`,
    ]);
    expect((await getJournalEntry('rid:101'))?.pdfUnification).toBeUndefined();
  });

  it('originals_only: every Moodle file as uploaded, no Ally', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [ppt(102, 'Lecture 3', 'Lecture3.pptx'), pdf(103, 'Lecture 3', 'Lecture3.pdf')],
      ally: { 102: 'ready' },
    });
    await engine(config({ fileFormatMode: 'originals_only', allyEnabled: false, allyAlwaysKeepCopy: false }), adapter, moodle).run({
      mode: 'sync',
    });
    const dir = 'PALS0045 - Intermediate Statistical Methods/01_Week 1_ Intro';
    expect(adapter.keys()).toEqual([`${dir}/Lecture3.pdf`, `${dir}/Lecture3.pptx`]);
    expect(moodle.allyApiCalls).toEqual([]);
  });
});

describe('smart_hierarchy wiring', () => {
  it('uses the academic-year root and pins week/section labels (by sectionId) across a later section rename', async () => {
    const adapter = new MemoryAdapter();
    const state: MoodleState = {
      sections: [{ number: 1, title: 'Week 1: Intro' }],
      cms: [
        pdf(102, 'Lecture 1', 'Lecture1.pdf'),
        pdf(104, 'Lab 1 Guide', 'Lab1_Guide.pdf'),
      ],
      ally: {},
    };
    const moodle = makeMoodle(state);
    let prefs: Record<number, CoursePreference> = {};
    const patches: Array<Record<number, Partial<CoursePreference>>> = [];
    const onPrefs = async (p: Record<number, Partial<CoursePreference>>) => {
      patches.push(p);
      // Same shallow per-course merge as the service worker
      for (const [id, patch] of Object.entries(p)) {
        prefs = { ...prefs, [Number(id)]: { ...(prefs[Number(id)] ?? {}), ...patch } as CoursePreference };
      }
    };
    const cfg = () => config({ namingPreset: 'smart_hierarchy', normalizeFilenames: false, coursePreferences: prefs });

    await engine(cfg(), adapter, moodle, onPrefs).run({ mode: 'sync' });
    const firstLec = (await getJournalEntry('rid:102'))!.relativePath;
    const firstLab = (await getJournalEntry('rid:104'))!.relativePath;
    expect(firstLec.startsWith('2026-27/')).toBe(true);
    expect(firstLec).toContain('/01 Lectures/Week 01 - PALS0045 - Lecture1.pdf');
    expect(patches).toHaveLength(1);
    const pinned = patches[0][COURSE.id]?.sectionFolderNames?.['id:1001'];
    expect(pinned).toBe('Week 01 - Intro');
    expect(firstLab).toContain(`/02 Seminars & Labs/${pinned}/`);
    expect(patches[0][COURSE.id]?.pinnedSmartRoot).toBe('2026-27/PALS0045 - Intermediate Statistical Methods');
    expect(prefs[COURSE.id]).toMatchObject({ courseId: COURSE.id });
    expect(patches[0][COURSE.id]).not.toHaveProperty('enabled');

    // Lecturer renames the section (even dropping "Week 1"); newly added lecture & lab stay pinned!
    state.sections = [{ number: 1, title: 'Introduction to Statistics (UPDATED)' }];
    state.cms.push(pdf(103, 'Lecture 1b', 'Lecture1b.pdf'));
    state.cms.push(pdf(105, 'Lab 1 Extra', 'Lab1_Extra.pdf'));
    await engine(cfg(), adapter, moodle, onPrefs).run({ mode: 'sync' });
    const secondLec = (await getJournalEntry('rid:103'))!.relativePath;
    const secondLab = (await getJournalEntry('rid:105'))!.relativePath;
    expect(secondLec).toContain('/01 Lectures/Week 01 - PALS0045 - Lecture1b.pdf');
    expect(secondLab).toContain(`/02 Seminars & Labs/${pinned}/`);
    expect(patches).toHaveLength(1); // nothing new to pin
    const entries = await getJournalByCourse(COURSE.id);
    expect(entries).toHaveLength(4);
  });
});
