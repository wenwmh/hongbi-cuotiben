import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { cn } from './utils';

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  disabled?: boolean;
}

interface IndicatorState {
  left: number;
  width: number;
  top: number;
  height: number;
  ready: boolean;
  animated: boolean;
}

const INITIAL_INDICATOR: IndicatorState = {
  left: 0,
  width: 0,
  top: 0,
  height: 0,
  ready: false,
  animated: false,
};

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 统一纸墨风分段控件（容器内纯相对水平坐标滑块）：
 * 滑块严格锁在父容器内部，仅对 transform(translateX) 与 width 启用水平过渡，
 * 避免父卡片高度变化或页面滚动时出现 2D FLIP 斜飞或垂直漂移。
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
  const groupRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Map<T, HTMLButtonElement>>(new Map());
  const prevValueRef = useRef<T>(value);
  const [indicator, setIndicator] = useState<IndicatorState>(INITIAL_INDICATOR);

  const measure = useCallback(
    (shouldAnimate: boolean) => {
      const activeButton = buttonRefs.current.get(value);
      if (!activeButton) {
        setIndicator((prev) => (prev.ready ? { ...prev, ready: false, animated: false } : prev));
        return;
      }
      const nextLeft = activeButton.offsetLeft;
      const nextWidth = activeButton.offsetWidth;
      const nextTop = activeButton.offsetTop;
      const nextHeight = activeButton.offsetHeight;
      if (nextWidth <= 0 || nextHeight <= 0) {
        setIndicator((prev) => (prev.ready ? { ...prev, ready: false, animated: false } : prev));
        return;
      }
      const reduced = prefersReducedMotion();
      setIndicator((prev) => {
        const nextAnimated = shouldAnimate && prev.ready && !reduced;
        if (
          prev.ready &&
          prev.left === nextLeft &&
          prev.width === nextWidth &&
          prev.top === nextTop &&
          prev.height === nextHeight &&
          prev.animated === nextAnimated
        ) {
          return prev;
        }
        return {
          left: nextLeft,
          width: nextWidth,
          top: nextTop,
          height: nextHeight,
          ready: true,
          animated: nextAnimated,
        };
      });
    },
    [value],
  );

  useLayoutEffect(() => {
    const valueChanged = prevValueRef.current !== value;
    prevValueRef.current = value;
    measure(valueChanged);

    const groupEl = groupRef.current;
    const activeButton = buttonRefs.current.get(value);
    if (typeof ResizeObserver !== 'undefined' && groupEl) {
      const observer = new ResizeObserver(() => {
        measure(false);
      });
      observer.observe(groupEl);
      if (activeButton) {
        observer.observe(activeButton);
      }
      return () => observer.disconnect();
    }

    if (typeof window !== 'undefined') {
      const onResize = () => measure(false);
      window.addEventListener('resize', onResize);
      return () => window.removeEventListener('resize', onResize);
    }
    return undefined;
  }, [measure, value, options.length, size, fullWidth]);

  return (
    <div
      ref={groupRef}
      role="group"
      aria-label={ariaLabel}
      className={cn(
        'relative isolate inline-flex items-center gap-0.5 rounded-[5px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-0.5',
        fullWidth && 'flex w-full',
        className,
      )}
    >
      <span
        aria-hidden="true"
        data-slot="segmented-indicator"
        data-ready={indicator.ready ? 'true' : 'false'}
        data-animated={indicator.animated ? 'true' : 'false'}
        className={cn(
          'pointer-events-none absolute left-0 top-0 z-0 rounded-[4px] bg-[var(--bg-surface)] shadow-2xs ring-1 ring-[var(--border-default)]/80 motion-reduce:transition-none',
          indicator.ready ? 'opacity-100' : 'opacity-0',
        )}
        style={{
          top: `${indicator.top}px`,
          width: `${indicator.width}px`,
          height: `${indicator.height}px`,
          transform: `translateX(${indicator.left}px)`,
          transitionProperty: indicator.animated ? 'transform, width' : 'none',
          transitionDuration: indicator.animated ? '180ms' : '0ms',
          transitionTimingFunction: 'var(--ease-editorial, cubic-bezier(0.22, 1, 0.36, 1))',
        }}
      />
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              if (el) buttonRefs.current.set(opt.value, el);
              else buttonRefs.current.delete(opt.value);
            }}
            type="button"
            disabled={opt.disabled}
            aria-pressed={active}
            onClick={() => onValueChange(opt.value)}
            className={cn(
              'relative z-10 inline-flex items-center justify-center gap-1 rounded-[4px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/35 disabled:pointer-events-none disabled:opacity-45 cursor-pointer select-none whitespace-nowrap',
              fullWidth && 'flex-1',
              size === 'xs'
                ? 'h-6 px-2 text-[11px]'
                : size === 'sm'
                  ? 'h-7 px-2.5 text-xs'
                  : 'h-8 px-3 text-[13px]',
              active ? 'text-[var(--ink-primary)]' : 'text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]',
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
