import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import type { PaperQuestionView } from '@hongbi/schema';
import { useToast } from '@/app/providers';
import { api } from '@/lib/api';
import { prepareSingleQuestionPhoto } from '@/lib/files';
import { StaleSessionError } from '@/lib/sessionChanges';
import { parseSearchParam, patchSearchParams } from '@/lib/urlState';

export function usePaperSearch(tab: string) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { push } = useToast();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const photoSearchInputRef = useRef<HTMLInputElement>(null);
  const searchRequestSeqRef = useRef(0);
  const autoTriggeredInitialSearchRef = useRef(false);
  const [photoQuery, setPhotoQuery] = useState<string | null>(null);
  const searchInput = photoQuery ?? parseSearchParam(searchParams.get('q'));
  const setSearchInput = (val: string) => {
    if (photoQuery !== null) setPhotoQuery(val.trim() ? val : null);
    else patchSearchParams(setSearchParams, { q: val.trim() ? val : null });
  };
  const [searchRows, setSearchResults] = useState<PaperQuestionView[] | null>(null);
  const [deletedPaperIds, setDeletedPaperIds] = useState(new Set<string>());
  const [searchError, setSearchError] = useState<string | null>(null);
  const [photoSearchSummary, setPhotoSearchSummary] = useState<string | null>(null);
  const [selectedQuestionId, setSelectedQuestionId] = useState<string | null>(null);

  const searchMutation = useMutation({
    mutationFn: async ({ query, seq }: { query: string; seq: number }) => {
      const items = await api.searchQuestions({
        q: query,
        mode: 'hybrid',
        limit: 30,
      });
      return { items, seq };
    },
    onMutate: () => {
      setSearchError(null);
      setSelectedQuestionId(null);
    },
    onSuccess: ({ items, seq }) => {
      if (seq !== searchRequestSeqRef.current) return;
      setSearchError(null);
      setSearchResults(items);
      setSelectedQuestionId(items[0]?.id ?? null);
    },
    onError: (err, variables) => {
      if (err instanceof StaleSessionError) return;
      if (variables.seq !== searchRequestSeqRef.current) return;
      const msg = (err as Error).message || '检索失败，请重试';
      setSearchResults(null);
      setSelectedQuestionId(null);
      setSearchError(msg);
      push(msg, 'error');
    },
  });

  const photoSearchMutation = useMutation({
    mutationFn: async ({ file, seq }: { file: File; seq: number }) => {
      const prepared = await prepareSingleQuestionPhoto(file);
      const recognized = await api.recognizeQuestion({ image: prepared, checkDuplicates: false });
      const queryText = [
        recognized.question.title,
        recognized.question.stemLatex,
        ...recognized.question.knowledgePoints,
      ]
        .filter(Boolean)
        .join(' ')
        .slice(0, 400);
      const items = await api.searchQuestions({
        q: queryText || recognized.question.stemLatex,
        mode: 'hybrid',
        limit: 30,
      });
      return {
        seq,
        summary: recognized.question.title || '拍照识别题目',
        queryText,
        items,
      };
    },
    onMutate: () => {
      setSearchError(null);
      setSelectedQuestionId(null);
    },
    onSuccess: (res) => {
      if (res.seq !== searchRequestSeqRef.current) return;
      setSearchError(null);
      setPhotoSearchSummary(res.summary);
      setPhotoQuery(res.queryText);
      patchSearchParams(setSearchParams, { tab: 'search', q: null });
      setSearchResults(res.items);
      setSelectedQuestionId(res.items[0]?.id ?? null);
      push(
        res.items.length > 0
          ? `拍照识别完成，找到 ${res.items.length} 道相似题目`
          : '已识别题目，题库中暂无高度相似的原题',
        res.items.length > 0 ? 'success' : 'info',
      );
    },
    onError: (err, variables) => {
      if (err instanceof StaleSessionError) return;
      if (variables.seq !== searchRequestSeqRef.current) return;
      const msg = (err as Error).message || '拍照识别失败，请重试';
      setSearchResults(null);
      setSelectedQuestionId(null);
      setSearchError(msg);
      push(msg, 'error');
    },
  });

  const triggerTextSearch = (query: string) => {
    const seq = ++searchRequestSeqRef.current;
    autoTriggeredInitialSearchRef.current = true;
    setPhotoSearchSummary(null);
    setSearchError(null);
    setSelectedQuestionId(null);
    searchMutation.mutate({ query, seq });
  };

  // 页面挂载或刷新时若 URL 已携带 tab=search 与非空 q，自动触发一次混合检索避免空屏
  useEffect(() => {
    if (autoTriggeredInitialSearchRef.current) return;
    const trimmed = searchInput.trim();
    if (tab === 'search' && trimmed) {
      triggerTextSearch(trimmed);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, searchInput]);

  const searchResults = useMemo(
    () => searchRows?.filter((q) => !deletedPaperIds.has(q.paperId)) ?? null,
    [searchRows, deletedPaperIds],
  );
  const activeQuestionId = useMemo(() => {
    if (!searchResults || searchResults.length === 0) return null;
    if (selectedQuestionId && searchResults.some((q) => q.id === selectedQuestionId)) {
      return selectedQuestionId;
    }
    return searchResults[0].id;
  }, [searchResults, selectedQuestionId]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = searchInput.trim();
    if (!trimmed) {
      searchInputRef.current?.focus();
      return;
    }
    patchSearchParams(setSearchParams, { tab: 'search', q: photoQuery === null ? trimmed : null });
    triggerTextSearch(trimmed);
  };

  const handleClearSearch = () => {
    searchRequestSeqRef.current += 1;
    setPhotoQuery(null);
    autoTriggeredInitialSearchRef.current = true;
    setPhotoSearchSummary(null);
    setSearchError(null);
    setSearchResults(null);
    setSelectedQuestionId(null);
    patchSearchParams(setSearchParams, { q: null });
  };

  function searchPhoto(file: File) {
    if (photoSearchMutation.isPending) return;
    const seq = ++searchRequestSeqRef.current;
    autoTriggeredInitialSearchRef.current = true;
    photoSearchMutation.mutate({ file, seq });
  }

  return {
    searchInputRef, searchInput, setSearchInput, photoSearchInputRef, searchPhoto,
    searchMutation, photoSearchMutation, handleSearchSubmit, handleClearSearch,
    photoSearchSummary, setPhotoSearchSummary, triggerTextSearch, searchError,
    activeQuestionId, setSelectedQuestionId, searchResults, deletedPaperIds,
    removePaper: (id: string) => setDeletedPaperIds((prev) => new Set(prev).add(id)),
  };
}

export type PaperSearch = ReturnType<typeof usePaperSearch>;
