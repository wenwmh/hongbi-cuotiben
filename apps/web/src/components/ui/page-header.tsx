import * as React from 'react';
import { cn } from './utils';

export interface PageHeaderProps {
  title: React.ReactNode;
  titleAriaLabel?: string;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
  headingClassName?: string;
  borderBottom?: boolean;
}

/**
 * 强制双槽位页头布局原语：
 * - 左槽位：主标题 + 可选简洁状态（min-w-0 flex-1，防止挤压破版）；
 * - 右槽位：统一收敛在单个 flex 容器内的 actions（避免裸 Fragment 把子节点撕裂进 justify-between）。
 */
export function PageHeader({
  title,
  titleAriaLabel,
  meta,
  actions,
  className,
  headingClassName,
  borderBottom = false,
}: PageHeaderProps) {
  return (
    <header
      data-slot="page-header"
      className={cn(
        'flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5',
        borderBottom && 'border-b border-[var(--border-default)] pb-3',
        className,
      )}
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <h1
          aria-label={titleAriaLabel}
          className={cn(
            'truncate font-display text-[22px] font-semibold leading-tight tracking-[-0.02em] text-[var(--ink-primary)] sm:text-[23px]',
            headingClassName,
          )}
        >
          {title}
        </h1>
        {meta ? <div className="text-[12px] text-[var(--ink-muted)]">{meta}</div> : null}
      </div>
      {actions ? (
        <div
          data-slot="page-header-actions"
          className="flex shrink-0 flex-wrap items-center justify-end gap-2"
        >
          {actions}
        </div>
      ) : null}
    </header>
  );
}
