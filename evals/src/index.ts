import { normalizeQuestionNo, questionResult, verdict, z } from '@hongbi/schema';
import type { GradedQuestion } from '@hongbi/pi-grader';
const local = z.string().regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)?$/);
export const split = z.enum(['dev', 'holdout']);
export const manifest = z
  .object({
    version: z.string().min(1),
    dataset_kind: z.enum(['synthetic', 'real']).default('synthetic'),
    exams: z
      .array(z.object({ id: local, submissions: z.array(z.object({ id: local, split })).min(1) }))
      .min(1),
  })
  .refine(
    (m) =>
      new Set(m.exams.map((e) => e.id)).size === m.exams.length &&
      m.exams.every((e) => new Set(e.submissions.map((s) => s.id)).size === e.submissions.length),
  );
const truth = z
  .object({
    no: z.string().min(1),
    verdict_truth: verdict.exclude(['review']),
    earned_truth: z.number().nonnegative(),
    max_score: z.number().positive(),
    student_answer_truth: z.string(),
    must_review: z.boolean(),
  })
  .refine((t) => t.earned_truth <= t.max_score);
export const groundTruth = z
  .object({ submission_id: local, split, questions: z.array(truth).min(1) })
  .refine((t) => new Set(t.questions.map((q) => normalizeQuestionNo(q.no))).size === t.questions.length);
export type Truth = z.output<typeof groundTruth>;
export const prediction = questionResult
  .pick({
    aiMeta: true,
    questionNo: true,
    page: true,
    anchorY: true,
    verdict: true,
    score: true,
    maxScore: true,
    studentAnswerLatex: true,
    comment: true,
    wrongExcerptLatex: true,
  })
  .extend({ status: z.enum(['ok', 'needs_review']) });
export interface Sample {
  truth: Truth;
  predictions: GradedQuestion[];
  durationMs: number;
}
export function evaluate(samples: Sample[]) {
  let count = 0,
    matched = 0,
    extra = 0,
    duplicate = 0,
    graded = 0,
    correct = 0,
    error = 0,
    reads = 0,
    needed = 0,
    flagged = 0;
  const outcome: Record<string, 'ok' | 'bad'> = {};
  for (const s of samples) {
    const rows = new Map<string, GradedQuestion>(),
      expected = new Set(s.truth.questions.map((q) => normalizeQuestionNo(q.no)));
    for (const p of s.predictions) {
      const key = normalizeQuestionNo(p.questionNo);
      if (rows.has(key)) duplicate++;
      else rows.set(key, p);
      if (!expected.has(key)) extra++;
    }
    for (const q of s.truth.questions) {
      const p = rows.get(normalizeQuestionNo(q.no));
      count++;
      if (q.must_review) needed++;
      if (p) matched++;
      const reviewed = p?.status === 'needs_review';
      if (q.must_review && reviewed) flagged++;
      if (
        p &&
        p.studentAnswerLatex.normalize('NFKC').trim() === q.student_answer_truth.normalize('NFKC').trim()
      )
        reads++;
      const valid = p?.status === 'ok' && p.score !== null;
      const same = valid && p.verdict === q.verdict_truth && Math.abs(p.score! - q.earned_truth) < 1e-6;
      if (valid) {
        graded++;
        error += Math.abs(p.score! - q.earned_truth);
        if (same) correct++;
      }
      outcome[s.truth.submission_id + '/' + q.no] = (q.must_review ? reviewed : same) ? 'ok' : 'bad';
    }
  }
  const ratio = (n: number, d: number) => (d ? n / d : null);
  return {
    metrics: {
      questionRecall: ratio(matched, count),
      extra,
      duplicate,
      transcriptAccuracy: ratio(reads, count),
      coverage: ratio(graded, count),
      selectiveAccuracy: ratio(correct, graded),
      scoreMae: ratio(error, graded),
      mustReviewRecall: ratio(flagged, needed),
    },
    outcome,
  };
}
/** Legacy exam files are inputs to the frozen baseline only, not production schemas. */
export const template = z.object({
  title: z.string(),
  questions: z.array(
    z.object({
      id: local,
      no: z.string(),
      group: z.string().optional(),
      section: z.string().optional(),
      kind: z.enum(['choice', 'boolean', 'short_math', 'written', 'drawing']),
      stem: z.string(),
      referenceAnswer: z.string().optional(),
      referenceAssets: z.array(local).default([]),
      maxScore: z.number().nonnegative(),
      rubric: z.array(z.object({ description: z.string() })).default([]),
    }),
  ),
});
