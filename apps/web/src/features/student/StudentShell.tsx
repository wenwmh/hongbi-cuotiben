import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, BookMarked, ClipboardList, LogOut, UserRound } from 'lucide-react';
import { api, ApiError, clearUndoTokens } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { announceSessionChange, resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { cn } from '@/components/ui/primitives';
import { useToast } from '@/app/providers';

const STUDENT_TABS = [
  { to: '/student/assignments', label: '作业', icon: ClipboardList },
  { to: '/student/mistakes', label: '错题本', icon: BookMarked },
  { to: '/student/profile', label: '我的', icon: UserRound },
] as const;

function resolveMobileTitle(pathname: string): { title: string; isDetail: boolean } {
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
  const brand = useBrand();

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
  const mobileMeta = resolveMobileTitle(location.pathname);

  return (
    <div className="flex min-h-screen w-full flex-col overflow-x-clip bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      {/* 手机竖屏吸顶顶栏（< 768px） */}
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-3.5 backdrop-blur-md md:hidden">
        <div className="flex min-w-0 items-center gap-2.5">
          {mobileMeta.isDetail ? (
            <button
              type="button"
              aria-label="返回作业列表"
              onClick={() => navigate('/student/assignments')}
              className="inline-flex h-11 w-11 -ml-1.5 items-center justify-center rounded-xl text-[var(--ink-primary)] active:scale-95 hover:bg-black/5 cursor-pointer"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
          ) : (
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--brand)] font-display text-sm font-bold text-white shadow-2xs">
              {brand.mark}
            </div>
          )}
          <span className="truncate font-display text-[16px] font-semibold tracking-tight text-[var(--ink-primary)]">
            {mobileMeta.title}
          </span>
        </div>

        {user && (
          <NavLink
            to="/student/profile"
            aria-label={`学生账号 ${user.username}`}
            className="inline-flex max-w-[136px] items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--ink-secondary)] active:scale-95"
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--verdict-correct)]" aria-hidden="true" />
            <span className="truncate">{user.username}</span>
          </NavLink>
        )}
      </header>

      {/* 平板 / 桌面清爽顶部导航条（>= 768px） */}
      <header className="sticky top-0 z-30 hidden h-15 border-b border-[var(--border-default)] bg-[var(--bg-surface)]/95 backdrop-blur-md md:block">
        <div className="mx-auto flex h-full w-full max-w-4xl items-center justify-between gap-4 px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--brand)] font-display text-sm font-bold text-white shadow-2xs">
              {brand.mark}
            </div>
            <div className="min-w-0 leading-tight">
              <p className="truncate font-display text-[15px] font-semibold tracking-tight text-[var(--ink-primary)]">
                {brand.name} <span className="font-sans text-xs font-normal text-[var(--ink-muted)]">学生端</span>
              </p>
            </div>
          </div>

          <nav className="flex items-center gap-1" aria-label="学生端主导航">
            {STUDENT_TABS.map((tab) => {
              const Icon = tab.icon;
              return (
                <NavLink
                  key={tab.to}
                  to={tab.to}
                  className={({ isActive }) =>
                    cn(
                      'relative inline-flex h-10 items-center gap-2 rounded-lg px-3.5 text-sm font-medium transition-colors duration-150',
                      isActive
                        ? 'bg-[var(--brand-tint)] text-[var(--brand)]'
                        : 'text-[var(--ink-secondary)] hover:bg-black/[0.04] hover:text-[var(--ink-primary)]',
                    )
                  }
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{tab.label}</span>
                </NavLink>
              );
            })}
          </nav>

          <div className="flex items-center gap-2.5">
            {user && (
              <span className="max-w-[140px] truncate text-xs font-medium text-[var(--ink-secondary)]">
                {user.username}
              </span>
            )}
            <button
              type="button"
              disabled={logoutMutation.isPending}
              onClick={() => logoutMutation.mutate()}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-50 cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>{logoutMutation.isPending ? '退出中…' : '退出登录'}</span>
            </button>
          </div>
        </div>
      </header>

      {/* 主内容区：手机端底部留足间距（pb-24 + safe-area）绝不被底栏遮挡 */}
      <main className="mx-auto w-full max-w-4xl flex-1 px-4 pt-4 pb-[calc(6rem+env(safe-area-inset-bottom))] md:px-6 md:pt-6 md:pb-12">
        <Outlet />
      </main>

      {/* 手机竖屏底部固定 3 栏 Tab 导航（< 768px） */}
      <nav
        aria-label="底部导航"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-[var(--border-default)] bg-[var(--bg-surface)]/96 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden"
      >
        <div className="mx-auto grid max-w-md grid-cols-3">
          {STUDENT_TABS.map((tab) => {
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
                    <span>{tab.label}</span>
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
