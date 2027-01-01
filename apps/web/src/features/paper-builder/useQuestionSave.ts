import { refreshSharedQuestion } from '../papers/libraryCache';
import { useRef } from 'react';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useMutation } from '@tanstack/react-query';
import type { PaperDetail, PaperQuestion } from '@hongbi/schema';
import { api, ApiError } from '@/lib/api';
import {
  buildDirtyQuestionPatch,
  computeQuestionConflictDiffs,
  extractConflictRemoteQuestion,
  isQuestionVersionConflictError,
  type NormalizedQuestionDraft,
} from '../papers/paperQuestionDraft';

import type { QuestionForm } from './useQuestionForm';
import { hasSolutionText, hasUnsavedPartAnswers, savePartAnswersNotice } from './questionFields';

export function useQuestionSave(form: QuestionForm) {
  const {
    paperId,
    question,
    queryClient,
    push,
    setBaseQuestion,
    baseQuestionRef,
    setAnswerLatex,
    setAnalysisLatex,
    mountedRef,
    latestUpdatedAtRef,
    setConflictState,
    setConfirmAnswerOpen,
    setReverifyNotice,
    buildNormalizedDraft,
    applySavedQuestion,
  } = form;
  const handleVersionConflict = async (err: unknown, draft: NormalizedQuestionDraft) => {
    let remote = extractConflictRemoteQuestion(err);
    if (!remote) {
      try {
        const latestPaper = await api.getPaper(paperId);
        remote = latestPaper.questions.find((q) => q.id === question.id) ?? null;
      } catch {
        remote = null;
      }
    }
    if (!mountedRef.current) return;
    if (remote) {
      const diffs = computeQuestionConflictDiffs(baseQuestionRef.current, draft, remote);
      setConflictState({
        remote,
        diffs,
        message: (err as Error).message || '该题已被其他窗口修改，请选择保留本地草稿或重新加载远端版本',
      });
      return;
    }
    push((err as Error).message || '检测到版本冲突，请刷新后重试（本地草稿已保留）', 'error');
  };

  const saveMutation = useMutation({
    mutationFn: async (opts?: { forceRemote?: PaperQuestion }) => {
      const draft = buildNormalizedDraft();
      // 始终以本地基线快照 baseQuestionRef.current 计算脏字段；覆盖提交时仅替换 expectedUpdatedAt 为远端最新版本，绝不回滚远端未冲突字段
      const baseSnap = baseQuestionRef.current;
      const expectedUpdatedAt = opts?.forceRemote?.updatedAt ?? baseSnap.updatedAt;
      const { patch, dirtyFields, substantiveStemOrScoreChanged, answerEdited } = buildDirtyQuestionPatch(
        baseSnap,
        draft,
        { expectedUpdatedAt },
      );
      if (dirtyFields.length === 0) {
        return {
          updated: opts?.forceRemote ?? baseSnap,
          noOp: true,
          substantiveStemOrScoreChanged: false,
          answerEdited: false,
          draft,
        };
      }
      try {
        const updated = await api.updatePaperQuestion(question.id, patch);
        return { updated, noOp: false, substantiveStemOrScoreChanged, answerEdited, draft };
      } catch (err) {
        if (isQuestionVersionConflictError(err)) {
          await handleVersionConflict(err, draft);
        }
        throw err;
      }
    },
    onSuccess: ({ updated, noOp, substantiveStemOrScoreChanged, answerEdited }) => {
      setConflictState(null);
      if (noOp) {
        push('本题暂无未保存改动', 'info');
        return;
      }
      applySavedQuestion(updated);
      if (answerEdited) {
        setReverifyNotice(null);
      } else if (substantiveStemOrScoreChanged) {
        setReverifyNotice('已修改题干、分值或采分点，请核对参考答案与解析是否仍与题目一致。');
      }
      push(
        substantiveStemOrScoreChanged && !answerEdited
          ? `第 ${updated.no.trim()} 题已保存，请核对参考答案是否需要同步更新`
          : `第 ${updated.no.trim()} 题已保存并同步整卷内容`,
        'success',
      );
    },
    onError: (err) => {
      if (isQuestionVersionConflictError(err)) return;
      push((err as Error).message, 'error');
    },
  });

  const confirmAnswerMutation = useMutation({
    mutationFn: async () => {
      const draft = buildNormalizedDraft();
      const baseSnap = baseQuestionRef.current;
      if (hasUnsavedPartAnswers(draft.parts, baseSnap.parts)) {
        throw new Error(savePartAnswersNotice);
      }
      if (baseSnap.updatedAt !== form.baseQuestion.updatedAt) {
        setConfirmAnswerOpen(false);
        throw new Error('本题已更新，请重新核对参考答案');
      }
      if (!hasSolutionText(draft.answerLatex, draft.analysisLatex, baseSnap.parts)) {
        throw new Error('参考答案与解题解析均为空，请先填写后再确认');
      }
      const patch: Parameters<typeof api.updatePaperQuestion>[1] = {
        answerSource: 'teacher',
        ...(draft.answerLatex !== baseSnap.answerLatex.trim() ? { answerLatex: draft.answerLatex } : {}),
        ...(draft.analysisLatex !== baseSnap.analysisLatex.trim()
          ? { analysisLatex: draft.analysisLatex }
          : {}),
        ...(baseSnap.updatedAt ? { expectedUpdatedAt: baseSnap.updatedAt } : {}),
      };
      try {
        return await api.updatePaperQuestion(question.id, patch);
      } catch (err) {
        if (isQuestionVersionConflictError(err)) {
          setConfirmAnswerOpen(false);
          await handleVersionConflict(err, draft);
        }
        throw err;
      }
    },
    onSuccess: (updated) => {
      setConfirmAnswerOpen(false);
      setConflictState(null);
      setReverifyNotice(null);
      // 仅同步答案/解析/来源与时间戳，绝不覆盖教师正在编辑但尚未保存的题干、分值、小问或采分点草稿
      if (updated.updatedAt) {
        latestUpdatedAtRef.current = updated.updatedAt;
      }
      setAnswerLatex(updated.answerLatex);
      setAnalysisLatex(updated.analysisLatex);
      setBaseQuestion((prev) => {
        const next: PaperQuestion = {
          ...prev, answerLatex: updated.answerLatex, analysisLatex: updated.analysisLatex,
          answerSource: updated.answerSource, updatedAt: updated.updatedAt ?? prev.updatedAt,
          ...(updated.poolStatus !== undefined ? { poolStatus: updated.poolStatus } : {}),
        };
        baseQuestionRef.current = next;
        return next;
      });
      queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) =>
        prev
          ? {
              ...prev,
              questions: prev.questions.map((q) => (q.id === updated.id ? updated : q)),
            }
          : prev,
      );
      refreshSharedQuestion(queryClient);
      push(`已确认第 ${updated.no.trim()} 题参考答案（来源：教师审定）`, 'success');
    },
    onError: (err) => {
      if (isQuestionVersionConflictError(err)) return;
      push((err as Error).message, 'error');
    },
  });

  const forkVariantMutation = useMutation({
    mutationFn: async () => {
      const draft = buildNormalizedDraft();
      const baseSnap = baseQuestionRef.current;
      if (!baseSnap.questionId) throw new Error('本题还未关联题库原题，请点击「保存本题」');
      // Paper rows expose max(paper_item.updated_at, question.updated_at). The pool PATCH
      // checks the question timestamp alone. Never advance a dirty draft to a newer version.
      const original = await api.getPoolQuestion(baseSnap.questionId);
      const expectedUpdatedAt = original.updatedAt;
      if (
        question.questionId !== baseSnap.questionId ||
        original.id !== baseSnap.questionId ||
        !expectedUpdatedAt ||
        !baseSnap.updatedAt ||
        Date.parse(expectedUpdatedAt) > Date.parse(baseSnap.updatedAt)
      ) {
        throw new ApiError(412, '题库原题已变更');
      }
      const answerEdited = draft.answerLatex !== baseSnap.answerLatex.trim();
      const keepSource = Boolean(draft.parts?.some((p) => p.answerLatex.trim())) ||
        (draft.kind === 'written' && hasSolutionText('', draft.analysisLatex, draft.parts));
      const nextAnswerSource = answerEdited && draft.answerLatex
        ? ('teacher' as const)
        : answerEdited && !draft.answerLatex && !keepSource ? ('none' as const) : (baseSnap.answerSource ?? 'none');
      const patch = {
        editMode: 'fork_variant' as const,
        expectedUpdatedAt,
        rebindPaperItemId: question.id,
        kind: draft.kind,
        defaultMaxScore: draft.maxScore,
        stemLatex: draft.stemLatex,
        optionsJson: draft.optionsJson,
        ...(draft.isGraphicChoiceMode ? { structuredOptions: [] } : {}),
        optionLayout: draft.optionLayout,
        parts: draft.parts,
        answerLatex: draft.answerLatex,
        analysisLatex: draft.analysisLatex,
        answerSource: nextAnswerSource,
        ...(draft.editedFigureFields.has('figureSvg') ? { figureSvg: draft.figureSvg } : {}),
        ...(draft.editedFigureFields.has('figureTikz') ? { figureTikz: draft.figureTikz } : {}),
        ...(draft.editedFigureFields.has('figureCaption') ? { figureCaption: draft.figureCaption } : {}),
        ...(draft.editedFigureFields.has('figureMode') ? { figureMode: draft.figureMode } : {}),
        knowledgePoints: draft.knowledgePoints,
        rubric: draft.rubric,
      };
      const forkedRes = await api.updatePoolQuestion(baseSnap.questionId, patch);
      const forked = 'question' in forkedRes ? forkedRes.question : forkedRes;
      if (draft.no === baseSnap.no.trim()) {
        // Publish the binding immediately. applySavedQuestion revalidates the paper
        // in the background, and useDraftProtection only adopts it for clean forms.
        return {
          ...baseSnap,
          ...forked,
          id: baseSnap.id,
          createdAt: baseSnap.createdAt,
          questionId: forked.id,
          maxScore: forked.defaultMaxScore,
        };
      }
      // Rebinding bumps the paper item version independently of the new pool row.
      refreshSharedQuestion(queryClient);
      const paper = await api.getPaper(paperId);
      const rebound = paper.questions.find((row) => row.id === question.id);
      if (!rebound?.updatedAt || rebound.questionId !== forked.id) {
        throw new ApiError(412, '变式已创建，试卷关联已变化');
      }
      return api.updatePaperQuestion(question.id, {
        no: draft.no,
        expectedUpdatedAt: rebound.updatedAt,
      });
    },
    onSuccess: (updated) => {
      applySavedQuestion(updated);
      push('已在题库新建变式，本卷第 ' + updated.no + ' 题已改用该变式', 'success');
    },
    onError: (error) => {
      if (isQuestionVersionConflictError(error)) {
        refreshSharedQuestion(queryClient);
        push('题库原题或试卷关联已变更，已保留本地草稿。请先核对最新试卷再继续。', 'error');
        return;
      }
      push(error.message, 'error');
    },
  });

  const lock = useSubmitLock();
  const pendingSave = useRef<Promise<PaperQuestion> | null>(null);
  // 切题、合题与工具栏共用同一次保存，避免等待响应时再次提交旧版本。
  function saveCurrent(forceRemote?: PaperQuestion) {
    if (pendingSave.current) return pendingSave.current;
    if (form.editError) {
      push(form.editError, 'error');
      return Promise.reject(new Error(form.editError));
    }
    if (!lock.acquire()) return Promise.reject(new Error('正在保存本题'));
    pendingSave.current = saveMutation.mutateAsync({ forceRemote })
      .then(({ updated }) => updated)
      .finally(() => {
        pendingSave.current = null;
        lock.release();
      });
    return pendingSave.current;
  }

  return {
    saveMutation, confirmAnswerMutation, forkVariantMutation, saveCurrent,
    saving: lock.locked || saveMutation.isPending || forkVariantMutation.isPending || confirmAnswerMutation.isPending,
    // 工具栏点击没有后续动作，失败由校验提示或 mutation.onError 呈现。
    save: (remote?: PaperQuestion) => { void saveCurrent(remote).catch(() => {}); },
    fork: () => lock.trigger(() => forkVariantMutation.mutate(undefined, { onSettled: lock.release })),
    confirmAnswer: () => lock.trigger(() => confirmAnswerMutation.mutate(undefined, { onSettled: lock.release })),
  };
}
