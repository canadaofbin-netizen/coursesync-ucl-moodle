import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/shared/constants';

vi.mock('../../src/core/smartHierarchy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/smartHierarchy')>();
  return {
    ...actual,
    buildSmartCourseRoot: vi.fn(() => {
      throw new Error('not implemented');
    }),
  };
});

import { FolderTreePreview } from '../../src/ui/options/FolderTreePreview';

describe('FolderTreePreview', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('falls back to a short message when the organizer throws', async () => {
    await act(async () => {
      root.render(<FolderTreePreview config={{ ...DEFAULT_CONFIG, namingPreset: 'smart_hierarchy' }} />);
    });
    expect(container.querySelector('[role="tree"]')).toBeNull();
    expect(container.textContent).toContain('Preview unavailable');
  });

  it('still renders legacy presets (which do not use the smart builder) as an accessible tree', async () => {
    await act(async () => {
      root.render(<FolderTreePreview config={{ ...DEFAULT_CONFIG, namingPreset: 'clean_mirror' }} />);
    });
    const tree = container.querySelector('[role="tree"]');
    expect(tree?.getAttribute('aria-label')).toBe('Folder structure preview');
    expect(container.querySelectorAll('[role="treeitem"]').length).toBeGreaterThan(5);
    expect(container.textContent).toContain('UCL_Moodle_Sync/');
  });

  it('reflects destination root label, INDEX.md and feedback switches', async () => {
    await act(async () => {
      root.render(
        <FolderTreePreview
          config={{
            ...DEFAULT_CONFIG,
            namingPreset: 'clean_mirror',
            destinationMode: 'local_fsaa',
            fsaaFolderName: null,
            generateIndexMd: true,
            includeAssignmentFeedback: false,
          }}
        />
      );
    });
    expect(container.textContent).toContain('Selected local folder/');
    expect(container.textContent).toContain('INDEX.md');
    expect(container.textContent).toContain('00_COURSE_MATERIALS_MASTER_MANIFEST.md');
    expect(container.textContent).not.toContain('Feedback');
    expect(container.textContent).toContain('Student Handbook.pdf');

    await act(async () => {
      root.render(
        <FolderTreePreview
          config={{
            ...DEFAULT_CONFIG,
            namingPreset: 'clean_mirror',
            destinationMode: 'google_drive',
            googleDriveFolderName: null,
            generateIndexMd: false,
            includeAssignmentFeedback: true,
          }}
        />
      );
    });
    expect(container.textContent).toContain('Google Drive folder/');
    expect(container.textContent).not.toContain('INDEX.md');
    expect(container.textContent).toContain('Feedback/');
  });
});

describe('buildFolderPreviewPaths path limits', () => {
  it('uses the same limits as the real adapters', async () => {
    const { previewPathLimits } = await import('../../src/ui/options/FolderTreePreview');
    const { DownloadsAdapter } = await import('../../src/storage/downloadsAdapter');
    const { FsaaAdapter } = await import('../../src/storage/fsaaAdapter');
    const transport = { downloadBlob: vi.fn(), setDownloadsUi: vi.fn(), searchDownloadExists: vi.fn() };
    for (const sub of ['UCL_Moodle_Sync', 'A', 'A very long downloads subfolder name for testing purposes indeed']) {
      const real = new DownloadsAdapter(sub, transport);
      expect(previewPathLimits('downloads', sub)).toEqual({
        maxRelativePathLength: real.maxRelativePathLength,
        maxSegmentLength: real.maxSegmentLength,
      });
    }
    const fsaa = new FsaaAdapter(null);
    expect(previewPathLimits('local_fsaa', undefined)).toEqual({
      maxRelativePathLength: fsaa.maxRelativePathLength,
      maxSegmentLength: fsaa.maxSegmentLength,
    });
    expect(previewPathLimits('google_drive', undefined)).toEqual({ maxRelativePathLength: 170, maxSegmentLength: 90 });
  });
});
