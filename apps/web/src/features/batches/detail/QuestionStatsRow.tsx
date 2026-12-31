import { Link } from 'react-router-dom';
import { ChevronRight, Scale, Presentation } from 'lucide-react';
import type { ErrorTag } from '@hongbi/schema';
import {
  ERROR_TAG_META, formatPercent, formatQuestionHeading, formatScore, sanitizeGradingDisplayText,
  VERDICT_META,
} from '@/lib/format';
import { MathText } from '@/components/MathText';
import { Badge, Button } from '@/components/ui/primitives';
import {
  CompositePartBreakdownStrip, OptionDistributionStrip, computeOptionDistribution,
  computePartBreakdown,
} from '../BatchDiagnosticCanvas';
import type { BatchRemediation } from '../../desk/useBatchRemediation';
import type { useCalibration } from './useCalibration';
import type { useBatchLecture } from './useBatchLecture';
import type { LoadedBatch } from './useBatchDetail';

export function QuestionStatsRow({ detail, calibration, lecture, row }: {
  detail: LoadedBatch;
  calibration: ReturnType<typeof useCalibration>;
  lecture: ReturnType<typeof useBatchLecture>;
  row: BatchRemediation['ranked'][number];
}) {
  const { batch } = detail;
  const { openCalibrateModal } = calibration;
  const { expandedStatKey, setExpandedStatKey, setLectureOpen, setLectureInitialKey } = lecture;
  const rowKey = row.key;
  const rowHeading = formatQuestionHeading(row.questionNo);
  const expanded = expandedStatKey === rowKey;
  const sortedErrorTags = (
    Object.entries(row.errorTagCounts ?? {}) as Array<[ErrorTag, number]>
  )
    .filter(([tag, cnt]) => Boolean(ERROR_TAG_META[tag]) && typeof cnt === 'number' && cnt > 0)
    .sort((a, b) => b[1] - a[1]);

  const sortedStepStats = [...(row.stepStats ?? [])].sort(
    (a, b) => b.lossRate - a.lossRate,
  );
  const optionDistribution = computeOptionDistribution(row);
  const partBreakdown = computePartBreakdown(row);
  return (
    <>
      <tr className="transition-colors hover:bg-[var(--bg-subtle)]/70">
        <td className="whitespace-nowrap px-3 py-2.5 font-mono-data font-semibold sm:px-4">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpandedStatKey(expanded ? null : rowKey)}
            className="inline-flex max-sm:min-h-[40px] items-center gap-1.5 text-left hover:text-[var(--brand)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/75 rounded cursor-pointer"
          >
            <ChevronRight
              className={`h-3.5 w-3.5 transition-transform duration-150 ${
                expanded ? 'rotate-90 text-[var(--brand)]' : 'text-[var(--ink-muted)]'
              }`}
            />
            {rowHeading}
          </button>
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 sm:px-4">
          {row.paperQuestionId ? (
            <Badge tone="info">题库原题</Badge>
          ) : (
            <Badge tone="neutral">答卷直批</Badge>
          )}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 font-mono-data sm:px-4">{row.count}</td>
        <td className="whitespace-nowrap px-3 py-2.5 font-mono-data sm:px-4">
          {row.maxScore === 0 ? (
            <span>掌握率 {formatPercent(1 - row.errorRate)}</span>
          ) : (
            <>
              {formatScore(row.averageScore)}
              {row.maxScore != null && (
                <span className="text-[var(--ink-muted)]"> / {formatScore(row.maxScore)}</span>
              )}
            </>
          )}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 sm:px-4">
          <div className="flex items-center gap-2">
            <div className="h-2 w-24 overflow-hidden rounded-[3px] bg-[var(--bg-subtle)]">
              <div
                className="h-full rounded-[3px] bg-[var(--verdict-wrong)]"
                style={{ width: `${Math.round(row.errorRate * 100)}%` }}
              />
            </div>
            <span className="font-mono-data font-medium text-[var(--verdict-wrong)]">
              {formatPercent(row.errorRate)}
            </span>
          </div>
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 sm:px-4">
          {sortedErrorTags.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1">
              {sortedErrorTags.map(([tag, cnt]) => {
                const tm = ERROR_TAG_META[tag];
                return (
                  <Badge key={tag} tone={tm.tone}>
                    {tm.label} ×{cnt}
                  </Badge>
                );
              })}
            </div>
          ) : (
            <span className="text-[var(--ink-muted)]">—</span>
          )}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-right sm:px-4">
          <div className="inline-flex items-center justify-end gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              aria-label={`讲评${rowHeading}`}
              onClick={() => {
                setLectureInitialKey(rowKey);
                setLectureOpen(true);
              }}
              className="h-7 max-sm:min-h-[40px] px-2 text-xs"
            >
              <Presentation className="h-3 w-3 text-[var(--brand)]" />
              讲评此题
            </Button>
            {(row.overriddenCount ?? 0) > 0 ? (
              <Button
                size="sm"
                variant="secondary"
                aria-label={`${rowHeading}尺度校准`}
                onClick={() => openCalibrateModal(row)}
                className="h-7 max-sm:min-h-[40px] px-2 text-xs"
              >
                <Scale className="h-3 w-3" />
                尺度校准（{Math.min(3, row.overriddenCount ?? 0)} 判例）
              </Button>
            ) : (
              <span className="text-xs text-[var(--ink-muted)]">先人工改判 1 份</span>
            )}
          </div>
        </td>
      </tr>
      {optionDistribution.length > 0 && (
        <tr className="bg-[var(--bg-subtle)]/35">
          <td colSpan={7} className="px-5 py-2.5">
            <div className="space-y-1.5">
              <p className="text-xs font-semibold text-[var(--ink-secondary)]">
                {rowHeading}全班选项选率分布
              </p>
              <OptionDistributionStrip
                entries={optionDistribution}
                correctOption={row.referenceAnswerLatex}
              />
            </div>
          </td>
        </tr>
      )}
      {partBreakdown.length > 0 && (
        <tr className="bg-[var(--bg-subtle)]/40">
          <td colSpan={7} className="px-5 py-2.5">
            <div className="space-y-1.5">
              <p className="text-xs font-semibold text-[var(--ink-secondary)]">
                {rowHeading}复合大题分小问失分拆解
              </p>
              <CompositePartBreakdownStrip parts={partBreakdown} />
            </div>
          </td>
        </tr>
      )}
      {sortedStepStats.length > 0 && (
        <tr className="bg-[var(--bg-subtle)]/45">
          <td colSpan={7} className="px-5 py-2.5">
            <div className="space-y-1.5">
              <p className="text-xs font-semibold text-[var(--ink-secondary)]">
                {rowHeading}高频失分采分点
              </p>
              <div className="grid grid-cols-1 gap-1.5 md:grid-cols-2">
                {sortedStepStats.map((st, idx) => (
                  <div
                    key={`${rowKey}-step-${idx}-${st.step}`}
                    className="flex items-center justify-between gap-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5"
                  >
                    <div className="min-w-0 flex-1 text-xs text-[var(--ink-primary)]">
                      <MathText text={st.step} />
                    </div>
                    <div className="flex shrink-0 items-center gap-2 font-mono-data text-xs">
                      <span className="text-[var(--ink-secondary)]">
                        均分 {formatScore(st.avgScore)}/{formatScore(st.maxScore)}
                      </span>
                      <div className="h-1.5 w-14 overflow-hidden rounded-[3px] bg-[var(--bg-subtle)]">
                        <div
                          className="h-full rounded-[3px] bg-[var(--verdict-wrong)]"
                          style={{
                            width: `${Math.min(100, Math.max(0, Math.round(st.lossRate * 100)))}%`,
                          }}
                        />
                      </div>
                      <span className="w-16 text-right font-medium text-[var(--verdict-wrong)]">
                        失分 {formatPercent(st.lossRate)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </td>
        </tr>
      )}
      {expanded && row.samples && row.samples.length > 0 && (
        <tr className="bg-[var(--bg-canvas)]/70">
          <td colSpan={7} className="px-5 py-3">
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {row.samples.map((sp) => {
                const vm =
                  VERDICT_META[sp.verdict as keyof typeof VERDICT_META] ?? VERDICT_META.review;
                return (
                  <div
                    key={`${rowKey}-${sp.submissionId}`}
                    className="flex flex-col gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <Link
                        to={`/batches/${batch.id}/submissions/${sp.submissionId}`}
                        className="font-medium text-[var(--ink-primary)] hover:text-[var(--brand)] hover:underline"
                      >
                        {sp.label}
                      </Link>
                      <Badge tone={vm.tone}>
                        {sp.maxScore > 0
                          ? `${vm.symbol} ${formatScore(sp.score)}/${formatScore(sp.maxScore)}`
                          : `${vm.symbol} ${vm.label}`}
                      </Badge>
                    </div>
                    {sp.studentAnswerLatex && (
                      <div className="text-xs text-[var(--ink-secondary)]">
                        作答：<MathText text={sp.studentAnswerLatex} />
                      </div>
                    )}
                    {sp.comment && (
                      <p className="text-xs text-[var(--ink-muted)]">
                        {sanitizeGradingDisplayText(sp.comment)}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
