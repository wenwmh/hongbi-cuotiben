import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';

export interface SubmitLock {
  /** 同步只读锁引用：在同一渲染帧内立即拦截双击/重复提交 */
  readonly lockedRef: MutableRefObject<boolean>;
  /** 响应式锁定态：可与 mutation.isPending 组合绑定到 preventClose / loading / disabled */
  readonly locked: boolean;
  /** 尝试同步加锁；已锁定时返回 false */
  acquire: () => boolean;
  /** 释放锁（在 mutation onSettled 或 async finally 中调用） */
  release: () => void;
  /** 包装异步提交函数，自动同步加锁并在 finally 释放；已锁定时直接跳过并返回 undefined */
  run: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
  /** 包装同步触发（如 mutation.mutate），同步加锁；若 fn 同步抛错自动释放，正常完成由 onSettled 调用 release */
  trigger: (fn: () => void) => boolean;
}

/**
 * 轻量同步防重提锁：
 * - 拦截 React 重渲染前同一帧内的连击/回车双击；
 * - 暴露响应式 `locked` 与 `preventClose`、`loading` 联动；
 * - 支持 async `finally`（`run`）及 TanStack Query `onSettled`（`trigger` + `release`）。
 */
export function useSubmitLock(): SubmitLock {
  const lockedRef = useRef(false);
  const mountedRef = useRef(true);
  const [locked, setLocked] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      lockedRef.current = false;
    };
  }, []);

  const acquire = useCallback((): boolean => {
    if (lockedRef.current) return false;
    lockedRef.current = true;
    if (mountedRef.current) setLocked(true);
    return true;
  }, []);

  const release = useCallback((): void => {
    lockedRef.current = false;
    if (mountedRef.current) setLocked(false);
  }, []);

  const run = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
      if (!acquire()) return undefined;
      try {
        return await fn();
      } finally {
        release();
      }
    },
    [acquire, release],
  );

  const trigger = useCallback(
    (fn: () => void): boolean => {
      if (!acquire()) return false;
      try {
        fn();
        return true;
      } catch (err) {
        release();
        throw err;
      }
    },
    [acquire, release],
  );

  return useMemo(
    () => ({
      lockedRef,
      locked,
      acquire,
      release,
      run,
      trigger,
    }),
    [locked, acquire, release, run, trigger],
  );
}
