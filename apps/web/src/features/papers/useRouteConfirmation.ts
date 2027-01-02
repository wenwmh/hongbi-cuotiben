import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';

export function useRouteConfirmation<T extends object>() {
  const location = useLocation();
  const [target, setTarget] = useState<T | null>(null);
  const pending = useRef<T | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);

  const dismiss = useCallback(() => {
    pending.current = null;
    trigger.current = null;
    setTarget(null);
  }, []);

  useLayoutEffect(dismiss, [location, dismiss]);

  useLayoutEffect(() => {
    if (!target) return;
    // 路由渲染可能迟于浏览器导航。同步撤销旧确认，即使快速往返同一条历史记录也不能复用。
    const navigation = 'navigation' in window && window.navigation instanceof EventTarget
      ? window.navigation : null;
    navigation?.addEventListener('currententrychange', dismiss);
    window.addEventListener('popstate', dismiss, true);
    window.addEventListener('pagehide', dismiss);
    return () => {
      navigation?.removeEventListener('currententrychange', dismiss);
      window.removeEventListener('popstate', dismiss, true);
      window.removeEventListener('pagehide', dismiss);
    };
  }, [target, dismiss]);

  function open(next: T, button: HTMLButtonElement | null) {
    trigger.current = button;
    pending.current = next;
    setTarget(next);
  }

  function confirm(submit: (value: T) => void) {
    if (target && target === pending.current) submit(target);
  }

  function cancel() {
    pending.current = null;
    setTarget(null);
  }

  function onCloseAutoFocus(event: Event) {
    const button = trigger.current;
    if (pending.current || !button?.isConnected || button.disabled) return;
    trigger.current = null;
    event.preventDefault();
    button.focus({ preventScroll: true });
  }

  return { target, open, confirm, dismiss, cancel, onCloseAutoFocus };
}
