import type { ReactNode } from 'react';
import { motion, type HTMLMotionProps } from 'framer-motion';
import { cn } from './utils';

export const EASE_EDITORIAL = [0.22, 1, 0.36, 1] as const;

export const TRANSITION_SNAPPY = {
  duration: 0.18,
  ease: EASE_EDITORIAL,
} as const;

export const TRANSITION_LAYOUT = {
  layout: { duration: 0.22, ease: EASE_EDITORIAL },
  opacity: { duration: 0.16, ease: EASE_EDITORIAL },
  y: { duration: 0.18, ease: EASE_EDITORIAL },
} as const;

/** 路由级视图轻盈淡入过渡，克制低幅（6px）不眩晕 */
export function PageTransition({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={TRANSITION_SNAPPY}
      className={cn('min-h-0 flex-1', className)}
    >
      {children}
    </motion.div>
  );
}

/** 题卡 / 缩略图 / 列表项平滑布局过渡，拆题、合题、排页序自动丝滑重排 */
export function AnimatedLayoutItem({
  children,
  className,
  ...props
}: HTMLMotionProps<'div'>) {
  return (
    <motion.div
      layout="position"
      initial={{ opacity: 0, y: 5 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.98 }}
      transition={TRANSITION_LAYOUT}
      className={className}
      {...props}
    >
      {children}
    </motion.div>
  );
}

/** 存疑清零 / 完成态克制确认徽章入场 */
export function ClearCelebration({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.94 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.22, ease: EASE_EDITORIAL }}
      className={className}
    >
      {children}
    </motion.div>
  );
}
