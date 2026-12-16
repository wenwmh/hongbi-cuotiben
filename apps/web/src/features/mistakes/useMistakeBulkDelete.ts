import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MistakeView } from '@hongbi/schema';
import { api, ApiError } from '@/lib/api';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { useToast } from '@/app/providers';

export interface MistakeBulkTarget {
  key: string;
  title: string;
  memberIds: string[];
  errorCount: number;
}

export interface MistakeDeleteJob {
  key: string;
  label: string;
  memberIds: string[];
  errorCount: number;
  state: '等待中' | '处理中' | '成功' | '失败';
  error?: string;
}

export const MISTAKE_BULK_CHUNK_SIZE = 200;

export function chunkMistakeIds(ids: string[], size = MISTAKE_BULK_CHUNK_SIZE): string[][] {
  const chunks: string[][] = [];
  for (let offset = 0; offset < ids.length; offset += size) {
    chunks.push(ids.slice(offset, offset + size));
  }
  return chunks;
}

function isJobPending(job?: MistakeDeleteJob): boolean {
  return job?.state === '等待中' || job?.state === '处理中';
}

export function useMistakeBulkDelete({
  visibleTargets,
  onRemovedIds,
}: {
  visibleTargets: MistakeBulkTarget[];
  onRemovedIds: (deletedIds: string[]) => void;
}) {
  const location = useLocation();
  const client = useQueryClient();
  const { push } = useToast();
  const epoch = getSessionEpoch();
  const queryKey = ['mistake-delete-jobs', epoch] as const;

  const { data: jobs = [] } = useQuery<MistakeDeleteJob[]>({
    queryKey,
    queryFn: skipToken,
  });

  const byKey = new Map(jobs.map((job) => [job.key, job]));
  const busy = useCallback((key: string) => isJobPending(byKey.get(key)), [byKey]);

  const [confirmTargets, setConfirmTargets] = useState<MistakeBulkTarget[] | null>(null);
  const pendingTargetsRef = useRef<MistakeBulkTarget[] | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const confirmedRef = useRef(false);

  const dismissDialog = useCallback(() => {
    pendingTargetsRef.current = null;
    triggerRef.current = null;
    setConfirmTargets(null);
  }, []);

  useLayoutEffect(dismissDialog, [location, dismissDialog]);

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

  const prepare = useCallback(
    (targets: MistakeBulkTarget[], button: HTMLButtonElement) => {
      const valid = targets.filter((t) => t.memberIds.length > 0 && !isJobPending(byKey.get(t.key)));
      if (!valid.length) return;
      confirmedRef.current = false;
      triggerRef.current = button;
      pendingTargetsRef.current = valid;
      setConfirmTargets(valid);
    },
    [byKey],
  );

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
        document.querySelector<HTMLElement>('[data-slot="mistakes-bulk-progress"]') ??
        document.querySelector<HTMLElement>('[aria-label="全选当前列表"]:not([disabled])') ??
        document.querySelector<HTMLElement>('[aria-label="搜索高频错题"]');
      if (fallback?.isConnected) {
        event.preventDefault();
        fallback.focus({ preventScroll: true });
      }
    }
  }, []);

  const runQueue = useCallback(
    (targets: MistakeBulkTarget[]) => {
      const isCurrentSession = () => epoch === getSessionEpoch();
      const previous = client.getQueryData<MistakeDeleteJob[]>(queryKey) ?? [];
      const keys = new Set(targets.map((t) => t.key));
      if (
        !targets.length ||
        !isCurrentSession() ||
        keys.size !== targets.length ||
        previous.some((job) => keys.has(job.key) && isJobPending(job))
      ) {
        return;
      }

      const retained = previous.some(isJobPending)
        ? previous.filter((job) => !keys.has(job.key))
        : [];
      const added: MistakeDeleteJob[] = targets.map((t) => ({
        key: t.key,
        label: t.title,
        memberIds: t.memberIds,
        errorCount: t.errorCount,
        state: '等待中',
      }));
      client.setQueryData<MistakeDeleteJob[]>(queryKey, [...retained, ...added]);

      const updateJob = (
        key: string,
        state: MistakeDeleteJob['state'],
        error?: string,
        memberIds?: string[],
      ) => {
        client.setQueryData<MistakeDeleteJob[]>(queryKey, (current) =>
          current?.map((job) =>
            job.key === key
              ? { ...job, state, error, ...(memberIds ? { memberIds } : {}) }
              : job,
          ),
        );
      };

      const queue = targets.values();
      let succeededClusters = 0;
      let succeededRecords = 0;
      let failedClusters = 0;

      async function worker() {
        for (const target of queue) {
          if (!isCurrentSession()) return;
          updateJob(target.key, '处理中');
          let updated = 0;
          const deletedChunks: string[] = [];
          const chunks = chunkMistakeIds(target.memberIds);
          try {
            for (const chunk of chunks) {
              if (!isCurrentSession()) return;
              const res = await api.bulkMistakes({ ids: chunk, action: 'delete' });
              updated += res?.updated ?? chunk.length;
              deletedChunks.push(...chunk);
            }
          } catch (error) {
            if (!isCurrentSession() || error instanceof StaleSessionError) return;
            if (deletedChunks.length > 0) {
              const partialSet = new Set(deletedChunks);
              client.setQueriesData<MistakeView[]>({ queryKey: ['mistakes'] }, (rows) =>
                Array.isArray(rows) ? rows.filter((m) => !partialSet.has(m.id)) : rows,
              );
              onRemovedIds(deletedChunks);
            }
            const remainingIds =
              deletedChunks.length > 0
                ? target.memberIds.filter((id) => !deletedChunks.includes(id))
                : target.memberIds;
            const reason =
              error instanceof ApiError
                ? error.message || '删除失败，请核对后重试'
                : error instanceof Error
                  ? error.message || '删除失败，请稍后重试'
                  : '删除失败，请稍后重试';
            failedClusters += 1;
            updateJob(target.key, '失败', reason, remainingIds);
            continue;
          }
          if (!isCurrentSession()) return;
          succeededClusters += 1;
          succeededRecords += updated;
          const deletedSet = new Set(target.memberIds);
          client.setQueriesData<MistakeView[]>({ queryKey: ['mistakes'] }, (rows) =>
            Array.isArray(rows) ? rows.filter((m) => !deletedSet.has(m.id)) : rows,
          );
          onRemovedIds(target.memberIds);
          updateJob(target.key, '成功');
        }
      }

      void Promise.all(Array.from({ length: Math.min(3, targets.length) }, worker)).then(() => {
        if (!isCurrentSession()) return;
        void client.invalidateQueries({ queryKey: ['mistakes'] });
        void client.invalidateQueries({ queryKey: ['class-student-mistakes'] });
        if (succeededClusters > 0 && failedClusters === 0) {
          push(`已永久删除 ${succeededClusters} 道高频错题（共 ${succeededRecords} 条记录）`, 'success');
        } else if (succeededClusters > 0 && failedClusters > 0) {
          push(
            `已删除 ${succeededClusters} 道错题，${failedClusters} 道删除失败，可查看原因并重试`,
            'info',
          );
        } else if (failedClusters > 0) {
          push(`${failedClusters} 道错题删除失败，可查看原因并重试`, 'error');
        }
      });
    },
    [client, epoch, onRemovedIds, push, queryKey],
  );

  const confirm = useCallback(() => {
    const targets = confirmTargets;
    if (!targets || targets !== pendingTargetsRef.current) return;
    confirmedRef.current = true;
    dismissDialog();
    const visibleByKey = new Map(visibleTargets.map((t) => [t.key, t]));
    if (!targets.every((t) => visibleByKey.has(t.key))) {
      push('当前可见错题列表已变化，请核对后重新选择', 'info');
      return;
    }
    runQueue(targets);
  }, [confirmTargets, dismissDialog, push, runQueue, visibleTargets]);

  const retryFailed = useCallback(() => {
    const failedJobs = jobs.filter((job) => job.state === '失败');
    if (!failedJobs.length) return;
    const liveByKey = new Map(visibleTargets.map((t) => [t.key, t]));
    const targets: MistakeBulkTarget[] = failedJobs.map((job) => {
      const live = liveByKey.get(job.key);
      if (live) return live;
      return {
        key: job.key,
        title: job.label,
        memberIds: job.memberIds,
        errorCount: job.errorCount,
      };
    });
    runQueue(targets);
  }, [jobs, runQueue, visibleTargets]);

  const clearJobs = useCallback(() => {
    client.setQueryData<MistakeDeleteJob[]>(queryKey, (current) => current?.filter(isJobPending));
  }, [client, queryKey]);

  const failedJobs = jobs.filter((job) => job.state === '失败');
  const hasRunningJobs = jobs.some(isJobPending);

  return {
    jobs,
    failedJobs,
    hasRunningJobs,
    busy,
    confirmTargets,
    prepare,
    cancel,
    confirm,
    dismissDialog,
    onCloseAutoFocus,
    retryFailed,
    clearJobs,
  };
}
