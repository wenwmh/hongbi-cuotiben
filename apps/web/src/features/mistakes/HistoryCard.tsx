import { Link } from 'react-router-dom';
import { Checkbox } from '@/components/ui/controls';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { masteryLabels } from '../review/decision';
import { sourceOf, type HistoryRow } from './assessment';

export function HistoryCard({
  index,
  attempts,
  topics,
  checked,
  onToggle,
}: {
  index: number;
  attempts: HistoryRow[];
  topics: string[];
  checked: boolean;
  onToggle: (next: boolean) => void;
}) {
  const q = attempts[0];
  return (
    <article className="hb-panel flex items-start gap-3.5">
      <Checkbox
        className="mt-1"
        aria-label={'选入二刷卷第 ' + (index + 1) + ' 题'}
        checked={checked}
        onCheckedChange={(v) => onToggle(v === true)}
      />
      <div className="hb-stack min-w-0 flex-1 gap-3">
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <span className="rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-bg)] px-2 py-0.5 font-medium text-[var(--verdict-wrong)]">
            错 {attempts.length} 次
          </span>
          {topics.map((tag) => (
            <span className="hb-tag" key={tag}>{tag}</span>
          ))}
        </div>
        <CompositeQuestionView
          {...q}
          figureImageUrl={q.figureImageUrl}
          showPartAnswers={false}
          questionId={q.questionId ?? undefined}
          paperQuestionId={q.paperQuestionId ?? undefined}
        />
        <div className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)] pt-1">
          {attempts.map((item) => (
            <div
              className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-[12px] text-[var(--ink-muted)]"
              key={item.questionResultId}
            >
              <span>
                {item.assessmentDate || '待补日期'} · {sourceOf(item.batchTitle, item.assessmentSource)} · {item.batchTitle} / 第 {item.questionNo} 题
              </span>
              <Link
                className="hb-link py-0.5 text-[12px]"
                to={
                  '/batches/' + encodeURIComponent(item.batchId) +
                  '/submissions/' + encodeURIComponent(item.submissionId) +
                  '?resultId=' + encodeURIComponent(item.questionResultId)
                }
              >
                查看批改 · {item.maxScore === 0 ? masteryLabels[item.verdict] : (item.score ?? '—') + ' / ' + item.maxScore} →
              </Link>
            </div>
          ))}
        </div>
      </div>
    </article>
  );
}
