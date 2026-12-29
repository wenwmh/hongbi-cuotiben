import { formatScore, getErrorTagMeta, getVerdictMeta } from '@/lib/format';
import { cn } from '@/components/ui/primitives';
import { masteryLabel, needsCorrection, type FeedbackResult } from './feedback';

export function QuestionScore({ item }: { item: FeedbackResult }) {
  const isWrongOrPartial = needsCorrection(item);
  const verdictMeta = getVerdictMeta(item.verdict);
  const errorTagMeta = getErrorTagMeta(item.errorTag);

  return (
    <div className="flex items-baseline justify-between gap-3">
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <span className="font-display text-[16px] font-semibold text-[var(--ink-primary)]">
          第 {item.questionNo} 题
        </span>
        {item.maxScore > 0 && (
          <span className="font-mono-data tabular-nums text-xs text-[var(--ink-muted)]">
            （满分 {formatScore(item.maxScore)} 分）
          </span>
        )}
        {isWrongOrPartial ? (
          <span className="text-xs font-medium text-[var(--verdict-wrong)]">
            {item.maxScore === 0 ? masteryLabel(item.verdict) : errorTagMeta?.label ?? verdictMeta.label}
          </span>
        ) : (
          <span className="text-xs text-[var(--verdict-correct)]">✓ {verdictMeta.label}</span>
        )}
      </div>
      {item.maxScore > 0 && (
        <div data-slot="question-score" className="shrink-0 text-right">
          {item.score === null ? (
            <span className="font-mono-data tabular-nums text-xs text-[var(--ink-muted)]">
              — / {formatScore(item.maxScore)}
            </span>
          ) : item.score === 0 ? (
            <span className="inline-flex items-baseline gap-1">
              <span className="font-mono-data tabular-nums border-b border-[var(--verdict-wrong)]/70 pb-0.5 text-base font-semibold text-[var(--verdict-wrong)]">
                0
              </span>
              <span className="font-mono-data tabular-nums text-xs text-[var(--ink-muted)]">
                {' / '}
                {formatScore(item.maxScore)}
              </span>
            </span>
          ) : (
            <span className="inline-flex items-baseline gap-1">
              <span
                className={cn(
                  'font-mono-data tabular-nums text-base font-semibold',
                  isWrongOrPartial ? 'text-[var(--verdict-wrong)]' : 'text-[var(--verdict-correct)]',
                )}
              >
                +{formatScore(item.score)}
              </span>
              <span className="font-mono-data tabular-nums text-xs text-[var(--ink-muted)]">
                {' / '}
                {formatScore(item.maxScore)}
              </span>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
