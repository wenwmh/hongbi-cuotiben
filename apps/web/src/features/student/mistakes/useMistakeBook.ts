import { isMistakeSnapshotStale, useCorrectionSources } from '../../mistakes/useCorrectionSources';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { StudentMistakeView } from '@hongbi/schema';
import { api } from '@/lib/api';
import { type MistakeSourceFilter } from '@/lib/studentApi';
import { isAssignmentCorrectionComplete, parseAssignmentQueueParams } from '../mistakeLearningState';
import { useMistakeSearch } from './useMistakeSearch';
import { useTodayReview } from './useTodayReview';

export function useMistakeBook(source?: MistakeSourceFilter) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [focusedResult, setFocusedResult] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [pinnedDetail, setPinnedDetail] = useState<StudentMistakeView | null>(null);
  // 本次作业连续订正队列游标（与 URL ?assignmentId=&queue= 联动）
  const [assignmentQueueIndex, setAssignmentQueueIndex] = useState(0);
  const [assignmentSkippedIds, setAssignmentSkippedIds] = useState<string[]>([]);

  const listTopRef = useRef<HTMLDivElement>(null);
  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    staleTime: 60_000,
    retry: false,
  });
  const currentUserId = meQuery.data?.id ?? null;

  const assignmentQueueParam = useMemo(() => parseAssignmentQueueParams(searchParams), [searchParams]);
  const inAssignmentQueue = assignmentQueueParam.queueIds.length > 0;
  const assignmentQueueSignature = `${assignmentQueueParam.assignmentId ?? ''}:${assignmentQueueParam.queueIds.join(',')}`;

  const deepLinkMistakeId = searchParams.get('id');
  const deepLinkQuestionResultId = searchParams.get('questionResultId');

  const clearDeepLinkParams = () => {
    if (searchParams.has('id') || searchParams.has('questionResultId')) {
      const next = new URLSearchParams(searchParams);
      next.delete('id');
      next.delete('questionResultId');
      setSearchParams(next, { replace: true });
    }
  };

  const exitAssignmentQueue = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('assignmentId');
    next.delete('queue');
    setSearchParams(next, { replace: true });
    setAssignmentQueueIndex(0);
    setAssignmentSkippedIds([]);
    setPinnedDetail(null);
    setMobileDetailOpen(false);
  };

  const resetFocus = () => {
    setFocusedResult(null);
    setSelectedId(null);
    setPinnedDetail(null);
    setMobileDetailOpen(false);
    clearDeepLinkParams();
    if (listTopRef.current) {
      listTopRef.current.scrollTop = 0;
    }
  };

  const search = useMistakeSearch(source, inAssignmentQueue, () => {
    setTodayFocusSession(null);
    resetFocus();
  });
  const { activeSource, rawMistakes, todayReviewQueue, mistakes, mistakesQuery, imageSearchState, clearSearch } = search;
  const today = useTodayReview(
    rawMistakes, todayReviewQueue, pinnedDetail, setPinnedDetail, setMobileDetailOpen,
  );
  const { todayFocusSession, setTodayFocusSession, todaySessionMistakes } = today;

  function resetForLink() {
    clearSearch();
    setTodayFocusSession(null);
    setPinnedDetail(null);
  }

  useEffect(() => {
    if (!deepLinkQuestionResultId && !deepLinkMistakeId) return;
    resetForLink();
  }, [deepLinkQuestionResultId, deepLinkMistakeId]);

  useEffect(() => {
    setFocusedResult(null);
    setAssignmentQueueIndex(0);
    setAssignmentSkippedIds([]);
    if (inAssignmentQueue) resetForLink();
  }, [assignmentQueueSignature, inAssignmentQueue]);

  const sources = useCorrectionSources(
    currentUserId,
    mistakesQuery.data,
    inAssignmentQueue ? assignmentQueueParam.queueIds : deepLinkQuestionResultId ? [deepLinkQuestionResultId] : [],
    inAssignmentQueue,
    activeSource,
  );
  const assignmentQueueMistakes = inAssignmentQueue && !sources.loading ? sources.queue : [];
  const deepMatch = deepLinkMistakeId
    ? mistakes.find(m => m.id === deepLinkMistakeId)
    : sources.queue[0];

  const resolveFreshSnapshot = (item: StudentMistakeView | null): StudentMistakeView | null => {
    if (!item) return null;
    if (pinnedDetail && pinnedDetail.id === item.id) {
      return isMistakeSnapshotStale(pinnedDetail, item) ? item : pinnedDetail;
    }
    return item;
  };

  const activeMistake = useMemo(() => {
    if (inAssignmentQueue) {
      if (assignmentQueueMistakes.length === 0) return null;
      const safeIdx = Math.min(Math.max(0, assignmentQueueIndex), assignmentQueueMistakes.length - 1);
      return resolveFreshSnapshot(assignmentQueueMistakes[safeIdx]);
    }

    if (todayFocusSession) {
      return resolveFreshSnapshot(todaySessionMistakes[todayFocusSession.index] ?? null);
    }

    if (deepLinkQuestionResultId || deepLinkMistakeId) return deepMatch ?? null;
    const targetId = selectedId ?? mistakes[0]?.id ?? null;

    if (!targetId) return pinnedDetail;
    const listMatch = mistakes.find((m) => m.id === targetId) ?? null;
    if (pinnedDetail?.id === targetId) return resolveFreshSnapshot(listMatch ?? pinnedDetail);
    return listMatch ?? mistakes[0] ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    inAssignmentQueue,
    assignmentQueueMistakes,
    assignmentQueueIndex,
    todayFocusSession,
    todaySessionMistakes,
    mistakes,
    selectedId,
    pinnedDetail,
    deepLinkMistakeId,
    deepLinkQuestionResultId,
    deepMatch,
  ]);

  const activeIndex = useMemo(() => {
    if (!activeMistake) return -1;
    if (inAssignmentQueue) {
      return assignmentQueueMistakes.findIndex((m) => m.id === activeMistake.id);
    }
    if (todayFocusSession) {
      return todaySessionMistakes.findIndex((m) => m.id === activeMistake.id);
    }
    return mistakes.findIndex((m) => m.id === activeMistake.id);
  }, [
    activeMistake,
    inAssignmentQueue,
    assignmentQueueMistakes,
    todayFocusSession,
    todaySessionMistakes,
    mistakes,
  ]);

  // 一次性消费深链参数 ?id= / ?questionResultId=（仅在非本次作业队列模式时）
  useEffect(() => {
    if (inAssignmentQueue) return;
    if (!deepLinkMistakeId && !deepLinkQuestionResultId) return;
    if (!imageSearchState && !mistakesQuery.isSuccess) return;

    if (!deepMatch) return;
    if (!mistakes.some(m => m.id === deepMatch.id)) setPinnedDetail(deepMatch);
    setFocusedResult(deepLinkQuestionResultId);
    setSelectedId(deepMatch.id);
    setMobileDetailOpen(true);

    clearDeepLinkParams();
  }, [
    inAssignmentQueue,
    deepLinkMistakeId,
    deepLinkQuestionResultId,
    deepMatch,
    mistakes,
    mistakesQuery.isSuccess,
    imageSearchState,
    searchParams,
    setSearchParams,
  ]);

  useEffect(() => {
    if (mobileDetailOpen && !activeMistake) {
      setMobileDetailOpen(false);
    }
  }, [mobileDetailOpen, activeMistake]);

  const isLoading = mistakesQuery.isLoading || search.imageSearchPending || sources.loading;
  const inFocusMode = inAssignmentQueue || todayFocusSession !== null;
  const attemptFocus = {
    source: activeSource,
    resultId: deepLinkQuestionResultId ?? focusedResult,
    queueIds: assignmentQueueParam.queueIds,
    select: setFocusedResult,
  };
  const assignmentCompletedCount = useMemo(
    () => assignmentQueueMistakes.filter(isAssignmentCorrectionComplete).length,
    [assignmentQueueMistakes],
  );

  const assignmentBackPath = assignmentQueueParam.assignmentId
    ? `/student/assignments/${encodeURIComponent(assignmentQueueParam.assignmentId)}`
    : '/student/assignments';

  return {
    source: activeSource, search, today, currentUserId, listTopRef,
    selectedId, setSelectedId, setFocusedResult, pinnedDetail, setPinnedDetail,
    mobileDetailOpen, setMobileDetailOpen, clearDeepLinkParams, resetFocus,
    activeMistake, activeIndex, attemptFocus, sources, isLoading, inFocusMode,
    deepMatch, deepLinkMistakeId, deepLinkQuestionResultId,
    inAssignmentQueue, assignmentQueueMistakes, assignmentQueueIndex, setAssignmentQueueIndex,
    assignmentSkippedIds, setAssignmentSkippedIds, assignmentCompletedCount,
    assignmentBackPath, exitAssignmentQueue,
  };
}

export type MistakeBook = ReturnType<typeof useMistakeBook>;
