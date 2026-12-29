import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useReducedMotion } from 'framer-motion';
import type { MistakeView } from '@hongbi/schema';
import { api } from '@/lib/api';
import { parseBoolParam, parseEnumParam, parseIdParam, parseSearchParam, patchSearchParams } from '@/lib/urlState';
import { type MistakeSortBy, MISTAKE_SORTS } from '../clusters';

export function useMistakeFilters() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawClassId = parseIdParam(searchParams.get('classId'));
  const rawStudentId = parseIdParam(searchParams.get('studentId'));
  const rawTopicId = parseIdParam(searchParams.get('topic'));
  const favoriteOnly = parseBoolParam(searchParams.get('fav'));
  const sortBy = parseEnumParam(searchParams.get('sort'), MISTAKE_SORTS, 'freq');
  const urlQuery = parseSearchParam(searchParams.get('q'));
  const urlId = parseIdParam(searchParams.get('id'));
  const urlMistakeId = parseIdParam(searchParams.get('mistakeId'));
  const urlQuestionResultId = parseIdParam(searchParams.get('questionResultId'));

  const deepLinkToken = urlId
    ? `id:${urlId}`
    : urlMistakeId
      ? `mistakeId:${urlMistakeId}`
      : urlQuestionResultId
        ? `qr:${urlQuestionResultId}`
        : null;

  const activeSearchQuery = urlQuery.trim();
  const [queryInput, setQueryInput] = useState(urlQuery);
  const [searchSeq, setSearchSeq] = useState(0);
  const [imageSearchState, setImageSearchState] = useState<{
    extractedQuery: string;
    extractedSummary: string;
    items: MistakeView[];
  } | null>(null);
  const [searchDragOver, setSearchDragOver] = useState(false);
  const [selectedClusterKey, setSelectedClusterKey] = useState<string | null>(null);
  const [narrowPane, setNarrowPane] = useState<'list' | 'detail'>(() =>
    deepLinkToken ? 'detail' : 'list',
  );
  const [deepLinkFlashKey, setDeepLinkFlashKey] = useState<string | null>(null);
  const prefersReducedMotion = useReducedMotion();

  const listScrollRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const pendingDeepLinkRef = useRef<string | null>(deepLinkToken);
  const consumedDeepLinkRef = useRef<string | null>(null);
  const imageSearchInputRef = useRef<HTMLInputElement>(null);
  const searchRequestSeqRef = useRef(0);

  const resetFocusAndScroll = () => {
    pendingDeepLinkRef.current = null;
    setSelectedClusterKey(null);
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0;
    }
  };

  useEffect(() => {
    setQueryInput(urlQuery);
  }, [urlQuery]);

  // URL 深链（?id= / ?mistakeId= / ?questionResultId=）仅首次消费
  useEffect(() => {
    if (deepLinkToken && deepLinkToken !== consumedDeepLinkRef.current) {
      pendingDeepLinkRef.current = deepLinkToken;
      setNarrowPane('detail');
    }
  }, [deepLinkToken]);

  const setSelectedClassId = (nextClassId: string | null) => {
    searchRequestSeqRef.current += 1;
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, {
      classId: nextClassId,
      // 切换班级时自动清除不属于新班级的学生筛选
      studentId: null,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  const setSelectedStudentId = (nextStudentId: string | null) => {
    searchRequestSeqRef.current += 1;
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, {
      studentId: nextStudentId,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  const setSelectedTopicId = (next: string | null) => {
    searchRequestSeqRef.current += 1;
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, {
      topic: next,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  const setFavoriteOnly = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(favoriteOnly) : next;
    searchRequestSeqRef.current += 1;
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, {
      fav: resolved ? '1' : null,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  const setSortBy = (next: MistakeSortBy) => {
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, {
      sort: next === 'freq' ? null : next,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };
  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });

  const classesQuery = useQuery({ queryKey: ['classes'], queryFn: api.listClasses });

  const classes = useMemo(() => classesQuery.data ?? [], [classesQuery.data]);

  const selectedClassId =
    rawClassId && (!classesQuery.isSuccess || classes.some((c) => c.id === rawClassId))
      ? rawClassId
      : null;

  useEffect(() => {
    if (classesQuery.isSuccess && rawClassId && !classes.some((c) => c.id === rawClassId)) {
      patchSearchParams(setSearchParams, { classId: null, studentId: null });
    }
  }, [classesQuery.isSuccess, rawClassId, classes, setSearchParams]);

  const topicsQuery = useQuery({
    queryKey: ['topics', selectedClassId ?? 'self'],
    queryFn: () => (selectedClassId ? api.listTopics(selectedClassId) : api.listTopics()),
  });

  const topics = topicsQuery.data ?? [];
  const selectedTopicId =
    rawTopicId && (!topicsQuery.isSuccess || topics.some((t) => t.id === rawTopicId))
      ? rawTopicId
      : null;
  const selectedTopic = selectedTopicId ? topics.find((t) => t.id === selectedTopicId) ?? null : null;

  useEffect(() => {
    if (topicsQuery.isSuccess && rawTopicId && !topics.some((t) => t.id === rawTopicId)) {
      patchSearchParams(setSearchParams, { topic: null });
    }
  }, [topicsQuery.isSuccess, rawTopicId, topics, setSearchParams]);

  const classStudentsQuery = useQuery({
    queryKey: ['class', selectedClassId, 'students'],
    queryFn: () => api.listClassStudents(selectedClassId!),
    enabled: Boolean(selectedClassId),
  });

  const selectedStudentId = rawStudentId;
  const activeClass = classes.find((c) => c.id === selectedClassId) ?? null;
  const viewingOtherTeacherClass = Boolean(
    activeClass && meQuery.data && activeClass.ownerId !== meQuery.data.id,
  );
  const onSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = queryInput.trim();
    searchRequestSeqRef.current += 1;
    setImageSearchState(null);
    resetFocusAndScroll();
    setSearchSeq((n) => n + 1);
    patchSearchParams(setSearchParams, {
      q: trimmed || null,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  const handleClearSearch = () => {
    searchRequestSeqRef.current += 1;
    setQueryInput('');
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, {
      q: null,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  return {
    setSearchParams, favoriteOnly, sortBy, urlId, urlMistakeId, urlQuestionResultId,
    activeSearchQuery, queryInput, setQueryInput, searchSeq, imageSearchState,
    setImageSearchState, searchDragOver, setSearchDragOver, selectedClusterKey,
    setSelectedClusterKey, narrowPane, setNarrowPane, deepLinkFlashKey, setDeepLinkFlashKey,
    prefersReducedMotion, listScrollRef, itemRefs, pendingDeepLinkRef, consumedDeepLinkRef,
    imageSearchInputRef, searchRequestSeqRef, resetFocusAndScroll, setSelectedClassId,
    setSelectedStudentId, setSelectedTopicId, setFavoriteOnly, setSortBy, classes,
    selectedClassId, topics, selectedTopicId, selectedTopic, classStudentsQuery,
    selectedStudentId, activeClass, viewingOtherTeacherClass, onSearchSubmit, handleClearSearch,
  };
}
