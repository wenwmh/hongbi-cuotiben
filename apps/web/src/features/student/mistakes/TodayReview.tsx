import { CheckCircle2, ChevronRight, SkipForward } from 'lucide-react';
import { Button } from '@/components/ui/primitives';
import { ContentSoftSwap } from '@/components/ui/motion';
import type { MistakeBook } from './useMistakeBook';
import type { MistakeUpdates } from './useMistakeUpdates';
import { MistakeWorkbookSheet } from './MistakeWorkbookSheet';

export function TodayReview({ book, updates }: { book: MistakeBook; updates: MistakeUpdates }) {
  const { activeMistake, currentUserId, setPinnedDetail } = book;
  const {
    todayFocusSession, todayTotal, todayDone, exitTodayReviewQueue,
    setTodayFocusSession, advanceTodayReview, reviewSkippedTodayItems,
  } = book.today;
  if (!todayFocusSession) return null;
  const todayCurrentReason =
    todayFocusSession && activeMistake ? todayFocusSession.reasons[activeMistake.id] : undefined;

  return (
    <section
      aria-label="今日复习专注模式"
      data-slot="today-review-focus-view"
      className="mx-auto w-full max-w-3xl space-y-3"
    >
      <div
        data-slot="today-review-focus-bar"
        className="space-y-2.5 rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-card)] px-4 py-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono-data text-xs font-semibold text-[var(--ink-primary)]">
              {todayDone
                ? `今日复习 · 已完成 ${todayTotal} / ${todayTotal} 题`
                : `第 ${todayFocusSession.index + 1} / ${todayTotal} 题`}
            </span>
            {todayCurrentReason && !todayDone && (
              <span className="rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--brand-ink)]">
                {todayCurrentReason}
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={exitTodayReviewQueue}
            className="inline-flex min-h-[44px] items-center rounded-[4px] px-2.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] sm:min-h-[34px] cursor-pointer"
          >
            退出队列回到全部错题
          </button>
        </div>

        {todayTotal > 0 && (
          <div
            role="progressbar"
            aria-label="今日复习进度"
            aria-valuemin={0}
            aria-valuemax={todayTotal}
            aria-valuenow={Math.min(todayFocusSession.index + (todayDone ? 0 : 1), todayTotal)}
            className="h-1.5 w-full overflow-hidden rounded-[3px] bg-[var(--progress-empty)]"
          >
            <div
              className="h-full bg-[var(--action-primary)] transition-[width] duration-150"
              style={{
                width: `${Math.round(
                  (Math.min(todayFocusSession.index + (todayDone ? 0 : 1), todayTotal) /
                    todayTotal) *
                    100,
                )}%`,
              }}
            />
          </div>
        )}

        {!todayDone && (
          <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => advanceTodayReview(true)}
              className="min-h-[44px] rounded-[4px] px-3 text-xs sm:min-h-[34px]"
            >
              <SkipForward className="h-3.5 w-3.5" />
              跳过本题
            </Button>
            <Button
              type="button"
              size="sm"
              variant="brand"
              onClick={() => advanceTodayReview(false)}
              className="min-h-[44px] rounded-[4px] bg-[var(--action-primary)] px-3.5 text-xs font-medium text-white hover:bg-[var(--action-primary-hover)]"
            >
              {todayFocusSession.index + 1 >= todayTotal ? '完成本轮复习' : '下一题'}
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}
      </div>

      {todayDone ? (
        <div
          data-slot="today-review-done-card"
          className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-10 text-center"
        >
          <CheckCircle2 className="mx-auto h-7 w-7 text-[var(--verdict-correct)]" />
          <h2 className="mt-2.5 font-display text-lg font-semibold text-[var(--ink-primary)]">
            本轮今日复习已过完
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-secondary)]">
            {todayFocusSession.skippedIds.length > 0
              ? `共跳过 ${todayFocusSession.skippedIds.length} 道暂未作答的题目，可现在回看或先回到全部错题。`
              : '你已完成本轮建议复习队列中的所有题目，可在全部错题目录中按需巩固。'}
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            {todayFocusSession.skippedIds.length > 0 && (
              <Button
                type="button"
                variant="secondary"
                onClick={reviewSkippedTodayItems}
                className="min-h-[44px] rounded-[4px] px-4 text-xs sm:min-h-[38px]"
              >
                回看跳过的 {todayFocusSession.skippedIds.length} 道题
              </Button>
            )}
            <Button
              type="button"
              variant="brand"
              onClick={exitTodayReviewQueue}
              className="min-h-[44px] rounded-[4px] bg-[var(--action-primary)] px-4 text-xs font-semibold text-white hover:bg-[var(--action-primary-hover)]"
            >
              退出队列回到全部错题
            </Button>
          </div>
        </div>
      ) : activeMistake ? (
        <ContentSoftSwap swapKey={`${currentUserId ?? 'anon'}:today:${activeMistake.id}`}>
          <MistakeWorkbookSheet
            key={`${currentUserId ?? 'anon'}:${activeMistake.id}`}
            userId={currentUserId}
            mistake={activeMistake}
            pageIndex={todayFocusSession.index}
            totalCount={todayTotal}
            hideMobileBackBar
            {...updates.sheetActions(activeMistake)}
            onBack={exitTodayReviewQueue}
            onNavigatePrev={
              todayFocusSession.index > 0
                ? () => {
                    setTodayFocusSession((prev) =>
                      prev ? { ...prev, index: Math.max(0, prev.index - 1) } : prev,
                    );
                    setPinnedDetail(null);
                  }
                : undefined
            }
            onNavigateNext={() => advanceTodayReview(false)}
          />
        </ContentSoftSwap>
      ) : null}
    </section>
  );
}
