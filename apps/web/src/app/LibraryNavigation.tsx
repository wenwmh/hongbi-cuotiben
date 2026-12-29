import { Link, useSearchParams } from 'react-router-dom';
import { ShoppingBasket } from 'lucide-react';
import { motion, useReducedMotion } from 'framer-motion';
import { cn } from '@/components/ui/primitives';
import { TRANSITION_SNAPPY } from '@/components/ui/motion';
import { withClassId } from '@/features/desk/useTeacherNav';

type Props = { count: number; classId: string | null };

export function BasketLink({ count, classId }: Props) {
  if (!count) return null;
  return (
    <Link
      className="inline-flex min-h-8 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--brand-border)] bg-[var(--brand-tint)] px-2.5 text-xs font-medium text-[var(--brand-ink)] hover:border-[var(--brand)] max-sm:min-h-10"
      to={withClassId('/papers?tab=builder', classId)}
    >
      <ShoppingBasket size={15} aria-hidden="true" />
      <span className="max-sm:sr-only">试题篮</span> <b className="tabular-nums">{count}</b>
    </Link>
  );
}

export function LibraryNavigation({ count, classId }: Props) {
  const [params] = useSearchParams();
  const tab = params.get('tab');
  const showPapers = tab === 'papers' || tab === 'search';
  const building = tab === 'builder';
  const reducedMotion = useReducedMotion();
  return (
    <nav
      aria-label="题库与试卷子导航"
      className="no-print flex min-h-9 max-sm:min-h-[44px] shrink-0 items-center border-b border-[var(--border-default)] bg-[var(--bg-subtle)] py-0.5"
    >
      <div className="mx-auto flex w-full min-w-0 max-w-[1240px] items-center gap-1.5 px-4 sm:px-6">
        {[
          { to: withClassId('/papers', classId), label: '题库', active: !showPapers && !building },
          ...(count || building ? [{ to: withClassId('/papers?tab=builder', classId), label: '组卷中心', active: building }] : []),
          { to: withClassId('/papers?tab=papers', classId), label: '试卷', active: showPapers },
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
                className="pointer-events-none absolute inset-0 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)]"
              />
            )}
            <span className="relative z-10">{sub.label}</span>
          </Link>
        ))}
      </div>
    </nav>
  );
}
