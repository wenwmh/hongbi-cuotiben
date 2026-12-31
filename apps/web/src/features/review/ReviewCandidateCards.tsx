import type { QuestionResult, ReviewCandidate } from '@hongbi/schema';
import { Check } from 'lucide-react';
import { MathText } from '@/components/MathText';
import { cn } from '@/components/ui/utils';
import { buildCandidateCardModel, type CandidateCardModel } from './decision';
import type { ReviewAction } from './draft';

function toneBadgeClass(tone: CandidateCardModel['tone']) {
  switch (tone) {
    case 'correct':
      return 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-bg)] text-[var(--verdict-correct)]';
    case 'partial':
      return 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-bg)] text-[var(--verdict-review)]';
    case 'wrong':
      return 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-bg)] text-[var(--verdict-wrong)]';
    default:
      return 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)]';
  }
}

function toneStripeClass(tone: CandidateCardModel['tone']) {
  switch (tone) {
    case 'correct':
      return 'border-l-[3px] border-l-[var(--verdict-correct)]';
    case 'partial':
      return 'border-l-[3px] border-l-[var(--verdict-review)]';
    case 'wrong':
      return 'border-l-[3px] border-l-[var(--verdict-wrong)]';
    default:
      return 'border-l-[3px] border-l-[var(--border-strong)]';
  }
}

export function OptionCardButton({
  card,
  shortcutKey,
  ariaLabel,
  disabled,
  existingComments,
  onClick,
}: {
  card: CandidateCardModel;
  shortcutKey?: string;
  ariaLabel?: string;
  disabled?: boolean;
  existingComments?: readonly (string | undefined | null)[];
  onClick: () => void;
}) {
  const cleanRationale = card.rationale?.trim();
  const showRationale = Boolean(
    cleanRationale && !existingComments?.some((c) => c && c.trim() === cleanRationale),
  );
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={ariaLabel}
      onClick={onClick}
      className={cn(
        'review-option-card group relative flex w-full flex-col items-stretch gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2.5 text-left transition-all duration-150 cursor-pointer',
        'hover:border-[var(--border-active)] hover:bg-[var(--bg-subtle)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
        'disabled:cursor-not-allowed disabled:opacity-55',
        toneStripeClass(card.tone),
        card.recommended && 'ring-1 ring-[var(--border-strong)]',
      )}
    >
      <div className="flex w-full items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              'inline-flex shrink-0 items-center rounded-[var(--radius-tag)] px-1.5 py-0.5 font-mono text-xs font-semibold',
              card.recommended
                ? 'bg-[var(--ink-primary)] text-[var(--bg-surface)]'
                : 'border border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--ink-primary)]',
            )}
          >
            {card.badge}
          </span>
          <span className="truncate text-[13.5px] font-semibold text-[var(--ink-primary)]">
            {card.title}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span
            className={cn(
              'inline-flex items-center rounded-[var(--radius-tag)] border px-2 py-0.5 font-mono text-xs font-semibold tabular-nums',
              toneBadgeClass(card.tone),
            )}
          >
            {card.scoreText}
          </span>
          {shortcutKey && (
            <kbd className="rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-xs text-[var(--ink-muted)]">
              {shortcutKey.toUpperCase()}
            </kbd>
          )}
        </div>
      </div>

      {card.reading && (
        <div className="rounded-[4px] bg-[var(--bg-subtle)] px-2 py-1 text-xs text-[var(--ink-primary)]">
          <MathText text={`按读数「${card.reading}」判分`} />
        </div>
      )}

      {card.chips.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          {card.chips.map((chip) => (
            <span
              key={chip.id}
              className={cn(
                'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 font-mono text-xs leading-tight tabular-nums',
                chip.changed
                  ? cn('font-semibold', toneBadgeClass(chip.tone))
                  : 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)]',
              )}
            >
              <MathText text={chip.text} />
            </span>
          ))}
        </div>
      )}

      {showRationale && cleanRationale && (
        <p className="line-clamp-2 text-xs leading-relaxed text-[var(--ink-secondary)]">
          <MathText text={cleanRationale} />
        </p>
      )}
    </button>
  );
}

export function WorkbenchActionList({
  actions,
  paperOverride,
  mastery,
  editing,
  existingComments,
  onRun,
}: {
  actions: ReviewAction[];
  paperOverride: boolean;
  mastery: boolean;
  editing: boolean;
  existingComments?: readonly (string | undefined | null)[];
  onRun: (action: ReviewAction) => void;
}) {
  return (
    <div className="review-actions" role="group" aria-label="可选裁决方案">
      {actions.map((action) => {
        if (action.card && !paperOverride && !editing) {
          const accessible = action.key
            ? `${action.card.badge} · ${action.card.title} · ${action.card.scoreText} ${action.key.toUpperCase()}`
            : undefined;
          return (
            <OptionCardButton
              key={action.key || action.label}
              card={action.card}
              shortcutKey={action.key}
              ariaLabel={accessible}
              existingComments={existingComments}
              onClick={() => onRun(action)}
            />
          );
        }
        return (
          <button
            type="button"
            key={action.key || action.label}
            className={action.key === 'y' || editing ? 'primary' : ''}
            onClick={() => onRun(action)}
          >
            {action.key === 'y' && !mastery && <Check />}
            <span>{paperOverride && !mastery ? '确认并提交纸质原卷手判' : action.label}</span>
            {action.key && <kbd>{action.key.toUpperCase()}</kbd>}
          </button>
        );
      })}
    </div>
  );
}

export function InlineCandidateCards({
  item,
  disabled,
  onSelect,
}: {
  item: Pick<QuestionResult, 'maxScore' | 'reviewCandidates' | 'comment' | 'recheck'>;
  disabled: boolean;
  onSelect: (candidate: ReviewCandidate) => void;
}) {
  const list = item.reviewCandidates;
  if (!list || list.length === 0) return null;
  const existingComments = [item.comment, item.recheck?.comment];
  return (
    <div className="space-y-1.5" data-slot="review-candidate-cards">
      <div className="flex items-center justify-between text-xs text-[var(--ink-muted)]">
        <span className="font-medium text-[var(--ink-secondary)]">可选判分方案（共 {list.length} 项）</span>
        <span>点击即完成裁定</span>
      </div>
      <div className="grid gap-2">
        {list.map((option, index) => (
          <OptionCardButton
            key={option.key}
            card={buildCandidateCardModel(option, index, item.maxScore, list)}
            existingComments={existingComments}
            disabled={disabled}
            onClick={() => onSelect(option)}
          />
        ))}
      </div>
    </div>
  );
}
