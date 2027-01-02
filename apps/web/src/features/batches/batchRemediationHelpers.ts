import type { PaperQuestion } from '@hongbi/schema';
import type { PrintableWorksheetItem } from '@/features/mistakes/WorksheetPrintBody';
import { api, type BatchQuestionStatSample } from '@/lib/api';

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

export function toRemediationPaperItem(question: PaperQuestion): PrintableWorksheetItem {
  return {
    ...question,
    key: question.id,
    title: `${question.maxScore} 分`,
    figureImageUrl: question.figureImageKey
      ? api.paperQuestionFigureUrl(question.paperId, question.id, question.figureImageKey)
      : null,
  };
}
