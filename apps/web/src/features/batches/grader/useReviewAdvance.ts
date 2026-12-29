import { useCallback } from 'react';
import { useMutation, useMutationState } from '@tanstack/react-query';
import type { SubmissionDetail } from '@hongbi/schema';
import { api } from '@/lib/api';
import { formatQuestionHeading } from '@/lib/format';
import { isTextEntryShortcutTarget } from '@/lib/shortcuts';
import { requiresReview } from '../CompactReviewEvidence';
import { mergeResultIntoSubmissionCache, invalidateBatchAndAssignmentCaches } from '../../review/gradeCache';
import type { useGradeRoute } from './useGradeRoute';
import type { useGradeUndo } from './useGradeUndo';
import type { useGradeSelection } from './useGradeSelection';

export function useReviewAdvance(
  route: ReturnType<typeof useGradeRoute>,
  undo: ReturnType<typeof useGradeUndo>,
  selection: ReturnType<typeof useGradeSelection>,
) {
  const {
    batchId, submissionId, queryClient, push, autoAdvanceOnReview, cardRefs, selectionOriginRef,
    setSelectionScrollSeq, setFocusAnchorSeq, filter, selectedIdRef, keyboardFocusResultRef,
    activeSubmissionIdRef,
  } = route;
  const { beginSave, gradeSaved } = undo;
  const { selectResult } = selection;

  const advanceToNextReview = useCallback(
    (justReviewedId: string, targetSubmissionId: string, includeDisputes = false) => {
      if (!autoAdvanceOnReview || selectedIdRef.current !== justReviewedId) return;
      if (!targetSubmissionId || activeSubmissionIdRef.current !== targetSubmissionId) return;
      const latest = queryClient.getQueryData<SubmissionDetail>(['submission', targetSubmissionId]);
      const visible = filter === 'wrong'
        ? latest?.results.filter((r) => ['wrong', 'partial', 'blank'].includes(r.verdict))
        : latest?.results;
      if (!visible) return;
      const curIdx = visible.findIndex((r) => r.id === justReviewedId);
      const remaining = [...visible.slice(curIdx + 1), ...visible.slice(0, Math.max(0, curIdx))]
        // 确认按钮同时推进未裁定分歧。快捷改分仍遵循原有存疑队列。
        .find((r) => r.id !== justReviewedId && (includeDisputes ? requiresReview(r) : r.status === 'needs_review'));
      if (remaining) {
        if (cardRefs.current.get(justReviewedId)?.contains(document.activeElement)) {
          keyboardFocusResultRef.current = {
            id: remaining.id,
            editScore: isTextEntryShortcutTarget(document.activeElement),
          };
        }
        selectionOriginRef.current = 'auto_advance';
        selectResult(remaining.id);
        setSelectionScrollSeq((n) => n + 1);
        setFocusAnchorSeq((n) => n + 1);
      }
    },
    [autoAdvanceOnReview, queryClient, filter, selectResult],
  );

  // 同一道题的按钮、得分框与快捷键共用在途状态；切到别题无需等待。
  const saveKey = ['grade-result', submissionId];
  const savingIds = useMutationState({
    filters: { mutationKey: saveKey, status: 'pending' },
    select: (mutation) => (mutation.state.variables as { targetResultId: string }).targetResultId,
  });
  const quickShortcutPatchMutation = useMutation({
    mutationKey: saveKey,
    onMutate: beginSave,
    mutationFn: async ({
      targetResultId: resultId,
      body,
    }: {
      targetSubmissionId: string;
      targetResultId: string;
      body: Parameters<typeof api.patchResult>[1];
      questionNo: string;
      label: string;
      wasNeedsReview: boolean;
    }) => {
      const updated = await api.patchResult(resultId, body);
      const undoToken = api.getLastUndoToken(resultId);
      return { updated, undoToken };
    },
    onSuccess: ({ updated, undoToken }, vars, order) => {
      mergeResultIntoSubmissionCache(queryClient, vars.targetSubmissionId, updated, batchId);
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      const resolvedHeading = formatQuestionHeading(vars.questionNo);
      gradeSaved(vars, order, `${resolvedHeading}已标为${vars.label}`, undoToken, `已撤销${resolvedHeading}改判`);
      if (vars.wasNeedsReview && updated.status === 'ok') {
        advanceToNextReview(vars.targetResultId, vars.targetSubmissionId);
      }
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  return { advanceToNextReview, savingIds, quickShortcutPatchMutation };
}
