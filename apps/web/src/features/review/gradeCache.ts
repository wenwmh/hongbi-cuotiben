import type { BatchDetail, SubmissionDetail, QuestionResult } from '@hongbi/schema';
import type { useQueryClient } from '@tanstack/react-query';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';
import { requiresReview } from '../batches/CompactReviewEvidence';

export function mergeResultIntoSubmissionCache(
  queryClient: ReturnType<typeof useQueryClient>,
  submissionId: string,
  updated: QuestionResult,
  batchId?: string,
) {
  queryClient.setQueryData<SubmissionDetail>(['submission', submissionId], (prev) => {
    if (!prev) return prev;
    const nextResults = prev.results.map((r) => {
      if (r.id !== updated.id) return r;
      const enriched = r as EnrichedSubmissionResult;
      return {
        ...updated,
        paperQuestion: enriched.paperQuestion,
        ...(enriched.draftQuestion !== undefined ? { draftQuestion: enriched.draftQuestion } : {}),
        ...(enriched.mistakeId !== undefined
          ? { mistakeId: updated.verdict === 'correct' ? null : enriched.mistakeId }
          : {}),
      };
    });
    return {
      ...prev,
      totalScore: Math.round(nextResults.reduce((sum, r) => sum + (r.score ?? 0), 0) * 100) / 100,
      maxScore: Math.round(nextResults.reduce((sum, r) => sum + r.maxScore, 0) * 100) / 100,
      needsReviewCount: nextResults.filter(requiresReview).length + (prev.gradingAnomalies?.length ?? 0),
      updatedAt: updated.updatedAt,
      results: nextResults,
    };
  });

  if (batchId) {
    const nextSub = queryClient.getQueryData<SubmissionDetail>(['submission', submissionId]);
    if (nextSub) {
      queryClient.setQueryData<BatchDetail>(['batch', batchId], (prev) => {
        if (!prev || !prev.submissions.some((s) => s.id === submissionId)) return prev;
        return {
          ...prev,
          submissions: prev.submissions.map((s) =>
            s.id === submissionId
              ? {
                  ...s,
                  totalScore: nextSub.totalScore,
                  maxScore: nextSub.maxScore,
                  needsReviewCount: nextSub.needsReviewCount,
                  updatedAt: nextSub.updatedAt,
                }
              : s,
          ),
        };
      });
    }
  }
}

export function invalidateBatchAndAssignmentCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  targetBatchId: string | undefined,
) {
  if (targetBatchId) {
    void queryClient.invalidateQueries({ queryKey: ['batch', targetBatchId] });
    void queryClient.invalidateQueries({ queryKey: ['batch', targetBatchId, 'stats'] });
  }
  void queryClient.invalidateQueries({ queryKey: ['batches'] });
  void queryClient.invalidateQueries({ queryKey: ['batch', 'bank-history'] });
  void queryClient.invalidateQueries({ queryKey: ['pool-questions'] });
  void queryClient.invalidateQueries({ queryKey: ['assignment'] });
  void queryClient.invalidateQueries({ queryKey: ['assignments'] });
  void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
}
