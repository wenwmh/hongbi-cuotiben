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
  cancelLabel = '取消',
  tone = 'danger',
  loading = false,
  error,
  onConfirm,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'brand' | 'primary';
  loading?: boolean;
  error?: string | null;
  onConfirm: () => void;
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
        <AlertDialogPrimitive.Overlay className="no-print tiji-overlay-in fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px]" />
        <AlertDialogPrimitive.Content
          className={cn(
            'no-print tiji-dialog-in fixed left-1/2 top-1/2 z-50 flex max-h-[90vh] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col overflow-y-auto rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-dialog)] focus:outline-none',
          )}
        >
          <div className="space-y-1.5 border-b border-[var(--border-default)] px-5 py-4">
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
            <div className="space-y-3 px-5 py-4 text-xs text-[var(--ink-secondary)]">
              {children}
              {error && (
                <p
                  role="alert"
                  className="rounded-md border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2 text-xs text-[var(--verdict-wrong)]"
                >
                  {error}
                </p>
              )}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 rounded-b-xl border-t border-[var(--border-default)] bg-[var(--bg-subtle)] px-5 py-3">
            <AlertDialogPrimitive.Cancel asChild>
              <Button variant="secondary" disabled={loading} autoFocus>
                {cancelLabel}
              </Button>
            </AlertDialogPrimitive.Cancel>
            <Button variant={tone} loading={loading} onClick={onConfirm}>
              {confirmLabel}
            </Button>
          </div>
        </AlertDialogPrimitive.Content>
      </AlertDialogPrimitive.Portal>
    </AlertDialogPrimitive.Root>
  );
}
