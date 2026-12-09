import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildCourseRootFolder,
  buildStrictFilename,
  organizeItemPath,
} from '../../src/core/fileOrganizer';
import {
  buildCourseIndexMarkdown,
  buildMasterIndexAndManifest,
} from '../../src/core/indexGenerator';
import { clearAllDbStores, recordCandidateCopy } from '../../src/shared/db';
import type { DiscoveredCourse, DiscoveredItem, SyncJournalEntry } from '../../src/shared/types';
import { FsaaAdapter } from '../../src/storage/fsaaAdapter';

const sampleCourse: DiscoveredCourse = {
  id: 62594,
  fullname: 'PALS0045: Intermediate Statistical Methods 26/27',
  shortname: 'PALS0045_26-27',
  viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=62594',
  courseCategory: 'PALS',
  hidden: false,
  isInProgress: true,
  codes: ['PALS0045'],
  primaryCode: 'PALS0045',
  academicYear: '26/27',
  cleanTitle: 'Intermediate Statistical Methods',
  categoryType: 'credit',
};

describe('fileOrganizer, indexGenerator & FsaaAdapter data-loss safety', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  it('nests /mod/folder items in Clean Moodle Mirror default preset so week7.html never collides with section resource', () => {
    const root = buildCourseRootFolder(sampleCourse, 'clean_mirror', 1, 0);
    expect(root).toBe('PALS0045 - Intermediate Statistical Methods');

    const folderItem: DiscoveredItem = {
      resourceKey: 'url:/pluginfile.php/1/mod_folder/content/0/week7.html',
      rid: null,
      courseId: 62594,
      sectionNumber: 7,
      sectionTitle: 'Week 7: Mixed Models',
      kind: 'folder_file',
      activityName: 'week7.html',
      folderName: 'Week 7 Practical Materials',
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/pluginfile.php/1/mod_folder/content/0/week7.html',
      allyContentHash: null,
    };
    const resourceItem: DiscoveredItem = {
      ...folderItem,
      resourceKey: 'rid:9316320',
      rid: '9316320',
      kind: 'resource',
      folderName: null,
    };

    const planFolder = organizeItemPath({
      course: sampleCourse,
      courseRootFolder: root,
      item: folderItem,
      resolvedFilename: 'week7.html',
      preset: 'clean_mirror',
      candidateNumber: '',
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: 130,
      maxSegmentLength: 65,
    });
    const planRes = organizeItemPath({
      course: sampleCourse,
      courseRootFolder: root,
      item: resourceItem,
      resolvedFilename: 'week7.html',
      preset: 'clean_mirror',
      candidateNumber: '',
      allyAlwaysKeepCopy: false,
      maxRelativePathLength: 130,
      maxSegmentLength: 65,
    });

    expect(planFolder.relativePath).not.toBe(planRes.relativePath);
    expect(planFolder.relativePath).toContain('Week 7 Practical Materials');
  });

  it('deduplicates week/course tokens and preserves STEM dataset extensions in UCL Strict mode', () => {
    expect(buildStrictFilename('PALS0045 Week 5.pptx', 'PALS0045', 5)).toBe('PALS0045_Week_05.pptx');
    expect(buildStrictFilename('MaglioPolmanExp1.csv', 'PALS0045', 2)).toBe('MaglioPolmanExp1.csv');
    expect(buildStrictFilename('Week3_homework_blank.Rmd', 'PALS0045', 3)).toBe('Week3_homework_blank.Rmd');
    expect(buildStrictFilename('lab_results.RData', 'PALS0045', 3)).toBe('lab_results.RData');
  });

  it('produces identical dirty-hash for INDEX.md & master manifest across timestamps when inventory is unchanged', () => {
    const entries: SyncJournalEntry[] = [
      {
        resourceKey: 'rid:1',
        rid: '1',
        courseId: 62594,
        s3ObjectKey: null,
        etag: '"e1"',
        lastModified: null,
        httpContentLength: 500,
        finalFilename: 'Week 1.pptx',
        relativePath: '01_PALS0045/02_Lectures/Week_01/PALS0045_Week_01.pptx',
        sha256: 'abc123def456',
        bytesWritten: 500,
        originalSynced: true,
        allyPdfStatus: 'synced',
        allyRetryCount: 0,
        allyRelativePath: '01_PALS0045/02_Lectures/Week_01/PALS0045_Week_01.pdf',
        allySha256: 'fed654cba321',
        syncedAt: 1000,
        lastCheckedAt: 1000,
        source: 'live',
      },
    ];

    const idx1 = buildCourseIndexMarkdown(sampleCourse, '01_PALS0045', entries);
    const idx2 = buildCourseIndexMarkdown(sampleCourse, '01_PALS0045', entries);
    expect(idx1.inventoryHash).toBe(idx2.inventoryHash);

    const m1 = buildMasterIndexAndManifest([{ course: sampleCourse, rootFolder: '01_PALS0045' }], entries, '2026-12-08T08:00:00Z');
    const m2 = buildMasterIndexAndManifest([{ course: sampleCourse, rootFolder: '01_PALS0045' }], entries, '2026-12-09T08:00:00Z');
    expect(m1.masterManifest.inventoryHash).toBe(m2.masterManifest.inventoryHash);
  });

  it('CRITICAL DATA-LOSS GUARD: FsaaAdapter.createIfNotExistsStream NEVER overwrites existing Candidate Number coursework and calls writable.abort() on mid-stream failure', async () => {
    const files = new Map<string, Uint8Array>([
      ['ABCD1.Rmd', new TextEncoder().encode('# My edited graded homework answers')],
    ]);

    const abortSpy = vi.fn().mockResolvedValue(undefined);
    const closeSpy = vi.fn().mockResolvedValue(undefined);
    const writeSpy = vi.fn();

    const fakeDirHandle = {
      name: 'Root',
      queryPermission: vi.fn().mockResolvedValue('granted'),
      getDirectoryHandle: vi.fn().mockImplementation(async () => fakeDirHandle),
      getFileHandle: vi.fn().mockImplementation(async (name: string, opts?: { create?: boolean }) => {
        if (!opts?.create && !files.has(name)) {
          throw new DOMException('NotFound', 'NotFoundError');
        }
        return {
          name,
          getFile: async () => new Blob([(files.get(name) ?? new Uint8Array(0)) as BlobPart]),
          createWritable: async () => ({
            write: writeSpy,
            close: closeSpy,
            abort: abortSpy,
          }),
        };
      }),
    } as unknown as FileSystemDirectoryHandle;

    const adapter = new FsaaAdapter(fakeDirHandle);

    // 1. Even if IDB was wiped, on-disk existence prevents overwriting ABCD1.Rmd
    const res1 = await adapter.createIfNotExistsStream('Homework/ABCD1.Rmd', {
      headerChunk: new TextEncoder().encode('# Blank template'),
      restStream: null,
      mimeType: 'text/plain',
    });
    expect(res1.skippedExisting).toBe(true);
    expect(writeSpy).not.toHaveBeenCalled();

    // 2. If IDB registry records the copy, it also skips cleanly
    await recordCandidateCopy({
      relativePath: 'Homework/ABCD1.docx',
      sourceResourceKey: 'rid:99',
      candidateNumber: 'ABCD1',
      createdAt: Date.now(),
    });
    const res2 = await adapter.createIfNotExistsStream('Homework/ABCD1.docx', {
      headerChunk: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
      restStream: null,
      mimeType: 'application/octet-stream',
    });
    expect(res2.skippedExisting).toBe(true);

    // 3. Mid-stream write failure MUST invoke writable.abort() to clean up .crswap temp file
    writeSpy.mockRejectedValueOnce(new Error('Disk full'));
    await expect(
      adapter.writeStream('Week_01/slides.pdf', {
        headerChunk: new TextEncoder().encode('%PDF-1.7'),
        restStream: null,
        mimeType: 'application/pdf',
      })
    ).rejects.toThrow('Disk full');
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).not.toHaveBeenCalled();
  });
});
