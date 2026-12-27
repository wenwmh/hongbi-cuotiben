import { useEffect, useLayoutEffect, useState } from 'react';
import type { PoolQuestionView } from '@hongbi/schema';
import { getSessionEpoch, onSessionEpochBump } from '@/lib/sessionChanges';

const prefix = 'hongbi:question-basket:';
type Selection = Map<string, PoolQuestionView>;

// The page may already be unmounted when logout or a cross-tab switch happens.
function clearBaskets(except?: string) {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(prefix) && key !== except) sessionStorage.removeItem(key);
    }
  } catch {
    // Private browsing can disable storage. Selection still works in memory.
  }
}
onSessionEpochBump(() => clearBaskets());

function readIds(key: string): string[] {
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

// Persist only ordered IDs. Rehydrate against the signed-in teacher's complete library.
export function useBasket(userId: string | undefined, catalog?: PoolQuestionView[]) {
  const key = userId ? prefix + userId : undefined;
  const [basket, setBasket] = useState<Selection>(() => new Map());
  const [pendingIds, setPendingIds] = useState(() => (key ? readIds(key) : []));
  const [epoch] = useState(getSessionEpoch);

  useLayoutEffect(() => {
    if (key) clearBaskets(key);
    return onSessionEpochBump(() => {
      setBasket(new Map());
      setPendingIds([]);
    });
  }, [key]);

  useLayoutEffect(() => {
    if (!catalog || !pendingIds.length || epoch !== getSessionEpoch()) return;
    const current = new Map(catalog.map((q) => [q.id, q]));
    const saved: Selection = new Map();
    for (const id of pendingIds) {
      const row = current.get(id);
      if (row) saved.set(id, row);
    }
    setBasket((prev) => new Map([...saved, ...prev]));
    setPendingIds([]);
  }, [catalog, pendingIds, epoch]);

  useEffect(() => {
    if (!key || epoch !== getSessionEpoch()) return;
    // A teacher can add questions from page one while the rest is loading.
    const ids = new Set([...pendingIds, ...basket.keys()]);
    try {
      if (ids.size) sessionStorage.setItem(key, JSON.stringify([...ids]));
      else sessionStorage.removeItem(key);
    } catch {
      // A storage quota failure must not prevent in-memory edits.
    }
  }, [key, basket, pendingIds, epoch]);
  return [basket, setBasket] as const;
}
