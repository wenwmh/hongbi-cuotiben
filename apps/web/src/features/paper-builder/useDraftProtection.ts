import { useEffect } from 'react';
import { buildDirtyQuestionPatch } from '../papers/paperQuestionDraft';

import type { QuestionForm } from './useQuestionForm';
import type { useQuestionSave } from './useQuestionSave';

export function useDraftProtection(
  form: QuestionForm,
  questionSave: ReturnType<typeof useQuestionSave>,
) {
  const { question, editorHandleRef, baseQuestion, baseQuestionRef, draft, editError, syncFormToQuestionSnapshot } = form;
  const { saveCurrent } = questionSave;
  const isDirty = Boolean(editError) || buildDirtyQuestionPatch(baseQuestion, draft).dirtyFields.length > 0;

  // 后台重拉（如切回标签页触发 usePaperEvents）带来更新时：
  // 仅当本地无未保存改动时无感同步到最新快照；若已有本地脏草稿，则冻结 baseQuestion 确保保存时触发 412 冲突弹窗
  useEffect(() => {
    if (question.id !== baseQuestionRef.current.id) return;
    if (question.updatedAt === baseQuestionRef.current.updatedAt) return;
    if (!isDirty) {
      syncFormToQuestionSnapshot(question);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [question.id, question.updatedAt]);

  if (editorHandleRef) {
    editorHandleRef.current = {
      questionId: question.id,
      isDirty: () => isDirty,
      discardDraft: () => syncFormToQuestionSnapshot(question),
      saveBeforeMerge: saveCurrent,
      saveCurrent,
    };
  }
  useEffect(() => {
    return () => {
      if (editorHandleRef && editorHandleRef.current?.questionId === question.id) {
        editorHandleRef.current = null;
      }
    };
  }, [editorHandleRef, question.id]);
  return isDirty;
}
