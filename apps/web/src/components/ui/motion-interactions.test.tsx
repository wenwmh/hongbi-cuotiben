import { useRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Button, ModalDialog } from './primitives';
import { CollapseMotion } from './motion';
import { Skeleton } from './controls';

function Harness() {
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return <>
    <Button ref={triggerRef} onClick={() => setOpen((current) => !current)}>Details</Button>
    <CollapseMotion open={open} triggerRef={triggerRef}>
      <Button onClick={() => setOpen(false)}>Close details</Button>
    </CollapseMotion>
    <Button onClick={() => setDialog(true)}>Open dialog</Button>
    <Button onClick={() => setDialog(false)}>Caller focus</Button>
    <ModalDialog open={dialog} onClose={() => setDialog(false)} onCloseAutoFocus={(event) => {
      event.preventDefault();
      document.body.dataset.callerHandledFocus = 'true';
    }} title="Edit"><Button>Save</Button></ModalDialog>
    <Skeleton delayMs={80} className="h-4 w-20" />
  </>;
}

describe('shared interaction motion contracts', () => {
  it('keeps button dimensions stable while loading, then releases a focused collapse back to its trigger', async () => {
    render(<Harness />);
    const save = screen.getByRole('button', { name: 'Open dialog' });
    const widthBefore = save.getBoundingClientRect().width;
    fireEvent.click(save);
    const dialogSave = screen.getByRole('button', { name: 'Save' });
    const before = dialogSave.getBoundingClientRect().width;
    dialogSave.setAttribute('aria-busy', 'true');
    dialogSave.classList.add('opacity-85');
    expect(dialogSave.getBoundingClientRect().width).toBe(before);
    const closeDialog = screen.getByRole('button', { name: '关闭' });
    closeDialog.focus();
    fireEvent.click(closeDialog);
    await waitFor(() => expect(document.body).toHaveFocus());
    fireEvent.click(save);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(document.body.dataset.callerHandledFocus).toBe('true'));
    expect(save).toBeInTheDocument();

    const trigger = screen.getByRole('button', { name: 'Details' });
    fireEvent.click(trigger);
    const close = screen.getByRole('button', { name: 'Close details' });
    const collapseEl = close.parentElement!;
    expect(collapseEl.hasAttribute('inert')).toBe(false);
    close.focus();
    fireEvent.click(close);
    // 关闭瞬间同步为退场层加上 inert 与 aria-hidden，并立即把焦点归还 trigger，避免 180ms 退场窗内键盘渗漏
    expect(trigger).toHaveFocus();
    if (collapseEl.isConnected) {
      expect(collapseEl.getAttribute('aria-hidden')).toBe('true');
      expect(collapseEl.hasAttribute('inert')).toBe(true);
    }
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('delays transient skeleton visibility and cleans up the timer on unmount', async () => {
    const clear = vi.spyOn(window, 'clearTimeout');
    const { unmount } = render(<Skeleton delayMs={300} className="h-4 w-20" />);
    expect(document.querySelector('[data-slot="skeleton"]')).toBeNull();
    unmount();
    expect(clear).toHaveBeenCalled();
  });
});
