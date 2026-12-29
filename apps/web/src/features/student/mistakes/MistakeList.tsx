import { BookMarked, ChevronRight, Clock, Star } from 'lucide-react';
import type { StudentMistakeView } from '@hongbi/schema';
import { type EnrichedStudentMistakeView } from '@/lib/studentApi';
import { getReviewReminder, matchTierBadgeClass, splitHighlightSegments } from '@/lib/mistakesApi';
import { Button, Spinner, cn } from '@/components/ui/primitives';
import { ContentSoftSwap } from '@/components/ui/motion';
import { formatMathSummaryText } from '@/components/MathText';
import { deriveMistakeLearningState, getMistakeLearningStateMeta } from '../mistakeLearningState';
import type { MistakeBook } from './useMistakeBook';

function renderHighlighted(text: string, terms?: readonly string[]) {
  const segments = splitHighlightSegments(text, terms);
  if (segments.length === 1 && !segments[0].hit) return text;
  return segments.map((seg, i) =>
    seg.hit ? (
      <mark
        key={i}
        className="rounded-[2px] bg-[var(--brand-tint)] px-0.5 text-[var(--brand-ink)]"
      >
        {seg.text}
      </mark>
    ) : (
      <span key={i}>{seg.text}</span>
    ),
  );
}

function formatSourceSummary(source: StudentMistakeView['source']): string {
  if (!source) return '自主收录错题';
  const parts: string[] = [];
  if (source.questionNo) parts.push(`第 ${source.questionNo} 题`);
  if (source.assignmentTitle) parts.push(source.assignmentTitle);
  else if (source.className) parts.push(source.className);
  return parts.join(' · ') || '课后作业错题';
}

export function MistakeList({ book, openMistake }: {
  book: MistakeBook;
  openMistake: (id: string) => void;
}) {
  const { listTopRef, isLoading, activeMistake, resetFocus } = book;
  const {
    filter, imageSearchPending, imageSearchState, mistakesQuery, searchInput,
    setSearchInput, setFilter, setImageSearchState, mistakes,
  } = book.search;

  return (
    <ContentSoftSwap swapKey={`${filter}:${imageSearchState ? 'img' : 'list'}`}>
      {isLoading ? (
        <div className="flex items-center justify-center py-12 text-xs text-[var(--ink-secondary)]">
          <Spinner className="mr-2 h-3.5 w-3.5" />
          {imageSearchPending ? '正在识别题目并检索同类错题…' : '正在翻阅错题目录…'}
        </div>
      ) : mistakesQuery.isError && !imageSearchState ? (
        <div className="border-y border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-6 text-center">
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
      ) : mistakes.length === 0 ? (
        <div className="border-y border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-10 text-center">
          <BookMarked className="mx-auto h-6 w-6 text-[var(--ink-muted)]" />
          <p className="mt-2.5 font-display text-sm font-semibold text-[var(--ink-primary)]">
            {imageSearchState || searchInput.trim() || filter !== 'all'
              ? '没有符合条件的错题'
              : '错题本还是空白页'}
          </p>
          <p className="mt-1 text-xs leading-relaxed text-[var(--ink-muted)]">
            {imageSearchState
              ? '暂未在错题本中找到高度匹配的同类题，可清除拍照结果查看全部。'
              : searchInput.trim() || filter !== 'all'
                ? '可切换上方索引标签或清空搜索词。'
                : '老师批改并发还作业后，错题与扣分题会自动收入此处。'}
          </p>
          {(imageSearchState || searchInput.trim() || filter !== 'all') && (
            <Button
              variant="secondary"
              size="sm"
              className="mt-3 min-h-[44px]"
              onClick={() => {
                setFilter('all');
                setSearchInput('');
                setImageSearchState(null);
                resetFocus();
              }}
            >
              查看全部错题
            </Button>
          )}
        </div>
      ) : (
        <div
          ref={listTopRef}
          role="list"
          aria-label="错题目录"
          className="divide-y divide-[var(--border-default)] border-y border-[var(--border-default)] bg-[var(--bg-surface)] md:max-h-[calc(100dvh-260px)] md:overflow-y-auto md:rounded-[6px] md:border"
        >
          {mistakes.map((m) => {
            const isSelected = activeMistake?.id === m.id;
            const reviewReminder = getReviewReminder(m);
            const matchedTerms = m.matchMeta?.matchedTerms;
            const sourceSummary = formatSourceSummary(m.source);
            const learningState = deriveMistakeLearningState(m);
            const stateMeta = getMistakeLearningStateMeta(learningState);

            return (
              <div key={m.id} role="listitem">
                <button
                  type="button"
                  data-active={isSelected ? 'true' : 'false'}
                  data-learning-state={learningState}
                  onClick={() => openMistake(m.id)}
                  className={cn(
                    'group relative flex w-full items-start justify-between gap-2.5 px-3.5 py-3 text-left transition-colors cursor-pointer',
                    isSelected
                      ? 'md:bg-[var(--bg-subtle)]'
                      : 'hover:bg-[var(--bg-subtle)]/85',
                  )}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    {/* 第一行：来源题号 · 五态真掌握标识 · 命中程度 · 复习节奏 */}
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px]">
                      <span className="truncate font-medium text-[var(--ink-muted)]">
                        {sourceSummary}
                      </span>

                      <span
                        className={cn(
                          'inline-flex items-center rounded-[3px] border px-1.5 py-0 text-[12px] font-medium leading-4',
                          stateMeta.badgeClass,
                        )}
                      >
                        {stateMeta.shortLabel}
                      </span>

                      {m.correctionCount > 0 && learningState !== 'unattempted' && (
                        <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                          改 {m.correctionCount} 次
                        </span>
                      )}

                      {((m as EnrichedStudentMistakeView).attemptCount ?? 1) > 1 && (
                        <span
                          data-slot="student-attempt-count-badge"
                          className="rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-1 py-0 font-mono-data text-[12px] font-semibold leading-4 text-[var(--verdict-wrong)]"
                        >
                          累计错 {(m as EnrichedStudentMistakeView).attemptCount} 次
                        </span>
                      )}

                      {m.favorite && (
                        <Star
                          className="h-3 w-3 shrink-0 fill-[var(--brand)] text-[var(--brand)]"
                          aria-label="已收藏"
                        />
                      )}

                      {m.matchMeta && (
                        <span
                          className={cn(
                            'font-mono-data inline-flex items-center rounded-[3px] border px-1 py-0 text-[12px] leading-4',
                            matchTierBadgeClass(m.matchMeta.tier),
                          )}
                        >
                          {m.matchMeta.label} {m.matchMeta.score}%
                        </span>
                      )}

                      {reviewReminder && (
                        <span className="inline-flex items-center gap-0.5 text-[12px] font-medium text-[var(--verdict-review)]">
                          <Clock className="h-2.5 w-2.5" aria-hidden="true" />
                          {reviewReminder.label}
                        </span>
                      )}
                    </div>

                    {/* 第二行：错题标题 */}
                    <p
                      className={cn(
                        'line-clamp-1 text-[13.5px] font-medium leading-snug',
                        isSelected
                          ? 'text-[var(--brand-ink)] md:font-semibold'
                          : 'text-[var(--ink-primary)] group-hover:text-[var(--brand-ink)]',
                      )}
                    >
                      {renderHighlighted(m.title, matchedTerms)}
                    </p>

                    {/* 第三行：简明公式与题干摘要 */}
                    <p className="line-clamp-1 font-editorial-serif text-xs leading-relaxed text-[var(--ink-secondary)]">
                      {renderHighlighted(formatMathSummaryText(m.stemLatex), matchedTerms)}
                    </p>
                  </div>

                  <ChevronRight className="mt-1 h-4 w-4 shrink-0 text-[var(--ink-muted)] md:hidden" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </ContentSoftSwap>
  );
}
