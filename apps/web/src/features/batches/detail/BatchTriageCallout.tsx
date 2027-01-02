import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import type { BatchDetail, Submission } from '@hongbi/schema';
import { ArrowRight, Send } from 'lucide-react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/primitives';

export function BatchTriageCallout({
  batchId,
  submissions,
  totalNeedsReview,
  isOnlineAssignment,
  returnableCount,
  runningCount,
  gate: gateProp,
  onRequestBatchReturn,
}: {
  batchId: string;
  submissions: readonly Submission[];
  totalNeedsReview: number;
  isOnlineAssignment: boolean;
  returnableCount: number;
  runningCount: number;
  gate?: BatchDetail['reportGate'] | null;
  onRequestBatchReturn?: () => void;
}) {
  const navigate = useNavigate();
  const batchQuery = useQuery({
    queryKey: ['batch', batchId],
    queryFn: () => api.getBatch(batchId),
    enabled: Boolean(batchId) && gateProp === undefined,
  });
  const gate = gateProp ?? batchQuery.data?.reportGate ?? undefined;
  const reviewSubs = useMemo(
    () => submissions.filter((s) => s.status === 'done' && s.needsReviewCount > 0),
    [submissions],
  );

  if (totalNeedsReview > 0 && reviewSubs.length > 0) {
    return (
      <div
        data-slot="batch-triage-callout"
        className="overflow-hidden rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/75"
      >
        <div className="h-[2px] w-full bg-[var(--brand)]" aria-hidden="true" />
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-[13px] font-semibold text-[var(--brand-ink)]">
              <span className="font-mono-data">{reviewSubs.length}</span> 份答卷共{' '}
              <span className="font-mono-data text-[var(--verdict-wrong)]">{totalNeedsReview}</span>{' '}
              处存疑待你裁定
            </p>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--ink-secondary)]">
              <span>
                如学生涂改、跳步或复核分歧{isOnlineAssignment ? '，核清后即可发还学生' : ''}：
              </span>
              {reviewSubs.slice(0, 4).map((s) => (
                <Link
                  key={s.id}
                  to={`/batches/${batchId}/submissions/${s.id}?filter=review`}
                  className="inline-flex items-center gap-1 border-b border-[var(--brand)]/35 pb-px font-medium text-[var(--brand-ink)] hover:border-[var(--brand)] hover:text-[var(--brand)]"
                >
                  <span>{s.label}</span>
                  <span className="font-mono-data text-[12px] text-[var(--verdict-wrong)]">
                    ({s.needsReviewCount})
                  </span>
                </Link>
              ))}
              {reviewSubs.length > 4 && (
                <span className="text-[12px] text-[var(--ink-muted)]">
                  等 {reviewSubs.length} 人
                </span>
              )}
            </div>
          </div>

          <Button
            size="sm"
            variant="brand"
            className="max-sm:min-h-[40px]"
            onClick={() => navigate(`/batches/${batchId}/review`)}
          >
            开始连续裁定
            <ArrowRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
    );
  }

  if (isOnlineAssignment && returnableCount > 0 && runningCount === 0 && onRequestBatchReturn) {
    return (
      <div
        data-slot="batch-triage-callout"
        className="overflow-hidden rounded-[6px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/75"
      >
        <div className="h-[2px] w-full bg-[var(--verdict-correct)]" aria-hidden="true" />
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[var(--ink-primary)]">
              全班存疑已核清 · 共{' '}
              <span className="font-mono-data text-[var(--verdict-correct)]">{returnableCount}</span>{' '}
              份答卷可发还学生
            </p>
            <p className="mt-0.5 text-xs text-[var(--ink-secondary)]">
              发还后学生端将同步收到成绩、评语与个人待订正错题。
            </p>
          </div>

          <Button
            size="sm"
            variant="primary"
            className="max-sm:min-h-[40px]"
            onClick={onRequestBatchReturn}
          >
            <Send className="h-3.5 w-3.5" />
            一键发还学生 →
          </Button>
        </div>
      </div>
    );
  }

  if (gate?.canGenerate !== false && !isOnlineAssignment && !runningCount && !totalNeedsReview && submissions.length > 0 &&
    submissions.every((sub) => sub.status === 'done')) {
    return <div data-slot="batch-triage-callout" className="flex items-center justify-between gap-3 rounded-md bg-[var(--verdict-correct-tint)] px-4 py-3">
      <span>已核清全部 {submissions.length} 份答卷</span>
      <Link className="desk-primary" to={'/batches/' + batchId + '?tab=stats'}>查看分析报告<ArrowRight /></Link>
    </div>;
  }
  return null;
}
