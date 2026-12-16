import { useLayoutEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { PoolQuestionView } from '@hongbi/schema';
import { useToast } from '@/app/providers';
import { formatMathSummaryText } from '@/components/MathText';
import { api } from '@/lib/api';
import { useLibraryBatch } from './LibraryBatch';
import { patchPoolLists, refreshReferences } from './libraryCache';
import { useRouteConfirmation } from './useRouteConfirmation';

type Action = 'verify' | 'delete';
type Plan = { action: Action; targets: PoolQuestionView[]; skipped: PoolQuestionView[] };
type Basket = Map<string, PoolQuestionView>;

export function useQuestionManagement(
  items: PoolQuestionView[],
  basket: Basket,
  setBasket: React.Dispatch<React.SetStateAction<Basket>>,
  pageKey: string,
) {
  const client = useQueryClient();
  const { push } = useToast();
  const batch = useLibraryBatch('questions');
  const confirmation = useRouteConfirmation<Plan>();
  const anchor = useRef<string | null>(null);
  const selected = items.filter((q) => basket.has(q.id));

  useLayoutEffect(() => {
    anchor.current = null;
    confirmation.dismiss();
  }, [pageKey, confirmation.dismiss]);

  function select(rows: PoolQuestionView[], checked: boolean) {
    setBasket((prev) => {
      const next = new Map(prev);
      for (const q of rows) {
        if (checked) next.set(q.id, q);
        else next.delete(q.id);
      }
      return next;
    });
  }

  function toggle(id: string, range: boolean) {
    const index = items.findIndex((q) => q.id === id);
    const start = range ? items.findIndex((q) => q.id === anchor.current) : -1;
    const rows = start < 0 ? [items[index]] : items.slice(Math.min(start, index), Math.max(start, index) + 1);
    select(rows, !basket.has(id));
    anchor.current = id;
  }

  function eligible(q: PoolQuestionView, action: Action) {
    return !batch.busy(q.id) && (action === 'verify' ? q.poolStatus === 'candidate' : q.usageCount === 0);
  }

  function prepare(action: Action, button: HTMLButtonElement, rows = selected) {
    const targets = rows.filter((q) => eligible(q, action));
    if (action === 'delete' && !batch.versionsReady(targets)) return;
    if (targets.length) confirmation.open({ action, targets, skipped: rows.filter((q) => !eligible(q, action)) }, button);
  }

  function submit({ action, targets }: Plan) {
    confirmation.dismiss();
    if (!targets.every((target) => items.some((q) =>
      q.id === target.id && q.updatedAt === target.updatedAt && eligible(q, action),
    ))) {
      push('题目状态已变化，请核对后重新选择', 'info');
      return;
    }
    batch.run(action === 'delete' ? '删除题目' : '入库', targets,
      (q) => formatMathSummaryText(q.stemLatex) || '题干待补全',
      async (q) => {
        if (action === 'verify') return api.verifyPoolQuestion(q.id);
        await api.deletePoolQuestion(q.id, q.updatedAt);
        return null;
      },
      (q, updated) => {
        patchPoolLists(client, q.id, updated);
        setBasket((prev) => {
          if (!prev.has(q.id)) return prev;
          const next = new Map(prev);
          if (updated) next.set(q.id, updated);
          else next.delete(q.id);
          return next;
        });
      },
      () => refreshReferences(client),
    );
  }

  return {
    batch, selected, toggle, prepare, plan: confirmation.target,
    togglePage: () => {
      anchor.current = null;
      select(items, selected.length !== items.length);
    },
    clear: () => {
      anchor.current = null;
      setBasket(new Map());
    },
    cancel: confirmation.cancel,
    dismiss: confirmation.dismiss,
    onCloseAutoFocus: confirmation.onCloseAutoFocus,
    confirm: () => confirmation.confirm(submit),
    verify: (q: PoolQuestionView) => submit({ action: 'verify', targets: [q], skipped: [] }),
    verifyCount: selected.filter((q) => eligible(q, 'verify')).length,
    deleteCount: selected.filter((q) => eligible(q, 'delete')).length,
  };
}
