import { Camera, Plus, Search, X } from 'lucide-react';
import { Button, Input } from '@/components/ui/primitives';
import { PageHeader } from '@/components/ui/page-header';
import { cn } from '@/components/ui/utils';
import type { PaperLibrary } from './usePaperLibrary';
import type { PaperSearch } from './usePaperSearch';

export function PaperHeader({ library, search, tab, setTab, create }: {
  library: PaperLibrary;
  search: PaperSearch;
  tab: 'search' | 'papers';
  setTab: (tab: 'search' | 'papers') => void;
  create: () => void;
}) {
  const { papers, draftPapersCount, deletion, sourceFilter, setSourceFilter } = library;
  const {
    handleSearchSubmit, searchInputRef, searchInput, setSearchInput, searchResults, searchError,
    handleClearSearch, photoSearchInputRef, photoSearchMutation, searchMutation, searchPhoto,
  } = search;
  return (
    <header className="mx-auto w-full max-w-[1120px] shrink-0 px-4 pt-4 sm:px-6 sm:pt-6">
      <PageHeader
        title={tab === 'search' ? '试卷查重' : '试卷'}
        headingClassName="text-lg sm:text-lg"
        className="pb-3"
        actions={
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <Button size="sm" variant="ghost" onClick={() => setTab(tab === 'search' ? 'papers' : 'search')}>
              {tab === 'search' ? '返回试卷' : '题干/图片查重'}
            </Button>
            <form onSubmit={handleSearchSubmit} className="flex w-full min-w-0 items-center gap-1.5 sm:w-80 sm:flex-initial">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
              <Input
                ref={searchInputRef}
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="搜索题干、公式片段或考点…"
                aria-label="搜索题库题目"
                className="h-8 max-sm:min-h-[40px] pl-8 pr-9 sm:text-xs max-sm:text-[16px]"
              />
              {(searchInput || searchResults !== null || searchError) && (
                <button
                  type="button"
                  aria-label="清空题库搜索"
                  onClick={handleClearSearch}
                  className="absolute right-1 top-1/2 inline-flex h-7 w-7 max-sm:min-h-[36px] max-sm:min-w-[36px] -translate-y-1/2 items-center justify-center rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <input
              ref={photoSearchInputRef}
              type="file"
              accept="image/*"
              aria-label="上传拍照搜题图片"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) searchPhoto(file);
                e.target.value = '';
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              aria-label="拍照搜题"
              title="拍照识别在题库中查相似题"
              loading={photoSearchMutation.isPending}
              disabled={photoSearchMutation.isPending}
              onClick={() => photoSearchInputRef.current?.click()}
              className="h-8 max-sm:min-h-[40px] max-sm:min-w-[40px] px-2.5"
            >
              <Camera className="h-3.5 w-3.5 text-[var(--brand)]" />
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              aria-label="检索题库"
              loading={searchMutation.isPending}
              className="h-8 max-sm:min-h-[40px] whitespace-nowrap"
            >
              <span className="sm:hidden">搜索</span>
              <span className="hidden sm:inline">检索题库</span>
            </Button>
          </form>

            <Button
              variant="primary"
              size="sm"
              className="h-8 max-sm:min-h-[40px] max-sm:w-full whitespace-nowrap px-3"
              onClick={create}
            >
              <Plus className="h-4 w-4" />
              提取新试卷
            </Button>
          </div>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)]">
        <div className="flex min-h-9 items-center text-xs text-[var(--ink-secondary)]">
          {tab === 'search' ? '按题干或图片在题库中查重' : '管理试卷与筛选草稿、正式卷'}
        </div>

        {tab === 'papers' && draftPapersCount > 0 && (
          <div role="group" aria-label="试卷类型筛选" className="flex flex-wrap items-center gap-1 py-1">
            {(
              [
                { value: 'all', label: `全部 (${papers.length})` },
                { value: 'library', label: `正式试卷 (${papers.length - draftPapersCount})` },
                { value: 'draft', label: `草稿卷 (${draftPapersCount})` },
              ] as const
            ).map((opt) => {
              const active = sourceFilter === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    deletion.dialog.dismiss();
                    setSourceFilter(opt.value);
                  }}
                  className={cn(
                    'inline-flex min-h-7 max-sm:min-h-[40px] items-center rounded-[4px] border px-2.5 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                    active
                      ? 'border-[var(--brand-border)] bg-[var(--bg-surface)] text-[var(--brand-ink)]'
                      : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </header>
  );
}
