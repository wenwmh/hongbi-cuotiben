import { useLayoutEffect, useRef, useState } from 'react';
import { useToast } from '@/app/providers';
import type { RedrawTask } from '@/components/RedrawFigureModal';
import { getSessionEpoch, onSessionEpochBump } from '@/lib/sessionChanges';

export function useBackgroundRedraw<T extends { id: string }>(scope: string | undefined) {
  const { push } = useToast();
  const tasks = useRef(new Map<string, RedrawTask<T>>());
  const [pending, setPending] = useState<string[]>([]);

  useLayoutEffect(() => {
    const current = tasks.current;
    function cancelAll() {
      for (const task of current.values()) task.controller.abort();
      current.clear();
    }
    setPending([]);
    const unsubscribe = onSessionEpochBump(() => {
      cancelAll();
      setPending([]);
    });
    return () => {
      unsubscribe();
      cancelAll();
    };
  }, [scope]);

  function start(task: RedrawTask<T>, apply: (updated: T) => void) {
    const { id, promise, controller, epoch } = task;
    if (epoch !== getSessionEpoch() || tasks.current.has(id)) {
      controller.abort();
      return;
    }
    tasks.current.set(id, task);
    setPending([...tasks.current.keys()]);
    const active = () => tasks.current.get(id) === task && !controller.signal.aborted && epoch === getSessionEpoch();
    void promise.then((updated) => {
      if (active() && updated.id === id) apply(updated);
    }).catch(() => {
      if (active()) push('后台配图重绘失败，请回到原题重试', 'error');
    }).finally(() => {
      if (tasks.current.get(id) !== task) return;
      tasks.current.delete(id);
      setPending([...tasks.current.keys()]);
    });
  }

  return { pending, start };
}
