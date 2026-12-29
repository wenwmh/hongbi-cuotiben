import { ArrowUpDown, Camera, Search, X } from 'lucide-react';
import { Button, Input, Select } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { TopicFilters } from './TopicFilters';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useMistakeSearch } from './useMistakeSearch';
import type { useTopicEditor } from './useTopicEditor';
import type { useMistakeDeletion } from './useMistakeDeletion';

export function MistakeFilters({ filters, search, topicsEditor, deletion }: {
  filters: ReturnType<typeof useMistakeFilters>;
  search: ReturnType<typeof useMistakeSearch>;
  topicsEditor: ReturnType<typeof useTopicEditor>;
  deletion: ReturnType<typeof useMistakeDeletion>;
}) {
  const {
    favoriteOnly, sortBy, activeSearchQuery, queryInput, setQueryInput, imageSearchState,
    searchDragOver, setSearchDragOver, imageSearchInputRef, setSelectedClassId,
    setSelectedStudentId, setFavoriteOnly, setSortBy, classes, selectedClassId, selectedStudentId,
    onSearchSubmit, handleClearSearch,
  } = filters;
  const { studentOptions, hybridSearchQuery, imageSearchMutation, triggerImageSearch } = search;
  return (
    <div className="no-print border-b border-[var(--border-default)] p-3 space-y-2.5">
      <form
        onSubmit={onSearchSubmit}
        onDragOver={(e) => {
          e.preventDefault();
          setSearchDragOver(true);
        }}
        onDragLeave={() => setSearchDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setSearchDragOver(false);
          triggerImageSearch(e.dataTransfer.files?.[0]);
        }}
        className={cn(
          'flex items-center gap-1.5 rounded-[4px] transition-colors',
          searchDragOver && 'ring-2 ring-[var(--brand)] bg-[var(--brand-tint)]',
        )}
      >
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
          <Input
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
            placeholder="搜索题干、公式片段或考点…"
            aria-label="搜索高频错题"
            className="h-8 max-sm:min-h-[40px] pl-8 pr-7 max-sm:pr-10 sm:text-xs max-sm:text-[16px]"
          />
          {(queryInput || activeSearchQuery || imageSearchState) && (
            <button
              type="button"
              aria-label="清空错题搜索"
              onClick={handleClearSearch}
              className="absolute right-2 max-sm:right-0 top-1/2 -translate-y-1/2 rounded-[3px] p-0.5 max-sm:flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:items-center max-sm:justify-center text-[var(--ink-muted)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <input
          ref={imageSearchInputRef}
          type="file"
          accept="image/*"
          aria-label="上传拍照搜题图片"
          className="hidden"
          onChange={(e) => {
            triggerImageSearch(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <Button
          size="sm"
          variant="secondary"
          type="button"
          aria-label="拍照搜题"
          title="拍照识别找相似错题"
          loading={imageSearchMutation.isPending}
          disabled={imageSearchMutation.isPending}
          onClick={() => imageSearchInputRef.current?.click()}
          className="h-8 max-sm:min-h-[40px] max-sm:min-w-[40px] px-2.5"
        >
          <Camera className="h-3.5 w-3.5 text-[var(--brand)]" />
        </Button>
        <Button
          size="sm"
          variant="secondary"
          type="submit"
          loading={Boolean(activeSearchQuery) && hybridSearchQuery.isFetching}
          className="h-8 max-sm:min-h-[40px] whitespace-nowrap"
        >
          搜索
        </Button>
      </form>

      {/* 班级与学生筛选行 */}
      {(classes.length > 0 || studentOptions.length > 0 || selectedStudentId) && (
        <div className="grid grid-cols-2 gap-1.5">
          <Select
            aria-label="按班级筛选错题"
            value={selectedClassId ?? ''}
            onValueChange={(val) => setSelectedClassId(val || null)}
            size="sm"
            className="sm:h-7 max-sm:min-h-[40px] sm:text-xs max-sm:text-sm"
            options={[
              { value: '', label: '全部班级' },
              ...classes.map((c) => ({ value: c.id, label: c.name })),
            ]}
          />
          <Select
            aria-label="按学生筛选错题"
            value={selectedStudentId ?? ''}
            onValueChange={(val) => setSelectedStudentId(val || null)}
            size="sm"
            className="sm:h-7 max-sm:min-h-[40px] sm:text-xs max-sm:text-sm"
            options={[
              { value: '', label: '全部学生' },
              ...studentOptions,
              ...(selectedStudentId && !studentOptions.some((o) => o.value === selectedStudentId)
                ? [{ value: selectedStudentId, label: selectedStudentId }]
                : []),
            ]}
          />
        </div>
      )}

      {/* 排序切换 + 专题与收藏快筛 */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
        <div role="group" aria-label="错题排序方式" className="inline-flex items-center gap-1">
          <ArrowUpDown className="h-3 w-3 text-[var(--ink-muted)]" aria-hidden="true" />
          <button
            type="button"
            aria-pressed={sortBy === 'freq'}
            onClick={() => setSortBy('freq')}
            className={cn(
              'rounded-[3px] border px-2 py-0.5 max-sm:min-h-[40px] text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
              sortBy === 'freq'
                ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]',
            )}
          >
            高频优先
          </button>
          <button
            type="button"
            aria-pressed={sortBy === 'latest'}
            onClick={() => setSortBy('latest')}
            className={cn(
              'rounded-[3px] border px-2 py-0.5 max-sm:min-h-[40px] text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
              sortBy === 'latest'
                ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]',
            )}
          >
            最新归集
          </button>
        </div>

        <button
          type="button"
          aria-pressed={favoriteOnly}
          onClick={() => setFavoriteOnly((v) => !v)}
          className={cn(
            'rounded-[3px] border px-2 py-0.5 max-sm:min-h-[40px] text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
            favoriteOnly
              ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
              : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]',
          )}
        >
          ★ 收藏
        </button>
      </div>

      <TopicFilters filters={filters} topicsEditor={topicsEditor} deletion={deletion} />
    </div>
  );
}
