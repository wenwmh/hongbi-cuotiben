import { type ReactNode, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, FileText } from 'lucide-react';
import type { PaperQuestion, PartResult, StepScoreItem } from '@hongbi/schema';
import { Button } from '@/components/ui/primitives';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { formatMathSummaryText, MathText } from '@/components/MathText';
import { CollapseMotion } from '@/components/ui/motion';
import { cn } from '@/components/ui/utils';
import { masteryLabels } from '../review/decision';
import { formatScore, getVerdictMeta, sanitizeGradingDisplayText } from '@/lib/format';
import {
  scoreLabel,
  useReviewChoices,
  type ReviewChoice,
  type ReviewItem,
} from './reviewDisputeModel';

export {
  buildCompactJudgmentModel,
  classifyObjectiveQuestion,
  extractCompactTriageFocus,
  shouldDeferAnswerSlice,
  splitReviewSentences,
  type CompactJudgmentModel,
  type CompactReviewItemInput,
  type ObjectiveQuestionClassification,
} from './reviewClassify';

export {
  compareReview,
  requiresReview,
  scoreLabel,
  useReviewChoices,
  type ReviewChoice,
  type ReviewItem,
} from './reviewDisputeModel';

type Choices = ReturnType<typeof useReviewChoices>;

export function ReviewDisputes({ item, review, disabled, onResolve, focus }: {
  item: ReviewItem;
  review: Choices;
  disabled: boolean;
  onResolve: (choice: ReviewChoice) => void;
  focus: string | null;
}) {
  const pending = item.recheck?.status === 'pending' ? item.recheck : null;
  const { differences, choices, choose, count, clear } = review;
  if (!differences.length && (!pending || item.reviewCandidates?.length)) return null;
  const notes = [...(pending?.issues ?? []), pending?.comment].filter((text): text is string =>
    !!text && text.trim().replace(/[。！？]+$/, '') !== focus?.trim().replace(/[。！？]+$/, ''),
  );
  const reviewSteps = differences.length ? review.unmatchedSteps : [
    ...(pending?.stepScores ?? []).map((step) => ({ prefix: '', step })),
    ...review.unmatchedSteps.filter(({ prefix }) => prefix),
  ];
  const canMix = differences.length > 1 && !item.stepScoresOverridden && differences.every(({ primary, suggestion }) =>
    primary.maxScore === suggestion.maxScore && primary.score !== null && suggestion.score !== null);
  return (
    <section
      data-slot="review-disputes"
      className="space-y-1.5 border-l-2 border-[var(--verdict-review)] pl-3 text-xs"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2 font-medium text-[var(--ink-primary)]">
        <span>自动复核存在分歧</span>
        {pending && (
          <span className="tabular-nums text-[var(--verdict-review)]">
            建议 {pending.maxScore && pending.score === null ? getVerdictMeta(pending.verdict).label + ' · 待人工判分' : scoreLabel(pending)}
          </span>
        )}
      </div>
      {differences.map(({ label, name, primary, suggestion }, index) => (
        <div key={index} data-slot="review-difference" className="space-y-1 border-t border-[var(--border-default)] py-1.5">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-semibold text-[var(--ink-primary)]">{label}</span>
            {name && <MathText text={name} />}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
            {(['primary', 'recheck'] as const).map((choice) => {
              const original = choice === 'primary';
              const text = `${original ? '主审' : '复核'} ${scoreLabel(original ? primary : suggestion)}`;
              if (!canMix) return <span key={choice}>{text}</span>;
              return (
                <Button
                  key={choice}
                  size="sm"
                  disabled={disabled}
                  aria-pressed={choices[index] === choice}
                  className="aria-pressed:border-[var(--brand)] aria-pressed:bg-[var(--brand-tint)]"
                  onClick={() => choose(index, choice)}
                >
                  {original ? '保留' : '采纳'}{text}
                </Button>
              );
            })}
          </div>
          {'note' in suggestion && suggestion.note && ('note' in primary && suggestion.note !== primary.note) && (
            <MathText text={sanitizeGradingDisplayText(suggestion.note)} />
          )}
        </div>
      ))}
      {(notes.length > 0 || reviewSteps.length > 0) && (
        <details className="text-[var(--ink-secondary)]">
          <summary className="cursor-pointer">复核说明</summary>
          {reviewSteps.map(({ prefix, step }, index) => (
            <div className="flex justify-between gap-2 tabular-nums" key={index}>
              <MathText text={prefix + step.step} />
              <span>{scoreLabel(step)}</span>
            </div>
          ))}
          {notes.map((text, index) => <MathText key={index} text={sanitizeGradingDisplayText(text)} />)}
        </details>
      )}
      <div className="flex flex-wrap items-center justify-end gap-1.5 tabular-nums">
        {count > 0 ? (
          <>
            <span>已裁定 {count} / {differences.length}，确认本题后保存</span>
            <Button size="sm" disabled={disabled} onClick={clear}>重新选择</Button>
          </>
        ) : item.reviewCandidates?.length ? null : (
          <>
            {item.score !== null && item.verdict !== 'review' && (
              <Button size="sm" disabled={disabled} onClick={() => onResolve('primary')}>
                采纳主审（{item.maxScore === 0 ? masteryLabels[item.verdict] : formatScore(item.score) + ' 分'}）
              </Button>
            )}
            <Button size="sm" disabled={disabled} onClick={() => onResolve('recheck')}>
              采纳复核{pending ? `（${pending.maxScore === 0 ? masteryLabels[pending.verdict]
                : pending.score === null ? '转人工判分' : formatScore(pending.score) + ' 分'}）` : '建议'}
            </Button>
          </>
        )}
      </div>
    </section>
  );
}

export function ProcessScoreBar({ steps, maxScore, overridden, dirty, busy, open, onToggle, children }: {
  steps: readonly StepScoreItem[];
  maxScore: number;
  overridden: boolean;
  dirty: boolean;
  busy: boolean;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const sum = Math.round(steps.reduce((total, step) => total + step.score, 0) * 100) / 100;
  return (
    <div onClick={(event) => event.stopPropagation()} className="border-t border-[var(--border-default)]/65 pt-1 text-xs">
      <button
        ref={trigger}
        type="button"
        data-slot="process-score-toggle"
        aria-expanded={open}
        aria-keyshortcuts="R"
        onClick={onToggle}
        className="flex min-h-8 w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 py-1 text-left text-[var(--brand-ink)] hover:text-[var(--brand)] max-sm:min-h-10"
      >
        <ChevronRight className={cn('size-3.5 motion-safe:transition-transform', open && 'rotate-90')} />
        <span className="font-semibold">过程分</span>
        <span>{steps.length} 步</span>
        <span data-slot="score-segments" className="flex min-w-16 max-w-40 flex-1 gap-0.5">
          {steps.map((step, index) => {
            const color = step.score <= 0 ? '#A83A2A' : step.score >= step.maxScore ? '#236B46' : '#B4690E';
            const label = `第 ${index + 1} 步 ${scoreLabel(step)}`;
            return (
              <span key={index} role="img" aria-label={label} title={label} className="h-1.5 flex-1 rounded-[2px]" style={{ backgroundColor: color }} />
            );
          })}
        </span>
        {overridden && <span className="text-[var(--ink-muted)]">已由人工总分覆盖</span>}
        {dirty && <span className="text-[var(--verdict-review)]">{busy ? '保存中' : '未保存'}</span>}
        <span className="ml-auto font-mono-data tabular-nums text-[var(--ink-secondary)]">
          {maxScore === 0 ? '无分值' : `合计 ${formatScore(sum)} / ${formatScore(maxScore)} 分`}
        </span>
      </button>
      <div
        inert={!open}
        aria-hidden={!open}
        className={cn(
          'grid motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-[160ms] motion-safe:ease-[var(--ease-editorial)]',
          open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
        )}
      >
        <CollapseMotion open={open} triggerRef={trigger} className="min-h-0 !h-auto !opacity-100">
          {children}
        </CollapseMotion>
      </div>
    </div>
  );
}

export function ReviewActions({ host, title, summary, busy, disabled, editLabel, onEdit, onConfirm, advance }: {
  host: HTMLElement;
  title: string;
  summary: string;
  busy: boolean;
  disabled: boolean;
  editLabel: string;
  onEdit: () => void;
  onConfirm: () => void;
  advance: boolean;
}) {
  return createPortal(
    <div
      className="flex h-16 items-center gap-2 border-t border-[var(--border-default)] bg-[var(--bg-surface)] px-2 sm:px-4"
      onClick={(event) => event.stopPropagation()}
    >
      <span className="min-w-0 flex-1 truncate text-xs font-medium tabular-nums" title={summary}>
        {title} · {summary}
      </span>
      {editLabel && <Button variant="secondary" disabled={busy} onClick={onEdit} className="max-sm:min-h-10">{editLabel}</Button>}
      <Button variant="primary" className="shrink-0 whitespace-nowrap max-sm:min-h-10" disabled={disabled} onClick={onConfirm}>
        {advance ? '确认本题并下一待核' : '确认本题'}
      </Button>
    </div>,
    host,
  );
}

export function CompactPartResultsBar({ partResults }: { partResults: readonly PartResult[] }) {
  const [expanded, setExpanded] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  if (partResults.length === 0) return null;
  return (
    <div data-slot="part-results-breakdown" onClick={(e) => e.stopPropagation()} className="border-t border-[var(--border-default)]/55 pt-1.5 text-xs">
      <button
        ref={triggerRef}
        type="button"
        data-slot="part-score-toggle"
        aria-expanded={expanded}
        aria-label={`分小问判分明细（共 ${partResults.length} 问）`}
        onClick={() => setExpanded((v) => !v)}
        className="flex min-h-7 w-full cursor-pointer flex-wrap items-center gap-1.5 py-0.5 text-left transition-colors hover:text-[var(--brand)] max-sm:min-h-10"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {partResults.map((pr, idx) => {
            const pMeta = getVerdictMeta(pr.verdict);
            const toneClass =
              pMeta.tone === 'correct'
                ? 'border-[var(--verdict-correct)]/35 bg-[var(--bg-subtle)] text-[var(--verdict-correct)]'
                : pMeta.tone === 'wrong'
                  ? 'border-[var(--verdict-wrong)]/35 bg-[var(--bg-subtle)] text-[var(--verdict-wrong)]'
                  : 'border-[var(--verdict-review-border)] bg-[var(--bg-subtle)] text-[var(--verdict-review)]';
            return (
              <span key={pr.partId ?? `${pr.partNo}-${idx}`} className={cn('inline-flex items-center gap-1 rounded-[3px] border px-1.5 py-0.5 font-mono-data text-[12px] font-medium leading-none tabular-nums', toneClass)}>
                <span>{pr.partNo}</span>
                {pr.maxScore === 0 ? masteryLabels[pr.verdict] : <><span>{formatScore(pr.score)}/{formatScore(pr.maxScore)}</span><span aria-hidden="true">{pMeta.symbol}</span></>}
              </span>
            );
          })}
        </div>
        <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-[12px] font-medium text-[var(--ink-muted)]">
          明细
          <ChevronDown className={cn('h-3.5 w-3.5 transition-transform duration-150', expanded && 'rotate-180')} />
        </span>
      </button>
      <CollapseMotion open={expanded} triggerRef={triggerRef}>
        <ul className="mt-1 divide-y divide-[var(--border-default)]/50 rounded-[4px] border border-[var(--border-default)]/65 bg-[var(--bg-subtle)]/45 px-2.5 py-1">
          {partResults.map((pr, idx) => {
            const pMeta = getVerdictMeta(pr.verdict);
            return (
              <li key={pr.partId ?? `${pr.partNo}-${idx}`} className="space-y-0.5 py-1.5 first:pt-1 last:pb-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono-data text-[12px] font-semibold text-[var(--brand-ink)]">{pr.partNo}</span>
                    <span className={cn('text-[12px] font-medium', pMeta.tone === 'correct' ? 'text-[var(--verdict-correct)]' : pMeta.tone === 'wrong' ? 'text-[var(--verdict-wrong)]' : 'text-[var(--verdict-review)]')}>
                      {pr.maxScore === 0 ? masteryLabels[pr.verdict] : pMeta.symbol + ' ' + pMeta.label}
                    </span>
                  </div>
                  {pr.maxScore > 0 && <span className="font-mono-data text-[12px] font-semibold tabular-nums text-[var(--ink-primary)]">{formatScore(pr.score)} / {formatScore(pr.maxScore)} 分</span>}
                </div>
                {pr.studentAnswerLatex && <div className="text-[12px] text-[var(--ink-secondary)]"><span className="mr-1 text-[12px] text-[var(--ink-muted)]">作答：</span><MathText text={pr.studentAnswerLatex} /></div>}
                {pr.stepScores?.map((step, index) => (
                  <div key={step.stepId ?? index} className="flex items-baseline justify-between gap-2 tabular-nums"><MathText text={step.step} /><span className="shrink-0">{scoreLabel(step)}</span></div>
                ))}
                {pr.comment && <div className="text-[12px] leading-snug text-[var(--ink-muted)]"><MathText text={sanitizeGradingDisplayText(pr.comment)} /></div>}
              </li>
            );
          })}
        </ul>
      </CollapseMotion>
    </div>
  );
}

export function CompactStemSection({ isObjective, paperQuestion, recognizedStemLatex, figureImageUrl, expanded, onToggle }: {
  isObjective: boolean;
  paperQuestion: PaperQuestion | null;
  recognizedStemLatex: string;
  figureImageUrl: string | null;
  expanded: boolean;
  onToggle: () => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  if (!paperQuestion && !recognizedStemLatex) return null;
  const rawStem = paperQuestion ? paperQuestion.stemLatex : recognizedStemLatex;
  const label = paperQuestion ? '原题' : '识别原题';
  const summaryLine = formatMathSummaryText(rawStem) || '查看完整原题';
  const content = paperQuestion ? (
    <CompositeQuestionView
      paperId={paperQuestion.paperId} paperQuestionId={paperQuestion.id} questionId={paperQuestion.questionId}
      stemLatex={paperQuestion.stemLatex} stemClassName="text-[12.5px] text-[var(--ink-secondary)]"
      figureImageUrl={figureImageUrl} figureSvg={paperQuestion.figureSvg} figureMode={paperQuestion.figureMode}
      figureKind={paperQuestion.figureKind} figureCaption={paperQuestion.figureCaption}
      figureClassName="w-full border-0 bg-transparent p-0" structuredOptions={paperQuestion.structuredOptions}
      optionsJson={paperQuestion.optionsJson} optionLayout={paperQuestion.optionLayout} parts={paperQuestion.parts} compact
    />
  ) : <MathText text={recognizedStemLatex} />;
  if (isObjective) {
    if (!expanded) return null;
    return <div data-slot={paperQuestion ? 'paper-stem-block' : 'recognized-stem-block'} onClick={(e) => e.stopPropagation()} className="rounded-[4px] border border-[var(--border-default)]/70 bg-[var(--bg-subtle)]/40 px-2.5 py-2 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">{content}</div>;
  }
  return (
    <div data-slot={paperQuestion ? 'paper-stem-block' : 'recognized-stem-block'} onClick={(e) => e.stopPropagation()} className="border-t border-[var(--border-default)]/55 pt-1.5">
      <button ref={triggerRef} type="button" aria-expanded={expanded} onClick={onToggle} className="flex min-h-7 w-full cursor-pointer items-center gap-1.5 text-left text-[12px] text-[var(--ink-secondary)] hover:text-[var(--brand)] max-sm:min-h-10">
        <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        <span className="shrink-0 font-medium text-[var(--ink-muted)]">{label}</span>
        {!expanded && <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--ink-secondary)]">{summaryLine}</span>}
        <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-[12px] text-[var(--brand)]">
          {expanded ? '收起' : '展开'}
          <ChevronRight className={cn('h-3.5 w-3.5 transition-transform duration-150', expanded && 'rotate-90')} />
        </span>
      </button>
      <CollapseMotion open={expanded} triggerRef={triggerRef}>
        <div className="mt-1.5 rounded-[4px] border border-[var(--border-default)]/65 bg-[var(--bg-subtle)]/35 px-2.5 py-2 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">{content}</div>
      </CollapseMotion>
    </div>
  );
}
