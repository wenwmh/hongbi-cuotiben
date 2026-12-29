import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import type { useBatchDetail } from './useBatchDetail';

export function useBatchPapers({ detail }: {
  detail: ReturnType<typeof useBatchDetail>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { batchId, batch, assignmentActions } = detail;
  const [linkPaperOpen, setLinkPaperOpen] = useState(false);
  const [promoteModalOpen, setPromoteModalOpen] = useState(false);
  const [linkPaperId, setLinkPaperId] = useState('');
  const [linkPaperFieldError, setLinkPaperFieldError] = useState<string>();
  const [linkPaperFormError, setLinkPaperFormError] = useState<string>();
  const linkPaperLock = useSubmitLock();
  const solveAnchorLock = useSubmitLock();
  const promoteDraftLock = useSubmitLock();

  useEffect(() => {
    setLinkPaperOpen(false);
    setPromoteModalOpen(false);
    setLinkPaperFieldError(undefined);
    setLinkPaperFormError(undefined);
  }, [batchId]);

  function openLinkPaper() {
    setLinkPaperId(batch?.paperId ?? '');
    setLinkPaperFieldError(undefined);
    setLinkPaperFormError(undefined);
    setLinkPaperOpen(true);
  }

  const papersQuery = useQuery({
    queryKey: ['papers'],
    queryFn: api.listPapers,
    enabled: linkPaperOpen || assignmentActions.editOpen,
  });

  const linkPaperMutation = useMutation({
    mutationFn: () => api.linkBatchPaper(batchId!, linkPaperId),
    onSuccess: (res) => {
      setLinkPaperOpen(false);
      setLinkPaperFieldError(undefined);
      setLinkPaperFormError(undefined);
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId, 'stats'] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      void queryClient.invalidateQueries({ queryKey: ['submission'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push(`已按题号关联试卷，共更新 ${res.matched} 条答题记录与对应错题`, 'success');
    },
    onError: (err) => setLinkPaperFormError((err as Error).message),
    onSettled: () => linkPaperLock.release(),
  });

  const solveAnchorMutation = useMutation({
    mutationFn: (targetBatchId: string) => api.solveBatchAnchor(targetBatchId),
    onSuccess: (_saved, targetBatchId) => {
      void queryClient.invalidateQueries({ queryKey: ['batch', targetBatchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      push('已启动批次独立求解定锚，完成后将自动同步标准答案与采分点', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => solveAnchorLock.release(),
  });

  const promoteDraftPaperMutation = useMutation({
    mutationFn: (vars: { targetBatchId: string; title: string }) =>
      api.promoteBatchPaper(vars.targetBatchId, {
        fromDraft: true,
        title: vars.title,
      }),
    onSuccess: (res, vars) => {
      void queryClient.invalidateQueries({ queryKey: ['batch', vars.targetBatchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      push(`已将草稿标准保存为正式试卷（共 ${res.questionCount} 题）并关联 ${res.matched} 条答题记录`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => promoteDraftLock.release(),
  });

  return {
    openLinkPaper, linkPaperOpen, setLinkPaperOpen, promoteModalOpen, setPromoteModalOpen, linkPaperId,
    setLinkPaperId, linkPaperFieldError, setLinkPaperFieldError, linkPaperFormError,
    setLinkPaperFormError, linkPaperLock, solveAnchorLock, promoteDraftLock, papersQuery,
    linkPaperMutation, solveAnchorMutation, promoteDraftPaperMutation,
  };
}
