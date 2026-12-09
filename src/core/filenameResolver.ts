import {
  MAX_LOCAL_RELATIVE_PATH_LENGTH,
  MAX_LOCAL_SEGMENT_LENGTH,
  PRESERVED_DATASET_EXTENSIONS,
  WINDOWS_RESERVED_NAMES,
} from '../shared/constants';

/**
 * Decodes RFC 2047 MIME encoded-word (`=?UTF-8?B?...?=` / `=?UTF-8?Q?...?=`) if present.
 */
function decodeMimeWord(input: string): string {
  return input.replace(/=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi, (_match, _charset, enc: string, text: string) => {
    try {
      if (enc.toUpperCase() === 'B') {
        const bin = atob(text);
        const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        return new TextDecoder('utf-8').decode(bytes);
      }
      const qBytes: number[] = [];
      for (let i = 0; i < text.length; i++) {
        if (text[i] === '_') {
          qBytes.push(0x20);
        } else if (text[i] === '=' && i + 2 < text.length) {
          qBytes.push(parseInt(text.slice(i + 1, i + 3), 16));
          i += 2;
        } else {
          qBytes.push(text.charCodeAt(i));
        }
      }
      return new TextDecoder('utf-8').decode(new Uint8Array(qBytes));
    } catch {
      return text;
    }
  });
}

/**
 * Parses a Content-Disposition value with RFC 5987 `filename*=` priority,
 * then MIME encoded-word, then quoted/unquoted `filename=`.
 */
export function parseContentDispositionFilename(disposition: string | null | undefined): string | null {
  if (!disposition) return null;

  // 1. RFC 5987 filename*=UTF-8'<optional-lang>'...
  const starMatch = disposition.match(/filename\*\s*=\s*(?:UTF-8|utf-8)?'[^']*'([^;]+)/i);
  if (starMatch?.[1]) {
    try {
      return cleanRawFilename(decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, '')));
    } catch {
      return cleanRawFilename(starMatch[1].trim());
    }
  }

  // 2. Quoted filename="..."
  const quotedMatch = disposition.match(/filename\s*=\s*"([^"]+)"/i);
  if (quotedMatch?.[1]) {
    let val = quotedMatch[1];
    try {
      if (/%[0-9A-Fa-f]{2}/.test(val)) val = decodeURIComponent(val);
    } catch {
      // Keep literal if invalid percent sequence
    }
    return cleanRawFilename(decodeMimeWord(val));
  }

  // 3. Unquoted filename=...
  const bareMatch = disposition.match(/filename\s*=\s*([^;\s]+)/i);
  if (bareMatch?.[1]) {
    let val = bareMatch[1].replace(/^["']|["']$/g, '');
    try {
      if (/%[0-9A-Fa-f]{2}/.test(val)) val = decodeURIComponent(val);
    } catch {
      // Ignore
    }
    return cleanRawFilename(decodeMimeWord(val));
  }

  return null;
}

const VALID_EXT_RE = /^\.[A-Za-z0-9]{1,10}$/;

/**
 * Splits a filename strictly at `lastIndexOf('.')` when the trailing part is a genuine
 * short extension (1-10 alphanumeric chars), trimming trailing spaces before the extension
 * (e.g., `"BASC0047 Lecture 5 .pptx"` -> stem `"BASC0047 Lecture 5"`, ext `".pptx"`).
 * Prevents titles like `"Dr. Smith Lecture Notes"` from turning 70 chars into a fake extension.
 */
export function splitFilenameExt(filename: string): { stem: string; ext: string } {
  const trimmed = filename.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) {
    return { stem: trimmed, ext: '' };
  }
  const rawExt = trimmed.slice(dot).trim();
  if (!VALID_EXT_RE.test(rawExt)) {
    return { stem: trimmed, ext: '' };
  }
  const stem = trimmed.slice(0, dot).trimEnd();
  // Preserve original casing for code/dataset extensions; normalize common doc/media extensions safely
  const ext = PRESERVED_DATASET_EXTENSIONS.has(rawExt.toLowerCase()) ? rawExt : rawExt;
  return { stem, ext };
}

export function cleanRawFilename(raw: string): string {
  const stripped = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/^.*[\\/]/, '')
    .trim();
  const { stem, ext } = splitFilenameExt(stripped);
  if (!ext) return stem;
  return `${stem}${ext}`;
}

/**
 * Resolves the authoritative real filename from a fetch response using priority:
 * 1. HTTP `Content-Disposition` response header (RFC 5987 -> MIME -> quoted)
 * 2. S3 `new URL(finalUrl).searchParams.get('response-content-disposition')` (safe for %20, +, %26)
 * 3. Final URL pathname basename (`decodeURIComponent`)
 */
export function resolveFilenameFromResponse(opts: {
  contentDispositionHeader?: string | null;
  finalUrl: string;
  fallbackName?: string;
}): string | null {
  // 1. Response header
  const fromHeader = parseContentDispositionFilename(opts.contentDispositionHeader);
  if (fromHeader && !fromHeader.toLowerCase().endsWith('.php')) {
    return fromHeader;
  }

  // 2. S3 query parameter `response-content-disposition` via URLSearchParams
  try {
    const parsed = new URL(opts.finalUrl);
    const rcd = parsed.searchParams.get('response-content-disposition');
    const fromS3Param = parseContentDispositionFilename(rcd);
    if (fromS3Param && !fromS3Param.toLowerCase().endsWith('.php')) {
      return fromS3Param;
    }

    // 3. Path basename fallback
    const lastSeg = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
    if (lastSeg) {
      let decoded = lastSeg;
      try {
        decoded = decodeURIComponent(lastSeg);
      } catch {
        // Ignore invalid percent encoding
      }
      if (decoded.includes('.') && !decoded.toLowerCase().endsWith('.php')) {
        return cleanRawFilename(decoded);
      }
    }
  } catch {
    // Ignore malformed URL
  }

  return opts.fallbackName ? cleanRawFilename(opts.fallbackName) : null;
}

/**
 * Extracts AWS S3 object key from a presigned S3 URL (used for Moodle `tool_objectfs`
 * SHA-1 contenthash revision tracking).
 */
export function extractS3ObjectKey(finalUrl: string): string | null {
  try {
    const u = new URL(finalUrl);
    if (!/amazonaws\.com$/i.test(u.hostname)) return null;
    const key = u.pathname.replace(/^\/+/, '');
    return key || null;
  } catch {
    return null;
  }
}

function guardWindowsReservedName(base: string, suffix: string): string {
  const firstDot = base.indexOf('.');
  const lead = (firstDot > 0 ? base.slice(0, firstDot) : base).trim();
  if (WINDOWS_RESERVED_NAMES.has(lead.toUpperCase())) {
    return firstDot > 0 ? `${lead}${suffix}${base.slice(firstDot)}` : `${lead}${suffix}`;
  }
  return base;
}

/**
 * Sanitizes a single path segment (folder name or filename) across Windows, macOS, and Linux.
 */
export function sanitizePathSegment(
  segment: string,
  options: { isFile?: boolean; maxLength?: number; strictUnderscore?: boolean } = {}
): string {
  const maxLen = options.maxLength ?? MAX_LOCAL_SEGMENT_LENGTH;
  let cleaned = segment
    .normalize('NFC')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"/\\|?*]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();

  if (options.strictUnderscore) {
    const { stem, ext } = options.isFile ? splitFilenameExt(cleaned) : { stem: cleaned, ext: '' };
    const normStem = stem
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/_{2,}/g, '_')
      .replace(/-{2,}/g, '-')
      .replace(/^[._-]+|[._-]+$/g, '');
    cleaned = ext ? `${normStem || 'file'}${ext}` : normStem || 'folder';
  }

  // Strip trailing dots/spaces (Windows forbidden)
  if (options.isFile) {
    const { stem, ext } = splitFilenameExt(cleaned);
    let safeStem = guardWindowsReservedName(stem.replace(/[. ]+$/g, '').trim() || 'file', '_file');
    const maxStemLen = Math.max(8, maxLen - ext.length);
    if (safeStem.length > maxStemLen) {
      const suffixMatch = safeStem.match(/(_(?:rid\d+|v\d+|Ally))$/i);
      const preservedSuffix = suffixMatch?.[1] ?? '';
      if (preservedSuffix && maxStemLen > preservedSuffix.length + 4) {
        const core = safeStem
          .slice(0, -preservedSuffix.length)
          .slice(0, maxStemLen - preservedSuffix.length)
          .replace(/[._ -]+$/g, '');
        safeStem = `${core || 'file'}${preservedSuffix}`;
      } else {
        safeStem = safeStem.slice(0, maxStemLen).replace(/[._ -]+$/g, '');
      }
      safeStem = guardWindowsReservedName(safeStem || 'file', '_file');
    }
    return `${safeStem}${ext}`;
  } else {
    let safeDir = guardWindowsReservedName(cleaned.replace(/[. ]+$/g, '').trim() || 'Folder', '_dir');
    if (safeDir.length > maxLen) {
      safeDir = safeDir.slice(0, maxLen).replace(/[._ -]+$/g, '');
      safeDir = guardWindowsReservedName(safeDir || 'Folder', '_dir');
    }
    return safeDir || 'Folder';
  }
}

/**
 * Clamps an entire relative path (`dir1/dir2/filename.ext`) to stay strictly within
 * `maxTotalLength` (Windows `MAX_PATH` protection: `<= 130` for local adapters minus rootSubfolder)
 * while ALWAYS preserving the file extension and any trailing collision suffix (`_rid123` / `_v2`).
 */
export function clampRelativePath(
  relativePath: string,
  maxTotalLength = MAX_LOCAL_RELATIVE_PATH_LENGTH,
  maxSegmentLength = MAX_LOCAL_SEGMENT_LENGTH
): string {
  const rawSegments = relativePath.split('/').filter((s) => s && s !== '.' && s !== '..');
  if (rawSegments.length === 0) return 'file';

  const fileIdx = rawSegments.length - 1;
  const segments = rawSegments.map((seg, idx) =>
    sanitizePathSegment(seg, { isFile: idx === fileIdx, maxLength: maxSegmentLength })
  );

  let joined = segments.join('/');
  if (joined.length <= maxTotalLength) return joined;

  // Step 1: Trim directory segments proportionally first (keep >= 16 chars each)
  let excess = joined.length - maxTotalLength;
  for (let i = 0; i < fileIdx && excess > 0; i++) {
    const seg = segments[i];
    if (seg.length > 18) {
      const cut = Math.min(excess, seg.length - 18);
      segments[i] = seg.slice(0, seg.length - cut).replace(/[._ -]+$/g, '') || seg.slice(0, 12);
      excess = segments.join('/').length - maxTotalLength;
    }
  }

  // Step 2: If still too long, shorten filename stem while preserving collision suffix + extension
  joined = segments.join('/');
  if (joined.length > maxTotalLength) {
    const fileSeg = segments[fileIdx];
    const { stem, ext } = splitFilenameExt(fileSeg);
    const suffixMatch = stem.match(/(_(?:rid\d+|v\d+|Ally))$/i);
    const preservedSuffix = suffixMatch?.[1] ?? '';
    const coreStem = preservedSuffix ? stem.slice(0, -preservedSuffix.length) : stem;
    const dirPrefixLen = fileIdx > 0 ? segments.slice(0, fileIdx).join('/').length + 1 : 0;
    const availForCore = Math.max(8, maxTotalLength - dirPrefixLen - ext.length - preservedSuffix.length);
    const trimmedCore = guardWindowsReservedName(
      coreStem.slice(0, availForCore).replace(/[._ -]+$/g, '') || 'file',
      '_file'
    );
    segments[fileIdx] = `${trimmedCore}${preservedSuffix}${ext}`;
  }

  return segments.join('/');
}
