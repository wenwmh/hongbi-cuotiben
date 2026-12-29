import { scalePartScores, type PoolQuestionView } from '@hongbi/schema';
import { ApiError, requestJson } from '@/lib/api';
import { category, difficulty, loadCatalog, requiresReview, topicsOf } from '../bank/catalog';

export const order = ['选择题', '判断题', '填空题', '解答题', '证明题'];
export type Item = { q: PoolQuestionView; previous?: PoolQuestionView; score: number };
export type Section = { kind: string; items: Item[] };

export function groupQuestions(rows: PoolQuestionView[]): Section[] {
  return order
    .map((kind) => ({
      kind,
      items: rows.filter((q) => category(q) === kind).map((q) => ({ q, score: q.defaultMaxScore })),
    }))
    .filter((s) => s.items.length);
}

export function total(items: Item[]) {
  return Math.round(items.reduce((sum, i) => sum + i.score, 0) * 100) / 100;
}

export function numbered(items: Item[]) {
  return items.map(({ q, score }, index) => ({
    no: String(index + 1),
    questionId: q.id,
    maxScore: score,
    ...(q.parts?.length && score !== q.defaultMaxScore
      ? { partScoresOverride: scalePartScores(q.parts, score) }
      : {}),
  }));
}

export function move<T>(items: T[], index: number, delta: number) {
  const next = [...items];
  if (index + delta < 0 || index + delta >= items.length) return items;
  next.splice(index + delta, 0, ...next.splice(index, 1));
  return next;
}

function eligible(candidate: PoolQuestionView, used: Set<string>) {
  return !used.has(candidate.id) && candidate.poolStatus === 'verified' && !requiresReview(candidate);
}

export function alternatives(q: PoolQuestionView, options: PoolQuestionView[], used: Set<string>) {
  return options.filter(
    (candidate) =>
      eligible(candidate, used) &&
      candidate.subject === q.subject &&
      category(candidate) === category(q) &&
      difficulty(candidate) === difficulty(q) &&
      topicsOf(candidate).some((tag) => topicsOf(q).includes(tag)),
  );
}

export async function replacements(q: PoolQuestionView, excluded: string[], signal: AbortSignal) {
  const used = new Set([...excluded, q.id]);
  const params = new URLSearchParams({ excludeIds: [...used].join(',') });
  try {
    const data = await requestJson<{ items: PoolQuestionView[] }>(
      '/questions/' + encodeURIComponent(q.id) + '/similar?' + params,
      { signal },
    );
    return data.items.filter((candidate) => eligible(candidate, used) && category(candidate) === category(q));
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    const local = await loadCatalog({ poolStatus: 'verified' }, signal);
    return alternatives(q, local.items, used);
  }
}
