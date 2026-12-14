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
 * (e.g., `"MODU0001 Lecture 5 .pptx"` -> stem `"MODU0001 Lecture 5"`, ext `".pptx"`).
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

/** Shortens an already-sanitized directory/file stem to `maxLen` at a word boundary when reasonable. */
const WORD_BOUNDARY_CHARS = /[\s_\-.,;:&+]/;
const TRAILING_SEPARATORS_RE = /[\s_\-.,;:&+(\[]+$/;

/**
 * Cuts `segment` to at most `maxLen` at a word boundary (`Week 1 Homework Blank` rather than
 * `Week 1 Homework Blan`) when that keeps at least half of the budget, and drops trailing separators.
 */
function cutAtWordBoundary(segment: string, maxLen: number): string {
  let cut = truncateCodePoints(segment, maxLen);
  const next = segment.charAt(cut.length);
  if (next && !WORD_BOUNDARY_CHARS.test(next)) {
    for (let i = cut.length - 1; i > 0; i--) {
      if (!WORD_BOUNDARY_CHARS.test(cut.charAt(i))) continue;
      const head = cut.slice(0, i).replace(TRAILING_SEPARATORS_RE, '');
      if (head.length >= Math.ceil(maxLen / 2)) cut = head;
      break;
    }
  }
  return cut.replace(TRAILING_SEPARATORS_RE, '') || cut;
}

/**
 * Fits `stem + ext` into `maxLen` UTF-16 units, shortening only the stem at a word boundary when
 * reasonable while preserving the extension and any trailing `_ridN` / `_vN` / `_Ally` suffix.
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
    const rawCore = stem.slice(0, -preservedSuffix.length);
    const core = trimTail(cutAtWordBoundary(rawCore, coreBudget));
    newStem = `${core || truncateCodePoints('file', coreBudget)}${preservedSuffix}`;
  } else {
    newStem = trimTail(cutAtWordBoundary(stem, stemBudget)) || truncateCodePoints('file', stemBudget);
  }
  return `${guardReservedWithin(newStem, '_file', stemBudget)}${ext}`;
}

/** Shortens an already-sanitized filename segment to `maxLen` (see `fitFileName`). */
function fitFileSegment(fileSegment: string, maxLen: number): string {
  const { stem, ext } = splitFilenameExt(fileSegment);
  return neutralizeDangerousTail(fitFileName(stem, ext, maxLen));
}

function trimDirSegment(segment: string, maxLen: number): string {
  if (segment.length <= maxLen) return segment;
  const cut = cutAtWordBoundary(segment, maxLen);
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

/** Room the course root always leaves for the folders below it (two 8-char folders + separators). */
const ROOT_TAIL_RESERVE = 18;
/** Room every folder level leaves for one more nested folder (8 chars + `/`). */
const LEVEL_TAIL_RESERVE = 9;
/** A folder level is kept only when at least this many characters fit. */
const MIN_LEVEL_SEGMENT = 4;
/** Shortest folder name that still keeps the nested-folder reserve below it. */
const MIN_RESERVED_LEVEL_SEGMENT = 8;

/** Shortens `segs` (deepest first, floors 16 -> 8 -> 4 -> 1) until the joined path fits `budget`. */
function trimSegmentsDeepestFirst(input: string[], budget: number): string[] {
  const segs = [...input];
  const total = () => segs.join('/').length;
  for (const floor of [16, 8, 4, 1]) {
    for (let i = segs.length - 1; i >= 0 && total() > budget; i--) {
      if (segs[i].length <= floor) continue;
      segs[i] = trimDirSegment(segs[i], Math.max(floor, segs[i].length - (total() - budget)));
    }
    if (total() <= budget) break;
  }
  return segs;
}

/**
 * Like `trimDirSegment`, but a `Label - Topic` folder whose topic would be cut to a stub
 * (`Week 01 - F`) is cut back to its label (`Week 01`).
 */
function trimLabelledDirSegment(segment: string, maxLen: number): string {
  const cut = trimDirSegment(segment, maxLen);
  if (cut === segment) return cut;
  const sep = cut.lastIndexOf(' - ');
  if (sep > 0 && cut.length - (sep + 3) < 6) return trimDirSegment(cut.slice(0, sep), maxLen);
  return cut;
}

/** Budget of the course root (protected leading segments) inside a directory budget. */
function rootBudgetOf(dirBudget: number): number {
  return Math.max(1, dirBudget - Math.min(ROOT_TAIL_RESERVE, Math.floor(dirBudget / 2)));
}

/** Directory budget used by `clampRelativePath` for a given total limit. */
function directoryBudgetOf(maxTotalLength: number, maxSegmentLength: number, reservedFilenameLength: number): number {
  const totalLimit = Math.max(1, maxTotalLength);
  const reserve = Math.max(1, Math.min(reservedFilenameLength, maxSegmentLength, Math.floor((totalLimit - 1) / 2)));
  return Math.max(1, totalLimit - 1 - reserve);
}

/**
 * Clamps directory segments so that the joined directory path fits `budget`. Depends ONLY on the
 * directory segments (never on the filename), and every folder's clamped value depends only on the
 * folders ABOVE it plus the fixed budget, never on how deep the file sits:
 * - The leading `protectedLeading` segments (course root) are clamped against their own fixed budget
 *   using nothing but their own text, so every file of a course shares one identical root.
 * - Each deeper level is kept as-is when it fits; a folder that does not fit is shortened (leaving a fixed
 *   reserve for one nested folder) and when there is no room left the deepest folders are dropped rather
 *   than shortening the folders above them. A week folder is therefore identical for files directly
 *   inside it and for files in nested folders below it.
 */
function clampDirectorySegments(dirs: string[], budget: number, protectedLeading: number): string[] {
  const p = Math.min(Math.max(0, protectedLeading), dirs.length);
  let segs = p > 0 ? trimSegmentsDeepestFirst(dirs.slice(0, p), rootBudgetOf(budget)) : [];
  while (segs.length > 1 && segs.join('/').length > budget) segs.pop();
  if (segs.length === 1 && segs[0].length > budget) segs = [trimDirSegment(segs[0], Math.max(1, budget))];

  for (let i = p; i < dirs.length; i++) {
    const used = segs.join('/').length + (segs.length > 0 ? 1 : 0);
    const room = budget - used;
    // Every level leaves a fixed reserve for one nested folder, so Moodle subfolders below it are shortened
    // (down to a small floor) instead of dropped. The reserve is fixed, so the value never depends on depth.
    const withReserve = room - LEVEL_TAIL_RESERVE;
    if (dirs[i].length <= withReserve) {
      segs.push(dirs[i]);
      continue;
    }
    let allowed: number;
    if (withReserve >= MIN_RESERVED_LEVEL_SEGMENT) allowed = withReserve;
    // Nearly out of room: take at most half of what is left so a folder below can still get a few chars
    else if (room >= MIN_LEVEL_SEGMENT) allowed = Math.min(room, Math.max(MIN_LEVEL_SEGMENT, Math.floor(room / 2)));
    else break; // Absolute last resort: no character left for this folder, deeper folders are dropped
    segs.push(trimLabelledDirSegment(dirs[i], allowed));
  }
  if (segs.length === 0 && dirs.length > 0) segs = [trimDirSegment(dirs[0], Math.max(1, budget))];
  return segs;
}

/**
 * The course root exactly as `clampRelativePath` will emit it for every file of that course under the
 * given limits (callers use it for INDEX.md so the index lands in the same folder as the files).
 */
export function clampCourseRootFolder(
  rootFolder: string,
  maxTotalLength = MAX_LOCAL_RELATIVE_PATH_LENGTH,
  maxSegmentLength = MAX_LOCAL_SEGMENT_LENGTH,
  reservedFilenameLength = RESERVED_FILENAME_LENGTH
): string {
  const segs = rootFolder
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..')
    .map((seg) => sanitizePathSegment(seg, { maxLength: maxSegmentLength }));
  if (segs.length === 0) return rootFolder;
  const budget = directoryBudgetOf(maxTotalLength, maxSegmentLength, reservedFilenameLength);
  return clampDirectorySegments(segs, budget, segs.length).join('/');
}

/**
 * Appends a disambiguation suffix (` (${suffix})`) to the leaf segment of a course root folder,
 * trimming ONLY the leaf's prefix when needed so the suffix is NEVER chopped off by
 * `clampCourseRootFolder` (even when the original course root is already at its 60-char cap).
 */
export function appendCourseRootSuffix(
  rootFolder: string,
  suffix: string,
  maxTotalLength = MAX_LOCAL_RELATIVE_PATH_LENGTH,
  maxSegmentLength = MAX_LOCAL_SEGMENT_LENGTH,
  reservedFilenameLength = RESERVED_FILENAME_LENGTH
): string {
  const clampedBase = clampCourseRootFolder(
    rootFolder,
    maxTotalLength,
    maxSegmentLength,
    reservedFilenameLength
  );
  const segs = clampedBase.split('/').filter(Boolean);
  if (segs.length === 0) return clampedBase;

  const dirBudget = directoryBudgetOf(maxTotalLength, maxSegmentLength, reservedFilenameLength);
  const rootBudget = rootBudgetOf(dirBudget);
  const parentSegs = segs.slice(0, -1);
  const leaf = segs[segs.length - 1];
  const parentLen = parentSegs.length > 0 ? parentSegs.join('/').length + 1 : 0;
  const leafBudget = Math.min(maxSegmentLength, Math.max(1, rootBudget - parentLen));

  const cleanSuffix = sanitizePathSegment(suffix, { maxLength: Math.max(4, Math.min(24, leafBudget - 4)) });
  const tag = ` (${cleanSuffix})`;
  if (tag.length >= leafBudget) {
    const fallbackLeaf = sanitizePathSegment(cleanSuffix, { maxLength: leafBudget });
    return clampCourseRootFolder(
      [...parentSegs, fallbackLeaf].join('/'),
      maxTotalLength,
      maxSegmentLength,
      reservedFilenameLength
    );
  }

  const coreBudget = Math.max(1, leafBudget - tag.length);
  const core = leaf.length <= coreBudget ? leaf : trimDirSegment(leaf, coreBudget);
  const nextLeaf = sanitizePathSegment(`${core}${tag}`, { maxLength: leafBudget });
  return clampCourseRootFolder(
    [...parentSegs, nextLeaf].join('/'),
    maxTotalLength,
    maxSegmentLength,
    reservedFilenameLength
  );
}

/**
 * Clamps an entire relative path (`dir1/dir2/filename.ext`) to stay strictly within
 * `maxTotalLength` (Windows `MAX_PATH` protection: `<= 160` for local adapters minus rootSubfolder)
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

  const dirBudget = directoryBudgetOf(totalLimit, maxSegmentLength, reservedFilenameLength);
  const dirPath = clampDirectorySegments(dirs, dirBudget, protectedLeadingSegments).join('/');
  const fileBudget = Math.max(1, Math.min(maxSegmentLength, totalLimit - dirPath.length - 1));
  return `${dirPath}/${fitFileSegment(fileSeg, fileBudget)}`;
}
