import { normalizeQuestionNo } from '@hongbi/schema';
import type { BatchQuestionPartStat, BatchQuestionStat } from '@/lib/api';
import { formatPercent, formatScore } from '@/lib/format';
import { cn } from '@/components/ui/utils';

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
              'rounded-[4px] border px-2.5 py-1.5 text-[12px]',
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
            className="flex items-center justify-between gap-3 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px]"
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
