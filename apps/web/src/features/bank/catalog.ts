import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PaperDetail, PoolQuestionView } from '@hongbi/schema';
import { api, type BatchFeedSummary, type ListPoolQuestionsParams } from '@/lib/api';
import { isMathVectorFigureKind } from '@/lib/format';
import { sanitizeSvgClient } from '@/components/SvgFigure';
import { sourceOf, summarize } from '../mistakes/assessment';

export const pageSize = 50;

export function category(q: PoolQuestionView) {
  if (q.kind === 'choice') return '选择题';
  if (q.kind === 'boolean') return '判断题';
  if (q.kind === 'fill') return '填空题';
  return /求证|证明|证得/.test(q.stemLatex) ? '证明题' : '解答题';
}

export function difficulty(q: PoolQuestionView) {
  const tagged = q.knowledgePoints.find((t) => /^(基础|中等|压轴)$/.test(t));
  if (tagged) return tagged;
  if (q.defaultMaxScore >= 10) return '压轴';
  return q.defaultMaxScore <= 4 ? '基础' : '中等';
}

export function needsVector(q: PoolQuestionView) {
  if (!isMathVectorFigureKind(q.figureKind)) return false;
  const missing = (part: { figureImageKey?: string | null; figureSvg?: string | null }) =>
    Boolean(part.figureImageKey || part.figureSvg) && !sanitizeSvgClient(part.figureSvg ?? '');
  const children = [
    ...(q.structuredOptions ?? []),
    ...(q.parts ?? []),
    ...(q.parts ?? []).flatMap((p) => p.structuredOptions ?? []),
  ];
  return missing(q) || children.some(missing) || (!q.figureSvg && !children.some((p) => p.figureSvg));
}

export function requiresReview(q: PoolQuestionView) {
  return needsVector(q) || (q.poolStatus === 'candidate' && isMathVectorFigureKind(q.figureKind));
}

export async function loadCatalog(params: ListPoolQuestionsParams, signal: AbortSignal) {
  const rows = new Map<string, PoolQuestionView>();
  for (let offset = 0; ; offset += pageSize) {
    signal.throwIfAborted();
    const page = await api.listPoolQuestions({ ...params, offset, limit: pageSize });
    const prior = rows.size;
    for (const row of page.items) rows.set(row.id, row);
    if (offset + pageSize >= page.total || rows.size === prior) {
      return { items: [...rows.values()], total: rows.size, searchWindow: page.searchWindow };
    }
  }
}

// Bound fan-out for old libraries whose list response only contains paper IDs.
async function readEach<T, R>(items: T[], read: (item: T) => Promise<R>, signal: AbortSignal) {
  let index = 0;
  const results: R[] = [];
  async function worker() {
    while (index < items.length) {
      signal.throwIfAborted();
      const i = index++;
      results[i] = await read(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, items.length) }, worker));
  return results;
}

export function usePaperSources(ids: string[]) {
  const client = useQueryClient();
  return useQuery({
    queryKey: ['question-references', 'paper-index', ids],
    queryFn: async ({ signal }) => {
      const papers = await readEach(
        ids,
        (id) =>
          client.fetchQuery({
            queryKey: ['paper', id],
            queryFn: () => api.getPaper(id),
            staleTime: 60_000,
          }),
        signal,
      );
      const byQuestion = new Map<string, PaperDetail[]>();
      const byId = new Map<string, PaperDetail>();
      for (const paper of papers) {
        byId.set(paper.id, paper);
        for (const q of paper.questions) {
          if (!q.questionId) continue;
          const refs = byQuestion.get(q.questionId) ?? [];
          if (!refs.includes(paper)) refs.push(paper);
          byQuestion.set(q.questionId, refs);
        }
      }
      return { byId, byQuestion };
    },
    enabled: ids.length > 0,
    staleTime: 60_000,
    retry: false,
  });
}

export function useClassRates(batches: BatchFeedSummary[], papers?: Map<string, PaperDetail>) {
  const client = useQueryClient();
  return useQuery({
    queryKey: [
      'batch',
      'bank-history',
      batches.map((b) => [b.id, b.paperId]),
      [...(papers?.values() ?? [])].map((p) => p.updatedAt),
    ],
    enabled: Boolean(papers && batches.length),
    queryFn: async ({ signal }) => {
      const rows = await readEach(
        batches,
        async (batch) => {
          const stats = await client.fetchQuery({
            queryKey: ['batch', batch.id, 'stats'],
            queryFn: () => api.getBatchStats(batch.id),
            staleTime: 60_000,
          });
          return summarize(stats, papers?.get(batch.paperId ?? '')?.questions ?? []).rows;
        },
        signal,
      );
      const rates = new Map<string, { count: number; missed: number; sources: Set<string> }>();
      rows.forEach((list, i) => {
        for (const row of list) {
          if (!row.questionId || !row.count) continue;
          const sums = rates.get(row.questionId) ?? { count: 0, missed: 0, sources: new Set<string>() };
          sums.count += row.count;
          sums.missed += row.missed;
          sums.sources.add(sourceOf(batches[i].title));
          rates.set(row.questionId, sums);
        }
      });
      return rates;
    },
    retry: false,
    staleTime: 60_000,
  });
}
