import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ErrorTag, Submission } from '@hongbi/schema';
import { AlertCircle, CheckCircle2, Eye, EyeOff, Presentation } from 'lucide-react';
import { api, type BatchQuestionStat } from '@/lib/api';
import { ERROR_TAG_META, formatPercent, formatQuestionHashLabel, formatQuestionHeading, formatScore } from '@/lib/format';
import { MathText } from '@/components/MathText';
import { Select, Button } from '@/components/ui/primitives';
import { masteryBySubmission } from '../mistakes/assessment';
import type { BatchRemediation } from '../desk/useBatchRemediation';
import { BatchDuplicatePagesNotice } from './BatchDuplicatePagesNotice';
import { computeOptionDistribution, computePartBreakdown } from './detail/QuestionBreakdown';
import { SmallSamplePanel } from './detail/SmallSamplePanel';
import { ScorePlot } from './detail/ScorePlot';

export { BatchTriageCallout } from './detail/BatchTriageCallout';
export * from './detail/QuestionBreakdown';

export function BatchDiagnosticOverview({
  batchId,
  remediation,
  submissions,
  stats,
  hasClassId,
  isOnlineAssignment,
  published,
  showAnswers,
  publishPending,
  onTogglePublish,
  onToggleShowAnswers,
  onOpenLecture,
}: {
  batchId: string;
  submissions: readonly Submission[];
  stats: readonly BatchQuestionStat[];
  hasClassId: boolean;
  isOnlineAssignment: boolean;
  published: boolean;
  showAnswers: boolean;
  publishPending: boolean;
  onTogglePublish: () => void;
  onToggleShowAnswers: () => void;
  onOpenLecture: (questionKey: string | null) => void;
  remediation: BatchRemediation;
}) {
  const doneSubs = useMemo(
    () => submissions.filter((s) => s.status === 'done'),
    [submissions],
  );
  const duplicatePagesQuery = useQuery({
    queryKey: ['batch', batchId],
    queryFn: () => api.getBatch(batchId),
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
  const mastery = useMemo(() => masteryBySubmission(stats), [stats]);

  const { missed: missedStats, keys, defaultCount } = remediation;
  const remediationControls = missedStats.length > 0 && (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <label className="flex items-center gap-1 text-xs text-[var(--ink-secondary)]">
        预选
        <Select
          aria-label="二练预选数量"
          value={String(defaultCount)}
          onChange={(event) => remediation.selectTop(Number(event.target.value))}
          className="h-7 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1"
        >
          {missedStats.slice(0, 200).map((row, index) => (
            <option key={row.key} value={index + 1}>前 {index + 1} 题</option>
          ))}
        </Select>
      </label>
      <Button size="sm" variant="secondary" onClick={remediation.confirm}>
        {remediation.customized && keys.length > 0
          ? `去确认二练（已选 ${keys.length} 题）`
          : '本次高频错题生成二练'}
      </Button>
    </div>
  );
  const selectQuestion = (row: BatchRemediation['missed'][number]) => (
    <input
      type="checkbox"
      aria-label={`二练选入${formatQuestionHeading(row.questionNo)}`}
      checked={keys.includes(row.key)}
      onChange={() => remediation.toggle(row.key)}
      className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--brand)]"
    />
  );

  const hasPendingReview = useMemo(() => {
    if (doneSubs.some((s) => s.needsReviewCount > 0)) return true;
    return stats.some((row) =>
      (row.samples ?? []).some(
        (sp) =>
          sp.status === 'needs_review' ||
          sp.status === 'regrading' ||
          sp.verdict === 'review' ||
          sp.score === null,
      ),
    );
  }, [doneSubs, stats]);

  const publishControls = hasClassId && !isOnlineAssignment && (
    <div className="flex items-center gap-1.5">
      <Button
        size="sm"
        variant={published ? 'primary' : 'secondary'}
        loading={publishPending}
        onClick={onTogglePublish}
      >
        {published ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
        {published ? '成绩已发布' : '未发布'}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        loading={publishPending}
        onClick={onToggleShowAnswers}
        title="是否向学生公开参考解析"
      >
        {showAnswers ? '含答案' : '隐答案'}
      </Button>
    </div>
  );

  if (doneSubs.length > 0 && doneSubs.length < 3) {
    return (
      <SmallSamplePanel
        batchId={batchId} submissions={submissions} stats={stats} doneSubs={doneSubs}
        mastery={mastery} missedStats={missedStats} hasPendingReview={hasPendingReview}
        remediationControls={remediationControls} publishControls={publishControls}
        selectQuestion={selectQuestion} onOpenLecture={onOpenLecture}
      />
    );
  }

  return (
    <section
      data-slot="batch-diagnostic-overview"
      className="overflow-hidden rounded-[6px] border border-[var(--border-default)] border-t-[var(--ink-primary)] bg-[var(--bg-surface)]"
    >
      {duplicatePagesQuery.data?.duplicatePages?.groups.length ? (
        <BatchDuplicatePagesNotice
          batchId={batchId}
          duplicatePages={duplicatePagesQuery.data.duplicatePages}
        />
      ) : null}
      <div className="grid grid-cols-1 divide-y divide-[var(--border-default)] lg:grid-cols-[1fr_360px] lg:divide-x lg:divide-y-0">
        <ScorePlot batchId={batchId} doneSubs={doneSubs} mastery={mastery} publishControls={publishControls} />

        {/* 右栏：最该讲的高频错题（严禁 0% 满分题充数，题干限 2 行，空题干优雅显示「第 N 题」） */}
        <div data-slot="top-missed-questions" className="flex flex-col justify-between p-4">
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-[14px] font-semibold tracking-wide text-[var(--ink-primary)]">
                最该讲的高频错题
              </h2>
              <button
                type="button"
                disabled={stats.length === 0}
                onClick={() => onOpenLecture(null)}
                className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--brand)] hover:underline disabled:opacity-40 cursor-pointer"
              >
                <Presentation className="h-3.5 w-3.5" />
                课堂讲评
              </button>
            </div>

            {stats.length === 0 ? (
              <p className="py-10 text-center text-[13px] text-[var(--ink-muted)]">
                正在汇总逐题失分情况…
              </p>
            ) : missedStats.length === 0 ? (
              hasPendingReview ? (
                <div className="flex flex-col items-center justify-center gap-1.5 py-10 text-center">
                  <AlertCircle className="h-5 w-5 text-[var(--verdict-review)]" />
                  <p className="text-[13.5px] font-medium text-[var(--ink-primary)]">
                    已判题目暂无失分，待裁定题确认后更新
                  </p>
                  <p className="text-[12px] text-[var(--ink-muted)]">完成上方待裁定题确认后自动汇总讲评清单</p>
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center gap-1.5 py-10 text-center">
                  <CheckCircle2 className="h-5 w-5 text-[var(--verdict-correct)]" />
                  <p className="text-[13.5px] font-medium text-[var(--ink-primary)]">
                    全班全部题目均无失分
                  </p>
                  <p className="text-[12px] text-[var(--ink-muted)]">暂无需要集中讲评的高频错题</p>
                </div>
              )
            ) : (
              <div className="mt-2.5 space-y-2">
                {remediationControls}
                <div className="max-h-[228px] divide-y divide-[var(--border-default)]/70 overflow-y-auto pr-1">
                  {missedStats.map((row) => {
                    const rowKey = row.key;
                    const summary = row.maxScore === 0 ? '掌握率 ' + formatPercent(1 - row.errorRate)
                      : '均分 ' + formatScore(row.averageScore) + (row.maxScore == null ? '' : ' / ' + formatScore(row.maxScore));
                    const topTag = (
                      Object.entries(row.errorTagCounts ?? {}) as Array<[ErrorTag, number]>
                    )
                      .filter(([tag, cnt]) => Boolean(ERROR_TAG_META[tag]) && cnt > 0)
                      .sort((a, b) => b[1] - a[1])[0];
                    const lossPct = Math.min(100, Math.max(0, Math.round(row.errorRate * 100)));
                    const hasStem = Boolean(row.stemLatex && row.stemLatex.trim());
                    const optDist = computeOptionDistribution(row);
                    const partDist = computePartBreakdown(row);

                    return (
                      <div key={rowKey} className="flex items-start gap-2 py-2.5">
                        <label className="flex cursor-pointer items-center py-0.5">
                          {selectQuestion(row)}
                        </label>
                        <button
                          type="button"
                          aria-label={`讲评${formatQuestionHeading(row.questionNo)}（${row.maxScore === 0 ? '错误率' : '失分'} ${formatPercent(row.errorRate)}，${summary}）`}
                          onClick={() => onOpenLecture(rowKey)}
                          className="group min-w-0 flex-1 cursor-pointer rounded-[3px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)]"
                        >
                          <div className="flex items-start justify-between gap-2.5">
                            <div className="line-clamp-2 min-w-0 flex-1 text-[13.5px] leading-snug text-[var(--ink-primary)] transition-colors group-hover:text-[var(--brand)]">
                              {hasStem ? (
                                <>
                                  <span className="mr-1.5 font-mono-data font-semibold text-[var(--ink-secondary)] group-hover:text-[var(--brand)]">
                                    {formatQuestionHashLabel(row.questionNo)}
                                  </span>
                                  <span className="text-[var(--ink-primary)] group-hover:text-[var(--brand)]">
                                    <MathText text={row.stemLatex!} />
                                  </span>
                                </>
                              ) : (
                                <span className="font-semibold text-[var(--ink-primary)] group-hover:text-[var(--brand)]">
                                  {formatQuestionHeading(row.questionNo)}
                                </span>
                              )}
                            </div>
                            <span className="shrink-0 font-mono-data text-[15.5px] font-bold tabular-nums text-[var(--verdict-wrong)]">
                              <span className="mr-0.5 font-sans text-[12px] font-medium text-[var(--ink-muted)]">
                                {row.maxScore === 0 ? '错误率' : '失分'}
                              </span>
                              {formatPercent(row.errorRate)}
                            </span>
                          </div>

                          <div className="my-1.5 h-[2px] w-full bg-[var(--border-default)]/75">
                            <div
                              className="h-full bg-[var(--brand)] transition-[width] duration-300"
                              style={{ width: `${lossPct}%` }}
                            />
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--ink-muted)]">
                            <span>{summary}</span>
                            {topTag ? (
                              <span>
                                高频错因：{ERROR_TAG_META[topTag[0]].label}（{topTag[1]} 人）
                              </span>
                            ) : (
                              <span>失分 {row.wrongCount ?? Math.round(row.errorRate * row.count)} 人</span>
                            )}
                          </div>

                          {optDist.length > 0 && (
                            <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono-data text-[12px] text-[var(--ink-secondary)]">
                              {optDist.map((entry) => (
                                <span key={entry.option}>
                                  {entry.option} {Math.round(entry.rate * 100)}%
                                </span>
                              ))}
                            </div>
                          )}

                          {partDist.length > 0 && (
                            <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono-data text-[12px] text-[var(--ink-secondary)]">
                              {partDist.map((pt) => (
                                <span key={pt.partNo}>
                                  {pt.partNo} {pt.maxScore ? '失分' : '错误'} {formatPercent(pt.lossRate)}
                                </span>
                              ))}
                            </div>
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
