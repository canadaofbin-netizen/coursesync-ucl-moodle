import {
  LARGE_MEDIA_EXTENSIONS,
  PRESERVED_DATASET_EXTENSIONS,
} from '../shared/constants';
import type {
  CourseCategoryType,
  DiscoveredCourse,
  DiscoveredItem,
  NamingPreset,
  ReadingsLayout,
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
  candidateCopyRelativePath: string | null;
  allyPdfRelativePath: string | null;
  /**
   * smart_hierarchy only: the L4 section folder name actually used (pinned or freshly computed).
   * The sync engine persists it into `CoursePreference.sectionFolderNames` when it was not pinned yet.
   */
  sectionFolderName: string | null;
}

const READING_KEYWORDS_RE = /\b(reading|readings|literature|papers|articles|bibliography|essential reading)\b/i;
const HOMEWORK_KEYWORDS_RE = /\b(homework|hmwk|problem[\s_-]?set|assignment[\s_-]?sheet)\b/i;
const SOLUTION_KEYWORDS_RE = /\b(solution|solutions|model[\s_-]?answer|answers?|feedback|key)\b/i;
const SOLUTION_EXCLUDE_TEMPLATE_RE = /\b(solution|solutions|model[\s_-]?answer|feedback|marking[\s_-]?key)\b/i;
const BLANK_TEMPLATE_RE = /\b(blank|template|starter|worksheet)\b/i;
/** smart_hierarchy `04 Assessments/<unit>/Solutions/` (feedback has its own `Feedback/` folder). */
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

/** L3..L5 directory segments of a smart_hierarchy item (below the course root). */
function buildSmartLayout(opts: {
  item: DiscoveredItem;
  bucket: SmartBucket;
  resolvedFilename: string;
  sectionL4: string | null;
  sectionWeek: number | null;
  readingsLayout: ReadingsLayout;
  isSupportCourse?: boolean;
}): SmartLayout {
  const { item, bucket, resolvedFilename, sectionL4, sectionWeek, readingsLayout, isSupportCourse = false } = opts;
  const dirs: string[] = [bucket];
  let sectionFolderName: string | null = null;
  let flatWeekTag: number | null = null;

  const seg = (name: string | null | undefined, maxLength = 45, stripSuffix = true): string | null => {
    const spaced = (name ?? '').replace(/\s+/g, ' ').trim();
    const cleaned = stripSuffix ? stripMoodleActivitySuffix(spaced) : spaced;
    return cleaned ? sanitizePathSegment(cleaned, { maxLength }) : null;
  };
  // Folder / subfolder names are real Moodle names (accesshide labels are removed by the parser), so a
  // folder called `Nested Lab Folder` keeps its last word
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
      // Flat week-prefixed lectures (`W01 - Lecture 01.pdf`) avoid 1-file week subfolders;
      // still report `sectionFolderName` so the engine pins the section week/label across renames.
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
    case '03 Labs & Data':
      pushSection();
      pushFolderUnlessSame();
      pushSubfolders();
      break;
    case '02 Readings':
      if (readingsLayout === 'flat_tagged') {
        flatWeekTag = sectionWeek;
        if (sectionL4) sectionFolderName = sectionL4;
        break;
      }
      if (sectionL4) {
        pushSection();
        pushFolderUnlessSame();
      } else if (folderSeg) {
        dirs.push(folderSeg);
      }
      pushSubfolders();
      break;
    case '04 Assessments': {
      // Unit folder: the assignment / Moodle folder, else the activity title, else the section
      let unit: string | null = null;
      if (item.folderName) {
        unit = folderSeg;
      } else {
        const activity = stripMoodleActivitySuffix(item.activityName.replace(/\s+/g, ' ').trim());
        const withoutSolutions = activity
          .replace(/\b(?:solutions?|model\s+answers?|answers|answer\s+key|mark\s+scheme)\b/gi, ' ')
          .replace(/[([{][\s\-–:|,]*[)\]}]/g, ' ') // brackets left empty by the removal: `Quiz 1 (Solutions)`
          .replace(/\s*[-–:|]\s*$/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        // Section that is itself an assessment container keeps its resources together
        const sectionIsContainer = sectionL4 !== null && isAssessmentSectionTitle(item.sectionTitle);
        if (sectionIsContainer) {
          pushSection();
        } else if (withoutSolutions && !/^resource\s*\d*$/i.test(withoutSolutions)) {
          unit = seg(withoutSolutions);
        } else {
          pushSection();
        }
      }
      if (unit) dirs.push(unit);
      if (item.kind === 'assign_feedback') dirs.push('Feedback');
      pushSubfolders();
      const ctx = smartWords(`${item.activityName} ${resolvedFilename}`);
      const alreadySolutions = dirs.slice(1).some((d) => SMART_SOLUTIONS_RE.test(smartWords(d)));
      if (
        item.kind !== 'assign_feedback' &&
        SMART_SOLUTIONS_RE.test(ctx) &&
        !SMART_FEEDBACK_RE.test(ctx) &&
        !alreadySolutions &&
        dirs.length > 1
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
      // Support hubs keep their Moodle sections (guides are grouped by hub topic)
      if (isSupportCourse) {
        pushSection();
        pushFolderUnlessSame();
      }
      pushSubfolders();
      break;
  }
  return { dirs, sectionFolderName, flatWeekTag };
}

export function isLargeMediaSkipped(
  filename: string,
  httpContentLength: number | null,
  skipLargeMedia: boolean,
  maxMediaSizeBytes: number
): boolean {
  if (!skipLargeMedia) return false;
  const { ext } = splitFilenameExt(filename);
  if (!LARGE_MEDIA_EXTENSIONS.has(ext.toLowerCase())) return false;
  if (httpContentLength !== null && httpContentLength > maxMediaSizeBytes) return true;
  // Also skip >100MiB video/audio if unknown length? Only skip when known > cap or explicitly configured
  return false;
}

export function buildCourseRootFolder(
  course: DiscoveredCourse,
  preset: NamingPreset,
  creditIndex: number,
  supportIndex: number,
  categoryOverride?: CourseCategoryType,
  customFolderName?: string
): string {
  if (customFolderName && customFolderName.trim()) {
    return sanitizePathSegment(customFolderName.trim());
  }

  const effectiveCat = categoryOverride ?? course.categoryType;

  if (preset === 'clean_mirror') {
    const label =
      course.codes.length > 0 && course.cleanTitle
        ? `${course.primaryCode} - ${course.cleanTitle}`
        : course.cleanTitle || course.fullname;
    return sanitizePathSegment(label, { maxLength: 60 });
  }

  // UCL Strict Academic Mode
  const slugTitle = sanitizePathSegment(course.cleanTitle || course.fullname, {
    strictUnderscore: true,
    maxLength: 48,
  });

  if (effectiveCat === 'support') {
    const idx = String(supportIndex).padStart(2, '0');
    return `90_Support_and_Handbooks/${idx}_${slugTitle}`;
  }

  const idx = String(creditIndex).padStart(2, '0');
  const code = course.codes[0] ? `${course.codes[0]}_` : '';
  return `${idx}_${code}${slugTitle}`;
}

export function extractWeekNumber(sectionTitle: string): number | null {
  const m = sectionTitle.match(/\b(?:Week|Lecture)\s*0*(\d{1,2})\b/i);
  return m ? Number(m[1]) : null;
}

export function buildSectionFolderName(
  sectionNumber: number,
  sectionTitle: string,
  preset: NamingPreset
): string {
  const trimmed = sectionTitle.replace(/\s+/g, ' ').trim();
  const isGeneral = sectionNumber === 0 || /^general$/i.test(trimmed) || !trimmed;

  if (preset === 'clean_mirror') {
    if (isGeneral) return '00_General';
    const numPrefix = String(sectionNumber).padStart(2, '0');
    const clean = sanitizePathSegment(trimmed, { maxLength: 55 });
    // Avoid doubling prefix if section title already starts with "01" or "Week 1"
    return `${numPrefix}_${clean}`;
  }

  // UCL Strict Academic Mode
  if (isGeneral) return '00_General';
  const weekNum = extractWeekNumber(trimmed);
  if (weekNum !== null) {
    const topicPart = trimmed
      .replace(/^(?:Week|Lecture)\s*0*\d{1,2}\s*[:\-–_/]?\s*/i, '')
      .trim();
    const topicSlug = topicPart
      ? '_' + sanitizePathSegment(topicPart, { strictUnderscore: true, maxLength: 36 })
      : '';
    return `Week_${String(weekNum).padStart(2, '0')}${topicSlug}`;
  }

  const numPrefix = String(sectionNumber).padStart(2, '0');
  const slug = sanitizePathSegment(trimmed, { strictUnderscore: true, maxLength: 42 });
  return `${numPrefix}_${slug}`;
}

/**
 * Deduplicates redundant course code & week tokens in UCL Strict filenames
 * (prevents `MODU0001_Week_05_Week_5.pdf` -> `MODU0001_Week_05.pdf`).
 */
export function buildStrictFilename(
  originalFilename: string,
  courseCode: string,
  weekNumber: number | null
): string {
  const { stem, ext } = splitFilenameExt(originalFilename);

  // Preserve exact original filename & extension casing for script-referenced datasets/code
  if (PRESERVED_DATASET_EXTENSIONS.has(ext.toLowerCase())) {
    return sanitizePathSegment(originalFilename, { isFile: true, maxLength: 65 });
  }

  let cleanStem = sanitizePathSegment(stem, { strictUnderscore: true, maxLength: 55 });

  // Strip redundant leading course code if we're going to prepend it cleanly
  if (courseCode && !courseCode.startsWith('COURSE_')) {
    const codeRe = new RegExp(`^${courseCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[_\\s-]*`, 'i');
    cleanStem = cleanStem.replace(codeRe, '');
  }

  // Strip redundant leading Week_XX / WeekX token if weekNumber matches
  if (weekNumber !== null) {
    const wRe = new RegExp(`^(?:Week|Lecture)[_\\s-]*0*${weekNumber}(?:[_\\s-]+|$)`, 'i');
    cleanStem = cleanStem.replace(wRe, '');
  }

  cleanStem = cleanStem.replace(/^[_-]+|[_-]+$/g, '');
  const parts: string[] = [];
  if (courseCode && !courseCode.startsWith('COURSE_')) parts.push(courseCode);
  if (weekNumber !== null) parts.push(`Week_${String(weekNumber).padStart(2, '0')}`);
  if (cleanStem) parts.push(cleanStem);

  const finalStem = (parts.join('_') || 'Material').replace(/_{2,}/g, '_');
  return sanitizePathSegment(`${finalStem}${ext}`, { isFile: true, maxLength: 65 });
}

export function organizeItemPath(options: {
  course: DiscoveredCourse;
  courseRootFolder: string;
  item: DiscoveredItem;
  resolvedFilename: string;
  preset: NamingPreset;
  candidateNumber: string;
  allyAlwaysKeepCopy: boolean;
  maxRelativePathLength: number;
  maxSegmentLength: number;
  effectiveCategory?: CourseCategoryType;
  /** Apply filenameNormalizer (ignored for ucl_strict, which has its own naming scheme). Default false. */
  normalizeFilenames?: boolean;
  /** smart_hierarchy: `02 Readings/` layout. Default 'by_week'. */
  readingsLayout?: ReadingsLayout;
  /** smart_hierarchy: previously pinned L4 folder name for this item's section (wins over the current title). */
  pinnedSectionFolderName?: string | null;
}): OrganizedFilePlan {
  const {
    course,
    courseRootFolder,
    item,
    resolvedFilename,
    preset,
    candidateNumber,
    allyAlwaysKeepCopy,
    maxRelativePathLength,
    maxSegmentLength,
    effectiveCategory,
    normalizeFilenames = false,
    readingsLayout = 'by_week',
    pinnedSectionFolderName,
  } = options;

  if (preset === 'smart_hierarchy') {
    return organizeSmartItemPath({
      ...options,
      normalizeFilenames,
      readingsLayout,
      pinnedSectionFolderName: pinnedSectionFolderName ?? null,
    });
  }

  const sectionDir = buildSectionFolderName(item.sectionNumber, item.sectionTitle, preset);
  // Check item/folder/filename (not generic sectionTitle like "Week 4: Lectures & Homework")
  const itemContext = `${item.folderName ?? ''} ${item.activityName} ${resolvedFilename}`;
  const isHomework = HOMEWORK_KEYWORDS_RE.test(itemContext) && !SOLUTION_KEYWORDS_RE.test(itemContext);
  const isReadingFolder =
    item.kind === 'folder_file' &&
    READING_KEYWORDS_RE.test(`${item.folderName ?? ''} ${item.activityName}`);

  const dirParts: string[] = [courseRootFolder];

  if (preset === 'ucl_strict') {
    const effectiveCat = effectiveCategory ?? course.categoryType;
    if (effectiveCat === 'credit') {
      dirParts.push('02_Lectures');
    }
    dirParts.push(sectionDir);

    if (item.kind === 'assign_feedback') {
      dirParts.push('Homework', 'Feedback');
    } else if (isHomework) {
      dirParts.push('Homework');
    } else if (isReadingFolder) {
      dirParts.push('Readings');
    } else if (item.kind === 'folder_file' && item.folderName) {
      dirParts.push(sanitizePathSegment(item.folderName, { strictUnderscore: true, maxLength: 40 }));
    } else if (item.kind === 'assign_intro' && item.folderName) {
      dirParts.push(sanitizePathSegment(item.folderName, { strictUnderscore: true, maxLength: 40 }));
    }
  } else {
    // Clean Moodle Mirror (Default)
    dirParts.push(sectionDir);
    if (item.kind === 'folder_file' && item.folderName) {
      // Nest /mod/folder items under their folder name so folder files (e.g. week7.html) never collide with section resources
      dirParts.push(sanitizePathSegment(item.folderName, { maxLength: 45 }));
    } else if (item.kind === 'assign_intro' && item.folderName) {
      dirParts.push(sanitizePathSegment(item.folderName, { maxLength: 45 }));
    } else if (item.kind === 'assign_feedback') {
      dirParts.push(
        sanitizePathSegment(item.folderName || 'Assignment', { maxLength: 40 }),
        'Feedback'
      );
    }
  }

  // Preserve nested /mod/folder subfolder segments in BOTH presets
  for (const sub of item.subfolderSegments) {
    dirParts.push(
      sanitizePathSegment(sub, {
        strictUnderscore: preset === 'ucl_strict',
        maxLength: 35,
      })
    );
  }

  const weekNum = extractWeekNumber(item.sectionTitle);
  const filename =
    preset === 'ucl_strict'
      ? buildStrictFilename(resolvedFilename, course.primaryCode, weekNum)
      : sanitizePathSegment(
          normalizeFilenames
            ? normalizeLectureFilename({
                resolvedFilename,
                activityName: item.activityName,
                kind: item.kind,
                courseCodes: course.codes,
                sectionWeek: weekNum,
              })
            : resolvedFilename,
          { isFile: true, maxLength: maxSegmentLength }
        );

  // Protect the course root folder (1 or 2 segments) so it is only shortened as a last resort
  const rootSegmentCount = courseRootFolder.split('/').filter(Boolean).length || 1;
  return finalizePlan({
    dirParts,
    filename,
    rootSegmentCount,
    isHomework,
    item,
    resolvedFilename,
    candidateNumber,
    allyAlwaysKeepCopy,
    maxRelativePathLength,
    maxSegmentLength,
    sectionFolderName: null,
  });
}

type OrganizeOptions = Parameters<typeof organizeItemPath>[0];

function organizeSmartItemPath(
  options: OrganizeOptions & {
    normalizeFilenames: boolean;
    readingsLayout: ReadingsLayout;
    pinnedSectionFolderName: string | null;
  }
): OrganizedFilePlan {
  const {
    course,
    courseRootFolder,
    item,
    resolvedFilename,
    candidateNumber,
    allyAlwaysKeepCopy,
    maxRelativePathLength,
    maxSegmentLength,
    normalizeFilenames,
    readingsLayout,
    pinnedSectionFolderName,
  } = options;

  const pinned = pinnedSectionFolderName?.trim()
    ? sanitizePathSegment(pinnedSectionFolderName.trim(), { maxLength: 55 })
    : null;
  const sectionL4 = pinned ?? buildSmartSectionFolderName(item.sectionNumber, item.sectionTitle);
  // When a section is already pinned, derive the week tag strictly from the pinned label so renaming
  // an unnumbered section ("Introduction") to "Week 1: Introduction" never splits it into flat files.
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
    readingsLayout,
    isSupportCourse,
  });

  let name = normalizeFilenames
    ? normalizeLectureFilename({
        resolvedFilename,
        activityName: item.activityName,
        kind: item.kind,
        courseCodes: course.codes,
        sectionWeek,
      })
    : resolvedFilename;
  if (layout.flatWeekTag !== null && !mustKeepOriginalFilename(resolvedFilename, item.activityName)) {
    const tag = `W${String(layout.flatWeekTag).padStart(2, '0')}`;
    const alreadyTagged = new RegExp(
      `^(?:W0*${layout.flatWeekTag}|Week\\s*0*${layout.flatWeekTag})(?:\\b|_)`,
      'i'
    ).test(name);
    if (!alreadyTagged) name = `${tag} - ${name}`;
  }
  const filename = sanitizePathSegment(name, { isFile: true, maxLength: maxSegmentLength });

  const itemContext = `${item.folderName ?? ''} ${item.activityName} ${resolvedFilename}`;
  const isHomework =
    (bucket === '04 Assessments' && item.kind !== 'assign_feedback') ||
    (HOMEWORK_KEYWORDS_RE.test(itemContext) && !SOLUTION_KEYWORDS_RE.test(itemContext));

  // Protect only the course root (year / term / course): every folder below it is clamped from the
  // folders above it, so the bucket and week folders are never split by truncation either
  const rootSegmentCount = courseRootFolder.split('/').filter(Boolean).length || 1;
  return finalizePlan({
    dirParts: [courseRootFolder, ...layout.dirs],
    filename,
    rootSegmentCount,
    isHomework,
    item,
    resolvedFilename,
    candidateNumber,
    allyAlwaysKeepCopy,
    maxRelativePathLength,
    maxSegmentLength,
    sectionFolderName: layout.sectionFolderName,
    matchTemplateAcrossSeparators: true,
  });
}

function finalizePlan(opts: {
  dirParts: string[];
  filename: string;
  rootSegmentCount: number;
  isHomework: boolean;
  item: DiscoveredItem;
  resolvedFilename: string;
  candidateNumber: string;
  allyAlwaysKeepCopy: boolean;
  maxRelativePathLength: number;
  maxSegmentLength: number;
  sectionFolderName: string | null;
  /** smart_hierarchy: also match `_blank` / `-template` (legacy presets keep their exact behavior). */
  matchTemplateAcrossSeparators?: boolean;
}): OrganizedFilePlan {
  const {
    dirParts,
    filename,
    rootSegmentCount,
    isHomework,
    item,
    resolvedFilename,
    candidateNumber,
    allyAlwaysKeepCopy,
    maxRelativePathLength,
    maxSegmentLength,
  } = opts;
  const rawRelativePath = `${dirParts.filter(Boolean).join('/')}/${filename}`;
  const relativePath = clampRelativePath(
    rawRelativePath,
    maxRelativePathLength,
    maxSegmentLength,
    rootSegmentCount
  );
  const lastSlash = relativePath.lastIndexOf('/');
  const directoryPath = lastSlash > 0 ? relativePath.slice(0, lastSlash) : '';
  const finalFilename = lastSlash > 0 ? relativePath.slice(lastSlash + 1) : relativePath;

  const templateContext = opts.matchTemplateAcrossSeparators
    ? smartWords(`${item.activityName} ${resolvedFilename}`)
    : `${item.activityName} ${resolvedFilename}`;
  const isHomeworkBlankTemplate =
    (isHomework || item.kind === 'assign_intro') &&
    BLANK_TEMPLATE_RE.test(templateContext) &&
    !SOLUTION_EXCLUDE_TEMPLATE_RE.test(templateContext);

  let candidateCopyRelativePath: string | null = null;
  const cleanCand = candidateNumber.trim().replace(/[^A-Za-z0-9_-]/g, '');
  if (isHomeworkBlankTemplate && cleanCand) {
    // Include the template stem so two blank templates in one folder get distinct candidate copies
    const { stem: templateStem, ext } = splitFilenameExt(finalFilename);
    const candidateName = sanitizePathSegment(`${cleanCand}_${templateStem}${ext}`, {
      isFile: true,
      maxLength: maxSegmentLength,
    });
    candidateCopyRelativePath = clampRelativePath(
      directoryPath ? `${directoryPath}/${candidateName}` : candidateName,
      maxRelativePathLength,
      maxSegmentLength,
      rootSegmentCount
    );
  }

  const { stem, ext } = splitFilenameExt(finalFilename);
  let allyPdfRelativePath: string | null = null;
  if (['.pptx', '.ppt', '.docx', '.pptm', '.docm'].includes(ext.toLowerCase())) {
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
    candidateCopyRelativePath,
    allyPdfRelativePath,
    sectionFolderName: opts.sectionFolderName,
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
  /** Course-root segment count, forwarded so the re-clamp treats the root exactly like the original path. */
  rootSegmentCount = 1
): string {
  const lastSlash = relativePath.lastIndexOf('/');
  const dir = lastSlash > 0 ? relativePath.slice(0, lastSlash) : '';
  const file = lastSlash > 0 ? relativePath.slice(lastSlash + 1) : relativePath;
  const { stem, ext } = splitFilenameExt(file);
  const cleanTag = disambiguator.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20) || 'v2';
  const nextRel = dir ? `${dir}/${stem}_${cleanTag}${ext}` : `${stem}_${cleanTag}${ext}`;
  return clampRelativePath(nextRel, maxRelativePathLength, maxSegmentLength, rootSegmentCount);
}
