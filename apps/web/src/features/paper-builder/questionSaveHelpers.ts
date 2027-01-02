import type { PaperQuestion } from '@hongbi/schema';
import type { NormalizedQuestionDraft } from '../papers/paperQuestionDraft';
import { hasSolutionText } from './questionFields';

export function mergePaperQuestionMeta(prev: PaperQuestion, updated: PaperQuestion): PaperQuestion {
  return {
    ...prev,
    ...updated,
    sourcePage: updated.sourcePage ?? prev.sourcePage,
    poolStatus: updated.poolStatus ?? prev.poolStatus,
  };
}

export function buildForkVariantPatch(
  baseSnap: PaperQuestion,
  draft: NormalizedQuestionDraft,
  expectedUpdatedAt: string,
  rebindPaperItemId: string,
) {
  const answerEdited = draft.answerLatex !== baseSnap.answerLatex.trim();
  const keepSource =
    Boolean(draft.parts?.some((p) => p.answerLatex.trim())) ||
    (draft.kind === 'written' && hasSolutionText('', draft.analysisLatex, draft.parts));
  const nextAnswerSource =
    answerEdited && draft.answerLatex
      ? ('teacher' as const)
      : answerEdited && !draft.answerLatex && !keepSource
        ? ('none' as const)
        : (baseSnap.answerSource ?? 'none');
  return {
    editMode: 'fork_variant' as const,
    expectedUpdatedAt,
    rebindPaperItemId,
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
}
