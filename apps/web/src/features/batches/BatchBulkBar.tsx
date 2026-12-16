import { useRef } from 'react';
import { RotateCcw, Trash2 } from 'lucide-react';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { Checkbox } from '@/components/ui/controls';
import { Button } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { formatDateTime } from '@/lib/format';
import type { BatchManageRow, useBatchManagement } from './useBatchManagement';

type Management = ReturnType<typeof useBatchManagement>;

function describeBatchRowScope(row: BatchManageRow): string {
  const parts: string[] = [];
  if (row.isOnlineAssignment) {
    parts.push(row.isOpenAssignment ? '在线作业 · 收交中' : '在线作业 · 已截止');
    parts.push(`已交 ${row.submittedCount} 份`);
    if (row.returnedCount > 0) parts.push(`已发还 ${row.returnedCount} 份`);
  } else if (row.totalCount === 0) {
    parts.push('空批次 · 0/0 份');
  } else {
    parts.push(`已完成 ${row.doneCount}/${row.totalCount} 份`);
    if (row.failedCount > 0) parts.push(`失败 ${row.failedCount} 份`);
  }
  if (row.runningCount > 0) parts.push(`批改中 ${row.runningCount} 份`);
  if (row.createdAt) parts.push(formatDateTime(row.createdAt));
  return parts.join(' · ');
}

export function BatchBulkBar({
  management,
  totalVisible,
}: {
  management: Management;
  totalVisible: number;
}) {
  const {
    jobs,
    failedJobs,
    hasRunningJobs,
    available,
    selected,
    toggleAll,
    clearSelection,
    prepare,
    retryFailed,
    clearJobs,
  } = management;

  if (totalVisible === 0 && jobs.length === 0) return null;

  const doneCount = jobs.filter((job) => job.state === '成功' || job.state === '失败').length;
  const succeededCount = jobs.filter((job) => job.state === '成功').length;
  const failedCount = failedJobs.length;
  const isFinished = jobs.length > 0 && doneCount === jobs.length;
  const hasActiveState = selected.length > 0 || jobs.length > 0;

  return (
    <div
      data-slot="batches-bulk-bar"
      className={cn(
        'sticky top-0 z-20 rounded-[6px] border px-3.5 py-2.5 text-xs transition-colors',
        hasActiveState
          ? 'border-[var(--brand-border)] bg-[var(--brand-tint)]'
          : 'border-[var(--border-default)] bg-[var(--bg-surface)]',
      )}
    >
      {totalVisible > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex min-h-8 max-sm:min-h-[40px] cursor-pointer select-none items-center gap-2 font-medium text-[var(--ink-primary)]">
              <Checkbox
                aria-label="全选当前列表"
                disabled={available.length === 0}
                className="data-[state=indeterminate]:bg-[var(--brand)] data-[state=indeterminate]:[&_svg]:hidden data-[state=indeterminate]:after:h-0.5 data-[state=indeterminate]:after:w-2 data-[state=indeterminate]:after:bg-white"
                checked={
                  selected.length > 0 && selected.length < available.length
                    ? 'indeterminate'
                    : selected.length > 0 && available.length > 0
                }
                onCheckedChange={toggleAll}
              />
              <span>全选当前列表（{available.length}）</span>
            </label>
            <span aria-live="polite" className="text-[var(--ink-secondary)]">
              已选 <strong className="font-mono-data text-[var(--ink-primary)]">{selected.length}</strong> 项
            </span>
            {available.length < totalVisible && (
              <span className="text-[var(--ink-muted)]">
                {totalVisible - available.length} 项删除中
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {selected.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="max-sm:min-h-[40px] text-[var(--ink-secondary)]"
                onClick={clearSelection}
              >
                取消选择
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={selected.length === 0}
              className={cn(
                'max-sm:min-h-[40px]',
                selected.length > 0 &&
                  'border-[var(--verdict-wrong-border)] text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)]',
              )}
              onClick={(event) => prepare(selected, event.currentTarget)}
            >
              <Trash2 className="h-3.5 w-3.5" />
              批量删除{selected.length > 0 ? `（${selected.length}）` : ''}
            </Button>
          </div>
        </div>
      )}

      {jobs.length > 0 && (
        <div
          data-slot="batches-bulk-progress"
          tabIndex={-1}
          className={cn(
            'space-y-2 rounded-[4px] text-xs text-[var(--ink-secondary)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
            totalVisible > 0 && 'mt-2 border-t border-[var(--border-default)]/70 pt-2',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span role="status" className="font-medium text-[var(--ink-primary)]">
              删除任务 · 已完成 {doneCount}/{jobs.length} · 成功 {succeededCount} · 失败 {failedCount}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {isFinished && failedCount > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={hasRunningJobs}
                  className="max-sm:min-h-[40px] border-[var(--verdict-wrong-border)] text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)]"
                  onClick={retryFailed}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  重试失败项（{failedCount}）
                </Button>
              )}
              {isFinished && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="max-sm:min-h-[40px] text-[var(--ink-secondary)]"
                  onClick={clearJobs}
                >
                  收起结果
                </Button>
              )}
            </div>
          </div>

          <details open={failedCount > 0} className="min-w-0">
            <summary className="cursor-pointer py-0.5 text-[11px] text-[var(--ink-secondary)]">
              {failedCount > 0 ? `查看失败原因与逐项结果（${failedCount} 项未删除）` : '查看逐项删除结果'}
            </summary>
            <ul className="mt-1.5 max-h-44 space-y-1 overflow-y-auto pb-1 text-[11px]">
              {jobs.map((job) => (
                <li
                  key={job.id}
                  className={cn(
                    'break-words rounded-[4px] px-2 py-1',
                    job.state === '失败'
                      ? 'border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)]'
                      : 'bg-[var(--bg-surface)]/80 text-[var(--ink-secondary)]',
                  )}
                >
                  <span className="font-medium text-[var(--ink-primary)]">{job.label}</span>
                  <span> · {job.state}</span>
                  {job.error ? <span>：{job.error}</span> : null}
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}
    </div>
  );
}

export function BatchDeleteDialog({ management }: { management: Management }) {
  const { confirmTargets, cancel, confirm, onCloseAutoFocus } = management;
  const lastTargetsRef = useRef<BatchManageRow[]>([]);
  if (confirmTargets && confirmTargets.length > 0) {
    lastTargetsRef.current = confirmTargets;
  }
  const targets = confirmTargets ?? lastTargetsRef.current;
  const protectedCount = targets.filter((t) => t.isOpenAssignment || t.runningCount > 0).length;

  const title =
    targets.length === 1
      ? `确认永久删除「${targets[0].displayTitle}」？`
      : `确认永久删除选中的 ${targets.length} 项作业 / 阅卷任务？`;

  return (
    <ConfirmDialog
      open={Boolean(confirmTargets)}
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      title={title}
      description="删除后将永久移除该任务下的答卷原图、逐题批改记录与批注；如关联在线作业，已发还给学生的该次作业记录与作答附件也将一并清除，且无法恢复。题库原题与试卷不受影响。"
      confirmLabel={targets.length > 1 ? `确认永久删除（${targets.length} 项）` : '确认永久删除'}
      tone="danger"
      onConfirm={confirm}
    >
      <div className="space-y-2.5">
        {protectedCount > 0 && (
          <p className="rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-3 py-2 text-[11px] leading-relaxed text-[var(--verdict-review)]">
            注意：所选范围中有 {protectedCount} 项仍处于开放收卷或批改进行中，系统会保护跳过并保留在列表，请先关闭作业或等待批改完成后重试。
          </p>
        )}
        <ol className="max-h-52 list-inside list-decimal space-y-1.5 overflow-y-auto text-xs">
          {targets.map((row) => (
            <li key={row.batchId} className="break-words text-[var(--ink-primary)]">
              <span className="font-medium">{row.displayTitle}</span>
              <span className="ml-1 text-[11px] text-[var(--ink-muted)]">
                （{describeBatchRowScope(row)}）
              </span>
            </li>
          ))}
        </ol>
      </div>
    </ConfirmDialog>
  );
}
