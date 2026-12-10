import {
  LARGE_MEDIA_EXTENSIONS,
  PRESERVED_DATASET_EXTENSIONS,
} from '../shared/constants';
import type {
  CourseCategoryType,
  DiscoveredCourse,
  DiscoveredItem,
  NamingPreset,
} from '../shared/types';
import {
  clampRelativePath,
  sanitizePathSegment,
  splitFilenameExt,
} from './filenameResolver';

export interface OrganizedFilePlan {
  relativePath: string;
  directoryPath: string;
  filename: string;
  isHomeworkBlankTemplate: boolean;
  candidateCopyRelativePath: string | null;
  allyPdfRelativePath: string | null;
}

const READING_KEYWORDS_RE = /\b(reading|readings|literature|papers|articles|bibliography|essential reading)\b/i;
const HOMEWORK_KEYWORDS_RE = /\b(homework|hmwk|problem[\s_-]?set|assignment[\s_-]?sheet)\b/i;
const SOLUTION_KEYWORDS_RE = /\b(solution|solutions|model[\s_-]?answer|answers?|feedback|key)\b/i;
const SOLUTION_EXCLUDE_TEMPLATE_RE = /\b(solution|solutions|model[\s_-]?answer|feedback|marking[\s_-]?key)\b/i;
const BLANK_TEMPLATE_RE = /\b(blank|template|starter|worksheet)\b/i;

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

  // UCL Strict Academic Mode (ucl_format_rules.md)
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
 * (prevents `PALS0045_Week_05_Week_5.pdf` -> `PALS0045_Week_05.pdf`).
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
  } = options;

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
      : sanitizePathSegment(resolvedFilename, { isFile: true, maxLength: maxSegmentLength });

  const rawRelativePath = `${dirParts.join('/')}/${filename}`;
  // Protect the course root folder (1 or 2 segments) so it is only shortened as a last resort
  const rootSegmentCount = courseRootFolder.split('/').filter(Boolean).length || 1;
  const relativePath = clampRelativePath(
    rawRelativePath,
    maxRelativePathLength,
    maxSegmentLength,
    rootSegmentCount
  );
  const lastSlash = relativePath.lastIndexOf('/');
  const directoryPath = lastSlash > 0 ? relativePath.slice(0, lastSlash) : '';
  const finalFilename = lastSlash > 0 ? relativePath.slice(lastSlash + 1) : relativePath;

  const isHomeworkBlankTemplate =
    (isHomework || item.kind === 'assign_intro') &&
    BLANK_TEMPLATE_RE.test(`${item.activityName} ${resolvedFilename}`) &&
    !SOLUTION_EXCLUDE_TEMPLATE_RE.test(`${item.activityName} ${resolvedFilename}`);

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
  maxSegmentLength: number
): string {
  const lastSlash = relativePath.lastIndexOf('/');
  const dir = lastSlash > 0 ? relativePath.slice(0, lastSlash) : '';
  const file = lastSlash > 0 ? relativePath.slice(lastSlash + 1) : relativePath;
  const { stem, ext } = splitFilenameExt(file);
  const cleanTag = disambiguator.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20) || 'v2';
  const nextRel = dir ? `${dir}/${stem}_${cleanTag}${ext}` : `${stem}_${cleanTag}${ext}`;
  return clampRelativePath(nextRel, maxRelativePathLength, maxSegmentLength);
}
