import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import type { User } from '@hongbi/schema';
import { ApiError } from '@/lib/api';
import { assignmentsApi } from '@/lib/assignmentsApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { useToast } from '@/app/providers';

export type RosterStudentTarget = Pick<User, 'id' | 'username' | 'displayName'>;

export interface RosterRemovalJob {
  id: string;
  username: string;
  state: '等待中' | '处理中' | '成功' | '失败';
  error?: string;
}

function isJobPending(job?: RosterRemovalJob): boolean {
  return job?.state === '等待中' || job?.state === '处理中';
}

export function useRosterBulkRemoval({
  classId,
  className,
  visibleStudents,
  filterKey,
  onStudentRemoved,
}: {
  classId: string | null;
  className: string;
  visibleStudents: User[];
  filterKey: string;
  onStudentRemoved: (studentId: string) => void;
}) {
  const location = useLocation();
  const client = useQueryClient();
  const { push } = useToast();
  const epoch = getSessionEpoch();
  const queryKey = ['class-roster-removal-jobs', classId ?? 'none', epoch] as const;

  const { data: jobs = [] } = useQuery<RosterRemovalJob[]>({
    queryKey,
    queryFn: skipToken,
  });

  const byId = new Map(jobs.map((job) => [job.id, job]));
  const busy = useCallback((studentId: string) => isJobPending(byId.get(studentId)), [byId]);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [confirmTargets, setConfirmTargets] = useState<User[] | null>(null);
  const pendingTargetsRef = useRef<User[] | null>(null);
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
  }, [classId, filterKey, dismissDialog]);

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

  const available = visibleStudents.filter((s) => !isJobPending(byId.get(s.id)));
  const selected = available.filter((s) => selectedIds.has(s.id));

  const select = useCallback((studentId: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(studentId);
      else next.delete(studentId);
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    setSelectedIds((prev) => {
      const allSelected = available.length > 0 && available.every((s) => prev.has(s.id));
      if (allSelected) return new Set();
      return new Set(available.map((s) => s.id));
    });
  }, [available]);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const prepare = useCallback(
    (targets: User[], button: HTMLButtonElement) => {
      const valid = targets.filter((s) => !isJobPending(byId.get(s.id)));
      if (!valid.length || !classId) return;
      confirmedRef.current = false;
      triggerRef.current = button;
      pendingTargetsRef.current = valid;
      setConfirmTargets(valid);
    },
    [byId, classId],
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
        document.querySelector<HTMLElement>('[data-slot="class-roster-bulk-progress"]') ??
        document.querySelector<HTMLElement>('[aria-label="全选当前花名册"]:not([disabled])');
      if (fallback?.isConnected) {
        event.preventDefault();
        fallback.focus({ preventScroll: true });
      }
    }
  }, []);

  const runQueue = useCallback(
    (targetClassId: string, targets: RosterStudentTarget[]) => {
      const isCurrentSession = () => epoch === getSessionEpoch();
      const targetQueryKey = ['class-roster-removal-jobs', targetClassId, epoch] as const;
      const previous = client.getQueryData<RosterRemovalJob[]>(targetQueryKey) ?? [];
      const ids = new Set(targets.map((s) => s.id));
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
      const added: RosterRemovalJob[] = targets.map((s) => ({
        id: s.id,
        username: s.displayName || s.username,
        state: '等待中',
      }));
      client.setQueryData<RosterRemovalJob[]>(targetQueryKey, [...retained, ...added]);

      const updateJob = (id: string, state: RosterRemovalJob['state'], error?: string) => {
        client.setQueryData<RosterRemovalJob[]>(targetQueryKey, (current) =>
          current?.map((job) => (job.id === id ? { ...job, state, error } : job)),
        );
      };

      const queue = targets.values();
      let succeededCount = 0;
      let failedCount = 0;

      async function worker() {
        for (const student of queue) {
          if (!isCurrentSession()) return;
          updateJob(student.id, '处理中');
          try {
            await assignmentsApi.removeClassStudent(targetClassId, student.id);
          } catch (error) {
            if (!isCurrentSession() || error instanceof StaleSessionError) return;
            const reason =
              error instanceof ApiError
                ? error.message || '移出失败，请稍后重试'
                : error instanceof Error
                  ? error.message || '移出失败，请稍后重试'
                  : '移出失败，请稍后重试';
            failedCount += 1;
            updateJob(student.id, '失败', reason);
            continue;
          }
          if (!isCurrentSession()) return;
          succeededCount += 1;
          client.setQueryData<User[]>(['class', targetClassId, 'students'], (rows) =>
            Array.isArray(rows) ? rows.filter((u) => u.id !== student.id) : rows,
          );
          setSelectedIds((prev) => {
            if (!prev.has(student.id)) return prev;
            const next = new Set(prev);
            next.delete(student.id);
            return next;
          });
          onStudentRemoved(student.id);
          updateJob(student.id, '成功');
        }
      }

      void Promise.all(Array.from({ length: Math.min(3, targets.length) }, worker)).then(() => {
        if (!isCurrentSession()) return;
        void client.invalidateQueries({ queryKey: ['class', targetClassId, 'students'] });
        void client.invalidateQueries({ queryKey: ['class-student-mistakes', targetClassId] });
        void client.invalidateQueries({ queryKey: ['assignments'] });
        void client.invalidateQueries({ queryKey: ['assignment'] });
        if (succeededCount > 0 && failedCount === 0) {
          push(`已将 ${succeededCount} 名学生移出「${className}」`, 'success');
        } else if (succeededCount > 0 && failedCount > 0) {
          push(`已移出 ${succeededCount} 名学生，${failedCount} 名移出失败，可查看原因并重试`, 'info');
        } else if (failedCount > 0) {
          push(`${failedCount} 名学生移出失败，可查看原因并重试`, 'error');
        }
      });
    },
    [className, client, epoch, onStudentRemoved, push],
  );

  const confirm = useCallback(() => {
    const targets = confirmTargets;
    if (!targets || targets !== pendingTargetsRef.current || !classId) return;
    confirmedRef.current = true;
    dismissDialog();
    const visibleIds = new Set(available.map((s) => s.id));
    if (!targets.every((s) => visibleIds.has(s.id))) {
      push('当前花名册列表已变化，请核对后重新选择', 'info');
      return;
    }
    runQueue(classId, targets);
  }, [available, classId, confirmTargets, dismissDialog, push, runQueue]);

  const retryFailed = useCallback(() => {
    if (!classId) return;
    const failedJobs = jobs.filter((job) => job.state === '失败');
    if (!failedJobs.length) return;
    const byStudentId = new Map(visibleStudents.map((s) => [s.id, s]));
    const targets: RosterStudentTarget[] = failedJobs.map((job) => {
      const live = byStudentId.get(job.id);
      if (live) return live;
      return {
        id: job.id,
        username: job.username,
      };
    });
    runQueue(classId, targets);
  }, [classId, jobs, runQueue, visibleStudents]);

  const clearJobs = useCallback(() => {
    client.setQueryData<RosterRemovalJob[]>(queryKey, (current) => current?.filter(isJobPending));
  }, [client, queryKey]);

  const failedJobs = jobs.filter((job) => job.state === '失败');
  const hasRunningJobs = jobs.some(isJobPending);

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
