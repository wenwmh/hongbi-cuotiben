import { useLayoutEffect } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { QuestionResult, ReviewCandidate } from '@hongbi/schema';
import { api } from '@/lib/api';
import { formatQuestionHeading, formatScore } from '@/lib/format';
import { useToast } from '@/app/providers';
import { mergeResultIntoSubmissionCache, invalidateBatchAndAssignmentCaches } from './gradeCache';
import type { GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';

export function useGradeWrites(card: GradeCardProps, draft: GradeDraft) {
  const {
    batchId, item, selected, compact, regradingPending, undoPendingExternal, savePending, submissionDone,
    onAfterReview, onBeginSave, onGradeSaved,
  } = card;
  const {
    scoreDirty, setScoreDirty, scoreRef, returnFocus, commentDirty, setCommentDirty, setCommentEditing,
    setScoresOpen, review, clearReview, rubricDrafts, setRubricDrafts, setRubricDraftSourceSig,
    setRubricDraftBaseUpdatedAt, setStepConflictNotice, latestServerStepsRef, latestUpdatedAtRef,
    stepDirty, setStepDirty, applyRestoredResult, hasUnsavedEdits,
  } = draft;
  const queryClient = useQueryClient();
  const { push } = useToast();

  const patchMutation = useMutation({
    mutationKey: ['grade-result', item.submissionId],
    onMutate: onBeginSave,
    mutationFn: async (vars: {
      targetSubmissionId: string;
      targetResultId: string;
      questionNo: string;
      body: Parameters<typeof api.patchResult>[1];
      stepKey?: string;
      allowUndo?: boolean;
      wasNeedsReview?: boolean;
      includeDisputes?: boolean;
      label?: string | ((updated: QuestionResult) => string);
    }) => {
      const updated = await api.patchResult(vars.targetResultId, vars.body);
      const undoToken = api.getLastUndoToken(vars.targetResultId);
      return { updated, undoToken };
    },
    onSuccess: ({ updated, undoToken }, vars, order) => {
      clearReview();
      const nextSteps = updated.stepScores ?? [];
      latestServerStepsRef.current = nextSteps;
      latestUpdatedAtRef.current = updated.updatedAt;
      // 同步合入详情缓存（保留 paperQuestion 并重算总分与待核数），连续修改多个采分点绝不使用旧快照
      mergeResultIntoSubmissionCache(queryClient, vars.targetSubmissionId, updated, batchId);
      if (vars.body.score !== undefined) setScoreDirty(false);
      if (vars.body.comment !== undefined) {
        setCommentDirty(false);
        setCommentEditing(false);
      }
      // 单步重试期间，其他步骤可能仍有未提交的修改。
      const savedKey = vars.stepKey;
      if (savedKey) {
        setStepDirty((prev) => {
          const next = { ...prev };
          delete next[savedKey];
          return next;
        });
        const hasOtherStepDraft = Object.keys(stepDirty).some((key) => key !== savedKey);
        if (!selected && !hasOtherStepDraft && !scoreDirty && !commentDirty && rubricDrafts === null) {
          setScoresOpen(false);
        }
      }
      setStepConflictNotice(null);
      if (nextSteps.length > 0) {
        setRubricDrafts(null);
        setRubricDraftSourceSig(null);
        setRubricDraftBaseUpdatedAt(null);
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      const resolvedHeading = formatQuestionHeading(vars.questionNo);
      const resolvedLabel = typeof vars.label === 'function' ? vars.label(updated) : vars.label;
      onGradeSaved(vars, order, resolvedLabel || '', vars.allowUndo ? undoToken : null,
        `已撤销${resolvedHeading}改判并恢复原状态`);
      if (vars.wasNeedsReview && updated.status === 'ok') {
        onAfterReview(vars.targetResultId, vars.targetSubmissionId, vars.includeDisputes);
      }
    },
    onError: (err, vars) => {
      push((err as Error).message, 'error');
      const status = (err as { status?: number }).status;
      if (status === 409) {
        void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      }
    },
  });

  const resolveRecheckMutation = useMutation({
    mutationKey: ['grade-result', item.submissionId],
    mutationFn: async (vars: {
      targetResultId: string;
      targetSubmissionId: string;
      questionNo: string;
      selection: { choice: 'primary' | 'recheck' } | { candidateKey: ReviewCandidate['key'] };
      expectedUpdatedAt: string;
      wasNeedsReview: boolean;
    }) => {
      const updated = await api.resolveRecheck(vars.targetResultId, {
        ...vars.selection,
        expectedUpdatedAt: vars.expectedUpdatedAt,
      });
      const undoToken = api.getLastUndoToken(vars.targetResultId);
      return { updated, undoToken };
    },
    onMutate: onBeginSave,
    onSuccess: ({ updated, undoToken }, vars, order) => {
      applyRestoredResult(updated);
      mergeResultIntoSubmissionCache(queryClient, vars.targetSubmissionId, updated, batchId);
      setCommentEditing(false);
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      const resolvedHeading = formatQuestionHeading(vars.questionNo);
      const toastLabel =
        'candidateKey' in vars.selection ? resolvedHeading + '已采纳所选判分方案'
        : vars.selection.choice === 'recheck'
          ? updated.score !== null
            ? `${resolvedHeading}已采纳自动复核建议（${formatScore(updated.score)} 分）`
            : `${resolvedHeading}已采纳自动复核建议（转人工判分）`
          : `${resolvedHeading}已采纳主审原判`;
      onGradeSaved(vars, order, toastLabel, undoToken, `已撤销${resolvedHeading}复核裁定并恢复分歧状态`);
      if (vars.wasNeedsReview && updated.status === 'ok') {
        onAfterReview(vars.targetResultId, vars.targetSubmissionId, true);
      }
    },
    onError: (err, vars) => {
      push((err as Error).message, 'error');
      if ((err as { status?: number }).status === 409) {
        void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      }
    },
  });

  useLayoutEffect(() => {
    if (patchMutation.isPending || !returnFocus.current) return;
    returnFocus.current = false;
    if (patchMutation.isError && selected && document.activeElement === document.body) {
      scoreRef.current?.focus({ preventScroll: true });
    }
  }, [patchMutation.isError, patchMutation.isPending, selected]);

  const isRegrading = item.status === 'regrading' || regradingPending;
  const saving =
    savePending ||
    patchMutation.isPending ||
    resolveRecheckMutation.isPending ||
    undoPendingExternal ||
    isRegrading ||
    !submissionDone;
  const deciding = review.count > 0;
  const busy = saving || deciding;

  const showCompactRow =
    compact &&
    !hasUnsavedEdits &&
    !review.differences.length &&
    !savePending &&
    !patchMutation.isPending &&
    !resolveRecheckMutation.isPending &&
    !undoPendingExternal;

  return {
    patchMutation, resolveRecheckMutation, isRegrading, saving, deciding, busy, showCompactRow,
  };
}

export type GradeWrites = ReturnType<typeof useGradeWrites>;
