import * as React from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { cn } from './utils';

export const Sheet = DialogPrimitive.Root;
export const SheetTrigger = DialogPrimitive.Trigger;
export const SheetClose = DialogPrimitive.Close;

export const SheetContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    widthClass?: string;
    title: string;
    description?: string;
    headerRight?: React.ReactNode;
  }
>(({ className, children, widthClass = 'max-w-3xl', title, description, headerRight, ...props }, ref) => (
  <DialogPrimitive.Portal>
    <DialogPrimitive.Overlay className="no-print tiji-overlay-in fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px]" />
    <DialogPrimitive.Content
      ref={ref}
      className={cn(
        'no-print tiji-sheet-right fixed inset-y-0 right-0 z-50 flex h-full w-full flex-col border-l border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-sheet)] focus:outline-none',
        widthClass,
        className,
      )}
      {...props}
    >
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-default)] px-5 py-3.5">
        <div className="min-w-0">
          <DialogPrimitive.Title className="truncate font-display text-base font-semibold text-[var(--ink-primary)]">
            {title}
          </DialogPrimitive.Title>
          {description ? (
            <DialogPrimitive.Description className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
              {description}
            </DialogPrimitive.Description>
          ) : (
            <DialogPrimitive.Description className="sr-only">{title}</DialogPrimitive.Description>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {headerRight}
          <DialogPrimitive.Close
            aria-label="关闭抽屉"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/40 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </DialogPrimitive.Close>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
    </DialogPrimitive.Content>
  </DialogPrimitive.Portal>
));
SheetContent.displayName = 'SheetContent';
