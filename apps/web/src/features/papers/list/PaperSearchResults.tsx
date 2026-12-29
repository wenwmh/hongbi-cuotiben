import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, X } from 'lucide-react';
import { api } from '@/lib/api';
import { formatScore, getQuestionKindLabel } from '@/lib/format';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { Badge, Button } from '@/components/ui/primitives';
import { Skeleton } from '@/components/ui/controls';
import { cn } from '@/components/ui/utils';
import { paperEditorPath } from '../../bank/usePaperList';
import { SearchEvidence } from '../SearchEvidence';
import type { PaperLibrary } from './usePaperLibrary';
import type { PaperSearch } from './usePaperSearch';

export function PaperSearchResults({ library, search }: { library: PaperLibrary; search: PaperSearch }) {
  const { classId, papers } = library;
  const navigate = useNavigate();
  const {
    photoSearchSummary, setPhotoSearchSummary, searchResults, searchMutation, photoSearchMutation,
    searchError, searchInput, triggerTextSearch, activeQuestionId, setSelectedQuestionId, deletedPaperIds,
  } = search;
  const paperTitleMap = useMemo(() => new Map(papers.map((p) => [p.id, p.title])), [papers]);
  return (
    <div className="space-y-4">
      <p className="text-xs text-[var(--ink-muted)]">试卷类型筛选仅作用于试卷列表。此处的文字与图片查重搜索题库题目，可定位题目所属试卷。</p>
      {photoSearchSummary && (
        <div className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-4 py-2.5 text-xs text-[var(--ink-primary)]">
          <div>
            <span className="font-semibold text-[var(--brand-ink)]">拍照识别：</span>
            <span>「{photoSearchSummary}」</span>
            {searchResults && (
              <span className="ml-1.5 font-mono-data text-[var(--ink-secondary)]">
                · 匹配 {searchResults.length} 道题目
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="清除拍照搜题提示"
            onClick={() => setPhotoSearchSummary(null)}
            className="rounded-[4px] p-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {searchMutation.isPending || photoSearchMutation.isPending ? (
        <div className="space-y-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : searchError ? (
        <div
          role="alert"
          className="rounded-[6px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-6 py-8 text-center space-y-2"
        >
          <p className="text-sm font-medium text-[var(--verdict-wrong)]">题库检索失败</p>
          <p className="text-xs text-[var(--ink-secondary)]">{searchError}</p>
          {searchInput.trim() && (
            <div className="pt-1">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => triggerTextSearch(searchInput.trim())}
              >
                重试检索
              </Button>
            </div>
          )}
        </div>
      ) : searchResults === null ? (
        <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-12 text-center">
          <p className="text-sm font-medium text-[var(--ink-primary)]">在上方搜索框输入题干、公式片段或考点</p>
          <p className="mt-1 text-xs text-[var(--ink-muted)]">
            亦可点击右侧相机图标拍照搜题，快速在题库中查重与定位相似原题。
          </p>
        </div>
      ) : searchResults.length === 0 ? (
        <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-12 text-center text-xs text-[var(--ink-muted)]">
          未检索到匹配的题目，可尝试缩短关键词或拍照搜题。
        </div>
      ) : (
        <ul
          aria-label="题库检索结果"
          className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] divide-y divide-[var(--border-default)]"
        >
          {searchResults.map((q) => {
            const focused = q.id === activeQuestionId;
            const hasFigure = Boolean(q.figureImageKey || q.figureSvg);
            return (
              <li
                key={q.id}
                data-question-id={q.id}
                data-focused={focused ? 'true' : undefined}
                onClick={() => setSelectedQuestionId(q.id)}
                className={cn(
                  'relative px-5 py-4 space-y-2.5 transition-colors',
                  focused ? 'bg-[var(--brand-tint)]' : 'hover:bg-[var(--bg-subtle)]',
                )}
              >
                <button
                  type="button"
                  aria-current={focused ? 'true' : undefined}
                  aria-label={`选中第 ${q.no} 题`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedQuestionId(q.id);
                  }}
                  className="absolute inset-0 z-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)]"
                />
                {focused && (
                  <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 z-10 w-[3px] bg-[var(--brand)]" />
                )}
                <div className="relative z-10 pointer-events-none flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono-data font-bold text-[var(--ink-primary)]">第 {q.no} 题</span>
                    <Badge tone="neutral">{getQuestionKindLabel(q.kind)}</Badge>
                    <Badge tone="neutral">{formatScore(q.maxScore)} 分</Badge>
                    {paperTitleMap.get(q.paperId) && (
                      <Badge tone="info">{paperTitleMap.get(q.paperId)}</Badge>
                    )}
                    <SearchEvidence question={q} deleted={deletedPaperIds}
                      open={o => navigate(paperEditorPath(o.paperId, classId, o.itemId))} />
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="pointer-events-auto relative z-10 max-sm:min-h-[40px]"
                    onClick={(e) => {
                      e.stopPropagation();
                      navigate(paperEditorPath(q.paperId, classId, q.id));
                    }}
                  >
                    打开原卷
                    <ArrowRight className="h-3 w-3" />
                  </Button>
                </div>
                <div className="relative z-10" onClick={(e) => e.stopPropagation()}>
                  <CompositeQuestionView
                    paperId={q.paperId}
                    paperQuestionId={q.id}
                    questionId={q.questionId}
                    stemLatex={q.stemLatex}
                    figureImageUrl={
                      hasFigure && q.figureImageKey
                        ? api.paperQuestionFigureUrl(q.paperId, q.id, q.figureImageKey)
                        : null
                    }
                    figureSvg={q.figureSvg}
                    figureMode={q.figureMode}
                    figureKind={q.figureKind}
                    figureCaption={q.figureCaption}
                    structuredOptions={q.structuredOptions}
                    optionsJson={q.optionsJson}
                    optionLayout={q.optionLayout}
                    parts={q.parts}
                  />
                </div>
                {q.knowledgePoints.length > 0 && (
                  <div className="relative z-10 pointer-events-none flex flex-wrap gap-1 pt-0.5">
                    {q.knowledgePoints.map((kp) => (
                      <span
                        key={kp}
                        className="rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-xs text-[var(--ink-secondary)]"
                      >
                        #{kp}
                      </span>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
