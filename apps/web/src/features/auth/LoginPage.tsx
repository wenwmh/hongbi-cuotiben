import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, Eye, EyeOff, Lock, User as UserIcon } from 'lucide-react';
import { api, ApiError, clearUndoTokens, safeRedirectTarget } from '@/lib/api';
import { announceSessionChange, resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { Button, Input } from '@/components/ui/primitives';
import { useToast } from '@/app/providers';

export function LoginPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const queryClient = useQueryClient();
  const { push } = useToast();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    staleTime: 60_000,
    retry: false,
  });

  const isStudentNotice =
    params.get('reason') === 'student-not-supported' || meQuery.data?.role === 'student';

  const clearSessionUi = () => {
    clearUndoTokens();
    useWorkbenchStore.getState().resetSessionTransientUi();
  };

  const loginMutation = useMutation({
    mutationFn: () => api.login({ username: username.trim(), password }),
    onSuccess: (user) => {
      resetQueryClientForSession(queryClient, user, clearSessionUi);
      if (user.role === 'student') {
        setErrorMsg('当前工作台仅开放给教师与管理员使用，学生端暂未上线。');
        return;
      }
      const next = safeRedirectTarget(params.get('next'), '/batches');
      navigate(next, { replace: true });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 429) {
        setErrorMsg('登录尝试过于频繁，请 1 分钟后再试。');
      } else {
        setErrorMsg((err as Error).message || '用户名或密码错误');
      }
    },
  });

  const logoutMutation = useMutation({
    mutationFn: api.logout,
    onSuccess: () => {
      resetQueryClientForSession(queryClient, null, clearSessionUi);
      setErrorMsg(null);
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

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (!username.trim() || !password) {
      setErrorMsg('请输入用户名和密码');
      return;
    }
    loginMutation.mutate();
  };

  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-[var(--bg-canvas)] px-6 py-12">
      <div className="grid w-full max-w-[920px] grid-cols-1 overflow-hidden rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-sm md:grid-cols-[1.05fr_1fr]">
        {/* 左侧品牌理念栏 */}
        <div className="flex flex-col justify-between bg-[var(--bg-sidebar)] p-9 border-b md:border-b-0 md:border-r border-[var(--border-default)]">
          <div>
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--brand-accent)] font-display text-lg font-bold text-white shadow-xs">
                题
              </div>
              <div>
                <h1 className="font-display text-xl font-bold tracking-tight text-[var(--ink-primary)]">
                  题迹 <span className="font-sans text-xs font-normal text-[var(--ink-muted)]">Tiji</span>
                </h1>
                <p className="text-xs text-[var(--ink-secondary)]">可核验 AI 阅卷与错题管理工作台</p>
              </div>
            </div>

            <p className="mt-8 font-display text-[22px] leading-snug text-[var(--ink-primary)]">
              整卷直批、一键改判，把错题沉淀为可检索题库。
            </p>
            <p className="mt-3 text-sm leading-relaxed text-[var(--ink-secondary)]">
              专为桌面端高效阅卷设计。上传整套答卷即刻由 AI Agent 按需放大看图与 SymPy 验算，独立支持 LaTeX 试卷提取与矢量重绘。
            </p>
          </div>

          <ul className="mt-8 space-y-2.5 text-xs text-[var(--ink-secondary)]">
            <li className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--verdict-correct)]" />
              多页整卷一次性交给 Agent，按需局部放大与符号验算
            </li>
            <li className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--verdict-correct)]" />
              双栏秒改台 1 键改分、单题独立重批不锁整卷
            </li>
            <li className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--verdict-correct)]" />
              独立高保真试卷 LaTeX / 矢量配图提取与混合检索错题本
            </li>
          </ul>
        </div>

        {/* 右侧登录表单 */}
        <div className="flex flex-col justify-center p-9">
          <h2 className="font-display text-xl font-semibold text-[var(--ink-primary)]">教师 / 管理员登录</h2>
          <p className="mt-1 text-xs text-[var(--ink-muted)]">使用您的机构账号登录桌面端工作台</p>

          {isStudentNotice && (
            <div className="mt-5 rounded-lg border border-[var(--verdict-review)]/30 bg-[var(--verdict-review-bg)] p-3.5 text-xs text-[var(--ink-primary)]">
              <p className="font-semibold text-[var(--verdict-review)]">学生端暂未上线</p>
              <p className="mt-1 text-[var(--ink-secondary)]">
                当前版本仅面向教师与管理员开放阅卷工作台。请切换为教师账号登录。
              </p>
              {meQuery.data?.role === 'student' && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="mt-2.5"
                  loading={logoutMutation.isPending}
                  onClick={() => logoutMutation.mutate()}
                >
                  退出当前学生账号
                </Button>
              )}
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="mt-5 flex items-start gap-2 rounded-lg border border-[var(--verdict-wrong)]/30 bg-[var(--verdict-wrong-bg)] px-3 py-2.5 text-xs text-[var(--verdict-wrong)]"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          <form onSubmit={onSubmit} className="mt-6 space-y-4">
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
                  disabled={loginMutation.isPending}
                  value={username}
                  onChange={(e) => {
                    setUsername(e.target.value);
                    if (errorMsg) setErrorMsg(null);
                  }}
                  placeholder="请输入用户名"
                  className="pl-9"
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
                  disabled={loginMutation.isPending}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (errorMsg) setErrorMsg(null);
                  }}
                  placeholder="请输入密码"
                  className="pl-9 pr-9"
                />
                <button
                  type="button"
                  aria-label={showPassword ? '隐藏密码' : '显示密码'}
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <Button type="submit" className="w-full" size="lg" loading={loginMutation.isPending}>
              进入阅卷工作台
            </Button>
          </form>

          <p className="mt-6 text-center text-[11px] text-[var(--ink-muted)]">
            登录会话采用 HttpOnly + SameSite=Strict 同源 Cookie 保护
          </p>
        </div>
      </div>
    </div>
  );
}
