import { ClipboardCheck, Search } from 'lucide-react';
import { ListSyncError } from '@/components/ListSyncError';
import { Button, EmptyState } from '@/components/ui/primitives';
import { Skeleton } from '@/components/ui/controls';
import { patchSearchParams } from '@/lib/urlState';
import { AssessmentRow } from './AssessmentRow';
import type { TeacherDeskModel } from '../BatchesPage';

export function AssessmentLedger({ model }: { model: TeacherDeskModel }) {
  const {
    setSearchParams, search, modeFilter, statusFilter, searchInputRef, batchesQuery, assignmentsQuery,
    classesQuery, papersQuery,
  } = model.route;
  const {
    items, hasActiveFilter, searchMetadataPending, resultsComplete,
  } = model.ledger;

  return (
    <>
      {batchesQuery.isPending && assignmentsQuery.isPending ? (
        <div className="divide-y divide-[var(--border-default)] border-y border-[var(--border-default)]">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="flex items-center justify-between gap-4 px-5 py-4">
              <div className="space-y-1">
                <Skeleton className="h-4 w-56" />
                <Skeleton className="h-3 w-40" />
              </div>
              <Skeleton className="h-4 w-28" />
            </div>
          ))}
        </div>
      ) : items.length === 0 ? (
        batchesQuery.isPending || assignmentsQuery.isPending ? (
          <div className="flex items-center gap-2 border-y border-[var(--border-default)] px-4 py-3 text-sm text-[var(--ink-secondary)]" role="status">
            <Skeleton className="h-3 w-3 rounded-full" />
            正在同步其余列表，完整结果随后显示。
          </div>
        ) : searchMetadataPending ? (
          <div className="flex items-center gap-2 border-y border-[var(--border-default)] px-4 py-3 text-sm text-[var(--ink-secondary)]" role="status">
            正在同步班名和卷名，暂不判断没有匹配结果。
          </div>
        ) : !resultsComplete ? null : hasActiveFilter ? (
          <EmptyState
            icon={<Search className="h-6 w-6" />}
            title={statusFilter === 'review' && !search && modeFilter === 'all'
              ? '当前没有待复核的答卷' : '没有匹配的作业或阅卷任务'}
            description="尝试调整筛选条件或清空搜索关键词。"
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  searchInputRef.current?.focus();
                  patchSearchParams(setSearchParams, {
                    q: null,
                    classId: null,
                    mode: null,
                    status: null,
                  });
                }}
              >
                清除全部筛选
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon={<ClipboardCheck className="h-6 w-6" />}
            title="还没有作业或阅卷记录"
            description="拖入答卷图片或 PDF 开始批改，也可以给班级布置作业。"
          />
        )
      ) : (
        <div
          aria-label="作业与阅卷列表"
          data-slot="assessment-ledger"
          className="desk-ledger"
        >
          <div className="ledger-line ledger-head">
            <span>批次名称</span>
            <span>类型</span>
            <span>答卷数</span>
            <span>创建日期</span>
            <span>批阅状态</span>
          </div>
          {items.map(item => <AssessmentRow key={item.row.batchId} model={model} item={item} />)}
          {(batchesQuery.isPending || assignmentsQuery.isPending) && (
            <div className="flex items-center gap-2 px-1 py-2 text-xs text-[var(--ink-muted)]" role="status">
              <Skeleton className="h-3 w-3 rounded-full" />
              {batchesQuery.isPending ? '正在同步阅卷批次…' : '正在同步在线作业…'}
            </div>
          )}
          {searchMetadataPending && (
            <div className="px-1 py-2 text-xs text-[var(--ink-muted)]" role="status">
              正在同步班名和卷名，当前匹配结果可能不完整。
            </div>
          )}
        </div>
      )}
      <ListSyncError query={assignmentsQuery} label="在线作业" slot="assignments-error-banner" />
      <ListSyncError query={batchesQuery} label="阅卷批次" slot="batches-error-banner" />
      <ListSyncError query={classesQuery} label="班级信息" />
      <ListSyncError query={papersQuery} label="试卷信息" />
    </>
  );
}
