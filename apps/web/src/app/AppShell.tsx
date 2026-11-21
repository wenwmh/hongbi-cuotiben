import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
  Sparkles,
  X,
} from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { cn, Badge, Button } from '@/components/ui/primitives';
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
  const {
    sidebarCollapsed,
    setSidebarCollapsed,
    setCommandPaletteOpen,
    setShortcutsHelpOpen,
    setupBannerDismissed,
    dismissSetupBanner,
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

  const providersQuery = useQuery({
    queryKey: ['providers'],
    queryFn: api.listProviders,
    enabled: Boolean(meQuery.data),
    staleTime: 60_000,
  });

  const showSetupBanner =
    Boolean(meQuery.data) &&
    !setupBannerDismissed &&
    !location.pathname.startsWith('/settings') &&
    providersQuery.isSuccess &&
    (providersQuery.data?.length ?? 0) === 0;

  // 双栏阅卷核对页或三栏试卷 LaTeX 校对页自动折叠导航栏
  const isFullscreenWorkbench =
    /^\/batches\/[^/]+\/submissions\/[^/]+$/.test(location.pathname) ||
    /^\/papers\/[^/]+$/.test(location.pathname);
  const effectiveCollapsed = isFullscreenWorkbench || isNarrowViewport || sidebarCollapsed;

  const logoutMutation = useMutation({
    mutationFn: api.logout,
    onSuccess: () => {
      queryClient.setQueryData(['me'], null);
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
      push('已退出登录', 'info');
      navigate('/login', { replace: true });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 401) {
        queryClient.setQueryData(['me'], null);
        queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
        navigate('/login', { replace: true });
        return;
      }
      push(`退出失败：${(err as Error).message}，请重试`, 'error');
    },
  });

  const user = meQuery.data;

  return (
    <div className="print-flow flex h-screen w-screen overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      <aside
        className={cn(
          'no-print flex h-full shrink-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-sidebar)] transition-[width] duration-200 ease-[var(--ease-editorial)]',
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
                aria-label="展开侧边栏"
                tooltip="展开侧边栏"
                size="md"
                onClick={() => setSidebarCollapsed(false)}
                className="h-8 w-8 rounded-lg bg-[var(--brand)] font-display text-sm font-bold text-white shadow-xs hover:bg-[var(--brand-hover)] hover:text-white"
              >
                题
              </IconButton>
            ) : (
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--brand)] font-display text-sm font-bold text-white shadow-xs">
                题
              </div>
            )}
            {!effectiveCollapsed && (
              <div className="min-w-0">
                <p className="font-display text-[15px] font-semibold leading-tight tracking-tight text-[var(--ink-primary)]">
                  题迹 <span className="font-sans text-[11px] font-normal text-[var(--ink-muted)]">Tiji</span>
                </p>
                <p className="truncate text-[11px] text-[var(--ink-muted)]">整卷直批 · 试卷 LaTeX 题库</p>
              </div>
            )}
          </div>
          {!effectiveCollapsed && !isFullscreenWorkbench && !isNarrowViewport && (
            <IconButton
              aria-label="折叠侧边栏"
              tooltip="折叠侧边栏"
              onClick={() => setSidebarCollapsed(true)}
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
                      ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-2xs ring-1 ring-[var(--border-default)] before:absolute before:inset-y-1.5 before:left-0 before:w-[2.5px] before:rounded-r before:bg-[var(--brand)]'
                      : 'text-[var(--ink-secondary)] hover:bg-black/[0.04] hover:text-[var(--ink-primary)]',
                    effectiveCollapsed && 'justify-center px-0',
                  )
                }
              >
                <Icon className="h-[18px] w-[18px] shrink-0" />
                {!effectiveCollapsed && <span className="truncate">{item.label}</span>}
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
                    ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-2xs ring-1 ring-[var(--border-default)] before:absolute before:inset-y-1.5 before:left-0 before:w-[2.5px] before:rounded-r before:bg-[var(--brand)]'
                    : 'text-[var(--ink-secondary)] hover:bg-black/[0.04] hover:text-[var(--ink-primary)]',
                  effectiveCollapsed && 'justify-center px-0',
                )
              }
            >
              <ShieldCheck className="h-[18px] w-[18px] shrink-0" />
              {!effectiveCollapsed && <span className="truncate">用户管理</span>}
            </NavLink>
          )}
        </nav>

        <div className="space-y-1.5 border-t border-[var(--border-default)] p-2.5">
          <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            title="全局命令面板 (Ctrl/⌘ + K)"
            className={cn(
              'flex w-full items-center justify-between gap-2 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)]/80 px-2.5 py-1.5 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] cursor-pointer',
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
                  onClick={() => setShortcutsHelpOpen(true)}
                  title="快捷键速查 (?)"
                  className="rounded p-1 text-[var(--ink-muted)] hover:bg-black/5 hover:text-[var(--ink-primary)] cursor-pointer"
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
              'flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-black/5 hover:text-[var(--ink-primary)] disabled:opacity-50 cursor-pointer',
              effectiveCollapsed && 'justify-center px-0',
            )}
          >
            <LogOut className="h-4 w-4 shrink-0" />
            {!effectiveCollapsed && <span>{logoutMutation.isPending ? '退出中…' : '退出登录'}</span>}
          </button>
        </div>
      </aside>

      <main className="print-flow flex min-w-0 flex-1 flex-col overflow-hidden">
        {showSetupBanner && (
          <div className="no-print flex shrink-0 items-center justify-between gap-3 border-b border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-5 py-2 text-xs text-[var(--verdict-review)]">
            <div className="flex min-w-0 items-center gap-2">
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              <span className="line-clamp-2">
                尚未配置 AI 模型接口：前往「模型与设置」选择内置主流服务商预设，填入 API Key 即可开始整卷直批。
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button size="sm" variant="brand" onClick={() => navigate('/settings')}>
                去配置模型
              </Button>
              <IconButton
                aria-label="暂时关闭引导"
                tooltip="暂时关闭"
                onClick={dismissSetupBanner}
                className="text-[var(--verdict-review)] hover:bg-black/5"
              >
                <X className="h-3.5 w-3.5" />
              </IconButton>
            </div>
          </div>
        )}
        {/* 保持 Outlet 稳定挂载，避免同批切换答卷或详情↔批改台时销毁 BatchLayout 重连 SSE */}
        <div className="print-flow flex min-h-0 flex-1 flex-col overflow-hidden">
          <Outlet />
        </div>
      </main>
      <CommandPalette />
      <ShortcutsHelpDialog />
    </div>
  );
}
