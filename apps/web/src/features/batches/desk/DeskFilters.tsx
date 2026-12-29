import { Search, X } from 'lucide-react';
import { Input, Select } from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { type StatusFilter } from '../../desk/useDeskRoute';
import { BatchBulkBar } from '../BatchBulkBar';
import type { TeacherDeskModel } from '../BatchesPage';

export function DeskFilters({ model }: { model: TeacherDeskModel }) {
  const {
    search, filterClassId, modeFilter, statusFilter, setSearch, setFilterClassId, setModeFilter,
    setStatusFilter, searchInputRef, classesQuery,
  } = model.route;
  const { assignmentClasses } = model.options;
  const { classFilterOptions, filtered, batchManagement } = model.ledger;

  const statuses: { value: StatusFilter; label: string }[] = [
    { value: 'all', label: '全部状态' },
    { value: 'review', label: '待复核' },
    { value: 'running', label: '批改中' },
    { value: 'done', label: '已完成' },
    { value: 'failed', label: '有失败' },
  ];

  return (
    <div className="flex flex-wrap items-center gap-2 bg-[var(--bg-canvas)] lg:sticky lg:top-0 lg:z-20 lg:gap-3 lg:py-1">
      <div role="group" aria-label="按状态查看" className="hidden shrink-0 gap-4 lg:flex">
        {statuses.map(({ value, label }) => (
          <button
            type="button"
            key={value}
            aria-pressed={statusFilter === value}
            onClick={() => setStatusFilter(value)}
            className="cursor-pointer border-b-2 border-transparent py-1.5 text-[13px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] aria-pressed:border-[var(--brand)] aria-pressed:font-semibold aria-pressed:text-[var(--ink-primary)]"
          >
            {label}
          </button>
        ))}
      </div>
      <SegmentedControl
        aria-label="收卷方式筛选"
        size="sm"
        value={modeFilter}
        onValueChange={setModeFilter}
        className="max-sm:min-h-[40px] max-sm:[&_button]:min-h-[36px]"
        options={[
          { value: 'all', label: '全部' },
          { value: 'assignment', label: '在线作业' },
          { value: 'upload', label: '教师传卷' },
          { value: 'free', label: '自由直批' },
        ]}
      />

      {(classesQuery.isPending || assignmentClasses.length > 0 || Boolean(filterClassId)) && (
        <Select
          aria-label="按班级筛选"
          size="sm"
          value={filterClassId}
          onValueChange={setFilterClassId}
          className="w-28 sm:w-32 lg:w-36 max-sm:min-h-[40px]"
          options={classFilterOptions}
        />
      )}

      <Select
        aria-label="任务状态筛选"
        size="sm"
        value={statusFilter}
        onValueChange={(v) => setStatusFilter(v as StatusFilter)}
        className="w-28 sm:w-32 lg:w-36 max-sm:min-h-[40px] lg:hidden"
        options={statuses}
      />

      <div className="relative w-full sm:ml-auto sm:min-w-32 sm:max-w-xs sm:flex-1">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
        <Input
          ref={searchInputRef}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索作业、阅卷任务、班级或试卷…"
          className="h-8 max-sm:min-h-[40px] pl-8 pr-8 sm:text-[13px] max-sm:text-[16px]"
        />
        {search && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => {
              setSearch('');
              searchInputRef.current?.focus();
            }}
            className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:right-0 items-center justify-center rounded p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      <BatchBulkBar management={batchManagement} totalVisible={filtered.length} />
    </div>
  );
}
