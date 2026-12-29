import { Search, X } from 'lucide-react';
import { Input, Select } from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { type StatusFilter } from '../../desk/useDeskRoute';
import type { TeacherDeskModel } from '../BatchesPage';

export function DeskFilters({ model }: { model: TeacherDeskModel }) {
  const {
    search, filterClassId, modeFilter, statusFilter, setSearch, setFilterClassId, setModeFilter,
    setStatusFilter, searchInputRef, classesQuery,
  } = model.route;
  const { assignmentClasses } = model.options;
  const { classFilterOptions } = model.ledger;

  const statuses: { value: StatusFilter; label: string }[] = [
    { value: 'all', label: '全部状态' },
    { value: 'review', label: '待复核' },
    { value: 'running', label: '批改中' },
    { value: 'done', label: '已完成' },
    { value: 'failed', label: '有失败' },
  ];

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div role="group" aria-label="按状态查看" className="hidden w-full gap-6 border-b border-[var(--border-default)] md:flex">
        {statuses.map(({ value, label }) => (
          <button
            type="button"
            key={value}
            aria-pressed={statusFilter === value}
            onClick={() => setStatusFilter(value)}
            className="cursor-pointer border-b-2 border-transparent py-2 text-[14px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] aria-pressed:border-[var(--brand)] aria-pressed:font-semibold aria-pressed:text-[var(--ink-primary)]"
          >
            {label}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          aria-label="收卷方式筛选"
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
            className="w-36 max-sm:min-h-[40px]"
            options={classFilterOptions}
          />
        )}

        <Select
          aria-label="任务状态筛选"
          size="sm"
          value={statusFilter}
          onValueChange={(v) => setStatusFilter(v as StatusFilter)}
          className="w-32 max-sm:min-h-[40px] md:hidden"
          options={statuses}
        />
      </div>

      <div className="relative w-full sm:min-w-[220px] sm:max-w-xs sm:flex-1">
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
    </div>
  );
}
