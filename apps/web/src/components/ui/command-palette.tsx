import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Command } from 'cmdk';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import {
  ClipboardCheck,
  Cpu,
  FileCode2,
  BookmarkCheck,
  GraduationCap,
  LayoutDashboard,
  ShieldCheck,
  Users,
  SlidersHorizontal,
  Keyboard,
  Search,
} from 'lucide-react';
import { api } from '@/lib/api';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { hasBlockingShortcutOverlay, shouldIgnoreGlobalShortcut } from '@/lib/shortcuts';

export function CommandPalette() {
  const navigate = useNavigate();
  const { commandPaletteOpen, setCommandPaletteOpen, setShortcutsHelpOpen } = useWorkbenchStore();

  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    staleTime: 60_000,
    retry: false,
  });
  const isAdmin = meQuery.data?.role === 'admin';

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.isComposing) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        // 已打开命令面板时允许关闭；其它模态/菜单上下文中不再叠开命令面板。
        if (!commandPaletteOpen && hasBlockingShortcutOverlay()) return;
        e.preventDefault();
        setCommandPaletteOpen(!commandPaletteOpen);
        return;
      }
      if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey && !shouldIgnoreGlobalShortcut(e)) {
        e.preventDefault();
        setShortcutsHelpOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [commandPaletteOpen, setCommandPaletteOpen, setShortcutsHelpOpen]);

  const go = (to: string) => {
    setCommandPaletteOpen(false);
    navigate(to);
  };

  return (
    <DialogPrimitive.Root open={commandPaletteOpen} onOpenChange={setCommandPaletteOpen}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="hb-overlay-in fixed inset-0 z-50 bg-black/35 backdrop-blur-[1px]" />
        <DialogPrimitive.Content className="hb-command-in fixed left-1/2 top-[20%] z-50 w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 overflow-hidden rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-dialog)] focus:outline-none">
          <DialogPrimitive.Title className="sr-only">全局命令面板</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">快速跳转工作台页面与常用操作</DialogPrimitive.Description>
          <Command label="全局命令面板" className="flex flex-col">
            <div className="flex items-center gap-2 border-b border-[var(--border-default)] px-3.5 py-2.5">
              <Search className="h-4 w-4 text-[var(--ink-muted)]" />
              <Command.Input
                autoFocus
                placeholder="输入页面或命令…"
                className="w-full bg-transparent text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
              />
              <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-data text-[10px] text-[var(--ink-muted)]">
                ESC
              </kbd>
            </div>
            <Command.List className="max-h-80 overflow-y-auto p-1.5">
              <Command.Empty className="py-8 text-center text-xs text-[var(--ink-muted)]">
                未找到匹配的页面或命令
              </Command.Empty>
              {isAdmin && (
                <Command.Group heading="管理员后台" className="px-1 py-1 text-[11px] font-medium text-[var(--ink-muted)]">
                  {[
                    { label: '总览 · 全校数据与引擎速览', to: '/admin/overview', icon: LayoutDashboard },
                    { label: 'AI 引擎 · 全校共享模型与连通测试', to: '/admin/engines', icon: Cpu },
                    { label: '用户与配额 · 全站账号与权限治理', to: '/admin/users', icon: Users },
                    { label: '全校班级 · 班级规模与发还进度', to: '/admin/classes', icon: GraduationCap },
                    { label: '系统维护 · 品牌预览与管理员密码', to: '/admin/system', icon: ShieldCheck },
                  ].map((item) => {
                    const Icon = item.icon;
                    return (
                      <Command.Item
                        key={item.to}
                        value={item.label}
                        onSelect={() => go(item.to)}
                        className="flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-sm text-[var(--ink-primary)] aria-selected:bg-[var(--brand-tint)] aria-selected:text-[var(--brand-ink)]"
                      >
                        <Icon className="h-4 w-4 shrink-0" />
                        <span>{item.label}</span>
                      </Command.Item>
                    );
                  })}
                </Command.Group>
              )}
              <Command.Group heading="教师工作台" className="px-1 py-1 text-[11px] font-medium text-[var(--ink-muted)]">
                {[
                  { label: '作业与阅卷 · 整卷直批与批次管理', to: '/batches', icon: ClipboardCheck },
                  { label: '题库 · 找题与组卷', to: '/papers', icon: FileCode2 },
                  { label: '试卷库 · 上传与编辑试卷', to: '/papers?tab=papers', icon: FileCode2 },
                  { label: '班级错题池 · 掌握追踪、语义查重与错题卷打印', to: '/mistakes', icon: BookmarkCheck },
                  { label: '班级 · 花名册与班级码', to: '/classes', icon: Users },
                  { label: '教学偏好 · 批改风格、评语口径与账号安全', to: '/settings', icon: SlidersHorizontal },
                ].map((item) => {
                  const Icon = item.icon;
                  return (
                    <Command.Item
                      key={item.to}
                      value={item.label}
                      onSelect={() => go(item.to)}
                      className="flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-sm text-[var(--ink-primary)] aria-selected:bg-[var(--brand-tint)] aria-selected:text-[var(--brand-ink)]"
                    >
                      <Icon className="h-4 w-4 shrink-0" />
                      <span>{item.label}</span>
                    </Command.Item>
                  );
                })}
              </Command.Group>
              <Command.Group heading="效率工具" className="mt-1 px-1 py-1 text-[11px] font-medium text-[var(--ink-muted)]">
                <Command.Item
                  value="查看阅卷快捷键速查表 shortcuts"
                  onSelect={() => {
                    setCommandPaletteOpen(false);
                    setShortcutsHelpOpen(true);
                  }}
                  className="flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-sm text-[var(--ink-primary)] aria-selected:bg-[var(--brand-tint)] aria-selected:text-[var(--brand-ink)]"
                >
                  <Keyboard className="h-4 w-4 shrink-0" />
                  <span>查看快捷键速查表</span>
                </Command.Item>
              </Command.Group>
            </Command.List>
          </Command>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export function ShortcutsHelpDialog() {
  const { shortcutsHelpOpen, setShortcutsHelpOpen } = useWorkbenchStore();
  const rows = [
    { keys: 'Ctrl / ⌘ + K', desc: '打开全局命令面板' },
    { keys: '?', desc: '打开快捷键速查表' },
    { keys: 'Alt + ↑ / ↓', desc: '批改台：切换上一题 / 下一题并联动原卷页码' },
    { keys: 'C', desc: '批改台：当前题一键判满分（支持 6 秒撤销）' },
    { keys: 'W', desc: '批改台：当前题一键判 0 分（支持 6 秒撤销）' },
    { keys: 'Ctrl / ⌘ + Z', desc: '批改台：撤销最近一次改判（输入框内保留原生撤销）' },
    { keys: '[ / ]', desc: '批改台：切换同批次上一份 / 下一份答卷' },
    { keys: 'Ctrl / ⌘ + V', desc: '上传区 / 弹窗：直接粘贴剪贴板截图作为试卷页' },
  ];
  return (
    <DialogPrimitive.Root open={shortcutsHelpOpen} onOpenChange={setShortcutsHelpOpen}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="hb-overlay-in fixed inset-0 z-50 bg-black/35 backdrop-blur-[1px]" />
        <DialogPrimitive.Content className="hb-dialog-in fixed left-1/2 top-1/2 z-50 w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-dialog)] focus:outline-none">
          <DialogPrimitive.Title className="font-display text-base font-semibold text-[var(--ink-primary)]">
            工作台快捷键速查
          </DialogPrimitive.Title>
          <DialogPrimitive.Description className="mt-1 text-xs text-[var(--ink-muted)]">
            输入框获得焦点时自动禁用单键快捷键，防止误触。
          </DialogPrimitive.Description>
          <div className="mt-4 divide-y divide-[var(--border-default)]">
            {rows.map((r) => (
              <div key={r.keys} className="flex items-center justify-between gap-3 py-2 text-xs">
                <span className="text-[var(--ink-secondary)]">{r.desc}</span>
                <kbd className="shrink-0 rounded border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono-data text-[11px] font-medium text-[var(--ink-primary)]">
                  {r.keys}
                </kbd>
              </div>
            ))}
          </div>
          <div className="mt-4 flex justify-end">
            <DialogPrimitive.Close className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] cursor-pointer">
              知道了
            </DialogPrimitive.Close>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
