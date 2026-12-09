import { useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import {
  ClipboardCheck,
  FileCode2,
  BookmarkCheck,
  Users,
  SlidersHorizontal,
  ShieldCheck,
  PanelLeftClose,
  PanelLeftOpen,
  LogOut,
  Search,
  Keyboard,
} from 'lucide-react';
import { api, ApiError, clearUndoTokens } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { announceSessionChange, resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { cn, Badge } from '@/components/ui/primitives';
import { EASE_EDITORIAL, PageTransition } from '@/components/ui/motion';
import { IconButton } from '@/components/ui/icon-button';
import { CommandPalette, ShortcutsHelpDialog } from '@/components/ui/command-palette';
import { useToast } from './providers';

const NAV_ITEMS = [
  { to: '/batches', label: '阅卷台', icon: ClipboardCheck },
  { to: '/papers', label: '试卷与题库', icon: FileCode2 },
  { to: '/mistakes', label: '错题本', icon: BookmarkCheck },
  { to: '/classes', label: '班级管理', icon: Users },
  { to: '/settings', label: '模型与设置', icon: SlidersHorizontal },
];

const NARROW_DESKTOP_BP = 1280;

export function AppShell() {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const brand = useBrand();
  const reducedMotion = useReducedMotion();
  const {
    sidebarCollapsed,
    setSidebarCollapsed,
    setCommandPaletteOpen,
    setShortcutsHelpOpen,
  } = useWorkbenchStore();

  const [isNarrowViewport, setIsNarrowViewport] = useState(
    () => typeof window !== 'undefined' && window.innerWidth <= NARROW_DESKTOP_BP,
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setIsNarrowViewport(window.innerWidth <= NARROW_DESKTOP_BP);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    staleTime: 60_000,
    retry: false,
  });

  // 双栏阅卷核对页或三栏试卷 LaTeX 校对页自动折叠导航栏
  const isFullscreenWorkbench =
    /^\/batches\/[^/]+\/submissions\/[^/]+$/.test(location.pathname) ||
    /^\/papers\/[^/]+$/.test(location.pathname);
  const autoCollapsed = isFullscreenWorkbench || isNarrowViewport;
  const previousAutoCollapsed = useRef(autoCollapsed);
  useEffect(() => {
    previousAutoCollapsed.current = autoCollapsed;
  }, [autoCollapsed]);
  const animateSidebar = previousAutoCollapsed.current === autoCollapsed;
  const effectiveCollapsed = autoCollapsed || sidebarCollapsed;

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
  const expandSidebarButtonRef = useRef<HTMLButtonElement>(null);
  const collapseSidebarButtonRef = useRef<HTMLButtonElement>(null);
  const collapseSidebar = () => {
    setSidebarCollapsed(true);
    window.setTimeout(() => expandSidebarButtonRef.current?.focus(), 0);
  };
  const expandSidebar = () => {
    setSidebarCollapsed(false);
    window.setTimeout(() => collapseSidebarButtonRef.current?.focus(), 0);
  };

  return (
    <div className="print-flow flex h-screen w-screen overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      <aside
        className={cn(
          'no-print flex h-full shrink-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-sidebar)]',
          animateSidebar && 'transition-[width] duration-200 ease-[var(--ease-editorial)]',
          effectiveCollapsed ? 'w-14' : 'w-[220px]',
        )}
      >
        <div
          className={cn(
            'flex h-14 items-center border-b border-[var(--border-default)]',
            effectiveCollapsed ? 'justify-center px-1.5' : 'justify-between px-3',
          )}
        >
          <div className="flex items-center gap-2.5 overflow-hidden">
            {effectiveCollapsed && !isFullscreenWorkbench && !isNarrowViewport ? (
              <IconButton
                ref={expandSidebarButtonRef}
                aria-label="展开侧边栏"
                tooltip="展开侧边栏"
                size="md"
                onClick={expandSidebar}
                className="h-8 w-8 rounded-lg bg-[var(--brand)] font-display text-sm font-bold text-white shadow-xs hover:bg-[var(--brand-hover)] hover:text-white"
              >
                {brand.mark}
              </IconButton>
            ) : (
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--brand)] font-display text-sm font-bold text-white shadow-xs">
                {brand.mark}
              </div>
            )}
            {!effectiveCollapsed && (
              <div className="min-w-0">
                <p
                  title={brand.name}
                  className="truncate font-display text-[15px] font-semibold leading-tight tracking-tight text-[var(--ink-primary)]"
                >
                  {brand.name}
                </p>
                <p title={brand.slogan} className="truncate text-[11px] text-[var(--ink-muted)]">
                  {brand.slogan}
                </p>
              </div>
            )}
          </div>
          {!effectiveCollapsed && !isFullscreenWorkbench && !isNarrowViewport && (
            <IconButton
              ref={collapseSidebarButtonRef}
              aria-label="折叠侧边栏"
              tooltip="折叠侧边栏"
              onClick={collapseSidebar}
            >
              <PanelLeftClose className="h-4 w-4" />
            </IconButton>
          )}
        </div>

        <nav className="flex-1 space-y-1 overflow-y-auto px-2 py-3" aria-label="主导航">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                title={effectiveCollapsed ? item.label : undefined}
                className={({ isActive }) =>
                  cn(
                    'relative flex items-center gap-2.5 rounded-md px-2.5 py-2 text-[14px] font-medium transition-colors duration-150',
                    isActive
                      ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-2xs ring-1 ring-[var(--border-default)]'
                      : 'text-[var(--ink-secondary)] hover:bg-black/[0.04] hover:text-[var(--ink-primary)]',
                    effectiveCollapsed && 'justify-center px-0',
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    {isActive && (
                      <motion.span
                        layoutId={reducedMotion ? undefined : 'nav-active-rail'}
                        transition={reducedMotion ? { duration: 0 } : { duration: 0.2, ease: EASE_EDITORIAL }}
                        className="pointer-events-none absolute inset-y-1.5 left-0 w-[2.5px] rounded-r bg-[var(--brand)]"
                        aria-hidden="true"
                      />
                    )}
                    <Icon className="h-[18px] w-[18px] shrink-0" />
                    {!effectiveCollapsed && <span className="truncate">{item.label}</span>}
                  </>
                )}
              </NavLink>
            );
          })}

          {user?.role === 'admin' && (
            <NavLink
              to="/admin/users"
              title={effectiveCollapsed ? '用户管理' : undefined}
              className={({ isActive }) =>
                cn(
                  'relative flex items-center gap-2.5 rounded-md px-2.5 py-2 text-[14px] font-medium transition-colors duration-150',
                  isActive
                    ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-2xs ring-1 ring-[var(--border-default)]'
                    : 'text-[var(--ink-secondary)] hover:bg-black/[0.04] hover:text-[var(--ink-primary)]',
                  effectiveCollapsed && 'justify-center px-0',
                )
              }
            >
              {({ isActive }) => (
                <>
                  {isActive && (
                    <motion.span
                      layoutId={reducedMotion ? undefined : 'nav-active-rail'}
                      transition={reducedMotion ? { duration: 0 } : { duration: 0.2, ease: EASE_EDITORIAL }}
                      className="pointer-events-none absolute inset-y-1.5 left-0 w-[2.5px] rounded-r bg-[var(--brand)]"
                      aria-hidden="true"
                    />
                  )}
                  <ShieldCheck className="h-[18px] w-[18px] shrink-0" />
                  {!effectiveCollapsed && <span className="truncate">用户管理</span>}
                </>
              )}
            </NavLink>
          )}
        </nav>

        <div className="space-y-1.5 border-t border-[var(--border-default)] p-2.5">
          <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            title="全局命令面板 (Ctrl/⌘ + K)"
            className={cn(
              'flex min-h-8 w-full items-center justify-between gap-2 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)]/80 px-2.5 py-1.5 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] cursor-pointer',
              effectiveCollapsed && 'justify-center px-0',
            )}
          >
            <span className="flex items-center gap-1.5">
              <Search className="h-3.5 w-3.5 shrink-0" />
              {!effectiveCollapsed && <span>快捷跳转</span>}
            </span>
            {!effectiveCollapsed && (
              <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1 font-mono-data text-[10px] text-[var(--ink-muted)]">
                ⌘K
              </kbd>
            )}
          </button>

          {effectiveCollapsed && (
            <div className="flex justify-center">
              <IconButton
                aria-label="快捷键速查"
                tooltip="快捷键速查 (?)"
                onClick={() => setShortcutsHelpOpen(true)}
              >
                <Keyboard className="h-3.5 w-3.5" />
              </IconButton>
            </div>
          )}

          {!effectiveCollapsed && user && (
            <div className="flex items-center justify-between gap-2 px-1 pt-1">
              <div className="min-w-0">
                <p className="truncate text-xs font-medium text-[var(--ink-primary)]">{user.username}</p>
                <p className="text-[11px] text-[var(--ink-muted)]">
                  {user.role === 'admin' ? '系统管理员' : '教师端'}
                </p>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label="快捷键速查"
                  onClick={() => setShortcutsHelpOpen(true)}
                  title="快捷键速查 (?)"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-black/5 hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <Keyboard className="h-3.5 w-3.5" />
                </button>
                <Badge tone={user.role === 'admin' ? 'info' : 'neutral'}>
                  {user.role === 'admin' ? 'Admin' : '教师'}
                </Badge>
              </div>
            </div>
          )}
          <button
            type="button"
            disabled={logoutMutation.isPending}
            onClick={() => logoutMutation.mutate()}
            title="退出登录"
            className={cn(
              'flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-black/5 hover:text-[var(--ink-primary)] disabled:opacity-50 cursor-pointer',
              effectiveCollapsed && 'justify-center px-0',
            )}
          >
            <LogOut className="h-4 w-4 shrink-0" />
            {!effectiveCollapsed && <span>{logoutMutation.isPending ? '退出中…' : '退出登录'}</span>}
          </button>
        </div>
      </aside>

      <main className="print-flow flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* 保持同批内 Outlet 稳定挂载（按批次元路径定 key），避免详情↔批改台切换时销毁 BatchLayout 重连 SSE */}
        <PageTransition
          key={
            location.pathname.match(/^\/batches\/[^/]+/)?.[0] ?? location.pathname
          }
        >
          <Outlet />
        </PageTransition>
      </main>
      <CommandPalette />
      <ShortcutsHelpDialog />
    </div>
  );
}
