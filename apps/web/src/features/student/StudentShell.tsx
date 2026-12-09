import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import { ArrowLeft, BookMarked, ClipboardList, LogOut, UserRound } from 'lucide-react';
import { api, ApiError, clearUndoTokens } from '@/lib/api';
import { announceSessionChange, resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { Badge, cn } from '@/components/ui/primitives';
import { BrandLockup } from '@/components/BrandLockup';
import { EASE_EDITORIAL, PageTransition } from '@/components/ui/motion';
import { useToast } from '@/app/providers';

const STUDENT_NAV_ITEMS = [
  { to: '/student/assignments', label: '我的作业', mobileLabel: '作业', icon: ClipboardList },
  { to: '/student/mistakes', label: '个人错题本', mobileLabel: '错题本', icon: BookMarked },
  { to: '/student/profile', label: '我的班级与账号', mobileLabel: '我的', icon: UserRound },
] as const;

type StudentViewport = 'mobile' | 'tablet' | 'desktop';

function resolveStudentViewport(): StudentViewport {
  if (typeof window === 'undefined') return 'desktop';
  const w = window.innerWidth;
  if (w >= 1024) return 'desktop';
  if (w >= 768) return 'tablet';
  return 'mobile';
}

function resolveMobileMeta(pathname: string): { title: string; isDetail: boolean } {
  if (/^\/student\/assignments\/[^/]+/.test(pathname)) {
    return { title: '作业详情', isDetail: true };
  }
  if (pathname.startsWith('/student/mistakes')) {
    return { title: '个人错题本', isDetail: false };
  }
  if (pathname.startsWith('/student/profile')) {
    return { title: '我的班级与账号', isDetail: false };
  }
  return { title: '我的作业', isDetail: false };
}

export function StudentShell() {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const reducedMotion = useReducedMotion();

  const [viewport, setViewport] = useState<StudentViewport>(resolveStudentViewport);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewport(resolveStudentViewport());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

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
      push(`退出失败：${(err as Error).message}，请重试`, 'error');
    },
  });

  const user = meQuery.data;
  const mobileMeta = resolveMobileMeta(location.pathname);

  /* ==================== 桌面端（>= 1024px）：与教师端/管理员端同源 228px 雾蓝左侧栏 ==================== */
  if (viewport === 'desktop') {
    return (
      <div className="print-flow flex h-screen w-screen overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
        <aside className="no-print flex h-full w-[228px] shrink-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-sidebar)]">
          <div className="flex h-14 items-center border-b border-[var(--border-default)] px-3">
            <BrandLockup roleLabel="学生端" size="sm" className="min-w-0 flex-1" />
          </div>

          <nav className="flex-1 space-y-1 overflow-y-auto px-2 py-3" aria-label="学生端主导航">
            {STUDENT_NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={({ isActive }) =>
                    cn(
                      'relative flex items-center gap-2.5 rounded-md px-2.5 py-2 text-[14px] font-medium transition-colors duration-150',
                      isActive
                        ? 'bg-[var(--bg-surface)] text-[var(--brand-ink)] shadow-2xs ring-1 ring-[var(--border-default)]'
                        : 'text-[var(--ink-secondary)] hover:bg-slate-900/[0.04] hover:text-[var(--ink-primary)]',
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      {isActive && (
                        <motion.span
                          layoutId={reducedMotion ? undefined : 'student-nav-active-rail'}
                          transition={
                            reducedMotion ? { duration: 0 } : { duration: 0.2, ease: EASE_EDITORIAL }
                          }
                          className="pointer-events-none absolute inset-y-1.5 left-0 w-[2.5px] rounded-r bg-[var(--brand)]"
                          aria-hidden="true"
                        />
                      )}
                      <Icon
                        className={cn(
                          'h-[18px] w-[18px] shrink-0',
                          isActive ? 'text-[var(--brand)]' : 'text-[var(--ink-muted)]',
                        )}
                      />
                      <span className="truncate">{item.label}</span>
                    </>
                  )}
                </NavLink>
              );
            })}
          </nav>

          <div className="space-y-1.5 border-t border-[var(--border-default)] p-2.5">
            {user && (
              <div className="flex items-center justify-between gap-2 px-1 pt-1">
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium text-[var(--ink-primary)]">
                    {user.username}
                  </p>
                  <p className="text-[11px] text-[var(--ink-muted)]">个人学习空间</p>
                </div>
                <Badge tone="brand">学生</Badge>
              </div>
            )}

            <button
              type="button"
              disabled={logoutMutation.isPending}
              onClick={() => logoutMutation.mutate()}
              title="退出登录"
              className="flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-slate-900/[0.045] hover:text-[var(--ink-primary)] disabled:opacity-50 cursor-pointer"
            >
              <LogOut className="h-4 w-4 shrink-0" />
              <span>{logoutMutation.isPending ? '退出中…' : '退出登录'}</span>
            </button>
          </div>
        </aside>

        <main className="print-flow flex min-w-0 flex-1 flex-col overflow-hidden">
          <PageTransition key={location.pathname}>
            <div className="flex-1 overflow-y-auto px-7 py-6">
              <div className="mx-auto w-full max-w-5xl">
                <Outlet />
              </div>
            </div>
          </PageTransition>
        </main>
      </div>
    );
  }

  /* ==================== 平板竖屏（768px–1023px）：清爽吸顶顶栏 ==================== */
  if (viewport === 'tablet') {
    return (
      <div className="flex min-h-screen w-full flex-col overflow-x-clip bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
        <header className="sticky top-0 z-30 flex h-14 border-b border-[var(--border-default)] bg-[var(--bg-surface)]/95 backdrop-blur-md">
          <div className="mx-auto flex h-full w-full max-w-4xl items-center justify-between gap-4 px-5">
            <BrandLockup roleLabel="学生端" size="sm" className="shrink-0" />

            <nav className="flex items-center gap-1" aria-label="学生端主导航">
              {STUDENT_NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                return (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    className={({ isActive }) =>
                      cn(
                        'inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors duration-150',
                        isActive
                          ? 'bg-[var(--brand-tint)] text-[var(--brand-ink)] ring-1 ring-[var(--brand-border)]'
                          : 'text-[var(--ink-secondary)] hover:bg-slate-900/[0.04] hover:text-[var(--ink-primary)]',
                      )
                    }
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span>{item.mobileLabel}</span>
                  </NavLink>
                );
              })}
            </nav>

            <div className="flex items-center gap-2">
              {user && (
                <span className="max-w-[120px] truncate text-xs font-medium text-[var(--ink-secondary)]">
                  {user.username}
                </span>
              )}
              <button
                type="button"
                disabled={logoutMutation.isPending}
                onClick={() => logoutMutation.mutate()}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-50 cursor-pointer"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>{logoutMutation.isPending ? '退出中…' : '退出登录'}</span>
              </button>
            </div>
          </div>
        </header>

        <main className="mx-auto w-full max-w-4xl flex-1 px-6 pt-6 pb-12">
          <PageTransition key={location.pathname} className="overflow-visible">
            <Outlet />
          </PageTransition>
        </main>
      </div>
    );
  }

  /* ==================== 手机竖屏（< 768px）：吸顶顶栏 + 底部 3 栏 Tab ==================== */
  return (
    <div className="flex min-h-screen w-full flex-col overflow-x-clip bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-2.5 border-b border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-3.5 backdrop-blur-md">
        {mobileMeta.isDetail ? (
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              aria-label="返回作业列表"
              onClick={() => navigate('/student/assignments')}
              className="inline-flex h-10 w-10 -ml-1.5 items-center justify-center rounded-lg text-[var(--ink-primary)] active:scale-95 hover:bg-slate-900/[0.045] cursor-pointer"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
            <span className="truncate font-display text-[15px] font-semibold tracking-tight text-[var(--ink-primary)]">
              {mobileMeta.title}
            </span>
          </div>
        ) : (
          <BrandLockup size="sm" className="min-w-0 flex-1" />
        )}

        {user && (
          <NavLink
            to="/student/profile"
            aria-label={`学生账号 ${user.username}`}
            className="inline-flex max-w-[132px] shrink-0 items-center gap-1.5 rounded-full border border-[var(--brand-border)] bg-[var(--brand-tint)] px-2.5 py-1 text-xs font-medium text-[var(--brand-ink)] active:scale-95"
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--brand)]" aria-hidden="true" />
            <span className="truncate">{user.username}</span>
          </NavLink>
        )}
      </header>

      <main className="mx-auto w-full max-w-4xl flex-1 px-4 pt-4 pb-[calc(6rem+env(safe-area-inset-bottom))]">
        <PageTransition key={location.pathname} className="overflow-visible">
          <Outlet />
        </PageTransition>
      </main>

      <nav
        aria-label="底部导航"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-[var(--border-default)] bg-[var(--bg-surface)]/96 pb-[env(safe-area-inset-bottom)] backdrop-blur-md"
      >
        <div className="mx-auto grid max-w-md grid-cols-3">
          {STUDENT_NAV_ITEMS.map((tab) => {
            const Icon = tab.icon;
            return (
              <NavLink
                key={tab.to}
                to={tab.to}
                className={({ isActive }) =>
                  cn(
                    'relative flex min-h-[58px] flex-col items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-medium transition-transform duration-100 active:scale-[0.95]',
                    isActive ? 'text-[var(--brand)]' : 'text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]',
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    {isActive && (
                      <span
                        className="absolute top-0 left-1/2 h-[2.5px] w-8 -translate-x-1/2 rounded-b-full bg-[var(--brand)]"
                        aria-hidden="true"
                      />
                    )}
                    <Icon className={cn('h-5 w-5', isActive && 'stroke-[2.2]')} />
                    <span>{tab.mobileLabel}</span>
                  </>
                )}
              </NavLink>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
