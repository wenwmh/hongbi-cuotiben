import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  LogOut,
  ShieldAlert,
  Sparkles,
  UserCheck,
  UserPlus,
} from 'lucide-react';
import { loginName, type RegisterStudentInput } from '@hongbi/schema';
import { api, ApiError, clearUndoTokens } from '@/lib/api';
import {
  buildJoinPath,
  defaultHomeForRole,
  resolvePostAuthPath,
  sanitizeClassCode,
} from '@/lib/authRouting';
import { useBrand } from '@/lib/brand';
import { studentApi, type JoinClassResponse } from '@/lib/studentApi';
import { announceSessionChange, resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Badge, Button, cn, Input, Spinner } from '@/components/ui/primitives';
import { RecoverableErrorCard } from '@/components/ui/recoverable-error';
import { BrandLockup } from '@/components/BrandLockup';
import { useToast } from '@/app/providers';
import { FirstPasswordPage } from './FirstPasswordPage';

type GuestMode = 'register' | 'login';

const CLASS_CODE_RE = /^\d{6}$/;
const JOIN_INPUT_CLS =
  'h-11 rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-[15px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--brand)] focus:ring-0 focus:shadow-[inset_0_-1px_0_0_var(--brand)]';

function isDuplicateUsernameError(err: unknown): boolean {
  if (err instanceof ApiError && err.status === 409) return true;
  const msg = err instanceof Error ? err.message : '';
  return /已存在|已被占用|已注册|重复|duplicate|taken|exists/i.test(msg);
}

function classifyStudentJoinError(err: unknown): {
  title: string;
  description: string;
  detail: string | null;
  canRetry: boolean;
} {
  if (err instanceof ApiError) {
    if (err.status === 429) {
      return {
        title: '尝试过于频繁，请稍后再试',
        description: '为保护班级安全，请等待 1 分钟后再重新确认加入。',
        detail: err.message,
        canRetry: true,
      };
    }
    if (err.status === 400 || err.status === 404 || err.status === 410) {
      return {
        title: '班级码无效或已失效',
        description: '请核对老师提供的 6 位数字班级码，可直接在上方修改后重新确认。',
        detail: err.message || null,
        canRetry: false,
      };
    }
    return {
      title: '暂时未能完成加入，请重试',
      description: '当前班级码已保留，网络恢复后可直接重新确认。',
      detail: err.message || null,
      canRetry: true,
    };
  }
  return {
    title: '暂时未能完成加入，请重试',
    description: '当前班级码已保留，请检查网络连接后再试。',
    detail: err instanceof Error ? err.message : null,
    canRetry: true,
  };
}

export function ClassInviteJoinPage() {
  const navigate = useNavigate();
  const [params, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const brand = useBrand();
  const submitLock = useSubmitLock();

  const urlCode = sanitizeClassCode(params.get('code'));
  const [classCode, setClassCode] = useState(() => urlCode);

  const [guestMode, setGuestMode] = useState<GuestMode>('register');
  const [joinResult, setJoinResult] = useState<JoinClassResponse | null>(null);
  const [studentJoinError, setStudentJoinError] = useState<{
    title: string;
    description: string;
    detail: string | null;
    canRetry: boolean;
  } | null>(null);

  const [loginUsername, setLoginUsername] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [regUsername, setRegUsername] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regConfirmPassword, setRegConfirmPassword] = useState('');
  const [showRegPassword, setShowRegPassword] = useState(false);
  const [regError, setRegError] = useState<string | null>(null);
  const [regDuplicateConflict, setRegDuplicateConflict] = useState<string | null>(null);

  const [logoutError, setLogoutError] = useState<string | null>(null);

  useEffect(() => {
    setClassCode(urlCode);
    setJoinResult(null);
    setStudentJoinError(null);
  }, [urlCode]);

  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    staleTime: 60_000,
    retry: false,
  });

  const clearSessionUi = () => {
    clearUndoTokens();
    useWorkbenchStore.getState().resetSessionTransientUi();
  };

  const cleanedCode = sanitizeClassCode(classCode);
  const hasFullClassCode = CLASS_CODE_RE.test(cleanedCode);

  const updateClassCode = (nextRaw: string) => {
    const cleaned = sanitizeClassCode(nextRaw);
    setClassCode(cleaned);
    setStudentJoinError(null);
    setRegError(null);
    setRegDuplicateConflict(null);
    setJoinResult(null);
    const nextParams = new URLSearchParams(params);
    if (cleaned) {
      nextParams.set('code', cleaned);
    } else {
      nextParams.delete('code');
    }
    setSearchParams(nextParams, { replace: true });
  };

  const joinClassMutation = useMutation({
    mutationFn: (code: string) => studentApi.joinClass(code),
    onSuccess: (res) => {
      setStudentJoinError(null);
      setJoinResult(res);
      void queryClient.invalidateQueries({ queryKey: ['student', 'classes'] });
      void queryClient.invalidateQueries({ queryKey: ['student', 'assignments'] });
      if (res.alreadyMember) {
        push(`你已在「${res.class.name}」中`, 'info');
      } else {
        push(`已成功加入「${res.class.name}」`, 'success');
      }
    },
    onError: (err) => {
      setJoinResult(null);
      setStudentJoinError(classifyStudentJoinError(err));
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const logoutToSwitchMutation = useMutation({
    mutationFn: api.logout,
    onSuccess: () => {
      setLogoutError(null);
      resetQueryClientForSession(queryClient, null, clearSessionUi);
      setGuestMode('login');
      push('已退出当前账号，请使用学生账号登录或注册并加入班级', 'info');
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 401) {
        setLogoutError(null);
        resetQueryClientForSession(queryClient, null, clearSessionUi);
        announceSessionChange();
        setGuestMode('login');
        return;
      }
      setLogoutError((err as Error).message || '退出失败，请重试');
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const loginMutation = useMutation({
    mutationFn: () => api.login({ username: loginUsername.trim(), password: loginPassword }),
    onSuccess: (user) => {
      setLoginError(null);
      setLoginPassword('');
      resetQueryClientForSession(queryClient, user, clearSessionUi);
      const target = resolvePostAuthPath(user.role, buildJoinPath(cleanedCode));
      navigate(target, { replace: true });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 429) {
        setLoginError('登录尝试过于频繁，请 1 分钟后再试。');
      } else {
        setLoginError((err as Error).message || '用户名或密码错误');
      }
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const registerMutation = useMutation({
    mutationFn: (payload: RegisterStudentInput) => studentApi.registerStudent(payload),
    onSuccess: (res) => {
      setRegError(null);
      setRegDuplicateConflict(null);
      resetQueryClientForSession(queryClient, res.user, clearSessionUi);
      if (res.joinedClass) {
        push(`注册成功，已加入「${res.joinedClass.name}」`, 'success');
      } else {
        push('学生账号已创建，可随时凭班级码加入班级', 'success');
      }
      navigate('/student/assignments', { replace: true });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 429) {
        setRegDuplicateConflict(null);
        setRegError('注册尝试过于频繁，请稍后再试。');
        return;
      }
      if (isDuplicateUsernameError(err)) {
        setRegError(null);
        setRegDuplicateConflict((err as Error).message || '该用户名已被注册');
        return;
      }
      setRegDuplicateConflict(null);
      setRegError((err as Error).message || '注册失败，请检查填写信息');
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const triggerStudentJoin = () => {
    setStudentJoinError(null);
    if (!CLASS_CODE_RE.test(cleanedCode)) {
      setStudentJoinError({
        title: '请输入完整的 6 位数字班级码',
        description: '请核对老师分享的 6 位数字班级码后重试。',
        detail: null,
        canRetry: false,
      });
      return;
    }
    submitLock.trigger(() => joinClassMutation.mutate(cleanedCode));
  };

  const onStudentJoinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    triggerStudentJoin();
  };

  const onGuestLoginSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    if (!loginUsername.trim() || !loginPassword) {
      setLoginError('请输入用户名和密码');
      return;
    }
    if (!loginName.safeParse(loginUsername).success) return setLoginError('请输入中文姓名、学号或英文用户名');
    submitLock.trigger(() => loginMutation.mutate());
  };
  const onGuestRegisterSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setRegError(null);
    setRegDuplicateConflict(null);
    const normalizedUser = regUsername.trim().toLowerCase();

    if (!loginName.safeParse(normalizedUser).success) {
      setRegError('请输入中文姓名、学号或英文用户名');
      return;
    }
    if (regPassword.length < 12) {
      setRegError('登录密码至少需要 12 位字符');
      return;
    }
    if (regPassword !== regConfirmPassword) {
      setRegError('两次输入的密码不一致，请核对');
      return;
    }
    if (cleanedCode.length > 0 && !CLASS_CODE_RE.test(cleanedCode)) {
      setRegError('请填写完整的 6 位数字班级码，或留空稍后再加');
      return;
    }

    const payload: RegisterStudentInput = {
      username: normalizedUser,
      password: regPassword,
      ...(cleanedCode.length === 6 ? { classCode: cleanedCode } : {}),
    };
    submitLock.trigger(() => registerMutation.mutate(payload));
  };

  const switchToLoginPreservingCode = (prefillUsername?: string) => {
    if (prefillUsername) {
      setLoginUsername(prefillUsername.trim());
    }
    setGuestMode('login');
    setLoginError(null);
    setRegError(null);
    setRegDuplicateConflict(null);
  };

  const isBusy =
    submitLock.locked ||
    joinClassMutation.isPending ||
    logoutToSwitchMutation.isPending ||
    loginMutation.isPending ||
    registerMutation.isPending;

  const isNonAuthError = meQuery.isError && (!(meQuery.error instanceof ApiError) || meQuery.error.status !== 401);
  const currentUser = meQuery.data;
  if (currentUser?.mustChangePassword) return <FirstPasswordPage user={currentUser} />;
  const standardLoginHref = `/login?next=${encodeURIComponent(buildJoinPath(cleanedCode))}`;

  return (
    <div className="flex min-h-screen w-full flex-col overflow-x-clip bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      {/* 顶栏 Masthead */}
      <header className="relative flex h-14 shrink-0 items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-5 md:h-[60px] md:px-8">
        <BrandLockup size="sm" />
        <span className="font-mono-data text-xs text-[var(--ink-muted)]">班级邀请入口</span>
      </header>

      <main className="mx-auto flex w-full max-w-[520px] flex-1 flex-col justify-center px-4 py-8 sm:px-6 sm:py-12">
        {meQuery.isLoading ? (
          <div className="flex flex-col items-center justify-center rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-12 text-sm text-[var(--ink-secondary)]">
            <Spinner className="mb-3 h-5 w-5 text-[var(--brand)]" />
            <span>正在校验登录态…</span>
          </div>
        ) : isNonAuthError ? (
          <RecoverableErrorCard
            title="暂时无法连接服务器"
            description="请检查网络连接后重试，当前班级邀请码已为你保留。"
            detail={(meQuery.error as Error)?.message || null}
            onRetry={() => void meQuery.refetch()}
            retryLabel="重试连接"
          />
        ) : currentUser?.role === 'student' ? (
          /* 分支 1：已登录学生确认入班卡片 */
          <section
            aria-label="学生确认加入班级"
            data-slot="student-confirm-join-card"
            className="rounded-[6px] border border-[var(--border-default)] border-t-2 border-t-[var(--brand)] bg-[var(--bg-surface)] p-5 sm:p-7"
          >
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <Badge tone="brand">学生账号 · {currentUser.username}</Badge>
              <span className="font-mono-data text-xs text-[var(--ink-muted)]">确认入班</span>
            </div>

            {joinResult ? (
              <div data-slot="student-join-result" className="space-y-4">
                <div
                  className={cn(
                    'rounded-[6px] border px-4 py-4',
                    joinResult.alreadyMember
                      ? 'border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)]'
                      : 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]',
                  )}
                >
                  <div className="flex items-start gap-2.5">
                    <CheckCircle2
                      aria-hidden="true"
                      className={cn(
                        'mt-0.5 h-5 w-5 shrink-0',
                        joinResult.alreadyMember
                          ? 'text-[var(--verdict-info)]'
                          : 'text-[var(--verdict-correct)]',
                      )}
                    />
                    <div className="min-w-0 space-y-1">
                      <h1 className="text-[20px] font-semibold leading-snug text-[var(--ink-primary)]">
                        {joinResult.alreadyMember
                          ? `你已在「${joinResult.class.name}」中`
                          : `已成功加入「${joinResult.class.name}」`}
                      </h1>
                      <p className="text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                        {joinResult.alreadyMember
                          ? `班级码 ${joinResult.class.code} · 无需重复加入，直接进入作业首页即可查看该班作业与老师批改反馈。`
                          : `班级码 ${joinResult.class.code} · 现在即可查看该班作业、拍照交卷与订正错题。`}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-2.5 sm:flex-row">
                  <Button
                    type="button"
                    variant="brand"
                    size="lg"
                    className="min-h-[44px] flex-1 rounded-[4px]"
                    onClick={() => navigate('/student/assignments', { replace: true })}
                  >
                    进入作业首页
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="lg"
                    className="min-h-[44px] rounded-[4px]"
                    onClick={() => {
                      setJoinResult(null);
                      setStudentJoinError(null);
                    }}
                  >
                    加入其他班级
                  </Button>
                </div>
              </div>
            ) : (
              <form onSubmit={onStudentJoinSubmit} className="space-y-4" noValidate>
                <div>
                  <h1 className="font-editorial-serif text-[26px] font-semibold leading-tight text-[var(--ink-primary)] sm:text-[28px]">
                    确认加入该班级
                  </h1>
                  <p className="mt-1.5 text-[14px] leading-relaxed text-[var(--ink-secondary)]">
                    核对下方 6 位数字班级码后点击确认，即可加入班级并接收作业；如输入有误，可直接修改或重新粘贴。
                  </p>
                </div>

                <div>
                  <label
                    htmlFor="student-join-class-code"
                    className="mb-1.5 flex items-baseline justify-between text-[13px] font-medium text-[var(--ink-primary)]"
                  >
                    <span>6 位班级码</span>
                    <span className="text-xs font-normal text-[var(--ink-muted)]">支持手动修改或粘贴</span>
                  </label>
                  <Input
                    id="student-join-class-code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    disabled={isBusy}
                    value={classCode}
                    onChange={(e) => updateClassCode(e.target.value)}
                    placeholder="请输入 6 位数字班级码"
                    className={`${JOIN_INPUT_CLS} h-12 font-mono-data text-[20px] font-semibold tracking-[0.24em] placeholder:font-sans placeholder:text-sm placeholder:font-normal placeholder:tracking-normal`}
                  />
                </div>

                {studentJoinError && (
                  <RecoverableErrorCard
                    compact
                    title={studentJoinError.title}
                    description={studentJoinError.description}
                    detail={studentJoinError.detail}
                    onRetry={studentJoinError.canRetry ? triggerStudentJoin : undefined}
                    retryLabel="重新确认加入"
                    retrying={joinClassMutation.isPending}
                  />
                )}

                <div className="flex flex-col gap-2.5 pt-1 sm:flex-row">
                  <Button
                    type="submit"
                    variant="brand"
                    size="lg"
                    className="min-h-[44px] flex-1 rounded-[4px]"
                    loading={joinClassMutation.isPending}
                    disabled={isBusy}
                  >
                    确认加入该班级
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="lg"
                    className="min-h-[44px] rounded-[4px]"
                    disabled={isBusy}
                    onClick={() => navigate('/student/assignments')}
                  >
                    返回作业
                  </Button>
                </div>
              </form>
            )}
          </section>
        ) : currentUser ? (
          /* 分支 2：已登录教师 / 管理员防误加守卫 */
          <section
            aria-label="教师与管理员切换提示"
            data-slot="staff-join-guard-card"
            className="rounded-[6px] border border-[var(--border-default)] border-l-2 border-l-[var(--verdict-review)] bg-[var(--bg-surface)] p-5 sm:p-7"
          >
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <Badge tone="review">
                {currentUser.role === 'admin' ? '管理员账号' : '教师账号'} · {currentUser.username}
              </Badge>
              {cleanedCode && (
                <span className="font-mono-data rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-xs text-[var(--ink-secondary)]">
                  班级码 {cleanedCode}
                </span>
              )}
            </div>

            <div className="flex items-start gap-3">
              <ShieldAlert
                aria-hidden="true"
                className="mt-0.5 h-5 w-5 shrink-0 text-[var(--verdict-review)]"
              />
              <div className="min-w-0 space-y-2">
                <h1 className="text-[20px] font-semibold leading-snug text-[var(--ink-primary)]">
                  此链接仅用于学生加入班级
                </h1>
                <p className="text-[14px] leading-relaxed text-[var(--ink-secondary)]">
                  当前登录为教师/管理员账号，请切换学生本人账号后再使用此邀请链接。退出后将保留当前邀请码，不会对你的班级造成误加。
                </p>
              </div>
            </div>

            {logoutError && (
              <div className="mt-4">
                <RecoverableErrorCard
                  compact
                  title="暂时未能退出当前账号"
                  detail={logoutError}
                  onRetry={() => submitLock.trigger(() => logoutToSwitchMutation.mutate())}
                  retryLabel="重试退出"
                  retrying={logoutToSwitchMutation.isPending}
                />
              </div>
            )}

            <div className="mt-6 flex flex-col gap-2.5">
              <Button
                type="button"
                variant="brand"
                size="lg"
                className="min-h-[44px] w-full rounded-[4px]"
                loading={logoutToSwitchMutation.isPending}
                disabled={isBusy}
                onClick={() => {
                  setLogoutError(null);
                  submitLock.trigger(() => logoutToSwitchMutation.mutate());
                }}
              >
                <LogOut className="h-4 w-4" aria-hidden="true" />
                退出并切换学生账号（保留本邀请码）
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="lg"
                className="min-h-[44px] w-full rounded-[4px]"
                disabled={isBusy}
                onClick={() => navigate(defaultHomeForRole(currentUser.role))}
              >
                返回工作台
              </Button>
            </div>
          </section>
        ) : (
          /* 分支 3 & 4：未登录访客（新生注册加入 / 老生登录加入） */
          <section
            aria-label="班级邀请入班入口"
            data-slot="guest-invite-join-card"
            className="rounded-[6px] border border-[var(--border-default)] border-t-2 border-t-[var(--brand)] bg-[var(--bg-surface)] p-5 sm:p-7"
          >
            <div className="mb-5">
              <div aria-hidden="true" className="mb-3 h-[2px] w-5 bg-[var(--brand)]" />
              <h1 className="font-editorial-serif text-[26px] font-semibold leading-[1.3] tracking-[-0.01em] text-[var(--ink-primary)] sm:text-[28px]">
                {brand.slogan}
              </h1>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                受邀加入班级 · 首次使用请创建学生账号一步入班，已有学生账号请直接登录并保留邀请码。
              </p>
            </div>

            {/* 明确双路径切换：未登录新生 vs 未登录老生 */}
            <div
              role="tablist"
              aria-label="选择入班方式"
              className="mb-5 grid grid-cols-2 gap-1.5 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={guestMode === 'register'}
                onClick={() => {
                  setGuestMode('register');
                  setLoginError(null);
                }}
                className={cn(
                  'inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-[4px] px-2.5 text-[13px] font-medium transition-colors',
                  guestMode === 'register'
                    ? 'bg-[var(--bg-surface)] text-[var(--brand-ink)] shadow-2xs ring-1 ring-[var(--border-default)]'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                )}
              >
                <UserPlus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>创建学生账号并加入</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={guestMode === 'login'}
                onClick={() => {
                  setGuestMode('login');
                  setRegError(null);
                  setRegDuplicateConflict(null);
                }}
                className={cn(
                  'inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-[4px] px-2.5 text-[13px] font-medium transition-colors',
                  guestMode === 'login'
                    ? 'bg-[var(--bg-surface)] text-[var(--brand-ink)] shadow-2xs ring-1 ring-[var(--border-default)]'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                )}
              >
                <UserCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>已有账号，登录并加入</span>
              </button>
            </div>

            {guestMode === 'register' ? (
              <div role="tabpanel" aria-label="创建学生账号并加入">
                <h2 className="mb-3.5 text-[18px] font-semibold tracking-[-0.01em] text-[var(--ink-primary)]">
                  注册学生账号
                </h2>
                {hasFullClassCode && (
                  <div className="mb-4 flex items-start gap-2 rounded-[4px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] px-3 py-2 text-xs text-[var(--verdict-correct)]">
                    <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>已填入班级码 {cleanedCode}，注册后将自动加入班级</span>
                  </div>
                )}

                {regDuplicateConflict && (
                  <div className="mb-4">
                    <RecoverableErrorCard
                      compact
                      title="该用户名已被注册"
                      description="如果你已经有学生账号，无需重新注册，可直接切换为「已有账号，登录并加入」，当前班级码会自动保留。"
                      detail={regDuplicateConflict}
                      secondaryAction={{
                        label: '改用已有账号登录并加入',
                        onClick: () => switchToLoginPreservingCode(regUsername),
                      }}
                    />
                  </div>
                )}

                {regError && (
                  <div className="mb-4">
                    <RecoverableErrorCard compact title={regError} />
                  </div>
                )}

                <form onSubmit={onGuestRegisterSubmit} className="space-y-4" noValidate>
                  <div>
                    <label
                      className="mb-1.5 block text-[13px] font-medium text-[var(--ink-primary)]"
                      htmlFor="join-register-username"
                    >
                      用户名
                    </label>
                    <Input
                      id="join-register-username"
                      autoComplete="username"
                      autoCapitalize="none"
                      autoCorrect="off"
                      disabled={isBusy}
                      value={regUsername}
                      onChange={(e) => {
                        setRegUsername(e.target.value);
                        if (regError) setRegError(null);
                        if (regDuplicateConflict) setRegDuplicateConflict(null);
                      }}
                      placeholder="中文姓名、学号或英文用户名"
                      className={JOIN_INPUT_CLS}
                    />
                  </div>

                  <div>
                    <label
                      className="mb-1.5 flex items-baseline justify-between text-[13px] font-medium text-[var(--ink-primary)]"
                      htmlFor="join-register-password"
                    >
                      <span>登录密码</span>
                      <span className="text-xs font-normal text-[var(--ink-muted)]">至少 12 位</span>
                    </label>
                    <div className="relative">
                      <Input
                        id="join-register-password"
                        type={showRegPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        disabled={isBusy}
                        value={regPassword}
                        onChange={(e) => {
                          setRegPassword(e.target.value);
                          if (regError) setRegError(null);
                        }}
                        placeholder="请设置不少于 12 位的密码"
                        className={`${JOIN_INPUT_CLS} pr-10`}
                      />
                      <button
                        type="button"
                        aria-label={showRegPassword ? '隐藏注册密码' : '显示注册密码'}
                        onClick={() => setShowRegPassword((v) => !v)}
                        className="absolute right-1.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      >
                        {showRegPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                  </div>

                  <div>
                    <label
                      className="mb-1.5 block text-[13px] font-medium text-[var(--ink-primary)]"
                      htmlFor="join-register-confirm-password"
                    >
                      确认密码
                    </label>
                    <Input
                      id="join-register-confirm-password"
                      type={showRegPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      disabled={isBusy}
                      value={regConfirmPassword}
                      onChange={(e) => {
                        setRegConfirmPassword(e.target.value);
                        if (regError) setRegError(null);
                      }}
                      placeholder="请再次输入密码"
                      className={JOIN_INPUT_CLS}
                    />
                  </div>

                  <div>
                    <label
                      className="mb-1.5 flex items-baseline justify-between text-[13px] font-medium text-[var(--ink-primary)]"
                      htmlFor="join-register-class-code"
                    >
                      <span>班级码</span>
                      <span className="text-xs font-normal text-[var(--ink-muted)]">6 位数字</span>
                    </label>
                    <Input
                      id="join-register-class-code"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      disabled={isBusy}
                      value={classCode}
                      onChange={(e) => updateClassCode(e.target.value)}
                      placeholder="请输入 6 位数字班级码"
                      className={`${JOIN_INPUT_CLS} font-mono-data tracking-[0.14em] placeholder:font-sans placeholder:tracking-normal`}
                    />
                  </div>

                  <div className="pt-1">
                    <Button
                      type="submit"
                      variant="brand"
                      size="lg"
                      className="min-h-[44px] w-full rounded-[4px] text-sm font-medium"
                      loading={registerMutation.isPending}
                      disabled={isBusy}
                    >
                      {hasFullClassCode ? '注册并加入班级' : '创建学生账号'}
                    </Button>
                  </div>
                </form>
              </div>
            ) : (
              <div role="tabpanel" aria-label="已有账号，登录并加入">
                <h2 className="mb-3.5 text-[18px] font-semibold tracking-[-0.01em] text-[var(--ink-primary)]">
                  登录学生账号
                </h2>
                {hasFullClassCode && (
                  <div className="mb-4 flex items-start gap-2 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-3 py-2 text-xs text-[var(--brand-ink)]">
                    <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>已保留班级码 {cleanedCode}，登录学生账号后将自动回到确认入班页面</span>
                  </div>
                )}

                {loginError && (
                  <div className="mb-4">
                    <RecoverableErrorCard
                      compact
                      title={loginError}
                      description={
                        hasFullClassCode
                          ? `班级码 ${cleanedCode} 已为你保留，核对账号密码后可重新登录。`
                          : '请核对用户名和密码后重试。'
                      }
                    />
                  </div>
                )}

                <form onSubmit={onGuestLoginSubmit} className="space-y-4" noValidate>
                  <div>
                    <label
                      className="mb-1.5 block text-[13px] font-medium text-[var(--ink-primary)]"
                      htmlFor="join-login-username"
                    >
                      用户名
                    </label>
                    <Input
                      id="join-login-username"
                      autoComplete="username"
                      autoCapitalize="none"
                      autoCorrect="off"
                      disabled={isBusy}
                      value={loginUsername}
                      onChange={(e) => {
                        setLoginUsername(e.target.value);
                        if (loginError) setLoginError(null);
                      }}
                      placeholder="请输入已有学生用户名"
                      className={JOIN_INPUT_CLS}
                    />
                  </div>

                  <div>
                    <label
                      className="mb-1.5 block text-[13px] font-medium text-[var(--ink-primary)]"
                      htmlFor="join-login-password"
                    >
                      密码
                    </label>
                    <div className="relative">
                      <Input
                        id="join-login-password"
                        type={showLoginPassword ? 'text' : 'password'}
                        autoComplete="current-password"
                        disabled={isBusy}
                        value={loginPassword}
                        onChange={(e) => {
                          setLoginPassword(e.target.value);
                          if (loginError) setLoginError(null);
                        }}
                        placeholder="请输入登录密码"
                        className={`${JOIN_INPUT_CLS} pr-10`}
                      />
                      <button
                        type="button"
                        aria-label={showLoginPassword ? '隐藏登录密码' : '显示登录密码'}
                        onClick={() => setShowLoginPassword((v) => !v)}
                        className="absolute right-1.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      >
                        {showLoginPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                  </div>

                  <div className="pt-1">
                    <Button
                      type="submit"
                      variant="brand"
                      size="lg"
                      className="min-h-[44px] w-full rounded-[4px] text-sm font-medium"
                      loading={loginMutation.isPending}
                      disabled={isBusy}
                    >
                      登录并加入班级
                    </Button>
                  </div>
                </form>

                <div className="mt-4 flex items-center justify-between border-t border-[var(--border-default)] pt-3.5 text-xs text-[var(--ink-secondary)]">
                  <span>也可通过标准登录页跳转回本页</span>
                  <Link
                    to={standardLoginHref}
                    className="font-medium text-[var(--brand)] hover:underline"
                  >
                    前往标准登录页 →
                  </Link>
                </div>
              </div>
            )}

            <div className="mt-5 flex items-center justify-between border-t border-[var(--border-default)] pt-4 text-xs text-[var(--ink-secondary)]">
              <span>老师已发一次性激活码？</span>
              <Link
                to="/login?mode=activate"
                className="font-medium text-[var(--brand)] hover:underline"
              >
                激活学生账号 →
              </Link>
            </div>
          </section>
        )}
      </main>

      <footer className="flex h-12 shrink-0 items-center justify-between border-t border-[var(--border-default)] bg-[var(--bg-surface)] px-5 text-xs text-[var(--ink-muted)] md:px-8">
        <span className="truncate">{brand.name} · 班级邀请</span>
        <span className="font-mono-data shrink-0">/join</span>
      </footer>
    </div>
  );
}
