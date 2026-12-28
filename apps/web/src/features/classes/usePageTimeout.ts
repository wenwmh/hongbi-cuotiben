import { useEffect, useRef } from 'react';

export function usePageTimeout() {
  const timers = useRef<Set<number> | null>(null);

  useEffect(() => {
    const pending = new Set<number>();
    timers.current = pending;
    return () => {
      timers.current = null;
      for (const timer of pending) window.clearTimeout(timer);
    };
  }, []);

  return (callback: () => void, delay: number) => {
    // 剪贴板写入可能在页面卸载后才完成。
    const pending = timers.current;
    if (!pending) return;
    const timer = window.setTimeout(() => {
      pending.delete(timer);
      callback();
    }, delay);
    pending.add(timer);
  };
}
