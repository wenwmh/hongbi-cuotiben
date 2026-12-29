import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Topic } from '@hongbi/schema';
import { api } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import { chunkMistakeIds } from '../useMistakeBulkDelete';
import type { MistakeCluster } from '../clusters';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useMistakeSelection } from './useMistakeSelection';

export function useMistakeDeletion({ filters, selection }: {
  filters: ReturnType<typeof useMistakeFilters>;
  selection: ReturnType<typeof useMistakeSelection>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { setImageSearchState, setSelectedTopicId, selectedTopicId } = filters;
  const { setCheckedIds } = selection;
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<
    { kind: 'mistake'; cluster: MistakeCluster } | { kind: 'topic'; item: Topic } | null
  >(null);
  const [deleteError, setDeleteError] = useState<string>();
  const deleteLock = useSubmitLock();

  const deleteTopicMutation = useMutation({
    mutationFn: (id: string) => api.deleteTopic(id),
    onSuccess: (_, id) => {
      if (selectedTopicId === id) setSelectedTopicId(null);
      setDeleteTarget(null);
      setDeleteError(undefined);
      void queryClient.invalidateQueries({ queryKey: ['topics'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push('专题已删除', 'info');
    },
    onError: (err) => setDeleteError((err as Error).message),
    onSettled: () => deleteLock.release(),
  });

  const deleteMistakeMutation = useMutation({
    mutationFn: async (cluster: MistakeCluster) => {
      if (cluster.memberIds.length > 1) {
        for (const ids of chunkMistakeIds(cluster.memberIds)) {
          await api.bulkMistakes({ ids, action: 'delete' });
        }
        return cluster.memberIds;
      }
      await api.deleteMistake(cluster.primary.id);
      return [cluster.primary.id];
    },
    onSuccess: (deletedIds) => {
      const deletedSet = new Set(deletedIds);
      setImageSearchState((prev) =>
        prev ? { ...prev, items: prev.items.filter((m) => !deletedSet.has(m.id)) } : prev,
      );
      setCheckedIds((prev) => {
        const next = new Set(prev);
        for (const id of deletedIds) next.delete(id);
        return next;
      });
      setDeleteTarget(null);
      setDeleteError(undefined);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push(
        deletedIds.length > 1 ? `已删除该共性错题下的全部 ${deletedIds.length} 条记录` : '错题已删除',
        'info',
      );
    },
    onError: (err) => setDeleteError((err as Error).message),
    onSettled: () => deleteLock.release(),
  });

  return {
    deleteTriggerRef, deleteTarget, setDeleteTarget, deleteError, setDeleteError, deleteLock,
    deleteTopicMutation, deleteMistakeMutation,
  };
}
