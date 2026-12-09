import { describe, expect, it, vi } from 'vitest';
import {
  classifyCourseCategory,
  discoverEnrolledCourses,
  extractAcademicYear,
  extractUclCourseCodes,
} from '../../src/core/courseDiscovery';
import { MoodleAjaxClient } from '../../src/core/moodleAjax';

describe('courseDiscovery', () => {
  it('extracts UCL course codes cleanly across underscores, slashes, and PALSTUT2', () => {
    expect(extractUclCourseCodes('BASC0047_26-27 Machine Reasoning')).toEqual(['BASC0047']);
    expect(extractUclCourseCodes('COMP0010 / COMP0101 Software Engineering 2026/27')).toEqual([
      'COMP0010',
      'COMP0101',
    ]);
    expect(extractUclCourseCodes('PALSTUT2 Year 2 Academic Seminars')).toEqual(['PALSTUT2']);
    expect(extractUclCourseCodes('BSc/MSci Psychology Student Handbook 26/27')).toEqual([]);
  });

  it('extracts canonical YY/YY academic year metadata', () => {
    expect(extractAcademicYear('BASC0047: Machine Reasoning 2026/27')).toBe('26/27');
    expect(extractAcademicYear('PALS0045_25-26_T1')).toBe('25/26');
    expect(extractAcademicYear('PSYC0253 Science of Bias (2026-2027)')).toBe('26/27');
  });

  it('classifies credit modules vs departmental support handbooks', () => {
    expect(classifyCourseCategory('BASC0047: Machine Reasoning', 'BASC0047_26-27', 'BASc', ['BASC0047'])).toBe(
      'credit'
    );
    expect(
      classifyCourseCategory('PALS Personal Academic Tutor System', 'PALS_TUT', 'PALS', [])
    ).toBe('support');
    expect(
      classifyCourseCategory('PALSTUT2 Year 2 Seminars', 'PALSTUT2_26-27', 'PALS', ['PALSTUT2'])
    ).toBe('support');
  });

  it('paginates core_course_get_enrolled_courses_by_timeline_classification past 50 courses and marks only inprogress active', async () => {
    const page1Courses = Array.from({ length: 50 }, (_, i) => ({
      id: 1000 + i,
      fullname: `MODL${String(1000 + i)} Course ${i} 25/26`,
      shortname: `MODL${String(1000 + i)}_25-26`,
      hidden: false,
    }));
    const page2Courses = [
      {
        id: 58931,
        fullname: 'BASC0047: Machine Reasoning and Expert Systems 26/27',
        shortname: 'BASC0047_26-27',
        hidden: false,
      },
    ];

    const mockFetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Array<{
        args: { classification: string; offset: number };
      }>;
      const { classification, offset } = body[0].args;
      if (classification === 'inprogress') {
        return new Response(
          JSON.stringify([{ error: false, data: { courses: page2Courses, nextoffset: 1 } }]),
          { status: 200 }
        );
      }
      if (offset === 0) {
        return new Response(
          JSON.stringify([{ error: false, data: { courses: page1Courses, nextoffset: 50 } }]),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify([{ error: false, data: { courses: page2Courses, nextoffset: 51 } }]),
        { status: 200 }
      );
    });

    const ajax = new MoodleAjaxClient({
      fetchImpl: mockFetch as unknown as typeof fetch,
      initialSesskey: 'SK',
    });

    const courses = await discoverEnrolledCourses(ajax, '<html></html>');
    expect(courses).toHaveLength(51);
    const active = courses.filter((c) => c.isInProgress);
    expect(active).toHaveLength(1);
    expect(active[0].primaryCode).toBe('BASC0047');
    expect(active[0].academicYear).toBe('26/27');
  });

  it('falls back cleanly to GET HTML parsing when Moodle AJAX returns HTTP 403', async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response('Forbidden', { status: 403 }));
    const ajax = new MoodleAjaxClient({
      fetchImpl: mockFetch as unknown as typeof fetch,
      initialSesskey: 'SK',
    });
    const html = `
      <html><body>
        <a href="https://moodle.ucl.ac.uk/course/view.php?id=58931">BASC0047: Machine Reasoning 26/27</a>
        <a href="https://moodle.ucl.ac.uk/course/view.php?id=62594">PALS0045: Intermediate Statistical Methods 26/27</a>
      </body></html>
    `;
    const courses = await discoverEnrolledCourses(ajax, html);
    expect(courses.map((c) => c.primaryCode)).toEqual(['BASC0047', 'PALS0045']);
  });
});
