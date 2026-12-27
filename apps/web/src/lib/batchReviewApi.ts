import type { ErrorTag, RubricItem, StepScoreItem, SubmissionDetail } from '@hongbi/schema';
import { downloadEndpoint, type BatchQuestionStat, type BatchQuestionStatSample } from './api';

export interface DraftQuestionSummary {
  no: string;
  maxScore: number;
  stemLatex?: string;
  answerLatex: string;
  analysisLatex?: string;
  keySteps: string[];
  rubric: RubricItem[];
}

export type EnrichedSubmissionResult = SubmissionDetail['results'][number] & {
  draftQuestion?: DraftQuestionSummary | null;
  mistakeId?: string | null;
};

export interface EnrichedBatchStatSample extends BatchQuestionStatSample {
  page?: number;
  anchorY?: number | null;
  errorTag?: ErrorTag | null;
  studentSteps?: string[];
  stepScores?: StepScoreItem[];
}

export interface EnrichedBatchQuestionStat extends Omit<BatchQuestionStat, 'samples'> {
  stemLatex?: string;
  referenceAnswerLatex?: string;
  figureSvg?: string | null;
  wrongCount?: number;
  samples?: EnrichedBatchStatSample[];
}

export const batchReviewApi = {
  mistakeWorksheetsZipUrl: (batchId: string) =>
    `/api/batches/${encodeURIComponent(batchId)}/export-mistakes.zip`,
  downloadMistakeWorksheetsZip: (batchId: string, title?: string) =>
    downloadEndpoint(
      `/batches/${encodeURIComponent(batchId)}/export-mistakes.zip`,
      `${title || batchId}-个人错题巩固卷.zip`,
    ),
};
