import * as React from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from './controls';
import { cn } from './utils';

export interface IconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  'aria-label': string;
  tooltip?: string;
  shortcut?: string;
  size?: 'sm' | 'md';
  tone?: 'default' | 'dark' | 'danger';
  pressed?: boolean;
}

/**
 * 统一高频图标按钮（自动配 Radix Tooltip + 快捷键胶囊 + 28/32px 舒服点击区 + 禁用态外包 span 保持 Tooltip 可见）
 */
export const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(
  (
    {
      tooltip,
      shortcut,
      size = 'sm',
      tone = 'default',
      pressed,
      disabled,
      className,
      children,
      type = 'button',
      ...props
    },
    ref,
  ) => {
    const btn = (
      <button
        ref={ref}
        type={type}
        disabled={disabled}
        aria-pressed={pressed}
        className={cn(
          'inline-flex shrink-0 items-center justify-center rounded-[4px] transition-[background-color,color,border-color,transform,scale] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/40 disabled:pointer-events-none disabled:opacity-40 cursor-pointer active:scale-[0.96]',
          size === 'sm' ? 'h-7 w-7' : 'h-8 w-8',
          tone === 'dark'
            ? pressed
              ? 'bg-[var(--brand)] text-white'
              : 'text-white/80 hover:bg-white/12 hover:text-white'
            : tone === 'danger'
              ? 'text-[var(--ink-muted)] hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)]'
              : pressed
                ? 'bg-[var(--brand-tint)] text-[var(--brand)] ring-1 ring-[var(--brand-border)]'
                : 'text-[var(--ink-secondary)] hover:bg-black/[0.05] hover:text-[var(--ink-primary)]',
          className,
        )}
        {...props}
      >
        {children}
      </button>
    );

    if (!tooltip) return btn;

    return (
      <Tooltip>
        <TooltipTrigger asChild>
          {disabled ? <span className="inline-flex">{btn}</span> : btn}
        </TooltipTrigger>
        <TooltipContent>
          <span className="inline-flex items-center gap-1.5">
            <span>{tooltip}</span>
            {shortcut && (
              <kbd className="rounded bg-white/15 px-1 py-0.2 font-mono-data text-[10px] text-white/90">
                {shortcut}
              </kbd>
            )}
          </span>
        </TooltipContent>
      </Tooltip>
    );
  },
);
IconButton.displayName = 'IconButton';
