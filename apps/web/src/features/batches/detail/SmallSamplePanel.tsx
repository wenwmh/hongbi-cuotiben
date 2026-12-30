import { useMemo, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { Submission } from '@hongbi/schema';
import { AlertCircle, ArrowRight, CheckCircle2, Presentation } from 'lucide-react';
import type { BatchQuestionStat } from '@/lib/api';
import type { EnrichedBatchQuestionStat } from '@/lib/batchReviewApi';
import { formatPercent, formatQuestionHashLabel, formatScore } from '@/lib/format';
import { Button } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import type { BatchRemediation } from '../../desk/useBatchRemediation';

export function SmallSamplePanel({
  batchId, submissions, stats, doneSubs, mastery, missedStats, hasPendingReview,
  remediationControls, publishControls, selectQuestion, onOpenLecture,
}: {
  batchId: string;
  submissions: readonly Submission[];
  stats: readonly BatchQuestionStat[];
  doneSubs: readonly Submission[];
  mastery: ReadonlyMap<string, number>;
  missedStats: BatchRemediation['missed'];
  hasPendingReview: boolean;
  remediationControls: ReactNode;
  publishControls: ReactNode;
  selectQuestion: (row: BatchRemediation['missed'][number]) => ReactNode;
  onOpenLecture: (questionKey: string | null) => void;
}) {
  const navigate = useNavigate();
  const singleSub = doneSubs.length === 1 ? doneSubs[0] : null;
  const singleCorrectCount = useMemo(() => {
    if (!singleSub || stats.length === 0) return null;
    const enriched = stats as readonly EnrichedBatchQuestionStat[];
    let confirmedCorrect = 0;
    let pendingFromSamples = 0;
    for (const row of enriched) {
      const sp = row.samples?.find((s) => s.submissionId === singleSub.id);
      if (sp) {
        const isPending =
          sp.status === 'needs_review' ||
          sp.status === 'regrading' ||
          sp.verdict === 'review' ||
          sp.score === null;
        if (isPending) {
          pendingFromSamples += 1;
          continue;
        }
        if (
          sp.verdict === 'correct' ||
          (sp.maxScore > 0 && sp.score !== null && sp.score >= sp.maxScore)
        ) {
          confirmedCorrect += 1;
        }
        continue;
      }
      const wrongCount = row.wrongCount ?? Math.round(row.errorRate * row.count);
      if (wrongCount === 0 && row.errorRate === 0 && row.averageScore != null) {
        confirmedCorrect += 1;
      }
    }
    const unmatchedPending = Math.max(0, singleSub.needsReviewCount - pendingFromSamples);
    return Math.max(0, confirmedCorrect - unmatchedPending);
  }, [singleSub, stats]);

  return (
    <section
      data-slot="small-sample-focus-panel"
      className="overflow-hidden rounded-[6px] border border-[var(--border-default)] border-t-2 border-t-[var(--brand)] bg-[var(--bg-surface)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-subtle)]/65 px-5 py-2.5">
        <h2 className="text-[13px] font-semibold tracking-wide text-[var(--ink-secondary)]">
          {submissions.length > doneSubs.length
            ? `已完成答卷速览（已完成 ${doneSubs.length} / ${submissions.length} 份）`
            : doneSubs.length === 1
              ? '单卷批改速览'
              : `答卷批改速览（${doneSubs.length} 份）`}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {remediationControls}
          {missedStats.length > 0 && (
            <button
              type="button"
              onClick={() => onOpenLecture(null)}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
            >
              <Presentation className="h-3.5 w-3.5" />
              课堂讲评
            </button>
          )}
          {publishControls}
        </div>
      </div>

      <div className="divide-y divide-[var(--border-default)]">
        {doneSubs.map((sub) => {
          const rate = mastery.get(sub.id);
          const hasPendingMax =
            (sub.maxScore === null || sub.maxScore === 0) &&
            (sub.totalScore === null || sub.totalScore === 0) &&
            sub.needsReviewCount > 0;
          const targetUrl = `/batches/${batchId}/submissions/${sub.id}${
            sub.needsReviewCount > 0 ? '?filter=review' : ''
          }`;

          return (
            <div
              key={sub.id}
              data-slot="small-sample-focus-row"
              className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h3 className="truncate font-serif text-[18px] sm:text-[20px] font-semibold text-[var(--ink-primary)]">
                    {sub.label}
                  </h3>
                  {sub.needsReviewCount > 0 ? (
                    <span className="inline-flex items-center rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2 py-0.5 font-mono-data text-[12px] font-semibold text-[var(--verdict-wrong)]">
                      {sub.needsReviewCount} 题待裁定
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--verdict-correct)]">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      已核清
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-[var(--ink-muted)]">
                  <span className="font-mono-data">
                    {sub.sourceFiles.length} 文件 / {sub.pageCount || '—'} 页
                  </span>
                  {singleSub && singleCorrectCount !== null && (
                    <>
                      <span aria-hidden="true" className="text-[var(--border-strong)]">
                        ·
                      </span>
                      <span>
                        正确{' '}
                        <b className="font-mono-data font-semibold text-[var(--verdict-correct)]">
                          {singleCorrectCount}
                        </b>{' '}
                        题
                      </span>
                      <span>
                        失分{' '}
                        <b
                          className={cn(
                            'font-mono-data font-semibold',
                            missedStats.length > 0
                              ? 'text-[var(--verdict-wrong)]'
                              : 'text-[var(--ink-primary)]',
                          )}
                        >
                          {missedStats.length}
                        </b>{' '}
                        题
                      </span>
                    </>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-5 sm:justify-end">
                <div className="text-left sm:text-right">
                  <div className="text-[12px] text-[var(--ink-muted)]">{sub.maxScore ? '卷面得分' : '掌握率'}</div>
                  {rate != null && !sub.maxScore ? <strong className="text-xl">{formatPercent(rate)}</strong> : hasPendingMax ? (
                    <div className="font-mono-data text-[20px] font-bold leading-tight text-[var(--verdict-review)]">
                      待核分
                    </div>
                  ) : sub.totalScore !== null && sub.maxScore ? (
                    <div className="font-mono-data text-[26px] sm:text-[28px] font-bold leading-tight tabular-nums text-[var(--ink-primary)]">
                      {formatScore(sub.totalScore)}
                      {sub.maxScore !== null && sub.maxScore > 0 && (
                        <span className="ml-1 text-[15px] font-normal text-[var(--ink-muted)]">
                          / {formatScore(sub.maxScore)}
                        </span>
                      )}
                    </div>
                  ) : (
                    <div className="font-mono-data text-[24px] font-bold text-[var(--ink-muted)]">
                      —
                    </div>
                  )}
                </div>

                <Button
                  size="md"
                  variant={sub.needsReviewCount > 0 ? 'brand' : 'primary'}
                  className="shrink-0"
                  onClick={() => navigate(targetUrl)}
                >
                  {sub.needsReviewCount > 0 ? '进入裁定 / 改分' : '进入审卷 / 核对'}
                  <ArrowRight className="h-4 w-4" />
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      {/* 若存在失分题，仅在下方附一行清爽紧凑的失分题直跳速览 */}
      {stats.length > 0 && (
        <div
          data-slot="small-sample-missed-strip"
          className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-t border-[var(--border-default)] bg-[var(--bg-subtle)]/50 px-5 py-2.5 text-[13px]"
        >
          {missedStats.length === 0 ? (
            hasPendingReview ? (
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--verdict-review)]">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                已判题目暂无失分，待裁定题确认后更新
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-[var(--verdict-correct)] font-medium">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {doneSubs.length === 1 ? '本卷全部题目均无失分' : '当前答卷全部题目均无失分'}
              </span>
            )
          ) : (
            <>
              <span className="shrink-0 text-[12px] font-medium text-[var(--ink-secondary)]">
                {doneSubs.length === 1 ? '本卷失分题速览：' : '失分题速览：'}
              </span>
              {missedStats.slice(0, 8).map((row) => {
                const rowKey = row.key;
                const sample =
                  singleSub
                    ? row.samples?.find((sp) => sp.submissionId === singleSub.id && sp.resultId)
                    : null;
                const chipLabel = `${formatQuestionHashLabel(row.questionNo)}${
                  row.maxScore === 0 ? '（掌握率 ' + formatPercent(1 - row.errorRate) + '）' : row.maxScore != null
                    ? ` (${formatScore(row.averageScore)}/${formatScore(row.maxScore)})`
                    : ''
                }`;

                const params = new URLSearchParams();
                if (sample?.resultId) params.set('resultId', sample.resultId);
                if (sample?.page && sample.page >= 1) params.set('page', String(sample.page));
                return (
                  <span key={rowKey} className="inline-flex items-center gap-1">
                    {selectQuestion(row)}
                    {sample?.resultId && singleSub ? (
                      <Link
                        to={`/batches/${batchId}/submissions/${singleSub.id}?${params.toString()}`}
                        className="inline-flex items-center rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono-data text-[12.5px] font-semibold text-[var(--verdict-wrong)] transition-colors hover:bg-[var(--verdict-wrong-tint)]"
                      >
                        {chipLabel}
                      </Link>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onOpenLecture(rowKey)}
                        className="inline-flex items-center rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono-data text-[12.5px] font-semibold text-[var(--verdict-wrong)] transition-colors hover:bg-[var(--verdict-wrong-tint)] cursor-pointer"
                      >
                        {chipLabel}
                      </button>
                    )}
                  </span>
                );
              })}
              {missedStats.length > 8 && (
                <button
                  type="button"
                  onClick={() => onOpenLecture(null)}
                  className="text-[12px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
                >
                  查看全部 {missedStats.length} 道失分题 →
                </button>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
