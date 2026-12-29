import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '@/components/ui/utils';
import { requiresReview } from '../CompactReviewEvidence';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

const windowSize = 5;

export function QuestionNav({ model }: { model: GradeWorkspaceModel }) {
  const { selectedResultId, filteredResults, selectResult } = model.selection;
  const {
    dirtyResultIdsRef, setPendingLeaveTarget, selectionOriginRef, setFocusAnchorSeq, setSelectionScrollSeq,
  } = model.route;
  const current = filteredResults.findIndex(item => item.id === selectedResultId);
  if (current < 0 || filteredResults.length < 2) return null;

  const first = Math.max(0, Math.min(current - 2, filteredResults.length - windowSize));
  const goTo = (index: number) => {
    const next = filteredResults[index];
    if (!next || !selectedResultId || next.id === selectedResultId) return;
    if (dirtyResultIdsRef.current.has(selectedResultId)) {
      setPendingLeaveTarget({ kind: 'question', currentId: selectedResultId, nextId: next.id });
      return;
    }
    selectionOriginRef.current = 'mouse';
    selectResult(next.id);
    setFocusAnchorSeq(n => n + 1);
    setSelectionScrollSeq(n => n + 1);
  };

  return (
    <nav aria-label="题号导航" className="flex items-center gap-2 border-t border-[var(--border-default)] pt-2">
      <button type="button" disabled={current === 0} onClick={() => goTo(current - 1)}
        className="inline-flex min-h-9 shrink-0 cursor-pointer items-center disabled:opacity-40">
        <ChevronLeft size={15} />上一题
      </button>
      <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
        {filteredResults.slice(first, first + windowSize).map((item, index) => {
          const selected = item.id === selectedResultId;
          const pending = requiresReview(item);
          const number = item.questionNo?.trim() || first + index + 1;
          return (
            <button
              type="button"
              key={item.id}
              aria-current={selected ? 'step' : undefined}
              aria-label={`切换到第 ${number} 题${pending ? '，待复核' : ''}`}
              onClick={() => goTo(first + index)}
              className={cn(
                'min-h-9 min-w-7 flex-1 cursor-pointer whitespace-nowrap border-b-2 border-transparent font-mono-data text-[14px] hover:bg-[var(--bg-subtle)]',
                pending && 'text-[var(--verdict-review)]',
                selected && 'border-[var(--brand)] bg-[var(--bg-subtle)] font-bold',
              )}
            >
              {number}
            </button>
          );
        })}
      </div>
      <button type="button" disabled={current === filteredResults.length - 1} onClick={() => goTo(current + 1)}
        className="inline-flex min-h-9 shrink-0 cursor-pointer items-center disabled:opacity-40">
        下一题<ChevronRight size={15} />
      </button>
    </nav>
  );
}
