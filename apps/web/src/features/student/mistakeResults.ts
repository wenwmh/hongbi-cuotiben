import type { StudentMistakeView } from '@hongbi/schema';

type MistakeRef = Pick<StudentMistakeView, 'id' | 'source' | 'historyResultIds'>;

// 合并后的错题共享订正状态，成绩单保留各自的成绩条目编号。
export function resultIdsForMistake(m: MistakeRef): string[] {
  const current = m.source?.questionResultId;
  const history = m.historyResultIds ?? [];
  return current ? [current, ...history] : history;
}

function indexResults<T extends MistakeRef>(mistakes: readonly T[]) {
  const byResult = new Map<string, T>();
  for (const mistake of mistakes) {
    for (const id of mistake.historyResultIds ?? []) byResult.set(id, mistake);
  }
  for (const mistake of mistakes) {
    const current = mistake.source?.questionResultId;
    if (current) byResult.set(current, mistake);
  }
  return byResult;
}

export function scorecardQueueIds(
  mistakes: readonly StudentMistakeView[],
  wrongIds: readonly string[],
  isComplete: (m: StudentMistakeView) => boolean,
) {
  const byResult = indexResults(mistakes);
  const seen = new Set<string>();
  const pending: string[] = [];
  const all: string[] = [];
  for (const id of wrongIds) {
    const mistake = byResult.get(id);
    if (mistake && seen.has(mistake.id)) continue;
    if (mistake) seen.add(mistake.id);
    all.push(id);
    if (!mistake || !isComplete(mistake)) pending.push(id);
  }
  return {
    pendingCount: pending.length,
    allCorrected: all.length > 0 && pending.length === 0,
    queueIds: pending.length ? pending : all,
  };
}

export function resolveAssignmentQueue<T extends MistakeRef>(
  mistakes: readonly T[], queueIds: readonly string[],
) {
  const results = indexResults(mistakes);
  const byId = new Map(mistakes.map((m) => [m.id, m]));
  const ordered = new Map<string, T>();
  let missing = false;
  for (const id of queueIds) {
    const hit = results.get(id) ?? byId.get(id);
    if (hit) ordered.set(hit.id, hit);
    else missing = true;
  }
  return { items: [...ordered.values()], missing };
}

export function buildAssignmentCorrectionQueue<T extends MistakeRef>(
  mistakes: readonly T[], queueIds: readonly string[],
): T[] {
  return resolveAssignmentQueue(mistakes, queueIds).items;
}
