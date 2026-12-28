import { useQuery } from '@tanstack/react-query';
import type { StudentMistakeView } from '@hongbi/schema';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { studentApi, type MistakeSourceFilter } from '@/lib/studentApi';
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
  // The API can select an older result even when multiple attempts remain visible.
  const showWarning = Boolean(
    resultId &&
      (mistake.stemSource === 'current_mistake' || (!mistake.stemSource && (historical || differentVersion))),
  );
  return { mistake, controls, status, showWarning };
}

type QuestionBody = Pick<
  StudentMistakeView,
  'stemLatex' | 'optionsJson' | 'structuredOptions' | 'optionLayout' | 'figureKind' | 'figureSvg' | 'figureImageUrl'
>;

function FrozenBody({ body }: { body: QuestionBody }) {
  return (
    <CompositeQuestionView
      stemLatex={body.stemLatex}
      optionsJson={body.optionsJson}
      structuredOptions={body.structuredOptions?.map((option) => ({
        ...option,
        figureImageKey: option.figureImageUrl ?? null,
      }))}
      optionLayout={body.optionLayout}
      figureSvg={body.figureSvg}
      figureImageUrl={body.figureImageUrl}
      figureKind={body.figureKind}
      optionFigureUrlResolver={(_, url) => url.startsWith('/api/student/assignments/') ? url : null}
      className="min-w-0 max-w-full overflow-x-auto font-editorial-serif [overflow-wrap:anywhere]"
    />
  );
}

export function AttemptQuestion({ mistake }: { mistake: StudentMistakeView }) {
  if (mistake.stemSource === 'assignment_snapshot') {
    // The frozen assignment stores part numbers and media, but no point values.
    return (
      <>
        <FrozenBody body={mistake} />
        {mistake.parts?.map((part) => (
          <div key={part.id} className="mt-3 border-l-2 border-[var(--border-default)] pl-3">
            <p className="mb-1 text-sm font-semibold">{part.partNo}</p>
            <FrozenBody body={part} />
          </div>
        ))}
      </>
    );
  }
  return (
    <CompositeQuestionView
      questionId={mistake.questionId}
      stemLatex={mistake.stemLatex}
      stemClassName="max-w-full overflow-x-auto font-editorial-serif text-[15px] leading-[1.9] text-[var(--ink-primary)]"
      contentClassName="font-editorial-serif text-[14.5px] leading-[1.85] text-[var(--ink-primary)]"
      figureImageUrl={mistake.hasFigureImage ? studentApi.myMistakeFigureUrl(mistake.id, mistake.updatedAt) : null}
      figureSvg={mistake.figureSvg}
      figureMode={mistake.figureMode ?? 'auto'}
      figureKind={mistake.figureKind}
      figureClassName="w-full rounded-none border-0 bg-transparent p-0"
      structuredOptions={mistake.structuredOptions}
      optionsJson={mistake.optionsJson}
      optionLayout={mistake.optionLayout}
      parts={mistake.parts}
    />
  );
}
