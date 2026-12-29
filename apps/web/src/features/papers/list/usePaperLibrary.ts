import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Paper } from '@hongbi/schema';
import { useToast } from '@/app/providers';
import { api } from '@/lib/api';
import { paperEditorPath, usePaperList } from '../../bank/usePaperList';
import { usePaperDeletion } from '../PaperDeletion';
import { refreshReferences } from '../libraryCache';

export function usePaperLibrary(tab: string, classId: string | null, onDeleted: (id: string) => void) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const prevPaperStatusesRef = useRef<Map<string, Paper['status']> | null>(null);
  const [sourceFilter, setSourceFilter] = useState<'all' | 'library' | 'draft'>('all');
  const papersQuery = useQuery({
    queryKey: ['papers'],
    queryFn: api.listPapers,
    refetchInterval: (query) =>
      query.state.data?.some((p) => p.status === 'queued' || p.status === 'extracting') ? 2500 : false,
  });
  const retryMutation = useMutation({
    mutationFn: (id: string) => api.runPaper(id),
    onSuccess: (_, id) => {
      void queryClient.invalidateQueries({ queryKey: ['paper', id] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      push('已重新启动试卷结构化提取', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const promoteToLibraryMutation = useMutation({
    mutationFn: (id: string) => api.updatePaper(id, { sourceKind: 'library' }),
    onSuccess: (updated) => {
      queryClient.setQueryData<Paper[]>(['papers'], (prev) =>
        prev
          ? prev.map((item) => (item.id === updated.id ? { ...item, ...updated, sourceKind: 'library' } : item))
          : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      void queryClient.invalidateQueries({ queryKey: ['paper', updated.id] });
      push(`「${updated.title}」已转为正式试卷，题库入库状态另行管理`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  // 监听试卷提取状态迁移：仅对从 queued/extracting 转为终态的条目弹出通知，避免首屏加载误弹
  useEffect(() => {
    const list = papersQuery.data;
    if (!list) return;
    const prevMap = prevPaperStatusesRef.current;
    if (!prevMap) {
      prevPaperStatusesRef.current = new Map(list.map((p) => [p.id, p.status]));
      return;
    }
    for (const p of list) {
      const prev = prevMap.get(p.id);
      if (prev === 'queued' || prev === 'extracting') {
        if (p.status === 'done' || p.status === 'failed') {
          void queryClient.invalidateQueries({ queryKey: ['paper', p.id] });
        }
        if (p.status === 'done') {
          refreshReferences(queryClient);
          push(`试卷「${p.title}」提取完成，可立即进入校对`, 'success', {
            action: {
              label: '立即校对',
              onClick: () => navigate(paperEditorPath(p.id, classId)),
            },
          });
        } else if (p.status === 'failed') {
          push(`试卷「${p.title}」提取失败：${p.error || '请查看详情或重试'}`, 'error', {
            action: {
              label: '查看详情',
              onClick: () => navigate(paperEditorPath(p.id, classId)),
            },
          });
        }
      }
    }
    prevPaperStatusesRef.current = new Map(list.map((p) => [p.id, p.status]));
  }, [papersQuery.data, push, navigate, queryClient, classId]);

  const { papers, draftPapersCount, visiblePapers } = usePaperList(papersQuery.data, sourceFilter);
  const deletion = usePaperDeletion(visiblePapers, `${tab}-${sourceFilter}`, onDeleted);

  function addPaper(created: Paper) {
    queryClient.setQueryData<Paper[]>(['papers'], (prev = []) => {
      if (prev.some((item) => item.id === created.id)) {
        return prev.map((item) => (item.id === created.id ? created : item));
      }
      return [created, ...prev];
    });
    prevPaperStatusesRef.current?.set(created.id, created.status);
    void queryClient.invalidateQueries({ queryKey: ['papers'] });
  }

  return {
    classId, papersQuery, papers, draftPapersCount, visiblePapers, deletion, sourceFilter,
    setSourceFilter, retryMutation, promoteToLibraryMutation, addPaper,
  };
}

export type PaperLibrary = ReturnType<typeof usePaperLibrary>;
