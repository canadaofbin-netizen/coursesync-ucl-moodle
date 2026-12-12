import { describe, expect, it } from 'vitest';
import { mustKeepOriginalFilename, normalizeLectureFilename } from '../../src/core/filenameNormalizer';
import type { MoodleItemKind } from '../../src/shared/types';

const CODES = ['BASC0047', 'PALS0045', 'ECON0013'];

function norm(
  resolvedFilename: string,
  opts: { activityName?: string; kind?: MoodleItemKind; sectionWeek?: number | null } = {}
): string {
  return normalizeLectureFilename({
    resolvedFilename,
    activityName: opts.activityName ?? resolvedFilename,
    kind: opts.kind ?? 'folder_file',
    courseCodes: CODES,
    sectionWeek: opts.sectionWeek ?? null,
  });
}

describe('normalizeLectureFilename: canonical tokens', () => {
  it.each([
    ['L3_prop_logic_v2_FINAL.pptx', null, 'Lecture 03 - Prop Logic.pptx'],
    ['L02 Propositional Logic v3 UPDATED.pptx', 2, 'Lecture 02 - Propositional Logic.pptx'],
    ['lec10-bayes-nets.pdf', null, 'Lecture 10 - Bayes Nets.pdf'],
    ['PALS0045_2026-27_Lecture_4_Mixed_Models (1).pdf', 4, 'Lecture 04 - Mixed Models.pdf'],
    ['BASC0047 wk3 lecture slides.pdf', 3, 'Week 03 - Lecture Slides.pdf'],
    ['BASC0047 wk3 lecture slides.pdf', null, 'Week 03 - Lecture Slides.pdf'],
    ['Week_5_Regression.PDF', 5, 'Regression.pdf'],
    ['Week_5_Regression.PDF', null, 'Week 05 - Regression.pdf'],
    ['week5.pdf', 5, 'Week 05.pdf'],
    ['W2 Logic.pptx', 2, 'Logic.pptx'],
    ['lecture 3 week 3.pdf', 3, 'Lecture 03.pdf'],
    ['Weeks 3-4 overview.pdf', null, 'Week 03-04 - Overview.pdf'],
    ['ECON0013 Problem Set 2 Solutions.pdf', null, 'Problem Set 02 - Solutions.pdf'],
    ['ps3.pdf', null, 'Problem Set 03.pdf'],
    ['hw_2_questions.pdf', null, 'Homework 02 - Questions.pdf'],
    ['CW1 Brief.pdf', null, 'Coursework 01 - Brief.pdf'],
    ['Seminar 2 readings.docx', null, 'Seminar 02 - Readings.docx'],
    ['tut_04_questions.pdf', null, 'Tutorial 04 - Questions.pdf'],
    ['lab3 instructions.pdf', null, 'Lab 03 - Instructions.pdf'],
    ['CH3 Intro to Probability.pdf', null, 'Chapter 03 - Intro to Probability.pdf'],
    ['Copy of Week 3 - Causality (PDF).pdf', 3, 'Causality.pdf'],
    ['L1 Intro.pdf', null, 'Lecture 01 - Intro.pdf'],
  ])('%s (section week %s) -> %s', (input, week, expected) => {
    expect(norm(input, { sectionWeek: week })).toBe(expected);
  });

  it('only treats a single-letter L/W as a token at the start of the stem', () => {
    expect(norm('Intro to L1 regularisation.pdf')).toBe('Intro to L1 regularisation.pdf');
    expect(norm('Ridge and W2 distance.pdf')).toBe('Ridge and W2 distance.pdf');
  });

  it('removes duplicate canonical tokens and redundant slide words', () => {
    expect(norm('x.pdf', { kind: 'resource', activityName: 'Lecture 03 - Lecture 3 slides File' })).toBe(
      'Lecture 03.pdf'
    );
    expect(norm('L5 slides.pdf')).toBe('Lecture 05.pdf');
    expect(norm('Lecture 3 Bayesian inference slides.pptx')).toBe('Lecture 03 - Bayesian inference.pptx');
    expect(norm('Week 3 slides.pdf')).toBe('Week 03 - Slides.pdf');
  });
});

describe('normalizeLectureFilename: title source, noise and case', () => {
  it('prefers a meaningful /mod/resource activity name and strips the accesshide suffix', () => {
    expect(
      norm('BASC0047_L5_final.pdf', { kind: 'resource', activityName: 'Lecture 5: Bayesian Inference File', sectionWeek: 5 })
    ).toBe('Lecture 05 - Bayesian Inference.pdf');
  });

  it('falls back to the filename stem for generic activity names', () => {
    expect(norm('Lecture5.pdf', { kind: 'resource', activityName: 'Resource 123' })).toBe('Lecture 05.pdf');
    expect(norm('L4_causal_graphs.pdf', { kind: 'resource', activityName: 'Slides File' })).toBe(
      'Lecture 04 - Causal Graphs.pdf'
    );
    expect(norm('L4_causal_graphs.pdf', { kind: 'resource', activityName: '8f3a9c2d1e77' })).toBe(
      'Lecture 04 - Causal Graphs.pdf'
    );
  });

  it('uses the filename (not the activity) for folder and assignment files', () => {
    expect(norm('L2_logic.pdf', { kind: 'folder_file', activityName: 'Week 2 materials' })).toBe('Lecture 02 - Logic.pdf');
    expect(norm('cw1_brief.pdf', { kind: 'assign_intro', activityName: 'Coursework 1 - cw1_brief.pdf' })).toBe(
      'Coursework 01 - Brief.pdf'
    );
  });

  it('Title-Cases all-caps and all-lowercase titles but keeps mixed casing', () => {
    expect(norm('INTRO TO MACHINE LEARNING.pdf')).toBe('Intro to Machine Learning.pdf');
    expect(norm('intro to ml and nlp.pdf')).toBe('Intro to ML and NLP.pdf');
    expect(norm('Intro to ML.pdf')).toBe('Intro to ML.pdf');
    expect(norm('Bayesian inference with MCMC.pdf')).toBe('Bayesian inference with MCMC.pdf');
  });

  it('keeps real words that look like noise (`Final Exam`, `New Keynesian`) but drops trailing/shouted ones', () => {
    expect(norm('Final Exam Revision.pdf')).toBe('Final Exam Revision.pdf');
    expect(norm('New Keynesian Economics.pdf')).toBe('New Keynesian Economics.pdf');
    expect(norm('report_final.pdf')).toBe('Report.pdf');
    expect(norm('Regression Notes FINAL.pdf')).toBe('Regression Notes.pdf');
  });

  it('strips academic-year tokens in all common forms', () => {
    expect(norm('PALS0045 2026_27 Lecture 1.pdf')).toBe('Lecture 01.pdf');
    expect(norm('Module Handbook 26-27.pdf')).toBe('Module Handbook.pdf');
    expect(norm('Module Handbook 2026-2027.pdf')).toBe('Module Handbook.pdf');
  });

  it('lowercases the extension and never returns an empty stem', () => {
    expect(norm('Slides.PPTX')).toBe('Slides.pptx');
    expect(norm('BASC0047.pdf')).toBe('BASC0047.pdf');
    expect(norm('final_v2.pdf')).toBe('final v2.pdf');
    expect(norm('20240115_slides.pdf')).toBe('20240115 Slides.pdf');
  });

  it('is deterministic', () => {
    const a = norm('L3_prop_logic_v2_FINAL.pptx');
    expect(norm('L3_prop_logic_v2_FINAL.pptx')).toBe(a);
  });
});

describe('files that must keep their original name', () => {
  it.each([
    ['MaglioPolmanExp1.csv', ''],
    ['lab1_analysis.R', ''],
    ['analysis_v2_FINAL.py', ''],
    ['Week1_homework_blank.Rmd', ''],
    ['notebook_wk3.ipynb', ''],
    ['lab_results.RData', ''],
    ['project_code_v3.zip', ''],
    ['Essay_template.docx', ''],
    ['CW1_answer_sheet.docx', 'Coursework 1 answer form'],
    ['starter_slides_L3.pptx', ''],
  ])('%s stays untouched', (filename, activity) => {
    expect(mustKeepOriginalFilename(filename, activity)).toBe(true);
    expect(norm(filename, { activityName: activity, kind: 'resource' })).toBe(filename);
  });

  it('does not lock ordinary lecture files', () => {
    expect(mustKeepOriginalFilename('L3_prop_logic.pptx', 'Lecture 3')).toBe(false);
    expect(mustKeepOriginalFilename('Formative quiz.pdf', 'Formative quiz')).toBe(false);
  });
});
