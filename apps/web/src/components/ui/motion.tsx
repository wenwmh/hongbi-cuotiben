import type { ReactNode } from 'react';
import * as React from 'react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion, type HTMLMotionProps } from 'framer-motion';
import { cn } from './utils';

export const EASE_EDITORIAL = [0.22, 1, 0.36, 1] as const;

export const TRANSITION_SNAPPY = { duration: 0.16, ease: EASE_EDITORIAL } as const;
export const TRANSITION_CONTENT_SOFT = { duration: 0.15, ease: EASE_EDITORIAL } as const;
export const TRANSITION_LAYOUT = {
  layout: { duration: 0.2, ease: EASE_EDITORIAL },
  opacity: { duration: 0.14, ease: EASE_EDITORIAL },
} as const;

/** 局部视图淡入；沿用现有外层排版与 children 接口。 */
export function PageTransition({ children, className }: { children: ReactNode; className?: string }) {
  const reduced = useReducedMotion() ?? false;
  return (
    <motion.div initial={reduced ? false : { opacity: 0 }} animate={{ opacity: 1 }}
      transition={reduced ? { duration: 0 } : TRANSITION_CONTENT_SOFT}
      className={cn('print-flow flex min-h-0 flex-1 flex-col overflow-hidden print:!transform-none', className)}>
      {children}
    </motion.div>
  );
}

/** 固定外壳内只柔化局部内容；旧接口兼容，退出项立即退出交互与可访问性树。 */
function ContentSoftSwapItem({ children, className, reduced }: {
  children: ReactNode; className?: string; reduced: boolean;
}) {
  const present = useIsPresent() ?? true;
  return (
    <motion.div aria-hidden={!present} inert={!present} initial={false}
      animate={{ opacity: 1 }} exit={reduced ? undefined : { opacity: 0 }}
      transition={reduced ? { duration: 0 } : TRANSITION_CONTENT_SOFT}
      className={cn(className, !present && 'pointer-events-none')}>
      {children}
    </motion.div>
  );
}

export function ContentSoftSwap({ swapKey, children, className }: {
  swapKey: string; children: ReactNode; className?: string;
}) {
  const reduced = useReducedMotion() ?? false;
  return (
    <AnimatePresence mode="sync" initial={false}>
      <ContentSoftSwapItem key={swapKey} reduced={reduced} className={className}>{children}</ContentSoftSwapItem>
    </AnimatePresence>
  );
}

export function StaggerList({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={className}>{children}</div>;
}

export function StaggerItem({ children, index = 0, className, ...props }: HTMLMotionProps<'div'> & { index?: number }) {
  const reduced = useReducedMotion() ?? false;
  const delay = reduced ? 0 : Math.min(index * 0.025, 0.16);
  return <motion.div initial={reduced ? false : { opacity: 0 }} animate={{ opacity: 1 }}
    transition={reduced ? { duration: 0 } : { duration: 0.14, delay, ease: EASE_EDITORIAL }}
    className={className} {...props}>{children}</motion.div>;
}

/** 平滑高度折展；可选 triggerRef 用于关闭时归还焦点。 */
export function CollapseMotion({ open, children, className, triggerRef }: {
  open: boolean; children: ReactNode; className?: string; triggerRef?: React.RefObject<HTMLElement | null>;
}) {
  const reduced = useReducedMotion() ?? false;
  const contentRef = React.useRef<HTMLDivElement>(null);
  const restoreFocusRef = React.useRef(false);
  React.useLayoutEffect(() => {
    if (!open && contentRef.current?.contains(document.activeElement)) restoreFocusRef.current = true;
  }, [open]);
  const restoreFocus = React.useCallback(() => {
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    triggerRef?.current?.focus({ preventScroll: true });
  }, [triggerRef]);
  React.useLayoutEffect(() => { if (reduced && !open) restoreFocus(); }, [open, reduced, restoreFocus]);
  if (reduced) return open ? <div ref={contentRef} className={className}>{children}</div> : null;
  return <AnimatePresence initial={false}>{open && <motion.div ref={contentRef} aria-hidden={!open} inert={!open}
    initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }}
    onAnimationComplete={restoreFocus} transition={{ duration: 0.18, ease: EASE_EDITORIAL }}
    className={cn("overflow-hidden", className)}>{children}</motion.div>}</AnimatePresence>;
}

export function AnimatedLayoutItem({ children, className, ...props }: HTMLMotionProps<'div'>) {
  const reduced = useReducedMotion() ?? false;
  return <motion.div layout={reduced ? undefined : 'position'} initial={reduced ? false : { opacity: 0 }}
    animate={{ opacity: 1 }} exit={reduced ? undefined : { opacity: 0 }}
    transition={reduced ? { duration: 0 } : TRANSITION_LAYOUT} className={className} {...props}>{children}</motion.div>;
}

export function ClearCelebration({ children, className }: { children: ReactNode; className?: string }) {
  const reduced = useReducedMotion() ?? false;
  return <motion.div initial={reduced ? false : { opacity: 0, scale: 0.9, y: -1 }}
    animate={{ opacity: 1, scale: 1, y: 0 }}
    transition={reduced ? { duration: 0 } : { duration: 0.22, ease: EASE_EDITORIAL }}
    className={cn('inline-flex', className)}>{children}</motion.div>;
}
