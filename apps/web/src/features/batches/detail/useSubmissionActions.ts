import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import type { useBatchDetail } from './useBatchDetail';

export function useSubmissionActions({ detail }: {
  detail: ReturnType<typeof useBatchDetail>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const navigate = useNavigate();
  const { batchId } = detail;
  // 删除确认弹窗
  const [deleteSubTarget, setDeleteSubTarget] = useState<{ id: string; label: string } | null>(null);
  const [deleteSubError, setDeleteSubError] = useState<string>();
  const deleteSubLock = useSubmitLock();
  const [deleteBatchOpen, setDeleteBatchOpen] = useState(false);
  const [deleteBatchError, setDeleteBatchError] = useState<string>();
  const deleteBatchLock = useSubmitLock();
  const retryFailedLock = useSubmitLock();
  const retrySubLock = useSubmitLock();
  const retryFailedBatchMutation = useMutation({
    mutationFn: () => api.runBatchFailed(batchId!),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push(`已将 ${res.queued} 份失败答卷重新加入批改队列`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => retryFailedLock.release(),
  });

  const retrySubMutation = useMutation({
    mutationFn: (subId: string) => api.runSubmission(subId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push('已重新启动该答卷的整卷批改', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => retrySubLock.release(),
  });

  const deleteSubMutation = useMutation({
    mutationFn: (subId: string) => api.deleteSubmission(subId),
    onSuccess: () => {
      setDeleteSubTarget(null);
      setDeleteSubError(undefined);
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId, 'stats'] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push('答卷已删除', 'info');
    },
    onError: (err) => setDeleteSubError((err as Error).message),
    onSettled: () => deleteSubLock.release(),
  });

  const deleteBatchMutation = useMutation({
    mutationFn: () => api.deleteBatch(batchId!),
    onSuccess: () => {
      setDeleteBatchError(undefined);
      queryClient.removeQueries({ queryKey: ['assignment'] });
      if (batchId) queryClient.removeQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push('阅卷任务已删除', 'info');
      navigate('/batches', { replace: true });
    },
    onError: (err) => setDeleteBatchError((err as Error).message),
    onSettled: () => deleteBatchLock.release(),
  });

  const publishMutation = useMutation({
    mutationFn: (patch: { published?: boolean; showAnswers?: boolean }) => api.publishBatch(batchId!, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push('发布设置已更新', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  return {
    deleteSubTarget, setDeleteSubTarget, deleteSubError, setDeleteSubError, deleteSubLock,
    deleteBatchOpen, setDeleteBatchOpen, deleteBatchError, setDeleteBatchError, deleteBatchLock,
    retryFailedLock, retrySubLock, retryFailedBatchMutation, retrySubMutation, deleteSubMutation,
    deleteBatchMutation, publishMutation,
  };
}
