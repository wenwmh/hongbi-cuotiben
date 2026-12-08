import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  Hash,
  Lock,
  Sparkles,
  User as UserIcon,
} from 'lucide-react';
import { api, ApiError, clearUndoTokens, safeRedirectTarget } from '@/lib/api';
import { studentApi } from '@/lib/studentApi';
import { resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Button, Input } from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useToast } from '@/app/providers';

type AuthMode = 'login' | 'register';

const USERNAME_RE = /^[a-z0-9_.-]{3,64}$/;
const CLASS_CODE_RE = /^\d{6}$/;

function parseClassCode(raw: string | null): string {
  return (raw ?? '').replace(/\D/g, '').slice(0, 6);
}

function resolvePostAuthPath(role: 'admin' | 'teacher' | 'student', rawNext: string | null): string {
  if (role === 'student') {
    const candidate = safeRedirectTarget(rawNext, '/student/assignments');
    return /^\/student(?:\/|$)/.test(candidate) ? candidate : '/student/assignments';
  }
  const candidate = safeRedirectTarget(rawNext, '/batches');
  return /^\/student(?:\/|$)/.test(candidate) ? '/batches' : candidate;
}

export function LoginPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const submitLock = useSubmitLock();

  const urlCode = parseClassCode(params.get('code'));
  const hasPrefilledUrlCode = CLASS_CODE_RE.test(urlCode);
  const urlWantsRegister = params.get('mode') === 'register' || hasPrefilledUrlCode;

  const [mode, setMode] = useState<AuthMode>(() => (urlWantsRegister ? 'register' : 'login'));
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [classCode, setClassCode] = useState(() => (hasPrefilledUrlCode ? urlCode : ''));
  const [regUsername, setRegUsername] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showRegPassword, setShowRegPassword] = useState(false);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (urlWantsRegister) {
      setMode('register');
    }
    if (hasPrefilledUrlCode) {
      setClassCode(urlCode);
    }
  }, [urlWantsRegister, hasPrefilledUrlCode, urlCode]);

  const clearSessionUi = () => {
    clearUndoTokens();
    useWorkbenchStore.getState().resetSessionTransientUi();
  };

  const loginMutation = useMutation({
    mutationFn: () => api.login({ username: username.trim(), password }),
    onSuccess: (user) => {
      resetQueryClientForSession(queryClient, user, clearSessionUi);
      navigate(resolvePostAuthPath(user.role, params.get('next')), { replace: true });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 429) {
        setErrorMsg('登录尝试过于频繁，请 1 分钟后再试。');
      } else {
        setErrorMsg((err as Error).message || '用户名或密码错误');
      }
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const registerMutation = useMutation({
    mutationFn: (payload: { username: string; password: string; classCode: string }) =>
      studentApi.registerStudent(payload),
    onSuccess: (res) => {
      resetQueryClientForSession(queryClient, res.user, clearSessionUi);
      push(`注册成功，已加入「${res.joinedClass.name}」`, 'success');
      navigate('/student/assignments', { replace: true });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 429) {
        setErrorMsg('注册尝试过于频繁，请稍后再试。');
      } else {
        setErrorMsg((err as Error).message || '注册失败，请检查填写信息');
      }
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setErrorMsg(null);
  };

  const onLoginSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (!username.trim() || !password) {
      setErrorMsg('请输入用户名和密码');
      return;
    }
    submitLock.trigger(() => loginMutation.mutate());
  };

  const onRegisterSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const cleanedCode = parseClassCode(classCode);
    const normalizedUser = regUsername.trim().toLowerCase();

    if (!CLASS_CODE_RE.test(cleanedCode)) {
      setErrorMsg('请输入 6 位数字班级码');
      return;
    }
    if (!USERNAME_RE.test(normalizedUser)) {
      setErrorMsg('用户名需为 3–64 位小写字母、数字或 _ . -');
      return;
    }
    if (regPassword.length < 12) {
      setErrorMsg('登录密码至少需要 12 位字符');
      return;
    }
    if (regPassword !== confirmPassword) {
      setErrorMsg('两次输入的密码不一致，请核对');
      return;
    }
    submitLock.trigger(() =>
      registerMutation.mutate({
        username: normalizedUser,
        password: regPassword,
        classCode: cleanedCode,
      }),
    );
  };

  const isBusy = submitLock.locked || loginMutation.isPending || registerMutation.isPending;

  return (
    <div className="flex min-h-screen w-full flex-col justify-center bg-[var(--bg-canvas)] px-4 py-6 sm:px-6 md:items-center md:py-12">
      {/* 手机竖屏顶部精炼品牌标头 */}
      <div className="mx-auto mb-5 flex w-full max-w-[440px] items-center gap-3 md:hidden">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--brand)] font-display text-lg font-bold text-white shadow-xs">
          题
        </div>
        <div className="min-w-0">
          <p className="font-display text-lg font-bold tracking-tight text-[var(--ink-primary)]">
            题迹 <span className="font-sans text-xs font-normal text-[var(--ink-muted)]">Tiji</span>
          </p>
          <p className="truncate text-xs text-[var(--ink-secondary)]">拍照交作业 · 红笔批改反馈 · 个人错题本</p>
        </div>
      </div>

      <div className="mx-auto grid w-full max-w-[440px] grid-cols-1 overflow-hidden rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-sm md:max-w-[920px] md:grid-cols-[1.05fr_1fr]">
        {/* 桌面端左侧纸墨品牌理念栏 */}
        <div className="hidden flex-col justify-between border-r border-[var(--border-default)] bg-[var(--bg-sidebar)] p-9 md:flex">
          <div>
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--brand)] font-display text-lg font-bold text-white shadow-xs">
                题
              </div>
              <div>
                <h1 className="font-display text-xl font-bold tracking-tight text-[var(--ink-primary)]">
                  题迹 <span className="font-sans text-xs font-normal text-[var(--ink-muted)]">Tiji</span>
                </h1>
                <p className="text-xs text-[var(--ink-secondary)]">可核验 AI 阅卷与班级作业闭环</p>
              </div>
            </div>

            <p className="mt-8 font-display text-[22px] leading-snug text-[var(--ink-primary)]">
              整卷直批、一键发还，把每次作业沉淀为个人错题本。
            </p>
            <p className="mt-3 text-sm leading-relaxed text-[var(--ink-secondary)]">
              教师端支持桌面高效阅卷与红笔批注导出；学生端专为手机竖屏优化，凭 6 位班级码进班，随手拍照交作业、查看批改与拍照订正错题。
            </p>
          </div>

          <ul className="mt-8 space-y-2.5 text-xs text-[var(--ink-secondary)]">
            <li className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--verdict-correct)]" />
              6 位班级码自助注册进班，自动同步班级全部作业
            </li>
            <li className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--verdict-correct)]" />
              手机拍照多页交卷，老师批改发还后直看成绩与红笔 PDF
            </li>
            <li className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--verdict-correct)]" />
              错题自动归集个人错题本，支持文字与拍照订正留痕
            </li>
          </ul>
        </div>

        {/* 右侧 / 移动端主表单 */}
        <div className="flex flex-col justify-center p-6 sm:p-8 md:p-9">
          <SegmentedControl<AuthMode>
            aria-label="登录或学生注册切换"
            fullWidth
            size="md"
            value={mode}
            onValueChange={switchMode}
            options={[
              { value: 'login', label: '账号登录' },
              { value: 'register', label: '学生注册进班' },
            ]}
          />

          <div className="mt-5">
            <h2 className="font-display text-lg font-semibold text-[var(--ink-primary)] sm:text-xl">
              {mode === 'login' ? '账号登录' : '学生注册进班'}
            </h2>
            <p className="mt-1 text-xs text-[var(--ink-muted)]">
              {mode === 'login'
                ? '教师、管理员与已注册学生均可在此登录，系统将自动进入对应空间'
                : '输入老师提供的 6 位班级码，创建个人账号后立即加入班级'}
            </p>
          </div>

          {mode === 'register' && hasPrefilledUrlCode && (
            <div className="mt-4 flex items-start gap-2 rounded-lg border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] px-3 py-2.5 text-xs text-[var(--verdict-correct)]">
              <Sparkles className="mt-0.5 h-4 w-4 shrink-0" />
              <span>已自动填入班级码，设置用户名与密码即可完成注册</span>
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="mt-4 flex items-start gap-2 rounded-lg border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2.5 text-xs text-[var(--verdict-wrong)]"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {mode === 'login' ? (
            <form onSubmit={onLoginSubmit} className="mt-5 space-y-4">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]" htmlFor="login-username">
                  用户名
                </label>
                <div className="relative">
                  <UserIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                  <Input
                    id="login-username"
                    autoComplete="username"
                    autoFocus
                    disabled={isBusy}
                    value={username}
                    onChange={(e) => {
                      setUsername(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    placeholder="请输入用户名"
                    className="h-11 pl-9 text-[15px] md:h-10 md:text-sm"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]" htmlFor="login-password">
                  密码
                </label>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                  <Input
                    id="login-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    disabled={isBusy}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    placeholder="请输入密码"
                    className="h-11 pl-9 pr-11 text-[15px] md:h-10 md:text-sm"
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? '隐藏密码' : '显示密码'}
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-1.5 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <Button
                type="submit"
                variant="primary"
                size="lg"
                className="h-11 w-full text-sm font-medium"
                loading={loginMutation.isPending}
                disabled={isBusy}
              >
                登录
              </Button>
            </form>
          ) : (
            <form onSubmit={onRegisterSubmit} className="mt-5 space-y-3.5" noValidate>
              <div>
                <label
                  className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
                  htmlFor="register-class-code"
                >
                  6 位班级码
                </label>
                <div className="relative">
                  <Hash className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                  <Input
                    id="register-class-code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    disabled={isBusy}
                    value={classCode}
                    onChange={(e) => {
                      setClassCode(parseClassCode(e.target.value));
                      if (errorMsg) setErrorMsg(null);
                    }}
                    placeholder="例如 123456"
                    className="font-mono-data h-11 pl-9 text-base tracking-[0.22em] md:h-10"
                  />
                </div>
              </div>

              <div>
                <label
                  className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
                  htmlFor="register-username"
                >
                  用户名
                </label>
                <div className="relative">
                  <UserIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                  <Input
                    id="register-username"
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    disabled={isBusy}
                    value={regUsername}
                    onChange={(e) => {
                      setRegUsername(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    placeholder="3–64 位小写字母、数字或 _ . -"
                    className="h-11 pl-9 text-[15px] md:h-10 md:text-sm"
                  />
                </div>
              </div>

              <div>
                <label
                  className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
                  htmlFor="register-password"
                >
                  登录密码（至少 12 位）
                </label>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                  <Input
                    id="register-password"
                    type={showRegPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    disabled={isBusy}
                    value={regPassword}
                    onChange={(e) => {
                      setRegPassword(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    placeholder="请设置不少于 12 位的密码"
                    className="h-11 pl-9 pr-11 text-[15px] md:h-10 md:text-sm"
                  />
                  <button
                    type="button"
                    aria-label={showRegPassword ? '隐藏注册密码' : '显示注册密码'}
                    onClick={() => setShowRegPassword((v) => !v)}
                    className="absolute right-1.5 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                  >
                    {showRegPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <div>
                <label
                  className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
                  htmlFor="register-confirm-password"
                >
                  确认密码
                </label>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                  <Input
                    id="register-confirm-password"
                    type={showRegPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    disabled={isBusy}
                    value={confirmPassword}
                    onChange={(e) => {
                      setConfirmPassword(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    placeholder="请再次输入密码"
                    className="h-11 pl-9 text-[15px] md:h-10 md:text-sm"
                  />
                </div>
              </div>

              <Button
                type="submit"
                variant="brand"
                size="lg"
                className="h-11 w-full text-sm font-medium"
                loading={registerMutation.isPending}
                disabled={isBusy}
              >
                注册并进入班级
              </Button>
            </form>
          )}

          <p className="mt-5 text-center text-[11px] text-[var(--ink-muted)]">
            登录会话采用 HttpOnly + SameSite=Strict 同源 Cookie 保护
          </p>
        </div>
      </div>
    </div>
  );
}
