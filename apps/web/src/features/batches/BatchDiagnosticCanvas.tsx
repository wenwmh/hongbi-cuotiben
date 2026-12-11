import { useMemo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { ErrorTag, Submission } from '@hongbi/schema';
import { ArrowRight, Eye, EyeOff, Presentation, Send } from 'lucide-react';
import type { BatchQuestionStat } from '@/lib/api';
import type { EnrichedBatchQuestionStat } from '@/lib/batchReviewApi';
import { ERROR_TAG_META, formatPercent, formatScore } from '@/lib/format';
import { MathText } from '@/components/MathText';
import { Button, buttonVariants } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

export function BatchTriageCallout({
  batchId,
  submissions,
  totalNeedsReview,
  isOnlineAssignment,
  returnableCount,
  runningCount,
  onRequestBatchReturn,
}: {
  batchId: string;
  submissions: readonly Submission[];
  totalNeedsReview: number;
  isOnlineAssignment: boolean;
  returnableCount: number;
  runningCount: number;
  onRequestBatchReturn?: () => void;
}) {
  const navigate = useNavigate();
  const reviewSubs = useMemo(
    () => submissions.filter((s) => s.status === 'done' && s.needsReviewCount > 0),
    [submissions],
  );

  if (totalNeedsReview > 0 && reviewSubs.length > 0) {
    const firstSub = reviewSubs[0];
    return (
      <div
        data-slot="batch-triage-callout"
        className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/75 px-4 py-3 shadow-[inset_3px_0_0_var(--brand)]"
      >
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
                <span className="font-mono-data text-[11px] text-[var(--verdict-wrong)]">
                  ({s.needsReviewCount})
                </span>
              </Link>
            ))}
            {reviewSubs.length > 4 && (
              <span className="text-[11px] text-[var(--ink-muted)]">
                等 {reviewSubs.length} 人
              </span>
            )}
          </div>
        </div>

        <Button
          size="sm"
          variant="brand"
          onClick={() => navigate(`/batches/${batchId}/submissions/${firstSub.id}?filter=review`)}
        >
          开始连续裁定
          <ArrowRight className="h-3.5 w-3.5" />
        </Button>
      </div>
    );
  }

  if (isOnlineAssignment && returnableCount > 0 && runningCount === 0 && onRequestBatchReturn) {
    return (
      <div
        data-slot="batch-triage-callout"
        className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/75 px-4 py-3 shadow-[inset_3px_0_0_var(--verdict-correct)]"
      >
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

        <Button size="sm" variant="primary" onClick={onRequestBatchReturn}>
          <Send className="h-3.5 w-3.5" />
          全班存疑已核清 · 一键发还学生 →
        </Button>
      </div>
    );
  }

  return null;
}

export function BatchDiagnosticOverview({
  batchId,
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
}) {
  const navigate = useNavigate();

  const plotModel = useMemo(() => {
    const doneSubs = submissions.filter((s) => s.status === 'done');
    const scored = doneSubs.filter(
      (s): s is Submission & { totalScore: number; maxScore: number } =>
        s.totalScore !== null && s.maxScore !== null && s.maxScore > 0,
    );
    if (scored.length === 0) {
      return null;
    }

    const refMax = Math.max(...scored.map((s) => s.maxScore), 1);
    const uniformMax = scored.every((s) => Math.abs(s.maxScore - refMax) < 0.01);

    const points = scored.map((s) => {
      const scaled = uniformMax ? s.totalScore : (s.totalScore / s.maxScore) * refMax;
      const pct = (s.totalScore / s.maxScore) * 100;
      return {
        sub: s,
        scaled,
        pct,
        needsReview: s.needsReviewCount > 0,
      };
    });

    const minScaled = Math.min(...points.map((p) => p.scaled));
    const axisMin =
      refMax >= 50 && minScaled >= refMax * 0.4
        ? Math.floor((refMax * 0.4) / 10) * 10
        : 0;
    const axisMax = refMax;
    const span = Math.max(1, axisMax - axisMin);
    const toPct = (val: number) => Math.min(98.2, Math.max(1.8, ((val - axisMin) / span) * 100));

    // 同分或紧邻分数向上堆叠，避免圆点互相遮挡
    const sorted = [...points].sort(
      (a, b) => b.scaled - a.scaled || Number(b.needsReview) - Number(a.needsReview),
    );
    const rowPositions: number[][] = [];
    const placedDots = sorted.map((p) => {
      const leftPct = toPct(p.scaled);
      let row = 0;
      while (
        row < 6 &&
        rowPositions[row] &&
        rowPositions[row].some((existing) => Math.abs(existing - leftPct) < 2.8)
      ) {
        row += 1;
      }
      rowPositions[row] = rowPositions[row] ?? [];
      rowPositions[row].push(leftPct);
      return {
        ...p,
        leftPct,
        row,
      };
    });

    const maxRow = placedDots.reduce((m, d) => Math.max(m, d.row), 0);
    const canvasHeight = Math.max(88, Math.min(136, (maxRow + 1) * 14 + 28));

    const sortedScores = points.map((p) => p.scaled).sort((a, b) => a - b);
    const mean = sortedScores.reduce((acc, v) => acc + v, 0) / sortedScores.length;
    const mid = Math.floor(sortedScores.length / 2);
    const median =
      sortedScores.length % 2 === 1
        ? sortedScores[mid]
        : (sortedScores[mid - 1] + sortedScores[mid]) / 2;
    const highest = sortedScores[sortedScores.length - 1];
    const passCount = points.filter((p) => p.pct >= 60).length;
    const passRate = Math.round((passCount / points.length) * 100);
    const excelCount = points.filter((p) => p.pct >= 90).length;
    const excelRate = Math.round((excelCount / points.length) * 100);
    const clearCount = doneSubs.filter((s) => s.needsReviewCount === 0).length;

    const guideValues = [0.6, 0.7, 0.8, 0.9]
      .map((ratio) => Math.round(refMax * ratio * 10) / 10)
      .filter((v) => v > axisMin && v < axisMax);

    const tickCount = refMax >= 50 ? Math.round((axisMax - axisMin) / 10) : Math.min(5, Math.max(2, Math.round(refMax)));
    const ticks: number[] = [];
    for (let i = 0; i <= tickCount; i += 1) {
      const val = Math.round((axisMin + ((axisMax - axisMin) * i) / tickCount) * 10) / 10;
      if (!ticks.includes(val)) ticks.push(val);
    }

    const bands = [
      { label: '待提升', count: points.filter((p) => p.pct < 60).length },
      { label: '及格', count: points.filter((p) => p.pct >= 60 && p.pct < 70).length },
      { label: '中等', count: points.filter((p) => p.pct >= 70 && p.pct < 80).length },
      { label: '良好', count: points.filter((p) => p.pct >= 80 && p.pct < 90).length },
      { label: '优秀', count: excelCount },
    ];

    return {
      refMax,
      placedDots,
      canvasHeight,
      mean,
      meanPct: toPct(mean),
      median,
      highest,
      passRate,
      excelRate,
      clearCount,
      doneCount: doneSubs.length,
      guidePcts: guideValues.map((v) => ({ value: v, leftPct: toPct(v) })),
      ticks: ticks.map((v) => ({ value: v, leftPct: toPct(v) })),
      bands,
    };
  }, [submissions]);

  const topMissed = useMemo(() => {
    const enriched = stats as readonly EnrichedBatchQuestionStat[];
    return [...enriched]
      .sort((a, b) => b.errorRate - a.errorRate || (b.wrongCount ?? 0) - (a.wrongCount ?? 0))
      .slice(0, 4);
  }, [stats]);

  if (!plotModel) return null;

  return (
    <section
      data-slot="batch-diagnostic-overview"
      className="overflow-hidden rounded-[6px] border border-[var(--border-default)] border-t-[var(--ink-primary)] bg-[var(--bg-surface)]"
    >
      <div className="grid grid-cols-1 divide-y divide-[var(--border-default)] lg:grid-cols-[1fr_340px] lg:divide-x lg:divide-y-0">
        {/* 左栏：分数分布点阵 + 核心统计行 */}
        <div data-slot="student-dot-plot" className="p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-[13px] font-semibold tracking-wide text-[var(--ink-primary)]">
              分数分布
            </h2>
            <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--ink-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <i className="inline-block h-2 w-2 rounded-full bg-[var(--ink-primary)]" />
                已核清
              </span>
              <span className="inline-flex items-center gap-1.5">
                <i className="inline-block h-2 w-2 rounded-full bg-[var(--brand)]" />
                有待裁定
              </span>
              <span>每颗圆点代表 1 名学生</span>
            </div>
          </div>

          <div className="mt-6">
            <div
              className="relative w-full"
              style={{ height: `${plotModel.canvasHeight}px` }}
            >
              {/* 参考辅助竖线 */}
              {plotModel.guidePcts.map((g) => (
                <div
                  key={g.value}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 w-px bg-[var(--border-default)]/65"
                  style={{ left: `${g.leftPct}%` }}
                />
              ))}

              {/* 平均分参考线 */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -top-1 bottom-0 w-px bg-[var(--brand)]/55"
                style={{ left: `${plotModel.meanPct}%` }}
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -top-5 -translate-x-1/2 whitespace-nowrap font-mono-data text-[10.5px] text-[var(--brand)]"
                style={{ left: `${plotModel.meanPct}%` }}
              >
                平均 {formatScore(Math.round(plotModel.mean * 10) / 10)}
              </div>

              {/* 学生圆点 */}
              {plotModel.placedDots.map((dot) => {
                const label = `${dot.sub.label}：${formatScore(dot.sub.totalScore)} / ${formatScore(dot.sub.maxScore)} 分${
                  dot.needsReview ? `（${dot.sub.needsReviewCount} 题待裁定）` : ''
                }`;
                return (
                  <button
                    key={dot.sub.id}
                    type="button"
                    data-slot="student-score-dot"
                    title={label}
                    aria-label={label}
                    onClick={() =>
                      navigate(
                        `/batches/${batchId}/submissions/${dot.sub.id}${
                          dot.needsReview ? '?filter=review' : ''
                        }`,
                      )
                    }
                    style={{
                      left: `${dot.leftPct}%`,
                      bottom: `${dot.row * 13 + 5}px`,
                    }}
                    className={cn(
                      'absolute h-2.5 w-2.5 -translate-x-1/2 rounded-full transition-transform duration-150 hover:scale-125 focus-visible:scale-125 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer',
                      dot.needsReview
                        ? 'bg-[var(--brand)] ring-2 ring-[var(--brand)]/25'
                        : 'bg-[var(--ink-primary)] hover:bg-[var(--brand)]',
                    )}
                  />
                );
              })}

              {/* 底部数轴基线 */}
              <div className="absolute inset-x-0 bottom-0 h-px bg-[var(--ink-primary)]" />
              {plotModel.ticks.map((t) => (
                <div
                  key={t.value}
                  aria-hidden="true"
                  className="pointer-events-none absolute bottom-0 h-1.5 w-px bg-[var(--ink-primary)]/50"
                  style={{ left: `${t.leftPct}%` }}
                />
              ))}
            </div>

            {/* 数轴刻度 */}
            <div className="relative mt-1.5 h-4 font-mono-data text-[10px] text-[var(--ink-muted)]">
              {plotModel.ticks.map((t, idx) => (
                <span
                  key={t.value}
                  style={{ left: `${t.leftPct}%` }}
                  className={cn(
                    'absolute',
                    idx === 0
                      ? 'translate-x-0'
                      : idx === plotModel.ticks.length - 1
                        ? '-translate-x-full'
                        : '-translate-x-1/2',
                  )}
                >
                  {formatScore(t.value)}
                </span>
              ))}
            </div>

            {/* 分段人数条 */}
            <div className="mt-2.5 grid grid-cols-5 gap-2 border-t border-[var(--border-default)]/60 pt-2.5 text-center text-[11px] text-[var(--ink-muted)]">
              {plotModel.bands.map((b) => (
                <div key={b.label}>
                  <span>{b.label}</span>
                  <span className="ml-1 font-mono-data font-medium text-[var(--ink-primary)]">
                    {b.count}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* 核心统计行（取代旧版大色块 KPI 卡片） */}
          <div className="mt-4 flex flex-wrap items-end justify-between gap-4 border-t border-[var(--border-default)] pt-3.5">
            <div className="flex flex-wrap items-baseline gap-x-7 gap-y-2">
              <div>
                <div className="text-[11px] tracking-wider text-[var(--ink-muted)]">平均分</div>
                <div className="font-mono-data text-[19px] font-medium leading-tight text-[var(--ink-primary)]">
                  {formatScore(Math.round(plotModel.mean * 10) / 10)}
                </div>
              </div>
              <div>
                <div className="text-[11px] tracking-wider text-[var(--ink-muted)]">中位数</div>
                <div className="font-mono-data text-[19px] font-medium leading-tight text-[var(--ink-primary)]">
                  {formatScore(Math.round(plotModel.median * 10) / 10)}
                </div>
              </div>
              <div>
                <div className="text-[11px] tracking-wider text-[var(--ink-muted)]">最高 / 满分</div>
                <div className="font-mono-data text-[19px] font-medium leading-tight text-[var(--ink-primary)]">
                  {formatScore(plotModel.highest)}
                  <small className="ml-1 text-xs font-normal text-[var(--ink-muted)]">
                    / {formatScore(plotModel.refMax)}
                  </small>
                </div>
              </div>
              <div>
                <div className="text-[11px] tracking-wider text-[var(--ink-muted)]">及格率</div>
                <div className="font-mono-data text-[19px] font-medium leading-tight text-[var(--ink-primary)]">
                  {plotModel.passRate}
                  <small className="ml-0.5 text-xs font-normal text-[var(--ink-muted)]">%</small>
                </div>
              </div>
              <div>
                <div className="text-[11px] tracking-wider text-[var(--ink-muted)]">已核进度</div>
                <div className="font-mono-data text-[19px] font-medium leading-tight text-[var(--ink-primary)]">
                  {plotModel.clearCount}
                  <small className="ml-1 text-xs font-normal text-[var(--ink-muted)]">
                    / {plotModel.doneCount} 份
                  </small>
                </div>
              </div>
            </div>

            {hasClassId && !isOnlineAssignment && (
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
            )}
          </div>
        </div>

        {/* 右栏：最该讲的高频错题 */}
        <div data-slot="top-missed-questions" className="flex flex-col justify-between p-5">
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-[13px] font-semibold tracking-wide text-[var(--ink-primary)]">
                最该讲的高频错题
              </h2>
              <button
                type="button"
                disabled={stats.length === 0}
                onClick={() => onOpenLecture(null)}
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--brand)] hover:underline disabled:opacity-40 cursor-pointer"
              >
                <Presentation className="h-3.5 w-3.5" />
                课堂讲评
              </button>
            </div>

            {topMissed.length === 0 ? (
              <p className="py-10 text-center text-xs text-[var(--ink-muted)]">
                正在汇总逐题失分情况…
              </p>
            ) : (
              <div className="mt-3 divide-y divide-[var(--border-default)]/70">
                {topMissed.map((row) => {
                  const rowKey = row.paperQuestionId ?? row.questionNo;
                  const topTag = (
                    Object.entries(row.errorTagCounts ?? {}) as Array<[ErrorTag, number]>
                  )
                    .filter(([tag, cnt]) => Boolean(ERROR_TAG_META[tag]) && cnt > 0)
                    .sort((a, b) => b[1] - a[1])[0];
                  const lossPct = Math.min(100, Math.max(0, Math.round(row.errorRate * 100)));

                  return (
                    <div
                      key={rowKey}
                      onClick={() => onOpenLecture(rowKey)}
                      className="group block w-full py-2.5 text-left first:pt-1 last:pb-0 cursor-pointer"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <div className="min-w-0 flex-1 truncate text-xs text-[var(--ink-primary)] transition-colors group-hover:text-[var(--brand)]">
                          <button
                            type="button"
                            aria-label={`讲评第 ${row.questionNo} 题`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenLecture(rowKey);
                            }}
                            className="mr-1.5 font-mono-data font-semibold text-[var(--ink-secondary)] group-hover:text-[var(--brand)] focus-visible:outline-none focus-visible:underline cursor-pointer"
                          >
                            #{row.questionNo}
                          </button>
                          {row.stemLatex ? (
                            <span className="text-[var(--ink-primary)] group-hover:text-[var(--brand)]">
                              <MathText text={row.stemLatex} />
                            </span>
                          ) : (
                            <span>点击打开讲评对照</span>
                          )}
                        </div>
                        <span className="shrink-0 font-mono-data text-xs font-medium text-[var(--ink-primary)]">
                          失分 {formatPercent(row.errorRate)}
                        </span>
                      </div>

                      <div className="my-1.5 h-[2px] w-full bg-[var(--border-default)]/75">
                        <div
                          className="h-full bg-[var(--brand)] transition-[width] duration-300"
                          style={{ width: `${lossPct}%` }}
                        />
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--ink-muted)]">
                        <span>
                          均分 {formatScore(row.averageScore)}
                          {row.maxScore != null ? ` / ${formatScore(row.maxScore)}` : ''}
                        </span>
                        {topTag ? (
                          <span>
                            高频错因：{ERROR_TAG_META[topTag[0]].label}（{topTag[1]} 人）
                          </span>
                        ) : (
                          <span>失分 {row.wrongCount ?? Math.round(row.errorRate * row.count)} 人</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

export function StudentQuestionMatrix({
  batchId,
  submissions,
  stats,
}: {
  batchId: string;
  submissions: readonly Submission[];
  stats: readonly BatchQuestionStat[];
}) {
  const doneSubmissions = useMemo(
    () =>
      [...submissions]
        .filter((s) => s.status === 'done')
        .sort(
          (a, b) =>
            Number(b.needsReviewCount > 0) - Number(a.needsReviewCount > 0) ||
            (a.totalScore ?? 0) - (b.totalScore ?? 0),
        ),
    [submissions],
  );

  const sampleLookup = useMemo(() => {
    const map = new Map<string, NonNullable<BatchQuestionStat['samples']>[number]>();
    for (const q of stats) {
      const qKey = q.paperQuestionId ?? q.questionNo;
      for (const sp of q.samples ?? []) {
        map.set(`${sp.submissionId}::${qKey}`, sp);
      }
    }
    return map;
  }, [stats]);

  if (doneSubmissions.length === 0 || stats.length === 0) {
    return (
      <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-5 py-12 text-center text-xs text-[var(--ink-muted)]">
        等待至少 1 份答卷完成批改后，自动生成全班「学生 × 题目」失分热力矩阵。
      </div>
    );
  }

  return (
    <section
      data-slot="student-question-matrix"
      className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] px-5 py-3">
        <div>
          <h3 className="text-[13px] font-semibold text-[var(--ink-primary)]">全班作答矩阵</h3>
          <p className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
            一行一名学生，一格一题；颜色越深失分越多，点击任意格子直接跳进该生该题卷面
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--ink-muted)]">
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block h-2.5 w-2.5 bg-[#E9EDF3]" />
            全对
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block h-2.5 w-2.5 bg-[#C4CDD9]" />
            小幅扣分
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block h-2.5 w-2.5 bg-[#7A8699]" />
            部分失分
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block h-2.5 w-2.5 bg-[#262D38]" />
            整题错
          </span>
          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--brand-ink)]">
            <i className="inline-block h-2.5 w-2.5 bg-[var(--brand)]" />
            待你裁定
          </span>
        </div>
      </div>

      <div className="overflow-x-auto p-4">
        <table
          aria-label="全班作答矩阵"
          className="border-collapse border-l border-t border-[var(--border-default)] text-xs"
        >
          <thead>
            <tr>
              <th className="sticky left-0 z-10 min-w-[96px] border-b border-r border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-left text-[11px] font-medium text-[var(--ink-muted)]">
                学生
              </th>
              <th className="min-w-[54px] border-b border-r border-[var(--border-default)] bg-[var(--bg-subtle)]/60 px-2 py-1.5 text-right font-mono-data text-[10.5px] font-medium text-[var(--ink-muted)]">
                总分
              </th>
              {stats.map((q) => {
                const qKey = q.paperQuestionId ?? q.questionNo;
                return (
                  <th
                    key={qKey}
                    title={`第 ${q.questionNo} 题（失分率 ${formatPercent(q.errorRate)}）`}
                    className="h-7 min-w-[28px] border-b border-r border-[var(--border-default)] bg-[var(--bg-subtle)]/40 px-1 text-center font-mono-data text-[10px] font-normal text-[var(--ink-secondary)]"
                  >
                    {q.questionNo}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {doneSubmissions.map((sub) => (
              <tr key={sub.id} className="group">
                <td className="sticky left-0 z-10 max-w-[140px] truncate border-b border-r border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1 text-xs group-hover:bg-[var(--bg-subtle)]">
                  <Link
                    to={`/batches/${batchId}/submissions/${sub.id}`}
                    className={cn(
                      'hover:text-[var(--brand)] hover:underline',
                      sub.needsReviewCount > 0
                        ? 'font-semibold text-[var(--brand-ink)]'
                        : 'text-[var(--ink-primary)]',
                    )}
                  >
                    {sub.label}
                  </Link>
                </td>
                <td className="border-b border-r border-[var(--border-default)] px-2 py-1 text-right font-mono-data text-[11px] tabular-nums text-[var(--ink-secondary)]">
                  {sub.totalScore !== null ? formatScore(sub.totalScore) : '—'}
                </td>
                {stats.map((q) => {
                  const qKey = q.paperQuestionId ?? q.questionNo;
                  const sample = sampleLookup.get(`${sub.id}::${qKey}`);
                  if (!sample) {
                    return (
                      <td
                        key={qKey}
                        className="h-7 w-7 border-b border-r border-white bg-[var(--bg-subtle)]/40 text-center font-mono-data text-[10px] text-[var(--ink-muted)]"
                      >
                        ·
                      </td>
                    );
                  }

                  const isAsk = sample.status === 'needs_review' || sample.verdict === 'review';
                  const ratio =
                    sample.maxScore > 0 && sample.score !== null
                      ? sample.score / sample.maxScore
                      : 0;
                  const cellTone = isAsk
                    ? 'bg-[var(--brand)] text-white hover:brightness-110'
                    : ratio >= 0.999 || sample.verdict === 'correct'
                      ? 'bg-[#E9EDF3] text-[var(--ink-secondary)] hover:brightness-95'
                      : ratio >= 0.6
                        ? 'bg-[#C4CDD9] text-[var(--ink-primary)] hover:brightness-95'
                        : ratio > 0
                          ? 'bg-[#7A8699] text-white hover:brightness-95'
                          : 'bg-[#262D38] text-white hover:brightness-110';

                  const query = new URLSearchParams();
                  if (sample.resultId) query.set('resultId', sample.resultId);
                  const sampleWithPage = sample as { page?: number };
                  if (sampleWithPage.page && sampleWithPage.page >= 1) {
                    query.set('page', String(sampleWithPage.page));
                  }
                  const targetHref = `/batches/${batchId}/submissions/${sub.id}${
                    query.toString() ? `?${query.toString()}` : ''
                  }`;
                  const cellTitle = `${sub.label} · 第 ${q.questionNo} 题：${
                    isAsk
                      ? '待裁定'
                      : `${formatScore(sample.score)} / ${formatScore(sample.maxScore)} 分`
                  }`;

                  return (
                    <td key={qKey} className="h-7 w-7 border-b border-r border-white p-0">
                      <Link
                        to={targetHref}
                        title={cellTitle}
                        aria-label={cellTitle}
                        data-slot="matrix-cell"
                        className={cn(
                          'flex h-7 w-7 items-center justify-center font-mono-data text-[10px] transition-all focus-visible:z-20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                          cellTone,
                        )}
                      >
                        {isAsk ? '?' : ''}
                      </Link>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export { buttonVariants };
