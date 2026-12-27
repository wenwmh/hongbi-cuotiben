import { motion } from 'framer-motion';
import { Check, X, Minus } from 'lucide-react';
import { formatScore } from '@/lib/format';
import { Input } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { EASE_EDITORIAL } from '@/components/ui/motion';
import type { GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';
import type { GradeWrites } from './useGradeWrites';
import type { GradeActions } from './useGradeActions';
import type { GradeEvidence } from './useGradeEvidence';

export function GradeScoreInput({ card, draft, writes, evidence, actions }: {
  card: GradeCardProps;
  draft: GradeDraft;
  writes: GradeWrites;
  evidence: GradeEvidence;
  actions: GradeActions;
}) {
  const { item, savePending } = card;
  const {
    reducedMotion, scoreFlashing, scoreInput, setScoreInput, setScoreDirty, saveOnBlur, scoreRef,
  } = draft;
  const { busy } = writes;
  const { questionTitle, scoreMaxPending } = evidence;
  const { quickGrade, commitScore } = actions;
  return (
    <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
      <motion.button
        type="button"
        disabled={busy || item.maxScore <= 0}
        whileTap={reducedMotion || busy || item.maxScore <= 0 ? undefined : { scale: 0.94 }}
        animate={
          !reducedMotion && item.verdict === 'correct'
            ? { scale: [1, 1.04, 1] }
            : { scale: 1 }
        }
        transition={reducedMotion ? { duration: 0 } : { duration: 0.18, ease: EASE_EDITORIAL }}
        title={
          item.maxScore <= 0
            ? '原题满分待定，请在右侧得分框输入实际得分'
            : `标为满分（${formatScore(item.maxScore)} 分，快捷键 C）`
        }
        onClick={() => quickGrade('correct', item.maxScore, `满分（${formatScore(item.maxScore)}分）`)}
        className={cn(
          'inline-flex h-8 max-sm:min-h-[40px] items-center gap-0.5 rounded-[3px] border px-2 max-sm:px-3 text-xs font-medium transition-colors duration-150 disabled:opacity-40 cursor-pointer',
          item.verdict === 'correct'
            ? 'border-[var(--verdict-correct)] bg-white text-[var(--verdict-correct)]'
            : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--verdict-correct)] hover:text-[var(--verdict-correct)]',
        )}
      >
        <Check className="h-3.5 w-3.5" />
        满分
      </motion.button>
      <motion.button
        type="button"
        disabled={busy}
        whileTap={reducedMotion || busy ? undefined : { scale: 0.94 }}
        animate={
          !reducedMotion && item.verdict === 'wrong'
            ? { scale: [1, 1.04, 1] }
            : { scale: 1 }
        }
        transition={reducedMotion ? { duration: 0 } : { duration: 0.18, ease: EASE_EDITORIAL }}
        title="标为错误（0 分，快捷键 W）"
        onClick={() => quickGrade('wrong', 0, '0 分')}
        className={cn(
          'inline-flex h-8 max-sm:min-h-[40px] items-center gap-0.5 rounded-[3px] border px-2 max-sm:px-3 text-xs font-medium transition-colors duration-150 disabled:opacity-40 cursor-pointer',
          item.verdict === 'wrong'
            ? 'border-[var(--verdict-wrong)] bg-white text-[var(--verdict-wrong)]'
            : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--verdict-wrong)] hover:text-[var(--verdict-wrong)]',
        )}
      >
        <X className="h-3.5 w-3.5" />
        0分
      </motion.button>
      <motion.button
        type="button"
        disabled={busy}
        whileTap={reducedMotion || busy ? undefined : { scale: 0.94 }}
        animate={
          !reducedMotion && item.verdict === 'blank'
            ? { scale: [1, 1.04, 1] }
            : { scale: 1 }
        }
        transition={reducedMotion ? { duration: 0 } : { duration: 0.18, ease: EASE_EDITORIAL }}
        title="标为未作答（0 分）"
        onClick={() => quickGrade('blank', 0, '未作答')}
        className={cn(
          'inline-flex h-8 max-sm:min-h-[40px] items-center gap-0.5 rounded-[3px] border px-2 max-sm:px-3 text-xs transition-colors duration-150 disabled:opacity-40 cursor-pointer',
          item.verdict === 'blank'
            ? 'border-[var(--ink-primary)] bg-[var(--ink-primary)] font-medium text-white'
            : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-muted)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
        )}
      >
        <Minus className="h-3 w-3" />
        空
      </motion.button>
      <div
        className={cn(
          'ml-1 flex items-center gap-1 rounded-[3px] px-0.5 transition-colors',
          scoreFlashing && 'hb-score-flash',
        )}
      >
        <Input
          value={scoreInput}
          ref={scoreRef}
          disabled={busy}
          aria-busy={savePending}
          onChange={(e) => {
            saveOnBlur.current = true;
            setScoreInput(e.target.value);
            setScoreDirty(true);
          }}
          onBlur={() => { if (saveOnBlur.current) commitScore(); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitScore();
            }
          }}
          aria-label={`${questionTitle}得分`}
          data-score-input
          className="h-8 max-sm:min-h-[40px] w-16 rounded-[3px] text-right font-mono-data text-[16px] sm:text-[18px] max-sm:text-[16px] font-bold tabular-nums"
        />
        {scoreMaxPending ? (
          <span
            data-slot="score-max-pending"
            className="whitespace-nowrap rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--verdict-review)]"
          >
            分值待定
          </span>
        ) : (
          <span className="font-mono-data text-[13px] font-medium text-[var(--ink-muted)]">
            / {formatScore(item.maxScore)}
          </span>
        )}
      </div>
    </div>
  );
}
