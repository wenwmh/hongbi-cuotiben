import { useEffect, useMemo } from 'react';
import { buildDirtyQuestionPatch, type NormalizedQuestionDraft } from '../papers/paperQuestionDraft';

import type { QuestionForm } from './useQuestionForm';
import type { useQuestionSave } from './useQuestionSave';
import type { useQuestionPreview } from './useQuestionPreview';

export function useDraftProtection(
  form: QuestionForm,
  questionSave: ReturnType<typeof useQuestionSave>,
  questionPreview: ReturnType<typeof useQuestionPreview>,
) {
  const {
    question, editorHandleRef, baseQuestion, baseQuestionRef, no, kind, optionLayout, maxScoreText,
    stemLatex, answerLatex, analysisLatex, figureSvg, figureTikz, figureCaption, figureMode,
    kpText, editedFigure, partsAnalysis, hasParts, isGraphicChoiceMode, syncFormToQuestionSnapshot,
  } = form;
  const { saveMutation } = questionSave;
  const { previewOptions, parsedMaxScore, rubricAnalysis } = questionPreview;
  const normalizedKps = useMemo(
    () =>
      kpText
        .split(/[,，、\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
    [kpText],
  );

  const isDirty = useMemo(() => {
    if (
      Boolean(partsAnalysis.firstError) ||
      Boolean(rubricAnalysis.firstError) ||
      maxScoreText.trim() === '' ||
      !Number.isFinite(parsedMaxScore) ||
      parsedMaxScore < 0
    ) {
      return true;
    }
    const resolvedMaxScore = hasParts ? partsAnalysis.totalScore : parsedMaxScore;
    const draft: NormalizedQuestionDraft = {
      no: no.trim(),
      kind,
      maxScore: resolvedMaxScore,
      stemLatex: stemLatex.trim(),
      optionsJson: isGraphicChoiceMode ? [] : previewOptions,
      isGraphicChoiceMode,
      optionLayout: kind === 'choice' ? optionLayout : 'auto',
      parts: partsAnalysis.normalized,
      answerLatex: answerLatex.trim(),
      analysisLatex: analysisLatex.trim(),
      figureSvg: figureSvg.trim() || null,
      figureTikz: figureTikz.trim() || null,
      figureCaption: figureCaption.trim() || null,
      figureMode,
      editedFigureFields: editedFigure.current,
      knowledgePoints: normalizedKps,
      rubric: rubricAnalysis.normalized,
    };
    const { dirtyFields } = buildDirtyQuestionPatch(baseQuestion, draft, {
      includeExpectedUpdatedAt: false,
    });
    return dirtyFields.length > 0;
  }, [
    baseQuestion,
    no,
    kind,
    optionLayout,
    isGraphicChoiceMode,
    hasParts,
    partsAnalysis,
    maxScoreText,
    parsedMaxScore,
    stemLatex,
    previewOptions,
    answerLatex,
    analysisLatex,
    figureSvg,
    figureTikz,
    figureCaption,
    figureMode,
    normalizedKps,
    rubricAnalysis,
  ]);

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
      discardDraft: () => syncFormToQuestionSnapshot(baseQuestionRef.current),
      saveBeforeMerge: () => saveMutation.mutateAsync({}).then((res) => res.updated),
      saveCurrent: () => saveMutation.mutateAsync({}).then((res) => res.updated),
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
