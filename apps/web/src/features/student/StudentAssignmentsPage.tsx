import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import {
  BookMarked,
  Hash,
  Paperclip,
  Plus,
  Users,
} from 'lucide-react';
import type { StudentAssignmentListItem } from '@hongbi/schema';
import { ListSyncError } from '@/components/ListSyncError';
import { api } from '@/lib/api';
import { studentApi } from '@/lib/studentApi';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { formatDateTime, formatScore } from '@/lib/format';
import { Button, FormError, Input, Spinner, cn } from '@/components/ui/primitives';
import { ContentSoftSwap, StaggerItem, TRANSITION_SNAPPY } from '@/components/ui/motion';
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
  const reducedMotion = useReducedMotion() ?? false;
  const joinLock = useSubmitLock();
  const [tab, setTab] = useState<FilterTab>('todo');
  const [quickClassCode, setQuickClassCode] = useState('');
  const [quickJoinError, setQuickJoinError] = useState<string | null>(null);

  const { data: me } = useQuery({ queryKey: ['me'], queryFn: api.me, staleTime: 60_000 });
  const assignmentsQuery = useQuery({
    queryKey: ['student', 'assignments', me?.id],
    enabled: Boolean(me),
    queryFn: studentApi.listMyAssignments,
  });

  const classesQuery = useQuery({
    queryKey: ['student', 'classes', me?.id],
    queryFn: studentApi.listMyClasses,
    enabled: Boolean(me) && assignmentsQuery.isSuccess && assignmentsQuery.data.length === 0,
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

  const needsClasses = assignmentsQuery.isSuccess && allItems.length === 0;
  const emptyConfirmed = needsClasses && classesQuery.isSuccess;
  const hasResults = filteredItems.length > 0 || (assignmentsQuery.isSuccess && allItems.length > 0);

  const filterTabs: Array<{ value: FilterTab; label: string; count: number }> = [
    { value: 'todo', label: '待完成', count: counts.todo },
    { value: 'pending', label: '待发还', count: counts.pending },
    { value: 'returned', label: '已发还', count: counts.returned },
  ];

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4">
      {/* 顶部专注书页题头与三态细线切换 */}
      <header className="flex flex-col gap-3 border-b border-[var(--border-default)] pb-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-editorial-serif text-xl font-semibold tracking-tight text-[var(--ink-primary)] sm:text-[22px]">
            我的作业
          </h1>
          <p className="mt-1 text-xs text-[var(--ink-muted)]">
            按时拍照交卷，老师批阅发还后即可翻看红笔成绩单与逐题点破
          </p>
        </div>

        <div
          role="group"
          aria-label="作业状态筛选"
          className="-mb-3 flex items-center gap-1 sm:gap-2"
        >
          {filterTabs.map((t) => {
            const active = tab === t.value;
            return (
              <button
                key={t.value}
                type="button"
                aria-pressed={active}
                onClick={() => setTab(t.value)}
                className={cn(
                  'relative inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 px-3 py-2.5 text-[13px] font-medium transition-colors sm:min-h-[40px] sm:flex-initial cursor-pointer',
                  active
                    ? 'text-[var(--brand-ink)] font-semibold'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                )}
              >
                <span>{t.label}</span>
                <span
                  className={cn(
                    'font-mono-data text-xs',
                    active
                      ? t.value === 'returned'
                        ? 'text-[var(--verdict-wrong)]'
                        : 'text-[var(--brand)]'
                      : 'text-[var(--ink-muted)]',
                  )}
                >
                  {assignmentsQuery.isSuccess ? t.count : '—'}
                </span>
                {active && (
                  <motion.span
                    layoutId={reducedMotion ? undefined : 'student-assignments-tab-indicator'}
                    transition={reducedMotion ? { duration: 0 } : TRANSITION_SNAPPY}
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-2 -bottom-px h-[2px] bg-[var(--brand)]"
                  />
                )}
              </button>
            );
          })}
        </div>
      </header>

      {assignmentsQuery.isPending ? (
        <div role="status" className="flex items-center justify-center py-16 text-sm text-[var(--ink-secondary)]">
          <Spinner className="mr-2" />
          正在加载作业列表…
        </div>
      ) : emptyConfirmed && classes.length === 0 ? (
        /* 无班级且无作业：内联 6 位班级码进班扉页 */
        <section
          data-slot="assignments-quick-join-sheet"
          className="rounded-[3px] border border-[var(--border-default)] bg-[#FFFFFF] px-5 py-8 shadow-[0_1px_0_rgba(17,22,31,0.02),0_14px_34px_-28px_rgba(17,22,31,0.32)] sm:px-9 sm:py-10"
        >
          <div className="mx-auto max-w-md">
            <p className="text-[11px] font-medium tracking-[0.14em] text-[var(--ink-muted)]">
              入班扉页
            </p>
            <h2 className="mt-1.5 font-editorial-serif text-lg font-semibold text-[var(--ink-primary)]">
              你还没有加入任何班级
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-secondary)]">
              输入任课老师提供的 6 位数字班级码即可就地加入，支持同时加入多个学科班级。
            </p>

            <form onSubmit={handleQuickJoinSubmit} className="mt-5 space-y-2.5" noValidate>
              <label htmlFor="assignments-quick-join-code" className="sr-only">
                6 位数字班级码
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <div className="relative sm:flex-1">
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
                    className="font-mono-data min-h-[44px] rounded-[3px] border-[var(--border-strong)] bg-[#FFFFFF] pl-9 tracking-[0.18em] max-sm:text-[16px] sm:h-10 sm:min-h-[40px] sm:text-sm placeholder:font-sans placeholder:tracking-normal max-sm:placeholder:text-[16px] sm:placeholder:text-sm"
                  />
                </div>
                <Button
                  type="submit"
                  variant="brand"
                  size="lg"
                  loading={joinLock.locked || quickJoinMutation.isPending}
                  disabled={joinLock.locked || quickJoinMutation.isPending}
                  className="min-h-[44px] shrink-0 rounded-[3px] px-5 sm:min-h-[40px]"
                >
                  <Plus className="h-4 w-4" />
                  加入班级
                </Button>
              </div>
              <FormError>{quickJoinError}</FormError>
            </form>

            <div className="mt-6 flex flex-wrap items-center gap-4 border-t border-[var(--border-default)] pt-4 text-xs text-[var(--ink-secondary)]">
              <Link
                to="/student/mistakes"
                className="inline-flex min-h-[36px] items-center gap-1.5 py-1.5 font-medium transition-colors hover:text-[var(--brand-ink)]"
              >
                <BookMarked className="h-3.5 w-3.5 text-[var(--brand)]" />
                <span>个人错题本</span>
              </Link>
              <Link
                to="/student/profile"
                className="inline-flex min-h-[36px] items-center gap-1.5 py-1.5 font-medium transition-colors hover:text-[var(--brand-ink)]"
              >
                <Users className="h-3.5 w-3.5 text-[var(--brand)]" />
                <span>我的班级</span>
              </Link>
            </div>
          </div>
        </section>
      ) : hasResults || emptyConfirmed ? (
        /* 纯白单张作业册纸面 + 1px 细分割线目录行 */
        <section
          data-slot="assignments-workbook-sheet"
          className="rounded-[3px] border border-[var(--border-default)] bg-[#FFFFFF] shadow-[0_1px_0_rgba(17,22,31,0.02),0_14px_34px_-28px_rgba(17,22,31,0.32)]"
        >
          <ContentSoftSwap swapKey={tab}>
          {filteredItems.length === 0 ? (
            <div className="px-6 py-14 text-center">
              <p className="font-editorial-serif text-base font-semibold text-[var(--ink-primary)]">
                {tab === 'todo'
                  ? '暂无待完成作业'
                  : tab === 'pending'
                    ? '暂无等待发还的作业'
                    : '暂无已发还的作业成绩'}
              </p>
              <p className="mx-auto mt-1.5 max-w-sm text-xs leading-relaxed text-[var(--ink-muted)]">
                {tab === 'todo'
                  ? '当前所有开放作业均已提交，你可以前往错题本复盘订正。'
                  : tab === 'pending'
                    ? '交卷后的作业会在此展示老师批阅与核对进度。'
                    : '老师批改完成并发还后，得分落款与红笔批注会出现在这里。'}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
                {tab === 'todo' && counts.returned > 0 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setTab('returned')}
                    className="min-h-[38px] rounded-[3px] px-3"
                  >
                    查看已发还作业（{counts.returned}）
                  </Button>
                )}
                {allItems.length === 0 && (
                  <Link
                    to="/student/profile"
                    className="inline-flex min-h-[36px] items-center py-1.5 text-xs font-medium text-[var(--brand-ink)] hover:underline"
                  >
                    输入班级码加入新班级 →
                  </Link>
                )}
              </div>
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-default)]">
              {filteredItems.map((item, idx) => {
                const stateMeta = getStudentAssignmentStateMeta(item.state);
                const isPastDue = Boolean(item.dueAt && Date.parse(item.dueAt) < Date.now());
                const canSubmitNow = item.status === 'open' && !(item.allowLate === false && isPastDue);
                const dueMeta = formatDueBadge(item.dueAt, item.state, canSubmitNow);
                const isReturned = item.state === 'returned';
                const isTodo = item.state === 'not_submitted';

                return (
                  <StaggerItem key={item.id} index={idx}>
                  <Link
                    to={`/student/assignments/${item.id}`}
                    className="group flex items-center justify-between gap-4 px-5 py-4 transition-colors hover:bg-[var(--bg-subtle)]/80 sm:px-7 sm:py-5"
                  >
                    <div className="min-w-0 flex-1">
                      <h2 className="font-editorial-serif text-[15.5px] font-semibold leading-snug text-[var(--ink-primary)] transition-colors group-hover:text-[var(--brand-ink)] sm:text-base">
                        {item.title}
                      </h2>

                      {/* 元信息采用干净间距排布，消除手机端折行时行尾残留悬空孤点 · */}
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-muted)]">
                        <span className="font-medium text-[var(--ink-secondary)]">
                          {item.className || '班级作业'}
                        </span>

                        {!isTodo && !isReturned && (
                          <span className="text-[var(--brand-ink)]">{stateMeta.label}</span>
                        )}

                        {item.isLate && (
                          <span
                            data-slot="late-submission-badge"
                            className="rounded-[2px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-1.5 py-0 text-[11px] font-medium text-[var(--verdict-review)]"
                          >
                            迟交
                          </span>
                        )}

                        {(item.status === 'closed' || (isTodo && !canSubmitNow)) && !isReturned && (
                          <span>已截止</span>
                        )}

                        {dueMeta && !isReturned && (
                          <span
                            className={cn(
                              dueMeta.tone === 'wrong' &&
                                'font-medium text-[var(--verdict-wrong)]',
                              dueMeta.tone === 'review' &&
                                'font-medium text-[var(--verdict-review)]',
                            )}
                          >
                            {dueMeta.label}
                          </span>
                        )}

                        {item.attachmentCount > 0 && (
                          <span className="inline-flex items-center gap-1">
                            <Paperclip className="h-3 w-3 shrink-0" />
                            {item.attachmentCount} 个附件
                          </span>
                        )}

                        {item.fileCount > 0 && !isReturned && (
                          <span>已交 {item.fileCount} 页</span>
                        )}

                        {isReturned && item.returnedAt && (
                          <span>发还于 {formatDateTime(item.returnedAt)}</span>
                        )}
                      </div>

                      {isReturned && item.teacherNote && (
                        <p className="mt-2 line-clamp-1 border-l-2 border-[var(--border-strong)] pl-2.5 text-xs text-[var(--ink-secondary)]">
                          老师寄语：{item.teacherNote}
                        </p>
                      )}
                    </div>

                    {/* 右侧动作或朱砂落款分数 */}
                    {isReturned ? (
                      <div className="shrink-0 text-right">
                        <div className="inline-flex items-baseline gap-1 border-b border-[var(--verdict-wrong)]/65 pb-0.5">
                          <span className="font-mono-data text-xl font-semibold tracking-tight text-[var(--verdict-wrong)] sm:text-[22px]">
                            {formatScore(item.totalScore)}
                          </span>
                          {item.maxScore !== null && (
                            <span className="font-mono-data text-xs text-[var(--ink-muted)]">
                              {' / '}
                              {formatScore(item.maxScore)}
                            </span>
                          )}
                        </div>
                      </div>
                    ) : isTodo && canSubmitNow ? (
                      <span className="inline-flex shrink-0 items-center gap-1 text-[13px] font-medium text-[var(--brand-ink)] transition-transform duration-150 group-hover:translate-x-0.5">
                        <span>去交卷</span>
                        <span aria-hidden="true">→</span>
                      </span>
                    ) : (
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs text-[var(--ink-muted)] transition-transform duration-150 group-hover:translate-x-0.5">
                        <span>{isTodo ? '查看详情' : '查看进度'}</span>
                        <span aria-hidden="true">→</span>
                      </span>
                    )}
                  </Link>
                  </StaggerItem>
                );
              })}
            </div>
          )}
          </ContentSoftSwap>
        </section>
      ) : null}

      {needsClasses && classesQuery.isPending && !classesQuery.isError && (
        <div role="status" className="text-sm text-[var(--ink-muted)]">正在同步班级信息…</div>
      )}
      <ListSyncError query={assignmentsQuery} label="作业列表" />
      {needsClasses && <ListSyncError query={classesQuery} label="班级信息" />}
    </div>
  );
}
