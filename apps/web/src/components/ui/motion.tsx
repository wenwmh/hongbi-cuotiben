import type { ReactNode } from 'react';
import * as React from 'react';
import { AnimatePresence, motion, useReducedMotion, type HTMLMotionProps } from 'framer-motion';
import { cn } from './utils';

export const EASE_EDITORIAL = [0.22, 1, 0.36, 1] as const;

export const DURATION_EDITORIAL_MS = {
  instant: 120,
  fast: 140,
  normal: 160,
  slow: 180,
} as const;

export const TRANSITION_MICRO = { duration: 0.12, ease: EASE_EDITORIAL } as const;
export const TRANSITION_SNAPPY = { duration: 0.16, ease: EASE_EDITORIAL } as const;
export const TRANSITION_CONTENT_SOFT = { duration: 0.15, ease: EASE_EDITORIAL } as const;
export const TRANSITION_LAYOUT = {
  layout: { duration: 0.18, ease: EASE_EDITORIAL },
  opacity: { duration: 0.14, ease: EASE_EDITORIAL },
} as const;

/** 局部视图淡入（仅纯透明度，严禁整页位移上浮或重挂载）；沿用现有外层排版与 children 接口。 */
export function PageTransition({ children, className }: { children: ReactNode; className?: string }) {
  const reduced = useReducedMotion() ?? false;
  return (
    <motion.div
      initial={reduced ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={reduced ? { duration: 0 } : TRANSITION_CONTENT_SOFT}
      className={cn('print-flow flex min-h-0 flex-1 flex-col overflow-hidden print:!transform-none', className)}
    >
      {children}
    </motion.div>
  );
}

/** 切换时立即卸载旧树（包括挂到 body 的 Radix Portal），只对新内容做 150ms 纯透明度淡入。 */
export function ContentSoftSwap({ swapKey, children, className }: {
  swapKey: string; children: ReactNode; className?: string;
}) {
  const reduced = useReducedMotion() ?? false;
  return (
    <motion.div
      key={swapKey}
      initial={reduced ? false : { opacity: 0.4 }}
      animate={{ opacity: 1 }}
      transition={reduced ? { duration: 0 } : TRANSITION_CONTENT_SOFT}
      className={className}
    >
      {children}
    </motion.div>
  );
}

/** 壳层路由内容柔和衔接：页头与侧栏保持静止，仅对主内容区做 140ms 纯透明度淡入，立即卸载旧路由树以防退场弹层误点。 */
export function RouteSoftTransition({ swapKey, children, className }: {
  swapKey: string; children: ReactNode; className?: string;
}) {
  const reduced = useReducedMotion() ?? false;
  return (
    <motion.div
      key={swapKey}
      initial={reduced ? false : { opacity: 0.72 }}
      animate={{ opacity: 1 }}
      transition={reduced ? { duration: 0 } : { duration: 0.14, ease: EASE_EDITORIAL }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

export function StaggerList({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={className}>{children}</div>;
}

export function StaggerItem({ children, index = 0, className, ...props }: HTMLMotionProps<'div'> & { index?: number }) {
  const reduced = useReducedMotion() ?? false;
  const delay = reduced ? 0 : Math.min(index * 0.02, 0.12);
  return <motion.div initial={reduced ? false : { opacity: 0 }} animate={{ opacity: 1 }}
    transition={reduced ? { duration: 0 } : { duration: 0.14, delay, ease: EASE_EDITORIAL }}
    className={className} {...props}>{children}</motion.div>;
}

/** 平滑高度折展（180ms）；可选 triggerRef 用于关闭时归还焦点。 */
export function CollapseMotion({ open, children, className, triggerRef, fade = true }: {
  open: boolean; children: ReactNode; className?: string; fade?: boolean; triggerRef?: React.RefObject<HTMLElement | null>;
}) {
  const reduced = useReducedMotion() ?? false;
  const contentRef = React.useRef<HTMLDivElement>(null);
  const restoreFocusRef = React.useRef(false);
  const hadFocusInsideRef = React.useRef(false);
  const restoreFocus = React.useCallback(() => {
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    hadFocusInsideRef.current = false;
    const active = document.activeElement;
    if (triggerRef?.current) {
      triggerRef.current.focus({ preventScroll: true });
    } else if (active instanceof HTMLElement && contentRef.current?.contains(active)) {
      active.blur();
    }
  }, [triggerRef]);
  React.useLayoutEffect(() => {
    const el = contentRef.current;
    if (!open) {
      if (el) {
        el.inert = true;
        el.setAttribute('inert', '');
        el.setAttribute('aria-hidden', 'true');
      }
      if ((el && el.contains(document.activeElement)) || hadFocusInsideRef.current) {
        restoreFocusRef.current = true;
        restoreFocus();
      }
    } else if (el) {
      el.inert = false;
      el.removeAttribute('inert');
      el.removeAttribute('aria-hidden');
    }
  }, [open, restoreFocus]);
  const handleFocusCapture = () => {
    hadFocusInsideRef.current = true;
  };
  const handleBlurCapture = (e: React.FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      hadFocusInsideRef.current = false;
    }
  };
  if (reduced) {
    return open ? (
      <div
        ref={contentRef}
        className={className}
        onFocusCapture={handleFocusCapture}
        onBlurCapture={handleBlurCapture}
      >
        {children}
      </div>
    ) : null;
  }
  return <AnimatePresence initial={false}>{open && <motion.div ref={contentRef} aria-hidden={!open} inert={!open}
    onFocusCapture={handleFocusCapture} onBlurCapture={handleBlurCapture}
    initial={{ height: 0, opacity: fade ? 0 : 1 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: fade ? 0 : 1, pointerEvents: 'none' }}
    onAnimationComplete={restoreFocus} transition={{ duration: 0.18, ease: EASE_EDITORIAL }}
    className={cn("overflow-hidden", className)}>{children}</motion.div>}</AnimatePresence>;
}

export function AnimatedLayoutItem({ children, className, ...props }: HTMLMotionProps<'div'>) {
  const reduced = useReducedMotion() ?? false;
  return <motion.div layout={reduced ? undefined : 'position'} initial={reduced ? false : { opacity: 0 }}
    animate={{ opacity: 1 }} exit={reduced ? undefined : { opacity: 0, pointerEvents: 'none' }}
    transition={reduced ? { duration: 0 } : TRANSITION_LAYOUT} className={className} {...props}>{children}</motion.div>;
}

export function ClearCelebration({ children, className }: { children: ReactNode; className?: string }) {
  const reduced = useReducedMotion() ?? false;
  return <motion.div initial={reduced ? false : { opacity: 0, scale: 0.96 }}
    animate={{ opacity: 1, scale: 1 }}
    transition={reduced ? { duration: 0 } : { duration: 0.18, ease: EASE_EDITORIAL }}
    className={cn('inline-flex', className)}>{children}</motion.div>;
}
