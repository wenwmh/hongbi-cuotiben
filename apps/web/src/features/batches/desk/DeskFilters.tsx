import { Search, X } from 'lucide-react';
import { Input, Select } from '@/components/ui/primitives';
import { patchSearchParams } from '@/lib/urlState';
import type { StatusFilter } from '../../desk/useDeskRoute';
import { BatchBulkBar } from '../BatchBulkBar';
import type { TeacherDeskModel } from '../BatchesPage';

const statuses: { value: StatusFilter; label: string }[] = [
  { value: 'all', label: '全部状态' },
  { value: 'review', label: '待复核' },
  { value: 'running', label: '批改中' },
  { value: 'done', label: '已完成' },
  { value: 'failed', label: '有失败' },
];

export function DeskFilters({ model }: { model: TeacherDeskModel }) {
  const { search, modeFilter, statusFilter, setSearch, setSearchParams, setStatusFilter, searchInputRef } = model.route;
  const { items, batchManagement, queue, total, onlineCount, listSourcesComplete } = model.ledger;
  const active = modeFilter === 'assignment' ? 'assignment' : statusFilter === 'review' ? 'review' : 'all';
  const tabs = [
    { value: 'all', label: '全部批次', count: total },
    { value: 'review', label: '待复核', count: queue.length },
    { value: 'assignment', label: '在线作业', count: onlineCount },
  ];

  return (
    <div className="desk-filters">
      <div role="group" aria-label="批次筛选" className="desk-tabs">
        {tabs.map(({ value, label, count }) => (
          <button
            type="button"
            key={value}
            aria-pressed={active === value}
            onClick={() => patchSearchParams(setSearchParams, {
              mode: value === 'assignment' ? value : null,
              status: value === 'review' ? value : null,
            })}
          >
            {label} <span className="desk-badge">{listSourcesComplete ? count : '—'}</span>
          </button>
        ))}
      </div>
      <div className="desk-search">
        <Search size={16} />
        <Input
          ref={searchInputRef}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="搜索作业或班级"
          placeholder="搜索作业或班级"
        />
        {search && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => {
              setSearch('');
              searchInputRef.current?.focus();
            }}
          >
            <X size={15} />
          </button>
        )}
      </div>
      <Select
        aria-label="批阅状态"
        size="sm"
        value={statusFilter}
        onValueChange={(v) => setStatusFilter(v as StatusFilter)}
        className="desk-select"
        options={statuses}
      />
      <BatchBulkBar management={batchManagement} totalVisible={items.length} />
    </div>
  );
}
