import { useBlocker, useParams } from 'react-router-dom';
import { RotateCw, AlertCircle } from 'lucide-react';
import { api } from '@/lib/api';
import { formatQuestionHeading, formatScore, getSubmissionStatusMeta, sanitizeGradingDisplayText } from '@/lib/format';
import { requiresReview } from './CompactReviewEvidence';
import { Button, EmptyState } from '@/components/ui/primitives';
import { Skeleton } from '@/components/ui/controls';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { SameQuestionSpeedGrader } from './SameQuestionSpeedGrader';
import { mergeResultIntoSubmissionCache, invalidateBatchAndAssignmentCaches } from '../review/gradeCache';
import { ReviewWorkbench } from '../review/ReviewWorkbench';
import { GradeHeader } from './grader/GradeHeader';
import { GradeNotices } from './grader/GradeNotices';
import { GradeSplit } from './grader/GradeSplit';
import { RegradeDialog } from './grader/RegradeDialog';
import { SplitDialog } from './grader/SplitDialog';
import { MergeDialog } from './grader/MergeDialog';
import { AddResultDialog } from './grader/AddResultDialog';
import { CalibrationDialog } from './grader/CalibrationDialog';
import { PaperDialogs } from './grader/PaperDialogs';
import { RecropDialog } from './grader/RecropDialog';
import { GradeLeaveDialog } from './grader/GradeLeaveDialog';
import { PdfPreview } from './grader/PdfPreview';
import { useGradeRoute } from './grader/useGradeRoute';
import { useGradeUndo } from './grader/useGradeUndo';
import { useGradeDialogs } from './grader/useGradeDialogs';
import { useGradeData } from './grader/useGradeData';
import { useGradeSelection } from './grader/useGradeSelection';
import { useSubmissionNavigation } from './grader/useSubmissionNavigation';
import { useGradePdf } from './grader/useGradePdf';
import { useReviewAdvance } from './grader/useReviewAdvance';
import { useGradeShortcuts } from './grader/useGradeShortcuts';
import { useRegradeActions } from './grader/useRegradeActions';
import { useResultEdits } from './grader/useResultEdits';
import { useOriginalPaper } from './grader/useOriginalPaper';
import { useGradePrinting } from './grader/useGradePrinting';

export { formatQuestionHeading, sanitizeGradingDisplayText };
export { isRedundantStemVsComment } from '../review/QuestionResultCard';

function GradeDirtyRouteBlocker({
  speedResultId,
  shouldBlock,
  onDiscardBeforeProceed,
}: {
  speedResultId?: string;
  shouldBlock: () => boolean;
  onDiscardBeforeProceed: (nextResultId: string | null) => void;
}) {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (currentLocation.pathname === nextLocation.pathname) {
      // 同卷深链切题只改变查询参数，仍需先处理快判草稿。
      const target = new URLSearchParams(nextLocation.search).get('resultId');
      if (!speedResultId || !target || target === speedResultId ||
          target === new URLSearchParams(currentLocation.search).get('resultId')) return false;
    }
    return shouldBlock();
  });

  return (
    <ConfirmDialog
      open={blocker.state === 'blocked'}
      onOpenChange={(open) => {
        if (!open && blocker.state === 'blocked') blocker.reset();
      }}
      tone="primary"
      title="当前有未保存的改分或评语"
      description="离开本份答卷将丢失尚未提交的分数、步骤分、采分点或评语改动。你可以先留在当前卷保存，或放弃未保存改动并跳转。"
      cancelLabel="留在此卷"
      confirmLabel="放弃改动并跳转"
      onConfirm={() => {
        if (blocker.state !== 'blocked') return;
        onDiscardBeforeProceed(new URLSearchParams(blocker.location.search).get('resultId'));
        blocker.proceed();
      }}
    />
  );
}

export function SubmissionGradePage() {
  const { batchId, submissionId } = useParams();
  if (batchId && !submissionId) return <ReviewWorkbench key={batchId} batchId={batchId} />;
  return <SubmissionEditor />;
}

function useGradeWorkspace() {
  const route = useGradeRoute();
  const undo = useGradeUndo(route);
  const dialogs = useGradeDialogs(route, undo);
  const data = useGradeData(route, dialogs);
  const selection = useGradeSelection(route, data);
  const navigation = useSubmissionNavigation(route, undo, data, selection);
  const pdf = useGradePdf(route, dialogs, data);
  const review = useReviewAdvance(route, undo, selection);
  useGradeShortcuts(route, undo, dialogs, data, selection, navigation, pdf, review);
  const grading = useRegradeActions(route, undo, dialogs);
  const edits = useResultEdits(route, undo, dialogs, selection);
  const viewer = useOriginalPaper(route, dialogs, data, selection);
  const printing = useGradePrinting(route, undo, dialogs, data, selection, review);
  return { route, undo, dialogs, data, selection, navigation, pdf, review, grading, edits, viewer, printing };
}

function prepareGradeWorkspace(state: ReturnType<typeof useGradeWorkspace>, submission: NonNullable<ReturnType<typeof useGradeWorkspace>['data']['submission']>) {
  const { isCurrentSubmission, results } = state.data;
  const { safePage } = state.selection;
  const imageUrl =
    isCurrentSubmission && submission.pageCount > 0 ? api.submissionPageUrl(submission.id, safePage, 'full') : null;
  const subMeta = getSubmissionStatusMeta(submission.status);
  const isLiveGrading = submission.status === 'queued' || submission.status === 'grading';
  const anomalyCount = submission.gradingAnomalies?.length ?? 0;
  const remainingCount = isCurrentSubmission ? results.filter(requiresReview).length + anomalyCount : submission.needsReviewCount;
  const regradingCount = results.filter((r) => r.status === 'regrading').length;
  const settled = submission.maxScore === 0 ? results.filter(r => r.status === 'ok' && r.verdict !== 'review' && !requiresReview(r)) : [];
  const totalLabel = submission.maxScore === 0
    ? settled.length ? `已掌握 ${settled.filter(r => r.verdict === 'correct').length} / ${settled.length} 题` : '掌握情况待定'
    : `${formatScore(submission.totalScore)} / ${formatScore(submission.maxScore)} 分`;
  // 必须同时排除仍在单题重批（regrading）的题目，避免拆题自动重批尚未出分就提前显示“本卷已核清”
  const isVerifiedClear =
    isCurrentSubmission && submission.status === 'done' &&
    results.length > 0 &&
    remainingCount === 0 &&
    regradingCount === 0;

  return {
    ...state, submission, imageUrl, subMeta, isLiveGrading, remainingCount, regradingCount, totalLabel,
    isVerifiedClear,
  };
}

export type GradeWorkspaceModel = ReturnType<typeof prepareGradeWorkspace>;

function SubmissionEditor() {
  const state = useGradeWorkspace();
  const {
    batchId, submissionId, navigate, queryClient, setSelectionScrollSeq, narrowPane, hasDataRouter,
    bypassRouteBlockerRef, dirtyResultIdsRef, handleResultDirtyChange, speedSession, setSpeedSession,
    speedEntry, speedActive, sameQuestionScope,
  } = state.route;
  const { clearUndoIfMatches } = state.undo;
  const { subQuery, submission, isCurrentSubmission, batchMismatch } = state.data;
  const { selectResult } = state.selection;
  const { jumpToSameQuestion } = state.navigation;
  const dirtyRouteBlocker = hasDataRouter && (
    <GradeDirtyRouteBlocker
      speedResultId={speedActive ? speedEntry?.resultId : undefined}
      shouldBlock={() => !bypassRouteBlockerRef.current && dirtyResultIdsRef.current.size > 0}
      onDiscardBeforeProceed={(nextResultId) => {
        dirtyResultIdsRef.current.clear();
        if (speedActive && speedSession && nextResultId && !speedSession.entries.some((entry) => entry.resultId === nextResultId)) {
          setSpeedSession(null);
        }
      }}
    />
  );

  if (speedActive && speedSession && submissionId && !batchMismatch) {
    return (
      <>
        <SameQuestionSpeedGrader
          {...speedSession}
          batchId={batchId}
          submissionId={submissionId}
          submission={isCurrentSubmission ? submission : undefined}
          failed={subQuery.isError}
          retry={() => void subQuery.refetch()}
          refreshConflict={async (resultId) => {
            const { data } = await subQuery.refetch({ throwOnError: true });
            const latest = data?.results.find((row) => row.id === resultId && row.submissionId === submissionId);
            if (data?.status !== 'done' || !latest) throw new Error('当前答卷暂不可用');
            clearUndoIfMatches(resultId);
            invalidateBatchAndAssignmentCaches(queryClient, batchId);
            void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
            return latest.updatedAt;
          }}
          initialScope={sameQuestionScope}
          onJump={jumpToSameQuestion}
          onExit={(entry) => {
            setSpeedSession(null);
            selectResult(entry.resultId);
            jumpToSameQuestion(entry);
            setSelectionScrollSeq((n) => n + 1);
          }}
          onDirty={handleResultDirtyChange}
          onSaved={(updated) => {
            clearUndoIfMatches(updated.id);
            void queryClient.cancelQueries({ queryKey: ['submission', submissionId], exact: true });
            mergeResultIntoSubmissionCache(queryClient, submissionId, updated, batchId);
            invalidateBatchAndAssignmentCaches(queryClient, batchId);
            void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
          }}
        />
        {dirtyRouteBlocker}
      </>
    );
  }

  if (subQuery.isPending) {
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <div className="flex h-14 items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-5">
          <Skeleton className="h-5 w-52" />
          <Skeleton className="h-7 w-36" />
        </div>
        <div className="flex flex-1 gap-4 p-5">
          <Skeleton className="h-full flex-[3] rounded-lg" />
          <div className="flex flex-[2] flex-col gap-3">
            <Skeleton className="h-28 w-full rounded-lg" />
            <Skeleton className="h-28 w-full rounded-lg" />
            <Skeleton className="h-28 w-full rounded-lg" />
          </div>
        </div>
      </div>
    );
  }

  if (batchMismatch || subQuery.isError || !submission) {
    return (
      <div className="p-8">
        <EmptyState
          icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-wrong)]" />}
          title={batchMismatch ? '答卷不属于当前阅卷任务' : '无法加载答卷详情'}
          description={batchMismatch ? '请从任务详情页重新进入对应答卷。' : (subQuery.error as Error)?.message}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {!batchMismatch && (
                <Button
                  variant="primary"
                  onClick={() => void subQuery.refetch()}
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  重新加载
                </Button>
              )}
              <Button variant="secondary" onClick={() => navigate(`/batches/${batchId ?? ''}`)}>
                返回任务详情
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  const model = prepareGradeWorkspace(state, submission);
  return (
    <div className="teacher-assessment grade-workspace flex h-full flex-col overflow-hidden bg-[var(--bg-surface)]" data-narrow-pane={narrowPane}>
      <GradeHeader model={model} />
      <GradeNotices model={model} />
      <GradeSplit model={model} />
      <RegradeDialog model={model} />
      <SplitDialog model={model} />
      <MergeDialog model={model} />
      <AddResultDialog model={model} />
      <CalibrationDialog model={model} />
      <PaperDialogs model={model} />
      <RecropDialog model={model} />
      <GradeLeaveDialog model={model} />
      {dirtyRouteBlocker}
      <PdfPreview model={model} />
    </div>
  );
}
