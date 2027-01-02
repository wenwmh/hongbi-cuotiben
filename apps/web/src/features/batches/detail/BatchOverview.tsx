import { Link2, AlertCircle, Eye, EyeOff } from 'lucide-react';
import { Button } from '@/components/ui/primitives';
import { BatchDiagnosticOverview, BatchTriageCallout } from '../BatchDiagnosticCanvas';
import { BatchOnlineAssignmentBar } from '../BatchOnlineAssignmentSection';
import { BatchAnomaliesBanner } from './BatchAnomaliesBanner';
import { ReportBlockers } from '../../review/BatchReport';
import type { useSubmissionActions } from './useSubmissionActions';
import type { useBatchPapers } from './useBatchPapers';
import type { useBatchLecture } from './useBatchLecture';
import type { LoadedBatch } from './useBatchDetail';

export function BatchOverview({ detail, actions, papers, lecture }: {
  detail: LoadedBatch;
  actions: ReturnType<typeof useSubmissionActions>;
  papers: ReturnType<typeof useBatchPapers>;
  lecture: ReturnType<typeof useBatchLecture>;
}) {
  const {
    statsQuery, remediation, assignmentDetail, isUploadBatch, errorQuery, assignmentReady,
    assignmentActions, batch, submissions, summary, assignmentRosterStats,
  } = detail;
  const { publishMutation } = actions;
  const { openLinkPaper, papersQuery } = papers;
  const { setLectureOpen, setLectureInitialKey } = lecture;
  return (
    <>
      {errorQuery ? (
        <div
          role="status"
          data-slot="assignment-detail-error-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-4 py-2.5 text-xs text-[var(--verdict-review)]"
        >
          <span>
            在线作业收发状态同步失败：
            {errorQuery.error.message}
          </span>
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            disabled={errorQuery.isFetching}
            onClick={() => void errorQuery.refetch()}
          >
            重试同步
          </Button>
        </div>
      ) : !assignmentReady && (
        <p role="status" className="text-xs text-[var(--ink-muted)]">正在同步在线作业收发状态…</p>
      )}
      {!batch.paperId &&
        (() => {
          const warnedSubs = batch.submissions.filter((s) => Boolean(s.answerSheetWarning));
          if (warnedSubs.length === 0) return null;
          return (
            <div
              role="alert"
              data-slot="batch-answer-sheet-warning-banner"
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/80 px-4 py-3 text-xs"
            >
              <div className="flex min-w-0 items-start gap-2 text-[var(--ink-primary)]">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--verdict-review)]" />
                <div className="space-y-0.5">
                  <p className="font-semibold text-[var(--verdict-review)]">
                    检测到 {warnedSubs.length} 份答卷疑似为纯答题卡（缺少原题题干与配图）
                  </p>
                  <p className="text-[var(--ink-secondary)]">{warnedSubs[0].answerSheetWarning}</p>
                </div>
              </div>
              <Button
                size="sm"
                variant="brand"
                onClick={openLinkPaper}
              >
                <Link2 className="h-3.5 w-3.5" />
                关联题库试卷
              </Button>
            </div>
          );
        })()}

      <BatchAnomaliesBanner batchId={batch.id} submissions={submissions} />

      {/* 第一行动焦点：待裁定分诊横幅 / 核清一键发还 */}
      <BatchTriageCallout
        batchId={batch.id}
        submissions={submissions}
        totalNeedsReview={summary.needsReview}
        isOnlineAssignment={Boolean(assignmentDetail)}
        returnableCount={assignmentRosterStats?.counts.ready_to_return ?? 0}
        runningCount={Math.max(summary.running, assignmentRosterStats?.counts.grading ?? 0)}
        gate={batch.reportGate ?? null}
        onRequestBatchReturn={
          assignmentDetail
            ? () => {
                assignmentActions.setReturnModalError(undefined);
                assignmentActions.setReturnOpen(true);
              }
            : undefined
        }
      />

      {/* 在线作业生命周期闭环条（当本批关联班级在线作业时自动呈现） */}
      {assignmentDetail && (
        <BatchOnlineAssignmentBar
          detail={assignmentDetail}
          papers={papersQuery.data ?? []}
          actions={assignmentActions}
        />
      )}

      {summary.done > 0 ? (
        <BatchDiagnosticOverview
          batchId={batch.id}
          remediation={remediation}
          submissions={submissions}
          stats={statsQuery.data ?? []}
          hasClassId={Boolean(batch.classId) && isUploadBatch}
          isOnlineAssignment={Boolean(assignmentDetail)}
          published={batch.published}
          showAnswers={batch.showAnswers}
          publishPending={publishMutation.isPending}
          onTogglePublish={() => publishMutation.mutate({ published: !batch.published })}
          onToggleShowAnswers={() => publishMutation.mutate({ showAnswers: !batch.showAnswers })}
          onOpenLecture={(questionKey) => {
            setLectureInitialKey(questionKey);
            setLectureOpen(true);
          }}
        />
      ) : (
        isUploadBatch && (
          <div
            data-slot="batch-compact-status-bar"
            className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-5 py-3 text-xs"
          >
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1 font-mono-data tabular-nums text-[var(--ink-secondary)]">
              <span>
                答卷总数 <b className="font-semibold text-[var(--ink-primary)]">{summary.total}</b>
              </span>
              <span>
                批改中{' '}
                <b className={summary.running > 0 ? 'font-semibold text-[var(--verdict-info)]' : 'font-normal'}>
                  {summary.running}
                </b>
              </span>
              <span>
                已完成 <b className="font-normal">{summary.done}</b>
              </span>
              {summary.failed > 0 && (
                <span className="text-[var(--verdict-wrong)]">
                  失败 <b>{summary.failed}</b>
                </span>
              )}
            </div>

            {batch.classId && (
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant={batch.published ? 'primary' : 'secondary'}
                  loading={publishMutation.isPending}
                  disabled={!batch.published && batch.reportGate?.canGenerate === false}
                  onClick={() => publishMutation.mutate({ published: !batch.published })}
                >
                  {batch.published ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
                  {batch.published ? '已发布' : '未发布'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  loading={publishMutation.isPending}
                  onClick={() => publishMutation.mutate({ showAnswers: !batch.showAnswers })}
                  title="是否向学生公开参考解析"
                >
                  {batch.showAnswers ? '含答案' : '隐答案'}
                </Button>
              </div>
            )}
          </div>
        )
      )}
      {batch.classId && !assignmentDetail && !batch.published && batch.reportGate?.canGenerate === false && (
        <div
          data-slot="publish-gate-blockers"
          className="rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/75 px-4 py-2.5 text-xs text-[var(--ink-primary)]"
        >
          <p className="mb-1 font-medium text-[var(--verdict-review)]">暂不可发布成绩，请先处理以下待核项：</p>
          <ReportBlockers gate={batch.reportGate} batchId={batch.id} />
        </div>
      )}
    </>
  );
}
