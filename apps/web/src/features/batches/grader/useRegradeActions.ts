import { useMemo } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, type RegradeInput } from '@/lib/api';
import { formatQuestionHeading } from '@/lib/format';
import { invalidateBatchAndAssignmentCaches } from '../../review/gradeCache';
import type { useGradeRoute } from './useGradeRoute';
import type { useGradeUndo } from './useGradeUndo';
import type { useGradeDialogs } from './useGradeDialogs';

export function useRegradeActions(
  route: ReturnType<typeof useGradeRoute>,
  undo: ReturnType<typeof useGradeUndo>,
  dialogs: ReturnType<typeof useGradeDialogs>,
) {
  const { batchId, submissionId, queryClient, push, activeSubmissionIdRef } = route;
  const { clearUndoIfMatches } = undo;
  const {
    regradeTarget, setRegradeTarget, setRegradeInstructions, setRegradeTemplateId, setRegradeFormError,
    regradeLock, setPendingRegradeIds, linkPaperOpen, setLinkPaperOpen, linkPaperId,
    setLinkPaperFormError, linkPaperLock, setCalibrateItem, setCalibrateInstructions,
    setCalibrateIncludeOverridden, setCalibrateFormError, calibrateLock,
  } = dialogs;

  const rerunSubMutation = useMutation({
    mutationFn: (vars: { targetSubmissionId: string }) => api.runSubmission(vars.targetSubmissionId),
    onSuccess: (_res, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        clearUndoIfMatches();
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      push('已重新提交本卷 AI 批改', 'info');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const regradeMutation = useMutation({
    mutationFn: ({
      resultId,
      input,
    }: {
      targetSubmissionId: string;
      resultId: string;
      input?: RegradeInput;
      fromModal?: boolean;
    }) => (input ? api.regradeResult(resultId, input) : api.regradeResult(resultId)),
    onMutate: ({ resultId }) => {
      setPendingRegradeIds((prev) => ({ ...prev, [resultId]: true }));
    },
    onSuccess: (_res, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        clearUndoIfMatches(vars.resultId);
        if (regradeTarget?.resultId === vars.resultId) {
          setRegradeTarget(null);
          setRegradeInstructions('');
          setRegradeTemplateId('');
          setRegradeFormError(undefined);
        }
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      push('已提交单题高清 AI 重批，其余题目可继续正常改分', 'info');
    },
    onError: (err, vars) => {
      const message = (err as Error).message;
      if (vars.fromModal) setRegradeFormError(message);
      else push(message, 'error');
    },
    onSettled: (_data, _err, vars) => {
      if (vars.fromModal) regradeLock.release();
      setPendingRegradeIds((prev) => {
        if (!prev[vars.resultId]) return prev;
        const next = { ...prev };
        delete next[vars.resultId];
        return next;
      });
    },
  });

  const linkPapersQuery = useQuery({
    queryKey: ['papers'],
    queryFn: () => api.listPapers(),
    enabled: linkPaperOpen,
  });
  const linkablePapers = useMemo(
    () => (linkPapersQuery.data ?? []).filter((p) => p.status === 'done'),
    [linkPapersQuery.data],
  );
  const linkPaperMutation = useMutation({
    mutationFn: () => api.linkBatchPaper(batchId!, linkPaperId),
    onSuccess: (res) => {
      setLinkPaperOpen(false);
      setLinkPaperFormError(undefined);
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push(`已关联题库试卷并回绑 ${res.matched} 条题次，可直接重批实现零重复提取`, 'success');
    },
    onError: (err) => setLinkPaperFormError((err as Error).message),
    onSettled: () => linkPaperLock.release(),
  });

  const calibrateQuestionMutation = useMutation({
    mutationFn: (vars: {
      targetBatchId: string;
      targetSubmissionId: string | undefined;
      questionNo: string;
      paperQuestionId?: string | null;
      exampleResultId: string;
      instructions?: string;
      includeAlreadyOverridden: boolean;
    }) =>
      api.calibrateBatchQuestion(vars.targetBatchId, {
        questionNo: vars.questionNo,
        ...(vars.paperQuestionId ? { paperQuestionId: vars.paperQuestionId } : {}),
        exampleResultIds: [vars.exampleResultId],
        ...(vars.instructions ? { instructions: vars.instructions } : {}),
        includeAlreadyOverridden: vars.includeAlreadyOverridden,
      }),
    onSuccess: (res, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        setCalibrateItem(null);
        setCalibrateInstructions('');
        setCalibrateIncludeOverridden(false);
        setCalibrateFormError(undefined);
      }
      invalidateBatchAndAssignmentCaches(queryClient, vars.targetBatchId);
      if (res.queued === 0) {
        push(`${formatQuestionHeading(vars.questionNo)}其余答卷均已人工确认或正在重批中，无需重复校准`, 'info');
      } else {
        push(`已用当前判例向全班其余 ${res.queued} 份${formatQuestionHeading(vars.questionNo)}发起尺度校准`, 'success');
      }
    },
    onError: (err) => setCalibrateFormError((err as Error).message),
    onSettled: () => calibrateLock.release(),
  });

  return {
    rerunSubMutation, regradeMutation, linkPapersQuery, linkablePapers, linkPaperMutation,
    calibrateQuestionMutation,
  };
}
