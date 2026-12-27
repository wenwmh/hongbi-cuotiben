import { ChevronRight, FileText } from 'lucide-react';
import { MathText } from '@/components/MathText';
import { cn } from '@/components/ui/utils';
import { CollapseMotion } from '@/components/ui/motion';
import type { GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';
import type { GradeEvidence } from './useGradeEvidence';

export function GradeAnswers({ card, draft, evidence }: {
  card: GradeCardProps;
  draft: GradeDraft;
  evidence: GradeEvidence;
}) {
  const { item } = card;
  const { stepsOpen, setStepsOpen, refStepsOpen, setRefStepsOpen } = draft;
  const {
    studentSteps, refAnswerLatex, refKeySteps, hasRefSection, visibleAnswer, hasStudentSection,
    showTranscript, isChoice,
  } = evidence;
  if (!hasStudentSection && !hasRefSection) return null;
  return (
    <div
      className={cn(
        'grid grid-cols-1 gap-1.5 border-t border-[var(--border-default)]/55 pt-1.5',
        hasStudentSection && hasRefSection && 'sm:grid-cols-2 sm:divide-x sm:divide-[var(--border-default)]/55',
        isChoice && hasStudentSection && hasRefSection && 'grid-cols-2 divide-x divide-[var(--border-default)]/55',
      )}
    >
      {hasStudentSection && (
        <div data-slot="student-answer-hero" className="min-w-0 space-y-0.5">
          <div className="flex items-baseline gap-2">
            <span className="text-[11.5px] font-semibold tracking-wide text-[var(--ink-muted)]">
              学生作答
            </span>
          </div>
          <div className="font-serif text-[16px] sm:text-[17px] font-semibold leading-snug text-[var(--brand-ink)]">
            <MathText text={visibleAnswer} />
          </div>
          {showTranscript && (
            <div onClick={(e) => e.stopPropagation()} className="pt-0.5">
              <button
                type="button"
                aria-expanded={stepsOpen}
                onClick={() => setStepsOpen((v) => !v)}
                className="inline-flex items-center gap-1 max-sm:min-h-[40px] text-left text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--brand)] cursor-pointer"
              >
                <FileText className="h-3 w-3 text-[var(--ink-muted)]" />
                <span>AI 抄录了 {studentSteps.length} 步手写过程</span>
                <ChevronRight
                  className={`h-3 w-3 text-[var(--ink-muted)] transition-transform duration-150 ${
                    stepsOpen ? 'rotate-90' : ''
                  }`}
                />
              </button>
              <CollapseMotion open={stepsOpen}>
                <ol className="mt-1 divide-y divide-[var(--border-default)]/50 border-t border-[var(--border-default)]/50 pt-1">
                  {studentSteps.map((step, idx) => (
                    <li key={idx} className="flex items-start gap-2 py-1 text-[13px] leading-snug">
                      <span className="mt-0.5 w-4 shrink-0 font-mono-data text-[11.5px] text-[var(--ink-muted)]">
                        {idx + 1}.
                      </span>
                      <div className="min-w-0 flex-1 font-serif text-[var(--ink-primary)]">
                        <MathText text={step} />
                      </div>
                    </li>
                  ))}
                </ol>
              </CollapseMotion>
            </div>
          )}
        </div>
      )}

      {hasRefSection && (
        <div
          onClick={(e) => e.stopPropagation()}
          className={cn('min-w-0 space-y-0.5', hasStudentSection && (isChoice ? 'pl-3' : 'sm:pl-3.5'))}
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="text-[11.5px] font-semibold tracking-wide text-[var(--verdict-correct)]">
              参考答案
            </span>
            {!item.paperQuestion && item.draftQuestion && (
              <span className="text-[11.5px] font-medium text-[var(--brand)]">
                定锚标准
              </span>
            )}
          </div>
          {refAnswerLatex ? (
            <div className="font-serif text-[14px] leading-snug text-[var(--ink-secondary)]">
              <MathText text={refAnswerLatex} />
            </div>
          ) : (
            <p className="text-[12px] text-[var(--ink-muted)]">（见下方参考步骤）</p>
          )}
          {refKeySteps.length > 0 && (
            <div className="pt-0.5">
              <button
                type="button"
                aria-expanded={refStepsOpen}
                onClick={() => setRefStepsOpen((v) => !v)}
                className="inline-flex items-center gap-1 max-sm:min-h-[40px] text-left text-[11.5px] font-medium text-[var(--verdict-correct)] hover:underline cursor-pointer"
              >
                <span>展开参考步骤（{refKeySteps.length} 步）</span>
                <ChevronRight
                  className={`h-3 w-3 transition-transform duration-150 ${
                    refStepsOpen ? 'rotate-90' : ''
                  }`}
                />
              </button>
              <CollapseMotion open={refStepsOpen}>
                <ol className="mt-1 space-y-1 border-t border-[var(--border-default)]/50 pt-1 text-[12px] text-[var(--ink-secondary)]">
                  {refKeySteps.map((ks, idx) => (
                    <li key={idx} className="flex items-start gap-1.5 leading-snug">
                      <span className="shrink-0 font-mono-data text-[11px] text-[var(--ink-muted)]">
                        {idx + 1}.
                      </span>
                      <div className="min-w-0 flex-1 font-serif">
                        <MathText text={ks} />
                      </div>
                    </li>
                  ))}
                </ol>
              </CollapseMotion>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
