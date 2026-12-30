import { useMemo, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Submission } from '@hongbi/schema';
import { formatPercent, formatScore } from '@/lib/format';
import { cn } from '@/components/ui/utils';
import { scoreDistribution } from './scoreDistribution';

export function ScorePlot({ batchId, doneSubs, mastery, publishControls }: {
  batchId: string;
  doneSubs: readonly Submission[];
  mastery: ReadonlyMap<string, number>;
  publishControls: ReactNode;
}) {
  const navigate = useNavigate();
  const clearCount = useMemo(
    () => doneSubs.filter((s) => s.needsReviewCount === 0).length,
    [doneSubs],
  );
  const plotModel = useMemo(() => scoreDistribution(doneSubs, clearCount, mastery), [doneSubs, clearCount, mastery]);
  return (
    <div data-slot="student-dot-plot" className="flex flex-col justify-between p-5">
      {plotModel ? (
        <>
          <div>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-[14px] font-semibold tracking-wide text-[var(--ink-primary)]">
                {plotModel.byMastery ? '掌握率分布（仅已定案题）' : '分数分布'}
              </h2>
              <div className="flex flex-wrap items-center gap-3 text-[12px] text-[var(--ink-muted)]">
                <span className="inline-flex items-center gap-1.5">
                  <i className="inline-block h-2.5 w-2.5 rounded-[4px] bg-[var(--ink-primary)]" />
                  已核清
                </span>
                <span className="inline-flex items-center gap-1.5 font-medium text-[var(--verdict-wrong)]">
                  <i className="inline-block h-2.5 w-2.5 rounded-[4px] bg-[var(--verdict-wrong)] ring-2 ring-[var(--verdict-wrong-border)]" />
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
                  className="pointer-events-none absolute -top-5 -translate-x-1/2 whitespace-nowrap font-mono-data text-[12px] font-medium text-[var(--brand)]"
                  style={{ left: `${plotModel.meanLabelPct}%` }}
                >
                  平均 {formatScore(Math.round(plotModel.mean * 100) / 100)}{plotModel.byMastery && '%'}
                </div>

                {/* 学生圆点 */}
                {plotModel.placedDots.map((dot) => {
                  const rate = mastery.get(dot.sub.id);
                  const score = plotModel.byMastery ? '' : formatScore(dot.sub.totalScore) + ' / ' + formatScore(dot.sub.maxScore) + ' 分';
                  const label = dot.sub.label + '：' + score + (rate == null ? '' : ' 掌握率 ' + formatPercent(rate)) +
                    (dot.needsReview ? '（' + dot.sub.needsReviewCount + ' 题待裁定）' : '');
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
                        "absolute h-2.5 w-2.5 -translate-x-1/2 rounded-[4px] transition-transform duration-150 hover:z-20 hover:scale-125 focus-visible:z-20 focus-visible:scale-125 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-surface)] after:content-[''] after:absolute after:-inset-2 max-sm:after:-inset-3.5 cursor-pointer",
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
              <div className="relative mt-1.5 h-4 font-mono-data text-[12px] text-[var(--ink-muted)]">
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
                    {formatScore(t.value)}{plotModel.byMastery && '%'}
                  </span>
                ))}
              </div>

              {/* 分段人数条 */}
              <div className="mt-2.5 grid grid-cols-5 gap-2 border-t border-[var(--border-default)]/60 pt-2.5 text-center text-[12px] text-[var(--ink-muted)]">
                {plotModel.bands.map((b) => (
                  <div key={b.label}>
                    <span>{b.label}</span>
                    <span className="ml-1 font-mono-data font-semibold text-[var(--ink-primary)]">
                      {b.count}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* 二级数字主锚点统计行 */}
          <div className="mt-4 flex flex-wrap items-end justify-between gap-4 border-t border-[var(--border-default)] pt-3.5">
            <div className="flex flex-wrap items-baseline gap-x-7 gap-y-2">
              <div>
                <div className="text-[12px] text-[var(--ink-muted)]">{plotModel.byMastery ? '平均掌握率' : '平均分'}</div>
                <div className="font-mono-data text-[20px] sm:text-[22px] font-bold leading-tight tabular-nums text-[var(--ink-primary)]">
                  {formatScore(Math.round(plotModel.mean * 100) / 100)}{plotModel.byMastery && '%'}
                </div>
              </div>
              <div>
                <div className="text-[12px] text-[var(--ink-muted)]">中位数</div>
                <div className="font-mono-data text-[20px] sm:text-[22px] font-bold leading-tight tabular-nums text-[var(--ink-primary)]">
                  {formatScore(Math.round(plotModel.median * 100) / 100)}{plotModel.byMastery && '%'}
                </div>
              </div>
              <div>
                <div className="text-[12px] text-[var(--ink-muted)]">{plotModel.byMastery ? '最高掌握率' : '最高 / 满分'}</div>
                <div className="font-mono-data text-[20px] sm:text-[22px] font-bold leading-tight tabular-nums text-[var(--ink-primary)]">
                  {formatScore(Math.round(plotModel.highest * 100) / 100)}
                  <small className="ml-1 text-[13px] font-normal text-[var(--ink-muted)]">
                    {plotModel.byMastery ? '%' : '/ ' + formatScore(plotModel.refMax)}
                  </small>
                </div>
              </div>
              <div>
                <div className="text-[12px] text-[var(--ink-muted)]">{plotModel.byMastery ? '掌握率 ≥ 60% 占比' : '及格率'}</div>
                <div className="font-mono-data text-[20px] sm:text-[22px] font-bold leading-tight tabular-nums text-[var(--ink-primary)]">
                  {plotModel.passRate}
                  <small className="ml-0.5 text-[13px] font-normal text-[var(--ink-muted)]">%</small>
                </div>
              </div>
              <div>
                <div className="text-[12px] text-[var(--ink-muted)]">已核进度</div>
                <div className="font-mono-data text-[20px] sm:text-[22px] font-bold leading-tight tabular-nums text-[var(--ink-primary)]">
                  {plotModel.clearCount}
                  <small className="ml-1 text-[13px] font-normal text-[var(--ink-muted)]">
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
            <h2 className="text-[14px] font-semibold tracking-wide text-[var(--ink-primary)]">
              批改概览
            </h2>
            <p className="mt-2 text-[13px] text-[var(--ink-muted)]">
              已完成 {doneSubs.length} 份答卷（本批题目未计分或暂未生成有效满分分布）。
            </p>
          </div>
          <div className="mt-4 flex flex-wrap items-end justify-between gap-4 border-t border-[var(--border-default)] pt-3.5">
            <div className="flex flex-wrap items-baseline gap-x-7 gap-y-2">
              <div>
                <div className="text-[12px] text-[var(--ink-muted)]">已完成</div>
                <div className="font-mono-data text-[22px] font-bold leading-tight tabular-nums text-[var(--ink-primary)]">
                  {doneSubs.length}
                  <small className="ml-1 text-[13px] font-normal text-[var(--ink-muted)]">份</small>
                </div>
              </div>
              <div>
                <div className="text-[12px] text-[var(--ink-muted)]">已核进度</div>
                <div className="font-mono-data text-[22px] font-bold leading-tight tabular-nums text-[var(--ink-primary)]">
                  {clearCount}
                  <small className="ml-1 text-[13px] font-normal text-[var(--ink-muted)]">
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
  );
}
