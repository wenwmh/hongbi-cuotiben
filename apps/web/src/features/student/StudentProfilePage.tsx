import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Eye,
  EyeOff,
  Hash,
  LogOut,
  Plus,
} from 'lucide-react';
import type { StudentClassView } from '@hongbi/schema';
import { api, ApiError, clearUndoTokens } from '@/lib/api';
import { studentApi } from '@/lib/studentApi';
import { announceSessionChange, resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { formatDateTime } from '@/lib/format';
import { Button, FormError, Input, Spinner } from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { StaggerItem } from '@/components/ui/motion';
import { useToast } from '@/app/providers';

const ARCHIVE_LIMIT = 50;
const CLASS_CODE_RE = /^\d{6}$/;

export function StudentProfilePage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const logoutLock = useSubmitLock();
  const joinLock = useSubmitLock();
  const leaveLock = useSubmitLock();
  const pwdLock = useSubmitLock();

  const [classCode, setClassCode] = useState('');
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinFeedback, setJoinFeedback] = useState<string | null>(null);
  const [leavingClass, setLeavingClass] = useState<StudentClassView | null>(null);
  const [leaveError, setLeaveError] = useState<string | null>(null);

  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [pwdError, setPwdError] = useState<string | null>(null);

  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    staleTime: 60_000,
    retry: false,
  });

  const classesQuery = useQuery({
    queryKey: ['student', 'classes', meQuery.data?.id],
    queryFn: studentApi.listMyClasses,
    enabled: Boolean(meQuery.data),
  });

  const archiveQuery = useQuery({
    queryKey: ['student', 'assignments', meQuery.data?.id],
    staleTime: 0,
    queryFn: studentApi.listMyAssignments,
    enabled: Boolean(leavingClass),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const returnedCount = archiveQuery.data?.filter(
    (a) => a.classId === leavingClass?.id && a.state === 'returned' && Boolean(a.returnedAt),
  ).length ?? 0;
  const [batch, setBatch] = useState<{ next: string; saved: number } | null>(null);
  const archiveLabel = returnedCount > ARCHIVE_LIMIT
    ? `打包下载最近 ${ARCHIVE_LIMIT} 份成绩单（ZIP）`
    : '先打包下载全部成绩单（ZIP）';
  const archiveController = useRef<AbortController | null>(null);
  useEffect(() => () => archiveController.current?.abort(), []);
  const archive = useMutation({
    mutationFn: async ({ id, signal }: { id: string; signal: AbortSignal }) => {
      const { next, count } = await studentApi.downloadClassFeedbackArchive(id, { signal, part: batch?.next });
      const saved = (batch?.saved ?? 0) + (count ?? Math.min(returnedCount, ARCHIVE_LIMIT));
      return { next, saved };
    },
    onSuccess: ({ next, saved }, { signal }) => {
      if (!signal.aborted) setBatch(next ? { next, saved } : null);
    },
    onError: (err, { signal }) => {
      if (!signal.aborted && err instanceof ApiError && err.status === 409) setBatch(null);
    },
    onSettled: (_, __, { signal }) => {
      if (archiveController.current?.signal === signal) archiveController.current = null;
    },
  });

  const archiveError = archive.error?.message;
  const needsRetryHint = archiveError && !/重试|重新|下载|管理员/.test(archiveError);

  function cancelArchive() {
    archiveController.current?.abort();
    archiveController.current = null;
    archive.reset();
  }

  function startArchive() {
    if (!leavingClass || archiveController.current) return;
    const controller = new AbortController();
    archiveController.current = controller;
    archive.mutate({ id: leavingClass.id, signal: controller.signal });
  }

  const clearSessionUi = () => {
    clearUndoTokens();
    useWorkbenchStore.getState().resetSessionTransientUi();
  };

  const logoutMutation = useMutation({
    mutationFn: api.logout,
    onSuccess: () => {
      resetQueryClientForSession(queryClient, null, clearSessionUi);
      push('已退出登录', 'info');
      navigate('/login', { replace: true });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 401) {
        resetQueryClientForSession(queryClient, null, clearSessionUi);
        announceSessionChange();
        navigate('/login', { replace: true });
        return;
      }
      push(`退出失败：${(err as Error).message}`, 'error');
    },
    onSettled: () => {
      logoutLock.release();
    },
  });

  const joinMutation = useMutation({
    mutationFn: (code: string) => studentApi.joinClass(code),
    onSuccess: (res) => {
      setClassCode('');
      setJoinError(null);
      if (res.alreadyMember) {
        const msg = `你已经在「${res.class.name}」中了`;
        setJoinFeedback(msg);
        push(msg, 'info');
      } else {
        const msg = `已成功加入「${res.class.name}」`;
        setJoinFeedback(msg);
        push(msg, 'success');
      }
      void queryClient.invalidateQueries({ queryKey: ['student', 'classes'] });
      void queryClient.invalidateQueries({ queryKey: ['student', 'assignments'] });
    },
    onError: (err) => {
      setJoinFeedback(null);
      setJoinError((err as Error).message || '加入班级失败，请核对班级码');
    },
    onSettled: () => {
      joinLock.release();
    },
  });

  const leaveMutation = useMutation({
    mutationFn: (cls: StudentClassView) => studentApi.leaveClass(cls.id),
    onSuccess: (_res, cls) => {
      setLeavingClass(null);
      setLeaveError(null);
      setJoinFeedback(null);
      push(`已退出「${cls.name}」，个人错题本记录已保留`, 'info');
      void queryClient.invalidateQueries({ queryKey: ['student', 'classes'] });
      void queryClient.invalidateQueries({ queryKey: ['student', 'assignments'] });
    },
    onError: (err) => {
      setLeaveError((err as Error).message || '退出班级失败，请稍后重试');
    },
    onSettled: () => {
      leaveLock.release();
    },
  });

  const passwordMutation = useMutation({
    mutationFn: () => api.updatePassword({ oldPassword, newPassword }),
    onSuccess: () => {
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPwdError(null);
      push('登录密码已更新', 'success');
    },
    onError: (err) => {
      setPwdError((err as Error).message || '修改密码失败，请检查当前密码');
    },
    onSettled: () => {
      pwdLock.release();
    },
  });

  const handleJoinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setJoinError(null);
    setJoinFeedback(null);
    const cleaned = classCode.replace(/\D/g, '').slice(0, 6);
    if (!CLASS_CODE_RE.test(cleaned)) {
      setJoinError('请输入 6 位数字班级码');
      return;
    }
    joinLock.trigger(() => joinMutation.mutate(cleaned));
  };

  const handlePasswordSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setPwdError(null);
    if (!oldPassword) {
      setPwdError('请输入当前登录密码');
      return;
    }
    if (newPassword.length < 12) {
      setPwdError('新密码至少需要 12 位字符');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwdError('两次输入的新密码不一致');
      return;
    }
    pwdLock.trigger(() => passwordMutation.mutate());
  };

  const user = meQuery.data;
  const classes = classesQuery.isSuccess ? classesQuery.data : undefined;

  return (
    <div className="mx-auto w-full max-w-2xl space-y-4">
      <header className="border-b border-[var(--border-default)] pb-3">
        <h1 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)] sm:text-[22px]">
          我的班级与账号
        </h1>
        <p className="mt-1 text-xs text-[var(--ink-muted)]">
          可同时加入多个学科班级或随时退出，个人错题本与历次订正记录始终独立保留
        </p>
      </header>

      {/* 单张纯白纸面 + 1px 细线三段组织：账号信息 · 已加入的班级 · 修改登录密码 */}
      <article
        data-slot="profile-workbook-sheet"
        className="divide-y divide-[var(--border-default)] rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-5 py-6 shadow-[var(--shadow-card)] sm:px-8 sm:py-7"
      >
        {/* ==================== 1. 账号信息与退出登录 ==================== */}
        <section className="pb-6">
          <p className="text-[12px] font-medium tracking-[0.14em] text-[var(--ink-muted)]">
            账号信息
          </p>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-baseline gap-2.5">
                <p className="font-mono-data truncate text-base font-semibold text-[var(--ink-primary)]">
                  {user?.displayName || user?.username || '学生用户'}
                </p>
                <span className="rounded-[2px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 py-0 text-[12px] font-medium leading-4 text-[var(--brand-ink)]">
                  学生空间
                </span>
              </div>
              {user?.createdAt && (
                <p className="mt-1 text-xs text-[var(--ink-muted)]">
                  注册于 {formatDateTime(user.createdAt)}
                </p>
              )}
            </div>

            <Button
              variant="secondary"
              size="md"
              loading={logoutLock.locked || logoutMutation.isPending}
              disabled={logoutLock.locked || logoutMutation.isPending}
              onClick={() => logoutLock.trigger(() => logoutMutation.mutate())}
              className="min-h-[40px] rounded-[3px] sm:min-h-[36px]"
            >
              <LogOut className="h-3.5 w-3.5" />
              退出登录
            </Button>
          </div>
        </section>

        {/* ==================== 2. 已加入的班级（6 位班级码进班 + 退班二次确认） ==================== */}
        <section className="py-6">
          <div className="flex items-baseline justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
              已加入的班级
            </h2>
            {classes && (
              <span className="font-mono-data text-xs text-[var(--ink-muted)]">
                共 {classes.length} 个
              </span>
            )}
          </div>

          <div className="mt-3">
            {classesQuery.isPending ? (
              <div role="status" className="flex items-center py-4 text-xs text-[var(--ink-secondary)]">
                <Spinner className="mr-2 h-3.5 w-3.5" />
                正在读取班级名录…
              </div>
            ) : classesQuery.isError ? (
              <div role="status" className="flex flex-wrap items-center justify-between gap-2 py-3 text-xs text-[var(--verdict-wrong)]">
                <span>加载班级失败：{(classesQuery.error as Error).message}</span>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="min-h-[36px]"
                  disabled={classesQuery.isFetching}
                  onClick={() => void classesQuery.refetch()}
                >
                  重新加载
                </Button>
              </div>
            ) : !classes || classes.length === 0 ? (
              <p className="border-y border-[var(--border-default)] py-5 text-xs text-[var(--ink-muted)]">
                尚未加入任何班级，在下方填入任课老师提供的 6 位数字班级码即可加入。
              </p>
            ) : (
              <ul className="divide-y divide-[var(--border-default)] border-y border-[var(--border-default)]">
                {classes.map((cls, idx) => (
                  <li key={cls.id}>
                    <StaggerItem
                      index={idx}
                      className="flex flex-wrap items-center justify-between gap-3 py-3.5"
                    >
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-display text-[14.5px] font-semibold text-[var(--ink-primary)]">
                        {cls.name}
                      </p>
                      <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                        任课老师：{cls.teacherUsername || '老师'} · 入班于{' '}
                        {formatDateTime(cls.joinedAt)}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <span className="font-mono-data text-xs font-medium tracking-[0.14em] text-[var(--ink-secondary)]">
                        #{cls.code}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setLeaveError(null);
                          setBatch(null);
                          archive.reset();
                          setLeavingClass(cls);
                        }}
                        className="inline-flex min-h-[40px] items-center rounded-[3px] px-2.5 py-1.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)] sm:min-h-[30px] cursor-pointer"
                      >
                        退出班级
                      </button>
                    </div>
                    </StaggerItem>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <form onSubmit={handleJoinSubmit} className="mt-4 space-y-2.5" noValidate>
            <label
              htmlFor="student-join-class-code"
              className="block text-xs font-medium text-[var(--ink-secondary)]"
            >
              加入新班级（输入 6 位数字班级码）
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <div className="relative sm:flex-1">
                <Hash className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
                <Input
                  id="student-join-class-code"
                  inputMode="numeric"
                  maxLength={6}
                  disabled={joinLock.locked || joinMutation.isPending}
                  value={classCode}
                  onChange={(e) => {
                    setClassCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                    if (joinError) setJoinError(null);
                    if (joinFeedback) setJoinFeedback(null);
                  }}
                  placeholder="请输入 6 位数字班级码"
                  className="font-mono-data min-h-[44px] rounded-[3px] border-[var(--border-strong)] bg-[var(--bg-surface)] pl-8 tracking-[0.18em] max-sm:text-[16px] sm:h-9 sm:min-h-[36px] sm:text-sm placeholder:font-sans placeholder:tracking-normal max-sm:placeholder:text-[16px] sm:placeholder:text-xs"
                />
              </div>
              <Button
                type="submit"
                variant="brand"
                size="md"
                loading={joinLock.locked || joinMutation.isPending}
                disabled={joinLock.locked || joinMutation.isPending}
                className="min-h-[44px] shrink-0 rounded-[3px] px-4 text-xs font-semibold sm:min-h-[36px]"
              >
                <Plus className="h-3.5 w-3.5" />
                加入班级
              </Button>
            </div>
            {joinFeedback && (
              <p className="text-xs font-medium text-[var(--verdict-correct)]">{joinFeedback}</p>
            )}
            <FormError>{joinError}</FormError>
          </form>
        </section>

        {/* ==================== 3. 修改登录密码 ==================== */}
        <section className="pt-6">
          <div>
            <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
              修改登录密码
            </h2>
            <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
              为保障账号安全，新密码长度不少于 12 位字符
            </p>
          </div>

          <form onSubmit={handlePasswordSubmit} className="mt-4 space-y-3.5" noValidate>
            <div>
              <label
                htmlFor="student-old-password"
                className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
              >
                当前密码
              </label>
              <Input
                id="student-old-password"
                type="password"
                autoComplete="current-password"
                disabled={pwdLock.locked || passwordMutation.isPending}
                value={oldPassword}
                onChange={(e) => {
                  setOldPassword(e.target.value);
                  if (pwdError) setPwdError(null);
                }}
                placeholder="请输入当前登录密码"
                className="min-h-[44px] rounded-[3px] border-[var(--border-strong)] bg-[var(--bg-surface)] max-sm:text-[16px] sm:h-9 sm:min-h-[36px] sm:text-sm"
              />
            </div>

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="student-new-password"
                  className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
                >
                  新密码（至少 12 位）
                </label>
                <div className="relative">
                  <Input
                    id="student-new-password"
                    type={showNewPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    disabled={pwdLock.locked || passwordMutation.isPending}
                    value={newPassword}
                    onChange={(e) => {
                      setNewPassword(e.target.value);
                      if (pwdError) setPwdError(null);
                    }}
                    placeholder="不少于 12 位的新密码"
                    className="min-h-[44px] rounded-[3px] border-[var(--border-strong)] bg-[var(--bg-surface)] pr-10 max-sm:text-[16px] sm:h-9 sm:min-h-[36px] sm:text-sm"
                  />
                  <button
                    type="button"
                    aria-label={showNewPassword ? '隐藏新密码' : '显示新密码'}
                    onClick={() => setShowNewPassword((v) => !v)}
                    className="absolute right-1 top-1/2 inline-flex min-h-[36px] min-w-[36px] -translate-y-1/2 items-center justify-center rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] sm:min-h-[30px] sm:min-w-[30px] cursor-pointer"
                  >
                    {showNewPassword ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              </div>

              <div>
                <label
                  htmlFor="student-confirm-password"
                  className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
                >
                  确认新密码
                </label>
                <Input
                  id="student-confirm-password"
                  type={showNewPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  disabled={pwdLock.locked || passwordMutation.isPending}
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    if (pwdError) setPwdError(null);
                  }}
                  placeholder="再次输入新密码"
                  className="min-h-[44px] rounded-[3px] border-[var(--border-strong)] bg-[var(--bg-surface)] max-sm:text-[16px] sm:h-9 sm:min-h-[36px] sm:text-sm"
                />
              </div>
            </div>

            <FormError>{pwdError}</FormError>

            <Button
              type="submit"
              variant="primary"
              size="md"
              loading={pwdLock.locked || passwordMutation.isPending}
              disabled={pwdLock.locked || passwordMutation.isPending}
              className="min-h-[44px] w-full rounded-[3px] sm:min-h-[38px] sm:w-auto sm:px-5"
            >
              更新登录密码
            </Button>
          </form>
        </section>
      </article>

      <ConfirmDialog
        open={Boolean(leavingClass)}
        onOpenChange={(open) => {
          if (!open) {
            cancelArchive();
            setLeavingClass(null);
            setLeaveError(null);
          }
        }}
        title={leavingClass ? `退出「${leavingClass.name}」？` : '退出班级'}
        description="退出后将无法再查看该班级的历史作业与成绩单，可先下载成绩单，大文件将分批打包。退出后不再接收该班新作业，你已归集到个人错题本的错题与订正记录仍会保留，后续可随时凭班级码重新加入。"
        confirmLabel="确认退出"
        cancelLabel="取消"
        tone="danger"
        confirmClassName="bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] hover:text-[var(--verdict-wrong)]"
        loading={leaveLock.locked || leaveMutation.isPending}
        confirmDisabled={archive.isPending}
        error={leaveError}
        onConfirm={() => {
          if (leavingClass && !archiveController.current && !archive.isPending) leaveLock.trigger(() => leaveMutation.mutate(leavingClass));
        }}
      >
        {archiveQuery.isError && !archive.isPending ? (
          <div role="alert">
            无法获取成绩单数量
            <Button size="sm" onClick={() => void archiveQuery.refetch()}>重新查询</Button>
          </div>
        ) : (archiveQuery.isPending || archiveQuery.isFetching) && !archive.isPending ? (
          <p role="status">正在查询已发还成绩单…</p>
        ) : returnedCount || archive.isPending ? (
          <div className="space-y-3 text-[var(--ink-primary)]">
            <p>该班当前有 {returnedCount} 份已发还成绩单{returnedCount > ARCHIVE_LIMIT && `（最多打包最近 ${ARCHIVE_LIMIT} 份）`}</p>
            <Button
              variant="primary"
              className="min-h-[44px] w-full"
              aria-busy={archive.isPending}
              disabled={archive.isPending || leaveLock.locked || leaveMutation.isPending}
              onClick={startArchive}
            >
              {archive.isPending ? '正在打包下载…' : (batch ? '下载下一批成绩单（ZIP）' : archiveLabel)}
            </Button>
            {archive.isPending && (
              <Button variant="secondary" className="min-h-[44px] w-full" onClick={cancelArchive}>取消下载</Button>
            )}
            {batch && <p role="status">已下载 {batch.saved} 份，还有成绩单待下载</p>}
            {archive.isSuccess && !batch && <p role="status">已下载 {archive.data.saved} 份成绩单压缩包</p>}
            {archiveError && <p role="alert">下载失败：{archiveError}{needsRetryHint && '，请重试'}</p>}
          </div>
        ) : <p>该班目前暂无已发还的历史成绩单</p>}
      </ConfirmDialog>
    </div>
  );
}
