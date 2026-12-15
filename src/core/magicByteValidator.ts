import {
  isCloudflareChallengeResponse,
  isStrongMoodleErrorPageHtml,
  isStrongMoodleLoginPageHtml,
} from './sessionDetector';

export interface MagicByteValidationResult {
  valid: boolean;
  reason?: string;
}

const ZIP_OOXML_EXTENSIONS = new Set([
  '.pptx',
  '.docx',
  '.xlsx',
  '.zip',
  '.pptm',
  '.docm',
  '.xlsm',
  '.ppsx',
  '.odt',
  '.odp',
  '.ods',
]);

const OLE2_EXTENSIONS = new Set(['.ppt', '.doc', '.xls']);

const ISO_BMFF_EXTENSIONS = new Set(['.mp4', '.m4v', '.m4a', '.mov']);

const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const MARKUP_XML_EXTENSIONS = new Set(['.xhtml', '.xml', '.svg']);

/**
 * Web templates, notebooks, markdown, and source code files that legitimately start with
 * `<!DOCTYPE html>` or `<html>` comments/snippets (only rejected if Moodle actually served a
 * `text/html` login, error, or Cloudflare challenge page).
 */
const TEMPLATE_AND_TEXT_EXTENSIONS = new Set([
  '.ejs',
  '.hbs',
  '.mustache',
  '.jinja',
  '.jinja2',
  '.njk',
  '.twig',
  '.erb',
  '.php',
  '.vue',
  '.svelte',
  '.astro',
  '.jsx',
  '.tsx',
  '.md',
  '.markdown',
  '.rmd',
  '.qmd',
  '.txt',
  '.py',
  '.js',
  '.ts',
  '.sh',
  '.css',
]);

/**
 * Source/marker files that are legitimately 0 bytes in academic codebases (e.g. Python `__init__.py`,
 * `py.typed`, `.gitkeep`). Data tables (`.csv`) and binary containers (`.pdf`, `.zip`) remain rejected at 0 bytes.
 */
const ZERO_BYTE_ALLOWED_BASENAMES = new Set([
  '__init__.py',
  'py.typed',
  '.gitkeep',
  '.keep',
  '.nojekyll',
  '.gitignore',
]);

const ZERO_BYTE_ALLOWED_EXTENSIONS = new Set([
  '.py',
  '.txt',
  '.md',
  '.sh',
  '.js',
  '.ts',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.java',
  '.r',
  '.sql',
  '.css',
]);

/** True when a 0-byte file of this name is a valid empty source/marker file. */
export function isZeroByteAllowedFilename(filename: string): boolean {
  const base = filename.replace(/^.*[\\/]/, '').trim().toLowerCase();
  if (!base) return false;
  if (ZERO_BYTE_ALLOWED_BASENAMES.has(base)) return true;
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot) : '';
  return Boolean(ext && ZERO_BYTE_ALLOWED_EXTENSIONS.has(ext));
}

function startsWithBytes(buf: Uint8Array, sig: number[]): boolean {
  if (buf.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[i] !== sig[i]) return false;
  }
  return true;
}

function indexOfAscii(buf: Uint8Array, needle: string, maxOffset = 1024): number {
  const limit = Math.min(buf.length, maxOffset);
  const target = Array.from(needle, (c) => c.charCodeAt(0));
  for (let i = 0; i <= limit - target.length; i++) {
    let matched = true;
    for (let j = 0; j < target.length; j++) {
      if (buf[i + j] !== target[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function looksLikeHtmlWrapper(header: Uint8Array): boolean {
  const text = new TextDecoder('utf-8', { fatal: false })
    .decode(header.subarray(0, Math.min(header.length, 512)))
    .trimStart()
    .toLowerCase();
  return (
    text.startsWith('<!doctype html') ||
    text.startsWith('<html') ||
    (text.startsWith('<!--') && text.includes('<html'))
  );
}

/** Top-level box types a valid MP4/QuickTime file may start with (QuickTime allows non-ftyp first boxes). */
const ISO_BMFF_LEADING_BOX_TYPES = new Set([
  'ftyp',
  'styp',
  'moov',
  'mdat',
  'wide',
  'free',
  'skip',
  'pnot',
  'uuid',
]);

/**
 * Validates file integrity strictly from the buffered header BEFORE opening any destination write
 * stream (protecting existing files on disk/Drive from HTML login/error wrappers).
 */
export function validateHeaderBytes(
  filename: string,
  header: Uint8Array,
  httpStatus = 200,
  headers: Headers | null = null
): MagicByteValidationResult {
  const contentType = (headers?.get('content-type') || '').toLowerCase();

  if (!header || header.length === 0) {
    if (
      httpStatus === 200 &&
      !contentType.includes('text/html') &&
      isZeroByteAllowedFilename(filename)
    ) {
      return { valid: true };
    }
    return { valid: false, reason: 'Empty 0-byte payload rejected' };
  }

  const dot = filename.lastIndexOf('.');
  const ext = dot > 0 ? filename.slice(dot).toLowerCase() : '';

  // For HTML downloads, inspect the buffered header (up to 16 KiB) strictly for real Moodle login/error shells or Cloudflare challenges
  if (HTML_EXTENSIONS.has(ext)) {
    const sampleText = new TextDecoder('utf-8', { fatal: false }).decode(header);
    if (isCloudflareChallengeResponse(httpStatus, headers, sampleText)) {
      return { valid: false, reason: 'HTML download contains Cloudflare verification challenge' };
    }
    if (isStrongMoodleLoginPageHtml(sampleText) || isStrongMoodleErrorPageHtml(sampleText)) {
      return { valid: false, reason: 'HTML download contains Moodle login/error/restricted page' };
    }
    return { valid: true };
  }

  // For XML/SVG/XHTML files, reject if server actually sent text/html or a Moodle login/Cloudflare wrapper
  if (MARKUP_XML_EXTENSIONS.has(ext)) {
    const sampleText = new TextDecoder('utf-8', { fatal: false }).decode(header);
    if (
      contentType.includes('text/html') ||
      isCloudflareChallengeResponse(httpStatus, headers, sampleText) ||
      isStrongMoodleLoginPageHtml(sampleText) ||
      looksLikeHtmlWrapper(header)
    ) {
      return { valid: false, reason: `Received HTML/login wrapper instead of ${ext} file` };
    }
    return { valid: true };
  }

  // For web templates & markdown/code files that may legitimately start with `<!DOCTYPE html>`,
  // only reject if the response is a Moodle login/error page or Cloudflare challenge
  if (TEMPLATE_AND_TEXT_EXTENSIONS.has(ext)) {
    const sampleText = new TextDecoder('utf-8', { fatal: false }).decode(header);
    if (isCloudflareChallengeResponse(httpStatus, headers, sampleText)) {
      return { valid: false, reason: `Received Cloudflare challenge instead of ${ext} file` };
    }
    if (isStrongMoodleLoginPageHtml(sampleText) || isStrongMoodleErrorPageHtml(sampleText)) {
      return { valid: false, reason: `Received Moodle login/error page instead of ${ext} file` };
    }
    if (contentType.includes('text/html') && looksLikeHtmlWrapper(header)) {
      return { valid: false, reason: `Received text/html wrapper instead of ${ext} file` };
    }
    return { valid: true };
  }

  // Reject HTML wrappers disguised under non-HTML binary/data extensions
  if (looksLikeHtmlWrapper(header)) {
    return { valid: false, reason: `Received HTML wrapper instead of ${ext || 'binary'} file` };
  }

  // PDF: ISO 32000 allows `%PDF-` anywhere in first 1024 bytes
  if (ext === '.pdf') {
    if (indexOfAscii(header, '%PDF-', 1024) === -1) {
      return { valid: false, reason: 'Invalid PDF header (missing %PDF- signature in first 1024 bytes)' };
    }
    return { valid: true };
  }

  // OOXML / ODF / ZIP: PK\x03\x04, empty ZIP PK\x05\x06, or OLE2 (\xd0\xcf\x11\xe0 for password-protected Office docs)
  if (ZIP_OOXML_EXTENSIONS.has(ext)) {
    const isZipOrEncryptedOffice =
      startsWithBytes(header, [0x50, 0x4b, 0x03, 0x04]) ||
      startsWithBytes(header, [0x50, 0x4b, 0x05, 0x06]) ||
      startsWithBytes(header, [0xd0, 0xcf, 0x11, 0xe0]);
    if (!isZipOrEncryptedOffice) {
      return { valid: false, reason: `Invalid ZIP/OOXML magic bytes for ${ext}` };
    }
    return { valid: true };
  }

  // Legacy Office OLE2: \xd0\xcf\x11\xe0 (also allow ZIP for modern renamed .doc/.xls or RTF {\rtf for .doc)
  if (OLE2_EXTENSIONS.has(ext)) {
    const isValidLegacy =
      startsWithBytes(header, [0xd0, 0xcf, 0x11, 0xe0]) ||
      startsWithBytes(header, [0x50, 0x4b, 0x03, 0x04]) ||
      (ext === '.doc' && startsWithBytes(header, [0x7b, 0x5c, 0x72, 0x74, 0x66]));
    if (!isValidLegacy) {
      return { valid: false, reason: `Invalid OLE2 magic bytes for ${ext}` };
    }
    return { valid: true };
  }

  // ISO BMFF video/audio: valid 4-byte box type at offset 4
  if (ISO_BMFF_EXTENSIONS.has(ext)) {
    if (header.length < 8) {
      return { valid: false, reason: `Truncated media header for ${ext}` };
    }
    const boxType = String.fromCharCode(header[4], header[5], header[6], header[7]);
    if (!ISO_BMFF_LEADING_BOX_TYPES.has(boxType)) {
      return { valid: false, reason: `Invalid ISO BMFF box signature "${boxType}" for ${ext}` };
    }
    return { valid: true };
  }

  return { valid: true };
}
