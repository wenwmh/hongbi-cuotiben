import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { AlertCircle, Eye, EyeOff, Sparkles } from 'lucide-react';
import { loginName, type RegisterStudentInput, type User } from '@hongbi/schema';
import { api, ApiError, clearUndoTokens } from '@/lib/api';
import {
  buildJoinPath,
  extractJoinCodeFromNext,
  resolvePostAuthPath,
  sanitizeClassCode,
} from '@/lib/authRouting';
import { useBrand } from '@/lib/brand';
import { studentApi } from '@/lib/studentApi';
import { resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Button, Input } from '@/components/ui/primitives';
import { EASE_EDITORIAL } from '@/components/ui/motion';
import { BrandLockup } from '@/components/BrandLockup';
import { useToast } from '@/app/providers';

type AuthMode = 'login' | 'register' | 'activate';

const CLASS_CODE_RE = /^\d{6}$/;
const CORE_MODULES = [
  { num: '01', label: '整卷阅卷' },
  { num: '02', label: '电子题库' },
  { num: '03', label: '班级作业' },
  { num: '04', label: '个人错题' },
] as const;

function parseClassCode(raw: string | null): string {
  return sanitizeClassCode(raw);
}

function resolveMastheadMeta(): string {
  if (typeof window === 'undefined') return '工作台入口';
  const host = window.location.hostname.trim().toLowerCase();
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1') {
    return '工作台入口';
  }
  return host;
}

function renderEditorialSlogan(slogan: string) {
  const commaIdx = slogan.indexOf('，');
  if (commaIdx <= 0 || commaIdx >= slogan.length - 1) return slogan;
  const firstLine = slogan.slice(0, commaIdx + 1);
  const secondLine = slogan.slice(commaIdx + 1).trim();
  if (!secondLine) return slogan;
  return (
    <>
      {firstLine}
      <br />
      {secondLine}
    </>
  );
}

const SWISS_INPUT_CLS =
  'h-11 md:h-10 rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-[15px] md:text-sm text-[var(--ink-primary)] placeholder:text-[#6B778C] focus:border-[var(--brand)] focus:ring-0 focus:shadow-[inset_0_-1px_0_0_var(--brand)]';

export function LoginPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const brand = useBrand();
  const submitLock = useSubmitLock();
  const reduced = useReducedMotion();

  const urlMode = params.get('mode');
  const urlWantsActivate = urlMode === 'activate';
  const urlActivateUsername = (params.get('username') ?? '').trim();
  const urlActivateCode = urlWantsActivate ? (params.get('code') ?? '').trim() : '';

  const urlCode = urlWantsActivate ? '' : parseClassCode(params.get('code'));
  const loginNext = params.get('next');
  const nextJoinCode = extractJoinCodeFromNext(loginNext);
  const prefilledCode = urlCode || nextJoinCode;
  const hasPrefilledUrlCode = !urlWantsActivate && CLASS_CODE_RE.test(urlCode);
  const urlWantsRegister = !urlWantsActivate && (urlMode === 'register' || hasPrefilledUrlCode);

  const [mode, setMode] = useState<AuthMode>(() =>
    urlWantsActivate ? 'activate' : urlWantsRegister ? 'register' : 'login',
  );
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [classCode, setClassCode] = useState(() =>
    CLASS_CODE_RE.test(prefilledCode) ? prefilledCode : '',
  );
  const [preservedJoinCode, setPreservedJoinCode] = useState(() => nextJoinCode);
  const [regUsername, setRegUsername] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showRegPassword, setShowRegPassword] = useState(false);

  const [actUsername, setActUsername] = useState(() => urlActivateUsername);
  const [actCode, setActCode] = useState(() => urlActivateCode);
  const [actPassword, setActPassword] = useState('');
  const [actConfirmPassword, setActConfirmPassword] = useState('');
  const [showActPassword, setShowActPassword] = useState(false);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const activeSessionQuery = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    enabled: mode === 'activate',
    retry: false,
    staleTime: 30_000,
  });
  const currentLoggedInUser =
    activeSessionQuery.data ?? queryClient.getQueryData<User | null>(['me']) ?? null;

  useEffect(() => {
    if (urlWantsActivate) {
      setMode('activate');
      if (urlActivateUsername) setActUsername(urlActivateUsername);
      if (urlActivateCode) setActCode(urlActivateCode);
      return;
    }
    if (urlWantsRegister) {
      setMode('register');
    }
    if (hasPrefilledUrlCode) {
      setClassCode(urlCode);
    }
    if (nextJoinCode) {
      setPreservedJoinCode(nextJoinCode);
      setClassCode((prev) => prev || nextJoinCode);
    }
  }, [urlWantsActivate, urlActivateUsername, urlActivateCode, urlWantsRegister, hasPrefilledUrlCode, urlCode, nextJoinCode]);

  const clearSessionUi = () => {
    clearUndoTokens();
    useWorkbenchStore.getState().resetSessionTransientUi();
  };

  const canReturnToJoin = !loginNext || /^\/join(?:[?#]|$)/.test(loginNext);
  const shouldUsePreservedJoinCode = canReturnToJoin && CLASS_CODE_RE.test(preservedJoinCode);
  const effectiveLoginNext = shouldUsePreservedJoinCode ? buildJoinPath(preservedJoinCode) : loginNext;

  const loginMutation = useMutation({
    mutationFn: () => api.login({ username: username.trim(), password }),
    onSuccess: (user) => {
      resetQueryClientForSession(queryClient, user, clearSessionUi);
      navigate(resolvePostAuthPath(user.role, effectiveLoginNext), { replace: true });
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

  const activateMutation = useMutation({
    mutationFn: (payload: { username: string; activationCode: string; password: string }) =>
      studentApi.activateStudent(payload),
    onSuccess: (res) => {
      resetQueryClientForSession(queryClient, res.user, clearSessionUi);
      push('账号已激活，欢迎进入学生作业中心', 'success');
      navigate('/student/assignments', { replace: true });
    },
    onError: (err) => {
      if (err instanceof ApiError) {
        if (err.status === 429) {
          setErrorMsg('激活尝试过于频繁，请稍后再试。');
        } else if (err.status === 410) {
          setErrorMsg(err.message || '激活码已过期或已使用，请联系老师重新导入生成。');
        } else if (err.status === 404 || err.status === 400) {
          setErrorMsg(err.message || '用户名或激活码无效，请核对老师发送的激活信息。');
        } else {
          setErrorMsg(err.message || '账号激活失败，请稍后重试');
        }
      } else {
        setErrorMsg((err as Error).message || '账号激活失败，请稍后重试');
      }
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const switchMode = (next: AuthMode) => {
    const cleaned = parseClassCode(classCode);
    if (next === 'login' && CLASS_CODE_RE.test(cleaned)) {
      setPreservedJoinCode(cleaned);
      // 登录后路由守卫也会读取 next，切回登录时同步更新，避免旧码覆盖用户的修改。
      if (mode === 'register' && canReturnToJoin && cleaned !== nextJoinCode) {
        const updated = new URLSearchParams(params);
        updated.delete('mode');
        updated.set('next', buildJoinPath(cleaned));
        setParams(updated, { replace: true });
      }
    }
    if (next === 'register' && CLASS_CODE_RE.test(preservedJoinCode) && !cleaned) {
      setClassCode(preservedJoinCode);
    }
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
    if (!loginName.safeParse(username).success) return setErrorMsg('请输入中文姓名、学号或英文用户名');
    submitLock.trigger(() => loginMutation.mutate());
  };

  const onRegisterSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const cleanedCode = parseClassCode(classCode);
    const normalizedUser = regUsername.trim().toLowerCase();

    if (!loginName.safeParse(normalizedUser).success) {
      setErrorMsg('请输入中文姓名、学号或英文用户名');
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

  const onActivateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const normalizedUser = actUsername.trim().toLowerCase();
    const cleanedActCode = actCode.trim();

    if (!loginName.safeParse(normalizedUser).success) {
      setErrorMsg('请输入中文姓名、学号或英文用户名');
      return;
    }
    if (!cleanedActCode) {
      setErrorMsg('请输入老师提供的一次性激活码');
      return;
    }
    if (actPassword.length < 12) {
      setErrorMsg('登录密码至少需要 12 位字符');
      return;
    }
    if (actPassword !== actConfirmPassword) {
      setErrorMsg('两次输入的密码不一致，请核对');
      return;
    }

    submitLock.trigger(() =>
      activateMutation.mutate({
        username: normalizedUser,
        activationCode: cleanedActCode,
        password: actPassword,
      }),
    );
  };

  const isBusy =
    submitLock.locked ||
    loginMutation.isPending ||
    registerMutation.isPending ||
    activateMutation.isPending;
  const hasFullClassCode = CLASS_CODE_RE.test(parseClassCode(classCode));
  const mastheadMeta = resolveMastheadMeta();

  return (
    <div className="flex min-h-screen w-full flex-col overflow-x-clip bg-[#F9FAFC] px-5 text-[var(--ink-primary)] md:px-8 lg:px-14">
      {/* 顶栏 Masthead：1px 建筑通栏细线延展入场 */}
      <header className="relative flex h-14 shrink-0 items-center justify-between md:h-[72px]">
        <BrandLockup size="sm" />
        <span className="font-mono-data text-xs text-[var(--ink-muted)]">{mastheadMeta}</span>
        <span
          aria-hidden="true"
          className="swiss-rule-x pointer-events-none absolute inset-x-0 bottom-0 h-px bg-[var(--border-default)]"
        />
      </header>

      {/* 中部同纸面黄金分割舞台（零浮空卡片、零阴影、1px 细线组织比例） */}
      <main className="mx-auto flex w-full max-w-[1200px] flex-1 flex-col md:grid md:grid-cols-[1.08fr_1px_0.92fr] md:items-stretch">
        {/* 左列 / 移动端顶部：瑞士活版衬线品牌宣言 */}
        <motion.section
          aria-label="品牌宣言"
          initial={reduced ? false : { opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={reduced ? { duration: 0 } : { duration: 0.4, delay: 0.06, ease: EASE_EDITORIAL }}
          className="flex flex-col justify-center border-b border-[var(--border-default)] py-7 md:border-b-0 md:py-12 md:pr-12 lg:pr-[72px]"
        >
          <div aria-hidden="true" className="mb-4 h-[2px] w-5 bg-[var(--brand)] md:mb-9 md:w-6" />
          <h1 className="font-editorial-serif text-[26px] font-semibold leading-[1.34] tracking-[-0.01em] text-[var(--ink-primary)] sm:text-[30px] md:text-[38px] md:leading-[1.32] lg:text-[46px]">
            {renderEditorialSlogan(brand.slogan)}
          </h1>

          <div
            aria-label="核心模块"
            className="mt-7 hidden flex-wrap gap-x-5 gap-y-2 border-t border-[var(--border-default)] pt-5 text-[13px] tracking-[0.04em] text-[var(--ink-secondary)] md:flex"
          >
            {CORE_MODULES.map((mod) => (
              <span key={mod.num} className="inline-flex items-center gap-2">
                <span className="font-mono-data not-italic text-xs text-[var(--brand)]">{mod.num}</span>
                <span>{mod.label}</span>
              </span>
            ))}
          </div>
        </motion.section>

        {/* 中缝 1px 建筑纵线（桌面端） */}
        <div
          aria-hidden="true"
          className="swiss-rule-y my-14 hidden w-px bg-[var(--border-default)] md:block"
        />

        {/* 右列 / 移动端主体：直接排在冷白纸面上的无框账号表单 */}
        <motion.section
          aria-label="账号入口"
          initial={reduced ? false : { opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={reduced ? { duration: 0 } : { duration: 0.4, delay: 0.12, ease: EASE_EDITORIAL }}
          className="flex flex-1 flex-col justify-start py-7 md:items-center md:justify-center md:py-12 md:pl-12 lg:pl-[72px]"
        >
          <div className="w-full md:max-w-[356px]">
            <AnimatePresence mode="wait" initial={false}>
              {mode === 'login' ? (
                <motion.div
                  key="login"
                  initial={reduced ? false : { opacity: 0, y: 5 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduced ? undefined : { opacity: 0, y: -4 }}
                  transition={reduced ? { duration: 0 } : { duration: 0.18, ease: EASE_EDITORIAL }}
                >
                  <div className="mb-6 flex items-baseline justify-between">
                    <h2 className="text-[20px] font-semibold tracking-[-0.01em] text-[var(--ink-primary)]">
                      登录
                    </h2>
                  </div>

                  {shouldUsePreservedJoinCode && (
                    <div
                      role="status"
                      className="mb-4 flex items-start gap-2 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-3 py-2 text-xs text-[var(--brand-ink)]"
                    >
                      <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>登录后将自动回到加入班级确认页（班级码 {preservedJoinCode}）</span>
                    </div>
                  )}

                  {errorMsg && (
                    <div
                      role="alert"
                      className="mb-4 flex items-start gap-2 rounded-[4px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2.5 text-xs text-[var(--verdict-wrong)]"
                    >
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>{errorMsg}</span>
                    </div>
                  )}

                  <form onSubmit={onLoginSubmit} className="space-y-4">
                    <div>
                      <label
                        className="mb-1.5 block text-[13px] font-medium text-[var(--ink-primary)]"
                        htmlFor="login-username"
                      >
                        用户名
                      </label>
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
                        placeholder="中文姓名、学号或英文用户名"
                        className={SWISS_INPUT_CLS}
                      />
                    </div>

                    <div>
                      <label
                        className="mb-1.5 block text-[13px] font-medium text-[var(--ink-primary)]"
                        htmlFor="login-password"
                      >
                        密码
                      </label>
                      <div className="relative">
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
                          className={`${SWISS_INPUT_CLS} pr-10`}
                        />
                        <button
                          type="button"
                          aria-label={showPassword ? '隐藏密码' : '显示密码'}
                          onClick={() => setShowPassword((v) => !v)}
                          className="absolute right-1.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                        >
                          {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                      </div>
                    </div>

                    <div className="pt-1.5">
                      <Button
                        type="submit"
                        variant="primary"
                        size="lg"
                        className="h-11 w-full rounded-[4px] text-sm font-medium md:h-10"
                        loading={loginMutation.isPending}
                        disabled={isBusy}
                      >
                        登录
                      </Button>
                    </div>
                  </form>

                  <div className="mt-5 space-y-2 border-t border-[var(--border-default)] pt-4 text-[13px] text-[var(--ink-secondary)]">
                    <div className="flex items-center justify-between">
                      <span>学生首次使用？</span>
                      <button
                        type="button"
                        onClick={() => switchMode('register')}
                        className="cursor-pointer font-medium text-[var(--brand)] hover:underline"
                      >
                        注册学生账号 →
                      </button>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>老师已批量导入并给了激活码？</span>
                      <button
                        type="button"
                        onClick={() => switchMode('activate')}
                        className="cursor-pointer font-medium text-[var(--brand)] hover:underline"
                      >
                        激活学生账号 →
                      </button>
                    </div>
                  </div>
                </motion.div>
              ) : mode === 'activate' ? (
                <motion.div
                  key="activate"
                  initial={reduced ? false : { opacity: 0, y: 5 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduced ? undefined : { opacity: 0, y: -4 }}
                  transition={reduced ? { duration: 0 } : { duration: 0.18, ease: EASE_EDITORIAL }}
                >
                  <div className="mb-6 flex items-baseline justify-between gap-3">
                    <h2 className="text-[20px] font-semibold tracking-[-0.01em] text-[var(--ink-primary)]">
                      激活学生账号
                    </h2>
                    <button
                      type="button"
                      onClick={() => switchMode('login')}
                      className="shrink-0 cursor-pointer text-[13px] text-[var(--ink-secondary)] transition-colors hover:text-[var(--brand)]"
                    >
                      ← 返回登录
                    </button>
                  </div>

                  <p className="mb-4 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-xs leading-relaxed text-[var(--ink-secondary)]">
                    输入老师分配的用户名和一次性激活码，设置自己的登录密码后即可直接进入班级作业中心。
                  </p>

                  {currentLoggedInUser && (
                    <div
                      role="status"
                      data-slot="activate-switch-session-notice"
                      className="mb-4 rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-3 py-2 text-xs leading-relaxed text-[var(--ink-primary)]"
                    >
                      当前浏览器已登录账号「
                      <strong className="font-mono-data font-semibold">{currentLoggedInUser.username}</strong>
                      」，完成激活后将自动切换为该学生账号并进入作业中心。
                    </div>
                  )}

                  {errorMsg && (
                    <div
                      role="alert"
                      className="mb-4 flex items-start gap-2 rounded-[4px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2.5 text-xs text-[var(--verdict-wrong)]"
                    >
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>{errorMsg}</span>
                    </div>
                  )}

                  <form onSubmit={onActivateSubmit} className="space-y-4" noValidate>
                    <div>
                      <label
                        className="mb-1.5 block text-[13px] font-medium text-[var(--ink-primary)]"
                        htmlFor="activate-username"
                      >
                        学生用户名
                      </label>
                      <Input
                        id="activate-username"
                        autoComplete="username"
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={isBusy}
                        value={actUsername}
                        onChange={(e) => {
                          setActUsername(e.target.value);
                          if (errorMsg) setErrorMsg(null);
                        }}
                        placeholder="请输入老师导入的用户名"
                        className={SWISS_INPUT_CLS}
                      />
                    </div>

                    <div>
                      <label
                        className="mb-1.5 flex items-baseline justify-between text-[13px] font-medium text-[var(--ink-primary)]"
                        htmlFor="activate-code"
                      >
                        <span>激活码</span>
                        <span className="text-xs font-normal text-[var(--ink-muted)]">7 天内一次性有效</span>
                      </label>
                      <Input
                        id="activate-code"
                        autoComplete="one-time-code"
                        disabled={isBusy}
                        value={actCode}
                        onChange={(e) => {
                          setActCode(e.target.value);
                          if (errorMsg) setErrorMsg(null);
                        }}
                        placeholder="请输入一次性激活码"
                        className={`${SWISS_INPUT_CLS} font-mono-data`}
                      />
                    </div>

                    <div>
                      <label
                        className="mb-1.5 flex items-baseline justify-between text-[13px] font-medium text-[var(--ink-primary)]"
                        htmlFor="activate-password"
                      >
                        <span>设置登录密码</span>
                        <span className="text-xs font-normal text-[var(--ink-muted)]">至少 12 位</span>
                      </label>
                      <div className="relative">
                        <Input
                          id="activate-password"
                          type={showActPassword ? 'text' : 'password'}
                          autoComplete="new-password"
                          disabled={isBusy}
                          value={actPassword}
                          onChange={(e) => {
                            setActPassword(e.target.value);
                            if (errorMsg) setErrorMsg(null);
                          }}
                          placeholder="请设置不少于 12 位的密码"
                          className={`${SWISS_INPUT_CLS} pr-10`}
                        />
                        <button
                          type="button"
                          aria-label={showActPassword ? '隐藏激活密码' : '显示激活密码'}
                          onClick={() => setShowActPassword((v) => !v)}
                          className="absolute right-1.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                        >
                          {showActPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                      </div>
                    </div>

                    <div>
                      <label
                        className="mb-1.5 block text-[13px] font-medium text-[var(--ink-primary)]"
                        htmlFor="activate-confirm-password"
                      >
                        确认密码
                      </label>
                      <Input
                        id="activate-confirm-password"
                        type={showActPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        disabled={isBusy}
                        value={actConfirmPassword}
                        onChange={(e) => {
                          setActConfirmPassword(e.target.value);
                          if (errorMsg) setErrorMsg(null);
                        }}
                        placeholder="请再次输入密码"
                        className={SWISS_INPUT_CLS}
                      />
                    </div>

                    <div className="pt-1.5">
                      <Button
                        type="submit"
                        variant="brand"
                        size="lg"
                        className="h-11 w-full rounded-[4px] text-sm font-medium md:h-10"
                        loading={activateMutation.isPending}
                        disabled={isBusy}
                      >
                        设密并激活进入作业中心
                      </Button>
                    </div>
                  </form>
                </motion.div>
              ) : (
                <motion.div
                  key="register"
                  initial={reduced ? false : { opacity: 0, y: 5 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduced ? undefined : { opacity: 0, y: -4 }}
                  transition={reduced ? { duration: 0 } : { duration: 0.18, ease: EASE_EDITORIAL }}
                >
                  <div className="mb-6 flex items-baseline justify-between gap-3">
                    <h2 className="text-[20px] font-semibold tracking-[-0.01em] text-[var(--ink-primary)]">
                      注册学生账号
                    </h2>
                    <button
                      type="button"
                      onClick={() => switchMode('login')}
                      className="shrink-0 cursor-pointer text-[13px] text-[var(--ink-secondary)] transition-colors hover:text-[var(--brand)]"
                    >
                      ← 返回登录
                    </button>
                  </div>

                  {hasPrefilledUrlCode && (
                    <div className="mb-4 flex items-start gap-2 rounded-[4px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] px-3 py-2 text-xs text-[var(--verdict-correct)]">
                      <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>已填入班级码 {urlCode}，注册后将自动加入班级</span>
                    </div>
                  )}

                  {errorMsg && (
                    <div
                      role="alert"
                      className="mb-4 flex items-start gap-2 rounded-[4px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2.5 text-xs text-[var(--verdict-wrong)]"
                    >
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>{errorMsg}</span>
                    </div>
                  )}

                  <form onSubmit={onRegisterSubmit} className="space-y-4" noValidate>
                    <div>
                      <label
                        className="mb-1.5 block text-[13px] font-medium text-[var(--ink-primary)]"
                        htmlFor="register-username"
                      >
                        用户名
                      </label>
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
                        placeholder="中文姓名、学号或英文用户名"
                        className={SWISS_INPUT_CLS}
                      />
                    </div>

                    <div>
                      <label
                        className="mb-1.5 flex items-baseline justify-between text-[13px] font-medium text-[var(--ink-primary)]"
                        htmlFor="register-password"
                      >
                        <span>登录密码</span>
                        <span className="text-xs font-normal text-[var(--ink-muted)]">至少 12 位</span>
                      </label>
                      <div className="relative">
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
                          className={`${SWISS_INPUT_CLS} pr-10`}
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
                        htmlFor="register-confirm-password"
                      >
                        确认密码
                      </label>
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
                        className={SWISS_INPUT_CLS}
                      />
                    </div>

                    <div>
                      <label
                        className="mb-1.5 flex items-baseline justify-between text-[13px] font-medium text-[var(--ink-primary)]"
                        htmlFor="register-class-code"
                      >
                        <span>班级码</span>
                        <span className="text-xs font-normal text-[var(--ink-muted)]">选填 · 6 位数字</span>
                      </label>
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
                        className={`${SWISS_INPUT_CLS} font-mono-data tracking-[0.14em] placeholder:font-sans placeholder:tracking-normal`}
                      />
                    </div>

                    <div className="pt-1.5">
                      <Button
                        type="submit"
                        variant="brand"
                        size="lg"
                        className="h-11 w-full rounded-[4px] text-sm font-medium md:h-10"
                        loading={registerMutation.isPending}
                        disabled={isBusy}
                      >
                        {hasFullClassCode ? '注册并加入班级' : '创建学生账号'}
                      </Button>
                    </div>
                  </form>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </motion.section>
      </main>

      {/* 底栏 Footline：1px 通栏细线 + 极简标识 */}
      <footer className="relative flex h-[54px] shrink-0 items-center justify-between text-xs text-[var(--ink-muted)]">
        <span
          aria-hidden="true"
          className="swiss-rule-x pointer-events-none absolute inset-x-0 top-0 h-px bg-[var(--border-default)]"
        />
        <span className="truncate">{brand.name} · 教学与错题工作台</span>
        <span className="font-mono-data shrink-0">
          {mode === 'login' ? '01 / 账号入口' : mode === 'activate' ? '03 / 账号激活' : '02 / 学生注册'}
        </span>
      </footer>
    </div>
  );
}
