import { z } from 'zod';
import { date, id, optionalId, questionNo, safeLatex, safeText, score } from './fields.js';
import { normalizeQuestionNo } from './questionNo.js';
import { anchorBlocker } from './readiness.js';
import { errorTag, stepScoresList, verdict } from './review.js';

export const draftRubricItem = z.strictObject({
  id,
  step: z.string().trim().min(1).max(400),
  points: score,
  rule: safeText(1000).default(''),
});

export const draftRubricList = z
  .array(draftRubricItem)
  .max(30)
  .refine((items) => {
    const seen = new Set<string>();
    for (const item of items) {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
    }
    return true;
  }, '采分点 ID 不可重复');

export const draftAnswerSource = z.enum(['official', 'ai_generated', 'teacher', 'none']);

export const draftStandardQuestion = z.strictObject({
  no: questionNo,
  slotId: id.nullable().optional(),
  kind: z.enum(['choice', 'boolean', 'fill', 'written']).default('written'),
  maxScore: score,
  stemLatex: safeText(100000).default(''),
  answerLatex: safeText(100000).default(''),
  analysisLatex: safeText(100000).default(''),
  answerSource: draftAnswerSource.optional(),
  teacherConfirmed: z.boolean().optional(),
  rubric: draftRubricList.default([]),
});

export const draftStandardQuestionsList = z
  .array(draftStandardQuestion)
  .max(500)
  .refine((items) => {
    const seen = new Set<string>();
    for (const item of items) {
      const k = normalizeQuestionNo(item.no);
      if (seen.has(k)) return false;
      seen.add(k);
    }
    return true;
  }, '草稿标准中存在重复题号');

export const draftStandardStatus = z.enum(['solving', 'needs_confirmation', 'ready', 'failed']);

export const draftStandard = z.strictObject({
  status: draftStandardStatus,
  sourceSubmissionId: optionalId,
  solvingToken: id.nullable().default(null),
  solvingOwner: z.enum(['inline', 'job']).nullable().default(null),
  solvingStartedAt: date.nullable().default(null),
  generatedAt: date.nullable().default(null),
  updatedAt: date,
  error: safeText(4000).nullable().default(null),
  anchorBlockers: z.array(anchorBlocker).optional(),
  questions: draftStandardQuestionsList.default([]),
});

export const draftStandardPatch = z.strictObject({
  questions: draftStandardQuestionsList.refine((arr) => arr.length >= 1, '草稿标准至少包含 1 道题目'),
  expectedUpdatedAt: z.string().min(1).max(64).nullable().optional(),
});

export const solveAnchorInput = z.strictObject({
  submissionId: id.optional(),
});

export const calibrationExample = z.strictObject({
  sourceResultId: id,
  studentLabel: safeText(200),
  score,
  maxScore: score,
  verdict,
  studentAnswerLatex: safeText(4000).default(''),
  studentSteps: z.array(safeText(1000)).max(20).default([]),
  stepScores: stepScoresList.default([]),
  stepScoresOverridden: z.boolean().default(false),
  errorTag: errorTag.nullable().default(null),
  comment: safeText(2000).default(''),
});

export const calibrateQuestionInput = z.strictObject({
  questionNo,
  paperQuestionId: id.nullable().optional(),
  exampleResultIds: z
    .array(id)
    .min(1)
    .max(3)
    .refine((ids) => new Set(ids).size === ids.length, '校准判例 ID 不可重复')
    .optional(),
  instructions: safeLatex.optional(),
  includeAlreadyOverridden: z.boolean().default(false),
});

export type DraftStandardQuestion = z.output<typeof draftStandardQuestion>;
export type DraftStandard = z.output<typeof draftStandard>;
export type DraftStandardPatch = z.input<typeof draftStandardPatch>;
export type SolveAnchorInput = z.input<typeof solveAnchorInput>;
export type CalibrationExample = z.output<typeof calibrationExample>;
export type CalibrateQuestionInput = z.input<typeof calibrateQuestionInput>;
