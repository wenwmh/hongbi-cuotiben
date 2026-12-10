import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookMarked,
  CalendarClock,
  ChevronRight,
  ClipboardList,
  FileCheck2,
  Hash,
  Paperclip,
  Plus,
  PlusCircle,
  Sparkles,
  Users,
} from 'lucide-react';
import type { StudentAssignmentListItem } from '@hongbi/schema';
import { studentApi } from '@/lib/studentApi';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { formatDateTime, formatScore } from '@/lib/format';
import { Badge, Button, Card, EmptyState, FormError, Input, Spinner, cn } from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useToast } from '@/app/providers';
import { formatDueBadge, getStudentAssignmentStateMeta } from './studentUi';

const CLASS_CODE_RE = /^\d{6}$/;

type FilterTab = 'todo' | 'pending' | 'returned';

function bucketOf(item: StudentAssignmentListItem): FilterTab {
  if (item.state === 'returned') return 'returned';
  if (item.state === 'not_submitted') return 'todo';
  return 'pending';
}

export function StudentAssignmentsPage() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const joinLock = useSubmitLock();
  const [tab, setTab] = useState<FilterTab>('todo');
  const [quickClassCode, setQuickClassCode] = useState('');
  const [quickJoinError, setQuickJoinError] = useState<string | null>(null);

  const assignmentsQuery = useQuery({
    queryKey: ['student', 'assignments'],
    queryFn: studentApi.listMyAssignments,
  });

  const classesQuery = useQuery({
    queryKey: ['student', 'classes'],
    queryFn: studentApi.listMyClasses,
  });

  const quickJoinMutation = useMutation({
    mutationFn: (code: string) => studentApi.joinClass(code),
    onSuccess: (res) => {
      setQuickClassCode('');
      setQuickJoinError(null);
      push(
        res.alreadyMember
          ? `你已经在「${res.class.name}」中了`
          : `已成功加入「${res.class.name}」`,
        res.alreadyMember ? 'info' : 'success',
      );
      void queryClient.invalidateQueries({ queryKey: ['student', 'classes'] });
      void queryClient.invalidateQueries({ queryKey: ['student', 'assignments'] });
    },
    onError: (err) => {
      setQuickJoinError((err as Error).message || '加入班级失败，请核对班级码');
    },
    onSettled: () => {
      joinLock.release();
    },
  });

  const handleQuickJoinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setQuickJoinError(null);
    const cleaned = quickClassCode.replace(/\D/g, '').slice(0, 6);
    if (!CLASS_CODE_RE.test(cleaned)) {
      setQuickJoinError('请输入 6 位数字班级码');
      return;
    }
    joinLock.trigger(() => quickJoinMutation.mutate(cleaned));
  };

  const allItems = assignmentsQuery.data ?? [];
  const classes = classesQuery.data ?? [];

  const counts = useMemo(() => {
    let todo = 0;
    let pending = 0;
    let returned = 0;
    for (const item of allItems) {
      const b = bucketOf(item);
      if (b === 'todo') todo += 1;
      else if (b === 'pending') pending += 1;
      else returned += 1;
    }
    return { todo, pending, returned };
  }, [allItems]);

  const filteredItems = useMemo(
    () => allItems.filter((item) => bucketOf(item) === tab),
    [allItems, tab],
  );

  const isLoading = assignmentsQuery.isLoading || classesQuery.isLoading;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
            我的作业
          </h1>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            按时拍照交卷，老师批改发还后即可查看得分、红笔批注与错题
          </p>
        </div>

        <SegmentedControl<FilterTab>
          aria-label="作业状态筛选"
          fullWidth
          size="md"
          className="md:w-auto"
          value={tab}
          onValueChange={setTab}
          options={[
            {
              value: 'todo',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <span>待完成</span>
                  <span
                    className={cn(
                      'font-mono-data rounded-full px-1.5 py-0.5 text-[10px] leading-none',
                      tab === 'todo'
                        ? 'bg-[var(--brand-tint)] text-[var(--brand)]'
                        : 'bg-black/[0.06] text-[var(--ink-muted)]',
                    )}
                  >
                    {counts.todo}
                  </span>
                </span>
              ),
            },
            {
              value: 'pending',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <span>待发还</span>
                  <span
                    className={cn(
                      'font-mono-data rounded-full px-1.5 py-0.5 text-[10px] leading-none',
                      tab === 'pending'
                        ? 'bg-[var(--verdict-info-tint)] text-[var(--verdict-info)]'
                        : 'bg-black/[0.06] text-[var(--ink-muted)]',
                    )}
                  >
                    {counts.pending}
                  </span>
                </span>
              ),
            },
            {
              value: 'returned',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <span>已发还</span>
                  <span
                    className={cn(
                      'font-mono-data rounded-full px-1.5 py-0.5 text-[10px] leading-none',
                      tab === 'returned'
                        ? 'bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]'
                        : 'bg-black/[0.06] text-[var(--ink-muted)]',
                    )}
                  >
                    {counts.returned}
                  </span>
                </span>
              ),
            },
          ]}
        />
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-16 text-sm text-[var(--ink-secondary)]">
          <Spinner className="mr-2" />
          正在加载作业列表…
        </div>
      ) : assignmentsQuery.isError || classesQuery.isError ? (
        <Card className="p-6 text-center">
          <p className="text-sm text-[var(--verdict-wrong)]">
            加载作业或班级失败：
            {((assignmentsQuery.error ?? classesQuery.error) as Error).message}
          </p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-3"
            onClick={() => {
              void assignmentsQuery.refetch();
              void classesQuery.refetch();
            }}
          >
            重新加载
          </Button>
        </Card>
      ) : classes.length === 0 && allItems.length === 0 ? (
        <Card className="px-5 py-8 sm:px-8 sm:py-10">
          <div className="mx-auto max-w-md text-center">
            <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand)]">
              <PlusCircle className="h-5 w-5" />
            </div>
            <h2 className="mt-4 font-display text-base font-semibold text-[var(--ink-primary)]">
              你还没有加入任何班级
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-muted)]">
              输入老师提供的 6 位数字班级码即可就地加入，支持同时加入多个学科班级。
            </p>

            <form onSubmit={handleQuickJoinSubmit} className="mt-5 space-y-2.5 text-left" noValidate>
              <label htmlFor="assignments-quick-join-code" className="sr-only">
                6 位数字班级码
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <div className="relative flex-1">
                  <Hash className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                  <Input
                    id="assignments-quick-join-code"
                    inputMode="numeric"
                    maxLength={6}
                    disabled={joinLock.locked || quickJoinMutation.isPending}
                    value={quickClassCode}
                    onChange={(e) => {
                      setQuickClassCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                      if (quickJoinError) setQuickJoinError(null);
                    }}
                    placeholder="输入 6 位数字班级码"
                    className="font-mono-data h-10 rounded-[4px] pl-9 text-sm tracking-[0.18em] placeholder:font-sans placeholder:text-sm placeholder:tracking-normal"
                  />
                </div>
                <Button
                  type="submit"
                  variant="brand"
                  size="lg"
                  loading={joinLock.locked || quickJoinMutation.isPending}
                  disabled={joinLock.locked || quickJoinMutation.isPending}
                  className="h-10 shrink-0 rounded-[4px] px-5"
                >
                  <Plus className="h-4 w-4" />
                  加入班级
                </Button>
              </div>
              <FormError>{quickJoinError}</FormError>
            </form>

            <div className="mt-5 flex flex-wrap items-center justify-center gap-3 border-t border-[var(--border-default)] pt-4 text-xs">
              <Link
                to="/student/mistakes"
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--brand)]"
              >
                <BookMarked className="h-3.5 w-3.5" />
                <span>个人错题本</span>
              </Link>
              <Link
                to="/student/profile"
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--brand)]"
              >
                <Users className="h-3.5 w-3.5" />
                <span>我的班级</span>
              </Link>
            </div>
          </div>
        </Card>
      ) : filteredItems.length === 0 ? (
        <EmptyState
          icon={
            tab === 'todo' ? (
              <Sparkles className="h-8 w-8 text-[var(--verdict-correct)]" />
            ) : (
              <ClipboardList className="h-8 w-8 text-[var(--ink-muted)]" />
            )
          }
          title={
            tab === 'todo'
              ? '暂无待完成作业'
              : tab === 'pending'
                ? '暂无等待发还的作业'
                : '暂无已发还的作业成绩'
          }
          description={
            tab === 'todo'
              ? '当前所有开放作业均已提交，你可以去错题本巩固订正。'
              : tab === 'pending'
                ? '提交后的作业会在此展示批改与核对进度。'
                : '老师批改完成并发还后，成绩单与红笔批注会出现在这里。'
          }
          action={
            tab === 'todo' && counts.returned > 0 ? (
              <Button variant="secondary" onClick={() => setTab('returned')}>
                查看已发还作业（{counts.returned}）
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-3">
          {filteredItems.map((item) => {
            const stateMeta = getStudentAssignmentStateMeta(item.state);
            const dueMeta = formatDueBadge(item.dueAt, item.state);
            const isReturned = item.state === 'returned';
            const isTodo = item.state === 'not_submitted';

            return (
              <Link
                key={item.id}
                to={`/student/assignments/${item.id}`}
                className={cn(
                  'group block rounded-[6px] border bg-[var(--bg-surface)] p-4 transition-[border-color,box-shadow,transform] duration-150 hover:shadow-xs active:scale-[0.99] sm:p-5',
                  isTodo
                    ? 'border-[var(--brand-border)] hover:border-[var(--brand)]/70'
                    : 'border-[var(--border-default)] hover:border-[var(--border-strong)]',
                )}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="neutral">{item.className || '班级作业'}</Badge>
                      <Badge tone={stateMeta.tone} pulse={stateMeta.pulse}>
                        {stateMeta.label}
                      </Badge>
                      {item.status === 'closed' && item.state !== 'returned' && (
                        <Badge tone="neutral">已截止</Badge>
                      )}
                    </div>

                    <h2 className="font-display text-[15px] font-semibold leading-snug text-[var(--ink-primary)] group-hover:text-[var(--brand)] sm:text-base">
                      {item.title}
                    </h2>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-muted)]">
                      {dueMeta && (
                        <span
                          className={cn(
                            'inline-flex items-center gap-1',
                            dueMeta.tone === 'wrong' && 'font-medium text-[var(--verdict-wrong)]',
                            dueMeta.tone === 'review' && 'font-medium text-[var(--verdict-review)]',
                          )}
                        >
                          <CalendarClock className="h-3.5 w-3.5 shrink-0" />
                          {dueMeta.label}
                        </span>
                      )}
                      {item.attachmentCount > 0 && (
                        <span className="inline-flex items-center gap-1">
                          <Paperclip className="h-3.5 w-3.5 shrink-0" />
                          {item.attachmentCount} 个附件
                        </span>
                      )}
                      {item.fileCount > 0 && (
                        <span className="inline-flex items-center gap-1">
                          <FileCheck2 className="h-3.5 w-3.5 shrink-0" />
                          已交 {item.fileCount} 页
                        </span>
                      )}
                      {isReturned && item.returnedAt && (
                        <span>发还于 {formatDateTime(item.returnedAt)}</span>
                      )}
                    </div>

                    {isReturned && item.teacherNote && (
                      <p className="line-clamp-1 rounded-lg bg-[var(--bg-subtle)] px-2.5 py-1.5 text-xs text-[var(--ink-secondary)]">
                        老师寄语：{item.teacherNote}
                      </p>
                    )}
                  </div>

                  {isReturned ? (
                    <div className="flex shrink-0 flex-col items-end justify-between self-stretch">
                      <div className="flex flex-col items-center rounded-[4px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-1.5 text-center">
                        <span className="font-mono-data text-lg font-bold leading-tight text-[var(--verdict-wrong)]">
                          {formatScore(item.totalScore)}
                        </span>
                        {item.maxScore !== null && (
                          <span className="font-mono-data text-[10px] text-[var(--verdict-wrong)]/80">
                            / {formatScore(item.maxScore)}
                          </span>
                        )}
                      </div>
                      <ChevronRight className="mt-2 h-4 w-4 text-[var(--ink-muted)] transition-transform group-hover:translate-x-0.5" />
                    </div>
                  ) : isTodo && item.status === 'open' ? (
                    <div className="flex shrink-0 items-center gap-1.5 self-center">
                      <span className="hidden rounded-md bg-[var(--brand-tint)] px-2.5 py-1 text-xs font-medium text-[var(--brand-ink)] sm:inline-flex">
                        去提交
                      </span>
                      <ChevronRight className="h-5 w-5 text-[var(--brand)] transition-transform group-hover:translate-x-0.5" />
                    </div>
                  ) : (
                    <div className="flex shrink-0 items-center self-center text-[var(--ink-muted)]">
                      <ChevronRight className="h-5 w-5 transition-transform group-hover:translate-x-0.5" />
                    </div>
                  )}
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
