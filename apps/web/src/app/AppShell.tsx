import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Keyboard, LogOut, Search, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { api, ApiError, clearUndoTokens } from '@/lib/api';
import { announceSessionChange, resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { cn } from '@/components/ui/primitives';
import { BrandLockup } from '@/components/BrandLockup';
import { PageTransition } from '@/components/ui/motion';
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

  /** 批次详情 ↔ 审卷切换时保持同一 key，避免 BatchLayout 重连 SSE。 */
  const transitionKey =
    location.pathname.match(/^\/batches\/[^/]+/)?.[0] ?? location.pathname;

  const isFullscreenWorkbench = FULLSCREEN_ROUTE_PATTERNS.some((re) => re.test(location.pathname));

  // 双栏审卷 / 试卷校对：100% 视口交给工作台，但仍挂载命令面板与快捷键帮助。
  if (isFullscreenWorkbench) {
    return (
      <div className="print-flow h-dvh w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
        <PageTransition key={transitionKey} className="h-full">
          <Outlet />
        </PageTransition>
        <CommandPalette />
        <ShortcutsHelpDialog />
      </div>
    );
  }

  const showLibrarySwitch =
    location.pathname === '/papers' ||
    location.pathname.startsWith('/papers/') ||
    location.pathname === '/mistakes' ||
    location.pathname.startsWith('/mistakes/');

  return (
    <div className="print-flow flex h-dvh w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      <header
        data-slot="teacher-desk-bar"
        className="no-print relative z-30 flex h-[52px] shrink-0 items-center gap-1.5 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 sm:gap-4 sm:px-5"
      >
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
                  'relative inline-flex h-[52px] shrink-0 items-center px-1.5 text-xs font-medium transition-colors duration-150 sm:px-3.5 sm:text-[13px]',
                  active
                    ? 'text-[var(--brand-ink)]'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                )}
              >
                <span className="whitespace-nowrap">{item.label}</span>
                {active && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-1.5 bottom-0 h-[2px] bg-[var(--brand)] sm:inset-x-3.5"
                  />
                )}
              </Link>
            );
          })}
        </nav>

        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            title="快捷跳转 (Ctrl/⌘ + K)"
            aria-label="快捷跳转"
            className="inline-flex h-7 items-center gap-1.5 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] cursor-pointer sm:h-8 sm:px-2"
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
              className="inline-flex h-7 items-center gap-1.5 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 text-xs font-medium text-[var(--brand-ink)] transition-colors hover:bg-[var(--brand)]/10 cursor-pointer sm:h-8 sm:px-2"
            >
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[var(--brand)]" />
              <span className="hidden sm:inline">管理后台</span>
            </button>
          )}

          {user && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`账号菜单 ${user.username}`}
                  className="inline-flex h-7 max-w-[5.25rem] items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] cursor-pointer sm:h-8 sm:max-w-[9.5rem] sm:gap-1.5 sm:px-2"
                >
                  <span className="truncate">{user.username}</span>
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[188px]">
                <DropdownMenuLabel>
                  {isAdmin ? '管理员（教学视角）' : '教师工作台'}
                </DropdownMenuLabel>
                <DropdownMenuItem onSelect={() => navigate('/settings')}>
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  教学偏好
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
      </header>

      {showLibrarySwitch && (
        <div className="no-print flex h-9 shrink-0 items-center gap-1 border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 sm:px-5">
          <Link
            to="/papers"
            aria-current={location.pathname.startsWith('/papers') ? 'page' : undefined}
            className={cn(
              'rounded-[3px] px-2 py-0.5 text-xs font-medium transition-colors',
              location.pathname.startsWith('/papers')
                ? 'text-[var(--brand-ink)]'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
            )}
          >
            试卷库
          </Link>
          <span className="text-[var(--border-strong)]" aria-hidden="true">
            ·
          </span>
          <Link
            to="/mistakes"
            aria-current={location.pathname.startsWith('/mistakes') ? 'page' : undefined}
            className={cn(
              'rounded-[3px] px-2 py-0.5 text-xs font-medium transition-colors',
              location.pathname.startsWith('/mistakes')
                ? 'text-[var(--brand-ink)]'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
            )}
          >
            错题池
          </Link>
        </div>
      )}

      <main className="print-flow flex min-w-0 flex-1 flex-col overflow-hidden">
        <PageTransition key={transitionKey}>
          <Outlet />
        </PageTransition>
      </main>
      <CommandPalette />
      <ShortcutsHelpDialog />
    </div>
  );
}
