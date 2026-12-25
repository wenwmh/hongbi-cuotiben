import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import {
  Archive,
  BookMarked,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock3,
  Hash,
  Paperclip,
  Plus,
  Users,
  X,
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
import {
  classifyStudentAssignmentBucket,
  formatDueBadge,
  formatPrimaryDueCountdown,
  formatRecentReturnedHint,
  getStudentAssignmentStateMeta,
  isStudentAssignmentSubmittable,
} from './studentUi';

const CLASS_CODE_RE = /^\d{6}$/;

type FilterTab = 'todo' | 'pending' | 'returned';

function compareOpenUrgency(a: StudentAssignmentListItem, b: StudentAssignmentListItem): number {
  const aDue = a.dueAt ? Date.parse(a.dueAt) : Number.NaN;
  const bDue = b.dueAt ? Date.parse(b.dueAt) : Number.NaN;
  const aValid = Number.isFinite(aDue);
  const bValid = Number.isFinite(bDue);
  if (aValid && bValid && aDue !== bDue) return aDue - bDue;
  if (aValid !== bValid) return aValid ? -1 : 1;
  return Date.parse(b.createdAt) - Date.parse(a.createdAt);
}

function compareReturnedDesc(a: StudentAssignmentListItem, b: StudentAssignmentListItem): number {
  const aRet = a.returnedAt ? Date.parse(a.returnedAt) : 0;
  const bRet = b.returnedAt ? Date.parse(b.returnedAt) : 0;
  if (aRet !== bRet) return bRet - aRet;
  return Date.parse(b.createdAt) - Date.parse(a.createdAt);
}

export function StudentAssignmentsPage() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const reducedMotion = useReducedMotion() ?? false;
  const joinLock = useSubmitLock();

  const [tab, setTab] = useState<FilterTab>('todo');
  const [selectedClassId, setSelectedClassId] = useState<string>('all');
  const [quickJoinOpen, setQuickJoinOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [quickClassCode, setQuickClassCode] = useState('');
  const [quickJoinError, setQuickJoinError] = useState<string | null>(null);

  const { data: me } = useQuery({ queryKey: ['me'], queryFn: api.me, staleTime: 60_000 });

  const assignmentsQuery = useQuery({
    queryKey: ['student', 'assignments', me?.id],
    enabled: Boolean(me),
    queryFn: studentApi.listMyAssignments,
  });

  // #129 常驻无条件查询班级列表，支持多班切换条与就地 6 位码加班
  const classesQuery = useQuery({
    queryKey: ['student', 'classes', me?.id],
    queryFn: studentApi.listMyClasses,
    enabled: Boolean(me),
    staleTime: 60_000,
  });

  const quickJoinMutation = useMutation({
    mutationFn: (code: string) => studentApi.joinClass(code),
    onSuccess: (res) => {
      setQuickClassCode('');
      setQuickJoinError(null);
      setQuickJoinOpen(false);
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

  const classTabs = useMemo(() => {
    const map = new Map<string, string>();
    for (const cls of classes) {
      map.set(cls.id, cls.name);
    }
    for (const item of allItems) {
      if (item.classId && !map.has(item.classId)) {
        map.set(item.classId, item.className || '班级作业');
      }
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [classes, allItems]);

  useEffect(() => {
    if (selectedClassId !== 'all' && !classTabs.some((c) => c.id === selectedClassId)) {
      setSelectedClassId('all');
    }
  }, [selectedClassId, classTabs]);

  const scopedItems = useMemo(
    () =>
      selectedClassId === 'all'
        ? allItems
        : allItems.filter((item) => item.classId === selectedClassId),
    [allItems, selectedClassId],
  );

  const partitioned = useMemo(() => {
    const nowMs = Date.now();
    const nonOverdueOpen: StudentAssignmentListItem[] = [];
    const makeupOpen: StudentAssignmentListItem[] = [];
    const inProgress: StudentAssignmentListItem[] = [];
    const recentFeedback: StudentAssignmentListItem[] = [];
    const archived: StudentAssignmentListItem[] = [];
    const allReturned: StudentAssignmentListItem[] = [];

    for (const item of scopedItems) {
      const bucket = classifyStudentAssignmentBucket(item, nowMs);
      if (item.state === 'returned') {
        allReturned.push(item);
      }
      switch (bucket) {
        case 'due_today':
        case 'open_upcoming':
          nonOverdueOpen.push(item);
          break;
        case 'open_makeup':
          makeupOpen.push(item);
          break;
        case 'in_progress':
          inProgress.push(item);
          break;
        case 'recent_feedback':
          recentFeedback.push(item);
          break;
        case 'archived':
          archived.push(item);
          break;
      }
    }

    nonOverdueOpen.sort(compareOpenUrgency);
    makeupOpen.sort(compareOpenUrgency);
    recentFeedback.sort(compareReturnedDesc);
    allReturned.sort(compareReturnedDesc);

    const primaryTask = nonOverdueOpen[0] ?? null;
    const secondaryOpenTasks = [
      ...nonOverdueOpen.slice(1),
      ...makeupOpen,
    ];
    const actionableTodoCount = nonOverdueOpen.length + makeupOpen.length;

    return {
      nowMs,
      primaryTask,
      secondaryOpenTasks,
      inProgress,
      recentFeedback,
      archived,
      allReturned,
      counts: {
        todo: actionableTodoCount,
        pending: inProgress.length,
        returned: allReturned.length,
      },
    };
  }, [scopedItems]);

  const needsClassesForEmpty = assignmentsQuery.isSuccess && allItems.length === 0;
  const emptyConfirmed = needsClassesForEmpty && classesQuery.isSuccess;
  const isNoClassState = emptyConfirmed && classes.length === 0;
  const showClassBar =
    assignmentsQuery.isSuccess && !isNoClassState && (classTabs.length > 0 || allItems.length > 0);

  const filterTabs: Array<{ value: FilterTab; label: string; count: number }> = [
    { value: 'todo', label: '待交', count: partitioned.counts.todo },
    { value: 'pending', label: '待发还', count: partitioned.counts.pending },
    { value: 'returned', label: '已发还', count: partitioned.counts.returned },
  ];

  const renderAssignmentDirectoryRow = (
    item: StudentAssignmentListItem,
    idx: number,
    options?: {
      recentFeedbackMode?: boolean;
    },
  ) => {
    const stateMeta = getStudentAssignmentStateMeta(item.state);
    const canSubmitNow = isStudentAssignmentSubmittable(item, partitioned.nowMs);
    const dueMeta = formatDueBadge(item.dueAt, item.state, canSubmitNow);
    const isReturned = item.state === 'returned';
    const isTodo = item.state === 'not_submitted';
    const recentHint =
      isReturned && options?.recentFeedbackMode
        ? formatRecentReturnedHint(item.returnedAt, partitioned.nowMs)
        : null;

    return (
      <StaggerItem key={item.id} index={idx}>
        <Link
          to={`/student/assignments/${item.id}`}
          className="group flex min-h-[56px] items-center justify-between gap-3.5 px-4 py-3.5 transition-colors hover:bg-[#F7F9FC] sm:px-6 sm:py-4"
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {recentHint && (
                <span
                  data-slot="recent-feedback-time-tag"
                  className="rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--brand-ink)]"
                >
                  {recentHint}
                </span>
              )}
              <h3 className="font-editorial-serif text-[15.5px] font-semibold leading-snug text-[var(--ink-primary)] transition-colors group-hover:text-[var(--brand-ink)] sm:text-base">
                {item.title}
              </h3>
            </div>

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
                  className="rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-1.5 py-0 text-[11px] font-medium text-[var(--verdict-review)]"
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
                    dueMeta.tone === 'wrong' && 'font-medium text-[var(--verdict-wrong)]',
                    dueMeta.tone === 'review' && 'font-medium text-[var(--verdict-review)]',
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
                <span className="tabular-nums">已交 {item.fileCount} 页</span>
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

          {isReturned ? (
            <div className="shrink-0 text-right">
              <div className="inline-flex items-baseline gap-1 border-b border-[var(--verdict-wrong)]/60 pb-0.5">
                <span className="font-mono-data tabular-nums text-xl font-semibold tracking-tight text-[var(--ink-primary)] sm:text-[22px]">
                  {formatScore(item.totalScore)}
                </span>
                {item.maxScore !== null && (
                  <span className="font-mono-data tabular-nums text-xs text-[var(--ink-muted)]">
                    {' / '}
                    {formatScore(item.maxScore)}
                  </span>
                )}
              </div>
              {options?.recentFeedbackMode && (
                <p className="mt-1 text-[11.5px] font-medium text-[var(--brand-ink)]">
                  查看成绩与订正 →
                </p>
              )}
            </div>
          ) : isTodo && canSubmitNow ? (
            <span className="inline-flex min-h-[44px] shrink-0 items-center gap-1 text-[13px] font-medium text-[var(--brand-ink)] transition-transform duration-150 group-hover:translate-x-0.5">
              <span>去交卷</span>
              <span aria-hidden="true">→</span>
            </span>
          ) : (
            <span className="inline-flex min-h-[44px] shrink-0 items-center gap-1 text-xs text-[var(--ink-muted)] transition-transform duration-150 group-hover:translate-x-0.5">
              <span>{isTodo ? '查看详情' : '查看进度'}</span>
              <span aria-hidden="true">→</span>
            </span>
          )}
        </Link>
      </StaggerItem>
    );
  };

  return (
    <div className="mx-auto w-full max-w-3xl space-y-3.5">
      {/* #129 页首常驻单行横向滚动多班切换条 + 轻量 +班级码 展开条 */}
      {showClassBar && (
        <section aria-label="班级筛选与快速入班" className="space-y-2">
          <div
            data-slot="student-class-filter-bar"
            className="flex max-w-full items-center gap-1.5 overflow-x-auto pb-0.5"
          >
            <button
              type="button"
              aria-pressed={selectedClassId === 'all'}
              onClick={() => setSelectedClassId('all')}
              className={cn(
                'inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-[4px] border px-3 text-xs font-medium transition-colors cursor-pointer',
                selectedClassId === 'all'
                  ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                  : 'border-[var(--border-default)] bg-[#FFFFFF] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
              )}
            >
              <span>全部</span>
              <span
                className={cn(
                  'font-mono-data tabular-nums text-[11px]',
                  selectedClassId === 'all' ? 'text-[var(--brand)]' : 'text-[var(--ink-muted)]',
                )}
              >
                {allItems.length}
              </span>
            </button>

            {classTabs.map((cls) => {
              const active = selectedClassId === cls.id;
              return (
                <button
                  key={cls.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSelectedClassId(cls.id)}
                  className={cn(
                    'inline-flex min-h-[44px] shrink-0 items-center rounded-[4px] border px-3 text-xs font-medium transition-colors cursor-pointer',
                    active
                      ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                      : 'border-[var(--border-default)] bg-[#FFFFFF] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  <span className="max-w-[160px] truncate">{cls.name}</span>
                </button>
              );
            })}

            <button
              type="button"
              aria-expanded={quickJoinOpen}
              onClick={() => {
                setQuickJoinOpen((v) => !v);
                setQuickJoinError(null);
              }}
              className={cn(
                'ml-auto inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-[4px] border px-3 text-xs font-medium transition-colors cursor-pointer',
                quickJoinOpen
                  ? 'border-[#16324F] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                  : 'border-[var(--border-strong)] bg-[#FFFFFF] text-[var(--brand-ink)] hover:border-[#16324F] hover:bg-[#F7F9FC]',
              )}
            >
              {quickJoinOpen ? <X className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
              <span>班级码</span>
            </button>
          </div>

          {quickJoinOpen && (
            <form
              data-slot="inline-class-code-drawer"
              onSubmit={handleQuickJoinSubmit}
              noValidate
              className="rounded-[6px] border border-[var(--border-default)] bg-[#FFFFFF] p-3"
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <label htmlFor="class-bar-quick-join-code" className="sr-only">
                  6 位数字班级码
                </label>
                <div className="relative sm:flex-1">
                  <Hash className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                  <Input
                    id="class-bar-quick-join-code"
                    inputMode="numeric"
                    maxLength={6}
                    disabled={joinLock.locked || quickJoinMutation.isPending}
                    value={quickClassCode}
                    onChange={(e) => {
                      setQuickClassCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                      if (quickJoinError) setQuickJoinError(null);
                    }}
                    placeholder="输入 6 位数字班级码"
                    className="font-mono-data min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[#FFFFFF] pl-9 tracking-[0.18em] max-sm:text-[16px]"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="submit"
                    variant="brand"
                    size="lg"
                    loading={joinLock.locked || quickJoinMutation.isPending}
                    disabled={joinLock.locked || quickJoinMutation.isPending}
                    className="min-h-[44px] flex-1 rounded-[4px] px-4 sm:flex-initial"
                  >
                    加入班级
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="lg"
                    onClick={() => {
                      setQuickJoinOpen(false);
                      setQuickJoinError(null);
                    }}
                    className="min-h-[44px] rounded-[4px] px-3 text-xs"
                  >
                    取消
                  </Button>
                </div>
              </div>
              {quickJoinError && (
                <div className="mt-2">
                  <FormError>{quickJoinError}</FormError>
                </div>
              )}
            </form>
          )}
        </section>
      )}

      {/* 顶部专注书页题头与三态细线切换 */}
      <header className="flex flex-col gap-3 border-b border-[var(--border-default)] pb-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-editorial-serif text-[22px] font-semibold tracking-tight text-[var(--ink-primary)] sm:text-2xl">
            我的作业
          </h1>
          <p className="mt-1 text-xs text-[var(--ink-muted)]">
            聚焦当前可交作业与最新批阅反馈，历史关闭作业自动折叠归档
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
                  'relative inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 px-3 py-2.5 text-[13px] font-medium transition-colors sm:flex-initial cursor-pointer',
                  active
                    ? 'text-[var(--brand-ink)] font-semibold'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                )}
              >
                <span>{t.label}</span>
                <span
                  data-slot={`tab-count-${t.value}`}
                  className={cn(
                    'font-mono-data tabular-nums text-xs',
                    active ? 'text-[#16324F]' : 'text-[var(--ink-muted)]',
                  )}
                >
                  {assignmentsQuery.isSuccess ? t.count : '—'}
                </span>
                {active && (
                  <motion.span
                    layoutId={reducedMotion ? undefined : 'student-assignments-tab-indicator'}
                    transition={reducedMotion ? { duration: 0 } : TRANSITION_SNAPPY}
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-2 -bottom-px h-[2px] bg-[#16324F]"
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
      ) : isNoClassState ? (
        /* 空态 ①：未加入任何班级 -> 内联 6 位班级码进班卡片 */
        <section
          data-slot="assignments-quick-join-sheet"
          className="rounded-[6px] border border-[var(--border-default)] bg-[#FFFFFF] px-5 py-8 shadow-[0_1px_0_rgba(17,22,31,0.02),0_14px_34px_-28px_rgba(17,22,31,0.26)] sm:px-9 sm:py-10"
        >
          <div className="mx-auto max-w-md">
            <p className="text-[11px] font-medium tracking-[0.14em] text-[var(--ink-muted)]">
              入班扉页
            </p>
            <h2 className="mt-1.5 font-editorial-serif text-lg font-semibold text-[var(--ink-primary)]">
              你还没有加入任何班级
            </h2>
            <p className="mt-1.5 text-[14px] leading-relaxed text-[var(--ink-secondary)]">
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
                    className="font-mono-data min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[#FFFFFF] pl-9 tracking-[0.18em] max-sm:text-[16px]"
                  />
                </div>
                <Button
                  type="submit"
                  variant="brand"
                  size="lg"
                  loading={joinLock.locked || quickJoinMutation.isPending}
                  disabled={joinLock.locked || quickJoinMutation.isPending}
                  className="min-h-[44px] shrink-0 rounded-[4px] px-5"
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
                className="inline-flex min-h-[44px] items-center gap-1.5 py-1.5 font-medium transition-colors hover:text-[var(--brand-ink)]"
              >
                <BookMarked className="h-3.5 w-3.5 text-[#16324F]" />
                <span>个人错题本</span>
              </Link>
              <Link
                to="/student/profile"
                className="inline-flex min-h-[44px] items-center gap-1.5 py-1.5 font-medium transition-colors hover:text-[var(--brand-ink)]"
              >
                <Users className="h-3.5 w-3.5 text-[#16324F]" />
                <span>我的班级</span>
              </Link>
            </div>
          </div>
        </section>
      ) : emptyConfirmed && classes.length > 0 && allItems.length === 0 ? (
        /* 空态 ②：已入班但老师尚未发布任何作业（严禁误用“已全部提交”文案） */
        <section
          data-slot="empty-no-published-assignments"
          className="rounded-[6px] border border-[var(--border-default)] bg-[#FFFFFF] px-6 py-12 text-center"
        >
          <p className="font-editorial-serif text-base font-semibold text-[var(--ink-primary)]">
            任课老师暂未发布作业
          </p>
          <p className="mx-auto mt-1.5 max-w-sm text-[13.5px] leading-relaxed text-[var(--ink-muted)]">
            你已加入 {classes.length} 个班级，老师布置新作业后会第一时间显示在这里。
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <Button
              type="button"
              variant="secondary"
              size="md"
              onClick={() => setQuickJoinOpen(true)}
              className="min-h-[44px] rounded-[4px] px-4 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              加入其他学科班级
            </Button>
            <Link
              to="/student/mistakes"
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] border border-[var(--border-default)] bg-[#FFFFFF] px-4 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]"
            >
              <BookMarked className="h-3.5 w-3.5 text-[#16324F]" />
              <span>前往个人错题本</span>
            </Link>
          </div>
        </section>
      ) : assignmentsQuery.isSuccess && (allItems.length > 0 || emptyConfirmed) ? (
        <ContentSoftSwap swapKey={`${tab}:${selectedClassId}`}>
          {scopedItems.length === 0 && selectedClassId !== 'all' ? (
            /* 单班筛选下该班老师尚未发布作业 */
            <section
              data-slot="empty-class-no-assignments"
              className="rounded-[6px] border border-[var(--border-default)] bg-[#FFFFFF] px-6 py-12 text-center"
            >
              <p className="font-editorial-serif text-base font-semibold text-[var(--ink-primary)]">
                该班级老师暂未发布作业
              </p>
              <p className="mx-auto mt-1.5 max-w-sm text-xs leading-relaxed text-[var(--ink-muted)]">
                当前所选班级还没有已发布的作业，可切换回「全部」查看其他学科班级。
              </p>
              <div className="mt-4">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setSelectedClassId('all')}
                  className="min-h-[44px] rounded-[4px] px-4 text-xs"
                >
                  查看全部班级作业
                </Button>
              </div>
            </section>
          ) : tab === 'todo' ? (
            /* ==================== #129 默认四层作业首页 ==================== */
            <div className="space-y-4">
              {/* 第 1 层：首屏单主任务卡（「今天待交 / 最近截止」，唯一普鲁士蓝主 CTA） */}
              {partitioned.primaryTask && (() => {
                const hero = partitioned.primaryTask;
                const dueInfo = formatPrimaryDueCountdown(hero.dueAt, partitioned.nowMs);
                return (
                  <section
                    data-slot="primary-todo-card"
                    className="rounded-[6px] border border-[var(--border-default)] border-t-2 border-t-[#16324F] bg-[#FFFFFF] p-5 shadow-[0_1px_0_rgba(17,22,31,0.02),0_14px_32px_-26px_rgba(17,22,31,0.28)] sm:p-6"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="rounded-[3px] bg-[#16324F] px-2 py-0.5 text-[11px] font-semibold tracking-wide text-white">
                          {dueInfo.eyebrow}
                        </span>
                        <span className="font-medium text-[var(--ink-secondary)]">
                          {hero.className || '班级作业'}
                        </span>
                      </div>
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 text-xs',
                          dueInfo.urgent
                            ? 'font-medium text-[var(--verdict-review)]'
                            : 'text-[var(--ink-muted)]',
                        )}
                      >
                        <Clock3 className="h-3.5 w-3.5 shrink-0" />
                        {dueInfo.deadlineText}
                      </span>
                    </div>

                    <h2 className="mt-2.5 font-editorial-serif text-[19px] font-semibold leading-snug text-[var(--ink-primary)] sm:text-[21px]">
                      {hero.title}
                    </h2>

                    {hero.description && (
                      <p className="mt-1.5 line-clamp-2 text-[14.5px] leading-relaxed text-[var(--ink-secondary)]">
                        {hero.description}
                      </p>
                    )}

                    <div className="mt-4 flex flex-col gap-3 border-t border-[var(--border-default)] pt-3.5 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-muted)]">
                        {hero.attachmentCount > 0 && (
                          <span className="inline-flex items-center gap-1 text-[var(--ink-secondary)]">
                            <Paperclip className="h-3.5 w-3.5 shrink-0" />
                            含 {hero.attachmentCount} 个题目附件
                          </span>
                        )}
                        <span>{hero.allowResubmit ? '批改前支持修改重交' : '提交后锁定待批'}</span>
                      </div>

                      <Link
                        to={`/student/assignments/${hero.id}`}
                        className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[4px] bg-[#16324F] px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#0F253B] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#16324F]/40 sm:shrink-0"
                      >
                        <Camera className="h-4 w-4" />
                        <span>去拍照交卷</span>
                      </Link>
                    </div>
                  </section>
                );
              })()}

              {/* 第 2 层：次级区「可补交 / 其他开放作业」 */}
              {partitioned.secondaryOpenTasks.length > 0 && (
                <section
                  data-slot="secondary-open-assignments"
                  className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[#FFFFFF]"
                >
                  <div className="flex items-center justify-between border-b border-[var(--border-default)] bg-[#F7F9FC] px-4 py-2.5 sm:px-6">
                    <h2 className="text-xs font-semibold tracking-wide text-[var(--ink-secondary)]">
                      可补交 / 其他开放作业
                    </h2>
                    <span className="font-mono-data tabular-nums text-xs text-[var(--ink-muted)]">
                      {partitioned.secondaryOpenTasks.length} 份
                    </span>
                  </div>
                  <div className="divide-y divide-[var(--border-default)]">
                    {partitioned.secondaryOpenTasks.map((item, idx) =>
                      renderAssignmentDirectoryRow(item, idx),
                    )}
                  </div>
                </section>
              )}

              {/* 空态 ③：当前开放作业已全部提交（或仅余已关闭历史作业） */}
              {partitioned.counts.todo === 0 && (
                <section
                  data-slot="empty-all-open-submitted"
                  className="rounded-[6px] border border-[var(--border-default)] bg-[#FFFFFF] px-5 py-8 text-center"
                >
                  <CheckCircle2 className="mx-auto h-6 w-6 text-[var(--verdict-correct)]" />
                  <p className="mt-2 font-editorial-serif text-base font-semibold text-[var(--ink-primary)]">
                    {partitioned.counts.pending + partitioned.counts.returned > 0
                      ? '当前开放作业已全部提交'
                      : '当前暂无可提交的开放作业'}
                  </p>
                  <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-[var(--ink-muted)]">
                    {partitioned.counts.pending + partitioned.counts.returned > 0
                      ? '没有需要补拍或待交的开放作业，可翻阅下方最新批阅反馈或前往错题本巩固。'
                      : '历史已截止关闭的作业已收纳至下方归档区，如需补交请联系任课老师重新开放。'}
                  </p>
                </section>
              )}

              {/* 已交待批紧凑提示条（不污染待交数，一键切入待发还进度） */}
              {partitioned.inProgress.length > 0 && (
                <div className="flex items-center justify-between gap-3 rounded-[6px] border border-[var(--border-default)] bg-[#FFFFFF] px-4 py-2.5 text-xs text-[var(--ink-secondary)] sm:px-6">
                  <span>
                    另有 <strong className="font-mono-data tabular-nums text-[var(--ink-primary)]">{partitioned.inProgress.length}</strong> 份已交作业正在等待老师批阅或发还
                  </span>
                  <button
                    type="button"
                    onClick={() => setTab('pending')}
                    className="inline-flex min-h-[36px] shrink-0 items-center gap-1 font-medium text-[var(--brand-ink)] hover:underline cursor-pointer"
                  >
                    <span>查看批阅进度</span>
                    <span aria-hidden="true">→</span>
                  </button>
                </div>
              )}

              {/* 第 3 层：「近期收到老师反馈」（客观时间提示，绝不伪造未读红点） */}
              {partitioned.recentFeedback.length > 0 && (
                <section
                  data-slot="recent-feedback-section"
                  className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[#FFFFFF]"
                >
                  <div className="flex items-center justify-between border-b border-[var(--border-default)] bg-[#F7F9FC] px-4 py-2.5 sm:px-6">
                    <h2 className="text-xs font-semibold tracking-wide text-[var(--ink-secondary)]">
                      近期收到老师反馈
                    </h2>
                    <span className="font-mono-data tabular-nums text-xs text-[var(--ink-muted)]">
                      {partitioned.recentFeedback.length} 份
                    </span>
                  </div>
                  <div className="divide-y divide-[var(--border-default)]">
                    {partitioned.recentFeedback.map((item, idx) =>
                      renderAssignmentDirectoryRow(item, idx, { recentFeedbackMode: true }),
                    )}
                  </div>
                </section>
              )}

              {/* 第 4 层：底部默认折叠「历史已归档作业（N）」 */}
              {partitioned.archived.length > 0 && (
                <section
                  data-slot="archived-assignments-section"
                  className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[#FFFFFF]"
                >
                  <button
                    type="button"
                    aria-expanded={archiveOpen}
                    aria-controls="student-archived-assignments-panel"
                    onClick={() => setArchiveOpen((v) => !v)}
                    className="flex min-h-[46px] w-full items-center justify-between gap-3 bg-[#F7F9FC] px-4 py-2.5 text-left text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--brand-tint)]/55 hover:text-[var(--ink-primary)] sm:px-6 cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Archive className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                      <span className="tabular-nums">
                        历史已归档作业（{partitioned.archived.length}）
                      </span>
                    </span>
                    <span className="inline-flex items-center gap-1 text-[var(--ink-muted)]">
                      <span>{archiveOpen ? '收起归档' : '展开回看'}</span>
                      {archiveOpen ? (
                        <ChevronUp className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" />
                      )}
                    </span>
                  </button>

                  <div
                    id="student-archived-assignments-panel"
                    data-slot="archived-assignments-panel"
                    hidden={!archiveOpen}
                    className="divide-y divide-[var(--border-default)] border-t border-[var(--border-default)]"
                  >
                    {partitioned.archived.map((item, idx) =>
                      renderAssignmentDirectoryRow(item, idx),
                    )}
                  </div>
                </section>
              )}
            </div>
          ) : tab === 'pending' ? (
            /* ==================== 待发还视图 ==================== */
            <section
              data-slot="assignments-workbook-sheet"
              className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[#FFFFFF]"
            >
              {partitioned.inProgress.length === 0 ? (
                <div className="px-6 py-14 text-center">
                  <p className="font-editorial-serif text-base font-semibold text-[var(--ink-primary)]">
                    暂无等待发还的作业
                  </p>
                  <p className="mx-auto mt-1.5 max-w-sm text-xs leading-relaxed text-[var(--ink-muted)]">
                    交卷后的作业会在此展示老师批阅与核对进度。
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-[var(--border-default)]">
                  {partitioned.inProgress.map((item, idx) =>
                    renderAssignmentDirectoryRow(item, idx),
                  )}
                </div>
              )}
            </section>
          ) : (
            /* ==================== 已发还完整名录视图 ==================== */
            <section
              data-slot="assignments-workbook-sheet"
              className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[#FFFFFF]"
            >
              {partitioned.allReturned.length === 0 ? (
                <div className="px-6 py-14 text-center">
                  <p className="font-editorial-serif text-base font-semibold text-[var(--ink-primary)]">
                    暂无已发还的作业成绩
                  </p>
                  <p className="mx-auto mt-1.5 max-w-sm text-xs leading-relaxed text-[var(--ink-muted)]">
                    老师批改完成并发还后，得分落款与红笔批注会出现在这里。
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-[var(--border-default)]">
                  {partitioned.allReturned.map((item, idx) =>
                    renderAssignmentDirectoryRow(item, idx, { recentFeedbackMode: true }),
                  )}
                </div>
              )}
            </section>
          )}
        </ContentSoftSwap>
      ) : null}

      {needsClassesForEmpty && classesQuery.isPending && !classesQuery.isError && (
        <div role="status" className="text-sm text-[var(--ink-muted)]">
          正在同步班级信息…
        </div>
      )}
      <ListSyncError query={assignmentsQuery} label="作业列表" />
      {needsClassesForEmpty && <ListSyncError query={classesQuery} label="班级信息" />}
    </div>
  );
}
