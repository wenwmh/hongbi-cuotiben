import { useEffect, useRef } from 'react';
import { isEditableShortcutTarget, shouldIgnoreGlobalShortcut } from '@/lib/shortcuts';
import { masteryChoices, masteryLabels, type Mastery } from './decision';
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

const shortcuts = { correct: 'C', partial: 'P', wrong: 'W', blank: '' };

function MasteryButtons({ card, draft, busy, quickGrade }: {
  card: GradeCardProps; draft: GradeDraft; busy: boolean; quickGrade: GradeActions['quickGrade'];
}) {
  const group = useRef<HTMLDivElement>(null);
  const composite = Boolean(card.item.partResults?.length);
  function choose(verdict: Mastery) {
    quickGrade(verdict, 0, masteryLabels[verdict]);
  }
  useEffect(() => {
    if (!card.selected) return;
    function keydown(event: KeyboardEvent) {
      const choice = masteryChoices.find(v => shortcuts[v] === event.key.toUpperCase());
      if (!choice || event.altKey || event.ctrlKey || event.metaKey || shouldIgnoreGlobalShortcut(event)
        || isEditableShortcutTarget(document.activeElement)) return;
      const current = group.current?.closest('article[aria-current=true]');
      if (!current) return;
      for (const target of [event.target, document.activeElement]) {
        const owner = target instanceof Element && target.closest('[data-result-id]');
        if (owner && owner !== current) return;
      }
      // 先消费掌握度快捷键，避免外层卷面改分处理器重复提交。
      event.preventDefault();
      if (!event.shiftKey && !busy && !draft.hasUnsavedEdits) choose(choice);
    }
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  });
  return <div ref={group} className="flex flex-wrap items-center gap-1.5" onClick={e => e.stopPropagation()}>
    {composite && <span className="text-xs">全部小问</span>}
    {[...masteryChoices, 'blank' as const].map(verdict => (
      <button key={verdict} type="button" disabled={busy} aria-pressed={card.item.verdict === verdict}
        className="min-h-8 rounded border px-2 text-xs aria-pressed:bg-[var(--brand-tint)] disabled:opacity-40"
        title={masteryLabels[verdict] + (shortcuts[verdict] ? '（快捷键 ' + shortcuts[verdict] + '）' : '')}
        onClick={() => choose(verdict)}>{masteryLabels[verdict]}</button>
    ))}
  </div>;
}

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
  const { questionTitle } = evidence;
  const { quickGrade, commitScore } = actions;
  if (item.maxScore === 0) {
    return <MasteryButtons card={card} draft={draft} busy={busy} quickGrade={quickGrade} />;
  }
  return (
    <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
      <motion.button
        type="button"
        disabled={busy}
        whileTap={reducedMotion || busy ? undefined : { scale: 0.94 }}
        animate={
          !reducedMotion && item.verdict === 'correct'
            ? { scale: [1, 1.04, 1] }
            : { scale: 1 }
        }
        transition={reducedMotion ? { duration: 0 } : { duration: 0.18, ease: EASE_EDITORIAL }}
        title={`标为满分（${formatScore(item.maxScore)} 分，快捷键 C）`}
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
        <span className="font-mono-data text-[13px] font-medium text-[var(--ink-muted)]">
          / {formatScore(item.maxScore)}
        </span>
      </div>
    </div>
  );
}
