import { startTransition, useCallback, useLayoutEffect, useState, type SetStateAction } from 'react';
import type { PoolQuestionView } from '@hongbi/schema';
import { readBasket, saveBasket, useBasketStore } from '@/lib/basketStore';
import { isAssemblablePoolQuestion } from './catalog';

type Selection = Map<string, PoolQuestionView>;

export function useBasketCount(userId?: string) {
  const count = useBasketStore((state) => state.userId === userId ? state.ids.length : 0);
  useLayoutEffect(() => {
    if (userId) saveBasket(userId, readBasket(userId), useBasketStore.getState().revision);
  }, [userId]);
  return count;
}

// 只保存有序 ID。每次重进题库从当前账号的完整目录恢复题面。
export function useBasket(userId: string | undefined, catalog?: PoolQuestionView[]) {
  const revision = useBasketStore((state) => state.revision);
  function initial() {
    return { userId, revision, pending: readBasket(userId), rows: new Map<string, PoolQuestionView>() };
  }
  const [basket, setBasket] = useState(initial);
  if (basket.userId !== userId || basket.revision !== revision) setBasket(initial());

  const select = useCallback((update: SetStateAction<Selection>) => {
    setBasket((prev) => {
      if (prev.userId !== userId || prev.revision !== revision) return prev;
      const rows = typeof update === 'function' ? update(prev.rows) : update;
      if (rows === prev.rows) return prev;
      const pending = typeof update !== 'function' && !rows.size ? [] : prev.pending;
      return { ...prev, rows, pending };
    });
  }, [userId, revision]);

  useLayoutEffect(() => {
    if (!catalog || !basket.pending.length) return;
    const current = new Map(catalog.map((q) => [q.id, q]));
    const saved: Selection = new Map();
    for (const id of basket.pending) {
      const row = current.get(id);
      if (row && row.poolStatus !== 'incomplete') saved.set(id, row);
    }
    setBasket((prev) => ({ ...prev, rows: new Map([...saved, ...prev.rows]), pending: [] }));
  }, [catalog, basket.pending]);

  useLayoutEffect(() => {
    if (!userId) return;
    const ids = new Set(basket.pending);
    for (const [id, row] of basket.rows) {
      if (row.poolStatus === 'incomplete') ids.delete(id);
      else ids.add(id);
    }
    saveBasket(userId, [...ids], revision);
  }, [userId, revision, basket]);

  // 跳转会卸载题库，必须在离开前同步更新持久化计数。
  function clearReady() {
    const remainingIds = [...basket.rows.values()]
      .filter((row) => !isAssemblablePoolQuestion(row) && row.poolStatus !== 'incomplete')
      .map((row) => row.id);
    if (userId) saveBasket(userId, remainingIds, revision);
    startTransition(() => {
      select((prev) => new Map([...prev].filter(([, row]) => !isAssemblablePoolQuestion(row))));
    });
  }

  return [basket.rows, select, basket.pending.length > 0, clearReady] as const;
}
