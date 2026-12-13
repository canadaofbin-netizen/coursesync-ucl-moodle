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

    // Switch to Files tab and confirm the three folder styles
    const orgTab = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Files'
    );
    await act(async () => {
      orgTab!.click();
    });
    expect(container.textContent).toContain('Smart hierarchy');
    expect(container.textContent).toContain('Clean Moodle mirror');
    expect(container.textContent).toContain('UCL strict');

    // Switch to Log tab and confirm Copy Log button
    const logsTab = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Log'
    );
    await act(async () => {
      logsTab!.click();
    });
    expect(container.textContent).toContain('Copy Log');

    // Switch to Schedule tab and save 06:00
    const schedTab = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Schedule')
    );
    await act(async () => {
      schedTab!.click();
    });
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

  const radioByTitle = (title: string) =>
    Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (r) => r.querySelector('strong')?.textContent?.trim() === title
    );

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
  let failSaves = false;

  beforeEach(async () => {
    await clearAllDbStores();
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.history.replaceState(null, '', '/options/index.html');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    sentMessages = [];
    mockConfig = { ...DEFAULT_CONFIG };
    failSaves = false;

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          sentMessages.push(msg);
          if (msg.type === 'UI_GET_STATE') {
            return { config: mockConfig, progress: { ...INITIAL_PROGRESS }, nextScheduledAt: null };
          }
          if (msg.type === 'UI_SAVE_CONFIG') {
            if (failSaves) return { ok: false, error: 'Save failed' };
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

  it('file format radio saves only fileFormatMode and the preview shows the PPT -> PDF effect', async () => {
    await render('Files');

    expect(radioByTitle('One PDF per document')?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[role="tree"]')).not.toBeNull();
    const unified = previewText();
    expect(unified).not.toContain('.pptx');
    expect(unified).not.toContain('_Ally.pdf');
    // Year folders come from the real smart hierarchy builder
    expect(unified).toContain(resolveAcademicYearFolder(PREVIEW_SAMPLE_COURSES[0], undefined, Date.now()));
    expect(unified).toContain(resolveAcademicYearFolder(PREVIEW_SAMPLE_COURSES[1], undefined, Date.now()));

    await act(async () => {
      radioByTitle('PDF + original')!.click();
    });
    expect(savedPatches()).toContainEqual({ fileFormatMode: 'keep_both' });
    expect(savedPatches().some((p) => 'allyEnabled' in p || 'allyAlwaysKeepCopy' in p)).toBe(false);
    expect(previewText()).toContain('.pptx');
    expect(previewText()).toContain('_Ally.pdf');

    await act(async () => {
      radioByTitle('Originals only')!.click();
    });
    expect(savedPatches()).toContainEqual({ fileFormatMode: 'originals_only' });
    expect(previewText()).toContain('.pptx');
    expect(previewText()).not.toContain('_Ally.pdf');
  });

  it('smart style shows term + readings controls; switching style shows the notice and keeps the ucl_strict side effect', async () => {
    await render('Files');

    const groupByTerm = checkboxByLabel('Group by term');
    expect(groupByTerm).toBeDefined();
    expect(radioByTitle('By week')?.getAttribute('aria-checked')).toBe('true');
    expect(radioByTitle('One folder, week tag')).toBeDefined();

    await act(async () => {
      groupByTerm!.click();
    });
    expect(savedPatches()).toContainEqual({ yearGrouping: 'year_and_term' });
    expect(previewText()).toContain('Term 1');

    await act(async () => {
      radioByTitle('One folder, week tag')!.click();
    });
    expect(savedPatches()).toContainEqual({ readingsLayout: 'flat_tagged' });

    expect(container.textContent).not.toContain('Files already synced stay where they are');
    await act(async () => {
      radioByTitle('UCL strict')!.click();
    });
    expect(savedPatches()).toContainEqual({ namingPreset: 'ucl_strict', generateIndexMd: true });
    expect(container.textContent).toContain('Files already synced stay where they are');
    // Smart-only controls disappear
    expect(checkboxByLabel('Group by term')).toBeUndefined();
    expect(radioByTitle('By week')).toBeUndefined();
  });

  it('tidy file names toggle is disabled with an explanation for ucl_strict', async () => {
    await render('Files');
    const tidy = checkboxByLabel('Tidy file names');
    expect(tidy?.disabled).toBe(false);
    expect(tidy?.checked).toBe(true);
    expect(container.textContent).toContain('keeps code and data names unchanged');

    await act(async () => {
      tidy!.click();
    });
    expect(savedPatches()).toContainEqual({ normalizeFilenames: false });

    await act(async () => {
      radioByTitle('UCL strict')!.click();
    });
    const tidyStrict = checkboxByLabel('Tidy file names');
    expect(tidyStrict?.disabled).toBe(true);
    expect(tidyStrict?.checked).toBe(false);
    expect(container.textContent).toContain('uses UCL strict naming');
  });

  it('Courses tab term and academic year selects send per-course overrides (smart hierarchy only)', async () => {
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

    expect(container.textContent).toContain('Academic Year 26/27');
    expect(container.textContent).toContain('Academic Year 25/26');

    const termSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Term for BASC0047"]');
    expect(termSelect).not.toBeNull();
    expect(termSelect!.options[0].textContent).toBe('Auto (Term 1)');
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

    const yearSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Academic year for COMP0002"]'
    );
    expect(yearSelect).not.toBeNull();
    const values = Array.from(yearSelect!.options).map((o) => o.value);
    expect(values).toContain('25/26');
    expect(values).toContain('26/27');
    await act(async () => {
      yearSelect!.value = '26/27';
      yearSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(sentMessages).toContainEqual({
      type: 'UI_SET_COURSE_PREF',
      courseId: 2,
      pref: { academicYearOverride: '26/27' },
    });
  });

  it('Courses tab hides term/year selects outside smart hierarchy', async () => {
    mockConfig = {
      ...DEFAULT_CONFIG,
      namingPreset: 'clean_mirror',
      discoveredCourses: [demoCourse({})],
    };
    await render('Courses');
    expect(container.querySelector('select[aria-label="Term for BASC0047"]')).toBeNull();
    expect(container.querySelector('select[aria-label="Academic year for BASC0047"]')).toBeNull();
  });

  it('Courses tab shows Term only with year_and_term grouping, and groups by override/detected year', async () => {
    mockConfig = {
      ...DEFAULT_CONFIG,
      yearGrouping: 'academic_year',
      discoveredCourses: [
        demoCourse({}),
        demoCourse({ id: 2, primaryCode: 'COMP0002', codes: ['COMP0002'], cleanTitle: 'Programming', academicYear: '26/27' }),
        demoCourse({ id: 3, primaryCode: 'PALSTUT2', codes: ['PALSTUT2'], cleanTitle: 'Support Hub', academicYear: '26/27', categoryType: 'support' }),
      ],
      coursePreferences: { 2: { courseId: 2, enabled: true, academicYearOverride: '24/25' } },
    };
    await render('Courses');
    expect(container.querySelector('select[aria-label="Term for BASC0047"]')).toBeNull();
    expect(Array.from(container.querySelectorAll('th')).some((th) => th.textContent === 'Term')).toBe(false);
    expect(container.textContent).not.toContain('Academic year and term decide');
    expect(container.querySelector('select[aria-label="Academic year for BASC0047"]')).not.toBeNull();
    // Override moves COMP0002 into its own year group; Support hubs stay in their own card
    expect(container.textContent).toContain('Academic Year 24/25');
    expect(container.textContent).toContain('Academic Year 26/27');
    expect(container.textContent).toContain('Department & Hubs');
  });

  it('academic year choices never go below 00/01', async () => {
    mockConfig = {
      ...DEFAULT_CONFIG,
      discoveredCourses: [demoCourse({ academicYear: '00/01', fullname: 'BASC0047_00-01: Machine Reasoning' })],
    };
    await render('Courses');
    const yearSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Academic year for BASC0047"]');
    expect(yearSelect).not.toBeNull();
    const values = Array.from(yearSelect!.options).map((o) => o.value).filter(Boolean);
    expect(values.some((v) => v.startsWith('-'))).toBe(false);
    expect(values.every((v) => /^\d{2}\/\d{2}$/.test(v))).toBe(true);
  });

  it('Files tab uses quiet "Default" text (no Recommended pill) and shows the style notice only after a successful save', async () => {
    await render('Files');
    expect(container.textContent).not.toContain('Recommended');
    expect(container.querySelector('.badge-success')).toBeNull();
    expect(radioByTitle('Smart hierarchy')?.textContent).toContain('Default');

    failSaves = true;
    await act(async () => {
      radioByTitle('Clean Moodle mirror')!.click();
    });
    expect(container.textContent).not.toContain('Files already synced stay where they are');

    failSaves = false;
    await act(async () => {
      radioByTitle('Clean Moodle mirror')!.click();
    });
    expect(container.textContent).toContain('Files already synced stay where they are');
  });
});

describe('PopupApp scan preview', () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('counts unified_pdf separately and shows the target .pdf name for Ally-first items in pdf_unified', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const item = (over: Record<string, unknown>) => ({
      courseCode: 'BASC0047',
      courseTitle: 'Machine Reasoning',
      sectionTitle: 'Week 1',
      kind: 'resource',
      willGenerateAllyPdf: false,
      ...over,
    });
    const scanPreview = [
      item({ filename: 'Deck A.pptx', relativePath: '2026-27/BASC0047/01 Lectures/Deck A.pdf', status: 'new', willGenerateAllyPdf: true }),
      item({ filename: 'Kripke_Semantics_Paper.pdf', relativePath: '2026-27/BASC0047/02 Readings/Kripke Semantics Paper.pdf', status: 'new' }),
      item({ filename: 'data.csv', relativePath: '2026-27/BASC0047/03 Labs & Data/data.csv', status: 'modified' }),
      item({ filename: 'Deck B.pptx', relativePath: '', status: 'unified_pdf' }),
      item({ filename: 'Old.pdf', relativePath: 'x/Old.pdf', status: 'exists' }),
    ];
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: UiToSwMessage) => {
          if (msg.type === 'UI_GET_STATE') {
            return {
              config: { ...DEFAULT_CONFIG, fileFormatMode: 'pdf_unified' },
              progress: { ...INITIAL_PROGRESS, status: 'up_to_date', mode: 'scan', scanPreview },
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
    expect(text).toContain('3 new · 1 merged into PDF');
    // Do not contradict "3 new" with an "Up to Date" badge
    expect(text).not.toContain('Up to Date');
    expect(text).toContain('Deck A.pdf');
    expect(text).not.toContain('Deck A.pptx');
    // Normalized destination basename shown for regular files too
    expect(text).toContain('Kripke Semantics Paper.pdf');
    expect(text).not.toContain('Kripke_Semantics_Paper.pdf');
    expect(text).not.toContain('+PDF');
    const deckRow = Array.from(container.querySelectorAll('.file-list li')).find((li) =>
      li.textContent?.includes('Deck A.pdf')
    );
    expect(deckRow?.textContent).toMatch(/PDF$/);
    expect(text).toContain('Deck B.pptx');
  });
});
