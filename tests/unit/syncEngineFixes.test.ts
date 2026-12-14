import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RateLimiter } from '../../src/core/rateLimiter';
import { SyncNetworkError } from '../../src/core/sessionDetector';
import { SyncEngine, bufferSmallStreamSource } from '../../src/core/syncEngine';
import { DEFAULT_CONFIG } from '../../src/shared/constants';
import { clearAllDbStores, getJournalEntry } from '../../src/shared/db';
import { computeStringSha256, consumeStreamWithHash } from '../../src/core/streamPipeline';
import type { CoursePreference, SyncConfig } from '../../src/shared/types';
import type { StorageAdapter, StreamSource, WriteResult } from '../../src/storage/adapter';

class InMemoryStorageAdapter implements StorageAdapter {
  readonly mode = 'local_fsaa' as const;
  readonly maxRelativePathLength = 130;
  readonly maxSegmentLength = 65;
  readonly files = new Map<string, Uint8Array>();

  writeStreamHook: ((relativePath: string, source: StreamSource) => Promise<void> | void) | null = null;
  createIfNotExistsHook: ((relativePath: string) => Promise<void> | void) | null = null;
  writeTextHook: ((relativePath: string) => Promise<void> | void) | null = null;

  async checkReady() {
    return { ready: true };
  }

  async fileExists(relativePath: string): Promise<boolean> {
    return this.files.has(relativePath);
  }

  async writeStream(relativePath: string, source: StreamSource): Promise<WriteResult> {
    await this.writeStreamHook?.(relativePath, source);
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
    return { path: relativePath, bytesWritten, sha256 };
  }

  async createIfNotExistsStream(relativePath: string, source: StreamSource): Promise<WriteResult> {
    await this.createIfNotExistsHook?.(relativePath);
    if (this.files.has(relativePath)) {
      await source.restStream?.cancel().catch(() => {});
      return { path: relativePath, bytesWritten: 0, sha256: '', skippedExisting: true };
    }
    return this.writeStream(relativePath, source);
  }

  async writeText(relativePath: string, content: string): Promise<WriteResult> {
    await this.writeTextHook?.(relativePath);
    const bytes = new TextEncoder().encode(content);
    this.files.set(relativePath, bytes);
    return { path: relativePath, bytesWritten: bytes.byteLength, sha256: computeStringSha256(content) };
  }

  text(path: string): string {
    return new TextDecoder().decode(this.files.get(path)!);
  }
}

interface FakeCourse {
  id: number;
  fullname: string;
  shortname: string;
}

interface FakeCm {
  id: number;
  name: string;
  respond: () => Response;
}

const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ exp: 4700000000 })).replace(/=+$/, '')}.sig`;

function makeFetch(opts: {
  courses: FakeCourse[];
  cms: FakeCm[];
  allyHashes?: Record<number, string>;
  allyPdfs?: Record<string, string>;
}) {
  return vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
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
                courses: opts.courses.map((c) => ({ ...c, hidden: false })),
                nextoffset: opts.courses.length,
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
                section: [{ id: 10, number: 1, title: 'Week 1: Intro', cmlist: opts.cms.map((c) => c.id) }],
                cm: opts.cms.map((c) => ({
                  id: c.id,
                  name: c.name,
                  module: 'resource',
                  url: `https://moodle.ucl.ac.uk/mod/resource/view.php?id=${c.id}`,
                  visible: true,
                })),
              }),
            },
          ]),
          { status: 200 }
        );
      }
    }
    if (url.includes('/course/view.php?id=')) {
      const fileResources = Object.fromEntries(
        Object.entries(opts.allyHashes ?? {}).map(([id, h]) => [id, { content: h }])
      );
      return new Response(
        `<html><script>require(['filter_ally/main'],function(amd){amd.init("${fakeJwt}","https://prod-eu-central-1.ally.ac",206);});var ally_module_maps=${JSON.stringify({ file_resources: fileResources })};</script></html>`,
        { status: 200 }
      );
    }
    for (const [hash, pdfText] of Object.entries(opts.allyPdfs ?? {})) {
      if (url.includes(`/${hash}/Pdf`)) {
        return new Response(JSON.stringify({ url: `https://ally.s3.eu-central-1.amazonaws.com/${hash}.pdf` }), {
          status: 200,
        });
      }
      if (url.includes(`ally.s3.eu-central-1.amazonaws.com/${hash}.pdf`)) {
        return new Response(new TextEncoder().encode(pdfText), { status: 200 });
      }
    }
    const idMatch = /mod\/resource\/view\.php\?id=(\d+)/.exec(url);
    if (idMatch) {
      const cm = opts.cms.find((c) => c.id === Number(idMatch[1]));
      if (cm) return cm.respond();
    }
    throw new Error(`Unexpected URL in test: ${url}`);
  });
}

function fileResponse(filename: string, bytes: Uint8Array, extraHeaders: Record<string, string> = {}) {
  return new Response(bytes as BodyInit, {
    status: 200,
    headers: {
      'content-disposition': `attachment; filename="${filename}"`,
      etag: `"${filename}"`,
      'content-length': String(bytes.byteLength),
      ...extraHeaders,
    },
  });
}

const PPTX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
const COURSE: FakeCourse = {
  id: 62594,
  fullname: 'PALS0045: Intermediate Statistical Methods 26/27',
  shortname: 'PALS0045_26-27',
};

function baseConfig(overrides: Partial<SyncConfig> = {}): SyncConfig {
  return {
    ...DEFAULT_CONFIG,
    namingPreset: 'ucl_strict',
    generateIndexMd: true,
    allyEnabled: false,
    candidateNumber: 'ABCD1',
    ...overrides,
  };
}

function makeEngine(
  config: SyncConfig,
  adapter: InMemoryStorageAdapter,
  fetchImpl: ReturnType<typeof makeFetch>,
  onCoursePreferencesUpdated?: (p: Record<number, Partial<CoursePreference>>) => Promise<void>
) {
  return new SyncEngine({
    config,
    adapter,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    rateLimiter: new RateLimiter(2, 0, 0),
    onCoursePreferencesUpdated,
  });
}

describe('SyncEngine regression fixes', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  it('never lets an Ally PDF overwrite a native PDF at the same derived path (e.g. *_questions.pdf)', async () => {
    const adapter = new InMemoryStorageAdapter();
    const nativeText = '%PDF-1.7 lecturer native questions';
    const fetchImpl = makeFetch({
      courses: [COURSE],
      cms: [
        { id: 201, name: 'Questions deck', respond: () => fileResponse('Week1_questions.pptx', PPTX) },
        {
          id: 202,
          name: 'Questions PDF',
          respond: () => fileResponse('Week1_questions.pdf', new TextEncoder().encode(nativeText)),
        },
      ],
      allyHashes: { 201: 'h201' },
      allyPdfs: { h201: '%PDF-1.7 Ally tagged questions' },
    });

    const run = await makeEngine(
      baseConfig({ fileFormatMode: 'keep_both', allyEnabled: true, allyAlwaysKeepCopy: true }),
      adapter,
      fetchImpl
    ).run({ mode: 'sync' });
    expect(run.allyPdfsCount).toBe(1);

    const native = await getJournalEntry('rid:202');
    const deck = await getJournalEntry('rid:201');
    expect(native?.relativePath).toBeTruthy();
    expect(adapter.text(native!.relativePath)).toBe(nativeText);
    expect(deck?.allyPdfStatus).toBe('synced');
    expect(deck?.allyRelativePath).toBeTruthy();
    expect(deck!.allyRelativePath!.toLowerCase()).not.toBe(native!.relativePath.toLowerCase());
    expect(deck!.allyRelativePath).toMatch(/_Ally\.pdf$/);
    expect(adapter.text(deck!.allyRelativePath!)).toBe('%PDF-1.7 Ally tagged questions');
  });

  it('treats INDEX.md write failures as non-fatal partial errors', async () => {
    const adapter = new InMemoryStorageAdapter();
    adapter.writeTextHook = () => {
      throw new Error('transient write failure');
    };
    const fetchImpl = makeFetch({
      courses: [COURSE],
      cms: [{ id: 301, name: 'Deck', respond: () => fileResponse('Deck.pptx', PPTX) }],
    });

    const run = await makeEngine(baseConfig(), adapter, fetchImpl).run({ mode: 'sync' });
    expect(run.status).toBe('partial_error');
    expect(run.newFilesCount).toBe(1);
    // per-course INDEX.md + master INDEX.md + manifest
    expect(run.errorCount).toBe(3);
    expect((await getJournalEntry('rid:301'))?.originalSynced).toBe(true);
  });

  it('keeps the original journal entry when the Candidate copy fails', async () => {
    const adapter = new InMemoryStorageAdapter();
    adapter.createIfNotExistsHook = () => {
      throw new Error('candidate write failed');
    };
    const fetchImpl = makeFetch({
      courses: [COURSE],
      cms: [
        {
          id: 401,
          name: 'Week 1 Homework Blank Template',
          respond: () => fileResponse('Week1_homework_blank.Rmd', new TextEncoder().encode('# Blank HW')),
        },
      ],
    });

    const run = await makeEngine(baseConfig(), adapter, fetchImpl).run({ mode: 'sync' });
    expect(run.status).toBe('partial_error');
    expect(run.newFilesCount).toBe(1);
    const entry = await getJournalEntry('rid:401');
    expect(entry?.originalSynced).toBe(true);
    expect(adapter.text(entry!.relativePath)).toBe('# Blank HW');
  });

  it('still writes the full original when a compressed template exceeds the 5 MiB buffer cap mid-stream', async () => {
    const adapter = new InMemoryStorageAdapter();
    const big = new Uint8Array(5 * 1024 * 1024 + 4096).fill(0x41); // 'A' text
    big.set(new TextEncoder().encode('# Blank HW big'), 0);
    const fetchImpl = makeFetch({
      courses: [COURSE],
      cms: [
        {
          id: 501,
          name: 'Week 1 Homework Blank Template',
          respond: () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  for (let off = 0; off < big.byteLength; off += 64 * 1024) {
                    controller.enqueue(big.slice(off, off + 64 * 1024));
                  }
                  controller.close();
                },
              }),
              {
                status: 200,
                headers: {
                  'content-disposition': 'attachment; filename="Week1_homework_blank.Rmd"',
                  // Compressed size on the wire — far below the decoded size
                  'content-length': '1000',
                  'content-encoding': 'gzip',
                },
              }
            ),
        },
      ],
    });

    const run = await makeEngine(baseConfig(), adapter, fetchImpl).run({ mode: 'sync' });
    expect(run.newFilesCount).toBe(1);
    expect(run.status).toBe('up_to_date');
    const entry = await getJournalEntry('rid:501');
    expect(entry?.bytesWritten).toBe(big.byteLength);
    expect(adapter.files.get(entry!.relativePath)!.byteLength).toBe(big.byteLength);
    // Candidate copy skipped (only the template + index files exist)
    const candidate = Array.from(adapter.files.keys()).filter((k) => k.includes('ABCD1'));
    expect(candidate).toEqual([]);
  });

  it('cancels the response body when a throw happens before the stream is consumed', async () => {
    const adapter = new InMemoryStorageAdapter();
    adapter.writeStreamHook = () => {
      throw new Error('adapter exploded before reading');
    };
    let cancelled = false;
    const header = new Uint8Array(4096);
    header.set(PPTX, 0);
    const fetchImpl = makeFetch({
      courses: [COURSE],
      cms: [
        {
          id: 601,
          name: 'Deck',
          respond: () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(header);
                  // never closes: simulates a large body still in flight
                },
                cancel() {
                  cancelled = true;
                },
              }),
              {
                status: 200,
                headers: { 'content-disposition': 'attachment; filename="Deck.pptx"' },
              }
            ),
        },
      ],
    });

    const run = await makeEngine(baseConfig({ generateIndexMd: false, namingPreset: 'clean_mirror' }), adapter, fetchImpl).run({
      mode: 'sync',
    });
    expect(run.status).toBe('partial_error');
    expect(cancelled).toBe(true);
  });

  it('plans explicitly requested toggled-off courses with sanitized custom folder names', async () => {
    const adapter = new InMemoryStorageAdapter();
    const fetchImpl = makeFetch({
      courses: [COURSE],
      cms: [{ id: 701, name: 'Deck', respond: () => fileResponse('Deck.pptx', PPTX) }],
    });
    const config = baseConfig({
      coursePreferences: { [COURSE.id]: { courseId: COURSE.id, enabled: false, customFolderName: ' A/B ' } },
    });

    const run = await makeEngine(config, adapter, fetchImpl).run({ mode: 'sync', courseIds: [COURSE.id] });
    expect(run.newFilesCount).toBe(1);
    const entry = await getJournalEntry('rid:701');
    expect(entry?.relativePath.startsWith('A/')).toBe(false);
    const root = entry!.relativePath.split('/')[0];
    expect(root).toMatch(/^A.B$/);
    const courseIndex = Array.from(adapter.files.keys()).find((k) => k !== 'INDEX.md' && k.endsWith('INDEX.md'));
    expect(courseIndex?.split('/')[0]).toBe(root);
  });

  it('persists the assigned ucl_strict folder for toggled-off requested courses and sends only changed entries', async () => {
    const adapter = new InMemoryStorageAdapter();
    const fetchImpl = makeFetch({
      courses: [COURSE],
      cms: [{ id: 801, name: 'Deck', respond: () => fileResponse('Deck.pptx', PPTX) }],
    });
    const untouched: CoursePreference = { courseId: 999, enabled: true, customFolderName: 'Other' };
    const config = baseConfig({
      coursePreferences: {
        [COURSE.id]: { courseId: COURSE.id, enabled: false },
        999: untouched,
      },
    });
    const updates: Array<Record<number, Partial<CoursePreference>>> = [];

    await makeEngine(config, adapter, fetchImpl, async (p) => {
      updates.push(p);
    }).run({ mode: 'sync', courseIds: [COURSE.id] });

    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0])).toEqual([String(COURSE.id)]);
    const sent = updates[0][COURSE.id];
    // Field-level patch only: must not resend the stale `enabled` snapshot
    expect(sent).toEqual({ courseId: COURSE.id, assignedFolderName: expect.any(String) });
    const entry = await getJournalEntry('rid:801');
    expect(entry!.relativePath.startsWith(`${sent.assignedFolderName}/`)).toBe(true);
  });

  it('never sends `enabled` in course preference patches (user toggles during a run are not clobbered)', async () => {
    const adapter = new InMemoryStorageAdapter();
    const fetchImpl = makeFetch({
      courses: [COURSE],
      cms: [{ id: 901, name: 'Deck', respond: () => fileResponse('Deck.pptx', PPTX) }],
    });
    const updates: Array<Record<number, Partial<CoursePreference>>> = [];
    await makeEngine(baseConfig(), adapter, fetchImpl, async (p) => {
      updates.push(p);
    }).run({ mode: 'sync', courseIds: [COURSE.id] });
    expect(updates).toHaveLength(1);
    expect(updates[0][COURSE.id]).toEqual({
      courseId: COURSE.id,
      assignedFolderName: expect.any(String),
    });
  });
});

describe('bufferSmallStreamSource', () => {
  it('fails with SyncNetworkError when the stream stalls', async () => {
    let cancelled = false;
    const source: StreamSource = {
      headerChunk: new Uint8Array([1, 2, 3]),
      restStream: new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      }),
      mimeType: 'text/plain',
    };
    await expect(bufferSmallStreamSource(source, 1024, undefined, 30)).rejects.toBeInstanceOf(SyncNetworkError);
    expect(cancelled).toBe(true);
  });

  it('rejects promptly when aborted during a pending read', async () => {
    const ctrl = new AbortController();
    const source: StreamSource = {
      headerChunk: new Uint8Array([1]),
      restStream: new ReadableStream<Uint8Array>({}),
      mimeType: 'text/plain',
    };
    const p = bufferSmallStreamSource(source, 1024, ctrl.signal, 60_000);
    setTimeout(() => ctrl.abort(new DOMException('Aborted', 'AbortError')), 10);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('returns a replay source with every byte when the cap is exceeded', async () => {
    const parts = [new Uint8Array([1, 2]), new Uint8Array([3, 4]), new Uint8Array([5, 6])];
    const source: StreamSource = {
      headerChunk: new Uint8Array([0]),
      restStream: new ReadableStream<Uint8Array>({
        start(c) {
          for (const p of parts) c.enqueue(p);
          c.close();
        },
      }),
      mimeType: 'application/octet-stream',
    };
    const res = await bufferSmallStreamSource(source, 3);
    expect(res.kind).toBe('overflow');
    if (res.kind !== 'overflow') return;
    const out: number[] = [];
    await consumeStreamWithHash(res.source, async (c) => {
      out.push(...c);
    });
    expect(out).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
});
