import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import { toast } from 'sonner';
import type { Submission } from '@hongbi/schema';
import { Button } from '@/components/ui/primitives';
import { claimSubmission } from '@/lib/internalGradingApi';
import {
  ANOMALY_VERSION_MISSING_MESSAGE,
  isAnomalyConflictError,
  refreshBatchAnomalies,
  resolveAnomalyConflictMessage,
} from '../anomalyDismiss';

export function BatchAnomaliesBanner({
  batchId,
  submissions,
}: {
  batchId: string;
  submissions: Submission[];
}) {
  const queryClient = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [conflictNotice, setConflictNotice] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const anomalySubs = submissions.filter((s) => (s.gradingAnomalies?.length ?? 0) > 0);
  if (anomalySubs.length === 0) return null;

  const dismissOne = async (sub: Submission) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setBusyId(sub.id);
    setConflictNotice(null);
    const expectedVersion = sub.gradingAnomaliesVersion?.trim();
    try {
      if (!expectedVersion) {
        await refreshBatchAnomalies(queryClient, batchId, sub.id);
        setConflictNotice(ANOMALY_VERSION_MISSING_MESSAGE);
        toast.error(ANOMALY_VERSION_MISSING_MESSAGE);
        return;
      }
      await claimSubmission(sub.id, {
        dismissAnomalies: true,
        expectedAnomaliesVersion: expectedVersion,
      });
      await refreshBatchAnomalies(queryClient, batchId, sub.id);
      toast.success('已核销该答卷越界/重号异常告警');
    } catch (err) {
      if (isAnomalyConflictError(err)) {
        const message = resolveAnomalyConflictMessage(err);
        await refreshBatchAnomalies(queryClient, batchId, sub.id);
        setConflictNotice(message);
        toast.error(message);
      } else {
        toast.error((err as Error)?.message || '解除异常告警失败');
      }
    } finally {
      inFlightRef.current = false;
      setBusyId(null);
    }
  };

  return (
    <div
      role="alert"
      data-slot="batch-grading-anomalies-banner"
      className="space-y-2 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/80 px-4 py-3 text-xs"
    >
      <div className="flex items-start gap-2 text-[var(--ink-primary)]">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--verdict-review)]" />
        <div className="space-y-0.5">
          <p className="font-semibold text-[var(--verdict-review)]">
            检测到 {anomalySubs.length} 份答卷存在越界或重复题号异常（需核对原卷确认后方可生成报告、发布或发还）
          </p>
          {conflictNotice && (
            <p
              data-slot="anomalies-conflict-notice"
              className="font-medium text-[var(--verdict-wrong)]"
            >
              {conflictNotice}
            </p>
          )}
        </div>
      </div>
      <ul className="space-y-1.5 pl-6">
        {anomalySubs.map((sub) => {
          const summary =
            sub.answerSheetWarning ||
            (sub.gradingAnomalies ?? []).map((a) => `第${a.questionNo}题：${a.detail}`).join('；');
          return (
            <li key={sub.id} className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 text-[var(--ink-secondary)]">
                <Link
                  to={`/batches/${encodeURIComponent(batchId)}/submissions/${encodeURIComponent(sub.id)}`}
                  className="font-medium text-[var(--brand-ink)] underline"
                >
                  {sub.label}
                </Link>
                {' · '}
                {summary}
              </span>
              <Button
                size="sm"
                variant="secondary"
                loading={busyId === sub.id}
                disabled={busyId !== null && busyId !== sub.id}
                onClick={() => void dismissOne(sub)}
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
