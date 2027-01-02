import { z } from 'zod';
import { date, id, safeText, safeTrimmed } from './fields.js';
import { verdict } from './review.js';

export const questionReadiness = z.object({
  canAssemble: z.boolean().optional(),
  canVerify: z.boolean().optional(),
  blockerCodes: z.array(z.string()).default([]),
  blockerReasons: z.array(z.string()).default([]),
  hasMissingFigure: z.boolean().optional(),
  hasPendingVector: z.boolean().optional(),
  hasAnswerConflict: z.boolean().optional(),
  isPlaceholderStem: z.boolean().optional(),
  mathWitnessStatus: z.enum(['not_applicable', 'verified', 'unverified', 'falsified']).optional(),
});
export type QuestionReadiness = z.output<typeof questionReadiness>;

export const anchorBlocker = z.object({
  questionNo: z.string(),
  slotId: z.string().nullable().optional(),
  code: z.string().optional(),
  reason: z.string(),
});
export type AnchorBlocker = z.output<typeof anchorBlocker>;

export const autoClaimStudentsInput = z.strictObject({
  createMissing: z.boolean().default(false),
});
export type AutoClaimStudentsInput = z.input<typeof autoClaimStudentsInput>;

export const autoClaimStudentsResult = z.object({
  matched: z.number().int().min(0),
  created: z.number().int().min(0),
  skipped: z.number().int().min(0),
});
export type AutoClaimStudentsResult = z.output<typeof autoClaimStudentsResult>;

export const mergeStudentInput = z.strictObject({
  targetStudentId: id,
});
export type MergeStudentInput = z.input<typeof mergeStudentInput>;

export const mergeStudentResult = z.object({
  mergedSubmissions: z.number().int().min(0),
  mergedMistakes: z.number().int().min(0),
});
export type MergeStudentResult = z.output<typeof mergeStudentResult>;

export const confirmDraftStandardResult = z.object({
  status: z.string().optional(),
  confirmedCount: z.number().int().min(0).optional(),
  queuedSubmissions: z.number().int().min(0).optional(),
  updatedAt: date.optional(),
});
export type ConfirmDraftStandardResult = z.output<typeof confirmDraftStandardResult>;

export const resolveConsensusGroupInput = z.strictObject({
  questionNo: safeTrimmed(1, 64),
  paperQuestionId: id.nullable().optional(),
  studentAnswerLatex: safeText(4000).optional(),
  resultIds: z.array(id).min(1).max(200).optional(),
  score: z.number().min(0).optional(),
  verdict: verdict.exclude(['review']).optional(),
  comment: safeText(2000).optional(),
});
export type ResolveConsensusGroupInput = z.input<typeof resolveConsensusGroupInput>;

export const resolveConsensusGroupResult = z.object({
  resolvedCount: z.number().int().min(0).optional(),
  resolvedIds: z.array(id).optional(),
  skippedCount: z.number().int().min(0).optional(),
});
export type ResolveConsensusGroupResult = z.output<typeof resolveConsensusGroupResult>;
