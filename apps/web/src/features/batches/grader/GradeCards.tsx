import { extractResultPositionWarning } from '@hongbi/schema';
import { DecisionPanel } from './DecisionPanel';
import { requiresReview } from '../CompactReviewEvidence';
import { AnimatedLayoutItem, EASE_EDITORIAL } from '@/components/ui/motion';
import { defaultSplitParts, QuestionResultCard } from '../../review/QuestionResultCard';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function GradeCards({ model }: { model: GradeWorkspaceModel }) {
  const {
    batchId, autoAdvanceOnReview, prefersReducedMotion, cardRefs, selectionOriginRef,
    setSelectionScrollSeq, setFocusAnchorSeq, setNarrowPane, filter, actionHost, compactConfirmed,
    handleResultDirtyChange, singleQuestion,
  } = model.route;
  const { undoPendingResultId, registerCardRestorer, beginSave, gradeSaved } = model.undo;
  const {
    setRegradeTarget, setRegradeInstructions, setRegradeTemplateId, setRegradeFormError,
    pendingRegradeIds, setSplitTarget, setSplitParts, setSplitAutoRegrade, setSplitFieldErrors,
    setSplitFormError, setMergeTarget, setMergeFieldErrors, setMergeFormError, setDeleteTarget,
    setDeleteError, deletingRegionByResult, setCalibrateItem, setCalibrateInstructions,
    setCalibrateIncludeOverridden, setCalibrateFormError,
  } = model.dialogs;
  const { batch, isCurrentSubmission, results, aiCallKeyCounts } = model.data;
  const { filteredResults, selectedResultId, safePage, activeRegion, selectResult } = model.selection;
  const { advanceToNextReview, savingIds } = model.review;
  const { regradeMutation } = model.grading;
  const { openRecropSlice, handleDeleteAnswerRegion } = model.viewer;
  const { lesson } = model.printing;
  const { submission } = model;

  const Card = singleQuestion ? DecisionPanel : QuestionResultCard;
  return (
    <>
      {singleQuestion && !selectedResultId && (
        <div className="space-y-3 p-5 text-sm text-[var(--ink-secondary)]">
          <p>本页没有符合筛选条件的题目</p>
          <button
            type="button"
            className="cursor-pointer text-[var(--brand)] hover:underline"
            onClick={() => selectResult(filteredResults[0].id)}
          >
            跳到筛选结果第一题
          </button>
        </div>
      )}
      {filteredResults.map((item) => {
        // 始终基于完整有序题单判断紧邻下一题（仅当紧邻题存在且在当前视图可见时允许合并，严禁隔题合并）
        const fullIdx = results.findIndex((r) => r.id === item.id);
        const adjacentNext = fullIdx >= 0 ? (results[fullIdx + 1] ?? null) : null;
        const canMergeNext =
          adjacentNext && (filter === 'all' || filteredResults.some((r) => r.id === adjacentNext.id))
            ? adjacentNext
            : null;
        const isSelected = item.id === selectedResultId;
        const isRegradingPending = Boolean(pendingRegradeIds[item.id]);
        const shouldCompact =
          (compactConfirmed ?? (item.teacherOverridden || item.recheck?.status === 'adopted_primary' ||
            item.recheck?.status === 'adopted_recheck')) &&
          !isSelected &&
          item.status === 'ok' &&
          !isRegradingPending &&
          item.score !== null &&
          item.verdict !== 'review' &&
          item.recheck?.status !== 'pending' &&
          !extractResultPositionWarning(item);
        const aiCallScope: 'whole_paper' | 'single_regrade' = (() => {
          if (!item.aiMeta) return 'whole_paper';
          if (item.regradeOptions?.requestId) return 'single_regrade';
          const k = item.aiMeta.callId
            ? `id:${item.aiMeta.callId}`
            : `legacy:${item.aiMeta.model}:${item.aiMeta.durationMs}:${item.aiMeta.inputTokens}:${item.aiMeta.outputTokens}`;
          const sharedCount = aiCallKeyCounts.get(k) ?? 1;
          if (sharedCount > 1) return 'whole_paper';
          if (results.length > 1 && item.aiMeta.callId) return 'single_regrade';
          return 'whole_paper';
        })();
        return (
          <AnimatedLayoutItem
            key={`${submission.id}:${item.id}`}
            className={singleQuestion && !isSelected ? 'hidden' : undefined}
            initial={false}
            transition={{ duration: prefersReducedMotion ? 0 : 0.15, ease: EASE_EDITORIAL }}
            ref={(node) => {
              if (node) cardRefs.current.set(item.id, node);
              else cardRefs.current.delete(item.id);
            }}
          >
            <Card
              batchId={batchId}
              item={item}
              nextItem={canMergeNext}
              selected={isSelected}
              lesson={isSelected && submission.status === 'done' ? lesson.action : undefined}
              compact={Boolean(shouldCompact)}
              actionHost={isSelected && isCurrentSubmission && submission.status === 'done' ? actionHost : null}
              advance={isSelected && autoAdvanceOnReview && filteredResults.some((r) => r.id !== item.id && requiresReview(r))}
              currentPage={safePage}
              aiCallScope={aiCallScope}
              regradingPending={isRegradingPending}
              undoPendingExternal={undoPendingResultId === item.id}
              savePending={savingIds.includes(item.id)}
              submissionDone={submission.status === 'done' && isCurrentSubmission}
              submissionPageCount={submission.pageCount}
              activeRegionIndex={isSelected ? (activeRegion?.regionIndex ?? null) : null}
              deletingRegionIndex={deletingRegionByResult[item.id] ?? null}
              onRequestRecropSlice={(target) => openRecropSlice(target)}
              onRequestRecropReplaceAll={(target) => openRecropSlice(target, 'replace_all')}
              onSelectRegion={(target, regionIdx, targetPage) => {
                selectionOriginRef.current = 'mouse';
                selectResult(target.id, targetPage, regionIdx);
                setSelectionScrollSeq((n) => n + 1);
                setFocusAnchorSeq((n) => n + 1);
              }}
              onDeleteRegion={(target, regionIdx) => {
                void handleDeleteAnswerRegion(target, regionIdx);
              }}
              onDirtyChange={handleResultDirtyChange}
              onSelect={() => {
                selectionOriginRef.current = 'mouse';
                selectResult(item.id);
                setSelectionScrollSeq((n) => n + 1);
                setFocusAnchorSeq((n) => n + 1);
              }}
              onJumpPage={(targetPage) => {
                selectionOriginRef.current = 'mouse';
                selectResult(item.id, targetPage);
                setNarrowPane('viewer');
                setSelectionScrollSeq((n) => n + 1);
                setFocusAnchorSeq((n) => n + 1);
              }}
              onAfterReview={advanceToNextReview}
              onRegisterRestorer={registerCardRestorer}
              onBeginSave={beginSave}
              onGradeSaved={gradeSaved}
              onQuickRegrade={(target) => {
                if (!isCurrentSubmission) return;
                regradeMutation.mutate({
                  targetSubmissionId: submission.id,
                  resultId: target.id,
                });
              }}
              onOpenCustomRegrade={batch ? (target) => {
                setRegradeInstructions('');
                setRegradeTemplateId('');
                setRegradeFormError(undefined);
                setRegradeTarget({
                  resultId: target.id,
                  questionNo: target.questionNo,
                  submissionLabel: submission.label,
                });
              } : undefined}
              onOpenCalibrate={batch ? (target) => {
                setCalibrateItem(target);
                setCalibrateInstructions('');
                setCalibrateIncludeOverridden(false);
                setCalibrateFormError(undefined);
              } : undefined}
              onRequestSplit={(target) => {
                setSplitTarget(target);
                setSplitParts(defaultSplitParts(target));
                setSplitAutoRegrade(true);
                setSplitFieldErrors({});
                setSplitFormError(undefined);
              }}
              onRequestMergeWithNext={(first, second) => {
                setMergeFieldErrors({});
                setMergeFormError(undefined);
                setMergeTarget({
                  first,
                  second,
                  questionNo: first.questionNo,
                  maxScore: String(Number((first.maxScore + second.maxScore).toFixed(2))),
                });
              }}
              onRequestDelete={(target) => {
                setDeleteError(undefined);
                setDeleteTarget(target);
              }}
            />
          </AnimatedLayoutItem>
        );
      })}
    </>
  );
}
