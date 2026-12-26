import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import { ArrowLeft, BookMarked, ClipboardList, LogOut, UserRound } from 'lucide-react';
import { api, ApiError, clearUndoTokens } from '@/lib/api';
import { announceSessionChange, resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { cn } from '@/components/ui/primitives';
import { BrandLockup } from '@/components/BrandLockup';
import { RouteSoftTransition, TRANSITION_SNAPPY } from '@/components/ui/motion';
import { useToast } from '@/app/providers';

const STUDENT_CENTER_NAV = [
  { to: '/student/assignments', label: '我的作业', icon: ClipboardList },
  { to: '/student/mistakes', label: '个人错题本', icon: BookMarked },
] as const;

const STUDENT_MOBILE_TABS = [
  { to: '/student/assignments', mobileLabel: '作业', icon: ClipboardList },
  { to: '/student/mistakes', mobileLabel: '错题本', icon: BookMarked },
  { to: '/student/profile', mobileLabel: '我的', icon: UserRound },
] as const;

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
  const inMistakes = location.pathname.startsWith('/student/mistakes');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const reducedMotion = useReducedMotion();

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

  return (
    <div className="print-flow flex h-dvh w-full flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      {/* 桌面 / 平板（>= 768px）：无侧栏的 52px 轻顶栏练习册壳层 */}
      <header
        data-slot="student-desktop-bar"
        className="no-print hidden h-[52px] shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-surface)] md:block"
      >
        <div className="mx-auto flex h-full w-full max-w-5xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex min-w-0 shrink-0 items-center">
            <BrandLockup roleLabel="学生空间" size="sm" />
          </div>

          <nav aria-label="学生端主导航" className="flex min-w-0 items-center gap-1">
            {STUDENT_CENTER_NAV.map((item) => {
              const Icon = item.icon;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={({ isActive }) =>
                    cn(
                      'relative inline-flex h-[52px] items-center gap-1.5 px-3 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)]/55',
                      isActive
                        ? 'text-[var(--brand-ink)]'
                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      <Icon
                        className={cn(
                          'h-4 w-4 shrink-0',
                          isActive ? 'text-[var(--brand)]' : 'text-[var(--ink-muted)]',
                        )}
                      />
                      <span className="whitespace-nowrap">{item.label}</span>
                      {isActive && (
                        <motion.span
                          layoutId={reducedMotion ? undefined : 'student-desktop-nav-indicator'}
                          transition={reducedMotion ? { duration: 0 } : TRANSITION_SNAPPY}
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-x-3 bottom-0 h-[2px] bg-[var(--brand)]"
                        />
                      )}
                    </>
                  )}
                </NavLink>
              );
            })}
          </nav>

          <div className="flex shrink-0 items-center gap-1.5">
            <NavLink
              to="/student/profile"
              title={user ? `${user.username} · 班级与账号` : '班级与账号'}
              className={({ isActive }) =>
                cn(
                  'inline-flex h-8 items-center gap-1.5 rounded-[4px] border px-2.5 text-xs font-medium transition-colors duration-150',
                  isActive
                    ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                    : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
                )
              }
            >
              <UserRound className="h-3.5 w-3.5 shrink-0" />
              <span>班级与账号</span>
            </NavLink>
            <button
              type="button"
              disabled={logoutMutation.isPending}
              onClick={() => logoutMutation.mutate()}
              title="退出登录"
              aria-label="退出登录"
              className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-50 cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>{logoutMutation.isPending ? '退出中…' : '退出登录'}</span>
            </button>
          </div>
        </div>
      </header>

      {/* 手机竖屏（< 768px）：安全区叠加外层 + 独立 48px 内容行，防止 iOS 刘海屏挤压坍缩 */}
      <header
        data-slot="student-mobile-bar"
        className="no-print sticky top-0 z-30 shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-surface)]/95 pt-[env(safe-area-inset-top)] backdrop-blur-md md:hidden"
      >
        <div className="flex h-12 items-center justify-between gap-2 px-3.5">
          {mobileMeta.isDetail ? (
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                aria-label="返回作业列表"
                onClick={() => navigate('/student/assignments')}
                className="inline-flex h-9 w-9 -ml-1.5 items-center justify-center rounded-[4px] text-[var(--ink-primary)] active:scale-95 hover:bg-slate-900/[0.045] cursor-pointer"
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
              className="font-mono-data inline-flex max-w-[140px] shrink-0 items-center rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--ink-primary)] active:scale-95"
            >
              <span className="truncate">{user.username}</span>
            </NavLink>
          )}
        </div>
      </header>

      {/* 单一共享滚动主体：桌面与手机缩放或 Ctrl+P 打印时绝不卸载 <Outlet />，且路由切换不触发整页上浮 */}
      <main className="print-flow flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-clip scroll-pb-20">
        <RouteSoftTransition
          swapKey={location.pathname}
          className={inMistakes
            ? 'print-flow min-h-0 flex-1 pb-[calc(5rem+env(safe-area-inset-bottom))] md:pb-0'
            : 'print-flow mx-auto w-full max-w-4xl flex-1 px-4 pt-4 pb-[calc(6rem+env(safe-area-inset-bottom))] md:max-w-5xl md:px-8 md:py-7'}
        >
          <Outlet />
        </RouteSoftTransition>
      </main>

      {/* 手机竖屏底部 3 栏固定导航（打印态隐藏） */}
      <nav
        aria-label="底部导航"
        className="no-print fixed inset-x-0 bottom-0 z-30 border-t border-[var(--border-default)] bg-[var(--bg-surface)]/96 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden"
      >
        <div className="mx-auto grid max-w-md grid-cols-3">
          {STUDENT_MOBILE_TABS.map((tab) => {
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
                      <motion.span
                        layoutId={reducedMotion ? undefined : 'student-mobile-tab-indicator'}
                        transition={reducedMotion ? { duration: 0 } : TRANSITION_SNAPPY}
                        className="absolute top-0 left-1/2 h-[2px] w-8 -translate-x-1/2 rounded-b-full bg-[var(--brand)]"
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
