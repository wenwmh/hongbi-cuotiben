import { useEffect, useRef, useState } from 'react';
import { AnswerSlicePreview } from '@/components/CompositeQuestionView';
import { MathText } from '@/components/MathText';
import { api } from '@/lib/api';
import { masteryLabels } from '../../review/decision';
import { InlineCandidateCards } from '../../review/ReviewCandidateCards';
import { ReviewComparison, RetryRecheck } from '../../review/ReviewComparison';
import { DEFAULT_QUICK_COMMENT_PHRASES } from '../QuickCommentChips';
import { formatScore } from '@/lib/format';
import { CompactPartResultsBar, ReviewActions, ReviewDisputes } from '../CompactReviewEvidence';
import { Button } from '@/components/ui/primitives';
import type { GradeCardProps } from '../../review/gradeCard';
import { GradeHeading } from '../../review/GradeHeading';
import { GradeScoreInput } from '../../review/GradeScoreInput';
import { GradeAnswers } from '../../review/GradeAnswers';
import { GradeComment } from '../../review/GradeComment';
import { GradeSteps } from '../../review/GradeSteps';
import { GradeInk } from '../../review/GradeInk';
import { GradeTools } from '../../review/GradeTools';
import { useGradeDraft } from '../../review/useGradeDraft';
import { useGradeWrites } from '../../review/useGradeWrites';
import { useGradeEvidence } from '../../review/useGradeEvidence';
import { useGradeActions } from '../../review/useGradeActions';
import { useStepEditing } from '../../review/useStepEditing';

/** 单题视图与整卷列表共用草稿、判分、分歧裁决和撤销协议。 */
export function DecisionPanel(card: GradeCardProps) {
  // 未访问的题目无需初始化批改表单。切题后保留已挂载的草稿和在途保存回调。
  const [visited, setVisited] = useState(card.selected);
  useEffect(() => {
    if (card.selected) setVisited(true);
  }, [card.selected]);
  return card.selected || visited ? <DecisionForm {...card} /> : null;
}

function DecisionForm(card: GradeCardProps) {
  const draft = useGradeDraft(card);
  const writes = useGradeWrites(card, draft);
  const evidence = useGradeEvidence(card, draft, writes);
  // 定位有疑点时直接展示警示和原图，让老师在裁定前核对作答区域。
  const hasPositionWarning = Boolean(evidence.positionWarning);
  const [toolsOpen, setToolsOpen] = useState(hasPositionWarning);
  useEffect(() => {
    if (hasPositionWarning) setToolsOpen(true);
  }, [hasPositionWarning]);
  const actions = useGradeActions(card, draft, writes, evidence);
  const steps = useStepEditing(card, draft, writes, evidence);
  const { item, actionHost, advance } = card;
  const { scoreDirty, scoreRef, review, hasUnsavedEdits } = draft;
  const { patchMutation, saving, deciding, busy } = writes;
  const { vMeta, questionTitle, triageFocusSummary } = evidence;
  const controls = useRef<HTMLDivElement>(null);
  const mastery = item.maxScore === 0;
  const score = `${formatScore(item.score)} / ${formatScore(item.maxScore)}`;
  const outcome = mastery ? masteryLabels[item.verdict] : score + ' 分';
  const heading = mastery && item.verdict === 'partial'
    ? { ...evidence, vMeta: { ...vMeta, label: '半对' } } : evidence;
  const { commitScore, pendingReview, needsScore, canConfirm, confirm } = actions;

  // 切题时保留本地状态。失焦保存失败时，原分数和重试入口仍属于原题。
  if (!card.selected && !hasUnsavedEdits && !saving && !deciding) return null;

  return (
    <article
      data-result-card="expanded"
      tabIndex={-1}
      aria-current={card.selected || undefined}
      data-result-id={item.id}
      className="space-y-4 px-4 py-4 sm:px-5"
    >
      <GradeHeading card={card} draft={draft} writes={writes} evidence={heading} />
      <GradeAnswers card={card} draft={draft} evidence={evidence} />
      <div ref={controls} className="flex flex-wrap items-center gap-3 border-y border-[var(--border-default)] py-3">
        <GradeScoreInput card={card} draft={draft} writes={writes} evidence={evidence} actions={actions} />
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

      <GradeComment card={card} draft={draft} writes={writes} evidence={evidence} actions={actions} />

      {!draft.commentEditing && !draft.commentDirty && (
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--ink-secondary)]">
          <span>常用评语</span>
          {DEFAULT_QUICK_COMMENT_PHRASES.slice(0, 3).map(phrase => (
            <button
              key={phrase}
              type="button"
              disabled={busy}
              onClick={() => actions.handlePickQuickPhrase(phrase)}
              className="min-h-8 cursor-pointer border-b border-[var(--border-strong)] hover:text-[var(--brand)] disabled:opacity-50"
            >
              {phrase}
            </button>
          ))}
        </div>
      )}

      {actionHost && (
        <ReviewActions
          host={actionHost}
          title={questionTitle}
          summary={deciding ? `已裁定 ${review.count} / ${review.differences.length}`
            : needsScore ? (mastery ? '请选择掌握情况' : '请先判分') : (pendingReview ? '保留主审 ' : '') + outcome}
          busy={busy}
          disabled={!canConfirm}
          editLabel={mastery ? '改判' : '改分'}
          onEdit={() => {
            if (mastery) controls.current?.querySelector<HTMLButtonElement>('button[aria-keyshortcuts="C"]')?.focus();
            else scoreRef.current?.focus();
          }}
          onConfirm={() => confirm()}
          advance={advance && (!needsScore || deciding)}
        />
      )}
      {evidence.needsReview && (item.reviewPrompt || item.reviewCandidates?.length || item.recheckReason) && (
        <section
          className="space-y-2.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55 p-3.5 text-sm"
          onClick={(e) => e.stopPropagation()}
        >
          {item.reviewPrompt && (
            <div className="text-[14px] font-semibold leading-snug text-[var(--ink-primary)]">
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
      <ReviewDisputes
        item={item}
        review={review}
        disabled={saving || hasUnsavedEdits}
        focus={triageFocusSummary}
        onResolve={confirm}
      />

      <GradeSteps card={card} draft={draft} writes={writes} evidence={evidence} steps={steps} />

      {item.partResults && item.partResults.length > 0 && (
        <CompactPartResultsBar partResults={item.partResults} />
      )}

      {evidence.isObjective && evidence.hasInk && !evidence.deferInk && !toolsOpen && (
        <div>
          <p className="text-[12px] text-[var(--ink-muted)]">正常涂改不扣分</p>
          <AnswerSlicePreview
            src={api.resultSliceUrl(item.id, { cacheBust: item.answerSliceKey || item.updatedAt })}
            label="学生原卷作答与辅助线切片"
            compact
            className="[&_img]:max-h-28"
          />
        </div>
      )}
      <details
        open={toolsOpen}
        className="border-t border-[var(--border-default)] pt-3"
        onToggle={event => setToolsOpen(event.currentTarget.open)}
      >
        <summary className="cursor-pointer py-1 text-[14px] font-medium text-[var(--ink-secondary)]">
          原题、作答区域与更多操作{hasPositionWarning ? ' · 请核对作答位置' : ''}
        </summary>
        <div className="space-y-3 py-2">
          {(!evidence.isObjective || !evidence.hasInk || evidence.deferInk || toolsOpen) && (
            <GradeInk card={card} draft={draft} evidence={evidence} />
          )}
          <GradeTools card={card} draft={draft} writes={writes} evidence={evidence} />
        </div>
      </details>
    </article>
  );
}
