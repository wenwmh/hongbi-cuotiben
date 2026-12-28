import type { ReactNode } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { TRANSITION_CONTENT_SOFT } from './ui/motion';

interface FloatingBulkBarProps {
  count: number;
  unit: string;
  detail?: string;
  clearLabel: string;
  onClear: () => void;
  children: ReactNode;
}

export function FloatingBulkBar({ count, unit, detail = '', clearLabel, onClear, children }: FloatingBulkBarProps) {
  const reduced = useReducedMotion();
  return (
    <div inert={count === 0} aria-hidden={count === 0 || undefined}>
      <AnimatePresence>
        {count > 0 && (
          <motion.div
            role="group"
            aria-label="批量操作"
            data-slot="floating-bulk-bar"
            initial={reduced ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={reduced ? { duration: 0 } : TRANSITION_CONTENT_SOFT}
            className="no-print fixed bottom-5 left-1/2 z-30 flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-x-4 gap-y-1 rounded-[6px] bg-[var(--action-ink)] px-4 py-2.5 text-xs text-white shadow-lg
              [&_button]:focus-visible:outline-2! [&_button]:focus-visible:outline-solid! [&_button]:focus-visible:outline-offset-2! [&_button]:focus-visible:outline-white!"
          >
            <div className="flex flex-wrap items-center justify-center gap-x-3">
              <span className="font-medium tabular-nums" aria-live="polite">{`已选 ${count} ${unit}${detail}`}</span>
              <button type="button" onClick={onClear}
                className="min-h-8 cursor-pointer rounded-[4px] text-white/80 underline-offset-4 hover:text-white hover:underline max-sm:min-h-[40px]">
                {clearLabel}
              </button>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {children}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
