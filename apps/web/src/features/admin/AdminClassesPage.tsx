import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { GraduationCap, Search, X } from 'lucide-react';
import { adminApi } from '@/lib/adminApi';
import { formatDateTime } from '@/lib/format';
import { Badge, Button, Card, EmptyState, Input, Spinner, cn } from '@/components/ui/primitives';

export function AdminClassesPage() {
  const [searchQuery, setSearchQuery] = useState('');

  const classesQuery = useQuery({
    queryKey: ['admin', 'classes'],
    queryFn: adminApi.listClasses,
  });

  const classes = classesQuery.data ?? [];

  const filteredClasses = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return classes;
    return classes.filter(
      (cls) =>
        cls.name.toLowerCase().includes(q) ||
        cls.code.toLowerCase().includes(q) ||
        (cls.ownerUsername ?? '').toLowerCase().includes(q),
    );
  }, [classes, searchQuery]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3 sm:px-6 lg:px-7 py-4">
        <div>
          <h1 className="flex items-center gap-2 font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
            <GraduationCap className="h-5 w-5 text-[var(--brand)]" />
            全站班级巡检
          </h1>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            只读巡检全校教学班级、6 位班级码、学生规模及作业提交与发还进度
          </p>
        </div>
        <Badge tone="brand">共 {classes.length} 个班级</Badge>
      </header>

      <div className="flex-1 overflow-y-auto px-3 sm:px-6 lg:px-7 py-6">
        <div className="mx-auto w-full max-w-6xl space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative w-full max-w-md">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
              <Input
                aria-label="搜索班级"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="按班级名称、6 位班级码或授课教师过滤…"
                className="h-9 pl-9 pr-8 text-xs"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清空班级搜索"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {searchQuery.trim() && (
              <span className="text-xs text-[var(--ink-muted)]">
                匹配 <strong className="font-mono-data text-[var(--ink-primary)]">{filteredClasses.length}</strong> 个班级
              </span>
            )}
          </div>

          <Card className="overflow-hidden">
            {classesQuery.isLoading ? (
              <div className="flex items-center justify-center py-14 text-xs text-[var(--ink-muted)]">
                <Spinner className="mr-2" />
                正在加载全站班级数据…
              </div>
            ) : classesQuery.isError ? (
              <div className="space-y-2 p-8 text-center text-xs text-[var(--verdict-wrong)]">
                <p>加载全站班级失败：{(classesQuery.error as Error).message}</p>
                <Button size="sm" variant="secondary" onClick={() => void classesQuery.refetch()}>
                  重试
                </Button>
              </div>
            ) : classes.length === 0 ? (
              <div className="p-6">
                <EmptyState
                  icon={<GraduationCap className="h-7 w-7 text-[var(--ink-muted)]" />}
                  title="全站暂无教学班级"
                  description="教师在教师工作台创建班级后，这里将实时呈现各班学生人数与作业发还进度。"
                />
              </div>
            ) : filteredClasses.length === 0 ? (
              <div className="p-6">
                <EmptyState
                  icon={<Search className="h-6 w-6 text-[var(--ink-muted)]" />}
                  title="未找到匹配的班级"
                  description="请核对班级名称、6 位班级码或授课教师用户名。"
                  action={
                    <Button size="sm" variant="secondary" onClick={() => setSearchQuery('')}>
                      清空过滤
                    </Button>
                  }
                />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[11px] text-[var(--ink-secondary)]">
                    <tr>
                      <th className="px-5 py-3 font-medium">班级名称</th>
                      <th className="px-5 py-3 font-medium">班级码</th>
                      <th className="px-5 py-3 font-medium">授课教师</th>
                      <th className="px-5 py-3 text-right font-medium">学生人数</th>
                      <th className="px-5 py-3 text-right font-medium">作业总数</th>
                      <th className="px-5 py-3 text-right font-medium">累计提交</th>
                      <th className="px-5 py-3 font-medium">已发还进度</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-default)]">
                    {filteredClasses.map((cls) => {
                      const ratio =
                        cls.submittedCount > 0
                          ? Math.min(100, Math.round((cls.returnedCount / cls.submittedCount) * 100))
                          : 0;
                      return (
                        <tr key={cls.id} className="hover:bg-[var(--bg-subtle)]/50 transition-colors">
                          <td className="px-5 py-3.5">
                            <p className="font-medium text-[var(--ink-primary)]">{cls.name}</p>
                            <p className="mt-0.5 font-mono-data text-[10px] text-[var(--ink-muted)]">
                              创建于 {formatDateTime(cls.createdAt)}
                            </p>
                          </td>
                          <td className="px-5 py-3.5">
                            <span className="font-mono-data inline-flex items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-xs font-semibold tracking-wider text-[var(--ink-primary)]">
                              {cls.code}
                            </span>
                          </td>
                          <td className="px-5 py-3.5 text-[var(--ink-secondary)]">
                            {cls.ownerUsername || '未关联教师'}
                          </td>
                          <td className="px-5 py-3.5 text-right font-mono-data font-medium text-[var(--ink-primary)]">
                            {cls.studentCount}
                          </td>
                          <td className="px-5 py-3.5 text-right font-mono-data text-[var(--ink-secondary)]">
                            {cls.assignmentCount}
                          </td>
                          <td className="px-5 py-3.5 text-right font-mono-data text-[var(--ink-secondary)]">
                            {cls.submittedCount}
                          </td>
                          <td className="px-5 py-3.5">
                            <div className="min-w-[140px] space-y-1">
                              <div className="flex items-center justify-between gap-2 font-mono-data text-[11px]">
                                <span className="text-[var(--ink-secondary)]">
                                  {cls.returnedCount} / {cls.submittedCount}
                                </span>
                                <span
                                  className={cn(
                                    'font-medium',
                                    ratio === 100 && cls.submittedCount > 0
                                      ? 'text-[var(--verdict-correct)]'
                                      : 'text-[var(--brand)]',
                                  )}
                                >
                                  {ratio}%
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
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
