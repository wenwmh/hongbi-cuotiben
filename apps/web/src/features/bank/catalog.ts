import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PaperDetail, PoolQuestionView } from '@hongbi/schema';
import {
  api,
  requestJson,
  type BatchFeedSummary,
  type ListPoolQuestionsParams,
  type ListPoolQuestionsResponse,
} from '@/lib/api';
import { isMathVectorFigureKind } from '@/lib/format';
import { sanitizeSvgClient } from '@/components/SvgFigure';
import { sourceOf, summarize, type AssessmentSource } from '../mistakes/assessment';

export const pageSize = 50;

// Optional projections are absent on pre-assessment servers.
export type BankQuestion = PoolQuestionView & {
  difficulty?: 'easy' | 'medium' | 'hard' | null;
  assessmentSource?: AssessmentSource | null;
  primaryTopic?: string;
  secondaryTopics?: string[];
  pendingVector?: boolean;
  classErrorRate?: number | null;
  classApplicableCount?: number;
  assemblyCount?: number;
};

export function topicsOf(q: BankQuestion) {
  const tags = [q.primaryTopic, ...(q.secondaryTopics ?? [])].filter((t): t is string => !!t);
  return [...new Set(tags.length ? tags : q.knowledgePoints)];
}

export function classRate(q: BankQuestion, fallback?: { missed: number; count: number }) {
  if (q.classErrorRate != null) return q.classErrorRate;
  if (q.classApplicableCount === 0) return undefined;
  return fallback?.count ? fallback.missed / fallback.count : undefined;
}

type PageParams = ListPoolQuestionsParams & { classId?: string };
export function listQuestions(params: PageParams, signal: AbortSignal) {
  // The bank and the local replacement fallback both start with the “all” tab.
  if (params.poolStatus === 'all') params = { ...params, poolStatus: 'verified' };
  if (!params.classId) return api.listPoolQuestions(params);
  const query = new URLSearchParams();
  if (params.q) query.set('structured', '1');
  for (const [key, value] of Object.entries(params)) {
    if (value != null) query.set(key, String(value));
  }
  return requestJson<ListPoolQuestionsResponse>('/questions?' + query, { signal });
}

export function category(q: PoolQuestionView) {
  if (q.kind === 'choice') return '选择题';
  if (q.kind === 'boolean') return '判断题';
  if (q.kind === 'fill') return '填空题';
  return /求证|证明|证得/.test(q.stemLatex) ? '证明题' : '解答题';
}

export function difficulty(q: BankQuestion) {
  if (q.difficulty) return { easy: '基础', medium: '中等', hard: '压轴' }[q.difficulty];
  const tagged = topicsOf(q).find((t) => /^(基础|中等|压轴)$/.test(t));
  if (tagged) return tagged;
  if (q.defaultMaxScore <= 0) return '未标注';
  if (q.defaultMaxScore >= 10) return '压轴';
  return q.defaultMaxScore <= 4 ? '基础' : '中等';
}

type Figure = { figureImageKey?: string | null; figureSvg?: string | null };

function missingVector(figures: Figure[]) {
  const media = figures.filter((item) => item.figureImageKey || item.figureSvg);
  return !media.length || media.some((item) => !sanitizeSvgClient(item.figureSvg ?? ''));
}

export function needsVector(q: PoolQuestionView) {
  const parts = q.parts ?? [];
  const figures = (part: (typeof parts)[number]) => [part, ...(part.structuredOptions ?? [])];
  if (isMathVectorFigureKind(q.figureKind)) {
    return missingVector([q, ...(q.structuredOptions ?? []), ...parts.flatMap(figures)]);
  }
  return parts.some((part) => isMathVectorFigureKind(part.figureKind) && missingVector(figures(part)));
}

export function requiresReview(q: BankQuestion) {
  return (
    needsVector(q) ||
    (q.pendingVector ?? (q.poolStatus === 'candidate' && isMathVectorFigureKind(q.figureKind)))
  );
}

export async function loadCatalog(params: PageParams, signal: AbortSignal) {
  const rows = new Map<string, PoolQuestionView>();
  for (let offset = 0; ; offset += pageSize) {
    signal.throwIfAborted();
    const page = await listQuestions({ ...params, offset, limit: pageSize }, signal);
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

export function useClassRates(
  batches: (BatchFeedSummary & { assessmentSource?: AssessmentSource | null })[],
  papers?: Map<string, PaperDetail>,
) {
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
          sums.sources.add(sourceOf(batches[i].title, batches[i].assessmentSource));
          rates.set(row.questionId, sums);
        }
      });
      return rates;
    },
    retry: false,
    staleTime: 60_000,
  });
}
