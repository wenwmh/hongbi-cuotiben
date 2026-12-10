import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Eye,
  EyeOff,
  Hash,
  KeyRound,
  LogOut,
  Plus,
  Users,
} from 'lucide-react';
import type { StudentClassView } from '@hongbi/schema';
import { api, ApiError, clearUndoTokens } from '@/lib/api';
import { studentApi } from '@/lib/studentApi';
import { announceSessionChange, resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { formatDateTime } from '@/lib/format';
import { Badge, Button, Card, FormError, Input, Spinner } from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { useToast } from '@/app/providers';

const CLASS_CODE_RE = /^\d{6}$/;

export function StudentProfilePage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const joinLock = useSubmitLock();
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
    queryKey: ['student', 'classes'],
    queryFn: studentApi.listMyClasses,
  });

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
  const classes = classesQuery.data ?? [];

  return (
    <div className="space-y-4">
      <div>
        <h1 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
          我的班级与账号
        </h1>
        <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
          可同时加入多个学科班级或随时退出，个人错题本与订正记录始终独立保留
        </p>
      </div>

      {/* 个人信息卡（去大圆角图标底盒，清爽文字排版） */}
      <Card className="p-4 sm:px-5 sm:py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <p className="truncate font-display text-base font-semibold text-[var(--ink-primary)]">
                {user?.username || '学生用户'}
              </p>
              <Badge tone="brand">学生</Badge>
            </div>
            {user?.createdAt && (
              <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                注册于 {formatDateTime(user.createdAt)}
              </p>
            )}
          </div>

          <Button
            variant="secondary"
            size="md"
            loading={logoutMutation.isPending}
            onClick={() => logoutMutation.mutate()}
            className="h-9 rounded-[4px]"
          >
            <LogOut className="h-4 w-4" />
            退出登录
          </Button>
        </div>
      </Card>

      {/* 我的班级 + 6 位班级码进班卡（1px 细分割线展平，彻底消除卡片套卡片） */}
      <Card className="overflow-hidden">
        <div className="flex items-center justify-between border-b border-[var(--border-default)] px-4 py-3.5 sm:px-5">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-[var(--brand)]" />
            <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
              我的班级
            </h2>
          </div>
          <span className="font-mono-data text-xs text-[var(--ink-muted)]">
            共 {classes.length} 个
          </span>
        </div>

        <div>
          {classesQuery.isLoading ? (
            <div className="flex items-center px-4 py-6 text-xs text-[var(--ink-secondary)] sm:px-5">
              <Spinner className="mr-2" />
              正在加载班级列表…
            </div>
          ) : classesQuery.isError ? (
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-4 text-xs text-[var(--verdict-wrong)] sm:px-5">
              <span>加载班级失败：{(classesQuery.error as Error).message}</span>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void classesQuery.refetch()}
              >
                重新加载
              </Button>
            </div>
          ) : classes.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-[var(--ink-muted)] sm:px-5">
              还没有加入班级，请在下方输入老师提供的 6 位班级码。
            </div>
          ) : (
            <ul className="divide-y divide-[var(--border-default)]">
              {classes.map((cls) => (
                <li
                  key={cls.id}
                  className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3.5 sm:px-5"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-display text-sm font-semibold text-[var(--ink-primary)]">
                      {cls.name}
                    </p>
                    <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                      任课老师：{cls.teacherUsername || '老师'} · 入班于 {formatDateTime(cls.joinedAt)}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="font-mono-data rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-xs font-semibold tracking-wider text-[var(--ink-primary)]">
                      {cls.code}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setLeaveError(null);
                        setLeavingClass(cls);
                      }}
                      className="h-7 rounded-[3px] px-2 text-xs text-[var(--ink-secondary)] hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)]"
                    >
                      退出班级
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <form
          onSubmit={handleJoinSubmit}
          className="space-y-2.5 border-t border-[var(--border-default)] bg-[var(--bg-subtle)]/70 px-4 py-4 sm:px-5"
        >
          <label
            htmlFor="student-join-class-code"
            className="block text-xs font-medium text-[var(--ink-secondary)]"
          >
            加入新班级（输入 6 位数字班级码）
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative flex-1">
              <Hash className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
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
                className="font-mono-data h-10 rounded-[4px] pl-9 text-sm tracking-[0.18em] placeholder:font-sans placeholder:text-sm placeholder:tracking-normal"
              />
            </div>
            <Button
              type="submit"
              variant="brand"
              size="lg"
              loading={joinLock.locked || joinMutation.isPending}
              disabled={joinLock.locked || joinMutation.isPending}
              className="h-10 shrink-0 rounded-[4px] px-5"
            >
              <Plus className="h-4 w-4" />
              加入班级
            </Button>
          </div>
          {joinFeedback && (
            <p className="text-xs font-medium text-[var(--verdict-correct)]">{joinFeedback}</p>
          )}
          <FormError>{joinError}</FormError>
        </form>
      </Card>

      {/* 修改登录密码卡 */}
      <Card className="p-4 sm:p-5">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-[var(--brand)]" />
          <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
            修改登录密码
          </h2>
        </div>
        <p className="mt-1 text-xs text-[var(--ink-muted)]">
          为保障账号安全，新密码长度不少于 12 位字符
        </p>

        <form onSubmit={handlePasswordSubmit} className="mt-4 space-y-3" noValidate>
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
              className="h-10 rounded-[4px]"
            />
          </div>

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
                placeholder="请输入不少于 12 位的新密码"
                className="h-10 rounded-[4px] pr-10"
              />
              <button
                type="button"
                aria-label={showNewPassword ? '隐藏新密码' : '显示新密码'}
                onClick={() => setShowNewPassword((v) => !v)}
                className="absolute right-1.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                {showNewPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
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
              placeholder="请再次输入新密码"
              className="h-10 rounded-[4px]"
            />
          </div>

          <FormError>{pwdError}</FormError>

          <Button
            type="submit"
            variant="primary"
            size="lg"
            loading={pwdLock.locked || passwordMutation.isPending}
            disabled={pwdLock.locked || passwordMutation.isPending}
            className="h-10 w-full rounded-[4px] sm:w-auto sm:px-6"
          >
            更新登录密码
          </Button>
        </form>
      </Card>

      <ConfirmDialog
        open={Boolean(leavingClass)}
        onOpenChange={(open) => {
          if (!open) {
            setLeavingClass(null);
            setLeaveError(null);
          }
        }}
        title={leavingClass ? `退出「${leavingClass.name}」？` : '退出班级'}
        description="退出后将不再接收该班新作业，你已归集到个人错题本的错题与订正记录仍会保留，后续可随时凭班级码重新加入。"
        confirmLabel="确认退出"
        cancelLabel="取消"
        tone="danger"
        loading={leaveMutation.isPending}
        error={leaveError}
        onConfirm={() => {
          if (leavingClass) leaveMutation.mutate(leavingClass);
        }}
      />
    </div>
  );
}
