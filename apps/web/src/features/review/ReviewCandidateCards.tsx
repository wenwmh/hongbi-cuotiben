import type { QuestionResult, ReviewCandidate } from '@hongbi/schema';
import { Check } from 'lucide-react';
import { MathText } from '@/components/MathText';
import { cn } from '@/components/ui/utils';
import { buildCandidateCardModel, hasDistinctCandidateReadings, type CandidateCardModel } from './decision';
import type { ReviewAction } from './draft';

function toneTextClass(tone: CandidateCardModel['tone']) {
  switch (tone) {
    case 'correct':
      return 'text-[var(--verdict-correct)]';
    case 'partial':
      return 'text-[var(--verdict-review)]';
    case 'wrong':
      return 'text-[var(--verdict-wrong)]';
    default:
      return 'text-[var(--ink-secondary)]';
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

function toneReadingBoxClass(tone: CandidateCardModel['tone']) {
  switch (tone) {
    case 'correct':
      return 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-bg)]/65';
    case 'partial':
      return 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-bg)]/65';
    case 'wrong':
      return 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-bg)]/65';
    default:
      return 'border-[var(--border-strong)] bg-[var(--bg-canvas)]';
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
  const shortCode = card.badge.replace(/^方案\s*/, '');
  const hasReading = Boolean(card.reading);

  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={ariaLabel}
      onClick={onClick}
      className={cn(
        'review-option-card group relative flex w-full flex-col items-stretch gap-1 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2.5 text-left transition-colors duration-150 cursor-pointer',
        'hover:border-[var(--border-active)] hover:bg-[var(--bg-subtle)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
        'disabled:cursor-not-allowed disabled:opacity-55',
        toneStripeClass(card.tone),
        card.recommended && 'border-[var(--border-strong)] bg-[var(--bg-subtle)]/45',
      )}
    >
      <div className="flex w-full items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={cn(
              'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] font-mono text-xs font-semibold',
              card.recommended
                ? 'bg-[var(--ink-primary)] text-[var(--bg-surface)]'
                : 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)]',
            )}
          >
            {shortCode}
          </span>
          <span
            className={cn(
              'truncate',
              hasReading
                ? 'text-xs font-medium text-[var(--ink-secondary)]'
                : 'text-[13.5px] font-semibold text-[var(--ink-primary)]',
            )}
          >
            {card.title}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span
            className={cn(
              'font-mono text-xs font-semibold tabular-nums',
              toneTextClass(card.tone),
            )}
          >
            {card.scoreText}
          </span>
          {shortcutKey && (
            <span aria-hidden="true" className="font-mono text-xs text-[var(--ink-faint)]">
              {shortcutKey.toUpperCase()}
            </span>
          )}
        </div>
      </div>

      {card.reading && (
        <div
          data-slot="candidate-reading-focus"
          className={cn(
            'mt-1 flex flex-wrap items-baseline gap-2 rounded-[var(--radius-tag)] border px-2.5 py-1.5',
            toneReadingBoxClass(card.tone),
          )}
        >
          <span className="shrink-0 text-xs font-medium text-[var(--ink-muted)]">识别读数</span>
          <span className="min-w-0 break-words font-mono text-[15px] font-semibold leading-snug text-[var(--ink-primary)]">
            「<MathText text={card.reading} />」
          </span>
        </div>
      )}

      {card.chips.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pl-7">
          {card.chips.map((chip) => (
            <span
              key={chip.id}
              className={cn(
                'inline-flex items-center font-mono text-xs leading-tight tabular-nums',
                chip.changed ? cn('font-semibold', toneTextClass(chip.tone)) : 'text-[var(--ink-muted)]',
              )}
            >
              <MathText text={chip.text} />
            </span>
          ))}
        </div>
      )}

      {showRationale && cleanRationale && (
        <p className="line-clamp-2 pl-7 text-xs leading-relaxed text-[var(--ink-secondary)]">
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
  readingDiff,
  existingComments,
  onRun,
}: {
  actions: ReviewAction[];
  paperOverride: boolean;
  mastery: boolean;
  editing: boolean;
  readingDiff?: boolean;
  existingComments?: readonly (string | undefined | null)[];
  onRun: (action: ReviewAction) => void;
}) {
  const hasReadingDiff =
    !paperOverride &&
    !editing &&
    (readingDiff ?? actions.filter((action) => Boolean(action.card?.reading)).length >= 2);
  return (
    <div className="review-actions" role="group" aria-label="可选裁决方案">
      {hasReadingDiff && (
        <div
          data-slot="reading-diff-hint"
          className="flex items-center justify-between gap-2 rounded-[var(--radius-tag)] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-bg)] px-2.5 py-1.5 text-xs text-[var(--verdict-review)]"
        >
          <span className="font-semibold">识别分歧 · 请点选原卷真实写法</span>
          <span className="font-mono text-xs text-[var(--ink-muted)]">点选或按键直出</span>
        </div>
      )}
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
  const hasReadingDiff = hasDistinctCandidateReadings(list);
  return (
    <div className="space-y-1.5" data-slot="review-candidate-cards">
      <div
        data-slot={hasReadingDiff ? 'reading-diff-hint' : undefined}
        className={cn(
          'flex items-center justify-between text-xs text-[var(--ink-muted)]',
          hasReadingDiff &&
            'rounded-[var(--radius-tag)] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-bg)] px-2.5 py-1.5',
        )}
      >
        <span
          className={cn(
            hasReadingDiff
              ? 'font-semibold text-[var(--verdict-review)]'
              : 'font-medium text-[var(--ink-secondary)]',
          )}
        >
          {hasReadingDiff ? '识别分歧 · 请点选原卷真实写法' : '可选判分方案'}
        </span>
        <span>点选即完成裁定</span>
      </div>
      <div className="grid gap-1.5">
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
