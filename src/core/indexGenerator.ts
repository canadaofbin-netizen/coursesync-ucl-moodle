import type { DiscoveredCourse, SyncJournalEntry } from '../shared/types';
import { computeStringSha256 } from './streamPipeline';

export interface GeneratedMarkdownDoc {
  relativePath: string;
  content: string;
  inventoryHash: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeMarkdownCodeCell(val: string): string {
  return val.replace(/\|/g, '\\|').replace(/`/g, "'");
}

/**
 * Builds deterministic per-course `INDEX.md` with an inventory-only hash
 * (excluding volatile timestamps so unchanged days skip rewriting the file).
 */
export function buildCourseIndexMarkdown(
  course: DiscoveredCourse,
  courseRootFolder: string,
  entries: SyncJournalEntry[],
  /** Academic year resolved from the user's override / course start date (falls back to the title year). */
  options: { academicYear?: string | null } = {}
): GeneratedMarkdownDoc {
  const academicYear = options.academicYear || course.academicYear || 'unknown';
  const synced = entries
    .filter((e) => e.originalSynced && e.relativePath)
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const lines: string[] = [
    '---',
    'type: course_index',
    `course_code: ${course.primaryCode}`,
    `course_id: ${course.id}`,
    `academic_year: ${academicYear}`,
    'status: active',
    '---',
    '',
    `# ${course.fullname}`,
    '',
    `> **Course Code**: \`${course.primaryCode}\` | **Moodle ID**: \`${course.id}\` | **Synced Files**: ${synced.length}`,
    '',
    '## Directory Inventory',
    '',
    '| Relative Path | Size | Ally PDF | SHA-256 (Prefix) |',
    '| :--- | ---: | :---: | :--- |',
  ];

  const fingerprintParts: string[] = [
    `course:${course.id}:${course.fullname}:${course.primaryCode}:${academicYear}`,
  ];

  for (const e of synced) {
    const relFromCourse = e.relativePath.startsWith(`${courseRootFolder}/`)
      ? e.relativePath.slice(courseRootFolder.length + 1)
      : e.relativePath;
    const shaPrefix = e.sha256 ? `\`${e.sha256.slice(0, 12)}\`` : '*(legacy)*';
    // PDF unification: the Ally PDF IS the stored file (relativePath === allyRelativePath)
    const unifiedAlly = Boolean(e.allyRelativePath && e.allyRelativePath === e.relativePath);
    const allyBadge = unifiedAlly
      ? 'PDF (Ally)'
      : e.allyPdfStatus === 'synced'
        ? 'Yes'
        : e.allyPdfStatus === 'skipped_native_pdf'
          ? 'Native PDF'
          : e.allyPdfStatus === 'pending_retry'
            ? 'Pending'
            : '-';
    lines.push(`| \`${escapeMarkdownCodeCell(relFromCourse)}\` | ${formatBytes(e.bytesWritten)} | ${allyBadge} | ${shaPrefix} |`);
    fingerprintParts.push(
      `${e.relativePath}|${e.bytesWritten}|${e.sha256 ?? ''}|${e.allyPdfStatus}|${e.allyRelativePath ?? ''}|${e.allySha256 ?? ''}`
    );

    if (e.allyPdfStatus === 'synced' && e.allyRelativePath && !unifiedAlly) {
      const allyRel = e.allyRelativePath.startsWith(`${courseRootFolder}/`)
        ? e.allyRelativePath.slice(courseRootFolder.length + 1)
        : e.allyRelativePath;
      lines.push(
        `| \`${escapeMarkdownCodeCell(allyRel)}\` | *(Ally PDF)* | Tagged | ${e.allySha256 ? `\`${e.allySha256.slice(0, 12)}\`` : '-'} |`
      );
    }
  }

  return {
    relativePath: `${courseRootFolder}/INDEX.md`,
    content: lines.join('\n') + '\n',
    inventoryHash: computeStringSha256(fingerprintParts.join('\n')),
  };
}

/**
 * Builds deterministic master `INDEX.md` and `99_System_and_Reports/00_COURSE_MATERIALS_MASTER_MANIFEST.md`.
 */
export function buildMasterIndexAndManifest(
  courses: Array<{ course: DiscoveredCourse; rootFolder: string; effectiveCategory?: 'credit' | 'support' }>,
  allEntries: SyncJournalEntry[],
  nowIso = new Date().toISOString()
): { masterIndex: GeneratedMarkdownDoc; masterManifest: GeneratedMarkdownDoc } {
  const synced = allEntries
    .filter((e) => e.originalSynced && e.relativePath)
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const totalBytes = synced.reduce((acc, e) => acc + e.bytesWritten, 0);
  const inventoryFingerprint = computeStringSha256(
    synced
      .map(
        (e) =>
          `${e.relativePath}|${e.courseId}|${e.bytesWritten}|${e.sha256 ?? ''}|${e.allyPdfStatus}|${e.allyRelativePath ?? ''}|${e.allySha256 ?? ''}`
      )
      .join('\n') +
      '\n' +
      courses
        .map(
          (c) =>
            `${c.course.id}:${c.rootFolder}:${c.effectiveCategory ?? c.course.categoryType}:${c.course.cleanTitle}`
        )
        .join('\n')
  );

  const credit = courses.filter((c) => (c.effectiveCategory ?? c.course.categoryType) === 'credit');
  const support = courses.filter((c) => (c.effectiveCategory ?? c.course.categoryType) === 'support');

  const masterLines: string[] = [
    '---',
    'type: hub_index',
    'domain: ucl',
    'status: active',
    '---',
    '',
    '# UCL Moodle Sync Master Hub',
    '',
    `Synced courses: **${courses.length}** | Tracked materials: **${synced.length}** | Volume: **${formatBytes(totalBytes)}**`,
    '',
    '## Credit Courses',
    '',
  ];

  for (const { course, rootFolder } of credit) {
    const count = synced.filter((e) => e.courseId === course.id).length;
    masterLines.push(`- [[${rootFolder}/INDEX|${rootFolder}]] — ${course.cleanTitle} (${count} files)`);
  }

  if (support.length > 0) {
    masterLines.push('', '## Departmental & Support Modules', '');
    for (const { course, rootFolder } of support) {
      const count = synced.filter((e) => e.courseId === course.id).length;
      masterLines.push(`- [[${rootFolder}/INDEX|${rootFolder}]] — ${course.cleanTitle} (${count} files)`);
    }
  }

  masterLines.push(
    '',
    '## System Reports',
    '',
    '- `99_System_and_Reports/00_COURSE_MATERIALS_MASTER_MANIFEST.md` — SHA-256 verification manifest'
  );

  const manifestLines: string[] = [
    '# UCL Course Materials Master Manifest',
    '',
    `- **Generated At**: ${nowIso}`,
    `- **Total Synced Resources**: ${synced.length}`,
    `- **Total Volume**: ${formatBytes(totalBytes)} (${totalBytes.toLocaleString('en-US')} bytes)`,
    '',
    '| Relative Path | Size | SHA-256 Checksum |',
    '| :--- | ---: | :--- |',
  ];

  for (const e of synced) {
    manifestLines.push(
      `| \`${escapeMarkdownCodeCell(e.relativePath)}\` | ${e.bytesWritten.toLocaleString('en-US')} B | \`${e.sha256 ?? 'legacy_import'}\` |`
    );
    if (e.allyPdfStatus === 'synced' && e.allyRelativePath && e.allyRelativePath !== e.relativePath) {
      manifestLines.push(
        `| \`${escapeMarkdownCodeCell(e.allyRelativePath)}\` | *(Ally PDF)* | \`${e.allySha256 ?? ''}\` |`
      );
    }
  }

  return {
    masterIndex: {
      relativePath: 'INDEX.md',
      content: masterLines.join('\n') + '\n',
      inventoryHash: inventoryFingerprint,
    },
    masterManifest: {
      relativePath: '99_System_and_Reports/00_COURSE_MATERIALS_MASTER_MANIFEST.md',
      content: manifestLines.join('\n') + '\n',
      inventoryHash: inventoryFingerprint,
    },
  };
}
