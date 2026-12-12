import { vi } from 'vitest';
import { RateLimiter } from '../../../src/core/rateLimiter';
import { IncrementalSha256, computeStringSha256, consumeStreamWithHash } from '../../../src/core/streamPipeline';
import { SyncEngine } from '../../../src/core/syncEngine';
import { DEFAULT_CONFIG } from '../../../src/shared/constants';
import type { CoursePreference, SyncConfig } from '../../../src/shared/types';
import type {
  DeleteOwnedFileOptions,
  DeleteOwnedFileResult,
  StorageAdapter,
  StreamSource,
  WriteResult,
} from '../../../src/storage/adapter';

/** Shared PDF-unification test harness: in-memory destination + Moodle/Ally fake. */

// ---------------------------------------------------------------------------
// In-memory destination with a hash-checked deleteOwnedFile (mirrors the FSAA contract)
// ---------------------------------------------------------------------------

export function sha256Of(bytes: Uint8Array): string {
  const h = new IncrementalSha256();
  h.update(bytes);
  return h.digestHex();
}

export class MemoryAdapter implements StorageAdapter {
  mode: StorageAdapter['mode'] = 'local_fsaa';
  /** Paths whose write throws (simulates a destination failure for one file). */
  readonly failWrites = new Set<string>();
  readonly maxRelativePathLength = 160;
  readonly maxSegmentLength = 80;
  readonly files = new Map<string, Uint8Array>();
  readonly deleted: string[] = [];

  deleteOwnedFile?: (opts: DeleteOwnedFileOptions) => Promise<DeleteOwnedFileResult> = async (opts) => {
    const bytes = this.files.get(opts.relativePath);
    if (!bytes) return { removed: false, reason: 'file not found' };
    if (!opts.expectedSha256 || sha256Of(bytes) !== opts.expectedSha256) {
      return { removed: false, reason: 'file changed since it was saved' };
    }
    this.files.delete(opts.relativePath);
    this.deleted.push(opts.relativePath);
    return { removed: true };
  };

  async checkReady() {
    return { ready: true };
  }

  async fileExists(relativePath: string): Promise<boolean> {
    return this.files.has(relativePath);
  }

  async writeStream(relativePath: string, source: StreamSource): Promise<WriteResult> {
    if (this.failWrites.has(relativePath)) {
      await source.restStream?.cancel().catch(() => {});
      throw new Error(`write failed: ${relativePath}`);
    }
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
    return { path: relativePath, bytesWritten, sha256, remoteId: `id:${relativePath}` };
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
    return { path: relativePath, bytesWritten: bytes.byteLength, sha256: computeStringSha256(content) };
  }

  text(path: string): string {
    return new TextDecoder().decode(this.files.get(path)!);
  }

  /** Stored lecture files (INDEX/manifest excluded). */
  keys(): string[] {
    return Array.from(this.files.keys()).filter((k) => !k.endsWith('.md')).sort();
  }
}

// ---------------------------------------------------------------------------
// Moodle + Ally fake
// ---------------------------------------------------------------------------

export interface FakeFile {
  filename: string;
  body: Uint8Array;
  etag?: string;
  contentLength?: number;
  /** Serve the body without a Content-Length header. */
  omitContentLength?: boolean;
}

export interface FakeCm {
  id: number;
  name: string;
  section: number;
  file: () => FakeFile;
}

export type AllyMode = 'ready' | 'pending' | 'forbidden' | 'too_large' | 'bad_request';

export interface MoodleState {
  sections: Array<{ number: number; title: string }>;
  cms: FakeCm[];
  /** Per cm id: Ally behaviour (absent = no Ally hash on the page). */
  ally: Record<number, AllyMode>;
}

export const COURSE = {
  id: 62594,
  fullname: 'PALS0045: Intermediate Statistical Methods 26/27',
  shortname: 'PALS0045_26-27',
};

const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ exp: 4700000000 })).replace(/=+$/, '')}.sig`;

/** A 3 KiB Office body served in 3 chunks so tests can see how much of it was read. */
export function officeBody(seed: number): Uint8Array {
  const b = new Uint8Array(3 * 1100);
  b.set([0x50, 0x4b, 0x03, 0x04]);
  for (let i = 4; i < b.length; i++) b[i] = (i + seed) % 251;
  return b;
}

export function pdfBody(text: string): Uint8Array {
  return new TextEncoder().encode(`%PDF-1.7 ${text}`);
}

export function makeMoodle(state: MoodleState) {
  const bodyStats = new Map<number, { chunksServed: number; cancelled: boolean; opens: number }>();
  const allyApiCalls: number[] = [];

  const fetchImpl = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.includes('/my/courses.php')) {
      return new Response('<html>"sesskey":"SK123"</html>', { status: 200 });
    }
    if (url.includes('/lib/ajax/service.php')) {
      const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
      if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
        return new Response(
          JSON.stringify([{ error: false, data: { courses: [{ ...COURSE, hidden: false }], nextoffset: 1 } }]),
          { status: 200 }
        );
      }
      if (body[0].methodname === 'core_courseformat_get_state') {
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: state.sections.map((s) => ({
                  id: 1000 + s.number,
                  number: s.number,
                  title: s.title,
                  cmlist: state.cms.filter((c) => c.section === s.number).map((c) => c.id),
                })),
                cm: state.cms.map((c) => ({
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
      const fileResources = Object.fromEntries(Object.keys(state.ally).map((id) => [id, { content: `h${id}` }]));
      return new Response(
        `<html><script>require(['filter_ally/main'],function(amd){amd.init("${fakeJwt}","https://prod-eu-central-1.ally.ac",206);});var ally_module_maps=${JSON.stringify({ file_resources: fileResources })};</script></html>`,
        { status: 200 }
      );
    }
    const allyApi = /\/formats\/\d+\/h(\d+)\/Pdf/.exec(url);
    if (allyApi) {
      const id = Number(allyApi[1]);
      allyApiCalls.push(id);
      const mode = state.ally[id];
      if (mode === 'ready') {
        return new Response(JSON.stringify({ url: `https://ally.s3.eu-central-1.amazonaws.com/h${id}.pdf?X-Amz-Signature=abc` }), {
          status: 200,
        });
      }
      if (mode === 'forbidden') return new Response('', { status: 403 });
      if (mode === 'too_large') return new Response('', { status: 413 });
      if (mode === 'bad_request') return new Response('', { status: 400 });
      return new Response('', { status: 404 }); // pending: retry on a later sync
    }
    const s3 = /ally\.s3\.eu-central-1\.amazonaws\.com\/h(\d+)\.pdf/.exec(url);
    if (s3) return new Response(pdfBody(`Ally ${s3[1]}`) as BodyInit, { status: 200 });

    const idMatch = /mod\/resource\/view\.php\?id=(\d+)/.exec(url);
    if (idMatch) {
      const id = Number(idMatch[1]);
      const cm = state.cms.find((c) => c.id === id);
      if (!cm) throw new Error(`Unknown cm ${id}`);
      const f = cm.file();
      const stats = bodyStats.get(id) ?? { chunksServed: 0, cancelled: false, opens: 0 };
      stats.opens++;
      bodyStats.set(id, stats);
      const chunks: Uint8Array[] = [];
      for (let off = 0; off < f.body.length; off += 1100) chunks.push(f.body.slice(off, off + 1100));
      let i = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (i >= chunks.length) {
              controller.close();
              return;
            }
            stats.chunksServed++;
            controller.enqueue(chunks[i++]);
          },
          cancel() {
            stats.cancelled = true;
          },
        },
        { highWaterMark: 0 }
      );
      return new Response(stream, {
        status: 200,
        headers: {
          'content-disposition': `attachment; filename="${f.filename}"`,
          etag: `"${f.etag ?? `${id}-v1`}"`,
          ...(f.omitContentLength ? {} : { 'content-length': String(f.contentLength ?? f.body.byteLength) }),
        },
      });
    }
    throw new Error(`Unexpected URL in test: ${url}`);
  });

  const urlsFor = (id: number) =>
    fetchImpl.mock.calls.filter(([u]) => String(u).includes(`view.php?id=${id}`)).length;

  return { fetchImpl, bodyStats, allyApiCalls, urlsFor };
}

export function config(overrides: Partial<SyncConfig> = {}): SyncConfig {
  return {
    ...DEFAULT_CONFIG,
    namingPreset: 'clean_mirror',
    normalizeFilenames: false,
    generateIndexMd: false,
    candidateNumber: 'ABCD1',
    ...overrides,
  };
}

export function engine(
  cfg: SyncConfig,
  adapter: StorageAdapter,
  moodle: ReturnType<typeof makeMoodle>,
  onCoursePreferencesUpdated?: (p: Record<number, Partial<CoursePreference>>) => Promise<void>
) {
  return new SyncEngine({
    config: cfg,
    adapter,
    fetchImpl: moodle.fetchImpl as unknown as typeof fetch,
    rateLimiter: new RateLimiter(2, 0, 0),
    onCoursePreferencesUpdated,
  });
}

export const WEEK1 = { number: 1, title: 'Week 1: Intro' };
export const WEEK2 = { number: 2, title: 'Week 2: Regression' };

export const ppt = (id: number, name: string, filename: string, section = 1, extra: Partial<FakeFile> = {}): FakeCm => ({
  id,
  name,
  section,
  file: () => ({ filename, body: officeBody(id), ...extra }),
});
export const pdf = (id: number, name: string, filename: string, section = 1): FakeCm => ({
  id,
  name,
  section,
  file: () => ({ filename, body: pdfBody(`lecturer ${id}`) }),
});

