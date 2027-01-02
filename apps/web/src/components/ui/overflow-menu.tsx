import * as React from 'react';
import { ChevronDown, MoreHorizontal } from 'lucide-react';
import { Button } from './primitives';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './dropdown-menu';
import { cn } from './utils';

export interface OverflowMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  onSelect: (trigger?: HTMLButtonElement | null) => void;
  disabled?: boolean;
  destructive?: boolean;
  hidden?: boolean;
  separatorBefore?: boolean;
  description?: string;
}

export interface OverflowMenuProps {
  items: readonly OverflowMenuItem[];
  label?: string;
  ariaLabel?: string;
  iconOnly?: boolean;
  align?: 'start' | 'center' | 'end';
  size?: 'sm' | 'md';
  variant?: 'secondary' | 'ghost';
  disabled?: boolean;
  loading?: boolean;
  className?: string;
  contentClassName?: string;
}

/**
 * 溢出动作菜单原语（根治「只有 1 个选项的假下拉菜单」）：
 * - 有效可见项为 0：不渲染任何触发器；
 * - 有效可见项为 1：自动退化为单个普通次级按钮；
 * - 有效可见项 >= 2：渲染基于 Radix DropdownMenu 的菜单。
 */
export function OverflowMenu({
  items,
  label = '更多操作',
  ariaLabel,
  iconOnly = false,
  align = 'end',
  size = 'sm',
  variant = 'secondary',
  disabled = false,
  loading = false,
  className,
  contentClassName,
}: OverflowMenuProps) {
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const visible = items.filter((item) => !item.hidden);
  if (visible.length === 0) return null;

  if (visible.length === 1) {
    const single = visible[0];
    return (
      <Button
        ref={triggerRef}
        type="button"
        size={size}
        variant={single.destructive ? 'danger' : variant}
        disabled={disabled || single.disabled}
        loading={loading}
        aria-label={ariaLabel ?? single.label}
        onClick={() => single.onSelect(triggerRef.current)}
        className={cn('whitespace-nowrap max-sm:min-h-[40px]', className)}
      >
        {single.icon}
        <span>{single.label}</span>
      </Button>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={triggerRef}
          type="button"
          size={size}
          variant={variant}
          disabled={disabled}
          loading={loading}
          aria-label={ariaLabel ?? label}
          className={cn('whitespace-nowrap max-sm:min-h-[40px]', className)}
        >
          {iconOnly ? (
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          ) : (
            <>
              <span>{label}</span>
              <ChevronDown className="h-3.5 w-3.5 opacity-70" aria-hidden="true" />
            </>
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className={cn('min-w-[180px]', contentClassName)}>
        {visible.map((item, idx) => (
          <React.Fragment key={item.id}>
            {item.separatorBefore && idx > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem
              destructive={item.destructive}
              disabled={item.disabled}
              onSelect={() => item.onSelect(triggerRef.current)}
              className={cn(
                'text-[12px] max-sm:min-h-[40px]',
                item.description && 'flex-col items-start gap-0.5 py-2',
              )}
            >
              <span className="inline-flex items-center gap-2">
                {item.icon}
                <span>{item.label}</span>
              </span>
              {item.description ? (
                <span className="whitespace-normal text-[12px] font-normal leading-snug text-[var(--ink-muted)]">
                  {item.description}
                </span>
              ) : null}
            </DropdownMenuItem>
          </React.Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
