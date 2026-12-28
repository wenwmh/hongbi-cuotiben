import type { GenerationCommand, GenerationCoverage } from '@hongbi/schema';
import { useMutation } from '@tanstack/react-query';
import { Button } from '@/components/ui/primitives';
import { searchApi } from '@/lib/searchApi';

const roles = { none: '尚未建代', active: '当前读取', building: '回填中', previous: '回滚保留' };

export function GenerationPanel({ rows, refresh }: {
  rows: GenerationCoverage[];
  refresh: () => Promise<unknown>;
}) {
  const command = useMutation({
    mutationFn: searchApi.generation,
    onSuccess: async () => { await refresh(); },
  });
  if (!rows.length) return null;
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer">按账号查看覆盖率与切换检索代</summary>
      {rows.map((row) => {
        const { ownerId, corpus, role, generationId, total, ready } = row;
        const canBuild = role === 'none' || (role === 'active' && !rows.some(other =>
          other.ownerId === ownerId && other.corpus === corpus && other.role !== 'active'));
        function action(label: string, name: GenerationCommand['action'], profile?: 'hash' | 'configured') {
          const switchRead = name === 'activate' || name === 'rollback';
          return (
            <Button size="sm" variant="secondary" disabled={command.isPending || (switchRead && ready !== total)}
              onClick={() => command.mutate({ action: name, ownerId, corpus, generationId: name === 'build' ? undefined : (generationId || undefined), profile })}>
              {label}
            </Button>
          );
        }
        return (
          <div key={ownerId + corpus + generationId} className="space-y-1 border-t border-[var(--border-default)] py-2">
            <p className="break-all">{ownerId} · {corpus === 'questions' ? '题库' : '错题'} · {roles[role]} {generationId.slice(0, 8)}</p>
            <p>{row.space.startsWith('lexical_hash') ? '字面增强' : row.space} · 覆盖率 {total
              ? `${(100 * ready / total).toFixed(1)}%（${ready}/${total}）` : '不适用'}
              {generationId && ` · 缺失 ${row.missing} · 失败 ${row.failed} · 待补齐 ${total - ready - row.missing - row.failed}`}
              {row.reason && ' · ' + row.reason}
            </p>
            <div className="flex flex-wrap gap-2">
              {canBuild && action('按当前配置回填新代', 'build', 'configured')}
              {canBuild && action('本地字面增强回填', 'build', 'hash')}
              {generationId && action('对账补齐', 'reconcile')}
              {role === 'building' && action('切换读取', 'activate')}
              {role === 'previous' && action('回滚到此代', 'rollback')}
              {role === 'previous' && action('结束回滚期并清退', 'retire')}
              {role === 'building' && action('取消回填', 'retire')}
            </div>
          </div>
        );
      })}
      {command.error && <p role="alert">{command.error.message}</p>}
    </details>
  );
}
