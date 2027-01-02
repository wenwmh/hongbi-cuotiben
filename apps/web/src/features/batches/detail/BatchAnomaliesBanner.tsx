import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import { toast } from 'sonner';
import type { Submission } from '@hongbi/schema';
import { Button } from '@/components/ui/primitives';
import { claimSubmission } from '@/lib/internalGradingApi';
import { invalidateBatchAndAssignmentCaches } from '../../review/gradeCache';

export function BatchAnomaliesBanner({
  batchId,
  submissions,
}: {
  batchId: string;
  submissions: Submission[];
}) {
  const queryClient = useQueryClient();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const anomalySubs = submissions.filter((s) => (s.gradingAnomalies?.length ?? 0) > 0);
  if (anomalySubs.length === 0) return null;

  const dismissOne = async (subId: string) => {
    if (busyKey) return;
    setBusyKey(subId);
    try {
      await claimSubmission(subId, { dismissAnomalies: true });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['submission', subId] });
      toast.success('已核销该答卷越界/重号异常告警');
    } catch (err) {
      toast.error((err as Error)?.message || '解除异常告警失败');
    } finally {
      setBusyKey(null);
    }
  };

  const dismissAll = async () => {
    if (busyKey) return;
    setBusyKey('__all__');
    try {
      const results = await Promise.allSettled(
        anomalySubs.map((s) => claimSubmission(s.id, { dismissAnomalies: true })),
      );
      const okCount = results.filter((r) => r.status === 'fulfilled').length;
      const failCount = results.length - okCount;
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      for (const s of anomalySubs) {
        void queryClient.invalidateQueries({ queryKey: ['submission', s.id] });
      }
      if (failCount === 0) toast.success(`已核销全部 ${okCount} 份答卷的异常告警`);
      else toast.error(`已核销 ${okCount} 份，${failCount} 份失败请重试`);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div
      role="alert"
      data-slot="batch-grading-anomalies-banner"
      className="space-y-2 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/80 px-4 py-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-[var(--ink-primary)]">
        <div className="flex items-start gap-2">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--verdict-review)]" />
          <p className="font-semibold text-[var(--verdict-review)]">
            检测到 {anomalySubs.length} 份答卷存在越界或重复题号异常（需核对原卷确认后方可生成报告、发布或发还）
          </p>
        </div>
        {anomalySubs.length > 1 && (
          <Button
            size="sm"
            variant="secondary"
            loading={busyKey === '__all__'}
            disabled={busyKey !== null && busyKey !== '__all__'}
            onClick={() => void dismissAll()}
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            一键忽略全部异常（{anomalySubs.length}）
          </Button>
        )}
      </div>
      <ul className="space-y-1.5 pl-6">
        {anomalySubs.map((sub) => {
          const firstAnomaly = sub.gradingAnomalies?.[0];
          const anomalyResultId =
            firstAnomaly && 'resultId' in firstAnomaly && typeof firstAnomaly.resultId === 'string'
              ? firstAnomaly.resultId
              : undefined;
          const summary =
            sub.answerSheetWarning ||
            (sub.gradingAnomalies ?? []).map((a) => `第${a.questionNo}题：${a.detail}`).join('；');
          const detailUrl =
            `/batches/${encodeURIComponent(batchId)}/submissions/${encodeURIComponent(sub.id)}` +
            (anomalyResultId ? `?resultId=${encodeURIComponent(anomalyResultId)}` : '');
          return (
            <li key={sub.id} className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 text-[var(--ink-secondary)]">
                <Link to={detailUrl} className="font-medium text-[var(--brand-ink)] underline">
                  {sub.label}
                </Link>
                {' · '}
                {summary}
              </span>
              <Button
                size="sm"
                variant="secondary"
                loading={busyKey === sub.id}
                disabled={busyKey !== null && busyKey !== sub.id}
                onClick={() => void dismissOne(sub.id)}
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                已核对原卷，忽略异常
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
