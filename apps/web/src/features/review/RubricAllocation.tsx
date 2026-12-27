import { AlertCircle } from 'lucide-react';
import { formatScore } from '@/lib/format';
import { MathText } from '@/components/MathText';
import { Button, Input } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import type { GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';
import type { GradeWrites } from './useGradeWrites';
import type { GradeEvidence } from './useGradeEvidence';
import type { StepEditing } from './useStepEditing';

export function RubricAllocation({ card, draft, writes, evidence, steps }: {
  card: GradeCardProps;
  draft: GradeDraft;
  writes: GradeWrites;
  evidence: GradeEvidence;
  steps: StepEditing;
}) {
  const { item } = card;
  const {
    rubricDrafts, setRubricDrafts, setRubricDraftSourceSig, setRubricDraftBaseUpdatedAt,
  } = draft;
  const { busy } = writes;
  const { questionTitle } = evidence;
  const { updateRubricDraftValue, draftAllocationSummary, commitRubricAllocation } = steps;
  if (!rubricDrafts || !draftAllocationSummary) return null;
  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className="space-y-2 border-t border-[var(--border-default)]/65 pt-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-semibold text-[var(--brand-ink)]">
            按原题采分点分配
          </span>
          <span className="text-[11px] text-[var(--brand)]">待分配（未保存）</span>
          <span className="font-mono-data text-[11px] text-[var(--ink-secondary)]">
            当前总分 {item.score !== null ? formatScore(item.score) : '待核'} 分 · 拟保存{' '}
            {formatScore(draftAllocationSummary.sum)} / {formatScore(item.maxScore)} 分（已填{' '}
            {draftAllocationSummary.assignedCount}/{draftAllocationSummary.totalCount} 步）
          </span>
        </div>
      </div>

      {draftAllocationSummary.paperMaxMismatch && (
        <div
          role="status"
          className="flex items-center gap-1.5 border-l-2 border-[var(--verdict-review)] pl-2.5 py-0.5 text-[11px] text-[var(--verdict-review)]"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>
            原题采分点满分合计（{formatScore(draftAllocationSummary.paperMaxSum)} 分）与本题满分（
            {formatScore(item.maxScore)} 分）不一致，请按实际分配，保存总分不可超过本题满分。
          </span>
        </div>
      )}

      {draftAllocationSummary.invalidReason && (
        <p className="text-[11px] text-[var(--verdict-wrong)]">{draftAllocationSummary.invalidReason}</p>
      )}

      <ul className="divide-y divide-[var(--border-default)]/60">
        {rubricDrafts.map((st, idx) => (
          <li
            key={st.key}
            className="flex flex-wrap items-start justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
          >
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-start gap-1.5 text-xs text-[var(--ink-primary)]">
                <span className="mt-0.5 shrink-0 font-mono-data text-[10px] text-[var(--ink-muted)]">
                  {idx + 1}.
                </span>
                <div className="min-w-0 flex-1 font-serif">
                  <MathText text={st.step} />
                </div>
              </div>
              {st.note && (
                <p className="pl-4 text-[11px] leading-snug text-[var(--ink-muted)]">
                  <MathText text={st.note} />
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={busy}
                aria-label={`${questionTitle}步骤 ${idx + 1} 满分`}
                onClick={() => updateRubricDraftValue(st.key, String(st.maxScore))}
                className={cn(
                  'rounded-[3px] border px-1.5 py-0.5 text-[11px] font-medium transition disabled:opacity-40 cursor-pointer',
                  st.value.trim() !== '' && Number(st.value) === st.maxScore
                    ? 'border-[var(--verdict-correct)] bg-[var(--bg-subtle)] text-[var(--verdict-correct)]'
                    : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--verdict-correct)] hover:text-[var(--verdict-correct)]',
                )}
              >
                满分
              </button>
              <button
                type="button"
                disabled={busy}
                aria-label={`${questionTitle}步骤 ${idx + 1} 0分`}
                onClick={() => updateRubricDraftValue(st.key, '0')}
                className={cn(
                  'rounded-[3px] border px-1.5 py-0.5 text-[11px] font-medium transition disabled:opacity-40 cursor-pointer',
                  st.value.trim() === '0'
                    ? 'border-[var(--verdict-wrong)] bg-[var(--bg-subtle)] text-[var(--verdict-wrong)]'
                    : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--verdict-wrong)] hover:text-[var(--verdict-wrong)]',
                )}
              >
                0分
              </button>
              <Input
                aria-label={`${questionTitle}步骤 ${idx + 1} 得分`}
                disabled={busy}
                placeholder="待填"
                value={st.value}
                onChange={(e) => updateRubricDraftValue(st.key, e.target.value)}
                className="h-6 w-12 rounded-[3px] px-1.5 text-right font-mono-data text-[11px] font-semibold"
              />
              <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                /{formatScore(st.maxScore)}
              </span>
            </div>
          </li>
        ))}
      </ul>

      <div className="flex items-center justify-end gap-1.5 pt-1">
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setRubricDrafts(null);
            setRubricDraftSourceSig(null);
            setRubricDraftBaseUpdatedAt(null);
          }}
          className="h-6 px-2 text-[11px]"
        >
          取消
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={busy || !draftAllocationSummary.allValid}
          onClick={commitRubricAllocation}
          className="h-6 px-2.5 text-[11px]"
        >
          保存步骤分
        </Button>
      </div>
    </div>
  );
}
