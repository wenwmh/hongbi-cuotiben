import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type BatchFeedSummary } from '@/lib/api';
import type { AssignmentSummaryView } from '@/lib/assignmentsApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { useToast } from '@/app/providers';

export interface BatchManageRow {
  batchId: string;
  displayTitle: string;
  createdAt: string;
  className: string | null;
  paperName: string | null;
  isOnlineAssignment: boolean;
  isOpenAssignment: boolean;
  runningCount: number;
  failedCount: number;
  doneCount: number;
  totalCount: number;
  submittedCount: number;
  returnedCount: number;
}

export interface BatchDeleteJob {
  id: string;
  label: string;
  state: '等待中' | '处理中' | '成功' | '失败';
  error?: string;
}

function isJobPending(job?: BatchDeleteJob): boolean {
  return job?.state === '等待中' || job?.state === '处理中';
}

export function useBatchManagement(rows: BatchManageRow[], filterKey: string) {
  const location = useLocation();
  const client = useQueryClient();
  const { push } = useToast();
  const epoch = getSessionEpoch();
  const queryKey = ['batch-delete-jobs', epoch] as const;

  const { data: jobs = [] } = useQuery<BatchDeleteJob[]>({
    queryKey,
    queryFn: skipToken,
  });

  const byId = new Map(jobs.map((job) => [job.id, job]));
  const busy = useCallback((id: string) => isJobPending(byId.get(id)), [byId]);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [confirmTargets, setConfirmTargets] = useState<BatchManageRow[] | null>(null);
  const pendingTargetsRef = useRef<BatchManageRow[] | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const confirmedRef = useRef(false);

  const dismissDialog = useCallback(() => {
    pendingTargetsRef.current = null;
    triggerRef.current = null;
    setConfirmTargets(null);
  }, []);

  useLayoutEffect(dismissDialog, [location, dismissDialog]);

  useLayoutEffect(() => {
    setSelectedIds(new Set());
    dismissDialog();
  }, [filterKey, dismissDialog]);

  useLayoutEffect(() => {
    if (!confirmTargets) return;
    const navigation =
      'navigation' in window && window.navigation instanceof EventTarget ? window.navigation : null;
    navigation?.addEventListener('currententrychange', dismissDialog);
    window.addEventListener('popstate', dismissDialog, true);
    window.addEventListener('pagehide', dismissDialog);
    return () => {
      navigation?.removeEventListener('currententrychange', dismissDialog);
      window.removeEventListener('popstate', dismissDialog, true);
      window.removeEventListener('pagehide', dismissDialog);
    };
  }, [confirmTargets, dismissDialog]);

  const available = rows.filter((row) => !isJobPending(byId.get(row.batchId)));
  const selected = available.filter((row) => selectedIds.has(row.batchId));

  const select = useCallback((id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    setSelectedIds((prev) => {
      const allSelected =
        available.length > 0 && available.every((row) => prev.has(row.batchId));
      if (allSelected) return new Set();
      return new Set(available.map((row) => row.batchId));
    });
  }, [available]);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const prepare = useCallback((targets: BatchManageRow[], button: HTMLButtonElement) => {
    const valid = targets.filter((t) => !isJobPending(byId.get(t.batchId)));
    if (!valid.length) return;
    confirmedRef.current = false;
    triggerRef.current = button;
    pendingTargetsRef.current = valid;
    setConfirmTargets(valid);
  }, [byId]);

  const cancel = useCallback(() => {
    confirmedRef.current = false;
    pendingTargetsRef.current = null;
    setConfirmTargets(null);
  }, []);

  const onCloseAutoFocus = useCallback((event: Event) => {
    const button = triggerRef.current;
    const wasConfirmed = confirmedRef.current;
    confirmedRef.current = false;
    if (pendingTargetsRef.current) return;
    triggerRef.current = null;
    if (!wasConfirmed && button?.isConnected && !button.disabled) {
      event.preventDefault();
      button.focus({ preventScroll: true });
      return;
    }
    if (wasConfirmed) {
      const fallback =
        document.querySelector<HTMLElement>('[data-slot="batches-bulk-progress"]') ??
        document.querySelector<HTMLElement>('[aria-label="全选当前列表"]:not([disabled])');
      if (fallback?.isConnected) {
        event.preventDefault();
        fallback.focus({ preventScroll: true });
      }
    }
  }, []);

  const runDeleteQueue = useCallback(
    (targets: BatchManageRow[]) => {
      const isCurrentSession = () => epoch === getSessionEpoch();
      const previous = client.getQueryData<BatchDeleteJob[]>(queryKey) ?? [];
      const ids = new Set(targets.map((item) => item.batchId));
      if (
        !targets.length ||
        !isCurrentSession() ||
        ids.size !== targets.length ||
        previous.some((job) => ids.has(job.id) && isJobPending(job))
      ) {
        return;
      }

      const retained = previous.some(isJobPending)
        ? previous.filter((job) => !ids.has(job.id))
        : [];
      const added: BatchDeleteJob[] = targets.map((item) => ({
        id: item.batchId,
        label: item.displayTitle,
        state: '等待中',
      }));
      client.setQueryData<BatchDeleteJob[]>(queryKey, [...retained, ...added]);

      const updateJob = (id: string, state: BatchDeleteJob['state'], error?: string) => {
        client.setQueryData<BatchDeleteJob[]>(queryKey, (current) =>
          current?.map((job) => (job.id === id ? { ...job, state, error } : job)),
        );
      };

      const queue = targets.values();
      let succeededCount = 0;
      let failedCount = 0;

      async function worker() {
        for (const item of queue) {
          if (!isCurrentSession()) return;
          updateJob(item.batchId, '处理中');
          try {
            await api.deleteBatch(item.batchId);
          } catch (error) {
            if (!isCurrentSession() || error instanceof StaleSessionError) return;
            const reason =
              error instanceof ApiError
                ? error.message || '当前状态暂不允许删除，请核对后重试'
                : error instanceof Error
                  ? error.message || '删除失败，请稍后重试'
                  : '删除失败，请稍后重试';
            failedCount += 1;
            updateJob(item.batchId, '失败', reason);
            continue;
          }
          if (!isCurrentSession()) return;
          succeededCount += 1;
          client.removeQueries({ queryKey: ['batch', item.batchId] });
          client.setQueriesData<BatchFeedSummary[]>({ queryKey: ['batches'] }, (list) =>
            Array.isArray(list) ? list.filter((b) => b.id !== item.batchId) : list,
          );
          client.setQueriesData<AssignmentSummaryView[]>({ queryKey: ['assignments'] }, (list) =>
            Array.isArray(list) ? list.filter((a) => a.batchId !== item.batchId) : list,
          );
          setSelectedIds((prev) => {
            if (!prev.has(item.batchId)) return prev;
            const next = new Set(prev);
            next.delete(item.batchId);
            return next;
          });
          updateJob(item.batchId, '成功');
        }
      }

      void Promise.all(Array.from({ length: Math.min(3, targets.length) }, worker)).then(() => {
        if (!isCurrentSession()) return;
        void client.invalidateQueries({ queryKey: ['batches'] });
        void client.invalidateQueries({ queryKey: ['assignments'] });
        void client.invalidateQueries({ queryKey: ['assignment'] });
        void client.invalidateQueries({ queryKey: ['mistakes'] });
        void client.invalidateQueries({ queryKey: ['class-student-mistakes'] });
        if (succeededCount > 0 && failedCount === 0) {
          push(
            targets.length === 1
              ? `已永久删除「${targets[0].displayTitle}」`
              : `已永久删除 ${succeededCount} 项作业 / 阅卷任务`,
            'success',
          );
        } else if (succeededCount > 0 && failedCount > 0) {
          push(`已删除 ${succeededCount} 项，${failedCount} 项未删除，可在列表中查看原因并重试`, 'info');
        } else if (failedCount > 0) {
          push(`${failedCount} 项未删除，可在列表中查看原因并重试`, 'error');
        }
      });
    },
    [client, epoch, push, queryKey],
  );

  const confirm = useCallback(() => {
    const targets = confirmTargets;
    if (!targets || targets !== pendingTargetsRef.current) return;
    confirmedRef.current = true;
    dismissDialog();
    const visibleIds = new Set(available.map((row) => row.batchId));
    if (!targets.every((item) => visibleIds.has(item.batchId))) {
      push('列表已变化，请核对当前任务后重新确认删除', 'info');
      return;
    }
    runDeleteQueue(targets);
  }, [available, confirmTargets, dismissDialog, push, runDeleteQueue]);

  const retryFailed = useCallback(() => {
    const failedJobs = jobs.filter((job) => job.state === '失败');
    if (!failedJobs.length) return;
    const rowById = new Map(rows.map((row) => [row.batchId, row]));
    const targets: BatchManageRow[] = failedJobs.map((job) => {
      const live = rowById.get(job.id);
      if (live) return live;
      return {
        batchId: job.id,
        displayTitle: job.label,
        createdAt: '',
        className: null,
        paperName: null,
        isOnlineAssignment: false,
        isOpenAssignment: false,
        runningCount: 0,
        failedCount: 0,
        doneCount: 0,
        totalCount: 0,
        submittedCount: 0,
        returnedCount: 0,
      };
    });
    runDeleteQueue(targets);
  }, [jobs, rows, runDeleteQueue]);

  const clearJobs = useCallback(() => {
    client.setQueryData<BatchDeleteJob[]>(queryKey, (current) => current?.filter(isJobPending));
  }, [client, queryKey]);

  const hasRunningJobs = jobs.some(isJobPending);
  const failedJobs = jobs.filter((job) => job.state === '失败');

  return {
    jobs,
    failedJobs,
    hasRunningJobs,
    available,
    selected,
    selectedIds,
    busy,
    select,
    toggleAll,
    clearSelection,
    confirmTargets,
    prepare,
    cancel,
    confirm,
    onCloseAutoFocus,
    retryFailed,
    clearJobs,
  };
}
