import type { QueryClient } from '@tanstack/react-query';
import type { User } from '@hongbi/schema';

export const SESSION_CHANGE_STORAGE_KEY = 'hongbi-session-change';

function nextSessionMarker(): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function readStoredMarker(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(SESSION_CHANGE_STORAGE_KEY);
  } catch {
    return null;
  }
}

let observedMarker = readStoredMarker();
let sessionEpoch = 0;
let activeAbortController = new AbortController();
const sessionEpochListeners = new Set<() => void>();

/** Register a synchronous cleanup callback invoked whenever the session epoch advances. */
export function onSessionEpochBump(listener: () => void): () => void {
  sessionEpochListeners.add(listener);
  return () => {
    sessionEpochListeners.delete(listener);
  };
}

/** Current in-tab session epoch; increments on login, logout, or 401 expiry. */
export function getSessionEpoch(): number {
  return sessionEpoch;
}

/** Shared AbortSignal for requests started in the current in-tab session epoch. */
export function getSessionAbortSignal(): AbortSignal {
  return activeAbortController.signal;
}

/** Abort any in-flight HTTP requests from the previous session and advance the epoch. */
export function bumpSessionEpoch(): number {
  sessionEpoch += 1;
  const previous = activeAbortController;
  activeAbortController = new AbortController();
  previous.abort();
  for (const listener of sessionEpochListeners) {
    try {
      listener();
    } catch {
      // ignore listener errors during session teardown
    }
  }
  return sessionEpoch;
}

export class StaleSessionError extends Error {
  constructor() {
    super('会话已切换，已丢弃过期响应');
    this.name = 'StaleSessionError';
  }
}

/**
 * Atomically switch the active QueryClient to a new user (or null on logout / 401):
 * aborts previous-session requests, cancels in-flight React Query fetches, clears
 * all non-['me'] query caches, and writes the new ['me'] value.
 */
export function resetQueryClientForSession(
  queryClient: QueryClient,
  nextUser: User | null,
  onReset?: () => void,
): void {
  bumpSessionEpoch();
  onReset?.();
  void queryClient.cancelQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
  queryClient.setQueryData(['me'], nextUser);
  queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
}

/**
 * Broadcast an explicit auth state transition (login / logout / password rotation)
 * to sibling tabs via localStorage without reloading the originating tab.
 */
export function announceSessionChange(): void {
  if (typeof window === 'undefined') return;
  try {
    const next = nextSessionMarker();
    window.localStorage.setItem(SESSION_CHANGE_STORAGE_KEY, next);
    observedMarker = next;
  } catch {
    // Cookie authentication continues to work when localStorage is unavailable or blocked.
  }
}

/**
 * Watch for cross-tab session transitions (storage event, localStorage.clear(), or bfcache pageshow).
 */
export function watchSessionChanges(onExternalChange?: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  // Sync baseline on mount so mounting never triggers a self-reload loop.
  observedMarker = readStoredMarker();

  const triggerReload =
    onExternalChange ??
    (() => {
      window.location.reload();
    });

  function checkMarker() {
    const current = readStoredMarker();
    if (current !== observedMarker) {
      observedMarker = current;
      bumpSessionEpoch();
      triggerReload();
    }
  }

  function onStorage(event: StorageEvent) {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    if (event.key === null || event.key === SESSION_CHANGE_STORAGE_KEY) {
      checkMarker();
    }
  }

  window.addEventListener('storage', onStorage);
  window.addEventListener('pageshow', checkMarker);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('pageshow', checkMarker);
  };
}
