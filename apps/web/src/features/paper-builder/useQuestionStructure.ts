import { refreshReferences } from '../papers/libraryCache';
import { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { PaperDetail } from '@hongbi/schema';
import { api, ApiError } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';

import type { PaperSplitDraft } from './questionFields';
import type { QuestionForm } from './useQuestionForm';

export function useQuestionStructure(
  form: QuestionForm,
) {
  const {
    paperId, question, onDeleted, onStaleReload, onSelectQuestion, queryClient, push,
  } = form;
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();
  const deleteVersionRef = useRef<string | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const deleteLock = useSubmitLock();
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitDrafts, setSplitDrafts] = useState<PaperSplitDraft[]>([]);
  const [splitFieldErrors, setSplitFieldErrors] = useState<Record<string, string>>({});
  const [splitFormError, setSplitFormError] = useState<string>();
  const splitLock = useSubmitLock();
  const deleteMutation = useMutation({
    mutationFn: (expectedUpdatedAt: string) => api.deletePaperQuestion(question.id, expectedUpdatedAt),
    onSuccess: () => {
      setDeleteOpen(false);
      setDeleteError(undefined);
      deleteVersionRef.current = null;
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      refreshReferences(queryClient);
      push('已从本卷移除该题', 'info');
      onDeleted(question.id);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 412) {
        setDeleteOpen(false);
        setDeleteError(undefined);
        deleteVersionRef.current = null;
        push('本题内容已变更或已重新关联，未执行移除。已重新加载最新题面，请核对后再决定。', 'info');
        void onStaleReload();
        return;
      }
      setDeleteError((err as Error).message);
    },
    onSettled: () => deleteLock.release(),
  });

  const splitMutation = useMutation({
    mutationFn: (parts: Array<{ no: string; maxScore: number; stemLatex: string; answerLatex: string }>) =>
      api.splitPaperQuestion(question.id, { parts }),
    onSuccess: (created) => {
      setSplitOpen(false);
      setSplitFieldErrors({});
      setSplitFormError(undefined);
      // 同步将拆分结果写入缓存并触发编辑器重建，避免留在第一题直接保存时覆盖刚拆分的新题干/采分点
      queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) => {
        if (!prev) return prev;
        const idx = prev.questions.findIndex((q) => q.id === question.id);
        if (idx < 0) return prev;
        const nextQuestions = [
          ...prev.questions.slice(0, idx),
          ...created,
          ...prev.questions.slice(idx + 1),
        ].map((q, orderIndex) => ({ ...q, orderIndex }));
        return { ...prev, questions: nextQuestions };
      });
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      refreshReferences(queryClient);
      if (created[0]) onSelectQuestion(created[0].id, true);
      push(`已拆分为 ${created.length} 道小问`, 'success');
    },
    onError: (err) => setSplitFormError((err as Error).message),
    onSettled: () => splitLock.release(),
  });

  return {
    deleteOpen, setDeleteOpen, deleteError, setDeleteError, deleteVersionRef, deleteTrigger,
    deleteLock, splitOpen, setSplitOpen, splitDrafts, setSplitDrafts, splitFieldErrors,
    setSplitFieldErrors, splitFormError, setSplitFormError, splitLock, deleteMutation,
    splitMutation,
  };
}
