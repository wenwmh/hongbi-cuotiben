import * as PopoverPrimitive from '@radix-ui/react-popover';
import { ChevronDown, X } from 'lucide-react';
import { Checkbox } from './controls';
import { cn } from './utils';

export interface MultiSelectOption {
  value: string;
  label: string;
  count?: number;
  description?: string;
}

export interface MultiSelectFilterProps {
  label: string;
  options: readonly MultiSelectOption[];
  value: readonly string[];
  onChange: (next: string[]) => void;
  ariaLabel?: string;
  allLabel?: string;
  emptyText?: string;
  align?: 'start' | 'center' | 'end';
  disabled?: boolean;
  size?: 'sm' | 'md';
  className?: string;
  contentClassName?: string;
}

function summarizeSelection(
  label: string,
  options: readonly MultiSelectOption[],
  selected: readonly string[],
) {
  if (selected.length === 0 || selected.length >= options.length) return label;
  const labelMap = new Map(options.map((opt) => [opt.value, opt.label]));
  const picked = selected.map((v) => labelMap.get(v) ?? v);
  if (picked.length <= 2 && picked.join('、').length <= 12) {
    return `${label}：${picked.join('、')}`;
  }
  return `${label} (${selected.length})`;
}

/**
 * 紧凑多选筛选胶囊（基于 @radix-ui/react-popover）：
 * - 空选表示不限；支持勾选多项正交条件与一键清空，彻底淘汰硬凑组合单选与按钮墙。
 */
export function MultiSelectFilter({
  label,
  options,
  value,
  onChange,
  ariaLabel,
  allLabel = '不限（全部）',
  emptyText = '暂无可选项',
  align = 'start',
  disabled = false,
  size = 'sm',
  className,
  contentClassName,
}: MultiSelectFilterProps) {
  const validValues = new Set(options.map((o) => o.value));
  const selected = value.filter((v) => validValues.has(v));
  const active = selected.length > 0 && selected.length < options.length;
  const summary = summarizeSelection(label, options, selected);

  const toggle = (val: string) => {
    const next = selected.includes(val)
      ? selected.filter((item) => item !== val)
      : [...selected, val];
    onChange(next);
  };

  return (
    <PopoverPrimitive.Root>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={ariaLabel ?? label}
          data-active={active || undefined}
          className={cn(
            'group inline-flex min-w-0 max-w-[220px] items-center justify-between gap-1.5 rounded-[4px] border px-2.5 font-medium transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/40 disabled:pointer-events-none disabled:opacity-50 max-sm:min-h-[40px]',
            size === 'sm' ? 'h-8 text-[12px]' : 'h-9 text-[13px]',
            active
              ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
              : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]',
            className,
          )}
        >
          <span className="truncate">{summary}</span>
          <ChevronDown
            className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] transition-transform duration-150 group-data-[state=open]:rotate-180"
            aria-hidden="true"
          />
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          align={align}
          sideOffset={5}
          className={cn(
            'hb-pop-in z-[70] w-60 max-w-[calc(100vw-2rem)] rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-1.5 text-[var(--ink-primary)] shadow-[var(--shadow-popover)] [--hb-pop-origin:var(--radix-popover-content-transform-origin)]',
            contentClassName,
          )}
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-default)] px-2 pb-1.5 pt-0.5 text-[12px]">
            <span className="font-medium text-[var(--ink-secondary)]">
              {selected.length === 0 ? allLabel : `已选 ${selected.length} 项`}
            </span>
            {selected.length > 0 ? (
              <button
                type="button"
                onClick={() => onChange([])}
                className="inline-flex items-center gap-0.5 rounded-[3px] px-1.5 py-0.5 text-[12px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] cursor-pointer max-sm:min-h-[32px]"
              >
                <X className="h-3 w-3" aria-hidden="true" />
                清空
              </button>
            ) : null}
          </div>
          <div className="mt-1 max-h-60 space-y-0.5 overflow-y-auto" role="group" aria-label={label}>
            {options.length === 0 ? (
              <p className="px-2 py-3 text-center text-[12px] text-[var(--ink-muted)]">{emptyText}</p>
            ) : (
              options.map((opt) => {
                const checked = selected.includes(opt.value);
                return (
                  <label
                    key={opt.value}
                    className={cn(
                      'flex min-h-8 cursor-pointer items-center gap-2 rounded-[4px] px-2 py-1 text-[12px] transition-colors hover:bg-[var(--bg-subtle)] max-sm:min-h-[40px]',
                      checked && 'bg-[var(--brand-tint)]/70 font-medium text-[var(--brand-ink)]',
                    )}
                  >
                    <Checkbox checked={checked} onCheckedChange={() => toggle(opt.value)} />
                    <span className="min-w-0 flex-1 break-words">{opt.label}</span>
                    {opt.count != null ? (
                      <span className="shrink-0 font-mono-data text-[12px] text-[var(--ink-muted)]">
                        {opt.count}
                      </span>
                    ) : null}
                  </label>
                );
              })
            )}
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
