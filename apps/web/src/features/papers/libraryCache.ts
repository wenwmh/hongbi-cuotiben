import type { QueryClient } from '@tanstack/react-query';
import type { Paper, PoolQuestionView } from '@hongbi/schema';
import type { ListPoolQuestionsParams, ListPoolQuestionsResponse } from '@/lib/api';

export function refreshReferences(client: QueryClient) {
  for (const key of ['taxonomy', 'pool-questions', 'question-references', 'mistakes', 'class-student-mistakes',
    'submission', 'batch', 'batches', 'assignment', 'assignments']) {
    void client.invalidateQueries({ queryKey: [key] });
  }
}

export function refreshSharedQuestion(client: QueryClient) {
  refreshReferences(client);
  void client.invalidateQueries({ queryKey: ['paper'] });
  void client.invalidateQueries({ queryKey: ['papers'] });
}

export function removePaper(client: QueryClient, id: string) {
  void client.cancelQueries({ queryKey: ['papers'] });
  client.setQueryData<Paper[]>(['papers'], (rows) => rows?.filter((p) => p.id !== id));
  client.setQueriesData<{ id: string }[]>({ queryKey: ['papers', 'summary'] }, (rows) =>
    rows?.filter((p) => p.id !== id),
  );
  client.removeQueries({ queryKey: ['paper', id] });
  refreshReferences(client);
}

export function patchPoolLists(client: QueryClient, id: string, updated: PoolQuestionView | null) {
  // 仅中止可能覆盖该行的后台读取，保留刚切到的新页首屏请求。
  for (const [queryKey, data] of client.getQueriesData<ListPoolQuestionsResponse>({ queryKey: ['pool-questions'] })) {
    if (!data?.items.some((q) => q.id === id)) continue;
    void client.cancelQueries({ queryKey, exact: true });
    const status = (queryKey[1] as ListPoolQuestionsParams | undefined)?.poolStatus;
    const keep = updated && (!status || status === 'all' || updated.poolStatus === status);
    client.setQueryData(queryKey, {
      ...data,
      items: keep ? data.items.map((q) => q.id === id ? updated : q) : data.items.filter((q) => q.id !== id),
      total: keep ? data.total : Math.max(0, data.total - 1),
    });
  }
  if (!updated) client.removeQueries({ queryKey: ['question-references', id] });
}
