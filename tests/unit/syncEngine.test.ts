import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RateLimiter } from '../../src/core/rateLimiter';
import { SyncEngine } from '../../src/core/syncEngine';
import { DEFAULT_CONFIG } from '../../src/shared/constants';
import { clearAllDbStores, getJournalEntry } from '../../src/shared/db';
import { computeStringSha256, consumeStreamWithHash } from '../../src/core/streamPipeline';
import type { StorageAdapter, StreamSource, WriteResult } from '../../src/storage/adapter';

class InMemoryStorageAdapter implements StorageAdapter {
  readonly mode = 'local_fsaa' as const;
  readonly maxRelativePathLength = 130;
  readonly maxSegmentLength = 65;

  readonly files = new Map<string, Uint8Array>();
  readonly writeCounts = new Map<string, number>();

  async checkReady() {
    return { ready: true };
  }

  async fileExists(relativePath: string): Promise<boolean> {
    return this.files.has(relativePath);
  }

  async writeStream(relativePath: string, source: StreamSource): Promise<WriteResult> {
    const chunks: Uint8Array[] = [];
    const { sha256, bytesWritten } = await consumeStreamWithHash(source, async (c) => {
      chunks.push(c);
    });
    const combined = new Uint8Array(bytesWritten);
    let off = 0;
    for (const c of chunks) {
      combined.set(c, off);
      off += c.byteLength;
    }
    this.files.set(relativePath, combined);
    this.writeCounts.set(relativePath, (this.writeCounts.get(relativePath) ?? 0) + 1);
    return { path: relativePath, bytesWritten, sha256 };
  }

  async createIfNotExistsStream(relativePath: string, source: StreamSource): Promise<WriteResult> {
    if (this.files.has(relativePath)) {
      await source.restStream?.cancel().catch(() => {});
      return { path: relativePath, bytesWritten: 0, sha256: '', skippedExisting: true };
    }
    return this.writeStream(relativePath, source);
  }

  async writeText(relativePath: string, content: string): Promise<WriteResult> {
    const bytes = new TextEncoder().encode(content);
    this.files.set(relativePath, bytes);
    this.writeCounts.set(relativePath, (this.writeCounts.get(relativePath) ?? 0) + 1);
    return { path: relativePath, bytesWritten: bytes.byteLength, sha256: computeStringSha256(content) };
  }
}

describe('SyncEngine full 2-phase per-section pipeline integration', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  it('runs discovery -> 2-phase Ally dedup -> create-once Candidate copy -> dirty-hash INDEX.md skip on unchanged 2nd run -> preserves student edits on template revision', async () => {
    const adapter = new InMemoryStorageAdapter();
    const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ exp: 4700000000 })).replace(/=+$/, '')}.sig`;
    let hwVersion = 1;

    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) {
        return new Response('<html>"sesskey":"SK123"</html>', { status: 200 });
      }
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: {
                  courses: [
                    {
                      id: 62594,
                      fullname: 'PALS0045: Intermediate Statistical Methods 26/27',
                      shortname: 'PALS0045_26-27',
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
                  section: [{ id: 10, number: 1, title: 'Week 1: One-Way ANOVA', cmlist: [101, 102, 103, 104] }],
                  cm: [
                    { id: 101, name: 'Deck A (PPTX only)', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=101', visible: true },
                    { id: 102, name: 'Deck B (PPTX with Native PDF)', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=102', visible: true },
                    { id: 103, name: 'Deck B Native PDF', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=103', visible: true },
                    { id: 104, name: 'Week 1 Homework Blank Template', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=104', visible: true },
                  ],
                }),
              },
            ]),
            { status: 200 }
          );
        }
      }
      if (url.includes('/course/view.php?id=62594')) {
        return new Response(
          `<html><script>require(['filter_ally/main'],function(amd){amd.init("${fakeJwt}","https://prod-eu-central-1.ally.ac",206);});var ally_module_maps={"file_resources":{"101":{"content":"h101"},"102":{"content":"h102"}}};</script></html>`,
          { status: 200 }
        );
      }
      // Resource 101: PPTX only -> MUST trigger Ally PDF
      if (url.includes('id=101')) {
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]), {
          status: 200,
          headers: {
            'content-disposition': 'attachment; filename="DeckA.pptx"',
            etag: '"e101"',
            'content-length': '8',
          },
        });
      }
      // Resource 102: PPTX with sibling Native PDF 103 -> MUST SKIP Ally PDF!
      if (url.includes('id=102')) {
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 5, 6, 7, 8]), {
          status: 200,
          headers: {
            'content-disposition': 'attachment; filename="DeckB.pptx"',
            etag: '"e102"',
            'content-length': '8',
          },
        });
      }
      // Resource 103: Native PDF for DeckB
      if (url.includes('id=103')) {
        return new Response(new TextEncoder().encode('%PDF-1.7 native deck B'), {
          status: 200,
          headers: {
            'content-disposition': 'attachment; filename="DeckB.pdf"',
            etag: '"e103"',
            'content-length': '22',
          },
        });
      }
      // Resource 104: Homework blank template (changes in version 2!)
      if (url.includes('id=104')) {
        const bodyText = hwVersion === 1 ? '# Blank HW v1' : '# Updated Blank HW v2 from lecturer';
        return new Response(new TextEncoder().encode(bodyText), {
          status: 200,
          headers: {
            'content-disposition': 'attachment; filename="Week1_homework_blank.Rmd"',
            etag: `"e104-v${hwVersion}"`,
            'content-length': String(bodyText.length),
          },
        });
      }
      // Ally API call (should ONLY be called for h101, NEVER for h102!)
      if (url.includes('ally.ac/api/v1/206/formats/62594/h101/Pdf')) {
        return new Response(JSON.stringify({ url: 'https://ally.s3.eu-central-1.amazonaws.com/deckA.pdf' }), {
          status: 200,
        });
      }
      if (url.includes('ally.s3.eu-central-1.amazonaws.com/deckA.pdf')) {
        return new Response(new TextEncoder().encode('%PDF-1.7 Ally tagged deck A'), { status: 200 });
      }
      throw new Error(`Unexpected URL in test: ${url}`);
    });

    const config = {
      ...DEFAULT_CONFIG,
      namingPreset: 'ucl_strict' as const,
      generateIndexMd: true,
      allyEnabled: true,
      candidateNumber: 'ABCD1',
      revisionCheckWindow: 'all_active' as const,
    };

    const engine = new SyncEngine({
      config,
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    });

    // --- RUN 1: Initial Sync ---
    const run1 = await engine.run({ mode: 'sync' });
    expect(run1.status).toBe('up_to_date');
    // Default `pdf_unified`: DeckA is stored ONLY as its Ally PDF, DeckB.pptx is not stored at all
    // (its native PDF has the same content), DeckB.pdf + the template are stored as-is.
    expect(run1.newFilesCount).toBe(3);
    expect(run1.allyPdfsCount).toBe(1); // ONLY DeckA got Ally PDF; DeckB skipped due to native PDF!

    const entry101 = await getJournalEntry('rid:101');
    const entry102 = await getJournalEntry('rid:102');
    expect(entry101?.allyPdfStatus).toBe('synced');
    expect(entry101?.pdfUnification).toBe('unified_by_ally_pdf');
    expect(entry101?.relativePath).toMatch(/DeckA\.pdf$/);
    expect(entry102?.allyPdfStatus).toBe('skipped_native_pdf');
    expect(entry102?.pdfUnification).toBe('unified_by_native_pdf');
    expect(Array.from(adapter.files.keys()).some((k) => /\.pptx$/.test(k))).toBe(false);

    // Verify Candidate Number copy ABCD1.Rmd was created once
    const candKey = Array.from(adapter.files.keys()).find((k) => /\/ABCD1(_[^/]*)?\.Rmd$/.test(k));
    expect(candKey).toBeDefined();
    expect(new TextDecoder().decode(adapter.files.get(candKey!)!)).toBe('# Blank HW v1');

    // Simulate student editing ABCD1.Rmd
    adapter.files.set(candKey!, new TextEncoder().encode('# MY GRADED WORK - DO NOT TOUCH'));
    const idxWritesAfterRun1 = adapter.writeCounts.get('INDEX.md');
    expect(idxWritesAfterRun1).toBe(1);

    // --- RUN 2: Unchanged Re-sync (dirty-hash MUST skip rewriting INDEX.md!) ---
    const run2 = await engine.run({ mode: 'sync' });
    expect(run2.newFilesCount).toBe(0);
    expect(run2.updatedFilesCount).toBe(0);
    expect(adapter.writeCounts.get('INDEX.md')).toBe(1); // Still 1 — zero churn!

    // --- RUN 3: Lecturer updates homework blank template -> template updates, ABCD1.Rmd MUST stay untouched! ---
    hwVersion = 2;
    const run3 = await engine.run({ mode: 'sync' });
    expect(run3.updatedFilesCount).toBe(1);
    expect(new TextDecoder().decode(adapter.files.get(candKey!)!)).toBe('# MY GRADED WORK - DO NOT TOUCH');
    const tplKey = Array.from(adapter.files.keys()).find((k) => k.endsWith('Week1_homework_blank.Rmd'));
    expect(new TextDecoder().decode(adapter.files.get(tplKey!)!)).toBe('# Updated Blank HW v2 from lecturer');
  });
});
