import { useMemo } from 'react';
import { CheckCircle2, Clock, Star } from 'lucide-react';
import { type EnrichedStudentMistakeView } from '@/lib/studentApi';
import { formatDateTime } from '@/lib/format';
import { getReviewReminder } from '@/lib/mistakesApi';
import { Button, cn } from '@/components/ui/primitives';
import {
  AI_PASS_DISCLAIMER,
  deriveMistakeLearningState,
  getMistakeLearningStateMeta,
} from '../mistakeLearningState';
import type { WorkbookProps } from './MistakeWorkbookSheet';

export function WorkbookHeader({
  mistake, patching, onToggleFavorite, handleMasterActionClick, controls, learningState,
}: Pick<WorkbookProps, 'mistake' | 'patching' | 'onToggleFavorite'> & {
  handleMasterActionClick: () => void;
  controls: React.ReactNode;
  learningState: ReturnType<typeof deriveMistakeLearningState>;
}) {
  const stateMeta = getMistakeLearningStateMeta(learningState);
  const enrichedMistake = mistake as EnrichedStudentMistakeView;
  const attemptCount = enrichedMistake.attemptCount ?? 1;
  const reviewReminder = getReviewReminder(mistake);
  const sourceLine = useMemo(() => {
    const items: string[] = [];
    if (mistake.source?.className) items.push(mistake.source.className);
    if (mistake.source?.assignmentTitle) items.push(mistake.source.assignmentTitle);
    if (mistake.source?.questionNo) items.push(`第 ${mistake.source.questionNo} 题`);
    items.push(`收录于 ${formatDateTime(mistake.createdAt)}`);
    return items;
  }, [mistake.source, mistake.createdAt]);

  return (
    <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
      <div className="min-w-0 sm:flex-1">
        <p className="text-[12px] tracking-[0.04em] text-[var(--ink-muted)]">
          {sourceLine.join(' · ')}
        </p>
        <h2 className="mt-1.5 flex flex-wrap items-center gap-2 font-display text-lg font-semibold leading-snug text-[var(--ink-primary)] sm:text-[21px]">
          <span>{mistake.title}</span>
          {attemptCount > 1 && (
            <span
              data-slot="student-sheet-attempt-count"
              className="inline-flex items-center rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-1.5 py-0.5 font-mono-data text-[12px] font-semibold leading-4 text-[var(--verdict-wrong)]"
            >
              累计错 {attemptCount} 次
            </span>
          )}
        </h2>

        {controls}
        {/* 精细五态徽标 + 状态说明 + AI 复查非教师确认显式免责标示 */}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span
            data-slot="mistake-learning-state-badge"
            className={cn(
              'inline-flex items-center rounded-[3px] border px-2 py-0.5 text-[12px] font-semibold',
              stateMeta.badgeClass,
            )}
          >
            {stateMeta.label}
          </span>
          {learningState === 'ai_passed' && (
            <span
              data-slot="ai-pass-disclaimer"
              className="rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[12px] text-[var(--ink-secondary)]"
            >
              {AI_PASS_DISCLAIMER}
            </span>
          )}
          {reviewReminder && learningState !== 'self_mastered' && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--verdict-review)]">
              <Clock className="h-3 w-3" aria-hidden="true" />
              距上次练习已 {reviewReminder.days} 天，建议重做巩固
            </span>
          )}
        </div>
        <p className="mt-1 text-xs text-[var(--ink-secondary)]">{stateMeta.description}</p>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={patching}
          aria-label={mistake.favorite ? '取消收藏此错题' : '收藏此错题'}
          aria-pressed={mistake.favorite}
          onClick={onToggleFavorite}
          className={cn(
            'inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] border px-3 text-xs font-medium transition-colors disabled:opacity-50 sm:min-h-[34px] sm:px-2.5 cursor-pointer',
            mistake.favorite
              ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
              : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
          )}
        >
          <Star
            className={cn(
              'h-3.5 w-3.5',
              mistake.favorite && 'fill-[var(--brand)] text-[var(--brand)]',
            )}
          />
          <span>{mistake.favorite ? '已收藏' : '收藏'}</span>
        </button>

        {learningState === 'ai_passed' ? (
          <Button
            type="button"
            size="sm"
            variant="brand"
            disabled={patching}
            onClick={handleMasterActionClick}
            className="min-h-[44px] rounded-[4px] bg-[var(--action-primary)] px-3 text-xs font-semibold text-white hover:bg-[var(--action-primary-hover)]"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            确认已掌握
          </Button>
        ) : learningState === 'self_mastered' ? (
          <button
            type="button"
            disabled={patching}
            aria-pressed={true}
            onClick={handleMasterActionClick}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] px-3 text-xs font-medium text-[var(--verdict-correct)] transition-colors hover:border-[var(--verdict-correct)] disabled:opacity-50 sm:min-h-[34px] sm:px-2.5 cursor-pointer"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>待继续攻克</span>
          </button>
        ) : (
          <button
            type="button"
            disabled={patching}
            aria-pressed={false}
            onClick={handleMasterActionClick}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] border border-dashed border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-secondary)] disabled:opacity-50 sm:min-h-[34px] sm:px-2.5 cursor-pointer"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>自评已掌握</span>
          </button>
        )}
      </div>
    </header>
  );
}
