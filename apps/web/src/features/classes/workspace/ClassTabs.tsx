import { motion } from 'framer-motion';
import { Plus } from 'lucide-react';
import { Button, Spinner } from '@/components/ui/primitives';
import { TRANSITION_SNAPPY } from '@/components/ui/motion';
import { cn } from '@/components/ui/utils';
import type { useClassDirectory } from './useClassDirectory';

export function ClassTabs({ directory }: {
  directory: ReturnType<typeof useClassDirectory>;
}) {
  const {
    reducedMotion, knownCounts, setCreateOpen, setCreateNameError, setCreateFormError,
    classesQuery, classes, selectedId, studentsQuery, handleSelectClass, students,
  } = directory;
  return (
    <div
      data-slot="class-switcher-bar"
      className="flex items-center justify-between gap-3 border-b border-[var(--border-default)]"
    >
      <div className="relative min-w-0 flex-1">
      <motion.div
        layoutScroll
        role="navigation"
        aria-label="班级切换"
        className="flex min-w-0 items-center gap-1 overflow-x-auto pr-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:pr-0"
      >
        {classesQuery.isLoading ? (
          <div className="inline-flex items-center py-2.5 text-xs text-[var(--ink-muted)]">
            <Spinner className="mr-2" />
            加载班级中…
          </div>
        ) : classesQuery.isError ? (
          <div className="flex items-center gap-2 py-2 text-xs text-[var(--verdict-wrong)]">
            <span>加载失败：{(classesQuery.error as Error).message}</span>
            <Button size="sm" variant="secondary" onClick={() => void classesQuery.refetch()}>
              重试
            </Button>
          </div>
        ) : classes.length === 0 ? (
          <span className="py-2.5 text-[13px] text-[var(--ink-muted)]">
            还没有班级，点击右侧按钮新建首个班级
          </span>
        ) : (
          classes.map((cls) => {
            const active = cls.id === selectedId;
            const count =
              active && studentsQuery.isSuccess && !studentsQuery.isPlaceholderData
                ? students.length
                : knownCounts[cls.id];
            return (
              <button
                key={cls.id}
                type="button"
                aria-current={active ? 'true' : undefined}
                onClick={() => handleSelectClass(cls.id)}
                className={cn(
                  'relative inline-flex shrink-0 items-center gap-1.5 px-3 py-2.5 max-sm:min-h-[42px] text-[14px] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)]',
                  active
                    ? 'font-semibold text-[var(--brand-ink)]'
                    : 'font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                )}
              >
                <span className="whitespace-nowrap">{cls.name}</span>
                {count !== undefined && (
                  <span
                    className={cn(
                      'rounded-[3px] px-1.5 py-0.5 font-mono-data text-xs tabular-nums',
                      active
                        ? 'bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                        : 'bg-[var(--bg-subtle)] text-[var(--ink-muted)]',
                    )}
                  >
                    {count}
                  </span>
                )}
                {active && (
                  <motion.span
                    layoutId={reducedMotion ? undefined : 'classes-active-tab-indicator'}
                    transition={reducedMotion ? { duration: 0 } : TRANSITION_SNAPPY}
                    data-slot="class-tab-indicator"
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-1 bottom-0 h-[2px] bg-[var(--brand)]"
                  />
                )}
              </button>
            );
          })
        )}
      </motion.div>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-[var(--bg-canvas)] to-transparent sm:hidden"
      />
      </div>

      <Button
        size="sm"
        variant="secondary"
        className="mb-1.5 shrink-0 max-sm:min-h-[40px]"
        onClick={() => {
          setCreateNameError(undefined);
          setCreateFormError(undefined);
          setCreateOpen(true);
        }}
      >
        <Plus className="h-3.5 w-3.5" />
        新建班级
      </Button>
    </div>
  );
}
