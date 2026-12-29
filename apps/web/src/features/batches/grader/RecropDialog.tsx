import { api } from '@/lib/api';
import { gradingRegionApi } from '@/lib/gradingRegionApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { RecropModeToggle, type RecropSaveMode } from '../AnswerRegionManagerBar';
import { formatQuestionHeading } from '@/lib/format';
import { FigureRecropModal } from '@/components/FigureRecropModal';
import { mergeResultIntoSubmissionCache, invalidateBatchAndAssignmentCaches } from '../../review/gradeCache';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function RecropDialog({ model }: { model: GradeWorkspaceModel }) {
  const { batchId, queryClient, push, setSelection, activeSubmissionIdRef } = model.route;
  const { recropSliceTarget, setRecropSliceTarget, inFlightRegionOpsRef, regionOpTokenRef } = model.dialogs;
  const { submission } = model;

  return (
    <>
      {recropSliceTarget && submission.pageCount > 0 && (
        <FigureRecropModal
          open={Boolean(recropSliceTarget)}
          onOpenChange={(open) => {
            if (!open) setRecropSliceTarget(null);
          }}
          questionNo={recropSliceTarget.item.questionNo}
          pageCount={submission.pageCount}
          initialPage={recropSliceTarget.page}
          initialBbox={recropSliceTarget.bbox}
          title={`重框原卷作答与辅助线切片 · ${formatQuestionHeading(recropSliceTarget.item.questionNo)}`}
          description="拖拽框选学生在该页的手写过程与几何辅助线区域，保存后同步更新班级高频错题与学生个人错题本。"
          saveLabel={
            recropSliceTarget.mode === 'replace_all'
              ? (recropSliceTarget.item.answerRegions?.length ?? 0) >= 2
                ? '整组替换并保存切片'
                : '替换并保存切片'
              : '保存作答切片'
          }
          selectionSubjectLabel="作答"
          showCleanBackground={false}
          modeSelector={({ saving }) => (
            <RecropModeToggle
              mode={recropSliceTarget.mode}
              onModeChange={(nextMode) =>
                setRecropSliceTarget((prev) => (prev ? { ...prev, mode: nextMode } : prev))
              }
              regionIndex={recropSliceTarget.regionIndex}
              existingRegionCount={recropSliceTarget.item.answerRegions?.length ?? 0}
              disabled={saving}
            />
          )}
          customPageUrl={(pageNum) => api.submissionPageUrl(submission.id, pageNum, 'full')}
          customSave={async ({ page: cropPage, bbox }) => {
            const { item, regionIndex, mode } = recropSliceTarget;
            const effectiveMode: RecropSaveMode =
              mode === 'single' && regionIndex >= 24 ? 'replace_all' : mode;
            if (inFlightRegionOpsRef.current.has(item.id)) {
              throw new Error('本题作答区域正在更新，请稍后再试');
            }
            const opToken = ++regionOpTokenRef.current;
            inFlightRegionOpsRef.current.set(item.id, opToken);
            const startedEpoch = getSessionEpoch();
            const targetSubId = submission.id;
            try {
              const singlePayload = {
                page: cropPage,
                bbox,
                regionIndex,
                ...(item.updatedAt ? { expectedUpdatedAt: item.updatedAt } : {}),
              };
              const updated =
                effectiveMode === 'replace_all'
                  ? await gradingRegionApi.recropReplaceAll(item.id, {
                      page: cropPage,
                      bbox,
                      ...(item.updatedAt ? { expectedUpdatedAt: item.updatedAt } : {}),
                    })
                  : await api.recropResultSlice(
                      item.id,
                      singlePayload as Parameters<typeof api.recropResultSlice>[1],
                    );
              if (
                startedEpoch !== getSessionEpoch() ||
                activeSubmissionIdRef.current !== targetSubId ||
                inFlightRegionOpsRef.current.get(item.id) !== opToken
              ) {
                throw new StaleSessionError();
              }
              mergeResultIntoSubmissionCache(queryClient, targetSubId, updated, batchId);
              const nextRegionIdx = effectiveMode === 'replace_all' ? 0 : regionIndex;
              setSelection((latest) =>
                latest && latest.id === updated.id
                  ? { ...latest, page: cropPage, regionIndex: nextRegionIdx }
                  : latest,
              );
              void queryClient.invalidateQueries({ queryKey: ['submission', targetSubId] });
              void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
              invalidateBatchAndAssignmentCaches(queryClient, batchId);
              push(
                effectiveMode === 'replace_all'
                  ? `已整组替换${formatQuestionHeading(item.questionNo)}的原卷作答切片`
                  : `已更新${formatQuestionHeading(item.questionNo)}原卷作答切片`,
                'success',
              );
            } catch (err) {
              if (
                !(err instanceof StaleSessionError) &&
                startedEpoch === getSessionEpoch() &&
                activeSubmissionIdRef.current === targetSubId
              ) {
                void queryClient.invalidateQueries({ queryKey: ['submission', targetSubId] });
              }
              throw err;
            } finally {
              if (inFlightRegionOpsRef.current.get(item.id) === opToken) {
                inFlightRegionOpsRef.current.delete(item.id);
              }
            }
          }}
        />
      )}
    </>
  );
}
