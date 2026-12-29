import { refreshReferences } from '../libraryCache';
import { useMutation } from '@tanstack/react-query';
import type { PaperDetail } from '@hongbi/schema';
import { normalizeQuestionNo } from '@hongbi/schema';
import { api } from '@/lib/api';
import type { usePaperSession } from './usePaperSession';

export function usePaperMutations(data: ReturnType<typeof usePaperSession>) {
  const {
    paperId, queryClient, push, addQuestionLock, setSelectedQid, setEditingMeta, metaTitle, metaSubject,
    setSelectionAnchorQid, questions,
  } = data;

  const promoteDraftToLibraryMutation = useMutation({
    mutationFn: () => api.updatePaper(paperId!, { sourceKind: 'library' }),
    onSuccess: (updated) => {
      queryClient.setQueryData<PaperDetail | undefined>(['paper', paperId], (prev) =>
        prev ? { ...prev, ...updated, sourceKind: 'library' } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      push('已转为正式试卷，题目入库状态另行管理', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const updateMetaMutation = useMutation({
    mutationFn: () => api.updatePaper(paperId!, { title: metaTitle.trim(), subject: metaSubject.trim() }),
    onSuccess: () => {
      setEditingMeta(false);
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      void queryClient.invalidateQueries({ queryKey: ['question-references'] });
      push('试卷信息已更新', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const updateTemplateMutation = useMutation({
    mutationFn: (promptTemplateId: string) =>
      api.updatePaper(paperId!, { promptTemplateId: promptTemplateId || null }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      push('提取口径模板已保存，点击「重新提取」即可按新模板重新转录', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const addQuestionMutation = useMutation({
    mutationFn: () => {
      const used = new Set(questions.map((q) => normalizeQuestionNo(q.no)));
      let candidate = 1;
      while (used.has(normalizeQuestionNo(String(candidate)))) {
        candidate += 1;
      }
      const nextNo = String(candidate);
      return api.addPaperQuestion(paperId!, {
        no: nextNo,
        kind: 'written',
        maxScore: 5,
        stemLatex: `请编辑第 ${nextNo} 题题干（支持公式）`,
      });
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      refreshReferences(queryClient);
      setSelectedQid(created.id);
      setSelectionAnchorQid(created.id);
      push(`已新增第 ${created.no} 题`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => addQuestionLock.release(),
  });

  const indexMutation = useMutation({
    mutationFn: () => api.indexPaper(paperId!, true),
    onSuccess: () => push('已提交后台智能检索索引任务', 'success'),
    onError: (err) => push((err as Error).message, 'error'),
  });

  const retryMutation = useMutation({
    mutationFn: () => api.runPaper(paperId!),
    onSuccess: (updated) => {
      // 立即将缓存切入 queued 态，避免 GET 刷新或 SSE 延迟期间提取模板下拉框提前解锁
      queryClient.setQueryData<PaperDetail | undefined>(['paper', paperId], (prev) =>
        prev ? { ...prev, ...updated, status: updated?.status ?? 'queued' } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      push('已重新启动整卷提取', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  return {
    promoteDraftToLibraryMutation, updateMetaMutation, updateTemplateMutation, addQuestionMutation,
    indexMutation, retryMutation,
  };
}
