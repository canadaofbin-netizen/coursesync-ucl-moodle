import { describe, expect, it, vi } from 'vitest';
import {
  decodeHtmlEntities,
  discoverEnrolledCourses,
  extractAcademicYear,
  extractUclCourseCodes,
  parseCoursesFromProfileHtml,
} from '../../src/core/courseDiscovery';
import { isCourseSectionUrl, parseCourse } from '../../src/core/courseParser';
import { MoodleAjaxClient } from '../../src/core/moodleAjax';
import { RateLimiter } from '../../src/core/rateLimiter';
import {
  createTimeoutController,
  isLockedActivityHtml,
  isLoginUrl,
  isMoodleActionRequiredUrl,
  isStrongMoodleLoginPageHtml,
  preflightMoodleSession,
} from '../../src/core/sessionDetector';
import {
  consumeStreamWithHash,
  openValidatedDownloadStream,
  readWithStallTimeout,
  splitStreamHeader,
} from '../../src/core/streamPipeline';
import type { StreamSource } from '../../src/storage/adapter';

const PDF_HEAD = new TextEncoder().encode('%PDF-1.7\n' + 'x'.repeat(2000));

function withUrl(resp: Response, url: string): Response {
  Object.defineProperty(resp, 'url', { value: url });
  return resp;
}

/** Body that sends `first` and then never sends more data (until cancelled). */
function hangingStream(first: Uint8Array, onCancel?: (reason: unknown) => void): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(first);
        return;
      }
      return new Promise<void>(() => {});
    },
    cancel(reason) {
      onCancel?.(reason);
    },
  });
}

describe('createTimeoutController', () => {
  it('clearTimer() keeps the parent-abort link; cleanup() removes it', () => {
    const parent = new AbortController();
    const t1 = createTimeoutController(parent.signal, 10_000);
    t1.clearTimer();
    parent.abort(new Error('user cancelled'));
    expect(t1.signal.aborted).toBe(true);

    const parent2 = new AbortController();
    const t2 = createTimeoutController(parent2.signal, 10_000);
    t2.cleanup();
    parent2.abort();
    expect(t2.signal.aborted).toBe(false);
  });
});

describe('streamPipeline body lifetime', () => {
  it('parent abort after headers still cancels a large download body', async () => {
    const parent = new AbortController();
    const cancelSpy = vi.fn();
    const big = new Uint8Array(4096);
    big.set(PDF_HEAD.subarray(0, 9));
    const fetchMock = vi.fn().mockImplementation(async () =>
      withUrl(
        new Response(hangingStream(big, cancelSpy), {
          status: 200,
          headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="a.pdf"' },
        }),
        'https://moodle.ucl.ac.uk/pluginfile.php/1/mod_resource/content/1/a.pdf'
      )
    );
    const opened = await openValidatedDownloadStream({
      url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=1&redirect=1',
      fetchImpl: fetchMock as unknown as typeof fetch,
      signal: parent.signal,
    });
    expect('source' in opened).toBe(true);
    if (!('source' in opened)) return;
    const consumed = consumeStreamWithHash(opened.source, async () => {});
    setTimeout(() => parent.abort(new Error('sync cancelled')), 20);
    await expect(consumed).rejects.toThrow('sync cancelled');
    expect(cancelSpy).toHaveBeenCalled();
  });

  it('stall timeout applies to the header phase of splitStreamHeader', async () => {
    const stream = hangingStream(new Uint8Array(10));
    await expect(splitStreamHeader(stream, 1024, { stallTimeoutMs: 30 })).rejects.toThrow(/stalled/);
  });

  it('readWithStallTimeout rejects with the abort reason when the signal aborts', async () => {
    const ac = new AbortController();
    const reader = hangingStream(new Uint8Array(0)).getReader();
    await reader.read(); // consume first (empty) chunk
    const p = readWithStallTimeout(reader, 10_000, ac.signal);
    ac.abort(new Error('stop'));
    await expect(p).rejects.toThrow('stop');
  });

  it('restStream skips zero-length chunks instead of hanging', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(1100));
        c.enqueue(new Uint8Array(0));
        c.enqueue(new Uint8Array(0));
        c.enqueue(new Uint8Array(5));
        c.close();
      },
    });
    const { restStream } = await splitStreamHeader(stream, 1024);
    const reader = restStream!.getReader();
    const first = await reader.read();
    expect(first.value?.byteLength).toBe(5);
    expect((await reader.read()).done).toBe(true);
  });

  it('consumeStreamWithHash cancels restStream when onChunk throws on the header chunk', async () => {
    const cancelSpy = vi.fn();
    const rest = new ReadableStream<Uint8Array>({ cancel: cancelSpy });
    const source: StreamSource = { headerChunk: new Uint8Array(3), restStream: rest, mimeType: 'x' };
    await expect(
      consumeStreamWithHash(source, async () => {
        throw new Error('disk full');
      })
    ).rejects.toThrow('disk full');
    expect(cancelSpy).toHaveBeenCalled();

    const cancelSpy2 = vi.fn();
    const ac = new AbortController();
    ac.abort(new Error('pre-aborted'));
    await expect(
      consumeStreamWithHash(
        { headerChunk: new Uint8Array(3), restStream: new ReadableStream({ cancel: cancelSpy2 }), mimeType: 'x' },
        async () => {},
        ac.signal
      )
    ).rejects.toThrow('pre-aborted');
    expect(cancelSpy2).toHaveBeenCalled();
  });

  it('source.cancel() releases the body even when not consumed', async () => {
    const cancelSpy = vi.fn();
    const big = new Uint8Array(4096);
    big.set(PDF_HEAD.subarray(0, 9));
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(hangingStream(big, cancelSpy), {
        status: 200,
        headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="a.pdf"' },
      })
    );
    const opened = await openValidatedDownloadStream({
      url: 'https://moodle.ucl.ac.uk/pluginfile.php/1/mod_resource/content/1/a.pdf',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    if (!('source' in opened)) throw new Error('expected stream');
    await opened.source.cancel();
    expect(cancelSpy).toHaveBeenCalled();
  });

  it('HTML file mentioning "You are not logged in" is skipped, not a fatal SyncAuthError', async () => {
    const html =
      '<html><body><h1>Moodle guide</h1><p>If you see "You are not logged in" click Log in.</p>' +
      '<script>M.cfg = {"userid":0, "sesskey":"x"};</script></body></html>';
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html', 'content-disposition': 'attachment; filename="guide.html"' },
      })
    );
    const res = await openValidatedDownloadStream({
      url: 'https://moodle.ucl.ac.uk/pluginfile.php/1/mod_folder/content/0/guide.html',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(res).toMatchObject({ skipped: 'invalid_header' });
    expect(isStrongMoodleLoginPageHtml(html)).toBe(false);
    expect(isStrongMoodleLoginPageHtml('<form method="post" action="https://moodle.ucl.ac.uk/login/index.php">')).toBe(
      true
    );
  });
});

describe('sessionDetector URL and HTML classification', () => {
  it('anchors login URL detection to Moodle /login/ paths and SSO hosts', () => {
    expect(isLoginUrl('https://moodle.ucl.ac.uk/login/index.php')).toBe(true);
    expect(isLoginUrl('https://login.microsoftonline.com/common/oauth2/authorize')).toBe(true);
    expect(isLoginUrl('https://moodle.ucl.ac.uk/auth/oidc/')).toBe(true);
    expect(isLoginUrl('https://moodle.ucl.ac.uk/pluginfile.php/1/mod_folder/content/0/login/notes.pdf')).toBe(false);
    expect(isLoginUrl('https://bucket.s3.eu-west-2.amazonaws.com/x/login/file.pdf')).toBe(false);
    expect(isLoginUrl('https://moodle.ucl.ac.uk/login/change_password.php')).toBe(false);
    expect(isMoodleActionRequiredUrl('https://moodle.ucl.ac.uk/login/change_password.php')).toBe(true);
    expect(isMoodleActionRequiredUrl('https://moodle.ucl.ac.uk/admin/tool/policy/index.php')).toBe(true);
  });

  it('locked-activity detection ignores avatar/logo pluginfile links outside main content', () => {
    const locked = `
      <header><img src="https://moodle.ucl.ac.uk/pluginfile.php/5/user/icon/boost/f2"></header>
      <img src="https://moodle.ucl.ac.uk/pluginfile.php/1/core_admin/logocompact/300x300/1/logo.png">
      <div id="region-main"><div class="errormessage">Sorry, this activity is currently hidden.</div></div>`;
    expect(isLockedActivityHtml(locked)).toBe(true);

    const accessible = `
      <div id="region-main"><div class="availabilityinfo">Not available unless: you finish Quiz</div>
      <a href="https://moodle.ucl.ac.uk/pluginfile.php/9/mod_page/content/1/sheet.pdf">sheet</a></div>`;
    expect(isLockedActivityHtml(accessible)).toBe(false);
  });
});

describe('preflightMoodleSession with redirect: follow', () => {
  const ok = (url: string, body = '<html>"sesskey":"S"</html>') => withUrl(new Response(body, { status: 200 }), url);

  it('uses redirect follow and returns OK on /my/courses.php', async () => {
    const f = vi.fn().mockResolvedValue(ok('https://moodle.ucl.ac.uk/my/courses.php'));
    const res = await preflightMoodleSession(f as unknown as typeof fetch);
    expect(res.status).toBe('OK');
    expect((f.mock.calls[0][1] as RequestInit).redirect).toBe('follow');
  });

  it('returns NEEDS_ACTION for policy / MFA / password interstitials', async () => {
    for (const url of [
      'https://moodle.ucl.ac.uk/admin/tool/policy/index.php',
      'https://moodle.ucl.ac.uk/admin/tool/mfa/auth.php',
      'https://moodle.ucl.ac.uk/login/change_password.php',
      'https://moodle.ucl.ac.uk/user/edit.php?id=5',
    ]) {
      const res = await preflightMoodleSession(vi.fn().mockResolvedValue(ok(url)) as unknown as typeof fetch);
      expect(res.status).toBe('NEEDS_ACTION');
      expect(res.url).toBe(url);
    }
  });

  it('returns NEEDS_LOGIN when the redirect ends on the Moodle login page', async () => {
    const res = await preflightMoodleSession(
      vi.fn().mockResolvedValue(ok('https://moodle.ucl.ac.uk/login/index.php', '<html></html>')) as unknown as typeof fetch
    );
    expect(res.status).toBe('NEEDS_LOGIN');
  });

  it('TypeError + manual redirect probe => NEEDS_LOGIN; TypeError twice => OFFLINE', async () => {
    const ssoFetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ type: 'opaqueredirect', status: 0, url: '', headers: new Headers(), body: null });
    const res = await preflightMoodleSession(ssoFetch as unknown as typeof fetch);
    expect(res.status).toBe('NEEDS_LOGIN');
    expect((ssoFetch.mock.calls[1][1] as RequestInit).redirect).toBe('manual');

    const offline = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    expect((await preflightMoodleSession(offline as unknown as typeof fetch)).status).toBe('OFFLINE_OR_NETWORK_ERROR');
  });
});

describe('courseDiscovery fixes', () => {
  it('decodes HTML entities without a DOM', () => {
    expect(decodeHtmlEntities('R&amp;D &lt;b&gt; &quot;x&quot; &#39;y&#39; &apos;z&apos;')).toBe(
      'R&D <b> "x" \'y\' \'z\''
    );
    expect(decodeHtmlEntities('a&nbsp;b &#233; &#xE9; &amp;lt; &bogus; &#xD800;')).toBe(
      'a\u00a0b é é &lt; &bogus; &#xD800;'
    );
  });

  it('course codes are uppercase-only and skip ISO/COVID tokens', () => {
    expect(extractUclCourseCodes('covid2019 iso9001 ISO9001 COVID2019 comp0010 COMP0010')).toEqual(['COMP0010']);
  });

  it('academic year requires consecutive years', () => {
    expect(extractAcademicYear('Starts 2024-10-01')).toBeNull();
    expect(extractAcademicYear('Starts 2024-10-01, COMP0010 2024/25')).toBe('24/25');
    expect(extractAcademicYear('2026-2027')).toBe('26/27');
    expect(extractAcademicYear('Week 24-30')).toBeNull();
  });

  it('decodes AJAX course names', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(
        JSON.stringify([
          {
            error: false,
            data: {
              courses: [{ id: 7, fullname: 'COMP0010: R&amp;D &#39;Intro&#39; 2026/27', shortname: 'COMP0010', hidden: false }],
              nextoffset: 0,
            },
          },
        ]),
        { status: 200 }
      )
    );
    const ajax = new MoodleAjaxClient({ fetchImpl: fetchMock as unknown as typeof fetch, initialSesskey: 'SK' });
    const courses = await discoverEnrolledCourses(ajax, '<html></html>');
    expect(courses[0].fullname).toBe("COMP0010: R&D 'Intro' 2026/27");
  });

  it('falls back to /user/profile.php when AJAX is blocked and /my/courses.php has no links (Moodle 4.x)', async () => {
    const profileHtml = `
      <div id="region-main"><section class="node_category"><h3>Course details</h3>
        <a href="https://moodle.ucl.ac.uk/user/view.php?id=5&amp;course=58931">BASC0047: Machine Reasoning 26/27</a>
        <a href="https://moodle.ucl.ac.uk/user/view.php?id=5&amp;course=62594">PALS0045: Stats 26/27</a>
        <a href="https://moodle.ucl.ac.uk/user/view.php?id=5&amp;course=1">Site</a>
      </section></div>`;
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/lib/ajax/service.php')) return new Response('Forbidden', { status: 403 });
      if (url.includes('/user/profile.php')) {
        expect(init?.method).toBe('GET');
        return withUrl(new Response(profileHtml, { status: 200 }), url);
      }
      return new Response('nf', { status: 404 });
    });
    const ajax = new MoodleAjaxClient({ fetchImpl: fetchMock as unknown as typeof fetch, initialSesskey: 'SK' });
    const courses = await discoverEnrolledCourses(ajax, '<html><body><div data-region="courses-view"></div></body></html>');
    expect(courses.map((c) => c.id).sort()).toEqual([58931, 62594]);
    expect(parseCoursesFromProfileHtml(profileHtml)).toHaveLength(2);
  });
});

describe('courseParser fixes', () => {
  it('matches section links by exact course id', () => {
    expect(isCourseSectionUrl('https://moodle.ucl.ac.uk/course/view.php?id=12&section=3', 12)).toBe(true);
    expect(isCourseSectionUrl('https://moodle.ucl.ac.uk/course/view.php?id=123&section=3', 12)).toBe(false);
    expect(isCourseSectionUrl('https://moodle.ucl.ac.uk/course/view.php?id=12', 12)).toBe(false);
    expect(isCourseSectionUrl('https://moodle.ucl.ac.uk/course/section.php?id=501', 12)).toBe(true);
  });

  it('decodes entity-escaped get_state section titles, cm names, and &amp; in sectionurl', async () => {
    const state = {
      section: [
        {
          id: 501,
          number: 1,
          title: 'Week 1: Q&amp;A &#8211; Intro',
          sectionurl: 'https://moodle.ucl.ac.uk/course/view.php?id=58931&amp;section=1',
          cmlist: [9001],
        },
      ],
      cm: [
        {
          id: 9001,
          name: 'Slides &quot;Part 1&quot;',
          module: 'resource',
          url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=9001',
          visible: true,
        },
      ],
    };
    const visited: string[] = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      visited.push(url);
      if (url.includes('/lib/ajax/service.php')) {
        return new Response(JSON.stringify([{ error: false, data: JSON.stringify(state) }]), { status: 200 });
      }
      return new Response('<html><body></body></html>', { status: 200 });
    });
    const ajax = new MoodleAjaxClient({ fetchImpl: fetchMock as unknown as typeof fetch, initialSesskey: 'SK' });
    const result = await parseCourse({
      courseId: 58931,
      includeAssignmentFeedback: false,
      ajax,
      rateLimiter: new RateLimiter(2, 0, 0),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(result.sections[0].title).toBe('Week 1: Q&A – Intro');
    expect(result.sections[0].sectionUrl).toBe('https://moodle.ucl.ac.uk/course/view.php?id=58931&section=1');
    expect(result.items[0].activityName).toBe('Slides "Part 1"');
    expect(visited).toContain('https://moodle.ucl.ac.uk/course/view.php?id=58931&section=1');
  });
});
