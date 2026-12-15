import { ALLY_CONVERTIBLE_EXTENSIONS, LARGE_MEDIA_EXTENSIONS } from '../shared/constants';
import type {
  CourseCategoryType,
  DiscoveredCourse,
  DiscoveredItem,
} from '../shared/types';
import {
  clampRelativePath,
  sanitizePathSegment,
  splitFilenameExt,
} from './filenameResolver';
import { mustKeepOriginalFilename, normalizeLectureFilename } from './filenameNormalizer';
import {
  buildSmartSectionFolderName,
  classifySmartBucket,
  extractSmartWeekNumber,
  isAssessmentSectionTitle,
  stripMoodleActivitySuffix,
  type SmartBucket,
} from './smartHierarchy';

export interface OrganizedFilePlan {
  relativePath: string;
  directoryPath: string;
  filename: string;
  isHomeworkBlankTemplate: boolean;
  allyPdfRelativePath: string | null;
  /**
   * The L4 section folder name actually used (pinned or freshly computed).
   * The sync engine persists it into `CoursePreference.sectionFolderNames` when it was not pinned yet.
   */
  sectionFolderName: string | null;
}

const HOMEWORK_KEYWORDS_RE = /\b(homework|hmwk|problem[\s_-]?set|assignment[\s_-]?sheet)\b/i;
const SOLUTION_KEYWORDS_RE = /\b(solution|solutions|model[\s_-]?answer|answers?|feedback|key)\b/i;
const SOLUTION_EXCLUDE_TEMPLATE_RE = /\b(solution|solutions|model[\s_-]?answer|feedback|marking[\s_-]?key)\b/i;
const BLANK_TEMPLATE_RE = /\b(blank|template|starter|worksheet)\b/i;
const SMART_SOLUTIONS_RE = /\b(solutions?|model\s+answers?|answers|answer\s+key|mark\s+scheme)\b/i;
const SMART_FEEDBACK_RE = /\bfeedback\b/i;

function smartWords(text: string): string {
  return text.replace(/[_.+\-]+/g, ' ');
}

interface SmartLayout {
  dirs: string[];
  sectionFolderName: string | null;
  flatWeekTag: number | null;
}

/** L3..L5 directory segments below the course root. */
function buildSmartLayout(opts: {
  item: DiscoveredItem;
  bucket: SmartBucket;
  resolvedFilename: string;
  sectionL4: string | null;
  sectionWeek: number | null;
  isSupportCourse?: boolean;
}): SmartLayout {
  const { item, bucket, resolvedFilename, sectionL4, sectionWeek, isSupportCourse = false } = opts;
  const dirs: string[] = [bucket];
  let sectionFolderName: string | null = null;
  let flatWeekTag: number | null = null;

  const seg = (name: string | null | undefined, maxLength = 45, stripSuffix = true): string | null => {
    const spaced = (name ?? '').replace(/\s+/g, ' ').trim();
    const cleaned = stripSuffix ? stripMoodleActivitySuffix(spaced) : spaced;
    return cleaned ? sanitizePathSegment(cleaned, { maxLength }) : null;
  };
  const folderSeg = seg(item.folderName, 45, false);
  const pushSection = () => {
    if (sectionL4) {
      dirs.push(sectionL4);
      sectionFolderName = sectionL4;
    }
  };
  const pushFolderUnlessSame = () => {
    if (item.kind === 'folder_file' && folderSeg && folderSeg.toLowerCase() !== (sectionL4 ?? '').toLowerCase()) {
      dirs.push(folderSeg);
    }
  };
  const pushSubfolders = () => {
    for (const sub of item.subfolderSegments) {
      const s = seg(sub, 35, false);
      if (s) dirs.push(s);
    }
  };

  switch (bucket) {
    case '01 Lectures':
      if (sectionWeek !== null) {
        flatWeekTag = sectionWeek;
        if (sectionL4) sectionFolderName = sectionL4;
        pushSubfolders();
      } else {
        pushSection();
        pushFolderUnlessSame();
        pushSubfolders();
      }
      break;
    case '02 Seminars & Labs':
      pushSection();
      pushFolderUnlessSame();
      pushSubfolders();
      break;
    case '03 Readings':
      flatWeekTag = sectionWeek;
      if (sectionL4) sectionFolderName = sectionL4;
      pushSubfolders();
      break;
    case '04 Assessments': {
      let unit: string | null = null;
      const isMultiFileContainer =
        item.kind === 'folder_file' || item.kind === 'assign_intro' || item.kind === 'assign_feedback';
      if (isMultiFileContainer && item.folderName) {
        const cleanedFolder = item.folderName
          .replace(/\b(?:solutions?|model\s+answers?|answers|answer\s+key|mark\s+scheme)\b/gi, ' ')
          .replace(/[([{][\s\-–:|,]*[)\]}]/g, ' ')
          .replace(/\s*[-–:|]\s*$/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        unit = seg(cleanedFolder || item.folderName, 45, false);
      } else {
        const sectionIsContainer = sectionL4 !== null && isAssessmentSectionTitle(item.sectionTitle);
        if (sectionIsContainer || isMultiFileContainer) {
          pushSection();
        }
      }
      if (unit) dirs.push(unit);
      if (item.kind === 'assign_feedback') dirs.push('Feedback');
      pushSubfolders();
      const ctx = smartWords(`${item.folderName ?? ''} ${item.activityName} ${resolvedFilename}`);
      const alreadySolutions = dirs.slice(1).some((d) => SMART_SOLUTIONS_RE.test(smartWords(d)));
      if (
        item.kind !== 'assign_feedback' &&
        SMART_SOLUTIONS_RE.test(ctx) &&
        !SMART_FEEDBACK_RE.test(ctx) &&
        !alreadySolutions
      ) {
        dirs.push('Solutions');
      }
      break;
    }
    case '05 Exams & Revision':
      if (folderSeg) dirs.push(folderSeg);
      else pushSection();
      pushSubfolders();
      break;
    case '00 Course Info':
      if (isSupportCourse) {
        pushSection();
        pushFolderUnlessSame();
      }
      pushSubfolders();
      break;
  }
  return { dirs, sectionFolderName, flatWeekTag };
}

/** True when `filename` ends in any skipped video/audio extension. */
export function isMediaFilename(filename: string | null | undefined): boolean {
  if (!filename) return false;
  const cleaned = stripMoodleActivitySuffix(filename.split(/[?#]/)[0].replace(/^.*[\\/]/, ''));
  const { ext } = splitFilenameExt(cleaned);
  return Boolean(ext && LARGE_MEDIA_EXTENSIONS.has(ext.toLowerCase()));
}

/**
 * Checks URL basename, optional filename hint, and activity name BEFORE probing/downloading so
 * obvious video/audio URLs (e.g. `.../clip.mp4`, `.../podcast.mp3`) never even trigger a network request.
 */
export function detectMediaFromItemHint(opts: {
  url?: string | null;
  filenameHint?: string | null;
  activityName?: string | null;
}): string | null {
  if (opts.filenameHint && isMediaFilename(opts.filenameHint)) {
    return opts.filenameHint.trim();
  }
  if (opts.url) {
    try {
      const parsed = new URL(opts.url, 'https://moodle.ucl.ac.uk');
      const lastSeg = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
      let decoded = lastSeg;
      try {
        decoded = decodeURIComponent(lastSeg);
      } catch {
        // Keep raw segment if invalid percent encoding
      }
      if (decoded && isMediaFilename(decoded)) {
        return decoded;
      }
    } catch {
      // Ignore malformed URL
    }
  }
  if (opts.activityName) {
    const cleaned = stripMoodleActivitySuffix(opts.activityName);
    if (isMediaFilename(cleaned)) {
      return cleaned;
    }
  }
  return null;
}

/** Video & audio files are ALWAYS skipped automatically regardless of size. */
export function isLargeMediaSkipped(filename: string): boolean {
  return isMediaFilename(filename);
}

function extractLeadingWeekNumber(name: string): number | null {
  const { stem } = splitFilenameExt(name);
  const m = stem
    .trim()
    .match(/^(?:Weeks?|Wk|W)[\s_-]*0*(\d{1,2})(?:[-–&]0*\d{1,2})?(?:\s*[-–:_]\s*|\s+|$)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 1 && n <= 52 ? n : null;
}

/**
 * Standardizes EVERY weekly lecture filename inside `01 Lectures` to:
 * `Week 01 - <CODE> - <Clean Title>.<ext>` (or `Week 01 - <Clean Title>.<ext>` when no course code).
 */
function formatSmartLectureFilename(opts: {
  rawName: string;
  weekNum: number;
  course: DiscoveredCourse;
  sectionL4: string | null;
}): string {
  const { rawName, weekNum, course, sectionL4 } = opts;
  const { stem, ext } = splitFilenameExt(rawName);
  const codePart =
    course.codes.length > 0 && course.primaryCode && !course.primaryCode.startsWith('COURSE_')
      ? course.primaryCode
      : '';
  const allCodes = Array.from(
    new Set([codePart, ...course.codes].filter((c) => Boolean(c) && !c.startsWith('COURSE_')))
  );
  const codeRe =
    allCodes.length > 0
      ? new RegExp(
          `^(?:${allCodes.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?:\\s*[-–:_]\\s*|\\s+|$)`,
          'i'
        )
      : null;

  let weekLabel = `Week ${String(weekNum).padStart(2, '0')}`;
  let rest = stem.trim();

  for (let pass = 0; pass < 3; pass++) {
    if (codeRe) rest = rest.replace(codeRe, '').trim();
    const rangeMatch = rest.match(
      /^(?:Weeks?|Wk|W)[\s_-]*0*(\d{1,2})\s*[-–&]\s*0*(\d{1,2})(?:\s*[-–:_]\s*|\s+|$)/i
    );
    if (rangeMatch) {
      const startW = Number(rangeMatch[1]);
      const endW = Number(rangeMatch[2]);
      if (endW > startW && endW - startW <= 6) {
        weekLabel = `Week ${String(startW).padStart(2, '0')}-${String(endW).padStart(2, '0')}`;
        rest = rest.slice(rangeMatch[0].length).trim();
        continue;
      }
    }
    const singleMatch = rest.match(/^(?:Weeks?|Wk|W)[\s_-]*0*\d{1,2}(?:\s*[-–:_]\s*|\s+|$)/i);
    if (singleMatch) {
      rest = rest.slice(singleMatch[0].length).trim();
      continue;
    }
    break;
  }
  if (codeRe) rest = rest.replace(codeRe, '').trim();

  rest = rest.replace(
    /(?:\s*[-–:]\s*|\s*\(\s*)(?:Weeks?|Wk|W)[\s_-]*0*(\d{1,2})\s*[-–&]\s*0*(\d{1,2})(?:\s*\)|(?=\s*[-–:]|\s*$))/gi,
    (full, s: string, e: string) => {
      const startW = Number(s);
      const endW = Number(e);
      if (endW > startW && endW - startW <= 6) {
        weekLabel = `Week ${String(startW).padStart(2, '0')}-${String(endW).padStart(2, '0')}`;
        return '';
      }
      return full;
    }
  );
  rest = rest.replace(
    /(?:\s*[-–:]\s*|\s*\(\s*)(?:Weeks?|Wk|W)[\s_-]*0*(\d{1,2})(?:\s*\)|(?=\s*[-–:]|\s*$))/gi,
    (full, w: string) => (Number(w) === weekNum ? '' : full)
  );

  rest = rest
    .replace(/(?:\s*-\s*){2,}/g, ' - ')
    .replace(/^[\s\-–:_]+|[\s\-–:_]+$/g, '')
    .trim();

  if (!rest) {
    const sectionTopic = sectionL4
      ? sectionL4.replace(/^Week\s+\d{2}(?:-\d{2})?\s*-\s*/i, '').trim()
      : '';
    rest = sectionTopic || 'Lecture';
  }

  const parts = [weekLabel];
  if (codePart) parts.push(codePart);
  if (rest) parts.push(rest);
  return `${parts.join(' - ')}${ext}`;
}

export function organizeItemPath(options: {
  course: DiscoveredCourse;
  courseRootFolder: string;
  item: DiscoveredItem;
  resolvedFilename: string;
  allyAlwaysKeepCopy: boolean;
  maxRelativePathLength: number;
  maxSegmentLength: number;
  effectiveCategory?: CourseCategoryType;
  /** Previously pinned L4 folder name for this item's section (wins over the current title). */
  pinnedSectionFolderName?: string | null;
}): OrganizedFilePlan {
  const {
    course,
    courseRootFolder,
    item,
    resolvedFilename,
    allyAlwaysKeepCopy,
    maxRelativePathLength,
    maxSegmentLength,
    pinnedSectionFolderName = null,
  } = options;

  const pinned = pinnedSectionFolderName?.trim()
    ? sanitizePathSegment(pinnedSectionFolderName.trim(), { maxLength: 55 })
    : null;
  const sectionL4 = pinned ?? buildSmartSectionFolderName(item.sectionNumber, item.sectionTitle);
  const sectionWeek =
    pinned !== null ? extractSmartWeekNumber(pinned) : extractSmartWeekNumber(item.sectionTitle);
  const isSupportCourse = (options.effectiveCategory ?? course.categoryType) === 'support';
  const bucket = classifySmartBucket(item, resolvedFilename, { isSupportCourse });
  const layout = buildSmartLayout({
    item,
    bucket,
    resolvedFilename,
    sectionL4,
    sectionWeek,
    isSupportCourse,
  });

  let name = normalizeLectureFilename({
    resolvedFilename,
    activityName: item.activityName,
    kind: item.kind,
    courseCodes: course.codes,
    sectionWeek,
  });
  if (!mustKeepOriginalFilename(resolvedFilename, item.activityName)) {
    const lectureWeek =
      bucket === '01 Lectures'
        ? (layout.flatWeekTag ?? extractLeadingWeekNumber(name))
        : null;
    if (lectureWeek !== null) {
      name = formatSmartLectureFilename({
        rawName: name,
        weekNum: lectureWeek,
        course,
        sectionL4,
      });
    } else if (layout.flatWeekTag !== null) {
      const tag = `W${String(layout.flatWeekTag).padStart(2, '0')}`;
      const alreadyTagged = /^(?:W[\s_-]*0*\d{1,2}|Weeks?[\s_-]*0*\d{1,2}|Wk[\s_-]*0*\d{1,2})(?:\b|[-–_])/i.test(
        name
      );
      if (!alreadyTagged) name = `${tag} - ${name}`;
    }
  }
  const filename = sanitizePathSegment(name, { isFile: true, maxLength: maxSegmentLength });

  const itemContext = `${item.folderName ?? ''} ${item.activityName} ${resolvedFilename}`;
  const isHomework =
    (bucket === '04 Assessments' && item.kind !== 'assign_feedback') ||
    (HOMEWORK_KEYWORDS_RE.test(itemContext) && !SOLUTION_KEYWORDS_RE.test(itemContext));

  const rootSegmentCount = courseRootFolder.split('/').filter(Boolean).length || 1;
  const rawRelativePath = `${[courseRootFolder, ...layout.dirs].filter(Boolean).join('/')}/${filename}`;
  const relativePath = clampRelativePath(
    rawRelativePath,
    maxRelativePathLength,
    maxSegmentLength,
    rootSegmentCount
  );
  const lastSlash = relativePath.lastIndexOf('/');
  const directoryPath = lastSlash > 0 ? relativePath.slice(0, lastSlash) : '';
  const finalFilename = lastSlash > 0 ? relativePath.slice(lastSlash + 1) : relativePath;

  const templateContext = smartWords(`${item.activityName} ${resolvedFilename}`);
  const isHomeworkBlankTemplate =
    (isHomework || item.kind === 'assign_intro') &&
    BLANK_TEMPLATE_RE.test(templateContext) &&
    !SOLUTION_EXCLUDE_TEMPLATE_RE.test(templateContext);

  const { stem, ext } = splitFilenameExt(finalFilename);
  let allyPdfRelativePath: string | null = null;
  if (ALLY_CONVERTIBLE_EXTENSIONS.has(ext.toLowerCase())) {
    const pdfName = allyAlwaysKeepCopy ? `${stem}_Ally.pdf` : `${stem}.pdf`;
    allyPdfRelativePath = clampRelativePath(
      directoryPath ? `${directoryPath}/${pdfName}` : pdfName,
      maxRelativePathLength,
      maxSegmentLength,
      rootSegmentCount
    );
  }

  return {
    relativePath,
    directoryPath,
    filename: finalFilename,
    isHomeworkBlankTemplate,
    allyPdfRelativePath,
    sectionFolderName: layout.sectionFolderName,
  };
}

/**
 * Disambiguates a target relative path when two distinct non-identical Moodle resources
 * map to the same file path in the same directory.
 */
export function disambiguateCollisionPath(
  relativePath: string,
  disambiguator: string,
  maxRelativePathLength: number,
  maxSegmentLength: number,
  rootSegmentCount = 1
): string {
  const lastSlash = relativePath.lastIndexOf('/');
  const dir = lastSlash > 0 ? relativePath.slice(0, lastSlash) : '';
  const fname = lastSlash > 0 ? relativePath.slice(lastSlash + 1) : relativePath;
  const { stem, ext } = splitFilenameExt(fname);
  const cleanTag = disambiguator.replace(/[^A-Za-z0-9_-]/g, '');
  const taggedName = sanitizePathSegment(`${stem}_${cleanTag}${ext}`, {
    isFile: true,
    maxLength: maxSegmentLength,
  });
  const combined = dir ? `${dir}/${taggedName}` : taggedName;
  return clampRelativePath(combined, maxRelativePathLength, maxSegmentLength, rootSegmentCount);
}
