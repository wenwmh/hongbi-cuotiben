import { useRef } from 'react';
import { RotateCcw, UserMinus } from 'lucide-react';
import type { User } from '@hongbi/schema';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { Checkbox } from '@/components/ui/controls';
import { Button } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import type { useRosterBulkRemoval } from './useRosterBulkRemoval';

type RemovalState = ReturnType<typeof useRosterBulkRemoval>;

export function RosterSelectAllCheckbox({
  removal,
}: {
  removal: RemovalState;
}) {
  const { available, selected, toggleAll } = removal;
  const indeterminate = selected.length > 0 && selected.length < available.length;
  const allChecked = available.length > 0 && selected.length === available.length;
  return (
    <Checkbox
      aria-label="全选当前花名册"
      disabled={available.length === 0}
      className="data-[state=indeterminate]:bg-[var(--brand)] data-[state=indeterminate]:[&_svg]:hidden data-[state=indeterminate]:after:h-0.5 data-[state=indeterminate]:after:w-2 data-[state=indeterminate]:after:bg-white"
      checked={indeterminate ? 'indeterminate' : allChecked}
      onCheckedChange={toggleAll}
    />
  );
}

export function ClassRosterBulkBar({
  removal,
  totalVisible,
}: {
  removal: RemovalState;
  totalVisible: number;
}) {
  const {
    jobs,
    failedJobs,
    hasRunningJobs,
    available,
    selected,
    clearSelection,
    prepare,
    retryFailed,
    clearJobs,
  } = removal;

  if (totalVisible === 0 && jobs.length === 0) return null;

  const doneCount = jobs.filter((job) => job.state === '成功' || job.state === '失败').length;
  const succeededCount = jobs.filter((job) => job.state === '成功').length;
  const failedCount = failedJobs.length;
  const isFinished = jobs.length > 0 && doneCount === jobs.length;
  const hasActiveState = selected.length > 0 || jobs.length > 0;

  return (
    <div
      data-slot="class-roster-bulk-bar"
      className={cn(
        'border-b px-4 py-2 text-xs transition-colors sm:px-5',
        hasActiveState
          ? 'border-[var(--brand-border)] bg-[var(--brand-tint)]'
          : 'border-[var(--border-default)] bg-[var(--bg-subtle)]/50',
      )}
    >
      {totalVisible > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <span aria-live="polite" className="text-[var(--ink-secondary)]">
              已选 <strong className="font-mono-data text-[var(--ink-primary)]">{selected.length}</strong> / {available.length} 人
            </span>
            {available.length < totalVisible && (
              <span className="text-[var(--ink-muted)]">
                {totalVisible - available.length} 人移出处理中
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
              disabled={selected.length === 0 || hasRunningJobs}
              className={cn(
                'max-sm:min-h-[40px]',
                selected.length > 0 &&
                  'border-[var(--verdict-wrong-border)] text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)]',
              )}
              onClick={(event) => prepare(selected, event.currentTarget)}
            >
              <UserMinus className="h-3.5 w-3.5" />
              批量移出班级{selected.length > 0 ? `（${selected.length}）` : ''}
            </Button>
          </div>
        </div>
      )}

      {jobs.length > 0 && (
        <div
          data-slot="class-roster-bulk-progress"
          tabIndex={-1}
          className={cn(
            'space-y-1.5 text-xs text-[var(--ink-secondary)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] rounded-[4px]',
            totalVisible > 0 && 'mt-2 border-t border-[var(--border-default)]/70 pt-2',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span role="status" className="font-medium text-[var(--ink-primary)]">
              移出班级 · 已完成 {doneCount}/{jobs.length} · 成功 {succeededCount} · 失败 {failedCount}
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
            <summary className="cursor-pointer py-0.5 text-[11px]">
              {failedCount > 0 ? `查看失败原因与逐项结果（${failedCount} 人未移出）` : '查看逐项移出结果'}
            </summary>
            <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto pb-1 text-[11px]">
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
                  <span className="font-medium text-[var(--ink-primary)]">{job.username}</span>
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

export function ClassRosterBulkDialog({
  removal,
  className,
}: {
  removal: RemovalState;
  className: string;
}) {
  const { confirmTargets, cancel, confirm, onCloseAutoFocus } = removal;
  const lastTargetsRef = useRef<User[]>([]);
  if (confirmTargets && confirmTargets.length > 0) {
    lastTargetsRef.current = confirmTargets;
  }
  const targets = confirmTargets ?? lastTargetsRef.current;

  return (
    <ConfirmDialog
      open={Boolean(confirmTargets)}
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      title={`确认将选中的 ${targets.length} 名学生移出「${className}」？`}
      description="移出后该生不再收到本班新作业，其历史已交答卷与个人错题记录不受影响；后续可凭 6 位班级码重新加入。"
      confirmLabel={`确认移出（${targets.length} 人）`}
      tone="danger"
      onConfirm={confirm}
    >
      <ol className="max-h-48 list-inside list-decimal space-y-1 overflow-y-auto text-xs">
        {targets.map((student) => (
          <li key={student.id} className="break-all font-medium text-[var(--ink-primary)]">
            {student.displayName || student.username}
          </li>
        ))}
      </ol>
    </ConfirmDialog>
  );
}
