import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, AlertCircle, CheckCircle2, Info, Loader2 } from 'lucide-react';

export function cn(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ');
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn('h-4 w-4 animate-spin', className)} aria-hidden="true" />;
}

/* ---------- Button ---------- */
export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'brand';
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = 'secondary', size = 'md', type = 'button', loading = false, disabled, children, ...props }, ref) => {
    const variantCls = {
      primary:
        'bg-[var(--action-primary)] text-white border-transparent hover:bg-[var(--action-primary-hover)] disabled:opacity-45',
      brand:
        'bg-[var(--brand)] text-white border-transparent hover:brightness-95 disabled:opacity-45',
      secondary:
        'bg-[var(--bg-surface)] text-[var(--ink-primary)] border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] disabled:opacity-45',
      ghost:
        'bg-transparent text-[var(--ink-secondary)] border-transparent hover:bg-black/[0.04] hover:text-[var(--ink-primary)] disabled:opacity-40',
      danger:
        'bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)] border-[var(--verdict-wrong-border)] hover:brightness-95 disabled:opacity-45',
    }[variant];

    const sizeCls = {
      sm: 'h-7 px-2.5 text-xs gap-1.5',
      md: 'h-8.5 px-3.5 text-[13px] gap-1.5',
      lg: 'h-10 px-4 text-sm gap-2',
    }[size];

    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled || loading}
        className={cn(
          'inline-flex items-center justify-center rounded-md border font-medium transition-colors duration-150 cursor-pointer disabled:cursor-not-allowed whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--verdict-info)]',
          variantCls,
          sizeCls,
          className,
        )}
        {...props}
      >
        {loading && <Spinner className="h-3.5 w-3.5" />}
        {children}
      </button>
    );
  },
);
Button.displayName = 'Button';

/* ---------- Badge ---------- */
export function Badge({
  tone = 'neutral',
  pulse = false,
  className,
  children,
}: {
  tone?: 'neutral' | 'info' | 'review' | 'correct' | 'wrong';
  pulse?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const toneCls = {
    neutral: 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)] border-[var(--border-default)]',
    info: 'bg-[var(--verdict-info-tint)] text-[var(--verdict-info)] border-[var(--verdict-info-border)]',
    review: 'bg-[var(--verdict-review-tint)] text-[var(--verdict-review)] border-[var(--verdict-review-border)]',
    correct: 'bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)] border-[var(--verdict-correct-border)]',
    wrong: 'bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)] border-[var(--verdict-wrong-border)]',
  }[tone];

  const dotCls = {
    neutral: 'bg-[var(--ink-muted)]',
    info: 'bg-[var(--verdict-info)]',
    review: 'bg-[var(--verdict-review)]',
    correct: 'bg-[var(--verdict-correct)]',
    wrong: 'bg-[var(--verdict-wrong)]',
  }[tone];

  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium leading-tight tabular-nums',
        toneCls,
        className,
      )}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', dotCls, pulse && 'animate-pulse')} />
      {children}
    </span>
  );
}

/* ---------- Card ---------- */
export function Card({
  className,
  children,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-surface)]',
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

/* ---------- Form Controls ---------- */
const fieldBase =
  'w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[13px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-colors focus:border-[var(--verdict-info)] focus:outline-none disabled:bg-[var(--bg-subtle)] disabled:text-[var(--ink-muted)]';

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => <input ref={ref} className={cn(fieldBase, 'h-8.5', className)} {...props} />,
);
Input.displayName = 'Input';

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className, ...props }, ref) => (
  <textarea ref={ref} className={cn(fieldBase, 'min-h-[76px] resize-y py-2', className)} {...props} />
));
Textarea.displayName = 'Textarea';

export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(
  ({ className, ...props }, ref) => (
    <select ref={ref} className={cn(fieldBase, 'h-8.5 cursor-pointer', className)} {...props} />
  ),
);
Select.displayName = 'Select';

export function Field({
  label,
  hint,
  required,
  children,
  className,
}: {
  label: string;
  hint?: string;
  required?: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <label className={cn('block space-y-1', className)}>
      <span className="flex items-center gap-1 text-xs font-medium text-[var(--ink-secondary)]">
        {label}
        {required && <span className="text-[var(--brand)]">*</span>}
      </span>
      {children}
      {hint && <span className="block text-[11px] text-[var(--ink-muted)]">{hint}</span>}
    </label>
  );
}

/* ---------- Empty State ---------- */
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
    <div className="flex flex-col items-center justify-center rounded-[10px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)] px-6 py-14 text-center">
      {icon && <div className="mb-3 text-[var(--ink-muted)]">{icon}</div>}
      <p className="text-[15px] font-semibold text-[var(--ink-primary)]">{title}</p>
      {description && <p className="mt-1 max-w-md text-[13px] text-[var(--ink-secondary)]">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/* ---------- Modal Dialog ---------- */
export function ModalDialog({
  open,
  onOpenChange,
  title,
  description,
  widthClass = 'max-w-lg',
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  widthClass?: string;
  children: React.ReactNode;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/35" />
        <Dialog.Content
          className={cn(
            'fixed left-1/2 top-1/2 z-50 max-h-[86vh] w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[12px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-popover)] focus:outline-none',
            widthClass,
          )}
        >
          <div className="flex items-start justify-between gap-4 border-b border-[var(--border-default)] pb-3">
            <div>
              <Dialog.Title className="text-[16px] font-semibold text-[var(--ink-primary)]">
                {title}
              </Dialog.Title>
              {description && (
                <Dialog.Description className="mt-0.5 text-xs text-[var(--ink-secondary)]">
                  {description}
                </Dialog.Description>
              )}
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="关闭"
                className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </div>
          <div className="pt-4">{children}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/* ---------- Toast ---------- */
export interface ToastItem {
  id: number;
  tone: 'info' | 'success' | 'error';
  message: string;
}

interface ToastContextValue {
  push: (message: string, tone?: ToastItem['tone']) => void;
}

const ToastContext = createContext<ToastContextValue>({ push: () => {} });

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);

  const push = useCallback((message: string, tone: ToastItem['tone'] = 'info') => {
    const id = Date.now() + Math.random();
    setItems((prev) => [...prev.slice(-3), { id, tone, message }]);
    setTimeout(() => {
      setItems((prev) => prev.filter((t) => t.id !== id));
    }, 3600);
  }, []);

  const value = useMemo(() => ({ push }), [push]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed bottom-4 right-4 z-[60] flex flex-col gap-2"
      >
        {items.map((item) => (
          <div
            key={item.id}
            role="status"
            className={cn(
              'pointer-events-auto flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-[13px] font-medium shadow-[var(--shadow-popover)]',
              item.tone === 'error'
                ? 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)]'
                : item.tone === 'success'
                  ? 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--ink-primary)]',
            )}
          >
            {item.tone === 'error' ? (
              <AlertCircle className="h-4 w-4 shrink-0" />
            ) : item.tone === 'success' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            ) : (
              <Info className="h-4 w-4 shrink-0 text-[var(--verdict-info)]" />
            )}
            <span>{item.message}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}
