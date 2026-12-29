import { useLessonExport } from '../lesson-print/SubmissionPdfMenu';
import type { useGradeRoute } from './useGradeRoute';
import type { useGradeUndo } from './useGradeUndo';
import type { useGradeDialogs } from './useGradeDialogs';
import type { useGradeData } from './useGradeData';
import type { useGradeSelection } from './useGradeSelection';
import type { useReviewAdvance } from './useReviewAdvance';

export function useGradePrinting(
  route: ReturnType<typeof useGradeRoute>,
  undo: ReturnType<typeof useGradeUndo>,
  dialogs: ReturnType<typeof useGradeDialogs>,
  data: ReturnType<typeof useGradeData>,
  selection: ReturnType<typeof useGradeSelection>,
  review: ReturnType<typeof useReviewAdvance>,
) {
  const { dirtyResultIdsRef, hasDraft } = route;
  const { undoPendingResultId } = undo;
  const { pendingRegradeIds, deletingRegionByResult } = dialogs;
  const { batchQuery, batch, submission, isCurrentSubmission } = data;
  const { selectedResult, selectedResultId, safePage } = selection;
  const { savingIds } = review;

  const lesson = useLessonExport({
    current: isCurrentSubmission, submission, result: selectedResult, page: safePage,
    batch: batch?.title ?? '', classId: batch?.classId, batchVersion: batchQuery.dataUpdatedAt,
    busy: Boolean(selectedResultId && (
      pendingRegradeIds[selectedResultId] || savingIds.includes(selectedResultId) ||
      undoPendingResultId === selectedResultId || deletingRegionByResult[selectedResultId] !== undefined
    )),
    hasDraft, dirty: () => dirtyResultIdsRef.current.size > 0,
  });

  return { lesson };
}
