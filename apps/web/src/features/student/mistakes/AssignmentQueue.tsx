import { Link } from 'react-router-dom';
import { ArrowLeft, BookMarked, CheckCircle2, ChevronRight, SkipForward } from 'lucide-react';
import { Button, Spinner, cn } from '@/components/ui/primitives';
import { ContentSoftSwap } from '@/components/ui/motion';
import { deriveMistakeLearningState, getMistakeLearningStateMeta } from '../mistakeLearningState';
import type { MistakeBook } from './useMistakeBook';
import type { MistakeUpdates } from './useMistakeUpdates';
import { MistakeWorkbookSheet } from './MistakeWorkbookSheet';

export function AssignmentQueue({ book, updates }: { book: MistakeBook; updates: MistakeUpdates }) {
  const {
    assignmentBackPath, assignmentQueueMistakes, assignmentCompletedCount, assignmentQueueIndex,
    setAssignmentQueueIndex, assignmentSkippedIds, setAssignmentSkippedIds, exitAssignmentQueue,
    sources, isLoading, currentUserId, activeMistake, attemptFocus, setPinnedDetail,
  } = book;
  const { mistakesQuery } = book.search;

  return (
    <section
      aria-label="本次作业订正队列"
      data-slot="assignment-queue-view"
      className="mx-auto w-full max-w-3xl space-y-3"
    >
      <div
        data-slot="assignment-queue-bar"
        className="space-y-2.5 rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-card)] px-4 py-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link
            to={assignmentBackPath}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 text-xs font-medium text-[var(--brand-ink)] transition-colors hover:border-[var(--border-strong)] sm:min-h-[34px]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            本次作业订正 · 返回成绩单
          </Link>
          <button
            type="button"
            onClick={exitAssignmentQueue}
            className="inline-flex min-h-[44px] items-center rounded-[4px] px-2.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] sm:min-h-[34px] cursor-pointer"
          >
            查看全部错题
          </button>
        </div>

        {!isLoading && sources.missing.length > 0 && (
          <p role="alert" className="text-sm text-[var(--verdict-wrong)]">
            {sources.missing.length} 个结果未能匹配错题。
            {sources.error && <Button className="min-h-[44px]" onClick={() => void sources.retry()}>重试</Button>}
          </p>
        )}
        {assignmentQueueMistakes.length > 0 && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-mono-data font-semibold text-[var(--ink-primary)]">
                本次作业订正队列（
                {Math.min(assignmentQueueIndex + 1, assignmentQueueMistakes.length)} /{' '}
                {assignmentQueueMistakes.length}）
              </span>
              <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                已处理 {assignmentCompletedCount} / {assignmentQueueMistakes.length} 题
              </span>
            </div>
            <div
              role="progressbar"
              aria-label="本次作业订正队列进度"
              aria-valuemin={1}
              aria-valuemax={assignmentQueueMistakes.length}
              aria-valuenow={Math.min(
                assignmentQueueIndex + 1,
                assignmentQueueMistakes.length,
              )}
              className="h-1.5 w-full overflow-hidden rounded-[3px] bg-[var(--progress-empty)]"
            >
              <div
                className="h-full bg-[var(--action-primary)] transition-[width] duration-150"
                style={{
                  width: `${Math.round(
                    ((Math.min(assignmentQueueIndex + 1, assignmentQueueMistakes.length)) /
                      assignmentQueueMistakes.length) *
                      100,
                  )}%`,
                }}
              />
            </div>

            {/* 队列内单题快速切换 + 下一题 / 跳过本题 */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {assignmentQueueMistakes.map((item, idx) => {
                  const st = deriveMistakeLearningState(item);
                  const active = idx === assignmentQueueIndex;
                  const done = st === 'ai_passed' || st === 'self_mastered';
                  const unchecked = st === 'submitted_unchecked';
                  const skipped = !done && !unchecked && assignmentSkippedIds.includes(item.id);
                  const label = item.source?.questionNo
                    ? `第 ${item.source.questionNo} 题`
                    : `第 ${idx + 1} 题`;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-current={active ? 'step' : undefined}
                      onClick={() => {
                        setAssignmentQueueIndex(idx);
                        setPinnedDetail(null);
                      }}
                      className={cn(
                        'inline-flex min-h-[44px] items-center gap-1 rounded-[3px] border px-2 text-[12px] font-medium transition-colors cursor-pointer',
                        'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)]',
                        done && 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]',
                        unchecked && getMistakeLearningStateMeta(st).badgeClass,
                        active && 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]',
                      )}
                    >
                      <span>{label}</span>
                      {done && <CheckCircle2 className="h-3 w-3" />}
                      {unchecked && <span>待 AI 复查</span>}
                      {skipped && <span>已跳过</span>}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={assignmentQueueIndex >= assignmentQueueMistakes.length - 1}
                  onClick={() => {
                    const cur = assignmentQueueMistakes[assignmentQueueIndex];
                    if (cur && !assignmentSkippedIds.includes(cur.id)) {
                      setAssignmentSkippedIds((prev) => [...prev, cur.id]);
                    }
                    setAssignmentQueueIndex((idx) =>
                      Math.min(assignmentQueueMistakes.length - 1, idx + 1),
                    );
                    setPinnedDetail(null);
                  }}
                  className="min-h-[44px] rounded-[4px] px-2.5 text-xs sm:min-h-[34px]"
                >
                  <SkipForward className="h-3.5 w-3.5" />
                  跳过本题
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="brand"
                  disabled={assignmentQueueIndex >= assignmentQueueMistakes.length - 1}
                  onClick={() => {
                    setAssignmentQueueIndex((idx) =>
                      Math.min(assignmentQueueMistakes.length - 1, idx + 1),
                    );
                    setPinnedDetail(null);
                  }}
                  className="min-h-[44px] rounded-[4px] bg-[var(--action-primary)] px-3 text-xs text-white hover:bg-[var(--action-primary-hover)]"
                >
                  下一题
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          </>
        )}
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] py-12 text-xs text-[var(--ink-secondary)]">
          <Spinner className="mr-2 h-3.5 w-3.5" />
          正在加载本次作业订正队列…
        </div>
      ) : mistakesQuery.isError ? (
        <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-8 text-center">
          <p className="text-xs text-[var(--verdict-wrong)]">
            加载错题失败：{(mistakesQuery.error as Error).message}
          </p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-3 min-h-[44px]"
            onClick={() => void mistakesQuery.refetch()}
          >
            重试
          </Button>
        </div>
      ) : activeMistake ? (
        <ContentSoftSwap swapKey={`${currentUserId ?? 'anon'}:asgn:${activeMistake.id}`}>
          <MistakeWorkbookSheet
            key={`${currentUserId ?? 'anon'}:${activeMistake.id}`}
            userId={currentUserId}
            mistake={activeMistake}
            focus={attemptFocus}
            pageIndex={assignmentQueueIndex}
            totalCount={assignmentQueueMistakes.length}
            hideMobileBackBar
            {...updates.sheetActions(activeMistake)}
            onBack={exitAssignmentQueue}
            onNavigatePrev={
              assignmentQueueIndex > 0
                ? () => {
                    setAssignmentQueueIndex((idx) => Math.max(0, idx - 1));
                    setPinnedDetail(null);
                  }
                : undefined
            }
            onNavigateNext={
              assignmentQueueIndex < assignmentQueueMistakes.length - 1
                ? () => {
                    setAssignmentQueueIndex((idx) =>
                      Math.min(assignmentQueueMistakes.length - 1, idx + 1),
                    );
                    setPinnedDetail(null);
                  }
                : undefined
            }
          />
        </ContentSoftSwap>
      ) : (
        <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-12 text-center">
          <BookMarked className="mx-auto h-6 w-6 text-[var(--ink-muted)]" />
          <p className="mt-2.5 font-display text-sm font-semibold text-[var(--ink-primary)]">
            暂未在错题本中找到该作业队列对应的题目
          </p>
          <p className="mt-1 text-xs text-[var(--ink-muted)]">
            可返回成绩单核对或切换查看全部错题。
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <Link
              to={assignmentBackPath}
              className="inline-flex min-h-[44px] items-center rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 text-xs font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]"
            >
              返回成绩单
            </Link>
            <Button
              type="button"
              variant="brand"
              onClick={exitAssignmentQueue}
              className="min-h-[44px] rounded-[4px] bg-[var(--action-primary)] px-3.5 text-xs text-white hover:bg-[var(--action-primary-hover)]"
            >
              查看全部错题
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
