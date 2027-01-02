import { useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MistakeView } from '@hongbi/schema';
import { api } from '@/lib/api';
import { prepareSingleQuestionPhoto, UPLOAD_COMPRESS_THRESHOLD_BYTES } from '@/lib/files';
import { MISTAKE_IMAGE_MAX_BYTES, mistakesApi } from '@/lib/mistakesApi';
import { useToast } from '@/app/providers';
import { isSilentRequestError, clusterMistakes } from '../clusters';
import type { useMistakeFilters } from './useMistakeFilters';

export function useMistakeSearch({ filters }: {
  filters: ReturnType<typeof useMistakeFilters>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const {
    favoriteOnly, sortBy, activeSearchQuery, searchSeq, imageSearchState, setImageSearchState,
    searchRequestSeqRef, resetFocusAndScroll, selectedClassId, selectedTopicId,
    classStudentsQuery, selectedStudentId,
  } = filters;
  const isUnfilteredBrowse =
    !activeSearchQuery &&
    !imageSearchState &&
    !selectedTopicId &&
    !selectedClassId &&
    !selectedStudentId &&
    !favoriteOnly;

  // 默认浏览列表查询（无搜索词时走 listMistakes）
  const mistakesQuery = useQuery({
    queryKey: [
      'mistakes',
      'list',
      {
        topicId: selectedTopicId,
        classId: selectedClassId,
        studentId: selectedStudentId,
        favorite: favoriteOnly,
      },
    ],
    queryFn: () =>
      api.listMistakes({
        topicId: selectedTopicId ?? undefined,
        classId: selectedClassId ?? undefined,
        studentId: selectedStudentId ?? undefined,
        favorite: favoriteOnly ? true : undefined,
      }),
    enabled: !activeSearchQuery && !imageSearchState,
  });

  const overviewQuery = useQuery({
    queryKey: ['mistakes', 'overview', selectedClassId],
    queryFn: () => api.mistakeOverview(selectedClassId ?? undefined),
    staleTime: 30_000,
    enabled: !isUnfilteredBrowse,
  });

  const studentOptions = useMemo(() => {
    const map = new Map<string, string>();
    if (selectedClassId && classStudentsQuery.data) {
      for (const s of classStudentsQuery.data) {
        map.set(s.id, s.displayName || s.username);
      }
    }
    if (isUnfilteredBrowse) {
      for (const m of mistakesQuery.data ?? []) {
        const sid = m.source?.studentId;
        if (sid && !map.has(sid)) map.set(sid, m.source?.submissionLabel || sid);
      }
    } else {
      for (const { value, label } of overviewQuery.data?.students ?? []) {
        if (!map.has(value)) map.set(value, label);
      }
    }
    return [...map.entries()].map(([value, label]) => ({ value, label }));
  }, [selectedClassId, classStudentsQuery.data, isUnfilteredBrowse, mistakesQuery.data, overviewQuery.data]);

  const activeStudentLabel = selectedStudentId
    ? studentOptions.find((s) => s.value === selectedStudentId)?.label ?? '已选学生'
    : null;

  // 单一混合搜索查询（有搜索词时统一调用 hybrid 混合检索并展示命中程度）
  const hybridSearchQuery = useQuery({
    queryKey: [
      'mistakes',
      'search',
      {
        q: activeSearchQuery,
        topicId: selectedTopicId,
        classId: selectedClassId,
        studentId: selectedStudentId,
        favorite: favoriteOnly,
        seq: searchSeq,
      },
    ],
    queryFn: () =>
      api.searchMistakes({
        q: activeSearchQuery,
        mode: 'hybrid',
        topicId: selectedTopicId ?? undefined,
        classId: selectedClassId ?? undefined,
        studentId: selectedStudentId ?? undefined,
        favorite: favoriteOnly ? true : undefined,
        limit: 60,
      }),
    enabled: Boolean(activeSearchQuery) && !imageSearchState,
  });

  const imageSearchMutation = useMutation({
    mutationFn: async (vars: {
      file: File;
      seq: number;
      filters: { classId?: string; studentId?: string; topicId?: string; favorite?: boolean };
    }) => {
      const prepared = await prepareSingleQuestionPhoto(vars.file, {
        maxBytes: MISTAKE_IMAGE_MAX_BYTES,
        compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
      });
      const res = await mistakesApi.searchMistakesByImage({
        imageData: prepared.data,
        imageMime: prepared.mime,
        limit: 20,
        ...(vars.filters.classId ? { classId: vars.filters.classId } : {}),
        ...(vars.filters.studentId ? { studentId: vars.filters.studentId } : {}),
        ...(vars.filters.topicId ? { topicId: vars.filters.topicId } : {}),
        ...(vars.filters.favorite !== undefined ? { favorite: vars.filters.favorite } : {}),
      });
      return { res, seq: vars.seq };
    },
    onMutate: () => {
      resetFocusAndScroll();
    },
    onSuccess: ({ res, seq }) => {
      if (seq !== searchRequestSeqRef.current) return;
      setImageSearchState(res);
      resetFocusAndScroll();
      push(
        res.items.length > 0
          ? `拍照识别完成，找到 ${res.items.length} 道相似错题`
          : '已识别题目，高频错题中暂无高度相似的原题',
        res.items.length > 0 ? 'success' : 'info',
      );
    },
    onError: (err, vars) => {
      if (isSilentRequestError(err)) return;
      if (vars.seq !== searchRequestSeqRef.current) return;
      push((err as Error).message || '拍照识别失败，请重试', 'error');
    },
  });

  const triggerImageSearch = (file: File | undefined) => {
    if (!file || imageSearchMutation.isPending) return;
    const seq = ++searchRequestSeqRef.current;
    imageSearchMutation.mutate({
      file,
      seq,
      filters: {
        classId: selectedClassId ?? undefined,
        studentId: selectedStudentId ?? undefined,
        topicId: selectedTopicId ?? undefined,
        favorite: favoriteOnly ? true : undefined,
      },
    });
  };

  const isSearchMode = Boolean(imageSearchState || activeSearchQuery);
  const rawList: MistakeView[] = useMemo(() => {
    if (imageSearchState) return imageSearchState.items;
    if (activeSearchQuery) return hybridSearchQuery.data ?? [];
    return mistakesQuery.data ?? [];
  }, [imageSearchState, activeSearchQuery, hybridSearchQuery.data, mistakesQuery.data]);

  const isListLoading = imageSearchMutation.isPending
    ? true
    : imageSearchState
      ? false
      : activeSearchQuery
        ? hybridSearchQuery.isPending || hybridSearchQuery.isFetching
        : mistakesQuery.isLoading;

  const isListError = !imageSearchState && (activeSearchQuery ? hybridSearchQuery.isError : mistakesQuery.isError);
  const listError = activeSearchQuery ? hybridSearchQuery.error : mistakesQuery.error;

  const renderedClusters = useMemo(() => {
    if (isListLoading || isListError) return [];
    return clusterMistakes(rawList, sortBy, isSearchMode);
  }, [isListLoading, isListError, rawList, sortBy, isSearchMode]);

  const overview = isUnfilteredBrowse
    ? { total: renderedClusters.length, highFrequency: renderedClusters.filter((c) => c.errorCount >= 2).length }
    : overviewQuery.data;

  const isFilteredOrSearched = Boolean(
    imageSearchState ||
      activeSearchQuery ||
      selectedClassId ||
      selectedStudentId ||
      selectedTopicId ||
      favoriteOnly,
  );

  const patchLocalMistakeCaches = (updatedInput: MistakeView | MistakeView[]) => {
    const list = Array.isArray(updatedInput) ? updatedInput : [updatedInput];
    const byId = new Map(list.map((item) => [item.id, item]));
    setImageSearchState((prev) =>
      prev
        ? {
            ...prev,
            items: prev.items.map((m) => {
              const hit = byId.get(m.id);
              return hit ? { ...hit, matchMeta: m.matchMeta } : m;
            }),
          }
        : prev,
    );
    queryClient.setQueriesData<MistakeView[]>({ queryKey: ['mistakes'] }, (rows) =>
      Array.isArray(rows)
        ? rows.map((m) => {
            const hit = byId.get(m.id);
            return hit ? { ...hit, matchMeta: m.matchMeta } : m;
          })
        : rows,
    );
  };

  return {
    mistakesQuery, overviewQuery, studentOptions, activeStudentLabel, hybridSearchQuery,
    imageSearchMutation, triggerImageSearch, isListLoading, isListError, listError,
    renderedClusters, overview, isFilteredOrSearched, patchLocalMistakeCaches,
  };
}
