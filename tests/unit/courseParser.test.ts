import { describe, expect, it, vi } from 'vitest';
import {
  extractModFolderSubpath,
  isAllowedPluginfileUrl,
  parseAssignPageHtml,
  parseCourse,
  parseFolderPageHtml,
} from '../../src/core/courseParser';
import { MoodleAjaxClient } from '../../src/core/moodleAjax';
import { RateLimiter } from '../../src/core/rateLimiter';

describe('courseParser', () => {
  it('enforces strict pluginfile.php allowlist and blocks avatars and peer media dumps', () => {
    expect(
      isAllowedPluginfileUrl(
        'https://moodle.ucl.ac.uk/pluginfile.php/11059005/mod_folder/content/0/denrell_2005.pdf',
        false
      )
    ).toBe(true);
    expect(
      isAllowedPluginfileUrl(
        'https://moodle.ucl.ac.uk/pluginfile.php/999/mod_assign/introattachment/0/rubric.pdf',
        false
      )
    ).toBe(true);
    expect(
      isAllowedPluginfileUrl(
        'https://moodle.ucl.ac.uk/pluginfile.php/999/assignfeedback_file/feedback_files/0/fb.Rmd',
        false
      )
    ).toBe(false);
    expect(
      isAllowedPluginfileUrl(
        'https://moodle.ucl.ac.uk/pluginfile.php/999/assignfeedback_file/feedback_files/0/fb.Rmd',
        true
      )
    ).toBe(true);
    // Blocked peer submissions, avatars, banners, forum noise
    expect(
      isAllowedPluginfileUrl(
        'https://moodle.ucl.ac.uk/pluginfile.php/123/assignsubmission_file/submission_files/0/48AAHNHE.mov',
        true
      )
    ).toBe(false);
    expect(
      isAllowedPluginfileUrl(
        'https://moodle.ucl.ac.uk/pluginfile.php/123/user/icon/boost/f1',
        true
      )
    ).toBe(false);
    expect(
      isAllowedPluginfileUrl(
        'https://moodle.ucl.ac.uk/pluginfile.php/123/mod_data/content/0/01AAHHY.mp3',
        true
      )
    ).toBe(false);
  });

  it('preserves nested subfolder paths in /mod/folder and ignores download_folder.php', () => {
    const sub = extractModFolderSubpath(
      'https://moodle.ucl.ac.uk/pluginfile.php/111/mod_folder/content/0/Lab%20Data/SubA/week1.csv?forcedownload=1'
    );
    expect(sub).toEqual({ subfolderSegments: ['Lab Data', 'SubA'], filename: 'week1.csv' });

    const html = `
      <a href="https://moodle.ucl.ac.uk/mod/folder/download_folder.php?id=55">Download folder</a>
      <a href="https://moodle.ucl.ac.uk/pluginfile.php/111/mod_folder/content/0/SubDir/paper.pdf">paper.pdf</a>
    `;
    const items = parseFolderPageHtml(html, 62199, {
      name: 'Week 1 Readings',
      sectionNumber: 1,
      sectionTitle: 'Week 1: Brain and Bias',
    });
    expect(items).toHaveLength(1);
    expect(items[0].subfolderSegments).toEqual(['SubDir']);
    expect(items[0].folderName).toBe('Week 1 Readings');
  });

  it('extracts assignment intro attachments by default and feedback only when enabled', () => {
    const html = `
      <a href="https://moodle.ucl.ac.uk/pluginfile.php/12/mod_assign/introattachment/0/CW2_Brief.pdf">CW2 Brief</a>
      <a href="https://moodle.ucl.ac.uk/pluginfile.php/12/assignfeedback_file/feedback_files/0/Marked_Feedback.pdf">Marked Feedback</a>
    `;
    const withoutFb = parseAssignPageHtml(
      html,
      62586,
      { name: 'CW2 Essay', sectionNumber: 6, sectionTitle: 'Assessments' },
      false
    );
    expect(withoutFb).toHaveLength(1);
    expect(withoutFb[0].kind).toBe('assign_intro');

    const withFb = parseAssignPageHtml(
      html,
      62586,
      { name: 'CW2 Essay', sectionNumber: 6, sectionTitle: 'Assessments' },
      true
    );
    expect(withFb).toHaveLength(2);
    expect(withFb[1].kind).toBe('assign_feedback');
  });

  it('traverses Moodle 4.x core_courseformat_get_state + /course/section.php + /mod/folder + merges per-page Ally maps', async () => {
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQ3MDAwMDAwMDB9.sig123';
    const statePayload = {
      section: [
        {
          id: 501,
          number: 1,
          title: 'Week 1: Introduction',
          sectionurl: 'https://moodle.ucl.ac.uk/course/section.php?id=501',
          cmlist: [8850983, 8850990],
        },
      ],
      cm: [
        {
          id: 8850983,
          name: 'Week 1 Lecture Slides',
          module: 'resource',
          url: 'https://moodle.ucl.ac.uk/mod/resource/view.php?id=8850983',
          visible: true,
        },
        {
          id: 8850990,
          name: 'Week 1 Readings',
          module: 'folder',
          url: 'https://moodle.ucl.ac.uk/mod/folder/view.php?id=8850990',
          visible: true,
        },
      ],
    };

    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/lib/ajax/service.php')) {
        return new Response(JSON.stringify([{ error: false, data: JSON.stringify(statePayload) }]), {
          status: 200,
        });
      }
      if (url.includes('/course/view.php?id=58931')) {
        return new Response(
          `<html><script>require(['filter_ally/main'], function(amd){ amd.init("${fakeJwt}", "https://prod-eu-central-1.ally.ac", 206); });</script></html>`,
          { status: 200 }
        );
      }
      if (url.includes('/course/section.php?id=501')) {
        return new Response(
          `<html><script>var ally_module_maps = {"file_resources":{"8850983":{"content":"hash_8850983"}}};</script></html>`,
          { status: 200 }
        );
      }
      if (url.includes('/mod/folder/view.php?id=8850990')) {
        return new Response(
          `<html><a href="https://moodle.ucl.ac.uk/pluginfile.php/77/mod_folder/content/0/reading1.pdf">reading1.pdf</a></html>`,
          { status: 200 }
        );
      }
      return new Response('Not Found', { status: 404 });
    });

    const ajax = new MoodleAjaxClient({
      fetchImpl: mockFetch as unknown as typeof fetch,
      initialSesskey: 'SK',
    });

    const result = await parseCourse({
      courseId: 58931,
      includeAssignmentFeedback: false,
      ajax,
      rateLimiter: new RateLimiter(2, 0, 0),
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(result.sections).toHaveLength(1);
    expect(result.items).toHaveLength(2);
    expect(result.items[0].url).toContain('redirect=1');
    expect(result.items[1].kind).toBe('folder_file');
    expect(result.allyContext.jwt).toBe(fakeJwt);
    expect(result.allyContext.fileResources['8850983']).toBe('hash_8850983');
  });
});
