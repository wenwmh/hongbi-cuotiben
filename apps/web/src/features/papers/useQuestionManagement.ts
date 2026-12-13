import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import type { PoolQuestionView } from '@hongbi/schema';
import { useToast } from '@/app/providers';
import { api, type ListPoolQuestionsResponse } from '@/lib/api';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useRouteConfirmation } from './useRouteConfirmation';

type Action = 'verify' | 'delete';
type Plan = {
  action: Action;
  targets: PoolQuestionView[];
  skipped: number;
};

const mutationKey = ['pool-questions', 'manage'];

function eligible(question: PoolQuestionView, action: Action) {
  return action === 'verify' ? question.poolStatus === 'candidate' : question.usageCount === 0;
}

async function submitQuestions({ action, targets, epoch }: Plan & { epoch: number }) {
  const succeeded = new Map<string, PoolQuestionView | null>();
  const failures = new Map<string, string>();
  const queue = targets.values();
  async function worker() {
    for (const question of queue) {
      if (getSessionEpoch() !== epoch) throw new StaleSessionError();
      try {
        if (action === 'verify') {
          succeeded.set(question.id, await api.verifyPoolQuestion(question.id));
        } else {
          await api.deletePoolQuestion(question.id);
          succeeded.set(question.id, null);
        }
      } catch (error) {
        if (error instanceof StaleSessionError) throw error;
        failures.set(question.id, (error as Error).message || '操作失败，请重试');
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, targets.length) }, worker));
  return { succeeded, failures, epoch };
}

export function useQuestionManagement(
  items: PoolQuestionView[],
  setBasket: React.Dispatch<React.SetStateAction<Map<string, PoolQuestionView>>>,
  pageKey: string,
) {
  const client = useQueryClient();
  const { push } = useToast();
  const lock = useSubmitLock();
  const busy = useIsMutating({ mutationKey }) > 0 || lock.locked;
  const [active, setActive] = useState(false);
  const [ids, setIds] = useState(new Set<string>());
  const [errors, setErrors] = useState(new Map<string, string>());
  const confirmation = useRouteConfirmation<Plan>();
  const plan = confirmation.target;
  const anchor = useRef<string | null>(null);
  const selected = items.filter((q) => ids.has(q.id));

  function clear() {
    anchor.current = null;
    setIds(new Set());
    setErrors(new Map());
    confirmation.dismiss();
  }

  useLayoutEffect(clear, [pageKey]);

  function exit() {
    clear();
    setActive(false);
  }

  function toggle(id: string, range: boolean) {
    const index = items.findIndex((q) => q.id === id);
    const start = range ? items.findIndex((q) => q.id === anchor.current) : -1;
    const targets = start < 0 ? [items[index]] : items.slice(Math.min(start, index), Math.max(start, index) + 1);
    const next = new Set(ids);
    for (const target of targets) {
      if (ids.has(id)) next.delete(target.id);
      else next.add(target.id);
    }
    anchor.current = id;
    setIds(next);
  }

  function togglePage() {
    anchor.current = null;
    setIds(new Set(selected.length === items.length ? [] : items.map((q) => q.id)));
  }

  function prepare(action: Action, button: HTMLButtonElement, questions = selected) {
    const targets = questions.filter((q) => eligible(q, action));
    if (targets.length) confirmation.open({ action, targets, skipped: questions.length - targets.length }, button);
  }

  const mutation = useMutation({
    mutationKey,
    mutationFn: submitQuestions,
    retry: false,
    onSuccess: async ({ succeeded, failures, epoch }, { action }) => {
      if (epoch !== getSessionEpoch()) return;
      await client.cancelQueries({ queryKey: ['pool-questions'] });
      if (epoch !== getSessionEpoch()) return;
      client.setQueriesData<ListPoolQuestionsResponse>({ queryKey: ['pool-questions'] }, (prev) => {
        if (!prev) return prev;
        const remaining = prev.items.filter((q) => succeeded.get(q.id) !== null);
        return {
          ...prev,
          total: prev.total - (prev.items.length - remaining.length),
          items: remaining.map((q) => succeeded.get(q.id) ?? q),
        };
      });
      setBasket((prev) => {
        const next = new Map(prev);
        for (const [id, question] of succeeded) {
          if (!question) next.delete(id);
          else if (next.has(id)) next.set(id, question);
        }
        return next;
      });
      anchor.current = null;
      confirmation.dismiss();
      setErrors(failures);
      setIds(new Set(failures.keys()));
      const summary = `${action === 'verify' ? '已入库' : '已删除'} ${succeeded.size} 题`;
      if (failures.size) {
        push(`${summary}，${failures.size} 题失败，请查看题目下方的原因`, 'error');
      } else {
        push(summary, 'success');
      }
      await client.invalidateQueries({ queryKey: ['pool-questions'] });
    },
    onSettled: lock.release,
  });

  function submit(request: Plan) {
    if (busy) return;
    // 后台刷新可能改变引用状态，只复核弹窗中已明确列出的题目。
    const valid = request.targets.every((target) =>
      items.some((q) => q.id === target.id && q.updatedAt === target.updatedAt && eligible(q, request.action)),
    );
    if (!valid) {
      confirmation.dismiss();
      push('题目状态已变化，请核对后重新选择', 'info');
      return;
    }
    lock.trigger(() => mutation.mutate({ ...request, epoch: getSessionEpoch() }));
  }

  useEffect(() => {
    if (!active || plan || busy) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) exit();
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [active, plan, busy]);

  return {
    active, busy, errors, plan, ids, toggle, togglePage, selected, exit, prepare,
    enter: () => {
      clear();
      setActive(true);
    },
    cancel: confirmation.cancel,
    dismiss: confirmation.dismiss,
    onCloseAutoFocus: confirmation.onCloseAutoFocus,
    confirm: () => confirmation.confirm(submit),
    verify: (q: PoolQuestionView) => submit({ action: 'verify', targets: [q], skipped: 0 }),
    verifyCount: selected.filter((q) => eligible(q, 'verify')).length,
    deleteCount: selected.filter((q) => eligible(q, 'delete')).length,
  };
}
