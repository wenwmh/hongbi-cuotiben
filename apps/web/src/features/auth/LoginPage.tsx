import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  AlertCircle,
  Eye,
  EyeOff,
  Hash,
  Lock,
  Sparkles,
  User as UserIcon,
} from 'lucide-react';
import type { RegisterStudentInput } from '@hongbi/schema';
import { api, ApiError, clearUndoTokens } from '@/lib/api';
import { resolvePostAuthPath } from '@/lib/authRouting';
import { useBrand } from '@/lib/brand';
import { studentApi } from '@/lib/studentApi';
import { resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Button, Input } from '@/components/ui/primitives';
import { EASE_EDITORIAL } from '@/components/ui/motion';
import { BrandLockup } from '@/components/BrandLockup';
import { useToast } from '@/app/providers';

type AuthMode = 'login' | 'register';

const USERNAME_RE = /^[a-z0-9_.-]{3,64}$/;
const CLASS_CODE_RE = /^\d{6}$/;

function parseClassCode(raw: string | null): string {
  return (raw ?? '').replace(/\D/g, '').slice(0, 6);
}

function PorcelainCoverFigure({ reduced }: { reduced: boolean }) {
  return (
    <div
      aria-hidden="true"
      className="relative overflow-hidden rounded-xl border border-[var(--border-default)]/90 bg-[var(--bg-surface)]/80 p-3 shadow-[0_6px_20px_-14px_rgba(15,23,42,0.12)]"
    >
      <svg
        viewBox="0 0 360 212"
        className="block h-auto w-full"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          <linearGradient id="porcelain-plate-bg" x1="0" y1="0" x2="360" y2="212" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#F8FAFD" />
            <stop offset="100%" stopColor="#FFFFFF" />
          </linearGradient>
          <linearGradient id="cobalt-area" x1="180" y1="42" x2="180" y2="188" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#1D4ED8" stopOpacity="0.09" />
            <stop offset="100%" stopColor="#1D4ED8" stopOpacity="0" />
          </linearGradient>
        </defs>

        <rect width="360" height="212" rx="8" fill="url(#porcelain-plate-bg)" />

        {/* 细青瓷坐标网格 */}
        <g stroke="#E2E8F0" strokeWidth="0.85" opacity="0.82">
          <line x1="60" y1="18" x2="60" y2="194" />
          <line x1="116" y1="18" x2="116" y2="194" />
          <line x1="172" y1="18" x2="172" y2="194" />
          <line x1="228" y1="18" x2="228" y2="194" />
          <line x1="284" y1="18" x2="284" y2="194" />
          <line x1="24" y1="46" x2="336" y2="46" />
          <line x1="24" y1="90" x2="336" y2="90" />
          <line x1="24" y1="134" x2="336" y2="134" />
          <line x1="24" y1="178" x2="336" y2="178" />
        </g>

        {/* 主坐标轴与刻度 */}
        <g stroke="#CBD5E1" strokeWidth="1.15" strokeLinecap="round">
          <line x1="24" y1="178" x2="336" y2="178" />
          <line x1="60" y1="194" x2="60" y2="18" />
          <path d="M 332 175 L 337 178 L 332 181" />
          <path d="M 57 22 L 60 17 L 63 22" />
        </g>

        {/* 虚线投影辅助线至朱红批改锚点 */}
        <g stroke="#94A3B8" strokeWidth="1" strokeDasharray="3 4" opacity="0.58">
          <line x1="228" y1="96" x2="228" y2="178" />
          <line x1="60" y1="96" x2="228" y2="96" />
        </g>

        {/* 柔淡钴蓝曲线下投影 */}
        <motion.path
          d="M 32 172 C 78 168, 100 72, 152 108 C 190 134, 206 116, 228 96 C 258 69, 292 48, 330 38 L 330 178 L 32 178 Z"
          fill="url(#cobalt-area)"
          initial={reduced ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={reduced ? { duration: 0 } : { duration: 0.7, delay: 0.35, ease: EASE_EDITORIAL }}
        />

        {/* 辅线：冰青色切线 / 抛物线笔触（精确交于 (228, 96)） */}
        <motion.path
          d="M 44 150 Q 152 60, 228 96 Q 278 119, 320 144"
          stroke="#0369A1"
          strokeWidth="1.5"
          strokeOpacity="0.55"
          strokeLinecap="round"
          initial={reduced ? false : { pathLength: 0, opacity: 0 }}
          animate={{ pathLength: 1, opacity: 1 }}
          transition={reduced ? { duration: 0 } : { duration: 0.78, delay: 0.24, ease: EASE_EDITORIAL }}
        />

        {/* 主线：钴青蓝函数轨迹（精确交于 (228, 96)） */}
        <motion.path
          d="M 32 172 C 78 168, 100 72, 152 108 C 190 134, 206 116, 228 96 C 258 69, 292 48, 330 38"
          stroke="#1D4ED8"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          initial={reduced ? false : { pathLength: 0, opacity: 0.2 }}
          animate={{ pathLength: 1, opacity: 1 }}
          transition={reduced ? { duration: 0 } : { duration: 0.9, delay: 0.1, ease: EASE_EDITORIAL }}
        />

        {/* 轨迹节点（精准落于主曲线上） */}
        <motion.g
          initial={reduced ? false : { opacity: 0, scale: 0.8 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={reduced ? { duration: 0 } : { duration: 0.36, delay: 0.55, ease: EASE_EDITORIAL }}
        >
          <circle cx="152" cy="108" r="3.4" fill="#FFFFFF" stroke="#1D4ED8" strokeWidth="1.7" />
          <circle cx="284" cy="56" r="3.4" fill="#FFFFFF" stroke="#0369A1" strokeWidth="1.6" />
        </motion.g>

        {/* 克制的朱红批改锚点与小对勾（精准居中于双曲线交点 (228, 96)） */}
        <motion.g
          initial={reduced ? false : { opacity: 0, scale: 0.78 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={reduced ? { duration: 0 } : { duration: 0.4, delay: 0.64, ease: EASE_EDITORIAL }}
          style={{ transformOrigin: '228px 96px' }}
        >
          <circle cx="228" cy="96" r="15" fill="#C83E2B" fillOpacity="0.09" />
          <circle cx="228" cy="96" r="9.5" fill="#FFFFFF" stroke="#C83E2B" strokeWidth="1.6" />
          <motion.path
            d="M 224.2 96.2 L 226.9 98.9 L 232.1 93.2"
            stroke="#C83E2B"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            initial={reduced ? false : { pathLength: 0 }}
            animate={{ pathLength: 1 }}
            transition={reduced ? { duration: 0 } : { duration: 0.35, delay: 0.78, ease: EASE_EDITORIAL }}
          />
        </motion.g>
      </svg>
    </div>
  );
}

export function LoginPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const brand = useBrand();
  const submitLock = useSubmitLock();
  const reduced = useReducedMotion();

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
    mutationFn: (payload: RegisterStudentInput) => studentApi.registerStudent(payload),
    onSuccess: (res) => {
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
    if (cleanedCode.length > 0 && !CLASS_CODE_RE.test(cleanedCode)) {
      setErrorMsg('请填写完整的 6 位数字班级码，或留空稍后再加');
      return;
    }

    const payload: RegisterStudentInput = {
      username: normalizedUser,
      password: regPassword,
      ...(cleanedCode.length === 6 ? { classCode: cleanedCode } : {}),
    };
    submitLock.trigger(() => registerMutation.mutate(payload));
  };

  const isBusy = submitLock.locked || loginMutation.isPending || registerMutation.isPending;
  const hasFullClassCode = CLASS_CODE_RE.test(parseClassCode(classCode));

  return (
    <div className="relative flex min-h-screen w-full flex-col justify-center overflow-x-clip bg-[var(--bg-canvas)] px-4 py-6 sm:px-6 md:items-center md:py-12">
      {/* 固定铺底的青瓷冷感坐标网格与双柔和光晕（不干扰表单焦点） */}
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="login-porcelain-grid absolute inset-0 opacity-90" />
        <div className="login-ambient-orb-a absolute -left-24 -top-24 h-[460px] w-[460px] rounded-full" />
        <div className="login-ambient-orb-b absolute -bottom-32 -right-24 h-[520px] w-[520px] rounded-full" />
      </div>

      {/* 手机竖屏顶部统一品牌标头 */}
      <motion.div
        initial={reduced ? false : { opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={reduced ? { duration: 0 } : { duration: 0.36, ease: EASE_EDITORIAL }}
        className="relative z-10 mx-auto mb-5 w-full max-w-[440px] md:hidden"
      >
        <BrandLockup size="md" showSlogan />
      </motion.div>

      <motion.div
        initial={reduced ? false : { opacity: 0, y: 14, scale: 0.988 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={reduced ? { duration: 0 } : { duration: 0.42, ease: EASE_EDITORIAL }}
        className="login-card-surface relative z-10 mx-auto grid w-full max-w-[440px] grid-cols-1 overflow-hidden rounded-2xl border border-[var(--border-default)]/95 bg-[var(--bg-surface)] md:min-h-[560px] md:max-w-[920px] md:grid-cols-[1.05fr_1fr]"
      >
        {/* 桌面端左侧青瓷研墨学术封页 */}
        <motion.div
          initial={reduced ? false : { opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={reduced ? { duration: 0 } : { duration: 0.42, delay: 0.04, ease: EASE_EDITORIAL }}
          className="hidden flex-col justify-between border-r border-[var(--border-default)]/90 bg-gradient-to-b from-[#F1F5FA] via-[#EDF2F8] to-[#E9EFF7] p-10 md:flex"
        >
          <div>
            <BrandLockup size="lg" />
            <h1 className="mt-9 font-display text-[26px] font-semibold leading-[1.35] tracking-tight text-[var(--ink-primary)]">
              {brand.slogan}
            </h1>
          </div>

          <div className="my-7">
            <PorcelainCoverFigure reduced={Boolean(reduced)} />
          </div>

          <p className="text-[11px] font-medium tracking-[0.22em] text-[var(--ink-muted)]/80">
            阅卷 · 题库 · 错题 · 作业
          </p>
        </motion.div>

        {/* 右侧 / 移动端统一极简主表单（柔和错峰入场 + 登录/注册平滑切换） */}
        <motion.div
          initial={reduced ? false : { opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={reduced ? { duration: 0 } : { duration: 0.42, delay: 0.06, ease: EASE_EDITORIAL }}
          className="flex flex-col justify-start p-6 sm:p-8 md:px-10 md:py-11"
        >
          <AnimatePresence mode="wait" initial={false}>
            {mode === 'login' ? (
              <motion.div
                key="login"
                initial={reduced ? false : { opacity: 0, x: -10 }}
                animate={{ opacity: 1, x: 0 }}
                exit={reduced ? undefined : { opacity: 0, x: 10 }}
                transition={reduced ? { duration: 0 } : { duration: 0.2, ease: EASE_EDITORIAL }}
              >
                <h2 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
                  登录
                </h2>

                {errorMsg && (
                  <div
                    role="alert"
                    className="mt-4 flex items-start gap-2 rounded-lg border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2.5 text-xs text-[var(--verdict-wrong)]"
                  >
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{errorMsg}</span>
                  </div>
                )}

                <form onSubmit={onLoginSubmit} className="mt-7 space-y-4">
                  <div>
                    <label
                      className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
                      htmlFor="login-username"
                    >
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
                    <label
                      className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
                      htmlFor="login-password"
                    >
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
                        className="absolute right-1.5 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      >
                        {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                  </div>

                  <Button
                    type="submit"
                    variant="primary"
                    size="lg"
                    className="mt-2 h-11 w-full text-sm font-medium"
                    loading={loginMutation.isPending}
                    disabled={isBusy}
                  >
                    登录
                  </Button>

                  <div className="border-t border-[var(--border-default)] pt-4 text-center">
                    <button
                      type="button"
                      onClick={() => switchMode('register')}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--brand)]"
                    >
                      <span>还没有账号？注册学生账号</span>
                      <span aria-hidden="true">→</span>
                    </button>
                  </div>
                </form>
              </motion.div>
            ) : (
              <motion.div
                key="register"
                initial={reduced ? false : { opacity: 0, x: 10 }}
                animate={{ opacity: 1, x: 0 }}
                exit={reduced ? undefined : { opacity: 0, x: -10 }}
                transition={reduced ? { duration: 0 } : { duration: 0.2, ease: EASE_EDITORIAL }}
              >
                <button
                  type="button"
                  onClick={() => switchMode('login')}
                  className="mb-3 inline-flex cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:text-[var(--brand)]"
                >
                  <span aria-hidden="true">←</span>
                  <span>返回账号登录</span>
                </button>

                <h2 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
                  注册学生账号
                </h2>

                {hasPrefilledUrlCode && (
                  <div className="mt-4 flex items-start gap-2 rounded-lg border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] px-3 py-2.5 text-xs text-[var(--verdict-correct)]">
                    <Sparkles className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>已填入班级码 {urlCode}，注册后将自动加入班级</span>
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

                <form onSubmit={onRegisterSubmit} className="mt-5 space-y-3.5" noValidate>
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
                        className="absolute right-1.5 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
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

                  <div>
                    <label
                      className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
                      htmlFor="register-class-code"
                    >
                      班级码（选填，6 位数字）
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
                        placeholder="暂未进班可留空，登录后随时可加"
                        className="font-mono-data h-11 pl-9 text-sm tracking-[0.14em] placeholder:font-sans placeholder:tracking-normal md:h-10"
                      />
                    </div>
                  </div>

                  <Button
                    type="submit"
                    variant="brand"
                    size="lg"
                    className="mt-1 h-11 w-full text-sm font-medium"
                    loading={registerMutation.isPending}
                    disabled={isBusy}
                  >
                    {hasFullClassCode ? '注册并加入班级' : '创建学生账号'}
                  </Button>
                </form>
              </motion.div>
            )}
          </AnimatePresence>
        </motion.div>
      </motion.div>
    </div>
  );
}
