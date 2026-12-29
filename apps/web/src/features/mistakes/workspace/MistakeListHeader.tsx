import { FolderPlus, Plus, Printer } from 'lucide-react';
import { Button } from '@/components/ui/primitives';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useMistakeSearch } from './useMistakeSearch';
import type { useMistakeWorksheet } from './useMistakeWorksheet';
import type { useMistakeEntry } from './useMistakeEntry';
import type { useTopicEditor } from './useTopicEditor';

export function MistakeListHeader({ filters, search, worksheet, entry, topicsEditor }: {
  filters: ReturnType<typeof useMistakeFilters>;
  search: ReturnType<typeof useMistakeSearch>;
  worksheet: ReturnType<typeof useMistakeWorksheet>;
  entry: ReturnType<typeof useMistakeEntry>;
  topicsEditor: ReturnType<typeof useTopicEditor>;
}) {
  const { viewingOtherTeacherClass } = filters;
  const { overviewQuery, renderedClusters, overview, isFilteredOrSearched } = search;
  const { setPrintOpen, worksheetItems } = worksheet;
  const { setNewMistakeOpen, setNewMistakeFieldErrors, setNewMistakeFormError } = entry;
  const { setNewTopicOpen, setNewTopicFieldError, setNewTopicFormError } = topicsEditor;
  return (
    <div className="space-y-1 border-b border-[var(--border-default)] px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <h1 className="font-serif text-base font-semibold text-[var(--ink-primary)]">
          班级高频错题
        </h1>
        <div className="no-print flex shrink-0 items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            title="生成可打印错题练习卷"
            aria-label="生成可打印错题练习卷"
            disabled={worksheetItems.length === 0}
            className="max-sm:min-h-[40px] max-sm:min-w-[40px]"
            onClick={() => setPrintOpen(true)}
          >
            <Printer className="h-3.5 w-3.5" />
          </Button>
          {!viewingOtherTeacherClass && (
            <Button
              size="sm"
              variant="ghost"
              title="新建专题"
              aria-label="新建专题"
              className="max-sm:min-h-[40px] max-sm:min-w-[40px]"
              onClick={() => {
                setNewTopicFieldError(undefined);
                setNewTopicFormError(undefined);
                setNewTopicOpen(true);
              }}
            >
              <FolderPlus className="h-3.5 w-3.5" />
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            className="whitespace-nowrap max-sm:min-h-[40px]"
            onClick={() => {
              setNewMistakeFieldErrors({});
              setNewMistakeFormError(undefined);
              setNewMistakeOpen(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            录入
          </Button>
        </div>
      </div>
      <p className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono-data text-xs text-[var(--ink-muted)]">
        {overview ? (
          <span>共 {overview.total} 道共性错题 · 高频共错 {overview.highFrequency} 道</span>
        ) : overviewQuery.isError ? (
          <button type="button" onClick={() => void overviewQuery.refetch()} className="underline">
            总览加载失败，重试
          </button>
        ) : (
          <span>正在统计共性错题…</span>
        )}
        {isFilteredOrSearched && (
          <span className="font-sans font-medium text-[var(--brand-ink)]">
            当前命中 {renderedClusters.length} 题
          </span>
        )}
      </p>
    </div>
  );
}
