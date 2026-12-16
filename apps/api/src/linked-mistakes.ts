import { listIn, type Repositories } from '@hongbi/db';
import type { Entities } from '@hongbi/schema';
import { compareLockId } from './deletion-guards.js';

export async function lockLinkedMistakes(
  tx: Repositories,
  questionId: string | null | undefined,
  linkedPqIds: readonly string[],
) {
  const linkedMistakesByQ = questionId ? await tx.list('mistakes', { questionId }) : [];
  const linkedMistakesByPq =
    linkedPqIds.length > 0 ? await listIn(tx, 'mistakes', 'paperQuestionId', linkedPqIds) : [];
  const mistakeMap = new Map<string, Entities['mistakes']>();
  for (const m of [...linkedMistakesByQ, ...linkedMistakesByPq]) {
    mistakeMap.set(m.id, m);
  }
  const locked = [];
  // 与改判和撤销使用相同的 ID 顺序。
  for (const id of [...mistakeMap.keys()].sort(compareLockId)) {
    const row = await tx.lock('mistakes', id);
    if (row) locked.push(row);
  }
  const resultIds = locked.flatMap((m) => m.questionResultId ? [m.questionResultId] : []);
  const qrs = await listIn(tx, 'questionResults', 'id', resultIds);
  const resultById = new Map(qrs.map((r) => [r.id, r]));

  const linkedSlots = new Set(linkedPqIds);
  const mistakes = locked.filter((row) => {
    const result = row.questionResultId ? resultById.get(row.questionResultId) : undefined;
    const historicalId = result?.questionId ?? row.questionId;
    if (historicalId) return historicalId === questionId;
    return Boolean(row.paperQuestionId && linkedSlots.has(row.paperQuestionId));
  });
  return { mistakes, qrs };
}
