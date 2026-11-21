import { useId } from 'react';
import { motion } from 'framer-motion';
import { cn } from './utils';
import { EASE_EDITORIAL } from './motion';

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  disabled?: boolean;
}

/**
 * 统一纸墨风分段控件（带 useId 隔离的 framer-motion layoutId 平滑滑块）：
 * 全站统一深墨文字 + 纸白滑块，避免多页各写一套强调色，且同屏多实例绝不互相抢滑块。
 */
export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  size = 'sm',
  fullWidth = false,
  className,
  'aria-label': ariaLabel,
}: {
  value: T;
  onValueChange: (val: T) => void;
  options: ReadonlyArray<SegmentedOption<T>>;
  size?: 'xs' | 'sm' | 'md';
  fullWidth?: boolean;
  className?: string;
  'aria-label'?: string;
}) {
  const groupId = useId();
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn(
        'inline-flex items-center gap-0.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-0.5',
        fullWidth && 'flex w-full',
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            disabled={opt.disabled}
            aria-pressed={active}
            onClick={() => onValueChange(opt.value)}
            className={cn(
              'relative z-10 inline-flex items-center justify-center gap-1 rounded-md font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/35 disabled:pointer-events-none disabled:opacity-45 cursor-pointer select-none whitespace-nowrap',
              fullWidth && 'flex-1',
              size === 'xs'
                ? 'h-6 px-2 text-[11px]'
                : size === 'sm'
                  ? 'h-7 px-2.5 text-xs'
                  : 'h-8 px-3 text-[13px]',
              active ? 'text-[var(--ink-primary)]' : 'text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]',
            )}
          >
            {active && (
              <motion.span
                layoutId={`tiji-seg-${groupId}`}
                transition={{ duration: 0.18, ease: EASE_EDITORIAL }}
                className="absolute inset-0 -z-10 rounded-[5px] bg-[var(--bg-surface)] shadow-2xs ring-1 ring-[var(--border-default)]/80"
              />
            )}
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
