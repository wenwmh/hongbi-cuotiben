import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { toast as sonnerToast, Toaster as SonnerToaster } from 'sonner';
import { cn } from './utils';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './dialog';
import { RadixSelect, type SelectOption } from './select';

export { cn, RadixSelect };
export type { SelectOption };

export function Spinner({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        'inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-r-transparent',
        className,
      )}
      aria-hidden="true"
    />
  );
}

export const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 rounded-[4px] font-medium transition-[background-color,border-color,color,transform,scale,opacity,box-shadow] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/35 disabled:pointer-events-none disabled:active:scale-100 cursor-pointer select-none active:scale-[0.98]',
  {
    variants: {
      variant: {
        primary: 'bg-[var(--action-primary)] text-white hover:bg-[var(--action-primary-hover)]',
        brand: 'bg-[var(--brand)] text-white hover:bg-[var(--brand-hover)]',
        secondary:
          'border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]',
        ghost: 'text-[var(--ink-secondary)] hover:bg-slate-900/[0.045] hover:text-[var(--ink-primary)]',
        danger:
          'border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong)] hover:text-white',
      },
      size: {
        sm: 'h-8 px-2.5 text-[12px]',
        md: 'h-9 px-3.5 text-[13px]',
        lg: 'h-10 px-4 text-sm',
      },
    },
    defaultVariants: {
      variant: 'secondary',
      size: 'md',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, loading, disabled, children, type = 'button', ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cn('relative', buttonVariants({ variant, size }),
        loading ? 'opacity-85 cursor-wait' : 'disabled:opacity-45', className)}
      {...props}
    >
      {loading && <Spinner className="pointer-events-none absolute left-1/2 top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2" />}
      <span className={loading ? 'invisible inline-flex items-center gap-1.5' : 'inline-flex items-center gap-1.5'}>{children}</span>
    </button>
  ),
);
Button.displayName = 'Button';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-[3px] border px-2 py-0.5 text-[12px] font-medium leading-4 whitespace-nowrap transition-colors duration-150',
  {
    variants: {
      tone: {
        neutral: 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)] border-[var(--border-default)]',
        correct:
          'bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)] border-[var(--verdict-correct-border)]',
        wrong:
          'bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)] border-[var(--verdict-wrong-border)]',
        review:
          'bg-[var(--verdict-review-tint)] text-[var(--verdict-review)] border-[var(--verdict-review-border)]',
        info: 'bg-[var(--verdict-info-tint)] text-[var(--verdict-info)] border-[var(--verdict-info-border)]',
        brand: 'bg-[var(--brand-tint)] text-[var(--brand-ink)] border-[var(--brand-border)]',
      },
    },
    defaultVariants: {
      tone: 'neutral',
    },
  },
);

export function Badge({
  children,
  tone = 'neutral',
  pulse = false,
  className,
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & {
  children: React.ReactNode;
  tone?: 'neutral' | 'correct' | 'wrong' | 'review' | 'info' | 'brand';
  pulse?: boolean;
}) {
  return (
    <span className={cn(badgeVariants({ tone }), className)} {...props}>
      {pulse && <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" aria-hidden="true" />}
      {children}
    </span>
  );
}

export function Card({ className, children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] transition-[border-color,background-color,box-shadow] duration-150',
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

const fieldBase =
  'w-full rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] text-sm max-sm:text-[16px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-[border-color,box-shadow,background-color] duration-150 hover:border-[var(--border-strong)] focus:border-[var(--brand)] focus:outline-none focus:ring-2 focus:ring-[var(--brand)]/20 focus-visible:ring-2 focus-visible:ring-[var(--brand)]/35 disabled:bg-[var(--bg-subtle)] disabled:opacity-60 aria-[invalid=true]:border-[var(--verdict-wrong)] aria-[invalid=true]:focus:ring-[var(--verdict-wrong)]/15';

interface FieldCtxValue {
  controlId: string;
  describedBy?: string;
  invalid: boolean;
}
const FieldContext = React.createContext<FieldCtxValue | null>(null);

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, id, 'aria-invalid': ariaInvalid, 'aria-describedby': ariaDescribedBy, ...props }, ref) => {
    const fieldCtx = React.useContext(FieldContext);
    return (
      <input
        ref={ref}
        id={id ?? fieldCtx?.controlId}
        aria-invalid={ariaInvalid ?? (fieldCtx?.invalid || undefined)}
        aria-describedby={ariaDescribedBy ?? fieldCtx?.describedBy}
        className={cn(fieldBase, 'h-9 px-3', className)}
        {...props}
      />
    );
  },
);
Input.displayName = 'Input';

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className, id, 'aria-invalid': ariaInvalid, 'aria-describedby': ariaDescribedBy, ...props }, ref) => {
  const fieldCtx = React.useContext(FieldContext);
  return (
    <textarea
      ref={ref}
      id={id ?? fieldCtx?.controlId}
      aria-invalid={ariaInvalid ?? (fieldCtx?.invalid || undefined)}
      aria-describedby={ariaDescribedBy ?? fieldCtx?.describedBy}
      className={cn(fieldBase, 'px-3 py-2 leading-relaxed', className)}
      {...props}
    />
  );
});
Textarea.displayName = 'Textarea';

/**
 * 统一自定义 Radix Select 下拉栏（彻底淘汰浏览器原生 <select>）：
 * - 推荐直接传 options + onValueChange；
 * - 亦平滑支持现有页面迁移期传入 <option> children（自动提取为 RadixSelect options，全站 19 处下拉栏 0 遗漏瞬间升级！）。
 */
export interface SelectProps {
  value?: string;
  onValueChange?: (value: string) => void;
  onChange?: (e: { target: { value: string } }) => void;
  options?: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  id?: string;
  className?: string;
  contentClassName?: string;
  'aria-label'?: string;
  title?: string;
  children?: React.ReactNode;
}

function extractOptionsFromChildren(children: React.ReactNode): SelectOption[] {
  const out: SelectOption[] = [];
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;
    if (child.type === React.Fragment) {
      out.push(...extractOptionsFromChildren((child.props as { children?: React.ReactNode }).children));
      return;
    }
    const p = child.props as { value?: string; disabled?: boolean; children?: React.ReactNode };
    const val = p.value !== undefined ? String(p.value) : '';
    const flattenText = (node: React.ReactNode): string => {
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) return node.map(flattenText).join('');
      if (React.isValidElement(node)) return flattenText((node.props as { children?: React.ReactNode }).children);
      return '';
    };
    const label = flattenText(p.children).trim() || val;
    out.push({ value: val, label, disabled: Boolean(p.disabled) });
  });
  return out;
}

export function Select({
  value = '',
  onValueChange,
  onChange,
  options,
  placeholder,
  disabled,
  size,
  id,
  className,
  contentClassName,
  'aria-label': ariaLabel,
  children,
}: SelectProps) {
  const fieldCtx = React.useContext(FieldContext);
  const resolvedOptions = React.useMemo(
    () => options ?? extractOptionsFromChildren(children),
    [options, children],
  );
  const compact = size ?? (className && /\bh-(?:7|8)\b/.test(className) ? 'sm' : 'md');
  return (
    <RadixSelect
      id={id ?? fieldCtx?.controlId}
      value={value}
      onValueChange={(next) => {
        onValueChange?.(next);
        onChange?.({ target: { value: next } });
      }}
      options={resolvedOptions}
      placeholder={placeholder}
      disabled={disabled}
      size={compact}
      aria-label={ariaLabel}
      aria-invalid={fieldCtx?.invalid || undefined}
      aria-describedby={fieldCtx?.describedBy}
      className={className}
      contentClassName={contentClassName}
    />
  );
}

export function Field({
  label,
  hint,
  error,
  required,
  id,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  required?: boolean;
  id?: string;
  children: React.ReactNode;
}) {
  const generatedId = React.useId();
  const controlId = id ?? generatedId;
  const messageId = error || hint ? `${controlId}-desc` : undefined;
  return (
    <FieldContext.Provider value={{ controlId, describedBy: messageId, invalid: Boolean(error) }}>
      <div className="space-y-1.5">
        <label htmlFor={controlId} className="block text-[12px] font-medium text-[var(--ink-secondary)]">
          {label}
          {required && <span className="ml-0.5 text-[var(--brand)]">*</span>}
        </label>
        {children}
        {error ? (
          <p id={messageId} role="alert" className="text-[12px] text-[var(--verdict-wrong)]">
            {error}
          </p>
        ) : hint ? (
          <p id={messageId} className="text-[12px] text-[var(--ink-muted)]">
            {hint}
          </p>
        ) : null}
      </div>
    </FieldContext.Provider>
  );
}

export function FormError({ children }: { children?: React.ReactNode }) {
  if (!children) return null;
  return (
    <div
      role="alert"
      className="rounded-[4px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2 text-[12px] leading-relaxed text-[var(--verdict-wrong)]"
    >
      {children}
    </div>
  );
}

/** 固定弹窗操作栏：服务端错误始终可见，字段错误仍留在各字段旁。 */
export function DialogActionBar({
  error,
  children,
}: {
  error?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
      {error ? (
        <div className="min-w-0 sm:mr-auto sm:max-w-md sm:flex-[1_1_10rem]">
          <FormError>{error}</FormError>
        </div>
      ) : null}
      <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">{children}</div>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-[6px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)]/65 px-6 py-12 text-center">
      {icon && <div className="mb-3 text-[var(--ink-muted)]">{icon}</div>}
      <p className="font-display text-base font-medium text-[var(--ink-primary)]">{title}</p>
      {description && <p className="mt-1.5 max-w-md text-[12px] text-[var(--ink-muted)]">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/** 统一基于 Radix Dialog 的模态框：自带无障碍焦点陷阱、Esc 关闭、pending 防误关与进出场纸墨动效 */
export function ModalDialog({
  open,
  onClose,
  onOpenChange,
  preventClose = false,
  onCloseAutoFocus,
  title,
  description,
  maxWidth,
  widthClass,
  children,
  footer,
}: {
  open: boolean;
  onClose?: () => void;
  onOpenChange?: (open: boolean) => void;
  preventClose?: boolean;
  onCloseAutoFocus?: (event: Event) => void;
  title: string;
  description?: string;
  maxWidth?: string;
  widthClass?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && preventClose) return;
        onOpenChange?.(next);
        if (!next) onClose?.();
      }}
    >
      <DialogContent
        className={widthClass ?? maxWidth ?? 'max-w-lg'}
        hideClose={preventClose}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={(e) => {
          if (preventClose) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (preventClose) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? (
            <DialogDescription>{description}</DialogDescription>
          ) : (
            <DialogDescription className="sr-only">{title}</DialogDescription>
          )}
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">{children}</div>
        {footer && <DialogFooter>{footer}</DialogFooter>}
      </DialogContent>
    </Dialog>
  );
}

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastPushOptions {
  action?: ToastAction;
  duration?: number;
}

interface ToastContextValue {
  push: (message: string, tone?: 'info' | 'success' | 'error', options?: ToastPushOptions) => void;
}

const ToastContext = React.createContext<ToastContextValue>({
  push: () => {},
});

/** 统一基于 Sonner 的纸墨风全局通知条（3 秒 Undo 撤销动作） */
export function ToastProvider({ children }: { children: React.ReactNode }) {
  const push = React.useCallback(
    (message: string, tone: 'info' | 'success' | 'error' = 'info', options?: ToastPushOptions) => {
      const payload = {
        duration: options?.duration ?? (options?.action ? 6500 : tone === 'error' ? 6000 : 3500),
        action: options?.action
          ? {
              label: options.action.label,
              onClick: options.action.onClick,
            }
          : undefined,
      };
      if (tone === 'success') sonnerToast.success(message, payload);
      else if (tone === 'error') sonnerToast.error(message, payload);
      else sonnerToast.message(message, payload);
    },
    [],
  );

  return (
    <ToastContext.Provider value={{ push }}>
      {children}
      <SonnerToaster
        position="bottom-right"
        closeButton
        visibleToasts={4}
        gap={8}
        offset={16}
        toastOptions={{
          classNames: {
            toast:
              'rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-[var(--shadow-popover)] font-sans text-[12px]',
            actionButton:
              'rounded-[4px] bg-[var(--brand)] text-white px-2.5 py-1 text-[12px] font-medium hover:bg-[var(--brand-hover)]',
          },
        }}
      />
    </ToastContext.Provider>
  );
}

export function useToast() {
  return React.useContext(ToastContext);
}
