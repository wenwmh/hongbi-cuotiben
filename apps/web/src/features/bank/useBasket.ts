import { startTransition, useCallback, useLayoutEffect, useState, type SetStateAction } from 'react';
import type { PoolQuestionView } from '@hongbi/schema';
import { readBasket, saveBasket, useBasketStore } from '@/lib/basketStore';
import { isAssemblablePoolQuestion, type BankQuestion } from './catalog';

type Selection = Map<string, PoolQuestionView>;

export function useBasketCount(userId?: string) {
  const count = useBasketStore((state) => (state.userId === userId ? state.ids.length : 0));
  useLayoutEffect(() => {
    if (userId) saveBasket(userId, readBasket(userId), useBasketStore.getState().revision);
  }, [userId]);
  return count;
}

/**
 * 统一试题篮口径：
 * - 顶栏角标、持久化 ID 与右侧试题篮列表严格只接纳 isAssemblablePoolQuestion(row)；
 * - 未入库/缺图题仍可留在页面 selectedMap 供批量入库或删除，但不会计入试题篮。
 */
export function useBasket(userId: string | undefined, catalog?: BankQuestion[]) {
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
      if (row && isAssemblablePoolQuestion(row)) saved.set(id, row);
    }
    setBasket((prev) => ({ ...prev, rows: new Map([...saved, ...prev.rows]), pending: [] }));
  }, [catalog, basket.pending]);

  useLayoutEffect(() => {
    if (!userId) return;
    const ids = new Set(basket.pending);
    for (const [id, row] of basket.rows) {
      if (isAssemblablePoolQuestion(row)) ids.add(id);
      else ids.delete(id);
    }
    saveBasket(userId, [...ids], revision);
  }, [userId, revision, basket]);

  function clearReady() {
    if (userId) saveBasket(userId, [], revision);
    startTransition(() => {
      select((prev) => new Map([...prev].filter(([, row]) => !isAssemblablePoolQuestion(row))));
    });
  }

  return [basket.rows, select, basket.pending.length > 0, clearReady] as const;
}
