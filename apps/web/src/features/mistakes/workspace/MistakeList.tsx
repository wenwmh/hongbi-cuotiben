import { AlertCircle, ImageIcon, Star, Users } from 'lucide-react';
import { formatDeduplicatedMistakeSource, matchTierBadgeClass, splitHighlightSegments } from '@/lib/mistakesApi';
import { formatDateTime } from '@/lib/format';
import { formatMathSummaryText, MathText } from '@/components/MathText';
import { Badge, Button, Spinner } from '@/components/ui/primitives';
import { Checkbox } from '@/components/ui/controls';
import { cn } from '@/components/ui/utils';
import { formatClusterStudentsSummary } from '../clusters';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useMistakeSearch } from './useMistakeSearch';
import type { useMistakeSelection } from './useMistakeSelection';
import type { useMistakeFocus } from './useMistakeFocus';

function renderHighlightedText(text: string, terms?: readonly string[]) {
  const segments = splitHighlightSegments(text, terms);
  if (segments.length === 1 && !segments[0].hit) return text;
  return segments.map((seg, i) =>
    seg.hit ? (
      <mark
        key={i}
        className="rounded-[2px] bg-[var(--brand-tint)] px-0.5 text-[var(--ink-primary)]"
      >
        {seg.text}
      </mark>
    ) : (
      <span key={i}>{seg.text}</span>
    ),
  );
}

export function MistakeList({ filters, search, selection, focus }: {
  filters: ReturnType<typeof useMistakeFilters>;
  search: ReturnType<typeof useMistakeSearch>;
  selection: ReturnType<typeof useMistakeSelection>;
  focus: ReturnType<typeof useMistakeFocus>;
}) {
  const {
    activeSearchQuery, setSelectedClusterKey, setNarrowPane, deepLinkFlashKey, listScrollRef,
    itemRefs,
  } = filters;
  const {
    mistakesQuery, hybridSearchQuery, imageSearchMutation, isListLoading, isListError, listError,
    renderedClusters, isFilteredOrSearched,
  } = search;
  const { checkedIds, bulkDelete, toggleClusterChecked } = selection;
  const { selectedCluster } = focus;
  return (
    <div ref={listScrollRef} className="print-flow flex-1 overflow-y-auto bg-[var(--bg-surface)]">
      {isListLoading ? (
        <div className="flex items-center justify-center py-10 text-xs text-[var(--ink-muted)]">
          <Spinner className="mr-2" />
          {imageSearchMutation.isPending ? '正在拍照识别并检索相似错题…' : '加载中…'}
        </div>
      ) : isListError ? (
        <div className="p-4 text-center text-xs text-[var(--verdict-wrong)] space-y-2">
          <p className="flex items-center justify-center gap-1 font-medium">
            <AlertCircle className="h-3.5 w-3.5" />
            加载失败
          </p>
          <p>{(listError as Error)?.message}</p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              void (activeSearchQuery ? hybridSearchQuery.refetch() : mistakesQuery.refetch())
            }
          >
            重试
          </Button>
        </div>
      ) : renderedClusters.length === 0 ? (
        <p className="p-6 text-center text-xs text-[var(--ink-muted)]">
          {isFilteredOrSearched ? '暂无符合当前筛选条件的错题。' : '暂无高频错题记录，批改错题会自动归集至此。'}
        </p>
      ) : (
        <ul aria-label="错题列表" className="divide-y divide-[var(--border-default)]">
          {renderedClusters.map((cluster) => {
            const m = cluster.primary;
            const active = cluster.key === selectedCluster?.key;
            const checked =
              cluster.memberIds.length > 0 && cluster.memberIds.every((id) => checkedIds.has(id));
            const isDeleting = bulkDelete.busy(cluster.key);
            const titleId = `mistake-title-${m.id}`;
            const sourceLabel = formatDeduplicatedMistakeSource(m.source);
            const matchedTerms = cluster.bestMatchMeta?.matchedTerms;
            const studentsSummary = formatClusterStudentsSummary(cluster, 3);
            return (
              <li
                key={cluster.key}
                ref={(node) => {
                  if (node) itemRefs.current.set(cluster.key, node);
                  else itemRefs.current.delete(cluster.key);
                }}
                data-mistake-id={m.id}
                data-cluster-key={cluster.key}
                data-deeplink-flash={deepLinkFlashKey === cluster.key ? 'true' : undefined}
                onClick={() => {
                  setSelectedClusterKey(cluster.key);
                  setNarrowPane('detail');
                }}
                className={cn(
                  'relative flex items-start gap-2.5 px-3.5 py-3 text-left transition-colors cursor-pointer',
                  active ? 'bg-[var(--brand-tint)]' : 'bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)]',
                  deepLinkFlashKey === cluster.key && 'hb-deeplink-pulse',
                  isDeleting && 'opacity-60',
                )}
              >
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-y-0 left-0 w-[3px] bg-[var(--brand)]"
                  />
                )}
                <label
                  className="cursor-pointer max-sm:-m-2 max-sm:flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:items-center max-sm:justify-center max-sm:p-2 sm:pt-0.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <Checkbox
                    checked={checked}
                    disabled={isDeleting}
                    aria-label={`选择错题 ${m.title}`}
                    onCheckedChange={(v) => toggleClusterChecked(cluster, Boolean(v))}
                  />
                </label>
                <button
                  type="button"
                  aria-current={active ? 'true' : undefined}
                  aria-labelledby={titleId}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedClusterKey(cluster.key);
                    setNarrowPane('detail');
                  }}
                  className="min-w-0 flex-1 rounded-[3px] text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                >
                  {/* 第 1 层：标题 + 命中程度 / 含图 / 收藏 */}
                  <span className="flex items-start justify-between gap-1.5">
                    <span
                      id={titleId}
                      className="truncate text-[13px] font-semibold leading-snug text-[var(--ink-primary)]"
                    >
                      {renderHighlightedText(m.title, matchedTerms)}
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      {cluster.bestMatchMeta && (
                        <span
                          className={cn(
                            'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 font-mono-data text-xs font-medium leading-none',
                            matchTierBadgeClass(cluster.bestMatchMeta.tier),
                          )}
                        >
                          {cluster.bestMatchMeta.label} {cluster.bestMatchMeta.score}%
                        </span>
                      )}
                      {cluster.hasFigure && (
                        <Badge tone="info" className="px-1.5 py-0 text-xs">
                          <ImageIcon className="mr-0.5 inline h-2.5 w-2.5" aria-hidden="true" />
                          含图
                        </Badge>
                      )}
                      {cluster.members.some((member) => member.favorite) && (
                        <Star className="h-3.5 w-3.5 shrink-0 fill-[var(--verdict-review)] text-[var(--verdict-review)]" />
                      )}
                    </span>
                  </span>

                  {/* 第 2 层：醒目共性失分人数与累计错次标签 */}
                  {(studentsSummary || (m.attemptCount ?? 1) > 1) && (
                    <span className="mt-1.5 flex flex-wrap items-center gap-1">
                      {studentsSummary && (
                        <span
                          className={cn(
                            'inline-flex max-w-full items-center gap-1 rounded-[3px] border px-1.5 py-0.5 text-xs font-medium leading-4',
                            cluster.errorCount >= 2
                              ? 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)]'
                              : 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]',
                          )}
                        >
                          <Users className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span className="truncate">{studentsSummary}</span>
                        </span>
                      )}
                      {(m.attemptCount ?? 1) > 1 && (
                        <span className="inline-flex items-center rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-1.5 py-0.5 font-mono-data text-xs font-semibold leading-4 text-[var(--verdict-wrong)]">
                          累计错 {m.attemptCount} 次
                        </span>
                      )}
                    </span>
                  )}

                  {/* 第 3 层：2 行清晰可读公式摘要 */}
                  <span className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-[var(--ink-secondary)]">
                    {matchedTerms?.length
                      ? renderHighlightedText(formatMathSummaryText(m.stemLatex), matchedTerms)
                      : <MathText text={m.stemLatex} className="whitespace-normal [&_span.block]:inline" />}
                  </span>

                  {/* 第 4 层：来源批次与归集时间 */}
                  {sourceLabel && (
                    <span
                      className="mt-1.5 block truncate text-xs text-[var(--ink-secondary)]"
                      title={`${sourceLabel}${m.source?.page ? ` · P${m.source.page}` : ''}`}
                    >
                      来源：{sourceLabel}
                      {m.source?.page ? ` · P${m.source.page}` : ''}
                    </span>
                  )}
                  <span className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono-data text-xs text-[var(--ink-muted)]">
                    <span>{formatDateTime(cluster.latestCreatedAt)}</span>
                    {cluster.classNames.length > 0 && <span>{cluster.classNames[0]}</span>}
                    {(m.similarItems?.length ?? 0) > 0 && <span>变式 {m.similarItems.length}</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
