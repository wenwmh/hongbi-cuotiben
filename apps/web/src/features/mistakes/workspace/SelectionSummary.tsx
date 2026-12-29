import { X } from 'lucide-react';
import { MistakeSelectAllBar } from '../MistakeBulkBar';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useMistakeSearch } from './useMistakeSearch';
import type { useMistakeSelection } from './useMistakeSelection';

export function SelectionSummary({ filters, search, selection }: {
  filters: ReturnType<typeof useMistakeFilters>;
  search: ReturnType<typeof useMistakeSearch>;
  selection: ReturnType<typeof useMistakeSelection>;
}) {
  const {
    imageSearchState, setImageSearchState, searchRequestSeqRef, resetFocusAndScroll,
    setSelectedStudentId, selectedStudentId, activeClass,
  } = filters;
  const { activeStudentLabel, renderedClusters } = search;
  const { visibleCheckedClusters, bulkDelete, toggleSelectAllVisible } = selection;
  return (
    <>
      {/* 学生穿透筛选上下文提示条 */}
      {selectedStudentId && (
        <div
          data-slot="student-filter-banner"
          className="no-print flex items-center justify-between gap-2 border-b border-[var(--brand-border)] bg-[var(--brand-tint)] px-3.5 py-2 text-xs text-[var(--ink-primary)]"
        >
          <span className="truncate font-medium">
            正在查看学生：<strong className="text-[var(--brand-ink)]">{activeStudentLabel}</strong>
            {activeClass ? `（${activeClass.name}）` : ''}
          </span>
          <button
            type="button"
            onClick={() => setSelectedStudentId(null)}
            className="shrink-0 rounded-[3px] max-sm:min-h-[40px] max-sm:px-2 text-xs font-medium text-[var(--brand-ink)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
          >
            查看全班
          </button>
        </div>
      )}

      {/* 列表全选条 */}
      <MistakeSelectAllBar
        totalVisible={renderedClusters.length}
        checkedCount={visibleCheckedClusters.length}
        disabled={bulkDelete.hasRunningJobs}
        onToggleAll={toggleSelectAllVisible}
        onClear={() => toggleSelectAllVisible(false)}
      />

      {/* 拍照搜题识别结果横幅 */}
      {imageSearchState && (
        <div className="no-print flex items-start justify-between gap-2 border-b border-[var(--brand-border)] bg-[var(--brand-tint)] px-3.5 py-2 text-xs">
          <div className="min-w-0 flex-1 text-[var(--ink-primary)]">
            <span className="font-semibold text-[var(--brand-ink)]">拍照识别：</span>
            <span>「{imageSearchState.extractedSummary}」</span>
            <span className="ml-1 font-mono-data text-[var(--ink-secondary)]">
              · 命中 {imageSearchState.items.length} 道同类错题
            </span>
          </div>
          <button
            type="button"
            aria-label="清除拍照搜题结果"
            onClick={() => {
              searchRequestSeqRef.current += 1;
              setImageSearchState(null);
              resetFocusAndScroll();
            }}
            className="shrink-0 rounded-[4px] p-0.5 max-sm:flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:items-center max-sm:justify-center text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </>
  );
}
