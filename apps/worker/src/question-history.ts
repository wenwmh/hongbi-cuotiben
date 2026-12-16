import { listIn, type Repositories } from '@hongbi/db';
import { normalizeQuestionNo } from '@hongbi/schema';
import type { Mistake, PaperQuestion, PoolQuestion, QuestionResult } from '@hongbi/schema';

// Some old rows kept the pool link only on the associated mistake. Look up
// direct result links in bulk, ignoring unrelated attempts on the same paper.
export async function withHistoricalIds(db: Repositories, results: QuestionResult[]) {
  const ids = results.filter((r) => !r.questionId).map((r) => r.id);
  if (!ids.length) return results;
  const mistakes = await listIn(db, 'mistakes', 'questionResultId', ids, {}, { lite: true });
  const byResult = new Map<string, string | null>();
  for (const m of mistakes) {
    if (!m.questionResultId || !m.questionId) continue;
    const prev = byResult.get(m.questionResultId);
    byResult.set(m.questionResultId, prev === undefined || prev === m.questionId ? m.questionId : null);
  }
  return results.map((r) => {
    if (r.questionId || !byResult.has(r.id)) return r;
    const questionId = byResult.get(r.id);
    return questionId ? { ...r, questionId } : { ...r, paperQuestionId: null, paperItemId: null };
  });
}

// A paper position is evidence only while it agrees with the recorded question.
export function matchingSlot<T extends Pick<PaperQuestion, 'questionId'>>(
  questionId: string | null | undefined,
  slot: T | undefined,
): T | undefined {
  return questionId && slot?.questionId !== questionId ? undefined : slot;
}

export const inconsistentStandard = '原题与当前试卷不一致，请核对历史题目后手动改判';

// Regrading selects its standard by number. Check both that number and the
// recorded source, including legacy rows whose only ID survived on a mistake.
export async function canRegrade(
  db: Repositories,
  paperId: string | null | undefined,
  results: QuestionResult[],
) {
  const rows = await withHistoricalIds(db, results);
  if (!rows.some((r) => r.questionId)) return true;
  if (!paperId) return false;
  const slots = await listIn(db, 'paperQuestions', 'paperId', [paperId], {}, { lite: true });
  const byNo = new Map(slots.map((s) => [normalizeQuestionNo(s.no), s]));
  return rows.every((r) => {
    if (!r.questionId) return true;
    const slot = byNo.get(normalizeQuestionNo(r.questionNo));
    const slotId = r.paperQuestionId ?? r.paperItemId;
    return slot?.questionId === r.questionId && (!slotId || slot.id === slotId);
  });
}

export function historicalMistake(
  mistake: Mistake,
  result: QuestionResult | undefined,
  slot: PaperQuestion | undefined,
  pool: PoolQuestion | undefined,
): Mistake {
  const id = result?.questionId ?? mistake.questionId;
  const matched = matchingSlot(id, slot);
  const conflict = Boolean(id && mistake.questionId && id !== mistake.questionId);
  const lostIdentity = !mistake.questionId && slot && !matched;
  if (!conflict && !lostIdentity) {
    if (slot && !matched) return { ...mistake, paperQuestionId: null };
    return mistake;
  }

  // A previous edit may already have overwritten the mistake's cached content.
  const source = matched ?? (pool?.id === id ? pool : undefined);
  return {
    ...mistake,
    questionId: id,
    paperQuestionId: matched?.id ?? null,
    stemLatex: source?.stemLatex ?? result?.wrongExcerptLatex ?? '',
    analysisLatex: source?.analysisLatex ?? '',
    figureImageKey: source?.figureImageKey ?? null,
    figureSvg: source?.figureSvg ?? null,
    figureMode: source?.figureMode ?? 'auto',
    normalizedText: source?.normalizedText ?? '',
    embedding: null,
    embeddingSpace: '',
  };
}

// Resolve the source again inside a write transaction. Never use a pool ID as a
// paper_questions foreign key, even for legacy mirrors that used identical IDs.
export async function resolveMistakeSource(
  db: Repositories,
  result: QuestionResult,
  slot: PaperQuestion | undefined,
  previous: Mistake | undefined,
) {
  const questionId = result.questionId ?? previous?.questionId ?? null;
  const slotId = result.paperQuestionId ?? result.paperItemId ?? previous?.paperQuestionId;
  const candidate = slot ?? (slotId ? await db.get('paperQuestions', slotId) : undefined);
  const matched = matchingSlot(questionId, candidate);
  const pool = !matched && questionId ? await db.get('questions', questionId) : undefined;
  return {
    original: matched ?? pool,
    paperQuestionId: matched?.id ?? null,
    previous: previous ? historicalMistake(previous, result, candidate, pool) : undefined,
  };
}
