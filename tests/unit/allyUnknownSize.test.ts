import { beforeEach, describe, expect, it, vi } from 'vitest';

// Shrink the Ally ceiling so a 3.3 KB test body counts as "too large"
vi.mock('../../src/shared/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/constants')>();
  return { ...actual, ALLY_MAX_FILE_BYTES: 2000 };
});

import { clearAllDbStores, getJournalEntry } from '../../src/shared/db';
import { MemoryAdapter, WEEK1, config, engine, makeMoodle, officeBody } from './helpers/unifyHarness';

beforeEach(async () => {
  await clearAllDbStores();
});

describe('Ally size guard with unknown Content-Length (P1)', () => {
  it('a body over the ceiling without Content-Length is kept permanently, not retried as pdf_pending', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({
      sections: [WEEK1],
      cms: [
        {
          id: 101,
          name: 'Deck',
          section: 1,
          file: () => ({ filename: 'Deck.pptx', body: officeBody(101), omitContentLength: true }),
        },
      ],
      ally: { 101: 'pending' },
    });
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(await getJournalEntry('rid:101')).toMatchObject({
      allyPdfStatus: 'unsupported_too_large',
      pdfUnification: 'original_kept_permanent',
      httpContentLength: null,
    });
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(moodle.allyApiCalls).toHaveLength(1);
  });

  it('a known size over the ceiling never reaches the Ally API, even without a content hash', async () => {
    const adapter = new MemoryAdapter();
    const moodle = makeMoodle({ sections: [WEEK1], cms: [{ id: 101, name: 'Deck', section: 1, file: () => ({ filename: 'Deck.pptx', body: officeBody(101) }) }], ally: {} });
    await engine(config(), adapter, moodle).run({ mode: 'sync' });
    expect(await getJournalEntry('rid:101')).toMatchObject({
      allyPdfStatus: 'unsupported_too_large',
      pdfUnification: 'original_kept_permanent',
    });
    expect(moodle.allyApiCalls).toEqual([]);
  });
});
