import { create } from 'zustand';
import { onSessionEpochBump } from './sessionChanges';

const prefix = 'hongbi:question-basket:';

interface BasketState {
  userId?: string;
  ids: string[];
  revision: number;
  memoryOnly?: boolean;
}

export const useBasketStore = create<BasketState>(() => ({ ids: [], revision: 0 }));

function clearStorage(except?: string) {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(prefix) && key !== except) sessionStorage.removeItem(key);
    }
  } catch {
    // 禁用存储时仍可在当前页面会话中选题。
  }
}

export function resetBasket() {
  clearStorage();
  useBasketStore.setState(({ revision }) => ({ userId: undefined, ids: [], memoryOnly: false, revision: revision + 1 }));
}
onSessionEpochBump(resetBasket);

export function readBasket(userId?: string): string[] {
  if (!userId) return [];
  const state = useBasketStore.getState();
  if (state.userId === userId && state.memoryOnly) return state.ids;
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(prefix + userId) ?? '[]');
    return Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string' && id))] : [];
  } catch {
    return [];
  }
}

export function saveBasket(userId: string, ids: string[], revision: number) {
  const current = useBasketStore.getState();
  if (current.revision !== revision) return;
  const key = prefix + userId;
  if (userId !== current.userId) clearStorage(key);
  else if (ids.length === current.ids.length && ids.every((id, i) => id === current.ids[i])) return;
  let memoryOnly = false;
  try {
    if (ids.length) sessionStorage.setItem(key, JSON.stringify(ids));
    else sessionStorage.removeItem(key);
  } catch {
    memoryOnly = true;
  }
  useBasketStore.setState({ userId, ids, memoryOnly });
}
