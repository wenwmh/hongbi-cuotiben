import { useRef } from 'react';
import { FileCode2, Printer, RotateCcw } from 'lucide-react';
import type { Topic } from '@hongbi/schema';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { Checkbox } from '@/components/ui/controls';
import { Button, Select } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import type { MistakeBulkTarget, useMistakeBulkDelete } from './useMistakeBulkDelete';

type BulkDeleteState = ReturnType<typeof useMistakeBulkDelete>;

export function MistakeSelectAllBar({
  totalVisible,
  checkedCount,
  disabled = false,
  onToggleAll,
  onClear,
}: {
  totalVisible: number;
  checkedCount: number;
  disabled?: boolean;
  onToggleAll: (checked: boolean) => void;
  onClear: () => void;
}) {
  if (totalVisible === 0) return null;
  const allChecked = checkedCount > 0 && checkedCount === totalVisible;
  const indeterminate = checkedCount > 0 && checkedCount < totalVisible;
  return (
    <div className="no-print flex items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-1.5 text-[11px] text-[var(--ink-secondary)]">
      <label className="inline-flex max-sm:min-h-[40px] items-center gap-2 cursor-pointer select-none">
        <Checkbox
          checked={indeterminate ? 'indeterminate' : allChecked}
          disabled={disabled}
          aria-label="全选当前列表"
          className="data-[state=indeterminate]:bg-[var(--brand)] data-[state=indeterminate]:[&_svg]:hidden data-[state=indeterminate]:after:h-0.5 data-[state=indeterminate]:after:w-2 data-[state=indeterminate]:after:bg-white"
          onCheckedChange={() => onToggleAll(!allChecked)}
        />
        <span>全选（{totalVisible}）</span>
      </label>
      {checkedCount > 0 && (
        <button
          type="button"
          disabled={disabled}
          onClick={onClear}
          className="max-sm:min-h-[40px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:underline disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
        >
          清空已选（{checkedCount}）
        </button>
      )}
    </div>
  );
}

export function MistakeBulkBar({
  visibleCheckedTargets,
  bulkDelete,
  topics,
  bulkTopicId,
  onBulkTopicIdChange,
  topicPending,
  onApplyTopic,
  onAssemble,
  onOpenPrint,
  onClearSelection,
}: {
  visibleCheckedTargets: MistakeBulkTarget[];
  bulkDelete: BulkDeleteState;
  topics: Topic[];
  bulkTopicId: string;
  onBulkTopicIdChange: (value: string) => void;
  topicPending: boolean;
  onApplyTopic: () => void;
  onAssemble: () => void;
  onOpenPrint: () => void;
  onClearSelection: () => void;
}) {
  const { jobs, failedJobs, hasRunningJobs, prepare, retryFailed, clearJobs } = bulkDelete;
  const checkedCount = visibleCheckedTargets.length;
  if (checkedCount === 0 && jobs.length === 0) return null;

  const doneCount = jobs.filter((job) => job.state === '成功' || job.state === '失败').length;
  const succeededCount = jobs.filter((job) => job.state === '成功').length;
  const failedCount = failedJobs.length;
  const isFinished = jobs.length > 0 && doneCount === jobs.length;

  return (
    <div
      data-slot="mistakes-bulk-bar"
      className="no-print shrink-0 space-y-2 border-t border-[var(--brand-border)] bg-[var(--brand-tint)]/65 p-3 text-xs"
    >
      {checkedCount > 0 && (
        <>
          <div className="flex items-center justify-between">
            <span aria-live="polite" className="font-medium text-[var(--ink-primary)]">
              已选 {checkedCount} 道
            </span>
            <button
              type="button"
              onClick={onClearSelection}
              className="max-sm:min-h-[40px] text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:underline cursor-pointer"
            >
              取消选择
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="brand"
              className="max-sm:min-h-[40px]"
              disabled={hasRunningJobs}
              onClick={onAssemble}
            >
              <FileCode2 className="h-3 w-3" />
              一键组卷
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="max-sm:min-h-[40px]"
              disabled={hasRunningJobs}
              onClick={onOpenPrint}
            >
              <Printer className="h-3 w-3" />
              出练习卷
            </Button>
            <Button
              type="button"
              size="sm"
              variant="danger"
              className="max-sm:min-h-[40px]"
              disabled={topicPending || hasRunningJobs}
              onClick={(event) => prepare(visibleCheckedTargets, event.currentTarget)}
            >
              删除
            </Button>
          </div>
          {topics.length > 0 && (
            <div className="flex items-center gap-1.5">
              <Select
                aria-label="批量归入目标专题"
                value={bulkTopicId}
                disabled={hasRunningJobs}
                onChange={(e) => onBulkTopicIdChange(e.target.value)}
                className="sm:h-7 max-sm:min-h-[40px] flex-1 sm:text-[11px] max-sm:text-sm"
              >
                <option value="">归入专题…</option>
                {topics.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </Select>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
                disabled={!bulkTopicId || topicPending || hasRunningJobs}
                onClick={onApplyTopic}
              >
                应用
              </Button>
            </div>
          )}
        </>
      )}

      {jobs.length > 0 && (
        <div
          data-slot="mistakes-bulk-progress"
          tabIndex={-1}
          className={cn(
            'space-y-1.5 rounded-[4px] text-[11px] text-[var(--ink-secondary)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
            checkedCount > 0 && 'border-t border-[var(--border-default)] pt-2',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span role="status" className="font-medium text-[var(--ink-primary)]">
              删除错题 · 已完成 {doneCount}/{jobs.length} · 成功 {succeededCount} · 失败 {failedCount}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {isFinished && failedCount > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={hasRunningJobs}
                  className="max-sm:min-h-[40px] border-[var(--verdict-wrong-border)] text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)]"
                  onClick={retryFailed}
                >
                  <RotateCcw className="h-3 w-3" />
                  重试失败项（{failedCount}）
                </Button>
              )}
              {isFinished && (
                <button
                  type="button"
                  onClick={clearJobs}
                  className="max-sm:min-h-[40px] px-1 underline text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  收起结果
                </button>
              )}
            </div>
          </div>
          <details open={failedCount > 0} className="min-w-0">
            <summary className="cursor-pointer py-0.5 text-[11px]">
              {failedCount > 0 ? `查看失败原因（${failedCount} 道未删除）` : '查看逐项删除结果'}
            </summary>
            <ul className="mt-1 max-h-36 space-y-1 overflow-y-auto pb-1">
              {jobs.map((job) => (
                <li
                  key={job.key}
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

export function MistakeBulkDeleteDialog({ bulkDelete }: { bulkDelete: BulkDeleteState }) {
  const { confirmTargets, cancel, confirm, onCloseAutoFocus } = bulkDelete;
  const lastTargetsRef = useRef<MistakeBulkTarget[]>([]);
  if (confirmTargets && confirmTargets.length > 0) {
    lastTargetsRef.current = confirmTargets;
  }
  const targets = confirmTargets ?? lastTargetsRef.current;
  const totalRecords = targets.reduce((sum, item) => sum + item.memberIds.length, 0);

  return (
    <ConfirmDialog
      open={Boolean(confirmTargets)}
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      title={`确认永久删除当前选中的 ${targets.length} 道错题？`}
      description={`仅删除当前列表可见且已勾选的共 ${totalRecords} 条错题记录及其批注、变式题与配图；原答卷与题库原题保留，删除后无法恢复。`}
      confirmLabel={`确认永久删除（${targets.length} 道）`}
      tone="danger"
      onConfirm={confirm}
    >
      <ol className="max-h-52 list-inside list-decimal space-y-1.5 overflow-y-auto text-xs">
        {targets.map((item) => (
          <li key={item.key} className="break-words text-[var(--ink-primary)]">
            <span className="font-medium">{item.title}</span>
            {item.memberIds.length > 1 && (
              <span className="ml-1 text-[11px] text-[var(--ink-muted)]">
                （含 {item.memberIds.length} 条学生错题记录）
              </span>
            )}
          </li>
        ))}
      </ol>
    </ConfirmDialog>
  );
}
