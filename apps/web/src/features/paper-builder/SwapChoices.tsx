import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import type { PoolQuestionView } from '@hongbi/schema';
import { api, ApiError } from '@/lib/api';
import { searchApi } from '@/lib/searchApi';
import { parseIdParam } from '@/lib/urlState';
import { Button } from '@/components/ui/primitives';
import { Question } from '../bank/Question';
import { category, difficulty, requiresReview, topicsOf } from '../bank/catalog';
import { replacements } from './structure';

interface Props {
  questionId: string;
  paperId?: string;
  exclude?: string[];
  score: number;
  busy?: boolean;
  choose: (next: PoolQuestionView) => void;
}

async function candidates(current: PoolQuestionView, exclude: string[], paperId: string | undefined,
  classId: string | undefined, signal: AbortSignal) {
  const topic = topicsOf(current)[0];
  const compatible = (q: PoolQuestionView) => topic && topicsOf(q)[0] === topic &&
    q.poolStatus === 'verified' && !requiresReview(q) && q.id !== current.id && !exclude.includes(q.id) &&
    q.subject === current.subject && q.kind === current.kind && category(q) === category(current) &&
    q.parts.length === current.parts.length && q.parts.every((part, i) => part.kind === current.parts[i].kind);
  let page;
  try {
    page = await searchApi.search({
      scope: 'pool', intent: 'variant', input: { questionId: current.id },
      exclude, excludePaperId: paperId, classId, limit: 24,
    }, signal);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404 || paperId || classId) throw error;
    return { rows: (await replacements(current, exclude, signal)).filter(compatible), reason: '已按本地题库筛选' };
  }
  // Recheck details in bounded batches in case a candidate changed after ranking.
  const rows: PoolQuestionView[] = [];
  for (let start = 0; start < page.items.length && rows.length < 3; start += 8) {
    signal.throwIfAborted();
    const batch = page.items.slice(start, start + 8);
    const results = await Promise.allSettled(batch.map(hit => api.getPoolQuestion(hit.id, signal)));
    signal.throwIfAborted();
    for (const result of results) {
      if (result.status === 'fulfilled' && compatible(result.value)) rows.push(result.value);
    }
  }
  return { rows, reason: page.reason };
}

export function SwapChoices({ questionId, score, paperId, exclude = [], busy, choose }: Props) {
  const [params] = useSearchParams();
  const classId = parseIdParam(params.get('classId')) ?? undefined;
  const catalog = useQuery({
    queryKey: ['swap-choices', questionId, paperId, exclude, classId],
    queryFn: async ({ signal }) => {
      const current = await api.getPoolQuestion(questionId, signal);
      const { rows: options, reason } = await candidates(current, exclude, paperId, classId, signal);
      options.sort((a, b) => Number(difficulty(b) === difficulty(current)) - Number(difficulty(a) === difficulty(current)));
      return { current, options: options.slice(0, 3), reason };
    },
    retry: false,
    gcTime: 0,
  });
  if (catalog.error) return <p role="alert">{catalog.error.message}</p>;
  if (!catalog.data) return <p role="status">正在查找同考点题…</p>;
  const { current, options, reason } = catalog.data;
  return (
    <div className="hb-work hb-stack">
      <p>主考点 · {topicsOf(current)[0]}　保留本题 {score} 分</p>
      {reason && <p role="status" className="hb-note">{reason}</p>}
      <div className="grid gap-3 md:grid-cols-2">
        <div className="hb-panel space-y-2">
          <b>原题 · {difficulty(current)} · {current.parts.length} 小问</b>
          <Question q={current} />
        </div>
        <div className="space-y-3">
          {!options.length && <p>暂无同考点、同结构且配图完整的已审题。</p>}
          {options.map(q => (
            <div className="hb-panel space-y-2" key={q.id}>
              <b>{difficulty(q)} · {q.parts.length} 小问 · 建议 {q.defaultMaxScore} 分</b>
              <Question q={q} />
              {!!q.rubric.length && <details>
                <summary>评分标准</summary>
                {q.rubric.map(r => <p key={r.id}>{r.step} · {r.points} 分</p>)}
              </details>}
              <Button type="button" size="sm" disabled={busy} onClick={() => choose(q)}>确认替换</Button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
