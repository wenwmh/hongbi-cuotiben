import { useLayoutEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { PoolQuestionView } from '@hongbi/schema';
import { useToast } from '@/app/providers';
import { api } from '@/lib/api';
import { questionDeleteApi } from '@/lib/questionDeleteApi';
import { useLibraryBatch } from './LibraryBatch';
import { patchPoolLists, refreshReferences, refreshSharedQuestion } from './libraryCache';
import { cleanQuestionPreviewText, type DeleteConfirmSelection } from './QuestionDeleteDialog';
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
    if (index < 0) return;
    const start = range ? items.findIndex((q) => q.id === anchor.current) : -1;
    const rows = start < 0 ? [items[index]] : items.slice(Math.min(start, index), Math.max(start, index) + 1);
    select(rows, !basket.has(id));
    anchor.current = id;
  }

  function eligible(q: PoolQuestionView, action: Action) {
    if (batch.busy(q.id)) return false;
    return action === 'verify' ? q.poolStatus === 'candidate' : true;
  }

  function prepare(action: Action, button: HTMLButtonElement | null, rows = selected) {
    const targets = rows.filter((q) => eligible(q, action));
    if (action === 'delete' && !batch.versionsReady(targets)) return;
    if (targets.length) confirmation.open({ action, targets, skipped: rows.filter((q) => !eligible(q, action)) }, button);
  }

  function submitVerify({ targets }: Plan) {
    confirmation.dismiss();
    if (!targets.every((target) => items.some((q) =>
      q.id === target.id && q.updatedAt === target.updatedAt && eligible(q, 'verify'),
    ))) {
      push('题目状态已变化，请核对后重新选择', 'info');
      return;
    }
    batch.run(
      '入库',
      targets,
      (q) => cleanQuestionPreviewText(q.stemLatex, 32),
      (q) => api.verifyPoolQuestion(q.id),
      (q, updated) => {
        patchPoolLists(client, q.id, updated);
        setBasket((prev) => {
          if (!prev.has(q.id)) return prev;
          const next = new Map(prev);
          next.set(q.id, updated);
          return next;
        });
      },
      () => refreshReferences(client),
    );
  }

  function submitDelete(selection: DeleteConfirmSelection) {
    confirmation.dismiss();
    const { targets, detachIds } = selection;
    if (targets.length === 0) return;
    if (!targets.every((target) => items.some((q) =>
      q.id === target.id && q.updatedAt === target.updatedAt && !batch.busy(q.id),
    ))) {
      push('题目状态已变化，请核对后重新选择', 'info');
      return;
    }
    const detachedAny = detachIds.size > 0;
    batch.run(
      '删除题目',
      targets,
      (q) => cleanQuestionPreviewText(q.stemLatex, 32),
      async (q) => {
        await questionDeleteApi.deletePoolQuestion(q.id, q.updatedAt, detachIds.has(q.id));
        return null;
      },
      (q) => {
        patchPoolLists(client, q.id, null);
        setBasket((prev) => {
          if (!prev.has(q.id)) return prev;
          const next = new Map(prev);
          next.delete(q.id);
          return next;
        });
      },
      () => (detachedAny ? refreshSharedQuestion(client) : refreshReferences(client)),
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
    confirmVerify: () => confirmation.confirm(submitVerify),
    confirmDelete: (selection: DeleteConfirmSelection) =>
      confirmation.confirm(() => submitDelete(selection)),
    verify: (q: PoolQuestionView) => submitVerify({ action: 'verify', targets: [q], skipped: [] }),
    verifyCount: selected.filter((q) => eligible(q, 'verify')).length,
    deleteCount: selected.filter((q) => eligible(q, 'delete')).length,
  };
}
