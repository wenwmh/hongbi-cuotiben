import { useQuery } from '@tanstack/react-query';
import type { MistakeSourceFilter } from '@/lib/studentApi';
import { listStudentMistakes, type StudentMistakeRecord } from '@/lib/mistakesApi';

export type AttemptFocus = {
  source?: MistakeSourceFilter;
  resultId: string | null;
  queueIds: string[];
  select: (resultId: string) => void;
};

export function useAttemptView(userId: string | null, current: StudentMistakeRecord, focus?: AttemptFocus) {
  const attempts = current.attempts ?? [];
  const latestId = current.source?.questionResultId;
  const byResult = new Map(attempts.map((a) => [a.questionResultId, a]));
  const queuedId = focus?.queueIds.find((id) => byResult.has(id));
  const selected = byResult.get(focus?.resultId ?? '') ?? byResult.get(queuedId ?? '');
  const resultId = selected?.questionResultId ?? latestId;
  const historical = Boolean(resultId && resultId !== latestId);

  // A historical source has its own answer-release policy. Keep it out of the shared mistake cache.
  const history = useQuery({
    queryKey: ['student', 'mistake-attempt', userId, current.id, resultId, focus?.source],
    enabled: historical,
    gcTime: 0,
    retry: false,
    queryFn: async () => {
      const rows = await listStudentMistakes({ questionResultId: resultId!, source: focus?.source });
      const match = rows.find((row) => row.id === current.id && row.source?.questionResultId === resultId);
      return match ?? null;
    },
  });
  const mistake =
    historical && history.data
      ? { ...history.data, favorite: current.favorite, mastered: current.mastered }
      : current;
  const controls = focus && attempts.length > 1 && (
    <div className="mt-3 space-y-1 text-xs text-[var(--ink-secondary)]">
      <p>同一题的历次作答共享订正记录和收藏状态。</p>
      <div className="flex flex-wrap gap-2" role="group" aria-label="切换作答">
        {attempts.map((attempt, index) => (
          <button
            key={attempt.questionResultId}
            type="button"
            aria-pressed={resultId === attempt.questionResultId}
            className="min-h-10 rounded-lg border border-[#E2E8F0] px-3 py-1 aria-pressed:bg-[#16324F] aria-pressed:text-white"
            onClick={() => focus.select(attempt.questionResultId)}
          >
            {attempt.questionResultId === latestId ? '最新作答' : '历史作答'} ·{' '}
            {attempt.batchTitle || '第 ' + (attempts.length - index) + ' 次'}
          </button>
        ))}
      </div>
    </div>
  );
  const unavailable = historical && (!history.data || history.isError);
  const status = unavailable && (
    <div className="rounded-lg border border-[#E2E8F0] bg-white p-4 text-sm">
      {controls}
      <p role="status">{history.isPending ? '正在读取历史作答…' : '暂时无法查看这次作答。'}</p>
      {history.isError && (
        <button type="button" onClick={() => void history.refetch()}>
          重试
        </button>
      )}
    </div>
  );
  const differentVersion =
    selected?.questionVersion &&
    attempts.some((a) => a.questionResultId === latestId && a.questionVersion !== selected.questionVersion);
  // A withdrawn latest assessment can leave only the older result in the unfiltered response.
  const showWarning =
    (historical || attempts.length === 1) &&
    (mistake.stemSource === 'current_mistake' || (!mistake.stemSource && differentVersion));
  return { mistake, controls, status, showWarning };
}
