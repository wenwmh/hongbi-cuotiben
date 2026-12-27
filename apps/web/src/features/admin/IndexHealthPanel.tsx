import { useMutation, useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/primitives';
import { adminApi } from '@/lib/adminApi';

export function IndexHealthPanel() {
  const health = useQuery({
    queryKey: ['admin', 'engines', 'search-index'],
    queryFn: () => adminApi.searchIndex(),
    refetchInterval: (query) => query.state.data?.failed ? 15_000 : false,
  });
  const retry = useMutation({
    mutationFn: () => adminApi.retryIndex(),
    onSuccess: () => health.refetch(),
  });
  const report = health.data;
  return (
    <section aria-label="检索健康" className="space-y-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 text-xs text-[var(--ink-secondary)]">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-medium text-[var(--ink-primary)]">检索健康</h2>
        {report && (
          <>
            <span>基础检索{report.basicAvailable ? '可用' : '暂不可用'}</span>
            <span>语义增强覆盖率 {report.semanticTotal
              ? `${(100 * report.semanticReady / report.semanticTotal).toFixed(1)}%（${report.semanticReady}/${report.semanticTotal}）`
              : '不适用'}</span>
            <span>待补齐 {report.pending}</span>
            <span>失败 {report.failed}</span>
          </>
        )}
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="ghost" disabled={health.isFetching} onClick={() => void health.refetch()}>
            <RefreshCw className="h-3.5 w-3.5" />刷新
          </Button>
          {!!report?.failed && (
            <Button size="sm" variant="secondary" disabled={retry.isPending} onClick={() => retry.mutate()}>
              {retry.isPending ? '提交中…' : '重试失败项'}
            </Button>
          )}
        </div>
      </div>
      {report?.failures.map((group) => (
        <p key={group.reason}>{group.reason} · {group.count} 项 · {group.retryable ? '可直接重试' : '请先检查配置'}</p>
      ))}
      <div role="status">
        {health.isPending && '正在检查检索状态…'}
        {health.isError && '暂时无法获取检索状态，请刷新。'}
        {retry.isError && '重试提交失败，请稍后再试。'}
        {retry.isSuccess && (retry.data.queued ? `已提交 ${retry.data.queued} 项重试` : '暂无新的失败项可提交')}
      </div>
    </section>
  );
}
