import type { ReactNode } from 'react';
import { AnimatePresence, motion, useReducedMotion, type HTMLMotionProps } from 'framer-motion';
import { cn } from './utils';

export const EASE_EDITORIAL = [0.22, 1, 0.36, 1] as const;

export const TRANSITION_SNAPPY = {
  duration: 0.16,
  ease: EASE_EDITORIAL,
} as const;

export const TRANSITION_CONTENT_SOFT = {
  duration: 0.12,
  ease: EASE_EDITORIAL,
} as const;

export const TRANSITION_LAYOUT = {
  layout: { duration: 0.2, ease: EASE_EDITORIAL },
  opacity: { duration: 0.14, ease: EASE_EDITORIAL },
} as const;

/** 局部视图轻盈柔化过渡：彻底去除整页 y 轴上浮位移，仅做 120ms 轻透明度衔接，不阻塞内部滚动 */
export function PageTransition({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const reduced = useReducedMotion();
  return (
    <motion.div
      initial={reduced ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={reduced ? { duration: 0 } : TRANSITION_CONTENT_SOFT}
      className={cn(
        'print-flow flex min-h-0 flex-1 flex-col overflow-hidden print:!transform-none',
        className,
      )}
    >
      {children}
    </motion.div>
  );
}

/** 固定外壳内的局部内容柔化切换（如审卷台切上下卷、班级页切班时只柔化内容体，外壳零抖动） */
export function ContentSoftSwap({
  swapKey,
  children,
  className,
}: {
  swapKey: string;
  children: ReactNode;
  className?: string;
}) {
  const reduced = useReducedMotion();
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

/** 列表首次进场容器（配合 StaggerItem 实现克制透明度入场） */
export function StaggerList({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return <div className={className}>{children}</div>;
}

/** 列表项首次轻盈入场：无整块垂直上浮，仅克制淡入；减弱动态时直接可见 */
export function StaggerItem({
  children,
  index = 0,
  className,
  ...props
}: HTMLMotionProps<'div'> & { index?: number }) {
  const reduced = useReducedMotion();
  const delay = reduced ? 0 : Math.min(index * 0.025, 0.16);
  return (
    <motion.div
      initial={reduced ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={reduced ? { duration: 0 } : { duration: 0.14, delay, ease: EASE_EDITORIAL }}
      className={className}
      {...props}
    >
      {children}
    </motion.div>
  );
}

/** 平滑高度折展容器，遵循 prefers-reduced-motion */
export function CollapseMotion({
  open,
  children,
  className,
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
}) {
  const reduced = useReducedMotion();
  if (reduced) {
    return open ? <div className={className}>{children}</div> : null;
  }
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ duration: 0.18, ease: EASE_EDITORIAL }}
          className={cn('overflow-hidden', className)}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** 题卡 / 缩略图 / 列表项平滑布局过渡，拆题、合题、排页序自动丝滑重排（零垂直上浮弹跳） */
export function AnimatedLayoutItem({
  children,
  className,
  ...props
}: HTMLMotionProps<'div'>) {
  const reduced = useReducedMotion();
  return (
    <motion.div
      layout={reduced ? undefined : 'position'}
      initial={reduced ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={reduced ? undefined : { opacity: 0 }}
      transition={reduced ? { duration: 0 } : TRANSITION_LAYOUT}
      className={className}
      {...props}
    >
      {children}
    </motion.div>
  );
}

/** 存疑清零 / 完成态克制印章落定徽章入场 */
export function ClearCelebration({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const reduced = useReducedMotion();
  return (
    <motion.div
      initial={reduced ? false : { opacity: 0, scale: 0.9, y: -1 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      transition={reduced ? { duration: 0 } : { duration: 0.22, ease: EASE_EDITORIAL }}
      className={cn('inline-flex', className)}
    >
      {children}
    </motion.div>
  );
}
