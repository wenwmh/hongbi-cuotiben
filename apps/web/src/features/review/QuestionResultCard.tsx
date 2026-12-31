import { useRef } from 'react';
import { InlineCandidateCards } from './ReviewCandidateCards';
import { ReviewComparison, RetryRecheck } from './ReviewComparison';
import { masteryLabels } from './decision';
import { ChevronDown } from 'lucide-react';
import { MathText } from '@/components/MathText';
import { formatScore } from '@/lib/format';
import { CompactPartResultsBar, ReviewActions, ReviewDisputes } from '../batches/CompactReviewEvidence';
import { Button } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import type { GradeCardProps } from './gradeCard';
import { GradeHeading } from './GradeHeading';
import { GradeScoreInput } from './GradeScoreInput';
import { GradeAnswers } from './GradeAnswers';
import { GradeComment } from './GradeComment';
import { GradeSteps } from './GradeSteps';
import { GradeInk } from './GradeInk';
import { GradeTools } from './GradeTools';
import { useGradeDraft } from './useGradeDraft';
import { useGradeWrites } from './useGradeWrites';
import { useGradeEvidence } from './useGradeEvidence';
import { useGradeActions } from './useGradeActions';
import { useStepEditing } from './useStepEditing';

export { defaultSplitParts, isResultSaving, type GradeWrite, type GradeSaved, type SplitPartDraft } from './gradeCard';
export { isRedundantStemVsComment } from './useGradeEvidence';

/** 题卡：1 键秒改（带 6 秒 Toast 撤销与 Ctrl/⌘+Z 撤销）+ 紧凑摘要行 + 原地拆小问 / 与下题合并 / 删题 / 独立 AI 重批 */
export function QuestionResultCard(card: GradeCardProps) {
  const draft = useGradeDraft(card);
  const writes = useGradeWrites(card, draft);
  const evidence = useGradeEvidence(card, draft, writes);
  const actions = useGradeActions(card, draft, writes, evidence);
  const steps = useStepEditing(card, draft, writes, evidence);
  const { item, selected, actionHost, advance, onSelect } = card;
  const { scoreDirty, scoreRef, review, hasUnsavedEdits } = draft;
  const { patchMutation, saving, deciding, busy, showCompactRow } = writes;
  const { distinctPages, vMeta, questionTitle, needsReview, triageFocusSummary } = evidence;
  const controls = useRef<HTMLDivElement>(null);
  const mastery = item.maxScore === 0;
  const score = `${formatScore(item.score)} / ${formatScore(item.maxScore)}`;
  const outcome = mastery ? masteryLabels[item.verdict] : score + ' 分';
  const heading = mastery && item.verdict === 'partial'
    ? { ...evidence, vMeta: { ...vMeta, label: '半对' } } : evidence;
  const { commitScore, pendingReview, needsScore, canConfirm, confirm } = actions;

  if (showCompactRow) {
    const pageLabel =
      distinctPages.length > 1
        ? `P${distinctPages[0]}-${distinctPages[distinctPages.length - 1]}`
        : `P${distinctPages[0] ?? '—'}`;
    return (
      <div
        role="button"
        tabIndex={0}
        data-compact-row="true"
        data-result-id={item.id}
        aria-label={`展开${questionTitle}（${pageLabel}，${mastery ? outcome : vMeta.label + '，' + outcome}）`}
        onClick={onSelect}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelect();
          }
        }}
        className="group flex min-w-0 items-center justify-between gap-2 px-5 py-2.5 text-xs transition-colors hover:bg-[var(--bg-subtle)]/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)] cursor-pointer"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <span title={questionTitle} className="w-24 shrink-0 truncate whitespace-nowrap font-display text-[14.5px] font-semibold tabular-nums text-[var(--ink-primary)]">
            {questionTitle}
          </span>
          <span className="shrink-0 whitespace-nowrap font-mono-data text-[12px] tabular-nums text-[var(--ink-muted)]">
            {pageLabel}
          </span>
          <span
            className={cn(
              'truncate whitespace-nowrap text-[12px] font-medium',
              vMeta.tone === 'correct'
                ? 'text-[var(--verdict-correct)]'
                : vMeta.tone === 'wrong'
                  ? 'text-[var(--verdict-wrong)]'
                  : 'text-[var(--verdict-review)]',
            )}
          >
            {mastery ? outcome : vMeta.symbol + ' ' + vMeta.label}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          {!mastery && <span className="min-w-16 whitespace-nowrap text-right font-mono-data text-[13.5px] font-semibold tabular-nums text-[var(--ink-primary)]">
            {score}
          </span>}
          <span className="inline-flex items-center gap-0.5 whitespace-nowrap text-[12px] text-[var(--ink-muted)] group-hover:text-[var(--brand)]">
            展开
            <ChevronDown className="h-3 w-3" />
          </span>
        </div>
      </div>
    );
  }

  return (
    <article
      onFocusCapture={(event) => {
        // 子控件会阻止 click 冒泡，键盘聚焦时也要同步右栏选题与左侧原卷。排除 Portal 内控件。
        if (!selected && event.currentTarget.contains(event.target)) onSelect();
      }}
      onClickCapture={(event) => {
        // 部分触屏浏览器点击按钮不会先聚焦。
        if (!selected && event.currentTarget.contains(event.target as Node)) onSelect();
      }}
      onClick={onSelect}
      data-result-card="expanded"
      tabIndex={-1}
      aria-current={selected || undefined}
      data-result-id={item.id}
      className={cn(
        'relative space-y-2 px-3.5 py-2.5 transition-colors duration-150 cursor-pointer',
        selected
          ? 'bg-[var(--brand-tint)]/35 shadow-[inset_3px_0_0_var(--brand)]'
          : needsReview
            ? 'bg-[var(--bg-subtle)] shadow-[inset_3px_0_0_var(--verdict-review)] hover:bg-[var(--bg-canvas)]'
            : 'hover:bg-[var(--bg-subtle)]/40',
      )}
    >
      {(() => {
        const hasCandidateFlow = needsReview && !deciding && (item.reviewCandidates?.length ?? 0) >= 2;
        const showDistinctPrompt = Boolean(
          item.reviewPrompt &&
            (!evidence.sanitizedCommentDisplay.trim() ||
              !evidence.sanitizedCommentDisplay.includes(item.reviewPrompt.replace(/^请核对：/, '').slice(0, 12))),
        );
        return (
          <>
            <div ref={!hasCandidateFlow ? controls : undefined} className="flex flex-wrap items-center justify-between gap-2.5">
              <GradeHeading card={card} draft={draft} writes={writes} evidence={heading} />
              {!hasCandidateFlow && (
                <GradeScoreInput card={card} draft={draft} writes={writes} evidence={evidence} actions={actions} />
              )}
            </div>

            {patchMutation.isError && scoreDirty && patchMutation.variables.body.score !== undefined && (
              <div role="alert" className="flex items-center justify-between text-xs text-[var(--verdict-wrong)]">
                得分未保存，已保留输入
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => {
                    e.stopPropagation();
                    commitScore();
                  }}
                >
                  重试保存
                </Button>
              </div>
            )}

            <GradeAnswers card={card} draft={draft} evidence={evidence} />
            {hasCandidateFlow ? (
              <>
                <section className="space-y-2.5 rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--bg-surface)]/80 p-3 text-sm" onClick={(e) => e.stopPropagation()}>
                  <GradeComment card={card} draft={draft} writes={writes} evidence={evidence} actions={actions} />
                  {showDistinctPrompt && item.reviewPrompt && (
                    <div className="text-xs font-medium leading-snug text-[var(--ink-secondary)]">
                      <MathText text={item.reviewPrompt} />
                    </div>
                  )}
                  <InlineCandidateCards
                    item={item}
                    disabled={!canConfirm}
                    onSelect={(option) => confirm(option)}
                  />
                  <RetryRecheck item={item} disabled={busy || hasUnsavedEdits || Boolean(item.reviewState && item.reviewState !== 'pending')} />
                  {item.recheck && <ReviewComparison item={item} />}
                </section>
                <div ref={controls} className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)]/65 px-3 py-2">
                  <span className="text-xs text-[var(--ink-muted)]">或手动自定义分数：</span>
                  <GradeScoreInput card={card} draft={draft} writes={writes} evidence={evidence} actions={actions} />
                </div>
              </>
            ) : (
              <>
                <GradeComment card={card} draft={draft} writes={writes} evidence={evidence} actions={actions} />
                {needsReview && (item.reviewPrompt || item.reviewCandidates?.length || item.recheckReason) && (
                  <section className="space-y-2.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55 p-3 text-sm" onClick={(e) => e.stopPropagation()}>
                    {item.reviewPrompt && (
                      <div className="text-[13.5px] font-semibold leading-snug text-[var(--ink-primary)]">
                        <MathText text={item.reviewPrompt} />
                      </div>
                    )}
                    {!deciding && (
                      <InlineCandidateCards
                        item={item}
                        disabled={!canConfirm}
                        onSelect={(option) => confirm(option)}
                      />
                    )}
                    <RetryRecheck item={item} disabled={busy || hasUnsavedEdits || Boolean(item.reviewState && item.reviewState !== 'pending')} />
                    {item.recheck && <ReviewComparison item={item} />}
                  </section>
                )}
              </>
            )}

            {actionHost && (
              <ReviewActions
                host={actionHost}
                title={questionTitle}
                summary={deciding ? `已裁定 ${review.count} / ${review.differences.length}`
                  : needsScore ? (mastery ? '请选择掌握情况' : '请先判分')
                  : hasCandidateFlow ? `点选上方方案卡，或按 ${outcome} 确认`
                  : (pendingReview ? '保留主审 ' : '') + outcome}
                busy={busy}
                disabled={!canConfirm}
                editLabel={hasCandidateFlow ? '' : mastery ? '改判' : '改分'}
                onEdit={() => {
                  if (mastery) controls.current?.querySelector<HTMLButtonElement>('button[aria-keyshortcuts="C"]')?.focus();
                  else scoreRef.current?.focus();
                }}
                onConfirm={() => confirm()}
                advance={advance && (!needsScore || deciding)}
              />
            )}
          </>
        );
      })()}
      <ReviewDisputes
        item={item}
        review={review}
        disabled={saving || hasUnsavedEdits}
        focus={triageFocusSummary}
        onResolve={confirm}
      />

      <GradeSteps card={card} draft={draft} writes={writes} evidence={evidence} steps={steps} />

      {/* 4. 复合大题分小问得分胶囊条（默认收拢单行，按需展开明细） */}
      {item.partResults && item.partResults.length > 0 && (
        <CompactPartResultsBar partResults={item.partResults} />
      )}

      <GradeInk card={card} draft={draft} evidence={evidence} />
      <GradeTools card={card} draft={draft} writes={writes} evidence={evidence} />
    </article>
  );
}
