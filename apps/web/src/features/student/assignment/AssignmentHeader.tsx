import type { StudentAssignmentDetailView } from '@hongbi/schema';
import { formatDateTime, formatScore } from '@/lib/format';
import { cn } from '@/components/ui/primitives';
import { formatDueBadge, getStudentAssignmentStateMeta } from '../studentUi';
import type { Scorecard } from './useScorecard';

export function AssignmentHeader({ detail, scorecard }: {
  detail: StudentAssignmentDetailView;
  scorecard: Scorecard;
}) {
  const { feedback, feedbackSummary, masteryOnly } = scorecard;
  const stateMeta = getStudentAssignmentStateMeta(detail.state);
  const dueMeta = formatDueBadge(detail.dueAt, detail.state, detail.canSubmit);
  const isReturnedWithFeedback = detail.state === 'returned' && Boolean(feedback);
  const isLateSubmission = Boolean(detail.submission?.isLate || detail.isLate);

  return (
    <header className="flex items-start justify-between gap-4 sm:gap-8">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[var(--ink-muted)]">
          <span className="font-medium text-[var(--ink-secondary)]">{detail.className}</span>
          {isReturnedWithFeedback ? (
            <span className="font-medium tracking-[0.06em] text-[var(--brand-ink)]">
              批改成绩单
            </span>
          ) : (
            <span className="text-[var(--brand-ink)]">{stateMeta.label}</span>
          )}
          {isLateSubmission && (
            <span
              data-slot="late-submission-badge"
              className="rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-1.5 py-0 text-[12px] font-medium text-[var(--verdict-review)]"
            >
              迟交
            </span>
          )}
          {detail.status === 'closed' && !isReturnedWithFeedback && <span>已截止关闭</span>}
        </div>

        <h1 className="mt-1.5 font-display text-xl font-semibold leading-snug text-[var(--ink-primary)] sm:text-[24px]">
          {detail.title}
        </h1>

        {isReturnedWithFeedback && feedback ? (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-muted)]">
            {feedback.returnedAt && <span>发还于 {formatDateTime(feedback.returnedAt)}</span>}
          </div>
        ) : (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-muted)]">
            {dueMeta && (
              <span
                className={cn(
                  dueMeta.tone === 'wrong' && 'font-medium text-[var(--verdict-wrong)]',
                  dueMeta.tone === 'review' && 'font-medium text-[var(--verdict-review)]',
                )}
              >
                {dueMeta.label}
              </span>
            )}
            <span>{detail.allowResubmit ? '批改前允许修改重交' : '仅限提交一次'}</span>
          </div>
        )}
      </div>

      {/* #133 深墨大号 tabular-nums 总分 + 克制朱砂双线落款（不用刺眼大红字惩罚低分） */}
      {isReturnedWithFeedback && feedback && (
        <div data-slot="proof-score-stamp" className="shrink-0 text-right">
          <div className="flex items-baseline justify-end gap-1.5">
            <span className="font-mono-data tabular-nums text-[32px] font-semibold leading-none tracking-tight text-[var(--ink-primary)] sm:text-[38px]">
              {masteryOnly ? feedbackSummary.correct : formatScore(feedback.totalScore)}
            </span>
            {(masteryOnly || feedback.maxScore !== null) && (
              <span className="font-mono-data tabular-nums text-sm text-[var(--ink-muted)]">
                {' / '}
                {masteryOnly ? feedbackSummary.total : formatScore(feedback.maxScore)}
              </span>
            )}
          </div>
          <div aria-hidden="true" className="ml-auto mt-2 w-16 space-y-[2px]">
            <div className="h-[1.5px] bg-[var(--verdict-wrong)]" />
            <div className="h-px bg-[var(--verdict-wrong)]/55" />
          </div>
          <p className="mt-1 text-[12px] tracking-[0.12em] text-[var(--ink-muted)]">
            {masteryOnly ? '答对题数' : '卷面总分'}
          </p>
        </div>
      )}
    </header>
  );
}
