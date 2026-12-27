import { AlertCircle, ListChecks } from 'lucide-react';
import { formatScore } from '@/lib/format';
import { MathText } from '@/components/MathText';
import { ProcessScoreBar } from '../batches/CompactReviewEvidence';
import { Button, Input } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import type { GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';
import type { GradeWrites } from './useGradeWrites';
import { sameReading, type GradeEvidence } from './useGradeEvidence';
import { RubricAllocation } from './RubricAllocation';
import type { StepEditing } from './useStepEditing';

export function GradeSteps({ card, draft, writes, evidence, steps }: {
  card: GradeCardProps;
  draft: GradeDraft;
  writes: GradeWrites;
  evidence: GradeEvidence;
  steps: StepEditing;
}) {
  const { item } = card;
  const {
    serverStepScores, paperRubric, scoresOpen, setScoresOpen, rubricDrafts, stepConflictNotice,
    setStepConflictNotice, serverStepKeys, stepInputs, setStepInputs, stepDirty, setStepDirty,
  } = draft;
  const { busy } = writes;
  const { questionTitle, sanitizedCommentDisplay } = evidence;
  const { submitStepScoreByKey, commitStepInputByKey, initFromPaperRubric, draftAllocationSummary } = steps;
  return (
    <>
      {stepConflictNotice && (
        <div
          role="status"
          onClick={(e) => e.stopPropagation()}
          className="flex items-center justify-between gap-2 border-l-2 border-[var(--verdict-review)] pl-2.5 py-1 text-[11px] text-[var(--verdict-review)]"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            {stepConflictNotice}
          </span>
          <button
            type="button"
            onClick={() => setStepConflictNotice(null)}
            className="shrink-0 text-[11px] underline cursor-pointer"
          >
            知道了
          </button>
        </div>
      )}

      {serverStepScores.length > 0 ? (
        <ProcessScoreBar
          steps={serverStepScores}
          maxScore={item.maxScore}
          overridden={item.stepScoresOverridden}
          busy={busy}
          dirty={Object.keys(stepDirty).length > 0}
          open={scoresOpen}
          onToggle={() => setScoresOpen((value) => !value)}
        >
          <ul className="divide-y divide-[var(--border-default)]/55 px-0.5 py-1">
            {serverStepScores.map((st, idx) => {
              const stepKey = serverStepKeys[idx];
              return (
                <li
                  key={stepKey}
                  className="flex flex-wrap items-center justify-between gap-2 py-1.5"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-start gap-1.5 text-xs text-[var(--ink-primary)]">
                      <span className="mt-0.5 shrink-0 font-mono-data text-[10.5px] text-[var(--ink-muted)]">
                        {idx + 1}.
                      </span>
                      <div className="min-w-0 flex-1 font-serif text-[13px] leading-relaxed">
                        <MathText text={st.step} />
                      </div>
                    </div>
                    {st.note && !sameReading(st.note, st.step) && !sameReading(st.note, sanitizedCommentDisplay) && (
                      <p className="pl-4 text-[11px] leading-snug text-[var(--ink-muted)]">
                        <MathText text={st.note} />
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1 max-sm:[&>button]:min-h-9 max-sm:[&>button]:min-w-10">
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`${questionTitle}步骤 ${idx + 1} 满分`}
                      title={`给步骤 ${idx + 1} 满分（${formatScore(st.maxScore)} 分）`}
                      onClick={() => submitStepScoreByKey(stepKey, st.maxScore)}
                      className={cn(
                        'rounded-[3px] border px-1.5 py-0.5 text-[11px] font-medium transition disabled:opacity-40 cursor-pointer',
                        st.score >= st.maxScore && !item.stepScoresOverridden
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
                      title={`给步骤 ${idx + 1} 0 分`}
                      onClick={() => submitStepScoreByKey(stepKey, 0)}
                      className={cn(
                        'rounded-[3px] border px-1.5 py-0.5 text-[11px] font-medium transition disabled:opacity-40 cursor-pointer',
                        st.score === 0 && !item.stepScoresOverridden
                          ? 'border-[var(--verdict-wrong)] bg-[var(--bg-subtle)] text-[var(--verdict-wrong)]'
                          : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--verdict-wrong)] hover:text-[var(--verdict-wrong)]',
                      )}
                    >
                      0分
                    </button>
                    <Input
                      aria-label={`${questionTitle}步骤 ${idx + 1} 得分`}
                      readOnly={busy}
                      aria-busy={busy}
                      inputMode="decimal"
                      value={stepInputs[stepKey] ?? String(st.score)}
                      onChange={(e) => {
                        const val = e.target.value;
                        setStepInputs((prev) => ({ ...prev, [stepKey]: val }));
                        setStepDirty((prev) => ({ ...prev, [stepKey]: 'editing' }));
                      }}
                      onBlur={() => {
                        if (stepDirty[stepKey] === 'editing') commitStepInputByKey(stepKey);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitStepInputByKey(stepKey);
                        }
                      }}
                      className="h-6 max-sm:min-h-[36px] w-12 max-sm:w-14 rounded-[3px] px-1.5 text-right font-mono-data sm:text-[11px] max-sm:text-[16px] font-semibold"
                    />
                    <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                      /{formatScore(st.maxScore)}
                    </span>
                  </div>
                  {stepDirty[stepKey] === 'unsaved' && !busy && (
                    <div role="alert" className="flex w-full items-center justify-between text-[var(--verdict-wrong)]">
                      步骤 {idx + 1} 未保存，已保留输入
                      <Button
                        size="sm"
                        variant="secondary"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.currentTarget.closest('li')?.querySelector('input')?.focus({ preventScroll: true });
                          commitStepInputByKey(stepKey);
                        }}
                      >
                        重试保存
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </ProcessScoreBar>
      ) : rubricDrafts && draftAllocationSummary ? (
        <RubricAllocation card={card} draft={draft} writes={writes} evidence={evidence} steps={steps} />
      ) : paperRubric.length > 0 ? (
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex items-center border-t border-[var(--border-default)]/50 pt-2"
        >
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={initFromPaperRubric}
            className="h-6 px-2 text-[11px] text-[var(--brand)]"
          >
            <ListChecks className="h-3 w-3" />
            按原题采分点打分（{paperRubric.length} 步）
          </Button>
        </div>
      ) : null}
    </>
  );
}
