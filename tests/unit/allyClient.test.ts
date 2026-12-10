import { describe, expect, it, vi } from 'vitest';
import {
  extractAllyContextFromHtml,
  hasMatchingNativePdf,
  isJwtExpiringSoon,
  mergeAllyContexts,
  requestAllyTaggedPdfUrl,
} from '../../src/core/allyClient';

function makeFakeJwt(expSeconds: number): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=+$/, '');
  const payload = btoa(JSON.stringify({ exp: expSeconds })).replace(/=+$/, '');
  return `${header}.${payload}.signature_part`;
}

describe('allyClient', () => {
  it('extracts JWT anchored strictly to filter_ally/main (ignoring earlier non-Ally amd.init) and merges multi-page maps', () => {
    const validJwt = makeFakeJwt(Math.floor(Date.now() / 1000) + 3600);
    const html1 = `
      <script>
        require(['mod_other/plugin'], function(amd) { amd.init("NOT_A_JWT_GARBAGE"); });
        require(['filter_ally/main'], function(amd) { amd.init("${validJwt}", "https:\\/\\/prod-us-east-1.ally.ac", 312); });
        var ally_module_maps = {"file_resources":{"8850983":{"content":"hashA"}}};
      </script>
    `;
    const html2 = `
      <script>
        window.ally_module_maps = {"folder_files":{"/mod_folder/content/0/doc.docx":{"content":"hashB"}},"assignment_files":{"12":{"content":"hashC"}}};
      </script>
    `;

    const c1 = extractAllyContextFromHtml(html1, 58931);
    const c2 = extractAllyContextFromHtml(html2, 58931);
    const merged = mergeAllyContexts(c1, c2);

    expect(merged.jwt).toBe(validJwt);
    // Non-default fixture values with JSON-escaped slashes: fails if extraction silently falls back
    expect(merged.baseUrl).toBe('https://prod-us-east-1.ally.ac');
    expect(merged.clientId).toBe('312');
    expect(merged.fileResources['8850983']).toBe('hashA');
    expect(merged.folderFiles['/mod_folder/content/0/doc.docx']).toBe('hashB');
    expect(merged.assignmentFiles['12']).toBe('hashC');
  });

  it('deduplicates matching native PDFs while NEVER suppressing _notes, _handout, or _study_guide PDFs', () => {
    expect(
      hasMatchingNativePdf('Lecture 7_Atypical Lang Dev_ToUpload .pptx', [
        'Lecture 7_Atypical Lang Dev_ToUpload.pdf',
      ])
    ).toBe(true);
    expect(
      hasMatchingNativePdf('Week 5.pptx', ['Week 5_Slides.pdf'])
    ).toBe(true);
    // Must NOT match companion notes/handouts/study guides!
    expect(
      hasMatchingNativePdf('Week 1 Intro.pptx', [
        'Week 1 Intro_Notes.pdf',
        'Week 1 Intro_Handout.pdf',
        'Week 1 Intro_Study_Guide.pdf',
      ])
    ).toBe(false);
  });

  it('refreshes expiring JWT proactively, polls 202 -> 200, and handles >100MiB & 403 disabled', async () => {
    const expiredJwt = makeFakeJwt(Math.floor(Date.now() / 1000) + 30);
    const freshJwt = makeFakeJwt(Math.floor(Date.now() / 1000) + 3600);
    expect(isJwtExpiringSoon(expiredJwt)).toBe(true);
    expect(isJwtExpiringSoon(freshJwt)).toBe(false);

    const ctx = {
      courseId: 58931,
      baseUrl: 'https://prod-eu-central-1.ally.ac',
      clientId: '206',
      jwt: expiredJwt,
      fileResources: { '1': 'hash1' },
      folderFiles: {},
      assignmentFiles: {},
      domContentHashes: {},
    };

    // >100 MiB immediately returns unsupported_too_large without hitting network
    const tooLarge = await requestAllyTaggedPdfUrl({
      ctx,
      contentHash: 'hash1',
      originalBytes: 120 * 1024 * 1024,
      refreshCourseContext: async () => ctx,
    });
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.status).toBe('unsupported_too_large');

    // Proactive refresh + 202 Pending -> 200 S3 URL
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'InProgress' }), { status: 202 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ url: 'https://ally.s3.eu-central-1.amazonaws.com/out.pdf' }), {
          status: 200,
        })
      );

    const refreshed = vi.fn().mockResolvedValue({ ...ctx, jwt: freshJwt });
    const res = await requestAllyTaggedPdfUrl({
      ctx,
      contentHash: 'hash1',
      originalBytes: 1024 * 1024,
      refreshCourseContext: refreshed,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(refreshed).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      ok: true,
      pdfDownloadUrl: 'https://ally.s3.eu-central-1.amazonaws.com/out.pdf',
    });
  });

  const baseCtx = (jwt: string | null) => ({
    courseId: 58931,
    baseUrl: 'https://prod-us-east-1.ally.ac',
    clientId: '312',
    jwt,
    fileResources: {},
    folderFiles: {},
    assignmentFiles: {},
    domContentHashes: {},
  });

  it('prefers a named clientId key over positional/free digits and ignores courseId numbers in args', () => {
    const jwt = makeFakeJwt(Math.floor(Date.now() / 1000) + 3600);
    const html = `<script>require(['filter_ally/main'], function(amd) { amd.init("${jwt}", 58931, {"baseUrl":"https:\\/\\/prod-ap-southeast-2.ally.ac","clientId":"777"}); });</script>`;
    const ctx = extractAllyContextFromHtml(html, 58931);
    expect(ctx.jwt).toBe(jwt);
    expect(ctx.baseUrl).toBe('https://prod-ap-southeast-2.ally.ac');
    expect(ctx.clientId).toBe('777');
  });

  it('keeps the default clientId when no named key or positional arg exists (no free-floating digit match)', () => {
    const jwt = makeFakeJwt(Math.floor(Date.now() / 1000) + 3600);
    const html = `<script>require(['filter_ally/main'], function(amd) { amd.init("${jwt}", 58931, "https:\\/\\/prod-us-east-1.ally.ac"); });</script>`;
    const ctx = extractAllyContextFromHtml(html, 58931);
    expect(ctx.baseUrl).toBe('https://prod-us-east-1.ally.ac');
    expect(ctx.clientId).toBe('206');
  });

  it('mergeAllyContexts with isRefresh lets a refreshed null JWT replace the stale one', () => {
    const stale = makeFakeJwt(Math.floor(Date.now() / 1000) - 10);
    const merged = mergeAllyContexts(baseCtx(stale), baseCtx(null), { isRefresh: true });
    expect(merged.jwt).toBeNull();
    expect(mergeAllyContexts(baseCtx(stale), baseCtx(null)).jwt).toBe(stale);
  });

  it('returns disabled on Ally HTTP 403', async () => {
    const jwt = makeFakeJwt(Math.floor(Date.now() / 1000) + 3600);
    const mockFetch = vi.fn().mockResolvedValue(new Response('Forbidden', { status: 403 }));
    const res = await requestAllyTaggedPdfUrl({
      ctx: baseCtx(jwt),
      contentHash: 'h',
      originalBytes: 10,
      refreshCourseContext: async () => baseCtx(jwt),
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(res).toMatchObject({ ok: false, status: 'disabled' });
    expect(String(mockFetch.mock.calls[0][0])).toBe(
      'https://prod-us-east-1.ally.ac/api/v1/312/formats/58931/h/Pdf?acceptTOU=true&asAttachment=true'
    );
  });

  it('sends the refreshed JWT in Authorization after a 401', async () => {
    const oldJwt = makeFakeJwt(Math.floor(Date.now() / 1000) + 3600);
    const newJwt = makeFakeJwt(Math.floor(Date.now() / 1000) + 7200);
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ url: 'https://x.s3.amazonaws.com/a.pdf' }), { status: 200 }));
    const res = await requestAllyTaggedPdfUrl({
      ctx: baseCtx(oldJwt),
      contentHash: 'h',
      originalBytes: 10,
      refreshCourseContext: async () => baseCtx(newJwt),
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(res).toEqual({ ok: true, pdfDownloadUrl: 'https://x.s3.amazonaws.com/a.pdf' });
    const auth = (call: unknown[]) => ((call[1] as RequestInit).headers as Record<string, string>).Authorization;
    expect(auth(mockFetch.mock.calls[0])).toBe(`Bearer ${oldJwt}`);
    expect(auth(mockFetch.mock.calls[1])).toBe(`Bearer ${newJwt}`);
  });

  it('diagnoses a refresh that returns the same rejected JWT or no JWT', async () => {
    const jwt = makeFakeJwt(Math.floor(Date.now() / 1000) + 3600);
    const sameFetch = vi.fn().mockResolvedValue(new Response('', { status: 401 }));
    const same = await requestAllyTaggedPdfUrl({
      ctx: baseCtx(jwt),
      contentHash: 'h',
      originalBytes: 10,
      refreshCourseContext: async () => baseCtx(jwt),
      fetchImpl: sameFetch as unknown as typeof fetch,
    });
    expect(same).toMatchObject({ ok: false, status: 'pending_retry' });
    if (!same.ok) expect(same.reason).toMatch(/refresh failed/i);
    expect(sameFetch).toHaveBeenCalledTimes(1);

    const expired = makeFakeJwt(Math.floor(Date.now() / 1000) - 60);
    const noFetch = vi.fn();
    const stale = await requestAllyTaggedPdfUrl({
      ctx: baseCtx(expired),
      contentHash: 'h',
      originalBytes: 10,
      refreshCourseContext: async () => baseCtx(expired),
      fetchImpl: noFetch as unknown as typeof fetch,
    });
    expect(stale).toMatchObject({ ok: false, status: 'pending_retry' });
    if (!stale.ok) expect(stale.reason).toMatch(/refresh failed/i);
    expect(noFetch).not.toHaveBeenCalled();
  });

  it('keeps polling on an empty-body 202 and times out a hung poll request', async () => {
    vi.useFakeTimers();
    try {
      const jwt = makeFakeJwt(Math.floor(Date.now() / 1000) + 3600);
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 202 }))
        .mockImplementationOnce(
          (_url: string, init?: RequestInit) =>
            new Promise((_, reject) => {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            })
        )
        .mockResolvedValueOnce(new Response(JSON.stringify({ url: 'https://x.s3.amazonaws.com/b.pdf' }), { status: 200 }));
      const pending = requestAllyTaggedPdfUrl({
        ctx: baseCtx(jwt),
        contentHash: 'h',
        originalBytes: 10,
        refreshCourseContext: async () => baseCtx(jwt),
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
      await vi.advanceTimersByTimeAsync(2_000); // 202 poll delay
      await vi.advanceTimersByTimeAsync(31_000); // per-request timeout on the hung poll
      const res = await pending;
      expect(res).toEqual({ ok: true, pdfDownloadUrl: 'https://x.s3.amazonaws.com/b.pdf' });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
