import { beforeEach, describe, expect, it, vi } from 'vitest';
import { extractAllyContextFromHtml } from '../../src/core/allyClient';
import { extractUclCourseCodes } from '../../src/core/courseDiscovery';
import { extractLinksFromCourseHtml, parseAssignPageHtml } from '../../src/core/courseParser';
import {
  clampRelativePath,
  parseContentDispositionFilename,
  sanitizePathSegment,
} from '../../src/core/filenameResolver';
import { organizeItemPath } from '../../src/core/fileOrganizer';
import { RateLimiter } from '../../src/core/rateLimiter';
import {
  SyncAuthError,
  inspectMoodleHtmlResponse,
  isLockedActivityHtml,
} from '../../src/core/sessionDetector';
import {
  computeStringSha256,
  consumeStreamWithHash,
  openValidatedDownloadStream,
} from '../../src/core/streamPipeline';
import { SyncEngine } from '../../src/core/syncEngine';
import { DEFAULT_CONFIG } from '../../src/shared/constants';
import { clearAllDbStores } from '../../src/shared/db';
import type { DiscoveredCourse, DiscoveredItem } from '../../src/shared/types';
import type { StorageAdapter, StreamSource, WriteResult } from '../../src/storage/adapter';
import {
  DriveAuthExpiredError,
  DriveQuotaExceededError,
  GoogleDriveAdapter,
} from '../../src/storage/googleDriveAdapter';

class MockMemAdapter implements StorageAdapter {
  readonly mode = 'local_fsaa' as const;
  readonly maxRelativePathLength = 130;
  readonly maxSegmentLength = 65;
  readonly files = new Map<string, Uint8Array>();
  readonly writes: string[] = [];
  throwOnWrite: Error | null = null;

  async checkReady() {
    return { ready: true };
  }
  async fileExists(p: string) {
    return this.files.has(p);
  }
  async writeStream(relativePath: string, source: StreamSource): Promise<WriteResult> {
    if (this.throwOnWrite) {
      await source.restStream?.cancel().catch(() => {});
      throw this.throwOnWrite;
    }
    const chunks: Uint8Array[] = [];
    const { sha256, bytesWritten } = await consumeStreamWithHash(source, async (c) => {
      chunks.push(c);
    });
    const out = new Uint8Array(bytesWritten);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    this.files.set(relativePath, out);
    this.writes.push(relativePath);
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
    this.writes.push(relativePath);
    return { path: relativePath, bytesWritten: bytes.byteLength, sha256: computeStringSha256(content) };
  }
}

describe('Hardening regressions — daily append-only reliability & P0/P1 fixes', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  it('defaults to Append-Only (manual_only) so daily sync never overwrites student files after initial download', async () => {
    expect(DEFAULT_CONFIG.revisionCheckWindow).toBe('manual_only');

    const adapter = new MockMemAdapter();
    let version = 1;
    let resourceFetches = 0;

    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) {
        return new Response('<html>"sesskey":"SK1"</html>', { status: 200 });
      }
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: {
                  courses: [{ id: 10, fullname: 'COMP0010: Algorithms 26/27', shortname: 'COMP0010_26-27' }],
                  nextoffset: 1,
                },
              },
            ]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([
            {
              error: false,
              data: JSON.stringify({
                section: [{ id: 1, number: 1, title: 'Week 1', cmlist: [501] }],
                cm: [
                  {
                    id: 501,
                    name: 'Lecture 1',
                    module: 'resource',
                    url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=501',
                    visible: true,
                    hascmrestrictions: true, // MUST NOT be falsely skipped when cm.url is present!
                  },
                ],
              }),
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/course/view.php?id=10')) {
        // Contains availabilityinfo for another restricted activity -> MUST NOT crash the course!
        return new Response(
          '<body id="page-course-view-topics"><div class="course-content"><div class="availabilityinfo">Not available unless: Group B</div></div></body>',
          { status: 200 }
        );
      }
      if (url.includes('id=501')) {
        resourceFetches++;
        return new Response(new TextEncoder().encode(`%PDF-1.7 version ${version}`), {
          status: 200,
          headers: {
            'content-disposition': 'attachment; filename="Lecture1.pdf"',
            etag: `"etag-v${version}"`,
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const engine = new SyncEngine({
      config: { ...DEFAULT_CONFIG, allyEnabled: false },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    });

    const run1 = await engine.run({ mode: 'sync' });
    expect(run1.status).toBe('up_to_date');
    expect(run1.newFilesCount).toBe(1);
    expect(resourceFetches).toBe(1);

    // Student edits or deletes the file locally AND lecturer edits ETag upstream
    const savedPath = adapter.writes[0];
    adapter.files.set(savedPath, new TextEncoder().encode('%PDF-1.7 STUDENT ANNOTATIONS'));
    version = 2;

    // Day 2 morning scheduled sync: pure Append-Only skips without even re-probing!
    const run2 = await engine.run({ mode: 'sync' });
    expect(run2.status).toBe('up_to_date');
    expect(run2.newFilesCount).toBe(0);
    expect(run2.updatedFilesCount).toBe(0);
    expect(resourceFetches).toBe(1);
    expect(new TextDecoder().decode(adapter.files.get(savedPath)!)).toBe('%PDF-1.7 STUDENT ANNOTATIONS');
  });

  it('catches mid-sync Moodle 200 OK login HTML on .html (>4KiB head) and .svg, plus headerless Cloudflare 403', async () => {
    const largeHead = '<!-- ' + 'x'.repeat(4500) + ' -->';
    const loginHtml = `<!DOCTYPE html><html><head>${largeHead}</head><body id="page-login-index"><form action="https://moodle.ucl.ac.uk/login/index.php"></form></body></html>`;

    const mockHtmlLoginFetch = vi.fn().mockResolvedValue(
      new Response(loginHtml, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-disposition': 'attachment; filename="Week3_Report.html"',
        },
      })
    );
    await expect(
      openValidatedDownloadStream({
        url: 'https://moodle.ucl.ac.uk/pluginfile.php/1/mod_folder/content/0/Week3_Report.html',
        fetchImpl: mockHtmlLoginFetch as unknown as typeof fetch,
      })
    ).rejects.toThrow(SyncAuthError);

    const mockSvgLoginFetch = vi.fn().mockResolvedValue(
      new Response(loginHtml, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-disposition': 'attachment; filename="diagram.svg"',
        },
      })
    );
    await expect(
      openValidatedDownloadStream({
        url: 'https://moodle.ucl.ac.uk/pluginfile.php/1/mod_folder/content/0/diagram.svg',
        fetchImpl: mockSvgLoginFetch as unknown as typeof fetch,
      })
    ).rejects.toThrow(SyncAuthError);

    // Headerless 403 Cloudflare Turnstile challenge
    const mockCfFetch = vi.fn().mockResolvedValue(
      new Response('<html><title>Just a moment...</title><div class="cf-turnstile"></div></html>', {
        status: 403,
        headers: { 'content-type': 'text/html' },
      })
    );
    await expect(
      openValidatedDownloadStream({
        url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=99&redirect=1',
        fetchImpl: mockCfFetch as unknown as typeof fetch,
      })
    ).rejects.toMatchObject({ reason: 'needs_verification' });
  });

  it('distinguishes course container availabilityinfo from locked activity pages and classifies 503 as network error', () => {
    const coursePage =
      '<body id="page-course-view"><div class="course-content"><div class="availabilityinfo">Not available unless: You belong to Group A</div></div></body>';
    expect(isLockedActivityHtml(coursePage)).toBe(false);

    const lockedPage = '<div class="errormessage">Sorry, this activity is currently hidden.</div>';
    expect(isLockedActivityHtml(lockedPage)).toBe(true);

    const outageResp = new Response('<html>503 Service Unavailable</html>', { status: 503 });
    expect(inspectMoodleHtmlResponse(outageResp, '<html>503 Service Unavailable</html>', { isContainerPage: true }).status).toBe(
      'OFFLINE_OR_NETWORK_ERROR'
    );
  });

  it('uses data-number instead of DB data-sectionid, extracts mod_coursework, and rejects UCL2026 false codes', () => {
    const html = `
      <div id="region-main">
        <li class="section" data-sectionid="582391" data-number="2" data-sectionname="Week 2: Regression">
          <a href="https://moodle.ucl.ac.uk/mod/resource/view.php?id=777">Slides</a>
          <a href="https://moodle.ucl.ac.uk/mod/coursework/view.php?id=888">Coursework 1</a>
        </li>
      </div>
    `;
    const extracted = extractLinksFromCourseHtml(html, 10, { number: 0, title: 'General' }, false);
    expect(extracted.items[0].sectionNumber).toBe(2);
    expect(extracted.assignPages.some((a) => a.url.includes('/mod/coursework/view.php'))).toBe(true);

    const cwItems = parseAssignPageHtml(
      '<a href="https://moodle.ucl.ac.uk/pluginfile.php/1/mod_coursework/intro/brief.pdf">Brief</a>',
      10,
      { name: 'CW1', sectionNumber: 2, sectionTitle: 'Week 2' },
      false
    );
    expect(cwItems).toHaveLength(1);
    expect(extractUclCourseCodes('UCL2026 MSC2026 ROOM305 BASC0047_26-27')).toEqual(['BASC0047']);
  });

  it('protects Ally filter_ally/main baseUrl & clientId from unrelated page values', () => {
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ exp: 4700000000 })).replace(/=+$/, '')}.sig`;
    const html = `
      <link href="https://cdn.ally.ac/static/ally.css" />
      <script>
        require(['filter_ally/main'], function(amd) {
          amd.init("${jwt}", "https:\\/\\/prod-ca-central-1.ally.ac", 451);
        });
        window.unrelatedWidget = {"clientId": 99999};
        var other = "https://prod-ap-southeast-2.ally.ac";
      </script>
    `;
    const ctx = extractAllyContextFromHtml(html, 100);
    // Non-default values (not DEFAULT_ALLY_BASE_URL / DEFAULT_ALLY_CLIENT_ID) so a no-op extractor fails
    expect(ctx.baseUrl).toBe('https://prod-ca-central-1.ally.ac');
    expect(ctx.clientId).toBe('451');
  });

  it('halts immediately on DriveQuotaExceededError and DriveAuthExpiredError inside Phase A', async () => {
    for (const fatalErr of [new DriveQuotaExceededError(), new DriveAuthExpiredError()]) {
      await clearAllDbStores();
      const adapter = new MockMemAdapter();
      adapter.throwOnWrite = fatalErr;
      let downloadCalls = 0;

      const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes('/my/courses.php')) return new Response('"sesskey":"SK"', { status: 200 });
        if (url.includes('/lib/ajax/service.php')) {
          const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
          if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
            return new Response(
              JSON.stringify([{ error: false, data: { courses: [{ id: 1, fullname: 'STAT0001 Stats', shortname: 'STAT0001' }], nextoffset: 1 } }]),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: JSON.stringify({
                  section: [{ id: 1, number: 1, title: 'Week 1', cmlist: [1, 2] }],
                  cm: [
                    { id: 1, name: 'F1', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=1', visible: true },
                    { id: 2, name: 'F2', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=2', visible: true },
                  ],
                }),
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
        downloadCalls++;
        return new Response(new TextEncoder().encode('%PDF-1.7 ok'), {
          status: 200,
          headers: { 'content-disposition': `attachment; filename="F${downloadCalls}.pdf"` },
        });
      });

      const engine = new SyncEngine({
        config: { ...DEFAULT_CONFIG, allyEnabled: false },
        adapter,
        fetchImpl: mockFetch as unknown as typeof fetch,
        rateLimiter: new RateLimiter(2, 0, 0),
      });

      await expect(engine.run({ mode: 'sync' })).rejects.toThrow(fatalErr.constructor as new () => Error);
      expect(downloadCalls).toBe(1); // Halted on 1st file — did NOT hammer remaining files!
    }
  });

  it('preserves Master INDEX.md & ucl_strict folder numbers on single-course sync and respects categoryOverride', async () => {
    const adapter = new MockMemAdapter();
    const courses: DiscoveredCourse[] = [
      {
        id: 101,
        fullname: 'COMP0001 First',
        shortname: 'COMP0001',
        viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=101',
        courseCategory: '',
        hidden: false,
        isInProgress: true,
        codes: ['COMP0001'],
        primaryCode: 'COMP0001',
        academicYear: '26/27',
        cleanTitle: 'First',
        categoryType: 'credit',
      },
      {
        id: 102,
        fullname: 'STAT0002 Second',
        shortname: 'STAT0002',
        viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=102',
        courseCategory: '',
        hidden: false,
        isInProgress: true,
        codes: ['STAT0002'],
        primaryCode: 'STAT0002',
        academicYear: '26/27',
        cleanTitle: 'Second',
        categoryType: 'credit',
      },
    ];

    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('"sesskey":"SK"', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_courseformat_get_state') {
          return new Response(
            JSON.stringify([
              {
                error: false,
                data: JSON.stringify({
                  section: [{ id: 1, number: 1, title: 'Week 1', cmlist: [901] }],
                  cm: [
                    { id: 901, name: 'Lec', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=901', visible: true },
                  ],
                }),
              },
            ]),
            { status: 200 }
          );
        }
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      return new Response(new TextEncoder().encode('%PDF-1.7 data'), {
        status: 200,
        headers: { 'content-disposition': 'attachment; filename="Lecture.pdf"' },
      });
    });

    const engine = new SyncEngine({
      config: {
        ...DEFAULT_CONFIG,
        namingPreset: 'ucl_strict',
        generateIndexMd: true,
        allyEnabled: false,
        discoveredCourses: courses,
        lastCourseDiscoveryAt: Date.now(),
      },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    });

    // Single-course sync on course 102 MUST keep 02_STAT0002_Second and keep COMP0001 in Master INDEX.md!
    const res = await engine.run({ mode: 'sync', courseIds: [102] });
    expect(res.status).toBe('up_to_date');
    expect(adapter.writes.some((p) => p.startsWith('02_STAT0002_Second/'))).toBe(true);
    const masterMd = new TextDecoder().decode(adapter.files.get('INDEX.md')!);
    expect(masterMd).toContain('01_COMP0001_First');
    expect(masterMd).toContain('02_STAT0002_Second');

    // categoryOverride='support' must NOT insert 02_Lectures/
    const item: DiscoveredItem = {
      resourceKey: 'rid:1',
      rid: '1',
      courseId: 101,
      sectionNumber: 1,
      sectionTitle: 'Week 1',
      kind: 'resource',
      activityName: 'Handbook',
      folderName: null,
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=1',
      allyContentHash: null,
    };
    const org = organizeItemPath({
      course: courses[0],
      courseRootFolder: '90_Support_and_Handbooks/01_First',
      item,
      resolvedFilename: 'Handbook.pdf',
      preset: 'ucl_strict',
      candidateNumber: '',
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: 130,
      maxSegmentLength: 65,
      effectiveCategory: 'support',
    });
    expect(org.relativePath).not.toContain('/02_Lectures/');
  });

  it('prevents Drive HTTP 308 without Range from advancing offset and detects trashed root folder in checkReady', async () => {
    const tokenProvider = {
      getAccessToken: vi.fn().mockResolvedValue('tok-123'),
      invalidateAccessToken: vi.fn().mockResolvedValue(undefined),
    };

    // 1. Trashed root folder check
    const trashedFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'root-trashed', trashed: true }), { status: 200 })
    );
    const trashedAdapter = new GoogleDriveAdapter({
      rootFolderId: 'root-trashed',
      tokenProvider,
      fetchImpl: trashedFetch as unknown as typeof fetch,
    });
    const ready = await trashedAdapter.checkReady();
    expect(ready.ready).toBe(false);
    expect(ready.reason).toBe('NO_FOLDER');

    // 2. HTTP 308 without Range must NOT skip bytes; second attempt succeeds with 200
    let putCalls = 0;
    const resumableFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET' && url.includes('/files?')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (init?.method === 'POST' && url.includes('uploadType=resumable')) {
        return new Response(null, {
          status: 200,
          headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=abc' },
        });
      }
      if (init?.method === 'PUT') {
        putCalls++;
        if (putCalls === 1) {
          // 308 with NO Range header -> 0 bytes persisted; MUST retry from byte 0!
          return new Response(null, { status: 308 });
        }
        expect((init.headers as Record<string, string>)['Content-Range']).toBe('bytes 0-5999999/6000000');
        return new Response(JSON.stringify({ id: 'drive-file-ok' }), { status: 200 });
      }
      throw new Error(`Unexpected Drive call: ${init?.method} ${url}`);
    });

    const driveAdapter = new GoogleDriveAdapter({
      rootFolderId: 'root-ok',
      tokenProvider,
      fetchImpl: resumableFetch as unknown as typeof fetch,
    });
    const bigBuf = new Uint8Array(6_000_000); // > 5 MiB triggers resumable path
    const writeRes = await driveAdapter.writeStream('Lecture.pdf', {
      headerChunk: bigBuf,
      restStream: null,
      expectedBytes: bigBuf.byteLength,
      mimeType: 'application/pdf',
    });
    expect(writeRes.remoteId).toBe('drive-file-ok');
    expect(putCalls).toBe(2);
  });

  it('guards dot-in-title path overflow, CON.tar.gz reserved names, and RFC 5987 language tags', () => {
    expect(parseContentDispositionFilename("attachment; filename*=UTF-8'en'Week%201%20Slides.pdf")).toBe(
      'Week 1 Slides.pdf'
    );
    expect(sanitizePathSegment('CON.tar.gz', { isFile: true })).toBe('CON_file.tar.gz');

    const titleWithDot = 'Dr. Smith Lecture Notes on Computational Cognitive Neuroscience Week 5';
    const clamped = clampRelativePath(`01_BASC0047/02_Lectures/Week_01/${titleWithDot}`, 130, 65);
    const lastSeg = clamped.split('/').pop()!;
    expect(clamped.length).toBeLessThanOrEqual(130);
    expect(lastSeg.length).toBeLessThanOrEqual(65);
  });

  it('prevents newly added same-named resource from overwriting existing cached file and reports partial_error on HTTP 503', async () => {
    const adapter = new MockMemAdapter();
    let round = 1;

    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/my/courses.php')) return new Response('"sesskey":"SK"', { status: 200 });
      if (url.includes('/lib/ajax/service.php')) {
        const body = JSON.parse(String(init?.body)) as Array<{ methodname: string }>;
        if (body[0].methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return new Response(
            JSON.stringify([{ error: false, data: { courses: [{ id: 55, fullname: 'COMP0055 Test', shortname: 'COMP0055' }], nextoffset: 1 } }]),
            { status: 200 }
          );
        }
        // Round 1 has rid:100; Round 2 prepends new rid:200 with SAME filename + failing rid:300 (HTTP 503)
        const cmlist = round === 1 ? [100] : [200, 100, 300];
        const cm =
          round === 1
            ? [{ id: 100, name: 'Lec', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=100', visible: true }]
            : [
                { id: 200, name: 'Lec New', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=200', visible: true },
                { id: 100, name: 'Lec', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=100', visible: true },
                { id: 300, name: 'Transient Fail', module: 'resource', url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=300', visible: true },
              ];
        return new Response(
          JSON.stringify([{ error: false, data: JSON.stringify({ section: [{ id: 1, number: 1, title: 'Week 1', cmlist }], cm }) }]),
          { status: 200 }
        );
      }
      if (url.includes('/course/view.php')) return new Response('<html></html>', { status: 200 });
      if (url.includes('id=100')) {
        return new Response(new TextEncoder().encode('%PDF-1.7 original 100'), {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="Lecture.pdf"' },
        });
      }
      if (url.includes('id=200')) {
        return new Response(new TextEncoder().encode('%PDF-1.7 new 200'), {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="Lecture.pdf"' },
        });
      }
      if (url.includes('id=300')) {
        return new Response('<html>503 Temporarily Unavailable</html>', { status: 503 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const engine = new SyncEngine({
      // Pinned to the legacy layout: this test asserts exact clean_mirror paths
      config: { ...DEFAULT_CONFIG, namingPreset: 'clean_mirror', normalizeFilenames: false, allyEnabled: false },
      adapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
      rateLimiter: new RateLimiter(2, 0, 0),
    });

    const r1 = await engine.run({ mode: 'sync' });
    expect(r1.status).toBe('up_to_date');
    const origPath = 'COMP0055 - Test/01_Week 1/Lecture.pdf';
    expect(new TextDecoder().decode(adapter.files.get(origPath)!)).toBe('%PDF-1.7 original 100');

    round = 2;
    const r2 = await engine.run({ mode: 'sync' });
    expect(r2.status).toBe('partial_error');
    expect(r2.errorCount).toBe(1);
    expect(engine.lastRunHadNetworkError).toBe(true);
    // Original file untouched; new rid:200 saved cleanly under disambiguated _rid200 path!
    expect(new TextDecoder().decode(adapter.files.get(origPath)!)).toBe('%PDF-1.7 original 100');
    expect(adapter.files.has('COMP0055 - Test/01_Week 1/Lecture_rid200.pdf')).toBe(true);
  });
});
