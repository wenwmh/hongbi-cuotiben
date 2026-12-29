import { CheckCircle2, ListChecks } from 'lucide-react';
import { StudentHistoryControls } from '../StudentHistoryControls';
import { Button, cn } from '@/components/ui/primitives';
import type { MistakeBook } from './useMistakeBook';

export function MistakeBookHeader({ book }: { book: MistakeBook }) {
  const {
    source, mobileDetailOpen, inFocusMode, isLoading, resetFocus, inAssignmentQueue,
    sources, deepLinkMistakeId, deepLinkQuestionResultId, deepMatch,
  } = book;
  const {
    mistakes, rawMistakes, mistakesQuery, range, setRange, filter, searchInput,
    imageSearchState, todayReviewQueue, stateSummary,
  } = book.search;
  const { startTodayReviewQueue } = book.today;
  const showTodayReviewCard =
    !inFocusMode &&
    !imageSearchState &&
    filter === 'all' &&
    !searchInput.trim() &&
    !isLoading &&
    !mistakesQuery.isError &&
    rawMistakes.length > 0;

  const todayBreakdownParts = [
    stateSummary.needsRevisionCount && stateSummary.needsRevisionCount + ' 道仍需完善',
    stateSummary.unattemptedCount && stateSummary.unattemptedCount + ' 道未尝试',
    stateSummary.dueReviewCount && stateSummary.dueReviewCount + ' 道到期复盘',
  ].filter(Boolean);

  return (
    <>
      {!isLoading && !mistakesQuery.isError && !inAssignmentQueue && (deepLinkMistakeId || deepLinkQuestionResultId) && !deepMatch && (
        <div role="alert" className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-4 text-sm">
          {sources.error ? '未能加载历史作答' : '未找到这道错题，请核对成绩单或返回列表。'}
          {sources.error && <Button className="min-h-[44px]" onClick={() => void sources.retry()}>重试</Button>}
          <Button className="min-h-[44px]" onClick={resetFocus}>返回错题列表</Button>
        </div>
      )}
      {/* 练习册题头（手机进入单页订正或专注队列时退场让位于单页纸眉/队列栏） */}
      <header
        className={cn(
          'flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-[var(--border-default)] pb-3',
          (mobileDetailOpen || inFocusMode) && 'hidden md:flex',
        )}
      >
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)] sm:text-[22px]">
            个人错题本
          </h1>
          <span className="text-xs text-[var(--ink-muted)]">
            活页索引 · 一页一题专注订正
          </span>
        </div>

        {!isLoading && !mistakesQuery.isError && (
          <p
            data-slot="mistakes-header-summary"
            className="font-mono-data text-xs text-[var(--ink-secondary)]"
          >
            {imageSearchState ? (
              <>
                同类检索{' '}
                <strong className="font-semibold text-[var(--brand-ink)]">
                  {mistakes.length}
                </strong>{' '}
                题
              </>
            ) : filter === 'all' && !searchInput.trim() ? (
              <>
                共{' '}
                <strong className="font-semibold text-[var(--ink-primary)]">
                  {stateSummary.total}
                </strong>{' '}
                题{' · '}待复习 / 需完善{' '}
                <strong
                  data-slot="pending-review-count"
                  className={cn(
                    'font-semibold',
                    stateSummary.pendingReviewCount > 0
                      ? 'text-[var(--verdict-wrong)]'
                      : 'text-[var(--verdict-correct)]',
                  )}
                >
                  {stateSummary.pendingReviewCount}
                </strong>
              </>
            ) : (
              <>
                当前筛选{' '}
                <strong className="font-semibold text-[var(--ink-primary)]">
                  {mistakes.length}
                </strong>{' '}
                题
              </>
            )}
          </p>
        )}
      </header>

      <div hidden={inFocusMode} className={mobileDetailOpen ? 'hidden md:block' : undefined}>
        <StudentHistoryControls
          scope={{ ...range, source }}
          mistakes={mistakes}
          loading={isLoading || mistakesQuery.isError}
          onChange={next => {
            resetFocus();
            setRange(next);
          }}
        />
      </div>
      {/* 今日复习建议 */}
      {showTodayReviewCard && (
        <section
          aria-label="今日建议复习"
          data-slot="today-review-card"
          className={cn(
            'rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-card)] px-4 py-3.5',
            mobileDetailOpen && 'hidden md:block',
          )}
        >
          {todayReviewQueue.length > 0 ? (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ListChecks className="h-4 w-4 shrink-0 text-[var(--ink-primary)]" />
                  <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                    今天建议复习 {todayReviewQueue.length} 道
                  </h2>
                </div>
                <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
                  优先练还没完全掌握的题
                  {todayBreakdownParts.length > 0
                    ? ` · ${todayBreakdownParts.join(' · ')}`
                    : ''}
                </p>
              </div>
              <Button
                type="button"
                variant="brand"
                onClick={startTodayReviewQueue}
                className="min-h-[44px] w-full shrink-0 rounded-[4px] bg-[var(--action-primary)] px-4 text-xs font-semibold text-white hover:bg-[var(--action-primary-hover)] sm:w-auto"
              >
                开始今日复习（{todayReviewQueue.length} 道）
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--verdict-correct)]" />
                <p className="text-xs font-medium text-[var(--ink-primary)]">
                  今天没有待复习错题，可随时在下方目录按需巩固。
                </p>
              </div>
              <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                自评已掌握 {stateSummary.selfMasteredCount} / {stateSummary.total}
              </span>
            </div>
          )}
        </section>
      )}
    </>
  );
}
