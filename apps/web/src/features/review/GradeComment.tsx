import { AlertCircle, ChevronDown, Pencil } from 'lucide-react';
import { QuickCommentChips } from '../batches/QuickCommentChips';
import { MathText } from '@/components/MathText';
import { Button, Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import type { GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';
import type { GradeWrites } from './useGradeWrites';
import type { GradeActions } from './useGradeActions';
import type { GradeEvidence } from './useGradeEvidence';

export function GradeComment({ card, draft, writes, evidence, actions }: {
  card: GradeCardProps;
  draft: GradeDraft;
  writes: GradeWrites;
  evidence: GradeEvidence;
  actions: GradeActions;
}) {
  const { item } = card;
  const {
    commentInput, setCommentInput, commentDirty, setCommentDirty, commentEditing, setCommentEditing,
    commentBoxRef, commentTextareaRef, commentExpanded, setCommentExpanded,
  } = draft;
  const { patchMutation, busy } = writes;
  const { questionTitle, needsReview, sanitizedCommentDisplay, judgment } = evidence;
  const { commitComment, commentLabel, openCommentEditor, handlePickQuickPhrase } = actions;
  return (
    <div
      ref={commentBoxRef}
      onClick={(e) => e.stopPropagation()}
      className={cn(
        needsReview && !commentEditing && !commentDirty
          ? 'rounded-[4px] border border-[var(--verdict-review-border)] border-l-[3px] border-l-[var(--verdict-review)] bg-[var(--bg-subtle)] px-2.5 py-1.5 space-y-1'
          : 'border-t border-[var(--border-default)]/55 pt-1.5 space-y-1',
      )}
      data-slot={needsReview && !commentEditing && !commentDirty ? 'needs-review-focus' : undefined}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {needsReview && !commentEditing && !commentDirty ? (
            <>
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--verdict-review)]" />
              <span className="text-[11.5px] font-semibold text-[var(--verdict-review)]">
                待裁定焦点
              </span>
            </>
          ) : (
            <span className="text-[11.5px] font-medium tracking-wide text-[var(--ink-muted)]">
              {commentLabel}
            </span>
          )}
          {commentDirty && (
            <span className="text-[11.5px] font-medium text-[var(--verdict-review)]">
              · 未保存
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {!commentEditing && !commentDirty && judgment.collapsible && (
            <button
              type="button"
              aria-expanded={commentExpanded}
              onClick={() => setCommentExpanded((v) => !v)}
              className="inline-flex items-center gap-0.5 max-sm:min-h-[40px] text-[11.5px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
            >
              {commentExpanded ? '收起评语' : '完整评语'}
              <ChevronDown
                className={cn('h-3 w-3 transition-transform duration-150', commentExpanded && 'rotate-180')}
              />
            </button>
          )}
          {commentDirty && (
            <Button
              size="sm"
              variant="secondary"
              loading={patchMutation.isPending}
              onClick={commitComment}
              className="h-6 max-sm:min-h-[40px] px-2 text-[11px]"
            >
              保存评语
            </Button>
          )}
          {commentEditing ? (
            <button
              type="button"
              onClick={() => {
                if (commentDirty) commitComment();
                setCommentEditing(false);
              }}
              className="inline-flex items-center max-sm:min-h-[40px] text-[11.5px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
            >
              完成
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={openCommentEditor}
              className="inline-flex items-center gap-1 max-sm:min-h-[40px] text-[11.5px] text-[var(--ink-muted)] hover:text-[var(--brand)] disabled:opacity-40 cursor-pointer"
            >
              <Pencil className="h-3 w-3" />
              编辑评语
            </button>
          )}
        </div>
      </div>

      {!commentEditing && !commentDirty ? (
        <div
          role="button"
          tabIndex={0}
          data-slot="grading-comment-display"
          aria-label={`编辑${questionTitle}评语`}
          onClick={openCommentEditor}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openCommentEditor();
            }
          }}
          className={cn(
            'text-[13.5px] leading-snug transition-colors cursor-text',
            needsReview
              ? 'font-medium text-[var(--ink-primary)]'
              : cn(
                  'border-l-2 pl-2.5 py-0.5',
                  sanitizedCommentDisplay.trim()
                    ? item.verdict === 'correct'
                      ? 'border-[var(--verdict-correct)]/55 text-[var(--ink-primary)] hover:border-[var(--verdict-correct)]'
                      : 'border-[var(--verdict-wrong)]/65 text-[var(--ink-primary)] hover:border-[var(--verdict-wrong)]'
                    : 'border-[var(--border-strong)] text-[var(--ink-muted)] hover:border-[var(--brand)]',
                ),
          )}
        >
          {(() => {
            const showFullComment = commentExpanded && judgment.collapsible;
            const displayComment = showFullComment ? judgment.fullText : judgment.leadText;
            return displayComment ? (
              <MathText text={displayComment} />
            ) : (
              <span className="text-[12.5px]">暂无评语，点击添加教师红笔评语或选用快捷短语…</span>
            );
          })()}
        </div>
      ) : (
        <>
          <Textarea
            ref={commentTextareaRef}
            rows={2}
            disabled={busy}
            value={commentInput}
            onFocus={() => setCommentEditing(true)}
            onChange={(e) => {
              setCommentInput(e.target.value);
              setCommentDirty(true);
              setCommentEditing(true);
            }}
            onBlur={(e) => {
              const nextFocus = e.relatedTarget as Node | null;
              if (nextFocus && commentBoxRef.current?.contains(nextFocus)) return;
              if (commentDirty) {
                commitComment();
              }
              setCommentEditing(false);
            }}
            placeholder="批改评语（输入后失焦自动保存，支持 $LaTeX$ 公式）"
            className="rounded-[4px] sm:text-xs max-sm:text-[16px]"
          />
          <QuickCommentChips disabled={busy} onPick={handlePickQuickPhrase} />
        </>
      )}
    </div>
  );
}
