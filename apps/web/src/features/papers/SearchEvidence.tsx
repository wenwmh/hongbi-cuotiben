import type { PaperQuestionView } from '@hongbi/schema';
import { matchTierBadgeClass } from '@/lib/mistakesApi';

export function SearchEvidence({ question, deleted, open }: {
  question: PaperQuestionView;
  deleted: Set<string>;
  open: (item: { paperId: string; itemId: string }) => void;
}) {
  const meta = question.matchMeta;
  return (
    <>
      {meta && (
        <span className={matchTierBadgeClass(meta.tier)}>
          {meta.reason || `${meta.label} ${meta.score}%`}
        </span>
      )}
      {question.occurrences?.filter(o => o.itemId !== question.id && !deleted.has(o.paperId)).map(o => (
        <button key={o.itemId} type="button" className="pointer-events-auto relative z-10 text-[var(--brand)] hover:underline"
          onClick={event => { event.stopPropagation(); open(o); }}>
          {o.title} · 第 {o.no} 题
        </button>
      ))}
    </>
  );
}
