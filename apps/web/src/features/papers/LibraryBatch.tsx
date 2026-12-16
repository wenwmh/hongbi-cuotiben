import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { Checkbox } from '@/components/ui/controls';
import { ApiError } from '@/lib/api';
import { useToast } from '@/app/providers';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';

type Action = '删除试卷' | '删除题目' | '入库';
type Job = {
  id: string;
  label: string;
  action: Action;
  state: '等待中' | '处理中' | '成功' | '失败';
  error?: string;
};

function pending(job?: Job) {
  return job?.state === '等待中' || job?.state === '处理中';
}

// 按会话和资源共享任务状态。切换列表时组件会卸载，已确认的队列仍需完成。
export function useLibraryBatch(scope: 'papers' | 'questions') {
  const client = useQueryClient();
  const { push } = useToast();
  const epoch = getSessionEpoch();
  const queryKey = ['library-jobs', scope, epoch];
  const { data: jobs = [] } = useQuery<Job[]>({ queryKey, queryFn: skipToken });
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const listKey = scope === 'papers' ? 'papers' : 'pool-questions';

  function versionsReady(rows: { updatedAt: string }[]) {
    if (rows.every((row) => row.updatedAt?.trim())) return true;
    void client.invalidateQueries({ queryKey: [listKey] });
    push('缺少更新时间，正在重新读取列表。请核对最新内容后再次确认删除。', 'info');
    return false;
  }

  function run<T extends { id: string }, R>(
    action: Action,
    targets: T[],
    label: (item: T) => string,
    send: (item: T) => Promise<R>,
    apply: (item: T, result: R) => void,
    reconcile: () => void,
  ) {
    const current = () => epoch === getSessionEpoch();
    const previous = client.getQueryData<Job[]>(queryKey) ?? [];
    const ids = new Set(targets.map((item) => item.id));
    if (!current() || ids.size !== targets.length || previous.some((j) => ids.has(j.id) && pending(j))) return;

    const retained = previous.some(pending) ? previous.filter((j) => !ids.has(j.id)) : [];
    const added: Job[] = targets.map((item) => ({ id: item.id, action, label: label(item), state: '等待中' }));
    client.setQueryData(queryKey, [...retained, ...added]);

    function update(id: string, state: Job['state'], error?: string) {
      client.setQueryData<Job[]>(queryKey, (rows) => rows?.map((j) => j.id === id ? { ...j, state, error } : j));
    }

    const queue = targets.values();
    async function worker() {
      for (const item of queue) {
        if (!current()) return;
        update(item.id, '处理中');
        let result: R;
        try {
          result = await send(item);
        } catch (error) {
          if (!current() || error instanceof StaleSessionError) return;
          let reason = error instanceof Error ? error.message : '操作失败，请重试';
          if (action !== '入库' && error instanceof ApiError && [409, 412].includes(error.status)) {
            reason = error.status === 412
              ? '内容已变更，已停止删除。请核对最新内容并重新确认。'
              : error.message || '删除失败，请核对后重试。';
            void client.invalidateQueries({ queryKey: [listKey] });
            void client.invalidateQueries({ queryKey: scope === 'papers' ? ['paper', item.id] : ['question-references', item.id] });
          }
          update(item.id, '失败', reason);
          continue;
        }
        if (!current()) return;
        apply(item, result);
        update(item.id, '成功');
      }
    }
    void Promise.all(Array.from({ length: Math.min(3, targets.length) }, worker)).then(() => {
      if (current()) reconcile();
    });
  }

  return {
    run, jobs, byId, versionsReady,
    busy: (id: string) => pending(byId.get(id)),
    clear: () => client.setQueryData<Job[]>(queryKey, (rows) => rows?.filter(pending)),
  };
}

export function SelectVisible({ label, count, total, toggle }: {
  label: string;
  count: number;
  total: number;
  toggle: () => void;
}) {
  return (
    <Checkbox aria-label={label} disabled={!total}
      className="data-[state=indeterminate]:bg-[var(--brand)] data-[state=indeterminate]:[&_svg]:hidden data-[state=indeterminate]:after:h-0.5 data-[state=indeterminate]:after:w-2 data-[state=indeterminate]:after:bg-white"
      checked={count > 0 && count < total ? 'indeterminate' : count > 0}
      onCheckedChange={toggle} />
  );
}

export function BatchProgress({ batch }: { batch: ReturnType<typeof useLibraryBatch> }) {
  const { jobs, clear } = batch;
  if (!jobs.length) return null;
  const done = jobs.filter((j) => !pending(j)).length;
  const failed = jobs.filter((j) => j.state === '失败').length;
  const actions = [...new Set(jobs.map((j) => j.action))].join('、');
  return (
    <div className="flex items-start gap-2 text-xs text-[var(--ink-secondary)]">
      <details className="min-w-0 flex-1">
        <summary className="cursor-pointer py-2">
          <span role="status">{actions} · 已完成 {done}/{jobs.length} · 成功 {done - failed} · 失败 {failed}</span>
        </summary>
        <ul className="max-h-44 space-y-1 overflow-y-auto pb-2">
          {jobs.map((job) => (
            <li key={job.id} className="break-all">{job.action} · {job.label} · {job.state} {job.error}</li>
          ))}
        </ul>
      </details>
      {done === jobs.length && <button type="button" className="py-2 underline" onClick={clear}>收起结果</button>}
    </div>
  );
}
