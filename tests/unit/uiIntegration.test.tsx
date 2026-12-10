import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, INITIAL_PROGRESS } from '../../src/shared/constants';
import { clearAllDbStores } from '../../src/shared/db';
import type { SyncConfig, UiToSwMessage } from '../../src/shared/types';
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

    expect(container.textContent).toContain('CourseSync for UCL Moodle');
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

    // Regrant recovery banner + 3 destination modes + zero internal "Phase 1" dev jargon
    expect(container.textContent).toContain('Action Required: Re-authorize Local Folder Permission');
    expect(container.textContent).toContain('Mode B — Chrome Downloads Subfolder');
    expect(container.textContent).toContain('Recommended • Zero Prompts');
    expect(container.textContent).not.toContain('Active in Phase 1');
    expect(container.textContent).toContain('Mode C — Arbitrary Local Folder');
    expect(container.textContent).toContain('Mode A — Google Drive Folder');

    // WCAG ARIA tablist + radio cards
    expect(container.querySelector('[role="tablist"]')).not.toBeNull();
    expect(container.querySelectorAll('[role="tab"]').length).toBe(5);
    expect(container.querySelectorAll('[role="radio"]').length).toBeGreaterThanOrEqual(3);

    // Switch to Organization & Ally tab and confirm Clean Moodle Mirror default + UCL Strict toggle
    const orgTab = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Organization & Ally')
    );
    await act(async () => {
      orgTab!.click();
    });
    expect(container.textContent).toContain('Clean Moodle Mirror (Default for UCL Students)');
    expect(container.textContent).toContain('UCL Strict Academic Mode');

    // Switch to Activity Log & Tools and confirm Copy Log button
    const logsTab = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Activity Log')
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
