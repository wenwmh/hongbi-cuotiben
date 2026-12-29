import { useSearchParams } from 'react-router-dom';
import { X } from 'lucide-react';
import { mistakeSources, type MistakeSourceFilter } from '@/lib/studentApi';
import { Button, cn } from '@/components/ui/primitives';
import { ContentSoftSwap } from '@/components/ui/motion';
import '../mistakes/student.css';
import { useMistakeBook } from './mistakes/useMistakeBook';
import { useMistakeUpdates } from './mistakes/useMistakeUpdates';
import { MistakeBookHeader } from './mistakes/MistakeBookHeader';
import { AssignmentQueue } from './mistakes/AssignmentQueue';
import { TodayReview } from './mistakes/TodayReview';
import { MistakeSearchControls } from './mistakes/MistakeSearchControls';
import { MistakeList } from './mistakes/MistakeList';
import { MistakeWorkbookSheet } from './mistakes/MistakeWorkbookSheet';

export function StudentMistakesPage() {
  const [params] = useSearchParams();
  const raw = params.get('source');
  const source = mistakeSources.find((value) => value === raw);
  return <StudentMistakesBook key={source} source={source} />;
}

function StudentMistakesBook({ source }: { source?: MistakeSourceFilter }) {
  const book = useMistakeBook(source);
  const updates = useMistakeUpdates(book);
  const {
    activeMistake, activeIndex, currentUserId, attemptFocus, isLoading, mobileDetailOpen,
    setMobileDetailOpen, setPinnedDetail, clearDeepLinkParams, resetFocus,
  } = book;
  const { mistakes } = book.search;
  const { bgRecheckNotice, setBgRecheckNotice, openMistake, sheetActions } = updates;

  return (
    <div className="hb-student-book mx-auto w-full max-w-5xl space-y-4">
      <MistakeBookHeader book={book} />
      {book.inAssignmentQueue ? (
        <AssignmentQueue book={book} updates={updates} />
      ) : book.today.todayFocusSession ? (
        <TodayReview book={book} updates={updates} />
      ) : (
        <div className="md:grid md:grid-cols-[288px_minmax(0,1fr)] md:items-start md:gap-6 lg:grid-cols-[312px_minmax(0,1fr)]">
          {/* 左侧：活页夹索引目录栏 */}
          <aside
            aria-label="错题活页索引"
            className={cn('min-w-0 space-y-3', mobileDetailOpen && 'hidden md:block')}
          >
            <MistakeSearchControls search={book.search} resetFocus={resetFocus} />
            <MistakeList book={book} openMistake={openMistake} />
          </aside>

          {/* 右侧：错题详情 */}
          <div className={cn('min-w-0 space-y-2.5', !mobileDetailOpen && 'hidden md:block')}>
            {bgRecheckNotice && (
              <div
                role="status"
                data-slot="bg-recheck-notice"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/80 px-3.5 py-2 text-xs text-[var(--ink-primary)]"
              >
                <span>
                  「<strong className="font-medium">{bgRecheckNotice.title}</strong>」AI 复批已完成（
                  {bgRecheckNotice.verdictLabel}）
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="min-h-[44px] px-2.5 text-[12px]"
                    onClick={() => openMistake(bgRecheckNotice.mistakeId)}
                  >
                    查看该题
                  </Button>
                  <button
                    type="button"
                    aria-label="关闭复批完成提示"
                    onClick={() => setBgRecheckNotice(null)}
                    className="inline-flex h-11 w-11 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}

            {activeMistake ? (
              <ContentSoftSwap swapKey={`${currentUserId ?? 'anon'}:${activeMistake.id}`}>
                <MistakeWorkbookSheet
                  key={`${currentUserId ?? 'anon'}:${activeMistake.id}`}
                  userId={currentUserId}
                  mistake={activeMistake}
                  focus={attemptFocus}
                  pageIndex={activeIndex}
                  totalCount={mistakes.length}
                  hiddenOnMobile={!mobileDetailOpen}
                  {...sheetActions(activeMistake)}
                  onBack={() => {
                    setMobileDetailOpen(false);
                    setPinnedDetail(null);
                    clearDeepLinkParams();
                  }}
                  onNavigatePrev={
                    activeIndex > 0 ? () => openMistake(mistakes[activeIndex - 1].id) : undefined
                  }
                  onNavigateNext={
                    activeIndex < 0
                      ? mistakes.length > 0
                        ? () => openMistake(mistakes[0].id)
                        : undefined
                      : activeIndex < mistakes.length - 1
                        ? () => openMistake(mistakes[activeIndex + 1].id)
                        : undefined
                  }
                />
              </ContentSoftSwap>
            ) : (
              !isLoading && (
                <div className="hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-8 py-20 text-center md:block">
                  <p className="font-display text-base text-[var(--ink-secondary)]">
                    从左侧活页索引选择一道错题，即可在单页纸上专注复盘与订正
                  </p>
                </div>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}
