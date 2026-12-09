import { describe, expect, it } from 'vitest';
import {
  clampRelativePath,
  resolveFilenameFromResponse,
  splitFilenameExt,
} from '../../src/core/filenameResolver';
import { validateHeaderBytes } from '../../src/core/magicByteValidator';

describe('filenameResolver & magicByteValidator', () => {
  it('resolves RFC 5987, S3 response-content-disposition (%20, +, %26), and trims trailing space before ext', () => {
    expect(
      resolveFilenameFromResponse({
        contentDispositionHeader: `attachment; filename*=UTF-8''BASC0047%20Lecture%205%20.pptx`,
        finalUrl: 'https://bucket.s3.eu-west-2.amazonaws.com/abc',
      })
    ).toBe('BASC0047 Lecture 5.pptx');

    const s3Url =
      'https://ucl.s3.eu-west-2.amazonaws.com/obj123?response-content-disposition=' +
      encodeURIComponent('inline; filename="C++ & Stats Notes .pdf"');
    expect(resolveFilenameFromResponse({ finalUrl: s3Url })).toBe('C++ & Stats Notes.pdf');

    expect(splitFilenameExt('Week3_homework_blank.Rmd')).toEqual({
      stem: 'Week3_homework_blank',
      ext: '.Rmd',
    });
    expect(splitFilenameExt('Lecture 9_CW1.2 Atypical Lang Dev .pptx')).toEqual({
      stem: 'Lecture 9_CW1.2 Atypical Lang Dev',
      ext: '.pptx',
    });
  });

  it('clamps Windows MAX_PATH strictly <= 130 chars while preserving extension and collision suffix', () => {
    const longPath =
      '01_BASC0047_Machine_Reasoning_and_Expert_Systems/02_Lectures/Week_04_Modal_and_Deontic_Logics_Very_Long_Subtitle/Understanding_Child_Language_Acquisition_Extremely_Long_Filename_That_Exceeds_Windows_Limit_rid9314794.pdf';
    const clamped = clampRelativePath(longPath, 130, 65);
    expect(clamped.length).toBeLessThanOrEqual(130);
    expect(clamped.endsWith('_rid9314794.pdf')).toBe(true);
    for (const seg of clamped.split('/')) {
      expect(seg.length).toBeLessThanOrEqual(65);
    }
  });

  it('validates magic bytes (PDF within 1024B, OOXML/empty ZIP, OLE2, ISO BMFF) and rejects HTML wrappers + login HTML', () => {
    // Valid PDF with leading preamble bytes
    const pdfPreamble = new Uint8Array(64);
    pdfPreamble.set(new TextEncoder().encode('%PDF-1.7\n'), 16);
    expect(validateHeaderBytes('slides.pdf', pdfPreamble).valid).toBe(true);

    // Spoofed PPTX bytes saved as .pdf MUST fail
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    expect(validateHeaderBytes('spoofed.pdf', zipBytes).valid).toBe(false);
    expect(validateHeaderBytes('valid.pptx', zipBytes).valid).toBe(true);

    // Empty ZIP PK\x05\x06 allowed
    expect(validateHeaderBytes('empty.zip', new Uint8Array([0x50, 0x4b, 0x05, 0x06])).valid).toBe(true);

    // OLE2 .xls/.ppt/.doc
    expect(validateHeaderBytes('old.xls', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])).valid).toBe(true);

    // ISO BMFF .mp4
    const mp4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    expect(validateHeaderBytes('lec.mp4', mp4).valid).toBe(true);

    // HTML wrapper disguised as .pdf rejected
    const htmlBytes = new TextEncoder().encode('<!DOCTYPE html><html><body>Login</body></html>');
    expect(validateHeaderBytes('doc.pdf', htmlBytes).valid).toBe(false);

    // 0-byte file rejected
    expect(validateHeaderBytes('empty.csv', new Uint8Array(0)).valid).toBe(false);

    // Login page saved as .html practical sheet MUST be rejected
    const moodleLoginHtml = new TextEncoder().encode(
      '<!DOCTYPE html><html><body id="page-login-index">Sign in</body></html>'
    );
    expect(validateHeaderBytes('Week5_practical_solutions.html', moodleLoginHtml).valid).toBe(false);

    // Legitimate RMarkdown knitted HTML practical sheet passes
    const validPracticalHtml = new TextEncoder().encode(
      '<!DOCTYPE html><html><head><title>Week 5 Practical Solutions</title></head><body><h1>ANOVA</h1></body></html>'
    );
    expect(validateHeaderBytes('Week5_practical_solutions.html', validPracticalHtml).valid).toBe(true);
  });
});
