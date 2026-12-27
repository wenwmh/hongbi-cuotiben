import { scalePartScores, type PoolQuestionView } from '@hongbi/schema';
import { category, difficulty } from '../bank/catalog';

export const order = ['选择题', '判断题', '填空题', '解答题', '证明题'];
export type Item = { q: PoolQuestionView; score: number };
export type Section = { kind: string; items: Item[] };

export function groupQuestions(rows: PoolQuestionView[]) {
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

export function alternatives(q: PoolQuestionView, options: PoolQuestionView[], used: Set<string>) {
  return options.filter(
    (candidate) =>
      !used.has(candidate.id) &&
      candidate.poolStatus !== 'incomplete' &&
      category(candidate) === category(q) &&
      difficulty(candidate) === difficulty(q) &&
      candidate.knowledgePoints.some((tag) => q.knowledgePoints.includes(tag)),
  );
}
