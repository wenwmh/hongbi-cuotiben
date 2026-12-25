import { useRef, useState } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import { ChevronDown, CircleUserRound, Keyboard, KeyRound, LogOut, Search, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { PasswordDialog } from '@/features/settings/PasswordDialog';
import { api, ApiError, clearUndoTokens } from '@/lib/api';
import { announceSessionChange, resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { cn } from '@/components/ui/primitives';
import { BrandLockup } from '@/components/BrandLockup';
import { RouteSoftTransition, TRANSITION_SNAPPY } from '@/components/ui/motion';
import { CommandPalette, ShortcutsHelpDialog } from '@/components/ui/command-palette';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useToast } from './providers';

/** 教师端三个一级栏目：案头态只保留这三条清晰路径。 */
const PRIMARY_NAV = [
  { to: '/batches', label: '作业与阅卷', matches: (p: string) => p === '/batches' || p.startsWith('/batches/') },
  {
    to: '/papers',
    label: '题库与错题',
    matches: (p: string) =>
      p === '/papers' || p.startsWith('/papers/') || p === '/mistakes' || p.startsWith('/mistakes/'),
  },
  { to: '/classes', label: '班级', matches: (p: string) => p === '/classes' || p.startsWith('/classes/') },
] as const;

const FULLSCREEN_ROUTE_PATTERNS = [/^\/batches\/[^/]+\/submissions\/[^/]+$/, /^\/papers\/[^/]+$/];

export function AppShell() {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const reducedMotion = useReducedMotion();
  const accountTrigger = useRef<HTMLButtonElement>(null);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const { setCommandPaletteOpen, setShortcutsHelpOpen } = useWorkbenchStore();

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
  const isAdmin = user?.role === 'admin';

  const isFullscreenWorkbench = FULLSCREEN_ROUTE_PATTERNS.some((re) => re.test(location.pathname));
  const libraryTab = new URLSearchParams(location.search).get('tab');
  const showPapers = libraryTab === 'papers' || libraryTab === 'search';

  const showLibrarySwitch =
    location.pathname === '/papers' ||
    location.pathname.startsWith('/papers/') ||
    location.pathname === '/mistakes' ||
    location.pathname.startsWith('/mistakes/');

  // 同批次内详情与单卷审阅共享 BatchLayout 的单一 SSE 连接，切换时不卸载 BatchLayout。
  const batchRouteMatch = location.pathname.match(/^\/batches\/[^/]+/);
  const routeSwapKey = batchRouteMatch ? batchRouteMatch[0] : location.pathname;

  return (
    <div className="print-flow flex h-dvh w-full flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      {!isFullscreenWorkbench && (
        <header
          data-slot="teacher-desk-bar"
          className="no-print relative z-30 flex h-[52px] shrink-0 items-center border-b border-[var(--border-default)] bg-[var(--bg-surface)]"
        >
          <div className="mx-auto flex w-full min-w-0 max-w-[1120px] items-center gap-1.5 sm:gap-4 px-2.5 sm:px-6">
            <div className="flex min-w-0 shrink-0 items-center">
              <BrandLockup size="sm" compactBelow="md" />
            </div>

            <nav
              aria-label="教师端主导航"
              className="flex min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:gap-1"
            >
              {PRIMARY_NAV.map((item) => {
                const active = item.matches(location.pathname);
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'relative inline-flex h-[52px] shrink-0 items-center px-1.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)]/75 sm:px-3.5 sm:text-[13px]',
                      active
                        ? 'text-[var(--brand-ink)]'
                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    <span className="whitespace-nowrap">{item.label}</span>
                    {active && (
                      <motion.span
                        layoutId={reducedMotion ? undefined : 'teacher-primary-nav-indicator'}
                        transition={reducedMotion ? { duration: 0 } : TRANSITION_SNAPPY}
                        data-slot="nav-active-indicator"
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-1.5 bottom-0 h-[2px] bg-[var(--brand)] sm:inset-x-3.5"
                      />
                    )}
                  </Link>
                );
              })}
            </nav>

            <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
              <Link
                to="/settings"
                aria-current={location.pathname === '/settings' ? 'page' : undefined}
                aria-label="教学偏好"
                title="教学偏好"
                className="inline-flex h-11 min-w-11 items-center justify-center gap-1.5 rounded-[4px] px-2 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] aria-[current=page]:bg-[var(--brand-tint)] aria-[current=page]:text-[var(--brand-ink)] sm:h-8"
              >
                <SlidersHorizontal className="h-4 w-4" />
                <span className="hidden md:inline">教学偏好</span>
              </Link>
              <button
                type="button"
                onClick={() => setCommandPaletteOpen(true)}
                title="快捷跳转 (Ctrl/⌘ + K)"
                aria-label="快捷跳转"
                className="inline-flex h-8 max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:justify-center items-center gap-1.5 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <Search className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden lg:inline">快捷跳转</span>
                <kbd className="hidden rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1 font-mono-data text-[10px] text-[var(--ink-muted)] lg:inline">
                  ⌘K
                </kbd>
              </button>

              <button
                type="button"
                onClick={() => setShortcutsHelpOpen(true)}
                title="快捷键速查 (?)"
                aria-label="快捷键速查"
                className="hidden h-8 w-8 items-center justify-center rounded-[4px] text-[var(--ink-muted)] transition-colors hover:bg-slate-900/[0.045] hover:text-[var(--ink-primary)] cursor-pointer sm:inline-flex"
              >
                <Keyboard className="h-4 w-4" />
              </button>

              {isAdmin && (
                <button
                  type="button"
                  onClick={() => navigate('/admin/overview')}
                  aria-label="管理后台"
                  title="返回管理后台"
                  className="inline-flex h-8 max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:justify-center items-center gap-1.5 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-2 text-xs font-medium text-[var(--brand-ink)] transition-colors hover:bg-[var(--brand)]/10 cursor-pointer"
                >
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[var(--brand)]" />
                  <span className="hidden sm:inline">管理后台</span>
                </button>
              )}

              {user && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      ref={accountTrigger}
                      type="button"
                      aria-label={`账号菜单 ${user.username}`}
                      className="inline-flex h-8 max-sm:min-h-11 max-sm:min-w-11 max-sm:justify-center max-w-[6.75rem] items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] cursor-pointer sm:max-w-[9.5rem] sm:gap-1.5"
                    >
                      <CircleUserRound className="h-4 w-4 sm:hidden" />
                      <span className="hidden truncate sm:inline">{user.username}</span>
                      <ChevronDown className="hidden h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] sm:block" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    className="min-w-[188px] max-sm:[&_[role=menuitem]]:min-h-11"
                    onCloseAutoFocus={(event) => { if (passwordOpen) event.preventDefault(); }}
                  >
                    <DropdownMenuLabel>
                      <span className="block max-w-44 truncate sm:hidden">{user.username}</span>
                      {isAdmin ? '管理员（教学视角）' : '教师工作台'}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => navigate('/settings')}>
                      <SlidersHorizontal className="h-3.5 w-3.5" />
                      教学偏好
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setPasswordOpen(true)}>
                      <KeyRound className="h-3.5 w-3.5" />
                      修改密码
                    </DropdownMenuItem>
                    {isAdmin && (
                      <DropdownMenuItem onSelect={() => navigate('/admin/overview')}>
                        <ShieldCheck className="h-3.5 w-3.5" />
                        返回管理后台
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      destructive
                      disabled={logoutMutation.isPending}
                      onSelect={() => logoutMutation.mutate()}
                    >
                      <LogOut className="h-3.5 w-3.5" />
                      {logoutMutation.isPending ? '退出中…' : '退出登录'}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
          </div>
        </header>
      )}

      {!isFullscreenWorkbench && showLibrarySwitch && (
        <nav
          aria-label="题库与错题子导航"
          className="no-print flex min-h-9 max-sm:min-h-[44px] shrink-0 items-center border-b border-[var(--border-default)] bg-[var(--bg-subtle)] py-0.5"
        >
          <div className="mx-auto flex w-full min-w-0 max-w-[1120px] items-center gap-1.5 px-2.5 sm:px-6">
            {[
              {
                to: '/papers',
                label: '题库',
                active: location.pathname === '/papers' && !showPapers,
              },
              {
                to: '/papers?tab=papers',
                label: '试卷',
                active: location.pathname === '/papers' && showPapers,
              },
              {
                to: '/mistakes',
                label: '班级高频错题',
                active: location.pathname.startsWith('/mistakes'),
              },
            ].map((sub) => (
              <Link
                key={sub.to}
                to={sub.to}
                aria-current={sub.active ? 'page' : undefined}
                className={cn(
                  'relative inline-flex min-h-7 max-sm:min-h-[40px] items-center rounded-[4px] px-2.5 text-xs font-medium transition-colors',
                  sub.active
                    ? 'text-[var(--brand-ink)]'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                )}
              >
                {sub.active && (
                  <motion.span
                    layoutId={reducedMotion ? undefined : 'teacher-library-subnav-indicator'}
                    transition={reducedMotion ? { duration: 0 } : TRANSITION_SNAPPY}
                    data-slot="subnav-active-indicator"
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xs"
                  />
                )}
                <span className="relative z-10">{sub.label}</span>
              </Link>
            ))}
          </div>
        </nav>
      )}

      <main className="print-flow flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <RouteSoftTransition
          swapKey={routeSwapKey}
          className="print-flow flex min-h-0 flex-1 flex-col overflow-hidden print:!transform-none"
        >
          <Outlet />
        </RouteSoftTransition>
      </main>
      <CommandPalette />
      {user && (
        <PasswordDialog key={user.id} open={passwordOpen} onClose={() => setPasswordOpen(false)} trigger={accountTrigger} />
      )}
      <ShortcutsHelpDialog />
    </div>
  );
}
