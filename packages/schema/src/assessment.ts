import { z } from 'zod';
import { count, id, latex, questionNo, safeText, score, title } from './fields.js';
import { verdict } from './review.js';

export const difficulty = z.enum(['easy', 'medium', 'hard']);
export const assessmentSource = z.enum(['homework', 'exit_ticket', 'exam']);
export const assessmentFields = {
  assessmentDate: z.iso.date().optional(),
  assessmentSource: assessmentSource.optional(),
};
export const classificationFields = {
  primaryTopic: safeText(200).optional(),
  secondaryTopics: z.array(title).max(99).optional(),
  tags: z.array(title).max(100).optional(),
};
export const classificationInput = {
  ...classificationFields,
  difficulty: difficulty.optional(),
  assessmentSource: assessmentSource.optional(),
  vectorReviewed: z.boolean().optional(),
};

export const mistakeHistoryQuery = z.strictObject({
  window: z.enum(['quarter', 'midterm', 'final', 'custom']).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  source: z.enum(['all', 'daily', 'homework', 'exit_ticket', 'exam']).optional(),
  topic: title.optional(),
  mastery: z.enum(['all', 'mastered', 'unmastered']).optional(),
  includeUndated: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]).optional(),
}).refine((v) => v.from || v.to ? Boolean(v.from && v.to && v.from < v.to) :
  !v.window || v.window === 'quarter', '请填写有效的校历起止日');
export const mistakeAttempt = z.object({
  questionResultId: id, questionId: id.nullable(), questionVersion: z.string(), questionNo,
  batchId: id, batchTitle: z.string(), classId: id.nullable(), assignmentId: id.nullable(), submissionId: id,
  assessmentDate: z.iso.date().nullable(), source: assessmentSource.nullable(), topics: z.array(z.string()),
  studentAnswerLatex: latex, verdict, score, maxScore: score, teacherOverridden: z.boolean(),
  recheckStatus: z.string().nullable(),
  decisions: z.array(z.object({ at: z.string(), action: z.string(), verdict, score: score.nullable() })),
});
export type MistakeHistoryQuery = z.input<typeof mistakeHistoryQuery>;
export type MistakeAttempt = z.output<typeof mistakeAttempt>;

export const reportGate = z.object({
  canGenerate: z.boolean(),
  blockers: z.array(z.object({
    submissionId: z.string(), studentId: id.nullable(), label: z.string(),
    resultId: z.string(), questionNo: z.string(), reviewState: z.string(),
    gradingAnomaliesVersion: z.string().min(1).max(128).nullable().optional(),
  })),
});
const reportStat = z.object({
  applicableCount: count, affectedStudents: count, errorCount: count,
  errorRate: z.number().min(0).max(1), fullScoreRate: z.number().min(0).max(1),
});
export const batchReport = z.object({
  reportGate,
  questions: z.array(reportStat.extend({ questionNo })),
  topics: z.array(reportStat.extend({ topic: z.string() })),
});
export type BatchReport = z.output<typeof batchReport>;
export type ReportGate = z.output<typeof reportGate>;
