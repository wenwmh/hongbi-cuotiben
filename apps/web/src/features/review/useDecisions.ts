import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ResolveRecheckInput, SubmissionDetail } from '@hongbi/schema';
import { api, ApiError } from '@/lib/api';
import { getSessionEpoch } from '@/lib/sessionChanges';
import { invalidateBatchAndAssignmentCaches, mergeResultIntoSubmissionCache } from './gradeCache';
import type { Decision } from './decision';
import type { Task } from './useReviewSnapshot';

export const snapshotWarning = '后台快照已更新，请核对最新分数后重新确认';

type Pause = '暂挂' | '待补拍';
type History = { id: string; submissionId: string; token?: string; previous?: Pause };

export function useDecisions(batchId: string) {
  const client = useQueryClient();
  const [history, setHistory] = useState<History[]>([]);
  const [pauses, setPauses] = useState<Record<string, Pause | undefined>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState<{ id: string; version: string }>();
  const locked = useRef(false);

  function pause(task: Task, next: Pause | undefined, advance: () => void) {
    if (locked.current) return;
    const { id, submissionId } = task.result;
    if (task.result.reviewState) {
      const action = next === '暂挂' ? 'defer' : next === '待补拍' ? 'request-retake' : 'resume';
      submit(task, { action }, advance);
      return;
    }
    setHistory((list) => [...list, { id, submissionId, previous: pauses[id] }]);
    setPauses((current) => ({ ...current, [id]: next }));
    setError('');
    advance();
  }

  async function write(target: History, action: (Decision & { expectedUpdatedAt: string }) | null, success: () => void) {
    if (locked.current) return;
    const { id, submissionId, token } = target;
    const epoch = getSessionEpoch();
    locked.current = true;
    setBusy(true);
    setConflict(undefined);
    setError('');
    const key = ['submission', submissionId];
    try {
      // The current API client forwards JSON verbatim and captures the undo token for both versions.
      const updated = action === null ? await api.undoResult(id, token!)
        : 'patch' in action ? await api.patchResult(id, { ...action.patch, expectedUpdatedAt: action.expectedUpdatedAt })
        : await api.resolveRecheck(id, action as ResolveRecheckInput);
      if (epoch !== getSessionEpoch()) return;
      if (updated.id !== id || updated.submissionId !== submissionId) throw new Error('题目已变更，请重新核对');
      const undoToken = api.getLastUndoToken(id);
      await client.cancelQueries({ queryKey: key });
      if (epoch !== getSessionEpoch()) return;
      mergeResultIntoSubmissionCache(client, submissionId, updated, batchId);
      if (action) {
        setHistory((list) => undoToken ? [...list, { ...target, token: undoToken }] : []);
      } else {
        setHistory((list) => list.slice(0, -1));
      }
      success();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        if (action) setConflict({ id, version: action.expectedUpdatedAt });
        else setError(snapshotWarning);
      } else {
        setError((cause as Error).message || '写入失败，请核对最新答卷后重试');
      }
    } finally {
      if (epoch === getSessionEpoch()) {
        void client.invalidateQueries({ queryKey: key });
        void client.invalidateQueries({ queryKey: ['mistakes'] });
        invalidateBatchAndAssignmentCaches(client, batchId);
      }
      locked.current = false;
      setBusy(false);
    }
  }

  function submit(task: Task, decision: Decision, advance: () => void) {
    const { id, updatedAt, submissionId } = task.result;
    const live = client.getQueryData<SubmissionDetail>(['submission', submissionId]);
    if (live?.batchId !== batchId || live.status !== 'done' ||
      !updatedAt || live.results.find((item) => item.id === id)?.updatedAt !== updatedAt) {
      setConflict({ id, version: updatedAt });
      void client.invalidateQueries({ queryKey: ['submission', submissionId] });
      return;
    }
    void write({ id, submissionId }, { ...decision, expectedUpdatedAt: updatedAt }, advance);
  }

  function undo(select: (id: string) => void) {
    const target = history.at(-1);
    if (!target || locked.current) return;
    if (target.token) {
      void write(target, null, () => select(target.id));
    } else {
      setPauses((current) => ({ ...current, [target.id]: target.previous }));
      setHistory((list) => list.slice(0, -1));
      select(target.id);
    }
  }

  return {
    error, busy, pauses, pause, submit, undo, undoTarget: history.at(-1)?.submissionId,
    conflict, clearConflict: () => setConflict(undefined),
  };
}
