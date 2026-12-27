import { useEffect, useRef, useState } from 'react';
import { useBlocker } from 'react-router-dom';
import { resultPosition } from '../batches/resultPosition';
import { points, type ReviewResult } from './decision';
import { draftReducer, initialDraft, type Change, type Draft } from './draft';
import type { Task } from './useReviewSnapshot';

function sameRubric(before: ReviewResult, after: ReviewResult) {
  const previous = points(before);
  const latest = points(after);
  return Boolean(before.partResults?.length) === Boolean(after.partResults?.length)
    && previous.length === latest.length
    && previous.every((point, i) => point.label === latest[i].label && point.max === latest[i].max
      && point.partId === latest[i].partId && point.stepId === latest[i].stepId);
}

export function useReviewDraft(selected: Task | undefined, tasks: Task[]) {
  const [local, setLocal] = useState<{ task: Task; draft: Draft }>();
  const editing = local?.draft.mode === 'adjust' || local?.draft.mode === 'manual';
  // Keep the original task even if a refresh reorders the queue or removes the result.
  const current = editing ? local.task : selected;
  const latest = editing ? tasks.find((item) => item.result.id === current?.result.id
    && item.submission.id === current.submission.id) : selected;
  const changed = editing && (!latest || local.task.result.updatedAt !== latest.result.updatedAt);
  const compatible = changed && latest && sameRubric(local.task.result, latest.result);
  const reuse = local && current && local.task.result.id === current.result.id
    && local.task.result.updatedAt === current.result.updatedAt;
  const draft = reuse ? local.draft : current && initialDraft(current.result,
    resultPosition(current.result, current.submission.pageCount).defaultPage ?? 1);

  // Successful writes can advance synchronously, before React commits the reset.
  const dirty = useRef(false);
  const blocker = useBlocker(() => dirty.current);
  useEffect(() => {
    if (!editing) return;
    function beforeUnload(event: BeforeUnloadEvent) {
      if (!dirty.current) return;
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [editing]);

  function change(update: Change) {
    if (!current || !draft) return;
    const next = draftReducer(draft, update);
    dirty.current = next.mode === 'manual' || next.mode === 'adjust';
    setLocal({ task: current, draft: next });
  }

  function clear() {
    dirty.current = false;
    setLocal(undefined);
  }

  function reconcile() {
    if (compatible) setLocal({ task: latest, draft: local.draft });
  }

  return { current, latest, changed, compatible, reconcile, draft, change, clear, editing, blocker };
}
