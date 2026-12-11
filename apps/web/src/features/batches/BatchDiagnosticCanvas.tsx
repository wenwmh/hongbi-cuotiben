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
            className="max-sm:min-h-[40px]"
            onClick={() => navigate(`/batches/${batchId}/submissions/${firstSub.id}?filter=review`)}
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

  const doneSubs = useMemo(
    () => submissions.filter((s) => s.status === 'done'),
    [submissions],
  );
  const clearCount = useMemo(
    () => doneSubs.filter((s) => s.needsReviewCount === 0).length,
    [doneSubs],
  );

  const plotModel = useMemo(() => {
    const scored = doneSubs.filter(
      (s): s is Submission & { totalScore: number; maxScore: number } =>
        s.totalScore !== null && s.maxScore !== null && s.maxScore > 0,
    );
    if (scored.length === 0) {
      return null;
    }

    const refMax = Math.max(...scored.map((s) => s.maxScore));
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
    const rawSpan = Math.max(0.01, axisMax - axisMin);
    const toPct = (val: number) => Math.min(98.2, Math.max(1.8, ((val - axisMin) / rawSpan) * 100));

    // 同分或紧邻分数向上堆叠（取消 row=6 硬截断重叠；超过 12 层自动微距横向错位，且待裁定点置于 z-10 顶层）
    const MAX_STACK_ROWS = 12;
    const sorted = [...points].sort(
      (a, b) => b.scaled - a.scaled || Number(a.needsReview) - Number(b.needsReview),
    );
    const rowPositions: number[][] = [];
    const placedDots = sorted.map((p) => {
      const baseLeftPct = toPct(p.scaled);
      let row = 0;
      while (
        rowPositions[row] &&
        rowPositions[row].some((existing) => Math.abs(existing - baseLeftPct) < 2.8)
      ) {
        row += 1;
      }
      rowPositions[row] = rowPositions[row] ?? [];
      rowPositions[row].push(baseLeftPct);

      const visualRow = row < MAX_STACK_ROWS ? row : 6 + ((row - MAX_STACK_ROWS) % 6);
      const staggerOffsetPct =
        row < MAX_STACK_ROWS ? 0 : (((Math.floor((row - MAX_STACK_ROWS) / 6) % 2 === 0 ? 1 : -1) * (1 + ((row - MAX_STACK_ROWS) % 2))) * 0.85);
      const leftPct = Math.min(98.8, Math.max(1.2, baseLeftPct + staggerOffsetPct));

      return {
        ...p,
        leftPct,
        row: visualRow,
      };
    });

    const maxRow = placedDots.reduce((m, d) => Math.max(m, d.row), 0);
    const canvasHeight = Math.max(88, Math.min(200, (maxRow + 1) * 13 + 26));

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

    const guideValues = [0.6, 0.7, 0.8, 0.9]
      .map((ratio) => Math.round(refMax * ratio * 100) / 100)
      .filter((v) => v > axisMin && v < axisMax);

    let ticks: number[] = [];
    if (rawSpan >= 20) {
      const candidateSteps = [5, 10, 20, 50, 100, 200];
      for (const step of candidateSteps) {
        const candidate: number[] = [];
        for (let v = axisMin; v < axisMax - 0.001; v += step) {
          candidate.push(Math.round(v * 100) / 100);
        }
        if (candidate.length > 0 && axisMax - candidate[candidate.length - 1] < step * 0.45) {
          candidate[candidate.length - 1] = Math.round(axisMax * 100) / 100;
        } else {
          candidate.push(Math.round(axisMax * 100) / 100);
        }
        if (candidate.length <= 10) {
          ticks = candidate;
          break;
        }
      }
      if (ticks.length === 0) {
        ticks = [axisMin, Math.round(((axisMin + axisMax) / 2) * 10) / 10, axisMax];
      }
    } else {
      const tickIntervals =
        refMax < 2 ? 2 : Math.min(5, Math.max(2, Math.round(rawSpan)));
      for (let i = 0; i <= tickIntervals; i += 1) {
        const val = Math.round((axisMin + (rawSpan * i) / tickIntervals) * 100) / 100;
        if (!ticks.includes(val)) ticks.push(val);
      }
    }

    const bands = [
      { label: '待提升', count: points.filter((p) => p.pct < 60).length },
      { label: '及格', count: points.filter((p) => p.pct >= 60 && p.pct < 70).length },
      { label: '中等', count: points.filter((p) => p.pct >= 70 && p.pct < 80).length },
      { label: '良好', count: points.filter((p) => p.pct >= 80 && p.pct < 90).length },
      { label: '优秀', count: excelCount },
    ];

    const meanPct = toPct(mean);
    const meanLabelPct = Math.min(92, Math.max(8, meanPct));

    return {
      refMax,
      placedDots,
      canvasHeight,
      mean,
      meanPct,
      meanLabelPct,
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
  }, [doneSubs, clearCount]);

  const topMissed = useMemo(() => {
    const enriched = stats as readonly EnrichedBatchQuestionStat[];
    return [...enriched]
      .sort((a, b) => b.errorRate - a.errorRate || (b.wrongCount ?? 0) - (a.wrongCount ?? 0))
      .slice(0, 4);
  }, [stats]);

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

  return (
    <section
      data-slot="batch-diagnostic-overview"
      className="overflow-hidden rounded-[6px] border border-[var(--border-default)] border-t-[var(--ink-primary)] bg-[var(--bg-surface)]"
    >
      <div className="grid grid-cols-1 divide-y divide-[var(--border-default)] lg:grid-cols-[1fr_340px] lg:divide-x lg:divide-y-0">
        {/* 左栏：分数分布点阵 + 核心统计行（无有效正满分时降级渲染精简统计头与发布操作栏） */}
        <div data-slot="student-dot-plot" className="flex flex-col justify-between p-5">
          {plotModel ? (
            <>
              <div>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-[13px] font-semibold tracking-wide text-[var(--ink-primary)]">
                    分数分布
                  </h2>
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--ink-muted)]">
                    <span className="inline-flex items-center gap-1.5">
                      <i className="inline-block h-2.5 w-2.5 rounded-full bg-[var(--ink-primary)]" />
                      已核清
                    </span>
                    <span className="inline-flex items-center gap-1.5 font-medium text-[var(--verdict-wrong)]">
                      <i className="inline-block h-2.5 w-2.5 rounded-full bg-[var(--verdict-wrong)] ring-2 ring-[var(--verdict-wrong-border)]" />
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
                      style={{ left: `${plotModel.meanLabelPct}%` }}
                    >
                      平均 {formatScore(Math.round(plotModel.mean * 100) / 100)}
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
                            "absolute h-2.5 w-2.5 -translate-x-1/2 rounded-full transition-transform duration-150 hover:z-20 hover:scale-125 focus-visible:z-20 focus-visible:scale-125 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-surface)] after:content-[''] after:absolute after:-inset-2 max-sm:after:-inset-3.5 cursor-pointer",
                            dot.needsReview
                              ? 'z-10 bg-[var(--verdict-wrong)] ring-2 ring-[var(--verdict-wrong-border)]'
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
              </div>

              {/* 核心统计行（取代旧版大色块 KPI 卡片） */}
              <div className="mt-4 flex flex-wrap items-end justify-between gap-4 border-t border-[var(--border-default)] pt-3.5">
                <div className="flex flex-wrap items-baseline gap-x-7 gap-y-2">
                  <div>
                    <div className="text-[11px] tracking-wider text-[var(--ink-muted)]">平均分</div>
                    <div className="font-mono-data text-[19px] font-medium leading-tight text-[var(--ink-primary)]">
                      {formatScore(Math.round(plotModel.mean * 100) / 100)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] tracking-wider text-[var(--ink-muted)]">中位数</div>
                    <div className="font-mono-data text-[19px] font-medium leading-tight text-[var(--ink-primary)]">
                      {formatScore(Math.round(plotModel.median * 100) / 100)}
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

                {publishControls}
              </div>
            </>
          ) : (
            <>
              <div>
                <h2 className="text-[13px] font-semibold tracking-wide text-[var(--ink-primary)]">
                  批改概览
                </h2>
                <p className="mt-2 text-xs text-[var(--ink-muted)]">
                  已完成 {doneSubs.length} 份答卷（本批题目未计分或暂未生成有效满分分布）。
                </p>
              </div>
              <div className="mt-4 flex flex-wrap items-end justify-between gap-4 border-t border-[var(--border-default)] pt-3.5">
                <div className="flex flex-wrap items-baseline gap-x-7 gap-y-2">
                  <div>
                    <div className="text-[11px] tracking-wider text-[var(--ink-muted)]">已完成</div>
                    <div className="font-mono-data text-[19px] font-medium leading-tight text-[var(--ink-primary)]">
                      {doneSubs.length}
                      <small className="ml-1 text-xs font-normal text-[var(--ink-muted)]">份</small>
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] tracking-wider text-[var(--ink-muted)]">已核进度</div>
                    <div className="font-mono-data text-[19px] font-medium leading-tight text-[var(--ink-primary)]">
                      {clearCount}
                      <small className="ml-1 text-xs font-normal text-[var(--ink-muted)]">
                        / {doneSubs.length} 份
                      </small>
                    </div>
                  </div>
                </div>

                {publishControls}
              </div>
            </>
          )}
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
                    <button
                      key={rowKey}
                      type="button"
                      aria-label={`讲评第 ${row.questionNo} 题（失分 ${formatPercent(row.errorRate)}，均分 ${formatScore(row.averageScore)} / ${formatScore(row.maxScore)}）`}
                      onClick={() => onOpenLecture(rowKey)}
                      className="group block w-full rounded-[3px] py-2.5 text-left first:pt-1 last:pb-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-surface)] cursor-pointer"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <div className="min-w-0 flex-1 truncate text-xs text-[var(--ink-primary)] transition-colors group-hover:text-[var(--brand)]">
                          <span className="mr-1.5 font-mono-data font-semibold text-[var(--ink-secondary)] group-hover:text-[var(--brand)]">
                            #{row.questionNo}
                          </span>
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
                    </button>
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
            <i className="inline-block h-3 w-3 rounded-[2px] bg-[#E9EDF3]" />
            全对
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block h-3 w-3 rounded-[2px] bg-[#C4CDD9]" />
            小幅扣分
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block h-3 w-3 rounded-[2px] bg-[#637083]" />
            部分失分
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block h-3 w-3 rounded-[2px] bg-[#262D38]" />
            整题错
          </span>
          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--brand-ink)]">
            <i className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-[2px] bg-[var(--brand)] font-mono-data text-[9px] font-semibold not-italic leading-none text-white">
              ?
            </i>
            待你裁定
          </span>
        </div>
      </div>

      <div className="overflow-x-auto p-4">
        <table
          aria-label="全班作答矩阵"
          className="border-separate border-spacing-0 border-l border-t border-[var(--border-default)] text-xs"
        >
          <thead>
            <tr>
              <th
                scope="col"
                className="sticky left-0 z-10 h-[28px] min-w-[96px] border-b border-r border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1 text-left text-[11px] font-medium text-[var(--ink-muted)]"
              >
                学生
              </th>
              <th
                scope="col"
                className="h-[28px] min-w-[54px] border-b border-r border-[var(--border-default)] bg-[var(--bg-subtle)]/60 px-2 py-1 text-right font-mono-data text-[10.5px] font-medium text-[var(--ink-muted)]"
              >
                总分
              </th>
              {stats.map((q) => {
                const qKey = q.paperQuestionId ?? q.questionNo;
                return (
                  <th
                    key={qKey}
                    scope="col"
                    title={`第 ${q.questionNo} 题（失分率 ${formatPercent(q.errorRate)}）`}
                    className="h-[28px] w-[28px] min-w-[28px] max-sm:w-[40px] max-sm:min-w-[40px] border-b border-r border-[var(--border-default)] bg-[var(--bg-subtle)]/40 px-1 text-center font-mono-data text-[10px] font-normal text-[var(--ink-secondary)]"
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
                <th
                  scope="row"
                  className="sticky left-0 z-10 h-[28px] max-sm:h-[40px] max-w-[140px] truncate border-b border-r border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-0 text-left text-xs font-normal align-middle group-hover:bg-[var(--bg-subtle)]"
                >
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
                </th>
                <td className="h-[28px] max-sm:h-[40px] border-b border-r border-[var(--border-default)] px-2 py-0 text-right align-middle font-mono-data text-[11px] tabular-nums text-[var(--ink-secondary)]">
                  {sub.totalScore !== null ? formatScore(sub.totalScore) : '—'}
                </td>
                {stats.map((q) => {
                  const qKey = q.paperQuestionId ?? q.questionNo;
                  const sample = sampleLookup.get(`${sub.id}::${qKey}`);
                  if (!sample) {
                    return (
                      <td
                        key={qKey}
                        className="h-[28px] w-[28px] max-sm:h-[40px] max-sm:w-[40px] border-b border-r border-[var(--border-default)]/60 bg-[var(--bg-subtle)]/40 p-0 text-center align-middle font-mono-data text-[10px] text-[var(--ink-muted)]"
                      >
                        ·
                      </td>
                    );
                  }

                  const isRegrading = sample.status === 'regrading';
                  const isAsk =
                    !isRegrading && (sample.status === 'needs_review' || sample.verdict === 'review');
                  const ratio =
                    sample.maxScore > 0 && sample.score !== null
                      ? sample.score / sample.maxScore
                      : 0;
                  const cellTone = isRegrading
                    ? 'bg-[var(--verdict-info-tint)] text-[var(--verdict-info)] hover:brightness-95'
                    : isAsk
                      ? 'bg-[var(--brand)] text-white hover:brightness-110'
                      : ratio >= 0.999 || sample.verdict === 'correct'
                        ? 'bg-[#E9EDF3] text-[var(--ink-secondary)] hover:brightness-95'
                        : ratio >= 0.6
                          ? 'bg-[#C4CDD9] text-[var(--ink-primary)] hover:brightness-95'
                          : ratio > 0
                            ? 'bg-[#637083] text-white hover:brightness-95'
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
                    isRegrading
                      ? '重批中'
                      : isAsk
                        ? '待裁定'
                        : `${formatScore(sample.score)} / ${formatScore(sample.maxScore)} 分`
                  }`;

                  return (
                    <td
                      key={qKey}
                      className="h-[28px] w-[28px] max-sm:h-[40px] max-sm:w-[40px] border-b border-r border-white p-0 align-middle"
                    >
                      <Link
                        to={targetHref}
                        title={cellTitle}
                        aria-label={cellTitle}
                        data-slot="matrix-cell"
                        className={cn(
                          'flex h-[28px] w-[28px] max-sm:h-[40px] max-sm:w-[40px] items-center justify-center font-mono-data text-[10px] transition-all focus-visible:z-20 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--brand)]',
                          cellTone,
                        )}
                      >
                        {isRegrading ? '…' : isAsk ? '?' : ''}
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
