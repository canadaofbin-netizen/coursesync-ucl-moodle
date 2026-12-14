import React, { useMemo } from 'react';
import { FileCode2, FileSpreadsheet, FileText, Folder, FolderOpen } from 'lucide-react';
import {
  MAX_DRIVE_RELATIVE_PATH_LENGTH,
  MAX_DRIVE_SEGMENT_LENGTH,
  MAX_LOCAL_RELATIVE_PATH_LENGTH,
  MAX_LOCAL_SEGMENT_LENGTH,
} from '../../shared/constants';
import { buildCourseRootFolder, organizeItemPath } from '../../core/fileOrganizer';
import { mustKeepOriginalFilename } from '../../core/filenameNormalizer';
import { clampCourseRootFolder } from '../../core/filenameResolver';
import { buildSmartCourseRoot, smartCourseSegmentMaxFor } from '../../core/smartHierarchy';
import { downloadsMaxRelativePathLength, safeRootSubfolder } from '../../storage/downloadsAdapter';
import type { DestinationMode, DiscoveredCourse, DiscoveredItem, SyncConfig } from '../../shared/types';

/** Config fields that shape the preview (everything else is ignored). */
export type PreviewConfig = Pick<
  SyncConfig,
  'namingPreset' | 'fileFormatMode' | 'normalizeFilenames' | 'yearGrouping' | 'readingsLayout'
> &
  Partial<
    Pick<
      SyncConfig,
      | 'destinationMode'
      | 'downloadsSubfolder'
      | 'fsaaFolderName'
      | 'googleDriveFolderName'
      | 'generateIndexMd'
      | 'includeAssignmentFeedback'
    >
  >;

/** Path limits of the real adapter for a destination (Downloads reserves its subfolder prefix). */
export function previewPathLimits(
  destinationMode: DestinationMode | undefined,
  downloadsSubfolder: string | undefined
): { maxRelativePathLength: number; maxSegmentLength: number } {
  switch (destinationMode) {
    case 'google_drive':
      return { maxRelativePathLength: MAX_DRIVE_RELATIVE_PATH_LENGTH, maxSegmentLength: MAX_DRIVE_SEGMENT_LENGTH };
    case 'local_fsaa':
      // Same as FsaaAdapter: the picked folder is the root, no prefix to reserve
      return { maxRelativePathLength: MAX_LOCAL_RELATIVE_PATH_LENGTH, maxSegmentLength: MAX_LOCAL_SEGMENT_LENGTH };
    case 'downloads':
    default:
      return {
        maxRelativePathLength: downloadsMaxRelativePathLength(downloadsSubfolder ?? ''),
        maxSegmentLength: MAX_LOCAL_SEGMENT_LENGTH,
      };
  }
}

export type PreviewFileKind = 'original' | 'ally_pdf' | 'index';

export interface PreviewFile {
  path: string;
  kind: PreviewFileKind;
}

function sampleCourse(
  partial: Pick<DiscoveredCourse, 'id' | 'primaryCode' | 'cleanTitle' | 'academicYear' | 'categoryType'> &
    Partial<DiscoveredCourse>
): DiscoveredCourse {
  return {
    fullname: `${partial.primaryCode}: ${partial.cleanTitle}`,
    shortname: partial.primaryCode,
    viewUrl: `https://moodle.ucl.ac.uk/course/view.php?id=${partial.id}`,
    courseCategory: '',
    hidden: false,
    isInProgress: true,
    codes: partial.categoryType === 'credit' ? [partial.primaryCode] : [],
    term: null,
    startDate: null,
    endDate: null,
    ...partial,
  };
}

/** Fixed sample: two credit courses in different academic years (one with a term) and one support hub. */
export const PREVIEW_SAMPLE_COURSES: DiscoveredCourse[] = [
  sampleCourse({
    id: 9001,
    primaryCode: 'MODU0001',
    cleanTitle: 'Research Methods',
    academicYear: '26/27',
    categoryType: 'credit',
    term: 'term_1',
  }),
  sampleCourse({
    id: 9002,
    primaryCode: 'MODU0002',
    cleanTitle: 'Academic Foundations',
    academicYear: '25/26',
    categoryType: 'credit',
  }),
  sampleCourse({
    id: 9003,
    primaryCode: 'DEPTHUB',
    cleanTitle: 'Department Student Hub',
    academicYear: null,
    categoryType: 'support',
  }),
];

interface SampleItem {
  item: DiscoveredItem;
  filename: string;
}

let sampleKey = 0;
function sampleItem(
  courseId: number,
  sectionNumber: number,
  sectionTitle: string,
  kind: DiscoveredItem['kind'],
  activityName: string,
  filename: string,
  folderName: string | null = null
): SampleItem {
  sampleKey += 1;
  return {
    filename,
    item: {
      resourceKey: `preview:${sampleKey}`,
      rid: null,
      courseId,
      sectionNumber,
      sectionTitle,
      kind,
      activityName,
      folderName,
      subfolderSegments: [],
      url: `https://moodle.ucl.ac.uk/pluginfile.php/preview/${sampleKey}/${filename}`,
      allyContentHash: null,
    },
  };
}

const WEEK1 = 'Week 1: Foundations';
const WEEK2 = 'Week 2 - Core Concepts';

export const PREVIEW_SAMPLE_ITEMS: SampleItem[] = [
  sampleItem(9001, 1, WEEK1, 'resource', 'Lecture 1 Slides', 'L1_intro_FINAL.pdf'),
  sampleItem(9001, 2, WEEK2, 'resource', 'L2_core_concepts_v2_FINAL', 'L2_core_concepts_v2_FINAL.pptx'),
  sampleItem(9001, 1, WEEK1, 'folder_file', 'Essential Readings', 'Seminar_Reading_Ch1.pdf', 'Essential Readings'),
  sampleItem(9001, 1, WEEK1, 'folder_file', 'Lab 01', 'Lab1_Guide.pdf', 'Lab 01'),
  sampleItem(9001, 1, WEEK1, 'folder_file', 'Lab 01', 'lab1_script.py', 'Lab 01'),
  sampleItem(9001, 1, WEEK1, 'folder_file', 'Lab 01', 'dataset.csv', 'Lab 01'),
  sampleItem(9001, 3, 'Assessment', 'assign_intro', 'Coursework 1', 'CW1_Brief.pdf', 'Coursework 1'),
  sampleItem(9001, 3, 'Assessment', 'assign_intro', 'Coursework 1', 'cw1_dataset.csv', 'Coursework 1'),
  sampleItem(9001, 3, 'Assessment', 'assign_feedback', 'Coursework 1', 'Marked_CW1.pdf', 'Coursework 1'),
  sampleItem(9002, 1, 'Week 1: Overview', 'resource', 'Lecture 1', 'Overview_Lecture1.pdf'),
  sampleItem(9003, 0, 'General', 'resource', 'Student Handbook', 'Student_Handbook.pdf'),
];

/**
 * Paths the current settings would produce for the fixed sample, using the real organizer.
 * Throws if the organizer throws (the component catches it and shows a fallback).
 */
export function buildFolderPreviewPaths(cfg: PreviewConfig, nowMs = Date.now()): PreviewFile[] {
  const preset = cfg.namingPreset;
  const keepBoth = cfg.fileFormatMode === 'keep_both';
  const { maxRelativePathLength, maxSegmentLength } = previewPathLimits(cfg.destinationMode, cfg.downloadsSubfolder);
  // Same switches as syncEngine: feedback is only fetched when enabled; INDEX.md for ucl_strict or when enabled
  const includeFeedback = cfg.includeAssignmentFeedback ?? false;
  const writesIndex = Boolean(cfg.generateIndexMd) || preset === 'ucl_strict';
  const roots = new Map<number, string>();
  let creditIdx = 0;
  let supportIdx = 0;
  for (const course of PREVIEW_SAMPLE_COURSES) {
    const cat = course.categoryType;
    if (cat === 'credit') creditIdx++;
    else supportIdx++;
    const rawRoot =
      preset === 'smart_hierarchy'
        ? buildSmartCourseRoot({
            course,
            effectiveCategory: cat,
            yearGrouping: cfg.yearGrouping,
            pref: undefined,
            nowMs,
            maxCourseSegmentLength: smartCourseSegmentMaxFor(maxRelativePathLength),
          })
        : buildCourseRootFolder(course, preset, creditIdx, supportIdx, cat);
    roots.set(
      course.id,
      clampCourseRootFolder(rawRoot, maxRelativePathLength, maxSegmentLength)
    );
  }

  const out: PreviewFile[] = [];
  for (const { item, filename } of PREVIEW_SAMPLE_ITEMS) {
    if (item.kind === 'assign_feedback' && !includeFeedback) continue;
    const course = PREVIEW_SAMPLE_COURSES.find((c) => c.id === item.courseId)!;
    const plan = organizeItemPath({
      course,
      courseRootFolder: roots.get(course.id)!,
      item,
      resolvedFilename: filename,
      preset,
      candidateNumber: '',
      allyAlwaysKeepCopy: keepBoth,
      maxRelativePathLength,
      maxSegmentLength,
      effectiveCategory: course.categoryType,
      normalizeFilenames: preset !== 'ucl_strict' && cfg.normalizeFilenames,
      readingsLayout: cfg.readingsLayout,
    });
    // Mirrors syncEngine.isPdfUnificationCandidate: templates, candidate copies and keep-original files stay as-is
    const convertible =
      Boolean(plan.allyPdfRelativePath) &&
      !plan.isHomeworkBlankTemplate &&
      !plan.candidateCopyRelativePath &&
      !mustKeepOriginalFilename(filename, item.activityName);
    if (!convertible || cfg.fileFormatMode === 'originals_only') {
      out.push({ path: plan.relativePath, kind: 'original' });
    } else if (cfg.fileFormatMode === 'keep_both') {
      out.push({ path: plan.relativePath, kind: 'original' });
      out.push({ path: plan.allyPdfRelativePath!, kind: 'ally_pdf' });
    } else {
      out.push({ path: plan.allyPdfRelativePath!, kind: 'ally_pdf' });
    }
  }
  if (writesIndex) {
    for (const root of roots.values()) out.push({ path: `${root}/INDEX.md`, kind: 'index' });
    out.push({ path: 'INDEX.md', kind: 'index' });
    out.push({ path: '99_System_and_Reports/00_COURSE_MATERIALS_MASTER_MANIFEST.md', kind: 'index' });
  }
  return out;
}

interface TreeNode {
  name: string;
  children: Map<string, TreeNode>;
  kind: PreviewFileKind | 'folder';
}

function buildTree(files: PreviewFile[]): TreeNode {
  const root: TreeNode = { name: '', children: new Map(), kind: 'folder' };
  for (const f of files) {
    const parts = f.path.split('/').filter(Boolean);
    let node = root;
    parts.forEach((part, i) => {
      const isFile = i === parts.length - 1;
      let child = node.children.get(part);
      if (!child) {
        child = { name: part, children: new Map(), kind: isFile ? f.kind : 'folder' };
        node.children.set(part, child);
      }
      node = child;
    });
  }
  return root;
}

/** Folders first, then plain (non-numeric) case-insensitive order so `2025-26` < `2026-27` < `99 ...`. */
function sortedChildren(node: TreeNode): TreeNode[] {
  return [...node.children.values()].sort((a, b) => {
    const af = a.kind === 'folder' ? 0 : 1;
    const bf = b.kind === 'folder' ? 0 : 1;
    if (af !== bf) return af - bf;
    const an = a.name.toLowerCase();
    const bn = b.name.toLowerCase();
    return an < bn ? -1 : an > bn ? 1 : 0;
  });
}

function FileKindIcon({ name }: { name: string }) {
  const lower = name.toLowerCase();
  if (/\.(?:csv|tsv|xlsx?|ods)$/.test(lower)) {
    return <FileSpreadsheet size={14} className="finder-icon finder-icon-file" aria-hidden="true" />;
  }
  if (/\.(?:r|rmd|py|ipynb|js|ts|sql|json|sh)$/.test(lower)) {
    return <FileCode2 size={14} className="finder-icon finder-icon-file" aria-hidden="true" />;
  }
  return <FileText size={14} className="finder-icon finder-icon-file" aria-hidden="true" />;
}

function TreeItems({ node, level }: { node: TreeNode; level: number }) {
  return (
    <>
      {sortedChildren(node).map((child) => {
        const isFolder = child.kind === 'folder';
        return (
          <li
            key={child.name}
            role="treeitem"
            aria-level={level}
            aria-expanded={isFolder ? true : undefined}
            aria-selected={false}
            className={`tree-item ${isFolder ? 'tree-folder' : 'tree-file'}`}
          >
            <div className="tree-row">
              {isFolder ? (
                level <= 2 ? (
                  <FolderOpen size={14} className="finder-icon finder-icon-folder" aria-hidden="true" />
                ) : (
                  <Folder size={14} className="finder-icon finder-icon-folder" aria-hidden="true" />
                )
              ) : (
                <FileKindIcon name={child.name} />
              )}
              <span className="tree-label truncate">{child.name}</span>
              {child.kind === 'ally_pdf' && <span className="tree-tag">PDF</span>}
            </div>
            {isFolder && (
              <ul role="group" className="tree-group">
                <TreeItems node={child} level={level + 1} />
              </ul>
            )}
          </li>
        );
      })}
    </>
  );
}

function rootLabel(cfg: PreviewConfig): string {
  if (cfg.destinationMode === 'google_drive') return cfg.googleDriveFolderName || 'Google Drive folder';
  if (cfg.destinationMode === 'local_fsaa') return cfg.fsaaFolderName || 'Selected local folder';
  return safeRootSubfolder(cfg.downloadsSubfolder || 'UCL_Moodle_Sync');
}

export const FolderTreePreview: React.FC<{ config: PreviewConfig }> = ({ config }) => {
  const {
    namingPreset,
    fileFormatMode,
    normalizeFilenames,
    yearGrouping,
    readingsLayout,
    destinationMode,
    downloadsSubfolder,
    fsaaFolderName,
    googleDriveFolderName,
    generateIndexMd,
    includeAssignmentFeedback,
  } = config;

  const result = useMemo(() => {
    try {
      const files = buildFolderPreviewPaths({
        namingPreset,
        fileFormatMode,
        normalizeFilenames,
        yearGrouping,
        readingsLayout,
        destinationMode,
        downloadsSubfolder,
        generateIndexMd,
        includeAssignmentFeedback,
      });
      return { tree: buildTree(files), error: null as string | null };
    } catch (err) {
      return { tree: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [
    namingPreset,
    fileFormatMode,
    normalizeFilenames,
    yearGrouping,
    readingsLayout,
    destinationMode,
    downloadsSubfolder,
    generateIndexMd,
    includeAssignmentFeedback,
  ]);

  const label = rootLabel({
    namingPreset,
    fileFormatMode,
    normalizeFilenames,
    yearGrouping,
    readingsLayout,
    destinationMode,
    downloadsSubfolder,
    fsaaFolderName,
    googleDriveFolderName,
  });

  return (
    <div className="folder-preview" data-testid="folder-preview">
      {result.tree ? (
        <ul role="tree" aria-label="Folder structure preview" className="tree-root">
          <li role="treeitem" aria-level={1} aria-expanded aria-selected={false} className="tree-item tree-folder">
            <div className="tree-row tree-row-root">
              <FolderOpen size={14} className="finder-icon finder-icon-root" aria-hidden="true" />
              <span className="tree-label truncate">{label}</span>
            </div>
            <ul role="group" className="tree-group">
              <TreeItems node={result.tree} level={2} />
            </ul>
          </li>
        </ul>
      ) : (
        <p className="muted" role="status" style={{ margin: 0 }}>
          Preview unavailable right now. Your settings are still saved and apply to the next sync.
        </p>
      )}
    </div>
  );
};
