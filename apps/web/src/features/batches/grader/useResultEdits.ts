import { useMutation } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { formatQuestionHeading } from '@/lib/format';
import { invalidateBatchAndAssignmentCaches } from '../../review/gradeCache';
import type { useGradeRoute } from './useGradeRoute';
import type { useGradeUndo } from './useGradeUndo';
import type { useGradeDialogs } from './useGradeDialogs';
import type { useGradeSelection } from './useGradeSelection';

export function useResultEdits(
  route: ReturnType<typeof useGradeRoute>,
  undo: ReturnType<typeof useGradeUndo>,
  dialogs: ReturnType<typeof useGradeDialogs>,
  selection: ReturnType<typeof useGradeSelection>,
) {
  const { batchId, queryClient, push, activeSubmissionIdRef } = route;
  const { clearUndoIfMatches } = undo;
  const {
    setSplitTarget, setSplitFieldErrors, setSplitFormError, splitLock, setMergeTarget,
    setMergeFieldErrors, setMergeFormError, mergeLock, setAddOpen, setAddNo, setAddFieldErrors,
    setAddFormError, addLock, setDeleteTarget, setDeleteError, deleteLock,
  } = dialogs;
  const { selectResult } = selection;

  const splitMutation = useMutation({
    mutationFn: (vars: {
      targetSubmissionId: string;
      targetId: string;
      parts: Array<{ questionNo: string; maxScore: number; score?: number; comment?: string }>;
      autoRegrade: boolean;
    }) => api.splitResult(vars.targetId, { parts: vars.parts, autoRegrade: vars.autoRegrade }),
    onSuccess: (created, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        clearUndoIfMatches(vars.targetId);
        setSplitTarget(null);
        setSplitFieldErrors({});
        setSplitFormError(undefined);
        if (created[0]) selectResult(created[0].id);
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push(
        vars.autoRegrade
          ? `已拆分为 ${created.length} 道小问并提交 AI 定向重批`
          : `已拆分为 ${created.length} 道小问`,
        'success',
      );
    },
    onError: (err) => setSplitFormError((err as Error).message),
    onSettled: () => splitLock.release(),
  });

  const mergeMutation = useMutation({
    mutationFn: (vars: {
      targetSubmissionId: string;
      resultIds: [string, string];
      questionNo: string;
      maxScore: number;
    }) =>
      api.mergeResults(vars.targetSubmissionId, {
        resultIds: vars.resultIds,
        questionNo: vars.questionNo,
        maxScore: vars.maxScore,
      }),
    onSuccess: (merged, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        vars.resultIds.forEach((id) => clearUndoIfMatches(id));
        setMergeTarget(null);
        setMergeFieldErrors({});
        setMergeFormError(undefined);
        selectResult(merged.id);
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push(`已合并为${formatQuestionHeading(merged.questionNo)}`, 'success');
    },
    onError: (err) => setMergeFormError((err as Error).message),
    onSettled: () => mergeLock.release(),
  });

  const addResultMutation = useMutation({
    mutationFn: (vars: {
      targetSubmissionId: string;
      questionNo: string;
      page: number;
      maxScore: number;
      autoRegrade: boolean;
    }) =>
      api.createQuestionResult(vars.targetSubmissionId, {
        questionNo: vars.questionNo,
        page: vars.page,
        maxScore: vars.maxScore,
        autoRegrade: vars.autoRegrade,
      }),
    onSuccess: (created, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        setAddOpen(false);
        setAddNo('');
        setAddFieldErrors({});
        setAddFormError(undefined);
        selectResult(created.id);
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      const heading = formatQuestionHeading(created.questionNo);
      push(
        vars.autoRegrade ? `已补录${heading}并启动 AI 批改` : `已补录${heading}`,
        'success',
      );
    },
    onError: (err) => setAddFormError((err as Error).message),
    onSettled: () => addLock.release(),
  });

  const deleteResultMutation = useMutation({
    mutationFn: (vars: { id: string; targetSubmissionId: string }) => api.deleteResult(vars.id),
    onSuccess: (_data, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        clearUndoIfMatches(vars.id);
        setDeleteTarget(null);
        setDeleteError(undefined);
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push('已删除该题并重算总分', 'info');
    },
    onError: (err) => setDeleteError((err as Error).message),
    onSettled: () => deleteLock.release(),
  });

  return { splitMutation, mergeMutation, addResultMutation, deleteResultMutation };
}
