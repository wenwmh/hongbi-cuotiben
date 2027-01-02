import type { PaperQuestion } from '@hongbi/schema';
import type { PrintableWorksheetItem } from '@/features/mistakes/WorksheetPrintBody';
import { needsVector } from '@/features/bank/catalog';
import { api, type BatchQuestionStatSample } from '@/lib/api';

const UNVERIFIED_SOLUTION_MARKERS = ['冲突待核', '未经数值沙箱验证'] as const;

export function hasUnverifiedSolutionWarning(text?: string | null): boolean {
  return Boolean(text && UNVERIFIED_SOLUTION_MARKERS.some((marker) => text.includes(marker)));
}

export function hasQuestionAnalysisWarning(
  question?: Pick<PaperQuestion, 'analysisLatex' | 'parts'> | null,
): boolean {
  if (!question) return false;
  return (
    hasUnverifiedSolutionWarning(question.analysisLatex) ||
    Boolean(question.parts?.some((p) => hasUnverifiedSolutionWarning(p.analysisLatex)))
  );
}

export function isUnverifiedAiQuestion(
  question?: Pick<PaperQuestion, 'poolStatus' | 'answerSource' | 'analysisLatex' | 'parts'> | null,
): boolean {
  if (!question) return false;
  const unverifiedPool =
    question.poolStatus != null &&
    question.poolStatus !== 'verified' &&
    question.answerSource !== 'teacher' &&
    question.answerSource !== 'official';
  return unverifiedPool || question.answerSource === 'ai_generated' || hasQuestionAnalysisWarning(question);
}

export function remediationAssembleBlocker(
  question: PaperQuestion | undefined,
  paperSourceKind?: string | null,
): string | null {
  if (paperSourceKind === 'draft') return '原卷为未转正草稿，请先转正后再组卷';
  if (!question?.questionId?.trim()) return '原卷中未找到对应的题库题目';
  if (
    question.poolStatus === 'incomplete' ||
    needsVector(question as unknown as Parameters<typeof needsVector>[0])
  ) {
    return '该题配图尚未完备，请先补全矢量图后再组卷';
  }
  if (
    (question.poolStatus != null && question.poolStatus !== 'verified') ||
    question.answerSource === 'ai_generated'
  ) {
    return '该题答案尚未经教师核定，请先在题库核对后再组卷';
  }
  if (hasQuestionAnalysisWarning(question)) {
    return '该题解析存在冲突或未经验证，请先核对后再组卷';
  }
  return null;
}

export function canAssembleRemediationQuestion(
  question: PaperQuestion | undefined,
  paperSourceKind?: string | null,
): boolean {
  return remediationAssembleBlocker(question, paperSourceKind) === null;
}

export function pickRemediationResultId(samples?: BatchQuestionStatSample[]): string | undefined {
  const settled = (samples ?? []).filter(
    (s) =>
      s.settled !== false &&
      (s.status == null || s.status === 'ok') &&
      s.score != null &&
      s.verdict !== 'review' &&
      Boolean(s.resultId?.trim()),
  );
  const lost = settled.find(
    (s) =>
      s.verdict === 'wrong' ||
      s.verdict === 'partial' ||
      s.verdict === 'blank' ||
      (s.maxScore > 0 && s.score! < s.maxScore),
  );
  return (lost ?? settled[0])?.resultId?.trim();
}

export function toRemediationPaperItem(
  question: PaperQuestion,
  paperSourceKind?: string | null,
): PrintableWorksheetItem {
  const hideSolution = paperSourceKind === 'draft' || isUnverifiedAiQuestion(question);
  return {
    ...question,
    key: question.id,
    title: `${question.maxScore} 分`,
    ...(hideSolution
      ? {
          answerLatex: '',
          analysisLatex: '',
          parts: question.parts?.map((p) => ({ ...p, answerLatex: '', analysisLatex: '' })),
        }
      : {}),
    figureImageUrl: question.figureImageKey
      ? api.paperQuestionFigureUrl(question.paperId, question.id, question.figureImageKey)
      : null,
  };
}
