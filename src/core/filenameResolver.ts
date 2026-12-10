import {
  MAX_LOCAL_RELATIVE_PATH_LENGTH,
  MAX_LOCAL_SEGMENT_LENGTH,
  PRESERVED_DATASET_EXTENSIONS,
  RESERVED_FILENAME_LENGTH,
  SHELL_DANGEROUS_EXTENSIONS,
  WINDOWS_RESERVED_NAMES,
} from '../shared/constants';

/**
 * Truncates to at most `maxUnits` UTF-16 code units without splitting a surrogate pair
 * (lengths stay in UTF-16 units because Windows MAX_PATH counts those).
 */
export function truncateCodePoints(input: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (input.length <= maxUnits) return input;
  let out = input.slice(0, maxUnits);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

/** Decodes `%XX` escapes into raw bytes (other characters taken as their low byte). */
function percentDecodeToBytes(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    if (input[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(input.slice(i + 1, i + 3))) {
      bytes.push(parseInt(input.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(input.charCodeAt(i) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

/** Decodes an RFC 5987 ext-value body for its charset (UTF-8 strict; others via TextDecoder, else latin1). */
function decodeRfc5987Value(charset: string, value: string): string {
  const cs = charset.trim().toLowerCase();
  if (!cs || cs === 'utf-8' || cs === 'utf8') {
    return decodeURIComponent(value);
  }
  const bytes = percentDecodeToBytes(value);
  try {
    return new TextDecoder(cs).decode(bytes);
  } catch {
    // Unknown charset label: ISO-8859-1 (byte value == code point)
    return Array.from(bytes, (b) => String.fromCharCode(b)).join('');
  }
}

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

  // 1. RFC 5987 filename*=<charset>'<optional-lang>'... (UTF-8, ISO-8859-1, ...)
  const starMatch = disposition.match(/filename\*\s*=\s*["']?([A-Za-z0-9!#$%&+^_`{}~.-]*)'[^']*'([^;]+)/i);
  if (starMatch?.[2]) {
    const encoded = starMatch[2].trim().replace(/^["']|["']$/g, '');
    try {
      return cleanRawFilename(decodeRfc5987Value(starMatch[1], encoded));
    } catch {
      return cleanRawFilename(encoded);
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

function isReservedLead(base: string): boolean {
  const firstDot = base.indexOf('.');
  const lead = (firstDot > 0 ? base.slice(0, firstDot) : base).trim();
  return WINDOWS_RESERVED_NAMES.has(lead.toUpperCase());
}

function guardWindowsReservedName(base: string, suffix: string): string {
  const firstDot = base.indexOf('.');
  const lead = (firstDot > 0 ? base.slice(0, firstDot) : base).trim();
  if (WINDOWS_RESERVED_NAMES.has(lead.toUpperCase())) {
    return firstDot > 0 ? `${lead}${suffix}${base.slice(firstDot)}` : `${lead}${suffix}`;
  }
  return base;
}

/** Like `guardWindowsReservedName`, but never returns more than `budget` UTF-16 units or a trailing dot/space. */
function guardReservedWithin(base: string, suffix: string, budget: number): string {
  const guarded = guardWindowsReservedName(base, suffix);
  if (guarded.length <= budget) return guarded;
  // Not enough room for the full suffix: a single '_' after the reserved lead suffices.
  const shortGuarded = truncateCodePoints(guardWindowsReservedName(base, '_'), budget).replace(/[. ]+$/g, '');
  if (shortGuarded && !isReservedLead(shortGuarded)) return shortGuarded;
  const fallback = truncateCodePoints(base, Math.max(0, budget - 1)).replace(/[. ]+$/g, '');
  return `${fallback}_`;
}

const TRAILING_PUNCT_RE = /[._ -]+$/g;
const DANGEROUS_CLSID_TAIL_RE = /\.\{[^.{}]*\}$/;

function trimTail(value: string): string {
  return value.replace(TRAILING_PUNCT_RE, '');
}

/**
 * Chromium's downloads API rejects path components whose trailing extension is shell-integrated
 * (`.lnk`, `.local`, CLSID `{...}`, ...). Replace that final dot with `_` (length-preserving,
 * idempotent): `notes.lnk` -> `notes_lnk`.
 */
function neutralizeDangerousTail(segment: string): string {
  const dot = segment.lastIndexOf('.');
  if (dot < 0) return segment;
  const tail = segment.slice(dot).toLowerCase();
  if (SHELL_DANGEROUS_EXTENSIONS.has(tail) || DANGEROUS_CLSID_TAIL_RE.test(segment)) {
    return `${segment.slice(0, dot)}_${segment.slice(dot + 1)}`;
  }
  return segment;
}

const PRESERVED_SUFFIX_RE = /(_(?:rid\d+|v\d+|Ally\d*))$/i;

/**
 * Fits `stem + ext` into `maxLen` UTF-16 units, shortening only the stem while preserving the
 * extension and any trailing `_ridN` / `_vN` / `_Ally` suffix. Truncates at code-point boundaries.
 */
function fitFileName(stem: string, ext: string, maxLen: number): string {
  const budget = Math.max(1, maxLen);
  if (stem.length + ext.length <= budget) return `${stem}${ext}`;

  const stemBudget = budget - ext.length;
  if (stemBudget < 1) {
    // Pathological: the extension alone does not fit. Keep a truncated whole name.
    const whole = trimTail(truncateCodePoints(`${stem}${ext}`, budget));
    return guardReservedWithin(whole || truncateCodePoints('file', budget), '_file', budget);
  }

  const preservedSuffix = stem.match(PRESERVED_SUFFIX_RE)?.[1] ?? '';
  let newStem: string;
  if (preservedSuffix && stemBudget - preservedSuffix.length >= 1) {
    const coreBudget = stemBudget - preservedSuffix.length;
    const core = trimTail(truncateCodePoints(stem.slice(0, -preservedSuffix.length), coreBudget));
    newStem = `${core || truncateCodePoints('file', coreBudget)}${preservedSuffix}`;
  } else {
    newStem = trimTail(truncateCodePoints(stem, stemBudget)) || truncateCodePoints('file', stemBudget);
  }
  return `${guardReservedWithin(newStem, '_file', stemBudget)}${ext}`;
}

/** Shortens an already-sanitized filename segment to `maxLen` (see `fitFileName`). */
function fitFileSegment(fileSegment: string, maxLen: number): string {
  const { stem, ext } = splitFilenameExt(fileSegment);
  return neutralizeDangerousTail(fitFileName(stem, ext, maxLen));
}

/** Shortens an already-sanitized directory segment to `maxLen` (never longer). */
function trimDirSegment(segment: string, maxLen: number): string {
  if (segment.length <= maxLen) return segment;
  const cut = truncateCodePoints(segment, maxLen);
  const trimmed = trimTail(cut) || cut.replace(/[. ]+$/g, '') || truncateCodePoints('Folder', maxLen);
  return neutralizeDangerousTail(guardReservedWithin(trimmed, '_dir', maxLen));
}

/**
 * Sanitizes a single path segment (folder name or filename) across Windows, macOS, and Linux.
 * Leading dots become `_` (`.Rprofile` -> `_Rprofile`) and shell-integrated trailing extensions
 * are neutralized (`x.lnk` -> `x_lnk`) because Chromium's downloads API rejects both.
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

  // Leading dots are trimmed/rejected by chrome.downloads: `.Rprofile` -> `_Rprofile`
  cleaned = cleaned.replace(/^\.+/, '_');

  // Strip trailing dots/spaces (Windows forbidden)
  if (options.isFile) {
    const { stem, ext } = splitFilenameExt(cleaned);
    const safeStem = guardWindowsReservedName(stem.replace(/[. ]+$/g, '').trim() || 'file', '_file');
    return neutralizeDangerousTail(fitFileName(safeStem, ext, maxLen));
  }

  const safeDir = guardWindowsReservedName(cleaned.replace(/[. ]+$/g, '').trim() || 'Folder', '_dir');
  return trimDirSegment(neutralizeDangerousTail(safeDir), maxLen) || 'Folder';
}

/**
 * Clamps directory segments so that the joined directory path fits `budget`. Depends ONLY on the
 * directory segments (never on the filename), so identical directory input always yields identical
 * output. Deepest segments are shortened first, and the leading `protectedLeading` segments (the
 * course root) are only shortened as a last resort.
 */
function clampDirectorySegments(dirs: string[], budget: number, protectedLeading: number): string[] {
  const segs = [...dirs];
  const total = () => segs.join('/').length;
  if (total() <= budget) return segs;

  const firstTrimmable = Math.min(Math.max(0, protectedLeading), segs.length);
  // Prefer shortening deep nested subfolders (e.g. Lab/Nested_Folder inside a Week folder) down
  // to floor 8 before touching the parent category/week directories, so files inside a nested
  // folder never split a week folder into two sibling directories.
  const firstDeep = Math.min(firstTrimmable + 2, segs.length);
  const ranges: Array<[number, number]> = [
    [firstDeep, 16],
    [firstDeep, 8],
    [firstTrimmable, 16],
    [firstTrimmable, 8],
    [0, 16],
    [firstTrimmable, 4],
    [0, 8],
    [0, 1],
  ];
  for (const [lowestIdx, floor] of ranges) {
    for (let i = segs.length - 1; i >= lowestIdx && total() > budget; i--) {
      if (segs[i].length <= floor) continue;
      const excess = total() - budget;
      segs[i] = trimDirSegment(segs[i], Math.max(floor, segs[i].length - excess));
    }
    if (total() <= budget) return segs;
  }

  // Absolute last resort (dozens of nested folders): drop the deepest folders.
  while (segs.length > 1 && total() > budget) segs.pop();
  if (total() > budget) segs[0] = trimDirSegment(segs[0], Math.max(1, budget));
  return segs;
}

/**
 * Clamps an entire relative path (`dir1/dir2/filename.ext`) to stay strictly within
 * `maxTotalLength` (Windows `MAX_PATH` protection: `<= 130` for local adapters minus rootSubfolder)
 * while ALWAYS preserving the file extension and any trailing collision suffix (`_rid123` / `_v2`).
 *
 * Directory truncation is deterministic per directory: directories are clamped against a fixed
 * budget (`maxTotalLength - 1 - reservedFilenameLength`) regardless of the filename, so sibling
 * files always land in the same folder. The filename then gets whatever room remains
 * (at least `reservedFilenameLength`, at most `maxSegmentLength`).
 *
 * @param protectedLeadingSegments number of leading directory segments (course root) that are only
 *   shortened as a last resort. Defaults to 1.
 */
export function clampRelativePath(
  relativePath: string,
  maxTotalLength = MAX_LOCAL_RELATIVE_PATH_LENGTH,
  maxSegmentLength = MAX_LOCAL_SEGMENT_LENGTH,
  protectedLeadingSegments = 1,
  reservedFilenameLength = RESERVED_FILENAME_LENGTH
): string {
  const rawSegments = relativePath.split('/').filter((s) => s && s !== '.' && s !== '..');
  const totalLimit = Math.max(1, maxTotalLength);
  if (rawSegments.length === 0) return truncateCodePoints('file', totalLimit);

  const fileIdx = rawSegments.length - 1;
  const fileSeg = sanitizePathSegment(rawSegments[fileIdx], { isFile: true, maxLength: maxSegmentLength });
  if (fileIdx === 0) {
    return fitFileSegment(fileSeg, Math.min(maxSegmentLength, totalLimit));
  }

  const dirs = rawSegments
    .slice(0, fileIdx)
    .map((seg) => sanitizePathSegment(seg, { maxLength: maxSegmentLength }));

  const reserve = Math.max(
    1,
    Math.min(reservedFilenameLength, maxSegmentLength, Math.floor((totalLimit - 1) / 2))
  );
  const dirBudget = Math.max(1, totalLimit - 1 - reserve);
  const dirPath = clampDirectorySegments(dirs, dirBudget, protectedLeadingSegments).join('/');
  const fileBudget = Math.max(1, Math.min(maxSegmentLength, totalLimit - dirPath.length - 1));
  return `${dirPath}/${fitFileSegment(fileSeg, fileBudget)}`;
}
