import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, INITIAL_PROGRESS } from '../../src/shared/constants';
import { clearAllDbStores } from '../../src/shared/db';
import { resolveAcademicYearFolder } from '../../src/core/smartHierarchy';
import type { DiscoveredCourse, SyncConfig, UiToSwMessage } from '../../src/shared/types';
import { PREVIEW_SAMPLE_COURSES } from '../../src/ui/options/FolderTreePreview';
import { OptionsApp } from '../../src/ui/options/OptionsApp';
import { PopupApp } from '../../src/ui/popup/PopupApp';

describe('PopupApp & OptionsApp UI integration', () => {
  let container: HTMLDivElement;
  let root: Root;
  let sentMessages: UiToSwMessage[];
  let mockConfig: SyncConfig;

  beforeEach(async () => {
    await clearAllDbStores();
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    sentMessages = [];
    mockConfig = { ...DEFAULT_CONFIG };

    const sendMessage = vi.fn(async (msg: UiToSwMessage) => {
      sentMessages.push(msg);
      if (msg.type === 'UI_GET_STATE') {
        return {
          config: mockConfig,
          progress: { ...INITIAL_PROGRESS, status: 'needs_folder_permission' },
          nextScheduledAt: Date.now() + 3600_000,
        };
      }
      if (msg.type === 'UI_SAVE_CONFIG') {
        mockConfig = { ...mockConfig, ...msg.patch };
        return { ok: true, config: mockConfig };
      }
      return { ok: true, config: mockConfig };
    });

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage,
        openOptionsPage: vi.fn(),
      },
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('PopupApp renders status, triggers Sync/Scan, and opens a full tab (never OS picker) for Mode C folder recovery', async () => {
    window.close = vi.fn();

    await act(async () => {
      root.render(<PopupApp />);
    });

    expect(container.textContent).toContain('CourseSync');
    expect(container.textContent).toContain('Local folder access needed');

    const authBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Authorize Folder in Tab')
    );
    expect(authBtn).toBeDefined();

    await act(async () => {
      authBtn!.click();
    });

    expect(sentMessages).toContainEqual({
      type: 'UI_OPEN_RECOVERY_TAB',
      action: 'regrant-fsaa',
    });
    expect(sentMessages).toContainEqual({ type: 'UI_ACK_BADGE' });

    // Quick-open destination folder button
    const folderBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Folder'
    );
    expect(folderBtn).toBeDefined();
    await act(async () => {
      folderBtn!.click();
    });
    expect(sentMessages).toContainEqual({ type: 'UI_OPEN_DESTINATION' });
  });

  it('OptionsApp renders ?action=regrant-fsaa banner, all 5 ARIA tabs, keyboard-accessible radio cards, and Copy Log', async () => {
    window.history.replaceState(null, '', '/options/index.html?action=regrant-fsaa');

    await act(async () => {
      root.render(<OptionsApp />);
    });

    // Regrant recovery banner + 3 clean storage options + zero internal spec jargon
    expect(container.textContent).toContain('Local folder permission needed');
    expect(container.textContent).toContain('Downloads subfolder');
    expect(container.textContent).not.toContain('Active in Phase 1');
    expect(container.textContent).not.toContain('Mode B');
    expect(container.textContent).toContain('Custom local folder');
    expect(container.textContent).toContain('Google Drive');

    // WCAG ARIA tablist + radio cards
    expect(container.querySelector('[role="tablist"]')).not.toBeNull();
    expect(container.querySelectorAll('[role="tab"]').length).toBe(5);
    expect(container.querySelectorAll('[role="radio"]').length).toBeGreaterThanOrEqual(3);

    // Switch to Files tab and confirm the clean built-in folder preview + 2 toggles
    const orgTab = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Files'
    );
    await act(async () => {
      orgTab!.click();
    });
    expect(container.textContent).toContain('Folder structure');
    expect(container.textContent).toContain('Keep original slides (.pptx / .docx) alongside PDF');
    expect(container.textContent).toContain('Group courses by term');
    expect(container.querySelector('[role="tree"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Clean Moodle mirror');
    expect(container.textContent).not.toContain('UCL strict');

    // Switch to Log tab and confirm Copy Log button
    const logsTab = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Log'
    );
    await act(async () => {
      logsTab!.click();
    });
    expect(container.textContent).toContain('Copy Log');

    // Switch to Schedule tab, confirm wake explanation, and save 06:00
    const schedTab = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Schedule')
    );
    await act(async () => {
      schedTab!.click();
    });
    expect(container.textContent).toContain('asleep at 08:00');
    const btn0600 = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '06:00');
    await act(async () => {
      btn0600!.click();
    });
    expect(sentMessages).toContainEqual({ type: 'UI_SAVE_CONFIG', patch: { dailyTime: '06:00' } });
  });

  it('PopupApp still applies config & nextScheduledAt if a session PROGRESS update arrives while UI_GET_STATE is in flight', async () => {
    let resolveState!: (val: unknown) => void;
    const storageListeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];
    const customConfig: SyncConfig = {
      ...DEFAULT_CONFIG,
      downloadsSubfolder: 'My_Custom_UCL_Folder',
    };

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn((msg: UiToSwMessage) => {
          if (msg.type === 'UI_GET_STATE') {
            return new Promise((resolve) => {
              resolveState = resolve;
            });
          }
          return Promise.resolve({ ok: true });
        }),
        openOptionsPage: vi.fn(),
      },
      storage: {
        onChanged: {
          addListener: (fn: (changes: Record<string, unknown>, area: string) => void) =>
            storageListeners.push(fn),
          removeListener: vi.fn(),
        },
      },
    };

    await act(async () => {
      root.render(<PopupApp />);
    });

    // Mid-flight session progress event arrives BEFORE UI_GET_STATE resolves
    await act(async () => {
      for (const l of storageListeners) {
        l(
          {
            coursesync_progress_v1: {
              newValue: {
                ...INITIAL_PROGRESS,
                status: 'up_to_date',
                newFilesCount: 3,
                finishedAt: Date.now(),
              },
            },
          },
          'session'
        );
      }
    });

    // Now UI_GET_STATE resolves with the real custom config (and stale earlier progress)
    await act(async () => {
      resolveState({
        config: customConfig,
        progress: { ...INITIAL_PROGRESS, status: 'running', completedItems: 1, totalItems: 3 },
        nextScheduledAt: Date.now() + 3600_000,
      });
    });

    // Config MUST have been applied (not discarded back to DEFAULT_CONFIG!), while newer up_to_date progress wins
    expect(container.textContent).toContain('Downloads/My_Custom_UCL_Folder/');
    expect(container.textContent).toContain('Up to Date');
  });
});

describe('OptionsApp Files & Courses tabs (smart hierarchy, file format, preview)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let sentMessages: UiToSwMessage[];
  let mockConfig: SyncConfig;

  const demoCourse = (over: Partial<DiscoveredCourse>): DiscoveredCourse => ({
    id: 1,
    fullname: 'BASC0047_26-27: Machine Reasoning (Term 1)',
    shortname: 'BASC0047_26-27',
    viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=1',
    courseCategory: 'BASc',
    hidden: false,
    isInProgress: true,
    codes: ['BASC0047'],
    primaryCode: 'BASC0047',
    academicYear: '26/27',
    cleanTitle: 'Machine Reasoning',
    categoryType: 'credit',
    term: 'term_1',
    startDate: null,
    endDate: null,
    ...over,
  });

  const checkboxByLabel = (text: string) =>
    Array.from(container.querySelectorAll('label'))
      .find((l) => l.textContent?.includes(text))
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]');

  const previewText = () => container.querySelector('[data-testid="folder-preview"]')?.textContent ?? '';

  const render = async (tab: 'Files' | 'Courses') => {
    await act(async () => {
      root.render(<OptionsApp />);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>(tab === 'Files' ? '#tab-organization' : '#tab-courses')!.click();
    });
  };

  const savedPatches = () =>
    sentMessages.flatMap((m) => (m.type === 'UI_SAVE_CONFIG' ? [m.patch] : []));

  beforeEach(async () => {
    await clearAllDbStores();
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.history.replaceState(null, '', '/options/index.html');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    sentMessages = [];
    mockConfig = { ...DEFAULT_CONFIG };

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          sentMessages.push(msg);
          if (msg.type === 'UI_GET_STATE') {
            return { config: mockConfig, progress: { ...INITIAL_PROGRESS }, nextScheduledAt: null };
          }
          if (msg.type === 'UI_SAVE_CONFIG') {
            mockConfig = { ...mockConfig, ...msg.patch };
          }
          if (msg.type === 'UI_SET_COURSE_PREF') {
            const prev = mockConfig.coursePreferences[msg.courseId] ?? {
              courseId: msg.courseId,
              enabled: true,
            };
            mockConfig = {
              ...mockConfig,
              coursePreferences: {
                ...mockConfig.coursePreferences,
                [msg.courseId]: { ...prev, ...msg.pref, courseId: msg.courseId },
              },
            };
          }
          return { ok: true, config: mockConfig };
        }),
        openOptionsPage: vi.fn(),
      },
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('Files tab shows live folder preview and only 2 toggles (keep original slides + group by term)', async () => {
    await render('Files');

    expect(container.querySelector('[role="tree"]')).not.toBeNull();
    expect(container.querySelectorAll('#panel-organization input[type="checkbox"]').length).toBe(2);
    expect(container.textContent).not.toContain('Recommended');
    expect(container.textContent).not.toContain('Readings layout');
    expect(container.textContent).not.toContain('Candidate number');

    const unified = previewText();
    expect(unified).not.toContain('.pptx');
    expect(unified).not.toContain('_Ally.pdf');
    expect(unified).toContain(resolveAcademicYearFolder(PREVIEW_SAMPLE_COURSES[0], undefined, Date.now()));
    expect(unified).toContain(resolveAcademicYearFolder(PREVIEW_SAMPLE_COURSES[1], undefined, Date.now()));

    const keepOriginals = checkboxByLabel('Keep original slides');
    expect(keepOriginals?.checked).toBe(false);
    await act(async () => {
      keepOriginals!.click();
    });
    expect(savedPatches()).toContainEqual({ fileFormatMode: 'keep_both' });
    expect(savedPatches().some((p) => 'allyEnabled' in p || 'allyAlwaysKeepCopy' in p)).toBe(false);
    expect(previewText()).toContain('.pptx');
    expect(previewText()).toContain('_Ally.pdf');

    await act(async () => {
      keepOriginals!.click();
    });
    expect(savedPatches()).toContainEqual({ fileFormatMode: 'pdf_unified' });
    expect(previewText()).not.toContain('.pptx');

    const groupByTerm = checkboxByLabel('Group courses by term');
    expect(groupByTerm?.checked).toBe(false);
    await act(async () => {
      groupByTerm!.click();
    });
    expect(savedPatches()).toContainEqual({ yearGrouping: 'year_and_term' });
    expect(previewText()).toContain('Term 1');

    await act(async () => {
      groupByTerm!.click();
    });
    expect(savedPatches()).toContainEqual({ yearGrouping: 'academic_year' });
    expect(previewText()).not.toContain('Term 1');
  });

  it('Courses tab shows a clean checklist grouped by year/hubs with zero Group/Year dropdown clutter', async () => {
    mockConfig = {
      ...DEFAULT_CONFIG,
      yearGrouping: 'academic_year',
      discoveredCourses: [
        demoCourse({}),
        demoCourse({
          id: 2,
          primaryCode: 'COMP0002',
          codes: ['COMP0002'],
          cleanTitle: 'Programming',
          academicYear: '26/27',
        }),
        demoCourse({
          id: 3,
          primaryCode: 'PALSTUT2',
          codes: ['PALSTUT2'],
          cleanTitle: 'Support Hub',
          academicYear: '26/27',
          categoryType: 'support',
        }),
      ],
      coursePreferences: { 2: { courseId: 2, enabled: true, academicYearOverride: '24/25' } },
    };
    await render('Courses');

    expect(container.querySelector('select[aria-label="Category for BASC0047"]')).toBeNull();
    expect(container.querySelector('select[aria-label="Academic year for BASC0047"]')).toBeNull();
    expect(container.querySelector('select[aria-label="Term for BASC0047"]')).toBeNull();
    expect(Array.from(container.querySelectorAll('th')).map((th) => th.textContent)).toEqual([
      'Sync',
      'Code',
      'Course',
      'Sync',
      'Code',
      'Course',
      'Sync',
      'Code',
      'Course',
    ]);
    expect(container.textContent).toContain('Academic Year 24/25');
    expect(container.textContent).toContain('Academic Year 26/27');
    expect(container.textContent).toContain('Department & Hubs');
    expect(container.textContent).toContain('3 of 3 selected');

    const box = container.querySelector<HTMLInputElement>('input[aria-label="Sync BASC0047 Machine Reasoning"]');
    expect(box?.checked).toBe(true);
    await act(async () => {
      box!.click();
    });
    expect(sentMessages).toContainEqual({
      type: 'UI_SET_COURSE_PREF',
      courseId: 1,
      pref: { enabled: false },
    });
  });

  it('Courses tab shows Term selector only when Group courses by term is enabled', async () => {
    mockConfig = {
      ...DEFAULT_CONFIG,
      yearGrouping: 'year_and_term',
      discoveredCourses: [
        demoCourse({}),
        demoCourse({
          id: 2,
          primaryCode: 'COMP0002',
          codes: ['COMP0002'],
          cleanTitle: 'Principles of Programming',
          academicYear: '25/26',
          term: null,
        }),
      ],
      coursePreferences: {},
    };
    await render('Courses');

    const termSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Term for BASC0047"]');
    expect(termSelect).not.toBeNull();
    expect(Array.from(termSelect!.options).map((o) => o.textContent)).toEqual([
      'Auto (Term 1)',
      'Term 1',
      'Term 2',
      'Term 3',
      'Full Year',
    ]);

    await act(async () => {
      termSelect!.value = 'term_2';
      termSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(sentMessages).toContainEqual({
      type: 'UI_SET_COURSE_PREF',
      courseId: 1,
      pref: { termOverride: 'term_2' },
    });

    await act(async () => {
      termSelect!.value = '';
      termSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(sentMessages).toContainEqual({
      type: 'UI_SET_COURSE_PREF',
      courseId: 1,
      pref: { termOverride: null },
    });
  });
});

describe('PopupApp single action & per-course summary', () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('shows only Sync Now (no Scan Preview) and 1 clean row per synced course without file sizes', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          if (msg.type === 'UI_GET_STATE') {
            return {
              config: { ...DEFAULT_CONFIG },
              progress: {
                ...INITIAL_PROGRESS,
                status: 'up_to_date',
                mode: 'sync',
                newFilesCount: 3,
                bytesDownloaded: 5_242_880,
                lastSuccessAt: Date.now(),
                courseSummaries: [
                  { courseId: 104, courseCode: 'PALSTUT2', courseTitle: 'Support Hub', newFilesCount: 0 },
                  { courseId: 101, courseCode: 'BASC0047', courseTitle: 'Machine Reasoning', newFilesCount: 3 },
                ],
              },
              nextScheduledAt: null,
            };
          }
          return { ok: true };
        }),
        openOptionsPage: vi.fn(),
      },
    };

    await act(async () => {
      root.render(<PopupApp />);
    });

    const text = container.textContent ?? '';
    expect(text).toContain('Sync Now');
    expect(text).not.toContain('Scan Preview');
    expect(text).toContain('Synced courses');
    expect(text).toContain('3 new files');
    expect(text).not.toContain('MB');
    expect(text).not.toContain('KB');

    const rows = Array.from(container.querySelectorAll('.file-list li')).map((li) => li.textContent ?? '');
    expect(rows.length).toBe(2);
    // Courses with new files are sorted first
    expect(rows[0]).toContain('BASC0047');
    expect(rows[0]).toContain('Machine Reasoning');
    expect(rows[0]).toContain('3 new');
    expect(rows[1]).toContain('PALSTUT2');
    expect(rows[1]).toContain('Up to date');
  });
});
