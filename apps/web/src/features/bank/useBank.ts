import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Paper, PoolQuestionView, PoolStatus } from '@hongbi/schema';
import { api } from '@/lib/api';
import { parseIdParam, patchSearchParams } from '@/lib/urlState';
import { useToast } from '@/app/providers';
import { usePoolPhotos } from '../papers/PoolPhotoSession';
import { useQuestionManagement } from '../papers/useQuestionManagement';
import { useBackgroundRedraw } from '../papers/useBackgroundRedraw';
import { patchPoolLists, refreshSharedQuestion } from '../papers/libraryCache';
import { alternatives, groupQuestions, total } from '../paper-builder/structure';
import { sourceOf } from '../mistakes/assessment';
import {
  category,
  classRate,
  listQuestions,
  topicsOf,
  type BankQuestion,
  difficulty,
  pageSize,
  requiresReview,
  useCatalogSources,
  useClassRates,
  loadCatalog,
} from './catalog';

import { useBasket } from './useBasket';
export type BankProps = {
  papers: Paper[];
  initialQuery: string;
  userId?: string;
  upload: () => void;
};

export const defaults = {
  type: '全部',
  level: '全部',
  attribute: '全部',
  status: 'verified' as PoolStatus | 'all',
  hide: false,
  topic: '',
  paper: '',
  pending: false,
};

export function useBank({ papers, initialQuery, userId, upload }: BankProps) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { push } = useToast();
  const [query, setQuery] = useState(initialQuery);
  const [term, setTerm] = useState(initialQuery);
  const [filters, setFilters] = useState(defaults);
  const [byPaper, setByPaper] = useState(false);
  const [offset, setOffset] = useState(0);
  const [searchParams, setSearchParams] = useSearchParams();
  const room = parseIdParam(searchParams.get('classId'));
  const [similar, setSimilar] = useState<PoolQuestionView>();
  const [solution, setSolution] = useState('');
  const [reference, setReference] = useState('');
  const [editing, setEditing] = useState<PoolQuestionView | 'new'>();
  const [photo, setPhoto] = useState(false);
  const [quick, setQuick] = useState(false);
  const building = searchParams.get('tab') === 'builder';
  function setBuilding(open: boolean) {
    const next = new URLSearchParams(searchParams);
    if (open) next.set('tab', 'builder');
    else next.delete('tab');
    setSearchParams(next, { replace: !open });
  }
  const [review, setReview] = useState<BankQuestion>();
  const [redraw, setRedraw] = useState<PoolQuestionView>();
  const redrawTrigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const redraws = useBackgroundRedraw<PoolQuestionView>('pool');
  const photos = usePoolPhotos();
  const remaining = photos.items.filter((i) => i.status !== 'saved').length;
  const classes = useQuery({ queryKey: ['classes'], queryFn: api.listClasses });
  const classroom = classes.data?.find((c) => c.id === room) ?? classes.data?.[0];
  const feed = useQuery({
    queryKey: ['batches', 'report'],
    queryFn: api.listBatchSummaries,
    enabled: !!classroom,
  });
  const batches = (feed.data ?? []).filter((b) => b.classId === classroom?.id && b.paperId && b.counts.done);
  // Classes without assessment batches have no historical rates to project.
  const classId =
    room || feed.isError || feed.data?.some((b) => b.classId === classroom?.id) ? classroom?.id : undefined;
  const params = {
    ...(classId ? { summary: true } : {}),
    classId,
    poolStatus: filters.status,
    ...(term ? { q: term, mode: 'hybrid' as const } : {}),
    offset,
    limit: pageSize,
  };
  const page = useQuery({
    queryKey: ['pool-questions', params],
    queryFn: ({ signal }) => listQuestions(params, signal),
    enabled: !room || !classes.isPending,
  });
  // Legacy pages lack the paper projection and still need the original list API.
  const summary = !!classId || page.data?.items.some((q: BankQuestion) => q.paperIds != null) || page.data?.total === 0;
  const all = useQuery({
    queryKey: ['pool-questions', { poolStatus: 'all', classId }, 'catalog'],
    queryFn: ({ signal }) => loadCatalog({ poolStatus: 'all', classId, summary }, signal),
    enabled: Boolean(page.data && (page.data.total > pageSize || filters.status !== 'all' || term)),
    staleTime: 60000,
  });
  const catalog: BankQuestion[] = all.data?.items ?? page.data?.items ?? [];
  const complete =
    all.data ??
    (!term && filters.status === 'all' && page.data && page.data.total <= pageSize ? page.data : undefined);
  const [selectedMap, setSelectedMap, restoring, clearReady] = useBasket(userId, complete?.items);
  const sources = useCatalogSources(papers, catalog);
  const useLegacyRates = catalog.some((q) => q.classApplicableCount == null && q.classErrorRate == null);
  const rates = useClassRates(useLegacyRates ? batches : [], sources.legacyPapers);
  const tags = new Map<string, number>();
  for (const q of catalog) {
    for (const tag of topicsOf(q)) tags.set(tag, (tags.get(tag) ?? 0) + 1);
  }
  const custom = Boolean(
    similar ||
      filters.pending ||
      filters.topic ||
      filters.paper ||
      filters.hide ||
      filters.type !== '全部' ||
      filters.level !== '全部' ||
      filters.attribute !== '全部',
  );
  const ranked = useQuery({
    queryKey: ['pool-questions', { q: term, poolStatus: filters.status, classId }, 'ranked'],
    queryFn: ({ signal }) => loadCatalog({ ...params, summary, offset: 0 }, signal),
    enabled: custom && Boolean(term && page.data),
  });
  const base = term ? (ranked.data?.items ?? []) : catalog;
  const matches = similar ? alternatives(similar, base, new Set([similar.id])) : base;
  const filtered = !custom
    ? []
    : matches.filter((q: BankQuestion) => {
        const refs = sources.byQuestion?.get(q.id) ?? [];
        const rate = rates.data?.get(q.id);
        if (filters.status !== 'all' && q.poolStatus !== filters.status) return false;
        if (filters.type !== '全部' && category(q) !== filters.type + '题') return false;
        if (filters.level !== '全部' && filters.level !== difficulty(q)) return false;
        if (filters.paper && !refs.some((p) => p.id === filters.paper)) return false;
        if (filters.topic && !topicsOf(q).includes(filters.topic)) return false;
        if (filters.pending && !requiresReview(q)) return false;
        const errorRate = classRate(q, rate);
        if (filters.hide && (errorRate != null || q.classApplicableCount)) return false;
        if (filters.attribute === '班级高频错题') return errorRate != null && errorRate >= 0.3;
        if (filters.attribute !== '全部') {
          const source = filters.attribute === '出门考' ? '出门考' : '作业';
          if (q.assessmentSource) return sourceOf('', q.assessmentSource) === source;
          return rate ? rate.sources.has(source) : refs.some((p) => sourceOf(p.title) === source);
        }
        return true;
      });
  const items = custom ? filtered.slice(offset, offset + pageSize) : (page.data?.items ?? []);
  const count = custom ? filtered.length : (page.data?.total ?? 0);
  const key = JSON.stringify([params, filters, similar?.id, classroom?.id]);
  const manage = useQuestionManagement(items, selectedMap, setSelectedMap, key);
  const selected = [...selectedMap.values()];
  const ready = selected.filter((q) => q.poolStatus !== 'incomplete');
  const sections = groupQuestions(ready);
  const score = total(sections.flatMap((s) => s.items));
  const waiting = useMemo(() => catalog.filter(requiresReview).length, [catalog]);
  const deleting = manage.plan?.action === 'delete';
  const verifying = manage.plan?.action === 'verify';
  const loading = page.isLoading || (custom && (term ? ranked.isLoading : all.isLoading));
  const error = page.error ?? (custom && (term ? ranked.error : all.error));

  useEffect(() => {
    setSelectedMap((prev) => {
      if (!prev.size) return prev;
      const next = new Map(prev);
      for (const rows of [complete?.items, page.data?.items]) {
        for (const row of rows ?? []) {
          const selected = next.get(row.id);
          if (!selected || selected === row) continue;
          if (Date.parse(row.updatedAt) < Date.parse(selected.updatedAt)) continue;
          next.set(row.id, row);
        }
      }
      return [...next].some(([id, q]) => prev.get(id) !== q) ? next : prev;
    });
  }, [complete, page.data, setSelectedMap]);

  useEffect(() => {
    if (!loading && page.isSuccess && offset && offset >= count)
      setOffset(Math.max(0, Math.ceil(count / pageSize) - 1) * pageSize);
  }, [offset, count, loading, page.isSuccess]);

  function resetFocus(next = 0) {
    manage.dismiss();
    setOffset(next);
    setSolution('');
    setReference('');
    root.current?.scrollIntoView?.({ block: 'start' });
  }
  function changeClass(classId: string) {
    resetFocus();
    patchSearchParams(setSearchParams, { classId });
  }
  function filter(values: Partial<typeof defaults>) {
    resetFocus();
    setFilters({ ...filters, ...values });
  }
  function reset() {
    resetFocus();
    setFilters(defaults);
    setTerm('');
    setQuery('');
    setSimilar(undefined);
  }
  function update(row: PoolQuestionView) {
    setSelectedMap((prev) => (prev.has(row.id) ? new Map(prev).set(row.id, row) : prev));
  }
  function applyRedraw(row: PoolQuestionView) {
    patchPoolLists(client, row.id, row);
    update(row);
    refreshSharedQuestion(client);
    push('AI 矢量重绘完成，已替换为高清矢量图', 'success');
  }

  return {
    papers,
    selectedMap, setSelectedMap,
    upload,
    client,
    navigate,
    push,
    query,
    setQuery,
    term,
    setTerm,
    filters,
    setFilters,
    byPaper,
    setByPaper,
    offset,
    classId: room,
    changeClass,
    similar,
    setSimilar,
    solution,
    setSolution,
    reference,
    setReference,
    editing,
    setEditing,
    photo,
    setPhoto,
    quick,
    setQuick,
    building, restoring, setBuilding, clearReady,
    review,
    setReview,
    redraw,
    setRedraw,
    redrawTrigger,
    search,
    root,
    redraws,
    photos,
    remaining,
    classes,
    classroom,
    feed,
    sources,
    batches,
    rates,
    page,
    all,
    tags,
    custom,
    ranked,
    items,
    count,
    manage,
    selected,
    ready,
    sections,
    score,
    waiting,
    deleting,
    verifying,
    loading,
    error,
    resetFocus,
    filter,
    reset,
    update,
    applyRedraw,
  };
}

export type BankState = ReturnType<typeof useBank>;
