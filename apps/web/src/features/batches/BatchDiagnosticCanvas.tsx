import { masteryBySubmission } from '../mistakes/assessment';
import { useMemo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { normalizeQuestionNo, type ErrorTag, type Submission } from '@hongbi/schema';
import { AlertCircle, ArrowRight, CheckCircle2, Eye, EyeOff, Presentation, Send } from 'lucide-react';
import { api, type BatchQuestionPartStat, type BatchQuestionStat } from '@/lib/api';
import type { EnrichedBatchQuestionStat } from '@/lib/batchReviewApi';
import type { BatchRemediation } from './BatchDetailPage';
import { BatchDuplicatePagesNotice } from './BatchDuplicatePagesNotice';

export interface OptionDistEntry {
  option: string;
  count: number;
  rate: number;
}

/**
 * 清洗选择题标准答案或学生所选选项：
 * 先剥离 \boxed{...} / \text{...} / \mathrm{...} / $ 等 LaTeX 壳，再提取去重排序后的大写选项键集合
 * （如 "\boxed{B}" -> "B"，"选 A（因为 $AB=CD$）" -> "A"，"A, C" / "CA" -> "AC"）
 */
export function normalizeChoiceOptionKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = raw
    .trim()
    .replace(/[\uFF21-\uFF28]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\uFF41-\uFF48]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0).toUpperCase());
  if (!s) return null;
  for (let i = 0; i < 4; i++) {
    const next = s.replace(
      /\\(?:boxed|text|mathrm|mathbf|mathit|textbf|operatorname|rm|bf)\s*\{([^{}]*)\}/gi,
      '$1',
    );
    if (next === s) break;
    s = next;
  }
  s = s.replace(/\\[a-zA-Z]+/g, ' ').replace(/[$]/g, ' ').trim();
  if (!s) return null;

  const leadingAnswer = s.match(
    /^(?:答案|正确选项|选|选项)?\s*[:：是为]?\s*\(?([A-Ha-h](?:\s*[,，、/&\s]\s*[A-Ha-h])*)\)?(?:\s*[。.!！；;（(]|$)/,
  );
  const candidate = leadingAnswer ? leadingAnswer[1] : s;
  const stripped = candidate.replace(/[\s,，、/&+·\-()（）.．]+/g, '').toUpperCase();
  if (/^[A-H]{1,8}$/.test(stripped)) {
    const uniqueSorted = [...new Set(stripped.split(''))].sort().join('');
    return uniqueSorted || null;
  }
  const isolated = [...s.matchAll(/(?<![A-Za-z])([A-H])(?![A-Za-z])/g)].map((m) => m[1]);
  if (isolated.length > 0) {
    return [...new Set(isolated)].sort().join('');
  }
  return null;
}

/** 统计客观题各选项（A/B/C/D 等）全班选率，同时兼容后端预聚合 optionDistribution 与逐生样本 selectedOption */
export function computeOptionDistribution(
  row: Pick<BatchQuestionStat, 'optionDistribution' | 'samples'>,
): OptionDistEntry[] {
  const counts = new Map<string, number>();
  if (row.optionDistribution && Object.keys(row.optionDistribution).length > 0) {
    for (const [opt, cnt] of Object.entries(row.optionDistribution)) {
      const key = normalizeChoiceOptionKey(opt) ?? opt.trim().toUpperCase();
      if (!key || !Number.isFinite(cnt) || cnt <= 0) continue;
      counts.set(key, (counts.get(key) ?? 0) + cnt);
    }
  } else if (row.samples && row.samples.length > 0) {
    for (const sp of row.samples) {
      const raw = sp.selectedOption?.trim();
      if (!raw) continue;
      const key = normalizeChoiceOptionKey(raw) ?? raw.toUpperCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const total = [...counts.values()].reduce((acc, n) => acc + n, 0);
  if (total <= 0) return [];
  return [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([option, count]) => ({
      option,
      count,
      rate: count / total,
    }));
}

/** 统计复合大题各小问平均得分与失分率，同时兼容后端预聚合 partStats 与逐生样本 partResults */
export function computePartBreakdown(
  row: Pick<BatchQuestionStat, 'partStats' | 'samples'>,
): BatchQuestionPartStat[] {
  if (row.partStats && row.partStats.length > 0) {
    return row.partStats;
  }
  if (!row.samples || row.samples.length === 0) return [];
  const acc = new Map<
    string,
    { partNo: string; scoreSum: number; maxSum: number; missed: number; count: number; order: number }
  >();
  let seq = 0;
  for (const sp of row.samples) {
    for (const pr of sp.partResults ?? []) {
      if (pr.score === null || pr.score === undefined || !Number.isFinite(pr.score)) continue;
      if (pr.maxScore === 0 && (sp.score == null || pr.verdict === 'review' || sp.verdict === 'review' || (sp.status && sp.status !== 'ok'))) continue;
      const rawPartNo = pr.partNo.trim();
      const normKey = normalizeQuestionNo(rawPartNo);
      if (!normKey) continue;
      const entry = acc.get(normKey) ?? {
        partNo: rawPartNo,
        scoreSum: 0,
        maxSum: 0, missed: 0,
        count: 0,
        order: seq++,
      };
      entry.scoreSum += pr.score;
      entry.maxSum += pr.maxScore;
      if (pr.verdict !== 'correct') entry.missed++;
      entry.count += 1;
      acc.set(normKey, entry);
    }
  }
  return [...acc.values()]
    .sort((a, b) => a.order - b.order)
    .map((item) => {
      const avgScore = item.count > 0 ? Math.round((item.scoreSum / item.count) * 100) / 100 : 0;
      const maxScore = item.count > 0 ? Math.round((item.maxSum / item.count) * 100) / 100 : 0;
      const lossRate = maxScore > 0 ? Math.max(0, Math.min(1, 1 - avgScore / maxScore)) : item.missed / item.count;
      return {
        partNo: item.partNo,
        avgScore,
        maxScore,
        lossRate,
        count: item.count,
      };
    });
}

export function OptionDistributionStrip({
  entries,
  correctOption,
  compact = false,
}: {
  entries: readonly OptionDistEntry[];
  correctOption?: string | null;
  compact?: boolean;
}) {
  if (entries.length === 0) return null;
  const normalizedCorrect = normalizeChoiceOptionKey(correctOption);

  return (
    <div
      data-slot="option-distribution-strip"
      className={cn(
        'grid gap-1.5',
        compact ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-2 sm:grid-cols-4',
      )}
    >
      {entries.map((entry) => {
        const pct = Math.round(entry.rate * 100);
        const isCorrect = Boolean(normalizedCorrect && entry.option === normalizedCorrect);
        return (
          <div
            key={entry.option}
            className={cn(
              'rounded-[4px] border px-2.5 py-1.5 text-[11px]',
              isCorrect
                ? 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/60'
                : 'border-[var(--border-default)] bg-[var(--bg-surface)]',
            )}
          >
            <div className="flex items-center justify-between gap-1 font-mono-data">
              <span
                className={cn(
                  'font-bold',
                  isCorrect ? 'text-[var(--verdict-correct)]' : 'text-[var(--ink-primary)]',
                )}
              >
                {entry.option}
                {isCorrect && ' ✓'}
              </span>
              <span className="text-[var(--ink-secondary)]">
                {pct}% ({entry.count}人)
              </span>
            </div>
            <div className="mt-1 h-1.5 w-full overflow-hidden rounded-[2px] bg-[var(--bg-subtle)]">
              <div
                className={cn(
                  'h-full transition-[width] duration-200',
                  isCorrect ? 'bg-[var(--verdict-correct)]' : 'bg-[var(--brand)]',
                )}
                style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function CompositePartBreakdownStrip({
  parts,
}: {
  parts: readonly BatchQuestionPartStat[];
}) {
  if (parts.length === 0) return null;
  return (
    <div
      data-slot="composite-part-breakdown"
      className="grid grid-cols-1 gap-1.5 md:grid-cols-2"
    >
      {parts.map((pt) => {
        const lossPct = Math.min(100, Math.max(0, Math.round(pt.lossRate * 100)));
        return (
          <div
            key={pt.partNo}
            className="flex items-center justify-between gap-3 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px]"
          >
            <span className="font-mono-data font-semibold text-[var(--brand-ink)]">
              小问 {pt.partNo}
            </span>
            <div className="flex shrink-0 items-center gap-2 font-mono-data">
              <span className="text-[var(--ink-secondary)]">
                {pt.maxScore ? '均分 ' + formatScore(pt.avgScore) + '/' + formatScore(pt.maxScore) : '掌握率 ' + formatPercent(1 - pt.lossRate)}
              </span>
              <div className="h-1.5 w-14 overflow-hidden rounded-[2px] bg-[var(--bg-subtle)]">
                <div
                  className="h-full bg-[var(--verdict-wrong)]"
                  style={{ width: `${lossPct}%` }}
                />
              </div>
              <span className="w-16 text-right font-medium text-[var(--verdict-wrong)]">
                {pt.maxScore ? '失分' : '错误'} {formatPercent(pt.lossRate)}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
import {
  ERROR_TAG_META, getVerdictMeta,
  formatPercent,
  formatQuestionHashLabel,
  formatQuestionHeading,
  formatQuestionShortBadge,
  formatScore,
} from '@/lib/format';
import { MathText } from '@/components/MathText';
import { Select, Button, buttonVariants } from '@/components/ui/primitives';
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
  const navigate = useNavigate();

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
  const clearCount = useMemo(
    () => doneSubs.filter((s) => s.needsReviewCount === 0).length,
    [doneSubs],
  );

  const mastery = useMemo(() => masteryBySubmission(stats), [stats]);
  const plotModel = useMemo(() => {
    const scored = doneSubs.filter(
      (s): s is Submission & { totalScore: number; maxScore: number } =>
        s.totalScore !== null && s.maxScore !== null && s.maxScore > 0,
    );
    const byMastery = scored.length === 0;
    const refMax = byMastery ? 100 : Math.max(...scored.map(s => s.maxScore));
    const uniformMax = scored.every(s => Math.abs(s.maxScore - refMax) < 0.01);
    const points = byMastery ? doneSubs.flatMap(sub => {
      const rate = mastery.get(sub.id);
      if (rate == null) return [];
      return [{ sub, scaled: rate * 100, pct: rate * 100, needsReview: sub.needsReviewCount > 0 }];
    }) : scored.map(sub => ({
      sub, scaled: uniformMax ? sub.totalScore : (sub.totalScore / sub.maxScore) * refMax,
      pct: (sub.totalScore / sub.maxScore) * 100, needsReview: sub.needsReviewCount > 0,
    }));
    if (!points.length) return null;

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
      { label: byMastery ? '<60%' : '待提升', count: points.filter((p) => p.pct < 60).length },
      { label: byMastery ? '60–<70%' : '及格', count: points.filter((p) => p.pct >= 60 && p.pct < 70).length },
      { label: byMastery ? '70–<80%' : '中等', count: points.filter((p) => p.pct >= 70 && p.pct < 80).length },
      { label: byMastery ? '80–<90%' : '良好', count: points.filter((p) => p.pct >= 80 && p.pct < 90).length },
      { label: byMastery ? '≥90%' : '优秀', count: excelCount },
    ];

    const meanPct = toPct(mean);
    const meanLabelPct = Math.min(92, Math.max(8, meanPct));

    return {
      refMax, byMastery,
      placedDots,
      canvasHeight,
      mean,
      meanPct,
      meanLabelPct,
      median,
      highest,
      passRate,
      clearCount,
      doneCount: doneSubs.length,
      guidePcts: guideValues.map((v) => ({ value: v, leftPct: toPct(v) })),
      ticks: ticks.map((v) => ({ value: v, leftPct: toPct(v) })),
      bands,
    };
  }, [doneSubs, clearCount, mastery]);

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

  const isSmallSample = doneSubs.length > 0 && doneSubs.length < 3;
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

  // 少样本自适应（done < 3，如随手直批 1–2 份卷）：绝不画假大空的半屏数轴点阵，直接端上聚焦的答卷速览面板
  if (isSmallSample) {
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
        {/* 左栏：分数分布点阵 + 核心统计行（仅 done >= 3 时展开） */}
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
                  <div className="relative mt-1.5 h-4 font-mono-data text-[11px] text-[var(--ink-muted)]">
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

        {/* 右栏：最该讲的高频错题（严禁 0% 满分题充数，题干限 2 行，空题干优雅显示「第 N 题」） */}
        <div data-slot="top-missed-questions" className="flex flex-col justify-between p-5">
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
              <div className="mt-3 space-y-2">
                {remediationControls}
                <div className="max-h-[400px] divide-y divide-[var(--border-default)]/70 overflow-y-auto pr-1">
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
                              <span className="mr-0.5 font-sans text-[11px] font-medium text-[var(--ink-muted)]">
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
                            <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono-data text-[11px] text-[var(--ink-secondary)]">
                              {optDist.map((entry) => (
                                <span key={entry.option}>
                                  {entry.option} {Math.round(entry.rate * 100)}%
                                </span>
                              ))}
                            </div>
                          )}

                          {partDist.length > 0 && (
                            <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono-data text-[11px] text-[var(--ink-secondary)]">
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

export function StudentQuestionMatrix({
  batchId,
  submissions,
  stats,
}: {
  batchId: string;
  submissions: readonly Submission[];
  stats: readonly BatchQuestionStat[];
}) {
  const mastery = useMemo(() => {
    const unscored = stats.every(q => q.maxScore === 0 || (q.maxScore == null && q.samples?.every(s => s.maxScore === 0)));
    return unscored ? masteryBySubmission(stats) : null;
  }, [stats]);
  const doneSubmissions = useMemo(() => {
    const value = (sub: Submission) => mastery ? mastery.get(sub.id) : sub.totalScore;
    return submissions.filter(s => s.status === 'done').sort((a, b) =>
      Number(b.needsReviewCount > 0) - Number(a.needsReviewCount > 0) ||
      (value(a) ?? -1) - (value(b) ?? -1));
  }, [submissions, mastery]);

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
                {mastery ? '掌握率' : '总分'}
              </th>
              {stats.map((q) => {
                const qKey = q.paperQuestionId ?? q.questionNo;
                return (
                  <th
                    key={qKey}
                    scope="col"
                    title={`${formatQuestionHeading(q.questionNo)}（${q.maxScore === 0 ? '错误率' : '失分率'} ${formatPercent(q.errorRate)}）`}
                    className="h-[28px] w-[28px] min-w-[28px] max-sm:w-[40px] max-sm:min-w-[40px] border-b border-r border-[var(--border-default)] bg-[var(--bg-subtle)]/40 px-1 text-center font-mono-data text-[10px] font-normal text-[var(--ink-secondary)]"
                  >
                    {formatQuestionShortBadge(q.questionNo)}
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
                  {mastery ? (mastery.has(sub.id) ? formatPercent(mastery.get(sub.id)!) : '—') : formatScore(sub.totalScore)}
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
                      : sample.verdict === 'partial' ? 0.5 : 0;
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
                  const cellTitle = `${sub.label} · ${formatQuestionHeading(q.questionNo)}：${
                    isRegrading
                      ? '重批中'
                      : isAsk
                        ? '待裁定'
                        : sample.maxScore === 0 ? (sample.verdict === 'partial' ? '半对' : getVerdictMeta(sample.verdict).label)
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
