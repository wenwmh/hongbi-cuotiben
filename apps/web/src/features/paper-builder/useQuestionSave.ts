import { refreshSharedQuestion } from '../papers/libraryCache';
import { useMutation } from '@tanstack/react-query';
import type { PaperDetail, PaperQuestion } from '@hongbi/schema';
import { api } from '@/lib/api';
import {
  buildDirtyQuestionPatch,
  computeQuestionConflictDiffs,
  extractConflictRemoteQuestion,
  isQuestionVersionConflictError,
  type NormalizedQuestionDraft,
} from '../papers/paperQuestionDraft';

import type { QuestionForm } from './useQuestionForm';

export function useQuestionSave(
  form: QuestionForm,
) {
  const {
    paperId, question, queryClient, push, setBaseQuestion, baseQuestionRef, setAnswerLatex,
    setAnalysisLatex, mountedRef, latestUpdatedAtRef, setConflictState, setConfirmAnswerOpen,
    setReverifyNotice, buildNormalizedDraft, applySavedQuestion,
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
      const { patch, dirtyFields, substantiveStemOrScoreChanged, answerEdited } =
        buildDirtyQuestionPatch(baseSnap, draft, { expectedUpdatedAt });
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
          : `第 ${updated.no.trim()} 题已保存并同步整卷 LaTeX`,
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
      const hasPartAnswers = draft.parts.some((p) => (p.answerLatex ?? '').trim().length > 0);
      if (!draft.answerLatex && !hasPartAnswers) {
        throw new Error('参考答案为空，请先填写后再确认');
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
          ...prev,
          answerLatex: updated.answerLatex,
          analysisLatex: updated.analysisLatex,
          answerSource: updated.answerSource,
          updatedAt: updated.updatedAt ?? prev.updatedAt,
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
      if (!question.questionId) {
        throw new Error('本题还未关联题库原题，请点击「保存本题」');
      }
      const draft = buildNormalizedDraft();
      const baseSnap = baseQuestionRef.current;
      const answerEdited = draft.answerLatex !== baseSnap.answerLatex.trim();
      const nextAnswerSource =
        answerEdited && draft.answerLatex
          ? ('teacher' as const)
          : answerEdited && !draft.answerLatex
            ? ('none' as const)
            : (baseSnap.answerSource ?? 'none');
      const forkedRes = await api.updatePoolQuestion(question.questionId, {
        editMode: 'fork_variant',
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
      });
      let updatedPaperQuestion: PaperQuestion | null = null;
      if (draft.no && draft.no !== baseSnap.no.trim()) {
        updatedPaperQuestion = await api.updatePaperQuestion(question.id, {
          no: draft.no,
          ...(baseSnap.updatedAt ? { expectedUpdatedAt: baseSnap.updatedAt } : {}),
        });
      }
      return { forkedRes, updatedPaperQuestion, targetNo: draft.no };
    },
    onSuccess: ({ forkedRes, updatedPaperQuestion, targetNo }) => {
      const forkedQ = 'question' in forkedRes ? forkedRes.question : forkedRes;
      const resolvedNo = updatedPaperQuestion?.no ?? (targetNo || question.no);
      const mergedForked: PaperQuestion = {
        ...baseQuestionRef.current,
        ...(updatedPaperQuestion ?? {}),
        questionId: forkedQ.id,
        no: resolvedNo,
        kind: forkedQ.kind,
        maxScore: forkedQ.defaultMaxScore,
        stemLatex: forkedQ.stemLatex,
        optionsJson: forkedQ.optionsJson,
        structuredOptions: forkedQ.structuredOptions,
        optionLayout: forkedQ.optionLayout,
        parts: forkedQ.parts,
        answerLatex: forkedQ.answerLatex,
        analysisLatex: forkedQ.analysisLatex,
        answerSource: forkedQ.answerSource,
        figureKind: forkedQ.figureKind,
        figureSvg: forkedQ.figureSvg,
        figureTikz: forkedQ.figureTikz,
        figureCaption: forkedQ.figureCaption,
        figureMode: forkedQ.figureMode,
        figureImageKey: forkedQ.figureImageKey ?? baseQuestionRef.current.figureImageKey,
        knowledgePoints: forkedQ.knowledgePoints,
        rubric: forkedQ.rubric,
      };
      applySavedQuestion(mergedForked);
      push(`已在题库新建变式，本卷第 ${resolvedNo} 题已改用该变式`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  return { saveMutation, confirmAnswerMutation, forkVariantMutation };
}
