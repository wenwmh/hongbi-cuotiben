import { useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Paper, PaperDetail, PoolQuestionView } from '@hongbi/schema';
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
  summary?: boolean;
  hasFigureSvg?: boolean;
  evidenceImageKey?: string;
  panelEvidence?: Record<string, string>;
  paperIds?: string[];
  topicIds?: string[];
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

type PageParams = ListPoolQuestionsParams & { classId?: string; summary?: boolean; topicId?: string };
export function listQuestions(params: PageParams, signal: AbortSignal) {
  if (!params.classId && !params.summary && !params.topicId) return api.listPoolQuestions(params);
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

type Figure = { hasFigureSvg?: boolean; figureImageKey?: string | null; figureSvg?: string | null };

export function hasCatalogSvg(q: BankQuestion) {
  const available = (panel: Figure) => !!(panel.hasFigureSvg || panel.figureSvg);
  return available(q) || q.structuredOptions?.some(available) ||
    q.parts?.some((part) => available(part) || part.structuredOptions?.some(available));
}

export function evidencePanels(q: BankQuestion) {
  const labels = new Map<string, string[]>();
  const add = (key: string | undefined, label: string) => {
    if (!key) return;
    const names = labels.get(key) ?? [];
    if (!names.includes(label)) names.push(label);
    labels.set(key, names);
  };
  add(q.evidenceImageKey, '题干');
  for (const [panel, key] of Object.entries(q.panelEvidence ?? {})) {
    const [parent, option] = panel.split('/option/');
    const partId = parent.slice('part/'.length);
    const part = q.parts?.find((p) => p.id === partId);
    const name = parent === 'stem' ? '题干' : '小问 ' + (part?.partNo ?? partId);
    add(key, option ? name + ' · 选项 ' + option : name);
  }
  return Array.from(labels, ([key, names]) => ({ key, label: names.join('、') }));
}

function missingVector(figures: Figure[]) {
  const media = figures.filter((item) => item.figureImageKey || item.figureSvg || item.hasFigureSvg);
  return !media.length || media.some((item) => !item.hasFigureSvg && !sanitizeSvgClient(item.figureSvg ?? ''));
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

export function isAssemblablePoolQuestion(q: PoolQuestionView) {
  if (q.poolStatus !== 'verified' || needsVector(q)) return false;
  const hasWarn = (text?: string | null) =>
    Boolean(text && (text.includes('冲突待核') || text.includes('未经数值沙箱验证')));
  return !hasWarn(q.analysisLatex) && !(q.parts ?? []).some((p) => hasWarn(p.analysisLatex));
}

export async function loadCatalog(params: PageParams, signal: AbortSignal) {
  const rows = new Map<string, PoolQuestionView>();
  const limit = params.summary ? 200 : pageSize;
  for (let offset = 0; ; offset += limit) {
    signal.throwIfAborted();
    const page = await listQuestions({ ...params, offset, limit }, signal);
    const prior = rows.size;
    for (const row of page.items) rows.set(row.id, row);
    if (offset + limit >= page.total || rows.size === prior) {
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

export function useCatalogSources(papers: Paper[], catalog: BankQuestion[]) {
  const projected = useMemo(() => {
    if (!catalog.length || !catalog.some((q) => Array.isArray(q.paperIds))) return;
    const paperMap = new Map(papers.map((p) => [p.id, p]));
    const byQuestion = new Map<string, Paper[]>();
    const counts = new Map<string, number>();
    for (const q of catalog) {
      const sources = new Set<Paper>();
      for (const id of q.paperIds ?? []) {
        const paper = paperMap.get(id);
        if (paper) sources.add(paper);
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      byQuestion.set(q.id, [...sources]);
    }
    return { byQuestion, counts };
  }, [papers, catalog]);
  const ids = projected || !catalog.length ? [] : papers.filter((p) => p.status === 'done').map((p) => p.id);
  const legacy = usePaperSources(ids);
  return {
    isError: legacy.isError,
    byQuestion: projected?.byQuestion ?? legacy.data?.byQuestion,
    count: (id: string) => projected ? projected.counts.get(id) ?? 0 : legacy.data?.byId.get(id)?.questions.length,
    legacyPapers: legacy.data?.byId,
  };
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

export function useVisibleFigureDetails(rows: BankQuestion[], enabled: boolean): BankQuestion[] {
  const missingIds = useMemo(
    () => (enabled ? rows.filter((q) => q.summary && hasCatalogSvg(q)).map((q) => q.id) : []),
    [rows, enabled],
  );
  const query = useQuery({
    queryKey: ['pool-questions', 'visible-figures', missingIds],
    queryFn: async ({ signal }) => {
      const res = await requestJson<{ items: BankQuestion[] }>('/questions/details', {
        method: 'POST',
        body: JSON.stringify({ questionIds: missingIds }),
        signal,
      });
      return new Map(res.items.map((item) => [item.id, { ...item, summary: false }]));
    },
    enabled: missingIds.length > 0,
    staleTime: 60_000,
  });
  return useMemo(() => {
    if (!query.data || missingIds.length === 0) return rows;
    return rows.map((q) => {
      const full = query.data.get(q.id);
      return full ? { ...q, ...full, summary: false } : q;
    });
  }, [rows, query.data, missingIds.length]);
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
