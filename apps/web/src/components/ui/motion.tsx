import type { ReactNode } from 'react';
import { AnimatePresence, motion, useReducedMotion, type HTMLMotionProps } from 'framer-motion';
import { cn } from './utils';

export const EASE_EDITORIAL = [0.22, 1, 0.36, 1] as const;

export const TRANSITION_SNAPPY = {
  duration: 0.16,
  ease: EASE_EDITORIAL,
} as const;

export const TRANSITION_LAYOUT = {
  layout: { duration: 0.22, ease: EASE_EDITORIAL },
  opacity: { duration: 0.16, ease: EASE_EDITORIAL },
  y: { duration: 0.18, ease: EASE_EDITORIAL },
} as const;

/** 路由级视图轻盈淡入过渡，仅 4px / 160ms，不阻塞内部滚动，打印模式无副作用 */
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
      initial={reduced ? false : { opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reduced ? { duration: 0 } : TRANSITION_SNAPPY}
      className={cn(
        'print-flow flex min-h-0 flex-1 flex-col overflow-hidden print:!transform-none',
        className,
      )}
    >
      {children}
    </motion.div>
  );
}

/** 列表首次进场容器（配合 StaggerItem 实现 35ms/项、封顶 280ms 的纸墨入场） */
export function StaggerList({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return <div className={className}>{children}</div>;
}

/** 列表项首次轻盈入场：每项错峰 35ms，封顶 280ms；减弱动态时直接可见 */
export function StaggerItem({
  children,
  index = 0,
  className,
  ...props
}: HTMLMotionProps<'div'> & { index?: number }) {
  const reduced = useReducedMotion();
  const delay = reduced ? 0 : Math.min(index * 0.035, 0.28);
  return (
    <motion.div
      initial={reduced ? false : { opacity: 0, y: 5 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reduced ? { duration: 0 } : { duration: 0.18, delay, ease: EASE_EDITORIAL }}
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

/** 题卡 / 缩略图 / 列表项平滑布局过渡，拆题、合题、排页序自动丝滑重排 */
export function AnimatedLayoutItem({
  children,
  className,
  ...props
}: HTMLMotionProps<'div'>) {
  const reduced = useReducedMotion();
  return (
    <motion.div
      layout={reduced ? undefined : 'position'}
      initial={reduced ? false : { opacity: 0, y: 5 }}
      animate={{ opacity: 1, y: 0 }}
      exit={reduced ? undefined : { opacity: 0, scale: 0.98 }}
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
