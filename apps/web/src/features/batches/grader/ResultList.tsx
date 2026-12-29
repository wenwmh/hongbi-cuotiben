import { ArrowRight, RotateCw, CheckCircle2 } from 'lucide-react';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { TaskProgressPanel, resolveTaskStartedAt } from '@/components/TaskProgressPanel';
import { Button } from '@/components/ui/primitives';
import { Skeleton } from '@/components/ui/controls';
import { GradeCards } from './GradeCards';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function ResultList({ model }: { model: GradeWorkspaceModel }) {
  const { isLiveGrading, regradingCount, totalLabel } = model;
  const { batchId, navigate, filter, setFilter } = model.route;
  const { batch, isCurrentSubmission, results } = model.data;
  const { filteredResults } = model.selection;
  const { nextReviewSub, unfinishedSiblingCount } = model.navigation;
  const { rerunSubMutation } = model.grading;
  const { submission } = model;

  return (
    <>
      {/* 状态 2：LIVE_GRADING 实时直播进度态 */}
      {!isCurrentSubmission ? (
        <div role="status" className="space-y-4 text-xs text-[var(--ink-muted)]">
          正在加载逐题结果…
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
      ) : isLiveGrading ? (
        <TaskProgressPanel
          mode="grade"
          status={submission.status}
          progressText={submission.progressText}
          pageCount={submission.pageCount}
          startedAt={resolveTaskStartedAt(submission.createdAt, submission.updatedAt)}
          backLabel="返回批次详情，后台继续批改"
          onBack={() => navigate(`/batches/${batchId}`)}
        />
      ) : submission.status === 'failed' ? (
        /* 状态 2b：FAILED 明确归因、脱敏详情、一键复制与一键重试 */
        <ErrorDiagnosticPanel
          error={submission.error}
          submissionLabel={submission.label}
          variant="card"
          defaultExpanded
          actions={
            <Button
              size="sm"
              variant="brand"
              disabled={!isCurrentSubmission}
              loading={rerunSubMutation.isPending}
              onClick={() => {
                if (!isCurrentSubmission) return;
                rerunSubMutation.mutate({ targetSubmissionId: submission.id });
              }}
            >
              <RotateCw className="h-3.5 w-3.5" />
              一键重新批改本卷
            </Button>
          }
        />
      ) : filteredResults.length === 0 ? (
        filter === 'needs_review' && results.length > 0 && regradingCount === 0 ? (
          <div
            data-slot="cross-submission-review-clear"
            className="mx-auto max-w-sm space-y-4 py-12 text-center"
          >
            <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-[6px] bg-[var(--bg-subtle)] text-[var(--verdict-correct)]">
              <CheckCircle2 className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                {!batch || nextReviewSub
                  ? '本卷存疑已全部核清'
                  : unfinishedSiblingCount > 0
                    ? `当前已批答卷存疑已核清（仍有 ${unfinishedSiblingCount} 份答卷未完成批改）`
                    : '全班所有存疑题目已全部核清'}
              </h2>
              <p className="text-xs text-[var(--ink-muted)]">
                {submission.maxScore !== 0 && '当前卷面得分 '}
                <span className="font-mono-data font-semibold text-[var(--ink-primary)]">{totalLabel}</span>
              </p>
            </div>
            <div className="flex flex-col items-center justify-center gap-2 pt-1 sm:flex-row">
              {nextReviewSub ? (
                <Button
                  variant="brand"
                  onClick={() =>
                    navigate(
                      `/batches/${batchId}/submissions/${nextReviewSub.id}?filter=review`,
                      { flushSync: true },
                    )
                  }
                >
                  继续裁定：{nextReviewSub.label}（{nextReviewSub.needsReviewCount} 题）
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              ) : (
                <Button variant="primary" onClick={() => navigate(`/batches/${batchId}`)}>
                  返回批次诊断台
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              )}
              <Button variant="secondary" onClick={() => setFilter('all')}>
                查看本卷全部题目
              </Button>
            </div>
          </div>
        ) : (
          <div className="py-12 text-center text-xs text-[var(--ink-muted)]">
            {results.length === 0
              ? '本卷未识别出题目结果，可点击上方「+ 补漏题」手动添加或重新批改。'
              : '当前筛选条件下没有题目'}
          </div>
        )
      ) : (
        <GradeCards model={model} />
      )}
    </>
  );
}
