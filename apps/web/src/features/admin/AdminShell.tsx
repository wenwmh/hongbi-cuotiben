import { useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import {
  ArrowLeftRight,
  Cpu,
  GraduationCap,
  LayoutDashboard,
  LogOut,
  PanelLeftClose,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { api, ApiError, clearUndoTokens } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { announceSessionChange, resetQueryClientForSession } from '@/lib/sessionChanges';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { Badge, cn } from '@/components/ui/primitives';
import { BrandLockup } from '@/components/BrandLockup';
import { EASE_EDITORIAL, PageTransition } from '@/components/ui/motion';
import { IconButton } from '@/components/ui/icon-button';
import { CommandPalette, ShortcutsHelpDialog } from '@/components/ui/command-palette';
import { useToast } from '@/app/providers';

const ADMIN_NAV_ITEMS = [
  { to: '/admin/overview', label: '站点总览', icon: LayoutDashboard },
  { to: '/admin/engines', label: 'AI 引擎中心', icon: Cpu },
  { to: '/admin/users', label: '账号与角色', icon: Users },
  { to: '/admin/classes', label: '全站班级巡检', icon: GraduationCap },
  { to: '/admin/system', label: '系统与安全', icon: ShieldCheck },
] as const;

const NARROW_DESKTOP_BP = 1280;

export function AdminShell() {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const brand = useBrand();
  const reducedMotion = useReducedMotion();
  const { sidebarCollapsed, setSidebarCollapsed } = useWorkbenchStore();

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

  const autoCollapsed = isNarrowViewport;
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
          effectiveCollapsed ? 'w-14' : 'w-[228px]',
        )}
      >
        {/* 顶部 56px 统一品牌锁 */}
        <div
          className={cn(
            'flex h-14 items-center border-b border-[var(--border-default)]',
            effectiveCollapsed ? 'justify-center px-1.5' : 'justify-between gap-2 px-3',
          )}
        >
          {effectiveCollapsed && !isNarrowViewport ? (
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
            <BrandLockup
              roleLabel="管理员端"
              size="sm"
              collapsed={effectiveCollapsed}
              className="min-w-0 flex-1"
            />
          )}

          {!effectiveCollapsed && !isNarrowViewport && (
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

        {/* 管理员端 5 项主导航 */}
        <nav className="flex-1 space-y-1 overflow-y-auto px-2 py-3" aria-label="管理员端主导航">
          {ADMIN_NAV_ITEMS.map((item) => {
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
                      ? 'bg-[var(--bg-surface)] text-[var(--brand-ink)] shadow-2xs ring-1 ring-[var(--border-default)]'
                      : 'text-[var(--ink-secondary)] hover:bg-slate-900/[0.04] hover:text-[var(--ink-primary)]',
                    effectiveCollapsed && 'justify-center px-0',
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    {isActive && (
                      <motion.span
                        layoutId={reducedMotion ? undefined : 'admin-nav-active-rail'}
                        transition={reducedMotion ? { duration: 0 } : { duration: 0.2, ease: EASE_EDITORIAL }}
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
                    {!effectiveCollapsed && <span className="truncate">{item.label}</span>}
                  </>
                )}
              </NavLink>
            );
          })}
        </nav>

        {/* 底部：低调克制的教师工作台切换 + 账号身份 + 退出登录 */}
        <div className="space-y-1.5 border-t border-[var(--border-default)] p-2.5">
          <button
            type="button"
            onClick={() => navigate('/batches')}
            title="切换至教师工作台"
            aria-label="切换至教师工作台"
            className={cn(
              'flex min-h-8 w-full items-center gap-2 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)]/85 px-2.5 py-1.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--brand-border)] hover:bg-[var(--brand-tint)]/60 hover:text-[var(--brand-ink)] cursor-pointer',
              effectiveCollapsed && 'justify-center px-0',
            )}
          >
            <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" />
            {!effectiveCollapsed && <span className="truncate">切换至教师工作台</span>}
          </button>

          {!effectiveCollapsed && user && (
            <div className="flex items-center justify-between gap-2 px-1 pt-1">
              <div className="min-w-0">
                <p className="truncate text-xs font-medium text-[var(--ink-primary)]">{user.username}</p>
                <p className="text-[11px] text-[var(--ink-muted)]">系统治理空间</p>
              </div>
              <Badge tone="brand">管理员</Badge>
            </div>
          )}

          <button
            type="button"
            disabled={logoutMutation.isPending}
            onClick={() => logoutMutation.mutate()}
            title="退出登录"
            className={cn(
              'flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-slate-900/[0.045] hover:text-[var(--ink-primary)] disabled:opacity-50 cursor-pointer',
              effectiveCollapsed && 'justify-center px-0',
            )}
          >
            <LogOut className="h-4 w-4 shrink-0" />
            {!effectiveCollapsed && <span>{logoutMutation.isPending ? '退出中…' : '退出登录'}</span>}
          </button>
        </div>
      </aside>

      <main className="print-flow flex min-w-0 flex-1 flex-col overflow-hidden">
        <PageTransition key={location.pathname}>
          <Outlet />
        </PageTransition>
      </main>
      <CommandPalette />
      <ShortcutsHelpDialog />
    </div>
  );
}
