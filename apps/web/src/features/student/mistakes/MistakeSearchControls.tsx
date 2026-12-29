import { useRef } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { Camera, Search, X } from 'lucide-react';
import { Input, Spinner, cn } from '@/components/ui/primitives';
import { TRANSITION_SNAPPY } from '@/components/ui/motion';
import type { MistakeFilter, MistakeSearch } from './useMistakeSearch';

const FILTER_OPTIONS: Array<{ value: MistakeFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'pending_review', label: '待复习' },
  { value: 'uncorrected', label: '待订正' },
  { value: 'mastered', label: '已掌握' },
  { value: 'favorite', label: '收藏' },
];

export function MistakeSearchControls({ search, resetFocus }: {
  search: MistakeSearch;
  resetFocus: () => void;
}) {
  const {
    imageSearchState, imageSearchPending, runImageSearch, cancelInFlightImageSearch,
    setImageSearchState, searchInput, setSearchInput, rawMistakes, filter, setFilter,
  } = search;
  const imageSearchInputRef = useRef<HTMLInputElement>(null);
  const reducedMotion = useReducedMotion() ?? false;

  return (
    <>
      <div className="flex items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
          <Input
            aria-label="搜索错题"
            value={searchInput}
            onChange={(e) => {
              cancelInFlightImageSearch();
              setSearchInput(e.target.value);
              setImageSearchState(null);
              resetFocus();
            }}
            placeholder="搜题号、知识点或公式…"
            className="min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] pl-8 pr-12 max-sm:text-[16px] sm:h-9 sm:min-h-[36px] sm:text-xs"
          />
          {searchInput && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => {
                cancelInFlightImageSearch();
                setSearchInput('');
                setImageSearchState(null);
                resetFocus();
              }}
              className="absolute right-1 top-1/2 inline-flex min-h-[44px] min-w-[44px] -translate-y-1/2 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] sm:min-h-[28px] sm:min-w-[28px] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <input
          ref={imageSearchInputRef}
          type="file"
          accept="image/*"
          aria-label="拍照找同类错题文件选择"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void runImageSearch(file);
            e.target.value = '';
          }}
        />
        <button
          type="button"
          aria-label="拍照找同类错题"
          title="拍下题目照片，在错题本中找同类错题"
          onClick={() => imageSearchInputRef.current?.click()}
          className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--brand)] transition-colors hover:border-[var(--brand)] hover:bg-[var(--brand-tint)] sm:h-9 sm:w-9 sm:min-h-[36px] sm:min-w-[36px] cursor-pointer"
        >
          {imageSearchPending ? (
            <Spinner className="h-3.5 w-3.5" />
          ) : (
            <Camera className="h-4 w-4" />
          )}
        </button>
      </div>

      {imageSearchPending && (
        <div
          role="status"
          data-slot="image-search-pending-bar"
          className="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/75 px-2.5 py-2 text-xs text-[var(--brand-ink)]"
        >
          <span className="inline-flex items-center gap-1.5">
            <Spinner className="h-3.5 w-3.5" />
            正在识别拍照题目…
          </span>
          <button
            type="button"
            onClick={cancelInFlightImageSearch}
            className="min-h-[44px] shrink-0 rounded-[4px] border border-[var(--brand-border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[12px] font-medium text-[var(--brand-ink)] hover:bg-[var(--bg-subtle)] cursor-pointer"
          >
            取消搜题
          </button>
        </div>
      )}

      {imageSearchState && (
        <div className="flex items-start justify-between gap-2 rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-2 text-xs">
          <div className="min-w-0 flex-1 leading-relaxed text-[var(--ink-primary)]">
            <span className="font-medium text-[var(--brand-ink)]">拍照识别：</span>
            <span>「{imageSearchState.extractedSummary}」</span>
            <span className="font-mono-data ml-1 text-[12px] text-[var(--ink-secondary)]">
              · 命中 {rawMistakes.length} 道同类错题
            </span>
          </div>
          <button
            type="button"
            aria-label="清除拍照找同类错题结果"
            onClick={() => {
              cancelInFlightImageSearch();
              setImageSearchState(null);
              resetFocus();
            }}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 清爽 1px 细线切换栏：全部 / 待复习 / 待订正 / 已掌握 / 收藏 */}
      <div
        role="group"
        aria-label="错题筛选"
        className="flex items-center border-b border-[var(--border-default)]"
      >
        {FILTER_OPTIONS.map((opt) => {
          const active = filter === opt.value && !imageSearchState;
          return (
            <button
              key={opt.value}
              type="button"
              aria-pressed={active}
              onClick={() => {
                cancelInFlightImageSearch();
                setFilter(opt.value);
                setImageSearchState(null);
                resetFocus();
              }}
              className={cn(
                'relative inline-flex min-h-[44px] min-w-0 flex-1 items-center justify-center whitespace-nowrap px-1 py-2 text-center text-xs font-medium transition-colors sm:min-h-[36px] cursor-pointer',
                active
                  ? 'font-semibold text-[var(--brand-ink)]'
                  : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
              )}
            >
              <span>{opt.label}</span>
              {active && (
                <motion.span
                  layoutId={reducedMotion ? undefined : 'student-mistakes-filter-indicator'}
                  transition={reducedMotion ? { duration: 0 } : TRANSITION_SNAPPY}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-1.5 -bottom-px h-[2px] bg-[var(--brand)]"
                />
              )}
            </button>
          );
        })}
      </div>
    </>
  );
}
