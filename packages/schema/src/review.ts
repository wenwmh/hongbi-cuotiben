import { z } from 'zod';
import { empty, id, latex, page, questionNo, safeText, safeTrimmed, score, title } from './fields.js';

export const resultStatus = z.enum(['ok', 'needs_review', 'regrading']);
export const verdict = z.enum(['correct', 'partial', 'wrong', 'blank', 'review']);
export const errorTag = z.enum(['calculation', 'concept', 'reading', 'case_miss', 'strategy', 'blank', 'other']);

export const stepScoreItem = z
  .strictObject({
    stepId: id.optional(),
    step: safeTrimmed(1, 400),
    score,
    maxScore: score,
    note: safeText(1000).default(''),
  })
  .refine((v) => v.score <= v.maxScore, '步骤得分不得大于步骤满分');
export const stepScoresList = z
  .array(stepScoreItem)
  .max(30)
  .refine((items) => {
    const seen = new Set<string>();
    for (const item of items) {
      if (!item.stepId) continue;
      if (seen.has(item.stepId)) return false;
      seen.add(item.stepId);
    }
    return true;
  }, '步骤分 stepId 不可重复');
export const STUDENT_STEPS_MAX_TOTAL_CHARS = 24_000;
export const studentStepsList = z
  .array(safeText(4000))
  .max(60)
  .refine(
    (steps) => steps.reduce((sum, s) => sum + s.length, 0) <= STUDENT_STEPS_MAX_TOTAL_CHARS,
    '学生步骤总字数不得超过 24000 字',
  );

export const partResult = z.strictObject({
  partId: id.optional(),
  partNo: questionNo,
  verdict,
  score: score.nullable(),
  maxScore: score,
  studentAnswerLatex: empty,
  studentSteps: studentStepsList.default([]),
  stepScores: stepScoresList.default([]),
  errorTag: errorTag.nullable().default(null),
  comment: empty,
});

export const reviewState = z.enum(['pending', 'resolved', 'deferred', 'retake_requested']);
export const reviewReasonCode = z.enum(['reading_diff', 'step_score', 'composite_part', 'stroke_annotation', 'missing_page']);
export const reviewCandidate = z.object({
  key: z.enum(['primary', 'alternate', 'alternate_2', 'alternate_3']),
  label: title,
  reading: latex,
  outcome: verdict.exclude(['review']),
  earnedScore: score,
  rationale: safeText(500),
});
const reviewVersion = z.string().min(1).max(64);
export const resolveRecheckInput = z.union([
  z.strictObject({
    choice: z.enum(['primary', 'recheck', 'keep_primary', 'adopt_recheck']),
    expectedUpdatedAt: reviewVersion.optional(),
  }),
  z.strictObject({
    choice: z.literal('custom'),
    score,
    verdict: verdict.exclude(['review']).optional(),
    comment: latex.optional(),
    errorTag: errorTag.nullable().optional(),
    partResults: z.array(partResult).max(20).optional(),
    expectedUpdatedAt: reviewVersion.optional(),
  }),
  z.strictObject({ candidateKey: reviewCandidate.shape.key, expectedUpdatedAt: reviewVersion }),
  z.strictObject({ action: z.enum(['defer', 'request-retake', 'resume']), expectedUpdatedAt: reviewVersion }),
]);
export type ReviewCandidate = z.output<typeof reviewCandidate>;
export type ResolveRecheckInput = z.input<typeof resolveRecheckInput>;

export const stepScoreUpdate = z
  .strictObject({
    stepId: id.optional(),
    step: safeTrimmed(1, 400).optional(),
    score,
  })
  .refine((v) => Boolean(v.stepId || v.step), '必须提供 stepId 或步骤名称');
export const resultPatch = z
  .strictObject({
    score: score.optional(),
    verdict: verdict.optional(),
    comment: latex.optional(),
    status: resultStatus.exclude(['regrading']).optional(),
    stepScores: stepScoresList.optional(),
    stepScoreUpdate: stepScoreUpdate.optional(),
    partResults: z.array(partResult).max(20).optional(),
    partStepUpdate: z.strictObject({
      partId: id.optional(),
      partNo: questionNo.optional(),
      stepId: id,
      score: score.multipleOf(0.5),
    }).refine((v) => Boolean(v.partId || v.partNo)).optional(),
    expectedUpdatedAt: z.string().min(1).max(64).optional(),
    errorTag: errorTag.nullable().optional(),
    pages: z.array(page).max(40).optional(),
    studentSteps: studentStepsList.optional(),
  })
  .refine((v) => !v.partStepUpdate || (v.expectedUpdatedAt && v.score === undefined && !v.verdict && !v.status &&
    !v.partResults && !v.stepScores && !v.stepScoreUpdate), '单独提交小问采分点和版本')
  .refine((v) => !(v.stepScores !== undefined && v.stepScoreUpdate !== undefined), '不可同时提交整组与单步步骤分')
  .refine((v) => Object.keys(v).some((k) => k !== 'expectedUpdatedAt'), '请提供至少一项需要修改的字段');
export const gradingAnomaly = z.object({
  kind: z.string(),
  questionNo: z.string(),
  score: z.number().nullable().optional(),
  maxScore: z.number().optional(),
  verdict: z.string().optional(),
  detail: z.string(),
});
export type GradingAnomaly = z.output<typeof gradingAnomaly>;
export type ResultPatch = z.input<typeof resultPatch>;
export type StepScoreUpdate = z.output<typeof stepScoreUpdate>;
