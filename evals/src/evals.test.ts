import { expect, it } from 'vitest';
import { evaluate, groundTruth, manifest } from './index.js';
import { runV1 } from './v1.js';
import { gradeSubmission } from '@hongbi/pi-grader';
it('maps the frozen v1 reader and scorer to the same prediction contract', async () => {
  const q = {
    id: 'q1',
    no: '1',
    kind: 'choice' as const,
    stem: 'Synthetic',
    referenceAnswer: 'B',
    referenceAssets: [],
    maxScore: 2,
    rubric: [{ description: 'answer' }],
  };
  const rows = await runV1([q], [{ mimeType: 'image/jpeg', data: 'aW1n' }], async (name) =>
    name === 'scan:1'
      ? { head: 'new', readable: true, questions: [{ n: '1', b: [0, 0, 1000, 1000] }] }
      : {
          answers: [
            {
              id: 'q1',
              no: '1',
              student_answer: 'B',
              answer_kind: 'text',
              legibility: 'clear',
              source: 'student_work',
              answer_page: 1,
              answer_box: [10, 10, 100, 100],
              ambiguities: [],
              checked_pages: [1],
            },
          ],
        },
  );
  expect(rows).toMatchObject([
    { questionNo: '1', score: 2, status: 'ok', verdict: 'correct', studentAnswerLatex: 'B' },
  ]);
});
it('scores direct whole-document results and tracks missed questions/review recall without gold in the model context', async () => {
  const truth = groundTruth.parse({
    submission_id: 'fixture',
    split: 'dev',
    questions: [
      {
        no: '１',
        verdict_truth: 'partial',
        earned_truth: 2,
        max_score: 4,
        student_answer_truth: '1',
        must_review: false,
      },
      {
        no: '2',
        verdict_truth: 'wrong',
        earned_truth: 0,
        max_score: 4,
        student_answer_truth: '?',
        must_review: true,
      },
    ],
  });
  const predictions = await gradeSubmission({
    pages: [{ page: 1, data: 'aW1n' }],
    ask: async (r) => {
      expect(r.system).not.toContain('earned_truth');
      return {
        results: [
          {
            question_no: '1',
            page: 1,
            verdict: 'partial',
            score: 2,
            max_score: 4,
            needs_review: false,
            comment: 'test',
            student_answer_latex: '1',
            wrong_excerpt_latex: '$x$',
          },
        ],
      };
    },
  });
  expect(evaluate([{ truth, predictions, durationMs: 10 }])).toMatchObject({
    metrics: { questionRecall: 0.5, scoreMae: 0, coverage: 0.5, selectiveAccuracy: 1, mustReviewRecall: 0 },
    outcome: { 'fixture/１': 'ok', 'fixture/2': 'bad' },
  });
  expect(manifest.safeParse({ version: 'test', exams: [{ id: '../bad', submissions: [] }] }).success).toBe(
    false,
  );
});
