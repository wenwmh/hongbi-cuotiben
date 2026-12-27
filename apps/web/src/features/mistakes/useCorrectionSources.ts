import { useQuery } from '@tanstack/react-query';
import type { StudentMistakeView } from '@hongbi/schema';
import { studentApi } from '@/lib/studentApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { isAssignmentCorrectionComplete } from '../student/mistakeLearningState';

// Never infer identity from question text. The student endpoint checks ownership
// and includes historical result IDs in its WHERE clause, but returns only the
// current source. Keep the authorized hit for empty lists, preferring live list data when available.
export async function lookupHistory(ids: string[], signal: AbortSignal) {
  const epoch = getSessionEpoch();
  const aliases = new Map<string, StudentMistakeView>();
  let cursor = 0;
  async function worker() {
    while (cursor < ids.length) {
      signal.throwIfAborted();
      const questionResultId = ids[cursor++];
      const rows = await studentApi.listMyMistakes({ questionResultId });
      if (epoch !== getSessionEpoch()) throw new StaleSessionError();
      if (rows?.length === 1) aliases.set(questionResultId, rows[0]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(ids.length, 4) }, worker));
  return aliases;
}

export function resolveCorrections(
  rows: readonly StudentMistakeView[],
  ids: string[],
  aliases?: Map<string, StudentMistakeView>,
  allowMistakeIds = false,
) {
  const current = new Map(rows.map((row) => [row.source?.questionResultId, row]));
  for (const row of rows) {
    const history = row as StudentMistakeView & { attempts?: { questionResultId: string }[] };
    for (const attempt of history.attempts ?? []) {
      if (!current.has(attempt.questionResultId)) current.set(attempt.questionResultId, row);
    }
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  const queue = new Map<string, StudentMistakeView>();
  const complete = new Set<string>();
  const missing: string[] = [];
  for (const id of ids) {
    const hit = aliases?.get(id);
    const row =
      current.get(id) ??
      (hit && (byId.get(hit.id) ?? (rows.length === 0 ? hit : undefined))) ??
      (allowMistakeIds ? byId.get(id) : undefined);
    if (!row) {
      missing.push(id);
      continue;
    }
    queue.set(row.id, row);
    // A merged mistake has a single live learning state across all assignments.
    if (isAssignmentCorrectionComplete(row)) complete.add(id);
  }
  return { queue: [...queue.values()], complete, missing };
}

export function useCorrectionSources(
  userId: string | null,
  rows: StudentMistakeView[] | undefined,
  ids: string[],
  allowMistakeIds = false,
) {
  const direct = resolveCorrections(rows ?? [], ids, undefined, allowMistakeIds);
  const lookup = useQuery({
    queryKey: ['student', 'correction-sources', userId, rows?.length === 0, direct.missing],
    enabled: Boolean(rows !== undefined && direct.missing.length),
    queryFn: ({ signal }) => lookupHistory(direct.missing, signal),
    staleTime: rows?.length === 0 ? 0 : 30_000,
    gcTime: rows?.length === 0 ? 0 : 300_000,
    retry: false,
  });
  const matches = resolveCorrections(
    rows ?? [],
    ids,
    rows !== undefined ? lookup.data : undefined,
    allowMistakeIds,
  );
  return { ...matches, loading: lookup.isLoading, error: lookup.error, retry: lookup.refetch };
}

function parseMistakeTs(updatedAt?: string): number {
  if (!updatedAt) return 0;
  const ms = Date.parse(updatedAt);
  return Number.isFinite(ms) ? ms : 0;
}

export function isMistakeSnapshotStale(incoming: StudentMistakeView, current: StudentMistakeView): boolean {
  const inTs = parseMistakeTs(incoming.updatedAt);
  const curTs = parseMistakeTs(current.updatedAt);
  if (inTs && curTs && inTs !== curTs) {
    return inTs < curTs;
  }
  if (incoming.corrections.length < current.corrections.length) {
    return true;
  }
  if (incoming.corrections.length === current.corrections.length) {
    const inReviewed = incoming.corrections.filter((c) => Boolean(c.aiReview)).length;
    const curReviewed = current.corrections.filter((c) => Boolean(c.aiReview)).length;
    if (inReviewed < curReviewed) {
      return true;
    }
  }
  return false;
}
