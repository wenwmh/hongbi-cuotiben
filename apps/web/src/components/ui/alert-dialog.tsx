import * as React from 'react';
import * as AlertDialogPrimitive from '@radix-ui/react-alert-dialog';
import { cn } from './utils';
import { Button } from './primitives';

/**
 * 危险 / 不可逆确认对话框（基于 @radix-ui/react-alert-dialog）：
 * - 不可误点遮罩确认；
 * - 默认焦点落在“取消”按钮；
 * - pending 期间禁止 Esc 关闭，行内展示错误而非只靠 Toast。
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = '确认',
  confirmClassName,
  confirmDisabled = false,
  cancelLabel = '取消',
  tone = 'danger',
  loading = false,
  error,
  onConfirm,
  onCloseAutoFocus,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  confirmLabel?: string;
  confirmClassName?: string;
  confirmDisabled?: boolean;
  cancelLabel?: string;
  tone?: 'danger' | 'brand' | 'primary';
  loading?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCloseAutoFocus?: (event: Event) => void;
  children?: React.ReactNode;
}) {
  return (
    <AlertDialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && loading) return;
        onOpenChange(next);
      }}
    >
      <AlertDialogPrimitive.Portal>
        <AlertDialogPrimitive.Overlay className="no-print hb-overlay-in fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px]" />
        <AlertDialogPrimitive.Content
          onCloseAutoFocus={onCloseAutoFocus}
          onEscapeKeyDown={(e) => {
            if (loading) e.preventDefault();
          }}
          className={cn(
            'no-print hb-dialog-in fixed left-1/2 top-1/2 z-50 flex max-h-[90dvh] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-dialog)] focus:outline-none',
          )}
        >
          <div
            data-slot="confirm-dialog-header"
            className="shrink-0 space-y-1.5 border-b border-[var(--border-default)] px-5 py-4"
          >
            <AlertDialogPrimitive.Title className="font-display text-base font-semibold text-[var(--ink-primary)]">
              {title}
            </AlertDialogPrimitive.Title>
            {description ? (
              <AlertDialogPrimitive.Description className="text-xs leading-relaxed text-[var(--ink-muted)]">
                {description}
              </AlertDialogPrimitive.Description>
            ) : (
              <AlertDialogPrimitive.Description className="sr-only">{title}</AlertDialogPrimitive.Description>
            )}
          </div>

          {(children || error) && (
            <div
              data-slot="confirm-dialog-body"
              className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-5 py-4 text-xs text-[var(--ink-secondary)]"
            >
              {children}
              {error && (
                <p
                  role="alert"
                  className="rounded-[4px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2 text-xs leading-relaxed text-[var(--verdict-wrong)]"
                >
                  {error}
                </p>
              )}
            </div>
          )}

          <div
            data-slot="confirm-dialog-footer"
            className="flex shrink-0 items-center justify-end gap-2 rounded-b-[8px] border-t border-[var(--border-default)] bg-[var(--bg-subtle)] px-5 py-3"
          >
            <AlertDialogPrimitive.Cancel asChild>
              <Button variant="secondary" className="max-sm:min-h-[44px]" disabled={loading} autoFocus>
                {cancelLabel}
              </Button>
            </AlertDialogPrimitive.Cancel>
            <Button variant={tone} className={cn('max-sm:min-h-[44px]', confirmClassName)} disabled={confirmDisabled || loading} loading={loading} onClick={onConfirm}>
              {confirmLabel}
            </Button>
          </div>
        </AlertDialogPrimitive.Content>
      </AlertDialogPrimitive.Portal>
    </AlertDialogPrimitive.Root>
  );
}
