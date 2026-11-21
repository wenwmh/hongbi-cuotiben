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

export { cn };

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

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/40 disabled:pointer-events-none disabled:opacity-45 cursor-pointer select-none active:scale-[0.985]',
  {
    variants: {
      variant: {
        primary: 'bg-[var(--action-primary)] text-white hover:bg-[var(--action-primary-hover)] shadow-2xs',
        brand: 'bg-[var(--brand)] text-white hover:bg-[var(--brand-hover)] shadow-2xs',
        secondary:
          'border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]',
        ghost: 'text-[var(--ink-secondary)] hover:bg-black/[0.045] hover:text-[var(--ink-primary)]',
        danger:
          'border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong)] hover:text-white',
      },
      size: {
        sm: 'h-7 px-2.5 text-xs',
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
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    >
      {loading && <Spinner className="h-3.5 w-3.5" />}
      {children}
    </button>
  ),
);
Button.displayName = 'Button';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium leading-4 whitespace-nowrap transition-colors',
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
        brand: 'bg-[var(--brand-tint)] text-[var(--brand)] border-[var(--brand-border)]',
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
}: {
  children: React.ReactNode;
  tone?: 'neutral' | 'correct' | 'wrong' | 'review' | 'info' | 'brand';
  pulse?: boolean;
  className?: string;
}) {
  return (
    <span className={cn(badgeVariants({ tone }), className)}>
      {pulse && <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" aria-hidden="true" />}
      {children}
    </span>
  );
}

export function Card({
  className,
  children,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-surface)] transition-colors duration-150',
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

const fieldBase =
  'w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-colors duration-150 focus:border-[var(--brand)] focus:outline-none focus:ring-2 focus:ring-[var(--brand)]/15 disabled:bg-[var(--bg-subtle)] disabled:opacity-60';

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => (
    <input ref={ref} className={cn(fieldBase, 'h-9 px-3', className)} {...props} />
  ),
);
Input.displayName = 'Input';

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className, ...props }, ref) => (
  <textarea ref={ref} className={cn(fieldBase, 'px-3 py-2 leading-relaxed', className)} {...props} />
));
Textarea.displayName = 'Textarea';

export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(
  ({ className, ...props }, ref) => (
    <select ref={ref} className={cn(fieldBase, 'h-9 px-2.5 cursor-pointer', className)} {...props} />
  ),
);
Select.displayName = 'Select';

export function Field({
  label,
  hint,
  error,
  required,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <label className="block text-xs font-medium text-[var(--ink-secondary)]">
        {label}
        {required && <span className="ml-0.5 text-[var(--brand)]">*</span>}
      </label>
      {children}
      {error ? (
        <p className="text-xs text-[var(--verdict-wrong)]">{error}</p>
      ) : hint ? (
        <p className="text-xs text-[var(--ink-muted)]">{hint}</p>
      ) : null}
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
    <div className="flex flex-col items-center justify-center rounded-[10px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)]/65 px-6 py-12 text-center">
      {icon && <div className="mb-3 text-[var(--ink-muted)]">{icon}</div>}
      <p className="font-display text-base font-medium text-[var(--ink-primary)]">{title}</p>
      {description && <p className="mt-1.5 max-w-md text-xs text-[var(--ink-muted)]">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/** 统一基于 Radix Dialog 的模态框：自带无障碍焦点陷阱、Esc 关闭与纸墨动效 */
export function ModalDialog({
  open,
  onClose,
  onOpenChange,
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
        onOpenChange?.(next);
        if (!next) onClose?.();
      }}
    >
      <DialogContent className={widthClass ?? maxWidth ?? 'max-w-lg'}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? (
            <DialogDescription>{description}</DialogDescription>
          ) : (
            <DialogDescription className="sr-only">{title}</DialogDescription>
          )}
        </DialogHeader>
        <div className="overflow-y-auto px-5 py-4">{children}</div>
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

/** 统一基于 Sonner 的纸墨风全局通知条（支持 3 秒 Undo 撤销动作） */
export function ToastProvider({ children }: { children: React.ReactNode }) {
  const push = React.useCallback(
    (message: string, tone: 'info' | 'success' | 'error' = 'info', options?: ToastPushOptions) => {
      const payload = {
        duration: options?.duration ?? (options?.action ? 3000 : 3200),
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
        toastOptions={{
          classNames: {
            toast:
              'rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-lg font-sans text-xs',
            actionButton:
              'rounded bg-[var(--brand)] text-white px-2.5 py-1 text-xs font-medium hover:bg-[var(--brand-hover)]',
          },
        }}
      />
    </ToastContext.Provider>
  );
}

export function useToast() {
  return React.useContext(ToastContext);
}
