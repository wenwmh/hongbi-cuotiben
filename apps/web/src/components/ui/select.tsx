import * as React from 'react';
import * as SelectPrimitive from '@radix-ui/react-select';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';
import { cn } from './utils';

const EMPTY_SENTINEL = '__hb_empty_option__';

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
  group?: string;
  groupLabel?: string;
}

export interface RadixSelectProps {
  value: string;
  onValueChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  id?: string;
  'aria-label'?: string;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
  className?: string;
  contentClassName?: string;
}

/**
 * 纸墨风统一自定义下拉栏（基于 @radix-ui/react-select）：
 * - 自动将业务空值 "" 映射为内部 sentinel，兼容 Radix 规范；
 * - 完整键盘导航、方向感知 Portal（z-[70] 永不被弹窗裁剪）、Chevron 180° 旋转、选中对勾与长文本截断。
 */
export function RadixSelect({
  value,
  onValueChange,
  options,
  placeholder = '请选择…',
  disabled = false,
  size = 'md',
  id,
  'aria-label': ariaLabel,
  'aria-invalid': ariaInvalid,
  'aria-describedby': ariaDescribedBy,
  className,
  contentClassName,
}: RadixSelectProps) {
  const hasMatch = options.some((o) => o.value === value);
  const mappedValue = value === '' ? EMPTY_SENTINEL : value;
  const selectValue = hasMatch ? mappedValue : undefined;
  const optionGroups: Array<{ key: string; label?: string; options: SelectOption[] }> = [];
  for (const option of options) {
    const key = option.group ?? '';
    const previous = optionGroups.at(-1);
    if (!previous || previous.key !== key) {
      optionGroups.push({ key, label: option.groupLabel, options: [option] });
    } else {
      previous.options.push(option);
    }
  }

  const renderOption = (opt: SelectOption) => {
    const itemVal = opt.value === '' ? EMPTY_SENTINEL : opt.value;
    return (
      <SelectPrimitive.Item
        key={itemVal}
        value={itemVal}
        disabled={opt.disabled}
        className="relative flex min-h-8 select-none items-center justify-between gap-2 rounded-md px-2.5 py-1.5 pr-8 text-xs text-[var(--ink-primary)] outline-none transition-colors duration-100 data-[highlighted]:bg-[var(--bg-subtle)] data-[state=checked]:font-medium data-[disabled]:pointer-events-none data-[disabled]:opacity-45 cursor-pointer"
      >
        <div className="min-w-0 flex-1">
          <SelectPrimitive.ItemText>
            <span className="block truncate">{opt.label}</span>
          </SelectPrimitive.ItemText>
          {opt.description && (
            <span className="block truncate text-[10px] font-normal text-[var(--ink-muted)]">{opt.description}</span>
          )}
        </div>
        <SelectPrimitive.ItemIndicator className="absolute right-2.5 flex items-center text-[var(--brand)]">
          <Check className="h-3.5 w-3.5" />
        </SelectPrimitive.ItemIndicator>
      </SelectPrimitive.Item>
    );
  };

  return (
    <SelectPrimitive.Root
      value={selectValue}
      onValueChange={(next) => onValueChange(next === EMPTY_SENTINEL ? '' : next)}
      disabled={disabled}
    >
      <SelectPrimitive.Trigger
        id={id}
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid}
        aria-describedby={ariaDescribedBy}
        className={cn(
          'group inline-flex w-full min-w-0 items-center justify-between gap-2 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] text-left text-[var(--ink-primary)] transition-[border-color,box-shadow,background-color] duration-150 hover:border-[var(--border-strong)] focus:border-[var(--brand)] focus:outline-none focus:ring-2 focus:ring-[var(--brand)]/15 disabled:cursor-not-allowed disabled:bg-[var(--bg-subtle)] disabled:opacity-60 data-[placeholder]:text-[var(--ink-muted)] cursor-pointer',
          size === 'sm' ? 'h-8 px-2.5 text-xs' : 'h-9 px-3 text-sm',
          ariaInvalid && 'border-[var(--verdict-wrong)] focus:border-[var(--verdict-wrong)] focus:ring-[var(--verdict-wrong)]/15',
          className,
        )}
      >
        <span className="min-w-0 flex-1 truncate">
          <SelectPrimitive.Value placeholder={placeholder} />
        </span>
        <SelectPrimitive.Icon asChild>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] transition-transform duration-150 group-data-[state=open]:rotate-180" />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>

      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          position="popper"
          sideOffset={5}
          className={cn(
            'hb-pop-in z-[70] max-h-80 min-w-[var(--radix-select-trigger-width)] max-w-[min(420px,calc(100vw-2rem))] overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-[var(--shadow-popover)] [--hb-pop-origin:var(--radix-select-content-transform-origin)]',
            contentClassName,
          )}
        >
          <SelectPrimitive.ScrollUpButton className="flex h-6 items-center justify-center bg-[var(--bg-surface)] text-[var(--ink-muted)]">
            <ChevronUp className="h-3.5 w-3.5" />
          </SelectPrimitive.ScrollUpButton>
          <SelectPrimitive.Viewport className="p-1">
            {options.length === 0 ? (
              <div className="px-3 py-4 text-center text-xs text-[var(--ink-muted)]">暂无可选项</div>
            ) : (
              optionGroups.map((group, index) => (
                <SelectPrimitive.Group key={`${group.key}-${index}`}>
                  {group.label && (
                    <SelectPrimitive.Label className="px-2.5 pb-1 pt-2 text-[10px] font-semibold tracking-wide text-[var(--ink-muted)]">
                      {group.label}
                    </SelectPrimitive.Label>
                  )}
                  {group.options.map(renderOption)}
                </SelectPrimitive.Group>
              ))
            )}
          </SelectPrimitive.Viewport>
          <SelectPrimitive.ScrollDownButton className="flex h-6 items-center justify-center bg-[var(--bg-surface)] text-[var(--ink-muted)]">
            <ChevronDown className="h-3.5 w-3.5" />
          </SelectPrimitive.ScrollDownButton>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}
