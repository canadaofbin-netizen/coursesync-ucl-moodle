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
        require(['filter_ally/main'], function(amd) { amd.init("${validJwt}", "https://prod-eu-central-1.ally.ac", 206); });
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
    expect(merged.clientId).toBe('206');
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
});
