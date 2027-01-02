import { useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Link2 } from 'lucide-react';
import { toast } from 'sonner';
import { SubmissionDuplicatePageNotice } from '../BatchDuplicatePagesNotice';
import { ListSyncError } from '@/components/ListSyncError';
import { Button } from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { claimSubmission } from '@/lib/internalGradingApi';
import { invalidateBatchAndAssignmentCaches } from '../../review/gradeCache';
import {
  ANOMALY_VERSION_MISSING_MESSAGE,
  isAnomalyConflictError,
  resolveAnomalyConflictMessage,
} from '../anomalyDismiss';
import { type GradeNarrowPane } from './gradeRoute';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function GradeNotices({ model }: { model: GradeWorkspaceModel }) {
  const { isLiveGrading, isVerifiedClear } = model;
  const { narrowPane, setNarrowPane, queryClient } = model.route;
  const { setLinkPaperOpen, setLinkPaperId, setLinkPaperFormError } = model.dialogs;
  const { batchQuery, batch, isCurrentSubmission, results, subQuery } = model.data;
  const { safePage } = model.selection;
  const { submission } = model;
  const [dismissingSubIds, setDismissingSubIds] = useState<ReadonlySet<string>>(() => new Set());
  const [conflictBySubId, setConflictBySubId] = useState<Record<string, string>>({});
  const inFlightSubIdsRef = useRef<Set<string>>(new Set());
  const currentSubIdRef = useRef(submission.id);
  currentSubIdRef.current = submission.id;

  const anomalies = submission.gradingAnomalies ?? [];
  const dismissingAnomalies = dismissingSubIds.has(submission.id);
  const conflictMessage = conflictBySubId[submission.id] ?? null;

  const setSubConflict = (targetSubId: string, message: string | null) => {
    setConflictBySubId((prev) => {
      if (message === null) {
        if (!(targetSubId in prev)) return prev;
        const next = { ...prev };
        delete next[targetSubId];
        return next;
      }
      return { ...prev, [targetSubId]: message };
    });
  };

  const refreshTargetCaches = async (targetBatchId: string, targetSubId: string) => {
    invalidateBatchAndAssignmentCaches(queryClient, targetBatchId);
    void queryClient.invalidateQueries({ queryKey: ['submission', targetSubId] });
    void queryClient.invalidateQueries({ queryKey: ['batch', targetBatchId, 'report'] });
    const tasks: Array<Promise<unknown>> = [batchQuery.refetch()];
    if (currentSubIdRef.current === targetSubId) {
      tasks.push(subQuery.refetch());
    }
    await Promise.allSettled(tasks);
  };

  const handleDismissAnomalies = async () => {
    const targetSubId = submission.id;
    const targetBatchId = submission.batchId;
    if (!isCurrentSubmission || inFlightSubIdsRef.current.has(targetSubId)) return;
    inFlightSubIdsRef.current.add(targetSubId);
    setDismissingSubIds((prev) => {
      const next = new Set(prev);
      next.add(targetSubId);
      return next;
    });
    setSubConflict(targetSubId, null);
    const expectedVersion = submission.gradingAnomaliesVersion?.trim();
    try {
      if (!expectedVersion) {
        await refreshTargetCaches(targetBatchId, targetSubId);
        setSubConflict(targetSubId, ANOMALY_VERSION_MISSING_MESSAGE);
        toast.error(ANOMALY_VERSION_MISSING_MESSAGE);
        return;
      }
      await claimSubmission(targetSubId, {
        dismissAnomalies: true,
        expectedAnomaliesVersion: expectedVersion,
      });
      await refreshTargetCaches(targetBatchId, targetSubId);
      toast.success('已确认核对原卷并解除异常阻塞');
    } catch (err) {
      if (isAnomalyConflictError(err)) {
        const message = resolveAnomalyConflictMessage(err);
        await refreshTargetCaches(targetBatchId, targetSubId);
        setSubConflict(targetSubId, message);
        toast.error(message);
      } else {
        toast.error((err as Error)?.message || '解除异常告警失败');
      }
    } finally {
      inFlightSubIdsRef.current.delete(targetSubId);
      setDismissingSubIds((prev) => {
        if (!prev.has(targetSubId)) return prev;
        const next = new Set(prev);
        next.delete(targetSubId);
        return next;
      });
    }
  };

  return (
    <>
      {batchQuery.isPending && (
        <p
          role="status"
          data-slot="batch-sync-pending"
          className="shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-4 py-1.5 text-xs text-[var(--ink-muted)] sm:px-5"
        >
          正在同步批次信息…
        </p>
      )}
      {batchQuery.error && (
        <div className="shrink-0 border-b border-[var(--border-default)] px-3 py-2 sm:px-5">
          <ListSyncError query={batchQuery} label="批次信息" slot="batch-sync-error" />
        </div>
      )}

      {isCurrentSubmission && (
        <SubmissionDuplicatePageNotice
          batchId={submission.batchId}
          currentSubmissionId={submission.id}
          duplicatePages={batch?.duplicatePages}
        />
      )}

      {isCurrentSubmission && anomalies.length > 0 && (
        <div
          role="alert"
          data-slot="grading-anomalies-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-5 py-2.5 text-xs"
        >
          <div className="flex min-w-0 items-start gap-2 text-[var(--ink-primary)]">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--verdict-review)]" />
            <div className="min-w-0 space-y-0.5">
              <p className="font-semibold text-[var(--verdict-review)]">
                检出 {anomalies.length} 项越界或重复题号异常（阻塞讲评报告与成绩发布/发还）：
              </p>
              <p className="text-[var(--ink-primary)]">
                {submission.answerSheetWarning ||
                  anomalies.map((a) => `第${a.questionNo}题（${a.detail}）`).join('；')}
              </p>
              {conflictMessage && (
                <p
                  data-slot="anomalies-conflict-notice"
                  className="font-medium text-[var(--verdict-wrong)]"
                >
                  {conflictMessage}
                </p>
              )}
            </div>
          </div>
          <Button
            size="sm"
            variant="brand"
            loading={dismissingAnomalies}
            onClick={() => void handleDismissAnomalies()}
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            已核对原卷，确认忽略异常
          </Button>
        </div>
      )}

      {batch && submission.answerSheetWarning && !batch.paperId && (
        <div
          role="alert"
          data-slot="answer-sheet-warning-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--verdict-review-border)] bg-[var(--bg-subtle)] px-5 py-2.5 text-xs"
        >
          <div className="flex min-w-0 items-center gap-2 text-[var(--ink-primary)]">
            <AlertCircle className="h-4 w-4 shrink-0 text-[var(--verdict-review)]" />
            <span className="font-semibold text-[var(--verdict-review)]">检测到纯答题卡：</span>
            <span className="text-[var(--ink-primary)]">{submission.answerSheetWarning}</span>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={!isCurrentSubmission}
            onClick={() => {
              if (!isCurrentSubmission) return;
              setLinkPaperId('');
              setLinkPaperFormError(undefined);
              setLinkPaperOpen(true);
            }}
          >
            <Link2 className="h-3.5 w-3.5" />
            关联题库试卷
          </Button>
        </div>
      )}

      {/* 窄屏（<1024px）原卷与边批栏切换条，确保 390px 手机端零水平挤压溢出 */}
      {!(isLiveGrading && results.length === 0 && submission.pageCount === 0) && (
        <div
          data-slot="grade-narrow-switcher"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2 lg:hidden"
        >
          <SegmentedControl<GradeNarrowPane>
            aria-label="窄屏原卷与边批切换"
            size="xs"
            value={narrowPane}
            onValueChange={setNarrowPane}
            className="max-sm:min-h-[40px] max-sm:[&_button]:min-h-[36px]"
            options={[
              { value: 'cards', label: `逐题边批（${results.length}）` },
              { value: 'viewer', label: isCurrentSubmission ? `原卷影像（P${safePage}/${Math.max(1, submission.pageCount)}）` : '原卷影像（加载中）' },
            ]}
          />
          {isVerifiedClear && (
            <span className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--verdict-correct)]">
              <CheckCircle2 className="h-3 w-3" />
              已核清
            </span>
          )}
        </div>
      )}
    </>
  );
}
