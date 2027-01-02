import { RotateCcw } from 'lucide-react';
import { Button, Input, Select } from '@/components/ui/primitives';
import { MultiSelectFilter } from '@/components/ui/multi-select-filter';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { historyTimeWindowOptions, type HistoryTimeWindow } from './assessment';

const SOURCE_OPTIONS = [
  { value: '作业', label: '平时作业' },
  { value: '出门考', label: '出门考' },
  { value: '考试', label: '阶段考试' },
] as const;

export function HistoryFilterBar({
  timeWindow,
  onTimeWindowChange,
  from,
  to,
  onFromChange,
  onToChange,
  selectedSources,
  onSourcesChange,
  topicOptions,
  selectedTopics,
  onTopicsChange,
  repeatOnly,
  onRepeatOnlyChange,
  hasActiveFilters,
  onResetFilters,
}: {
  timeWindow: HistoryTimeWindow;
  onTimeWindowChange: (next: HistoryTimeWindow) => void;
  from: string;
  to: string;
  onFromChange: (next: string) => void;
  onToChange: (next: string) => void;
  selectedSources: readonly string[];
  onSourcesChange: (next: string[]) => void;
  topicOptions: readonly string[];
  selectedTopics: readonly string[];
  onTopicsChange: (next: string[]) => void;
  repeatOnly: boolean;
  onRepeatOnlyChange: (next: boolean) => void;
  hasActiveFilters: boolean;
  onResetFilters: () => void;
}) {
  return (
    <div
      data-slot="history-filter-bar"
      className="flex flex-wrap items-center gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2"
    >
      <Select
        aria-label="时间范围"
        size="sm"
        className="w-40 max-sm:w-full"
        value={timeWindow}
        options={historyTimeWindowOptions.map((opt) => ({ value: opt.value, label: opt.label }))}
        onValueChange={(val) => onTimeWindowChange(val as HistoryTimeWindow)}
      />

      {timeWindow === 'custom' && (
        <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-[var(--ink-secondary)]">
          <Input
            type="date"
            aria-label="开始日期"
            value={from}
            onChange={(e) => onFromChange(e.target.value)}
            className="h-8 w-36 px-2 text-[12px]"
          />
          <span>至</span>
          <Input
            type="date"
            aria-label="结束日期（不含）"
            value={to}
            onChange={(e) => onToChange(e.target.value)}
            className="h-8 w-36 px-2 text-[12px]"
          />
        </div>
      )}

      <MultiSelectFilter
        label="考点"
        ariaLabel="考点筛选"
        allLabel="全部考点"
        emptyText="该生暂无标注考点"
        options={topicOptions.map((t) => ({ value: t, label: t }))}
        value={selectedTopics}
        onChange={onTopicsChange}
      />

      <MultiSelectFilter
        label="来源"
        ariaLabel="来源筛选"
        allLabel="全部来源"
        options={SOURCE_OPTIONS}
        value={selectedSources}
        onChange={onSourcesChange}
      />

      <SegmentedControl
        aria-label="错频筛选"
        size="sm"
        value={repeatOnly ? 'repeat' : 'all'}
        options={[
          { value: 'all', label: '全部' },
          { value: 'repeat', label: '反复错 ≥2 次' },
        ]}
        onValueChange={(val) => onRepeatOnlyChange(val === 'repeat')}
      />

      {hasActiveFilters && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onResetFilters}
          className="ml-auto h-8 px-2 text-[12px] text-[var(--ink-secondary)]"
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          重置筛选
        </Button>
      )}
    </div>
  );
}
