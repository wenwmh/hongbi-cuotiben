import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight, Coins, Cpu, GraduationCap, Layers, Plus, ShieldCheck, UserPlus, Users,
} from 'lucide-react';
import { adminApi } from '@/lib/adminApi';
import { useBrand } from '@/lib/brand';
import { formatUsd } from '@/lib/format';
import { API_PROTOCOL_LABELS } from '@/lib/providerPresets';
import { Badge, Button, Card, EmptyState, Spinner, cn } from '@/components/ui/primitives';

function formatCompactTokens(total: number): string {
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(2)}M`;
  if (total >= 10_000) return `${(total / 1_000).toFixed(1)}K`;
  return total.toLocaleString();
}

const stageNames: Record<string, string> = {
  grade: '批改主审', recheck: '独立复核', extract: '提取制图', student: '学生端', helper: '其他辅助', probe: '引擎测试',
};

function costLabel(cost: number, unpriced?: boolean) {
  if (!unpriced) return formatUsd(cost);
  return cost > 0 ? formatUsd(cost) + '（部分未定价）' : '未定价';
}

export function AdminOverviewPage() {
  const navigate = useNavigate();
  const brand = useBrand();

  const overviewQuery = useQuery({ queryKey: ['admin', 'overview'], queryFn: adminApi.getOverview });

  const enginesQuery = useQuery({ queryKey: ['admin', 'engines'], queryFn: adminApi.listEngines });

  const classesQuery = useQuery({ queryKey: ['admin', 'classes'], queryFn: adminApi.listClasses });

  const overview = overviewQuery.data;
  const engines = enginesQuery.data ?? [];
  const classes = classesQuery.data ?? [];

  const highlightedEngines = [...engines]
    .sort((a, b) => Number(b.shared) - Number(a.shared) || b.createdAt.localeCompare(a.createdAt))
    .slice(0, 5);

  const recentClasses = [...classes]
    .sort(
      (a, b) =>
        b.submittedCount - a.submittedCount ||
        b.assignmentCount - a.assignmentCount ||
        b.createdAt.localeCompare(a.createdAt),
    )
    .slice(0, 5);

  const siteName = overview?.brand.name || brand.name;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3 sm:px-6 lg:px-7 py-4">
        <div>
          <h1 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
            站点总览
          </h1>
          <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink-secondary)]">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--verdict-correct)]" aria-hidden="true" />
              {siteName} · 运行正常
            </span>
            <span aria-hidden="true">·</span>
            <span>管理员统一治理全校账号、共享 AI 引擎与班级运行态势</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={() => navigate('/admin/users?action=create')}>
            <UserPlus className="h-4 w-4" />
            新建账号
          </Button>
          <Button variant="primary" onClick={() => navigate('/admin/engines?action=create')}>
            <Plus className="h-4 w-4" />
            接入 AI 引擎
          </Button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-3 sm:px-6 lg:px-7 py-6">
        <div className="mx-auto w-full max-w-6xl space-y-6">
          {overviewQuery.isLoading ? (
            <Card className="flex items-center justify-center py-12 text-xs text-[var(--ink-muted)]">
              <Spinner className="mr-2" />
              正在汇总全站运行指标…
            </Card>
          ) : overviewQuery.isError ? (
            <Card className="flex flex-col items-center justify-center gap-2.5 p-8 text-center">
              <p className="text-xs text-[var(--verdict-wrong)]">
                加载站点总览失败：{(overviewQuery.error as Error).message}
              </p>
              <Button size="sm" variant="secondary" onClick={() => void overviewQuery.refetch()}>
                重试加载
              </Button>
            </Card>
          ) : overview ? (
            <section
              aria-label="站点关键指标"
              className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
            >
              <Card className="p-5">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--ink-secondary)]">全站账号总数</span>
                  <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand)]">
                    <Users className="h-4 w-4" />
                  </span>
                </div>
                <p className="mt-3 font-mono-data text-3xl font-bold tracking-tight text-[var(--ink-primary)]">
                  {overview.users.total.toLocaleString()}
                </p>
                <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--ink-muted)]">
                  <span>管理员 {overview.users.admins}</span>
                  <span>·</span>
                  <span>教师 {overview.users.teachers}</span>
                  <span>·</span>
                  <span>学生 {overview.users.students}</span>
                </div>
                {overview.users.disabled > 0 && (
                  <p className="mt-1 text-xs text-[var(--verdict-review)]">
                    正常 {overview.users.active} · 已停用 {overview.users.disabled}
                  </p>
                )}
              </Card>

              <Card className="p-5">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--ink-secondary)]">运行中 AI 引擎</span>
                  <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand)]">
                    <Cpu className="h-4 w-4" />
                  </span>
                </div>
                <p className="mt-3 font-mono-data text-3xl font-bold tracking-tight text-[var(--ink-primary)]">
                  {overview.engines.total.toLocaleString()}
                </p>
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs">
                  <Badge tone="brand">全校共享 {overview.engines.shared}</Badge>
                  <Badge tone="neutral">私有 {overview.engines.private}</Badge>
                </div>
              </Card>

              <Card className="p-5">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--ink-secondary)]">全站教学与批改体量</span>
                  <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand)]">
                    <Layers className="h-4 w-4" />
                  </span>
                </div>
                <p className="mt-3 flex items-baseline gap-1.5">
                  <span className="font-mono-data text-3xl font-bold tracking-tight text-[var(--ink-primary)]">
                    {overview.teaching.submissions.toLocaleString()}
                  </span>
                  <span className="text-xs text-[var(--ink-muted)]">份答卷</span>
                </p>
                <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--ink-muted)]">
                  <span>{overview.teaching.classes} 班级</span>
                  <span>·</span>
                  <span>{overview.teaching.assignments} 作业</span>
                  <span>·</span>
                  <span>{overview.teaching.batches} 批次</span>
                  <span>·</span>
                  <span>{overview.teaching.papers} 试卷</span>
                  <span>·</span>
                  <span>{overview.teaching.mistakes} 错题</span>
                </div>
              </Card>

              <Card className="p-5">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--ink-secondary)]">模型用量估算</span>
                  <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand)]">
                    <Coins className="h-4 w-4" />
                  </span>
                </div>
                <p className="mt-3 flex items-baseline gap-1.5">
                  <span
                    className="font-mono-data text-3xl font-bold tracking-tight text-[var(--ink-primary)]"
                    title={`${overview.usage.totalTokens.toLocaleString()} Tokens`}
                  >
                    {formatCompactTokens(overview.usage.totalTokens)}
                  </span>
                  <span className="text-xs text-[var(--ink-muted)]">Tokens</span>
                </p>
                <p className="mt-2.5 font-mono-data text-xs text-[var(--ink-muted)]">
                  估算费用：{costLabel(overview.usage.estimatedCostUsd, overview.usage.hasUnpriced)}
                </p>
              </Card>
            </section>
          ) : null}

          {overview?.usageByStage && (
            <Card className="overflow-x-auto p-5">
              <table className="w-full whitespace-nowrap text-right text-xs tabular-nums">
                <caption className="pb-3 text-left text-sm font-semibold">分阶段模型用量</caption>
                <thead className="text-[var(--ink-muted)]">
                  <tr><th className="text-left">阶段</th><th>总 Token</th><th>缓存命中</th><th>未缓存计费（含输出）</th><th>估算费用</th></tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-default)]">
                  {Object.entries(overview.usageByStage).map(([stage, row]) => (
                    <tr key={stage}>
                      <th scope="row" className="py-2 pr-4 text-left">{stageNames[stage] ?? stage}</th>
                      <td className="px-2">{row.totalTokens.toLocaleString()}</td>
                      <td className="px-2">{row.cachedInputTokens.toLocaleString()}</td>
                      <td className="px-2">{row.uncachedTokens.toLocaleString()}</td>
                      <td>{costLabel(row.estimatedCostUsd, row.hasUnpriced)}
                        {row.unpricedModels?.filter(Boolean).map(model => <span key={model} className="ml-2">{model}</span>)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
          <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
            <Card className="flex flex-col overflow-hidden">
              <div className="flex items-center justify-between gap-3 border-b border-[var(--border-default)] px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <Cpu className="h-4 w-4 text-[var(--brand)]" />
                  <h2 className="font-display text-sm font-semibold text-[var(--ink-primary)]">全校共享 AI 引擎速览</h2>
                </div>
                <Link
                  to="/admin/engines"
                  className="inline-flex items-center gap-1 text-xs font-medium text-[var(--brand)] hover:text-[var(--brand-hover)]"
                >
                  前往治理
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </div>

              <div className="flex-1 p-5">
                {enginesQuery.isLoading ? (
                  <div className="flex items-center justify-center py-10 text-xs text-[var(--ink-muted)]">
                    <Spinner className="mr-2" />
                    正在加载 AI 引擎列表…
                  </div>
                ) : enginesQuery.isError ? (
                  <div className="py-8 text-center text-xs text-[var(--verdict-wrong)] space-y-2">
                    <p>加载 AI 引擎失败：{(enginesQuery.error as Error).message}</p>
                    <Button size="sm" variant="secondary" onClick={() => void enginesQuery.refetch()}>
                      重试
                    </Button>
                  </div>
                ) : highlightedEngines.length === 0 ? (
                  <EmptyState
                    icon={<Cpu className="h-6 w-6 text-[var(--brand)]/75" />}
                    title="尚未接入 AI 引擎"
                    description="接入并开启「全校共享」后，全校教师无需配置密钥即可直接阅卷。"
                    action={
                      <Button size="sm" variant="secondary" onClick={() => navigate('/admin/engines?action=create')}>
                        <Plus className="h-3.5 w-3.5" />
                        接入 AI 引擎
                      </Button>
                    }
                  />
                ) : (
                  <ul className="divide-y divide-[var(--border-default)]">
                    {highlightedEngines.map((eng) => (
                      <li key={eng.id} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="truncate text-sm font-medium text-[var(--ink-primary)]">
                              {eng.name}
                            </p>
                            <Badge tone={eng.shared ? 'brand' : 'neutral'}>
                              {eng.shared ? '全校共享' : '私有'}
                            </Badge>
                          </div>
                          <p className="truncate font-mono-data text-xs text-[var(--ink-muted)]">
                            {eng.model} · {API_PROTOCOL_LABELS[eng.api]}
                          </p>
                        </div>
                        <div className="shrink-0 text-right">
                          <p className="text-xs font-medium text-[var(--ink-secondary)]">
                            {eng.ownerUsername || '未关联账号'}
                          </p>
                          <p className="mt-0.5 inline-flex items-center gap-1 text-xs text-[var(--verdict-correct)]">
                            <ShieldCheck className="h-3 w-3" />
                            密钥已加密
                          </p>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </Card>

            <Card className="flex flex-col overflow-hidden">
              <div className="flex items-center justify-between gap-3 border-b border-[var(--border-default)] px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <GraduationCap className="h-4 w-4 text-[var(--brand)]" />
                  <h2 className="font-display text-sm font-semibold text-[var(--ink-primary)]">最近活跃班级速览</h2>
                </div>
                <Link
                  to="/admin/classes"
                  className="inline-flex items-center gap-1 text-xs font-medium text-[var(--brand)] hover:text-[var(--brand-hover)]"
                >
                  全部班级
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </div>

              <div className="flex-1 p-5">
                {classesQuery.isLoading ? (
                  <div className="flex items-center justify-center py-10 text-xs text-[var(--ink-muted)]">
                    <Spinner className="mr-2" />
                    正在加载班级巡检数据…
                  </div>
                ) : classesQuery.isError ? (
                  <div className="py-8 text-center text-xs text-[var(--verdict-wrong)] space-y-2">
                    <p>加载班级数据失败：{(classesQuery.error as Error).message}</p>
                    <Button size="sm" variant="secondary" onClick={() => void classesQuery.refetch()}>
                      重试
                    </Button>
                  </div>
                ) : recentClasses.length === 0 ? (
                  <EmptyState
                    icon={<GraduationCap className="h-6 w-6 text-[var(--ink-muted)]" />}
                    title="暂无教学班级"
                    description="教师在教师端创建班级并发布作业后，班级活跃度与发还进度会汇总展示在此。"
                  />
                ) : (
                  <ul className="divide-y divide-[var(--border-default)]">
                    {recentClasses.map((cls) => {
                      const ratio =
                        cls.submittedCount > 0
                          ? Math.min(100, Math.round((cls.returnedCount / cls.submittedCount) * 100))
                          : 0;
                      return (
                        <li key={cls.id} className="space-y-2 py-3 first:pt-0 last:pb-0">
                          <div className="flex items-center justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <p className="truncate text-sm font-medium text-[var(--ink-primary)]">
                                  {cls.name}
                                </p>
                                <span className="font-mono-data rounded border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-xs text-[var(--ink-secondary)]">
                                  {cls.code}
                                </span>
                              </div>
                              <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                                授课教师：{cls.ownerUsername || '未关联教师'} · {cls.studentCount} 名学生 · {cls.assignmentCount} 项作业
                              </p>
                            </div>
                            <span className="font-mono-data shrink-0 text-xs font-medium text-[var(--ink-secondary)]">
                              已发还 {cls.returnedCount}/{cls.submittedCount}
                            </span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-sidebar)]">
                            <div
                              className={cn(
                                'h-full rounded-full transition-[width] duration-300',
                                ratio === 100 && cls.submittedCount > 0
                                  ? 'bg-[var(--verdict-correct)]'
                                  : 'bg-[var(--brand)]',
                              )}
                              style={{ width: `${ratio}%` }}
                            />
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </Card>
          </div>
        </div>
      </div>
    </div>
  );
}
