import type { ErrorTag } from '@hongbi/schema';
import { ShieldCheck } from 'lucide-react';
import { ERROR_TAG_OPTIONS, formatScore, getErrorTagMeta } from '@/lib/format';
import { Badge, Select } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import type { GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';
import type { GradeWrites } from './useGradeWrites';
import type { GradeEvidence } from './useGradeEvidence';

const ERROR_TAG_SELECT_OPTIONS = [{ value: '', label: '未标注' }, ...ERROR_TAG_OPTIONS];

export function GradeHeading({ card, draft, writes, evidence }: {
  card: GradeCardProps;
  draft: GradeDraft;
  writes: GradeWrites;
  evidence: GradeEvidence;
}) {
  const { item, selected, currentPage, onJumpPage } = card;
  const { review } = draft;
  const { patchMutation, busy } = writes;
  const { distinctPages, vMeta, sMeta, needsReview, questionTitle, showErrorTagSelector, activeErrorTag } = evidence;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-display text-[17px] sm:text-[18px] font-bold tracking-tight text-[var(--ink-primary)]">
        {questionTitle}
      </span>
      {distinctPages.length > 1 ? (
        <div className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
          {distinctPages.map((p) => {
            const activePage = selected && currentPage === p;
            return (
              <button
                key={p}
                type="button"
                aria-label={`${questionTitle}跳转到第 ${p} 页`}
                aria-pressed={activePage}
                onClick={() => onJumpPage(p)}
                className={cn(
                  'border-b px-1 font-mono-data text-[12px] leading-tight transition-colors cursor-pointer',
                  activePage
                    ? 'border-[var(--brand)] font-semibold text-[var(--brand)]'
                    : 'border-transparent text-[var(--ink-muted)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
                )}
              >
                P{p}
              </button>
            );
          })}
        </div>
      ) : distinctPages.length === 1 && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onJumpPage(distinctPages[0]);
          }}
          title={`定位到原卷第 ${distinctPages[0]} 页`}
          className="border-b border-transparent px-0.5 font-mono-data text-[12px] leading-tight text-[var(--ink-muted)] hover:border-[var(--brand)] hover:text-[var(--brand)] cursor-pointer"
        >
          P{distinctPages[0]}
        </button>
      )}
      {needsReview ? (
        <>
          <Badge tone="review" pulse={sMeta.pulse}>
            {item.status === 'regrading' ? sMeta.label : '待裁定'}
          </Badge>
          {item.score !== null && item.maxScore > 0 && item.verdict !== 'review' && (
            <span className="font-mono-data text-xs text-[var(--ink-muted)]">
              AI 暂拟 {formatScore(item.score)}/{formatScore(item.maxScore)} 分
            </span>
          )}
        </>
      ) : (
        <>
          <span
            className={cn(
              'text-[12.5px] font-semibold',
              vMeta.tone === 'correct'
                ? 'text-[var(--verdict-correct)]'
                : vMeta.tone === 'wrong'
                  ? 'text-[var(--verdict-wrong)]'
                  : 'text-[var(--verdict-review)]',
            )}
          >
            {vMeta.symbol} {vMeta.label}
          </span>
          {item.status !== 'ok' && (
            <Badge tone={sMeta.tone} pulse={sMeta.pulse}>
              {sMeta.label}
            </Badge>
          )}
        </>
      )}
      {item.teacherOverridden && (
        <span className="text-[12px] text-[var(--ink-muted)]">已人工改判</span>
      )}
      {item.recheck?.status === 'agreed' && !review.differences.length && (
        <span
          title="自动复核核验一致"
          className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--verdict-correct)]"
        >
          <ShieldCheck className="h-3 w-3" />
          复核一致
        </span>
      )}
      {item.recheck?.status === 'adopted_primary' && (
        <span className="text-[12px] text-[var(--ink-muted)]">已采纳主审</span>
      )}
      {item.recheck?.status === 'adopted_recheck' && (
        <span className="text-[12px] text-[var(--brand)]">已采纳复核</span>
      )}

      {showErrorTagSelector && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="inline-flex items-center"
          title="点击原地切换本题错因标签"
        >
          <Select
            aria-label="错因标签"
            size="sm"
            value={activeErrorTag}
            placeholder="未标注"
            options={ERROR_TAG_SELECT_OPTIONS}
            disabled={busy}
            onValueChange={(val) => {
              const nextTag = (val || null) as ErrorTag | null;
              if (nextTag === (item.errorTag ?? null)) return;
              patchMutation.mutate({
                targetSubmissionId: item.submissionId,
                targetResultId: item.id,
                questionNo: item.questionNo,
                body: { errorTag: nextTag },
                allowUndo: true,
                label: nextTag
                  ? `${questionTitle}错因已标为「${getErrorTagMeta(nextTag)?.label ?? nextTag}」`
                  : `已清除${questionTitle}错因标签`,
              });
            }}
            className={cn(
              'h-6 max-sm:min-h-[40px] w-auto min-w-[92px] max-w-[144px] rounded-[3px] px-2 text-[12px] font-medium',
              activeErrorTag
                ? 'border-[var(--verdict-wrong-border)] bg-[var(--bg-subtle)] text-[var(--verdict-wrong)]'
                : 'border-[var(--border-default)] bg-transparent text-[var(--ink-secondary)]',
            )}
          />
        </div>
      )}
    </div>
  );
}
