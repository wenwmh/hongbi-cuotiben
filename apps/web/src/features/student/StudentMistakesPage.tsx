import { isMistakeSnapshotStale, useCorrectionSources } from '../mistakes/useCorrectionSources';
import { AttemptFeedback, AttemptQuestion, hasAttemptFeedback, useAttemptView, type AttemptFocus } from '../mistakes/AttemptView';
import '../mistakes/student.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import {
  ArrowLeft,
  BookMarked,
  Camera,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  ImagePlus,
  ListChecks,
  Search,
  Send,
  SkipForward,
  PenLine,
  Star,
  X,
} from 'lucide-react';
import { StudentHistoryControls } from './StudentHistoryControls';
import type { MistakeHistoryQuery, StudentMistakeView } from '@hongbi/schema';
import { api } from '@/lib/api';
import { studentApi, mistakeSources, type MistakeSourceFilter, type EnrichedStudentMistakeView } from '@/lib/studentApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import {
  prepareSingleQuestionPhoto,
  SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES,
  UPLOAD_COMPRESS_THRESHOLD_BYTES,
} from '@/lib/files';
import { formatDateTime } from '@/lib/format';
import {
  getReviewReminder,
  matchTierBadgeClass,
  MISTAKE_IMAGE_MAX_BYTES,
  listStudentMistakes,
  mistakesApi,
  normalizeStudentMistake,
  resolveCorrectionImageMime,
  resolveCorrectionImageMimeAsync,
  reviewVerdictMeta,
  splitHighlightSegments,
} from '@/lib/mistakesApi';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Button, FormError, Input, Spinner, Textarea, cn } from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { ContentSoftSwap, TRANSITION_SNAPPY } from '@/components/ui/motion';
import { formatMathSummaryText, MathText } from '@/components/MathText';
import { StudentAnswerSlice } from './StudentAnswerSlice';
import { SafeImage } from '@/components/SafeImage';
import { useToast } from '@/app/providers';
import { formatFileSize, StudentImageLightbox, type LightboxImageItem } from './studentUi';
import {
  clearStudentMistakeDraft,
  getStudentMistakeDraft,
  setStudentMistakeDraft,
} from './studentDraftCache';
import {
  AI_PASS_DISCLAIMER,
  buildTodayReviewQueue,
  deriveMistakeLearningState,
  getMistakeLearningStateMeta,
  isAssignmentCorrectionComplete,
  isPendingReviewMistake,
  MASTER_UNVERIFIED_CONFIRM_TEXT,
  parseAssignmentQueueParams,
  requiresMasteryConfirmation,
  summarizeMistakeStates,
} from './mistakeLearningState';
import { StudentHintBottomSheet } from './StudentHintBottomSheet';

type MistakeFilter = 'all' | 'pending_review' | 'uncorrected' | 'mastered' | 'favorite';

function renderHighlighted(text: string, terms?: readonly string[]) {
  const segments = splitHighlightSegments(text, terms);
  if (segments.length === 1 && !segments[0].hit) return text;
  return segments.map((seg, i) =>
    seg.hit ? (
      <mark
        key={i}
        className="rounded-[2px] bg-[var(--brand-tint)] px-0.5 text-[var(--brand-ink)]"
      >
        {seg.text}
      </mark>
    ) : (
      <span key={i}>{seg.text}</span>
    ),
  );
}

const FILTER_OPTIONS: Array<{ value: MistakeFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'pending_review', label: '待复习' },
  { value: 'uncorrected', label: '待订正' },
  { value: 'mastered', label: '已掌握' },
  { value: 'favorite', label: '收藏' },
];

function formatSourceSummary(source: StudentMistakeView['source']): string {
  if (!source) return '自主收录错题';
  const parts: string[] = [];
  if (source.questionNo) parts.push(`第 ${source.questionNo} 题`);
  if (source.assignmentTitle) parts.push(source.assignmentTitle);
  else if (source.className) parts.push(source.className);
  return parts.join(' · ') || '课后作业错题';
}

export function StudentMistakesPage() {
  const [params] = useSearchParams();
  const raw = params.get('source');
  const source = mistakeSources.find((value) => value === raw);
  return <StudentMistakesBook key={source} source={source} />;
}

function StudentMistakesBook({ source }: { source?: MistakeSourceFilter }) {
  const [range, setRange] = useState<MistakeHistoryQuery>({});
  const queryClient = useQueryClient();
  const { push } = useToast();
  const reducedMotion = useReducedMotion() ?? false;
  const patchLock = useSubmitLock();
  const [searchParams, setSearchParams] = useSearchParams();

  const [filter, setFilter] = useState<MistakeFilter>('all');
  const [searchInput, setSearchInput] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [focusedResult, setFocusedResult] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [pinnedDetail, setPinnedDetail] = useState<StudentMistakeView | null>(null);
  const [imageSearchState, setImageSearchState] = useState<{
    extractedQuery: string;
    extractedSummary: string;
    items: StudentMistakeView[];
  } | null>(null);
  const [imageSearchPending, setImageSearchPending] = useState(false);
  const [recheckingMap, setRecheckingMap] = useState<Record<string, number>>({});
  const [bgRecheckNotice, setBgRecheckNotice] = useState<{
    mistakeId: string;
    title: string;
    verdictLabel: string;
  } | null>(null);

  // 今日复习专注队列状态
  const [todayFocusSession, setTodayFocusSession] = useState<{
    ids: string[];
    reasons: Record<string, string>;
    index: number;
    skippedIds: string[];
  } | null>(null);

  // 本次作业连续订正队列游标（与 URL ?assignmentId=&queue= 联动）
  const [assignmentQueueIndex, setAssignmentQueueIndex] = useState(0);
  const [assignmentSkippedIds, setAssignmentSkippedIds] = useState<string[]>([]);

  const imageSearchInputRef = useRef<HTMLInputElement>(null);
  const imageSearchAbortRef = useRef<AbortController | null>(null);
  const imageSearchGenRef = useRef(0);
  const listTopRef = useRef<HTMLDivElement>(null);
  const activeMistakeIdRef = useRef<string | null>(null);

  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    staleTime: 60_000,
    retry: false,
  });
  const currentUserId = meQuery.data?.id ?? null;

  const cancelInFlightImageSearch = () => {
    imageSearchGenRef.current += 1;
    imageSearchAbortRef.current?.abort();
    imageSearchAbortRef.current = null;
    setImageSearchPending(false);
  };

  useEffect(() => {
    return () => {
      imageSearchGenRef.current += 1;
      imageSearchAbortRef.current?.abort();
      imageSearchAbortRef.current = null;
    };
  }, []);

  const assignmentQueueParam = useMemo(() => parseAssignmentQueueParams(searchParams), [searchParams]);
  const inAssignmentQueue = assignmentQueueParam.queueIds.length > 0;
  const sourceFiltered = Boolean((source && source !== 'all') || (!inAssignmentQueue && range.from));
  const assignmentQueueSignature = `${assignmentQueueParam.assignmentId ?? ''}:${assignmentQueueParam.queueIds.join(',')}`;

  const deepLinkMistakeId = searchParams.get('id');
  const deepLinkQuestionResultId = searchParams.get('questionResultId');

  useEffect(() => {
    if (!deepLinkQuestionResultId && !deepLinkMistakeId) return;
    cancelInFlightImageSearch();
    setTodayFocusSession(null);
    setImageSearchState(null);
    setFilter('all');
    setSearchInput('');
    setPinnedDetail(null);
  }, [deepLinkQuestionResultId, deepLinkMistakeId]);

  useEffect(() => {
    setFocusedResult(null);
    setAssignmentQueueIndex(0);
    setAssignmentSkippedIds([]);
    if (assignmentQueueParam.queueIds.length > 0) {
      cancelInFlightImageSearch();
      setTodayFocusSession(null);
      setImageSearchState(null);
      setFilter('all');
      setSearchInput('');
      setPinnedDetail(null);
    }
  }, [assignmentQueueSignature, assignmentQueueParam.queueIds.length]);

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

  const queryParams = useMemo(() => {
    if (inAssignmentQueue) return { source };
    return {
      source, ...range,
      ...(filter === 'favorite' ? { favorite: true } : {}),
      ...(filter === 'uncorrected' ? { corrected: false } : {}),
      ...(searchInput.trim() ? { q: searchInput.trim() } : {}),
    };
  }, [filter, searchInput, inAssignmentQueue, source, range]);

  const mistakesQuery = useQuery({
    queryKey: ['student', 'mistakes', queryParams],
    queryFn: () => listStudentMistakes(queryParams),
    meta: { sourceFiltered },
  });

  const runImageSearch = async (file: File) => {
    cancelInFlightImageSearch();
    const myGen = imageSearchGenRef.current;
    const startedEpoch = getSessionEpoch();
    const controller = new AbortController();
    imageSearchAbortRef.current = controller;
    setImageSearchPending(true);
    try {
      const prepared = await prepareSingleQuestionPhoto(file, {
        maxBytes: MISTAKE_IMAGE_MAX_BYTES,
        compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
      });
      if (
        imageSearchGenRef.current !== myGen ||
        controller.signal.aborted ||
        getSessionEpoch() !== startedEpoch
      ) {
        return;
      }
      const res = await mistakesApi.searchStudentMistakesByImage(
        {
          imageData: prepared.data,
          imageMime: prepared.mime,
          limit: 20,
        },
        { signal: controller.signal },
      );
      if (
        imageSearchGenRef.current !== myGen ||
        controller.signal.aborted ||
        getSessionEpoch() !== startedEpoch
      ) {
        return;
      }
      setTodayFocusSession(null);
      setImageSearchState({ ...res, items: res.items.map(normalizeStudentMistake) });
      resetFocus();
      if (sourceFiltered) return;
      push(
        res.items.length > 0
          ? `已识别题目，找到 ${res.items.length} 道同类错题`
          : '已识别题目，暂未在错题本中找到高度匹配的同类题',
        res.items.length > 0 ? 'success' : 'info',
      );
    } catch (err) {
      if (
        imageSearchGenRef.current !== myGen ||
        controller.signal.aborted ||
        getSessionEpoch() !== startedEpoch ||
        err instanceof StaleSessionError ||
        (err as { name?: string })?.name === 'AbortError'
      ) {
        return;
      }
      push((err as Error).message || '拍照找同类错题失败，请重试', 'error');
    } finally {
      if (imageSearchGenRef.current === myGen) {
        imageSearchAbortRef.current = null;
        setImageSearchPending(false);
      }
    }
  };

  const rawMistakes = useMemo(() => {
    const rows = mistakesQuery.data ?? [];
    if (inAssignmentQueue || !imageSearchState) return rows;
    if (!sourceFiltered) return imageSearchState.items;
    const byId = new Map(rows.map((row) => [row.id, row]));
    return imageSearchState.items.flatMap(({ id, matchMeta }) => {
      const row = byId.get(id);
      return row ? [{ ...row, matchMeta }] : [];
    });
  }, [inAssignmentQueue, imageSearchState, sourceFiltered, mistakesQuery.data]);

  const mistakes = useMemo(() => {
    if (imageSearchState || inAssignmentQueue) return rawMistakes;
    if (filter === 'pending_review') return rawMistakes.filter((m) => isPendingReviewMistake(m));
    if (filter === 'mastered') {
      return rawMistakes.filter((m) => deriveMistakeLearningState(m) === 'self_mastered');
    }
    return rawMistakes;
  }, [rawMistakes, filter, imageSearchState, inAssignmentQueue]);

  const stateSummary = useMemo(() => summarizeMistakeStates(rawMistakes), [rawMistakes]);
  const todayReviewQueue = useMemo(() => buildTodayReviewQueue(rawMistakes), [rawMistakes]);

  const sources = useCorrectionSources(
    currentUserId,
    mistakesQuery.data,
    inAssignmentQueue ? assignmentQueueParam.queueIds : deepLinkQuestionResultId ? [deepLinkQuestionResultId] : [],
    inAssignmentQueue,
    source,
  );
  const assignmentQueueMistakes = inAssignmentQueue && !sources.loading ? sources.queue : [];
  const deepMatch = deepLinkMistakeId
    ? mistakes.find(m => m.id === deepLinkMistakeId)
    : sources.queue[0];

  // 今日复习专注队列实时映射（保留用户锁定顺序，同时同步最新状态）
  const todaySessionMistakes = useMemo(() => {
    if (!todayFocusSession) return [];
    const byId = new Map<string, StudentMistakeView>();
    for (const m of rawMistakes) byId.set(m.id, m);
    if (pinnedDetail) {
      const existing = byId.get(pinnedDetail.id);
      if (!existing || !isMistakeSnapshotStale(pinnedDetail, existing)) {
        byId.set(pinnedDetail.id, pinnedDetail);
      }
    }
    return todayFocusSession.ids
      .map((id) => byId.get(id))
      .filter((item): item is StudentMistakeView => Boolean(item));
  }, [todayFocusSession, rawMistakes, pinnedDetail]);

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

  activeMistakeIdRef.current = activeMistake?.id ?? null;

  const syncMistakeCaches = (updated: StudentMistakeView) => {
    // Writes return the latest answer across all sources. Refetch scoped views with their own filters.
    const merge = (m: StudentMistakeView) =>
      m.id === updated.id && !isMistakeSnapshotStale(updated, m)
        ? { ...updated, matchMeta: m.matchMeta }
        : m;
    if (!sourceFiltered) setImageSearchState((prev) => prev && { ...prev, items: prev.items.map(merge) });
    queryClient.setQueriesData<StudentMistakeView[]>(
      {
        queryKey: ['student', 'mistakes'],
        predicate: (query) => !query.meta?.sourceFiltered,
      },
      (prev) => Array.isArray(prev) ? prev.map(merge) : prev,
    );
    void queryClient.invalidateQueries({ queryKey: ['student', 'mistakes'] });
    void queryClient.invalidateQueries({ queryKey: ['student', 'mistake-attempt'] });
  };

  const handleMistakeUpdated = (
    response: StudentMistakeView,
    meta?: { isAsyncAiReview?: boolean; verdictLabel?: string },
  ) => {
    const updated = normalizeStudentMistake(response);
    syncMistakeCaches(updated);
    const stillOnSameMistake = activeMistakeIdRef.current === updated.id;
    const currentSnapshot =
      (pinnedDetail?.id === updated.id ? pinnedDetail : null) ??
      rawMistakes.find((m) => m.id === updated.id) ??
      null;
    const canPin = !sourceFiltered && (!currentSnapshot || !isMistakeSnapshotStale(updated, currentSnapshot));

    if (stillOnSameMistake) {
      setSelectedId(updated.id);
      if (canPin) {
        setPinnedDetail(updated);
      }
      if (meta?.isAsyncAiReview && meta.verdictLabel) {
        push(`AI 复批完成：${meta.verdictLabel}`, 'info');
      }
      return;
    }
    // 学生已切到其他题目：绝不抢占焦点或篡改 selectedId，仅更新缓存并展示轻量非抢焦提示
    if (canPin) {
      setPinnedDetail((cur) =>
        cur?.id === updated.id && !isMistakeSnapshotStale(updated, cur) ? updated : cur,
      );
    }
    if (meta?.isAsyncAiReview) {
      setBgRecheckNotice({
        mistakeId: updated.id,
        title: updated.title,
        verdictLabel: meta.verdictLabel ?? '已完成',
      });
    }
  };

  const recheckExistingMutation = useMutation({
    mutationFn: async ({ mistakeId, index }: { mistakeId: string; index: number }) => {
      const startedEpoch = getSessionEpoch();
      const res = await mistakesApi.checkStudentMistakeCorrection(mistakeId, {
        correctionIndex: index,
      });
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      return res;
    },
    onMutate: ({ mistakeId, index }) => {
      setRecheckingMap((prev) => ({ ...prev, [mistakeId]: index }));
    },
    onSuccess: (res) => {
      const verdictLabel = reviewVerdictMeta(res.review.verdict).label;
      handleMistakeUpdated(res.mistake, { isAsyncAiReview: true, verdictLabel });
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      push((err as Error).message || 'AI 复批失败，请重试', 'error');
    },
    onSettled: (_data, _err, vars) => {
      setRecheckingMap((prev) => {
        if (!(vars.mistakeId in prev)) return prev;
        const next = { ...prev };
        delete next[vars.mistakeId];
        return next;
      });
    },
  });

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

  const patchMutation = useMutation({
    mutationFn: async ({
      id,
      patch,
    }: {
      id: string;
      patch: { favorite?: boolean; mastered?: boolean };
    }) => {
      const startedEpoch = getSessionEpoch();
      const updated = await studentApi.patchMyMistake(id, patch);
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      return normalizeStudentMistake(updated);
    },
    onSuccess: (updated) => {
      syncMistakeCaches(updated);
      if (sourceFiltered) return;
      if (activeMistakeIdRef.current === updated.id || selectedId === updated.id) {
        setSelectedId(updated.id);
        setPinnedDetail((cur) =>
          cur && cur.id === updated.id && isMistakeSnapshotStale(updated, cur) ? cur : updated,
        );
      } else {
        setPinnedDetail((cur) =>
          cur?.id === updated.id && !isMistakeSnapshotStale(updated, cur) ? updated : cur,
        );
      }
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      push(`操作失败：${(err as Error).message}`, 'error');
    },
    onSettled: () => {
      patchLock.release();
    },
  });

  const openMistake = (id: string) => {
    setFocusedResult(null);
    setSelectedId(id);
    setPinnedDetail(null);
    setMobileDetailOpen(true);
    setBgRecheckNotice((cur) => (cur?.mistakeId === id ? null : cur));
    clearDeepLinkParams();
  };

  const startTodayReviewQueue = () => {
    if (todayReviewQueue.length === 0) return;
    const reasons: Record<string, string> = {};
    for (const item of todayReviewQueue) {
      reasons[item.mistake.id] = item.reasonLabel;
    }
    setTodayFocusSession({
      ids: todayReviewQueue.map((item) => item.mistake.id),
      reasons,
      index: 0,
      skippedIds: [],
    });
    setPinnedDetail(null);
    setMobileDetailOpen(true);
  };

  const exitTodayReviewQueue = () => {
    setTodayFocusSession(null);
    setPinnedDetail(null);
    setMobileDetailOpen(false);
  };

  const advanceTodayReview = (skipCurrent: boolean) => {
    setTodayFocusSession((prev) => {
      if (!prev) return prev;
      const currentId = prev.ids[prev.index];
      const nextSkipped =
        skipCurrent && currentId && !prev.skippedIds.includes(currentId)
          ? [...prev.skippedIds, currentId]
          : prev.skippedIds;
      return {
        ...prev,
        index: prev.index + 1,
        skippedIds: nextSkipped,
      };
    });
    setPinnedDetail(null);
  };

  const reviewSkippedTodayItems = () => {
    setTodayFocusSession((prev) => {
      if (!prev || prev.skippedIds.length === 0) return prev;
      return {
        ...prev,
        ids: [...prev.skippedIds],
        index: 0,
        skippedIds: [],
      };
    });
    setPinnedDetail(null);
  };

  const isLoading = mistakesQuery.isLoading || imageSearchPending || sources.loading;
  const inFocusMode = inAssignmentQueue || todayFocusSession !== null;
  const showTodayReviewCard =
    !inFocusMode &&
    !imageSearchState &&
    filter === 'all' &&
    !searchInput.trim() &&
    !isLoading &&
    !mistakesQuery.isError &&
    rawMistakes.length > 0;

  const todayBreakdownParts = [
    stateSummary.needsRevisionCount && stateSummary.needsRevisionCount + ' 道仍需完善',
    stateSummary.unattemptedCount && stateSummary.unattemptedCount + ' 道未尝试',
    stateSummary.dueReviewCount && stateSummary.dueReviewCount + ' 道到期复盘',
  ].filter(Boolean);

  const attemptFocus = {
    source,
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

  const todayTotal = todaySessionMistakes.length;
  const todayDone = Boolean(todayFocusSession && todayFocusSession.index >= todayTotal);
  const todayCurrentReason =
    todayFocusSession && activeMistake ? todayFocusSession.reasons[activeMistake.id] : undefined;

  return (
    <div className="hb-student-book mx-auto w-full max-w-5xl space-y-4">
      {!isLoading && !mistakesQuery.isError && !inAssignmentQueue && (deepLinkMistakeId || deepLinkQuestionResultId) && !deepMatch && (
        <div role="alert" className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-4 text-sm">
          {sources.error ? '历史来源读取失败' : '未找到这道错题，请核对成绩单或返回列表。'}
          {sources.error && <Button onClick={() => void sources.retry()}>重试</Button>}
          <Button onClick={resetFocus}>返回错题列表</Button>
        </div>
      )}
      {/* 练习册题头（手机进入单页订正或专注队列时退场让位于单页纸眉/队列栏） */}
      <header
        className={cn(
          'flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-[var(--border-default)] pb-3',
          (mobileDetailOpen || inFocusMode) && 'hidden md:flex',
        )}
      >
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)] sm:text-[22px]">
            个人错题本
          </h1>
          <span className="text-xs text-[var(--ink-muted)]">
            活页索引 · 一页一题专注订正
          </span>
        </div>

        {!isLoading && !mistakesQuery.isError && (
          <p
            data-slot="mistakes-header-summary"
            className="font-mono-data text-xs text-[var(--ink-secondary)]"
          >
            {imageSearchState ? (
              <>
                同类检索{' '}
                <strong className="font-semibold text-[var(--brand-ink)]">
                  {mistakes.length}
                </strong>{' '}
                题
              </>
            ) : filter === 'all' && !searchInput.trim() ? (
              <>
                共{' '}
                <strong className="font-semibold text-[var(--ink-primary)]">
                  {stateSummary.total}
                </strong>{' '}
                题{' · '}待复习 / 需完善{' '}
                <strong
                  data-slot="pending-review-count"
                  className={cn(
                    'font-semibold',
                    stateSummary.pendingReviewCount > 0
                      ? 'text-[var(--verdict-wrong)]'
                      : 'text-[var(--verdict-correct)]',
                  )}
                >
                  {stateSummary.pendingReviewCount}
                </strong>
              </>
            ) : (
              <>
                当前筛选{' '}
                <strong className="font-semibold text-[var(--ink-primary)]">
                  {mistakes.length}
                </strong>{' '}
                题
              </>
            )}
          </p>
        )}
      </header>

      <div hidden={inFocusMode} className={mobileDetailOpen ? 'hidden md:block' : undefined}><StudentHistoryControls
        scope={{ ...range, source }} mistakes={mistakes} loading={isLoading || mistakesQuery.isError}
        onChange={next => { resetFocus(); setRange(next); }} /></div>
      {/* 今日复习建议 */}
      {showTodayReviewCard && (
        <section
          aria-label="今日建议复习"
          data-slot="today-review-card"
          className={cn(
            'rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-card)] px-4 py-3.5',
            mobileDetailOpen && 'hidden md:block',
          )}
        >
          {todayReviewQueue.length > 0 ? (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ListChecks className="h-4 w-4 shrink-0 text-[var(--ink-primary)]" />
                  <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                    今天建议复习 {todayReviewQueue.length} 道
                  </h2>
                </div>
                <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
                  优先练还没完全掌握的题
                  {todayBreakdownParts.length > 0
                    ? ` · ${todayBreakdownParts.join(' · ')}`
                    : ''}
                </p>
              </div>
              <Button
                type="button"
                variant="brand"
                onClick={startTodayReviewQueue}
                className="min-h-[44px] w-full shrink-0 rounded-[4px] bg-[var(--action-primary)] px-4 text-xs font-semibold text-white hover:bg-[var(--action-primary-hover)] sm:w-auto"
              >
                开始今日复习（{todayReviewQueue.length} 道）
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--verdict-correct)]" />
                <p className="text-xs font-medium text-[var(--ink-primary)]">
                  今天没有待复习错题，可随时在下方目录按需巩固。
                </p>
              </div>
              <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                自评已掌握 {stateSummary.selfMasteredCount} / {stateSummary.total}
              </span>
            </div>
          )}
        </section>
      )}

      {/* ==================== 专注模式 A：本次作业连续订正队列（?assignmentId=...&queue=...） ==================== */}
      {inAssignmentQueue ? (
        <section
          aria-label="本次作业订正队列"
          data-slot="assignment-queue-view"
          className="mx-auto w-full max-w-3xl space-y-3"
        >
          <div
            data-slot="assignment-queue-bar"
            className="space-y-2.5 rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-card)] px-4 py-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Link
                to={assignmentBackPath}
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 text-xs font-medium text-[var(--brand-ink)] transition-colors hover:border-[var(--border-strong)] sm:min-h-[34px]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                本次作业订正 · 返回成绩单
              </Link>
              <button
                type="button"
                onClick={exitAssignmentQueue}
                className="inline-flex min-h-[44px] items-center rounded-[4px] px-2.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] sm:min-h-[34px] cursor-pointer"
              >
                查看全部错题
              </button>
            </div>

            {!isLoading && sources.missing.length > 0 && (
              <p role="alert" className="text-sm text-[var(--verdict-wrong)]">
                {sources.missing.length} 个结果未能匹配错题。
                {sources.error && <Button onClick={() => void sources.retry()}>重试</Button>}
              </p>
            )}
            {assignmentQueueMistakes.length > 0 && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-mono-data font-semibold text-[var(--ink-primary)]">
                    本次作业订正队列（
                    {Math.min(assignmentQueueIndex + 1, assignmentQueueMistakes.length)} /{' '}
                    {assignmentQueueMistakes.length}）
                  </span>
                  <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                    已处理 {assignmentCompletedCount} / {assignmentQueueMistakes.length} 题
                  </span>
                </div>
                <div
                  role="progressbar"
                  aria-label="本次作业订正队列进度"
                  aria-valuemin={1}
                  aria-valuemax={assignmentQueueMistakes.length}
                  aria-valuenow={Math.min(
                    assignmentQueueIndex + 1,
                    assignmentQueueMistakes.length,
                  )}
                  className="h-1.5 w-full overflow-hidden rounded-[3px] bg-[var(--progress-empty)]"
                >
                  <div
                    className="h-full bg-[var(--action-primary)] transition-[width] duration-150"
                    style={{
                      width: `${Math.round(
                        ((Math.min(assignmentQueueIndex + 1, assignmentQueueMistakes.length)) /
                          assignmentQueueMistakes.length) *
                          100,
                      )}%`,
                    }}
                  />
                </div>

                {/* 队列内单题快速切换 + 下一题 / 跳过本题 */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {assignmentQueueMistakes.map((item, idx) => {
                      const st = deriveMistakeLearningState(item);
                      const active = idx === assignmentQueueIndex;
                      const done = st === 'ai_passed' || st === 'self_mastered';
                      const unchecked = st === 'submitted_unchecked';
                      const skipped = !done && !unchecked && assignmentSkippedIds.includes(item.id);
                      const label = item.source?.questionNo
                        ? `第 ${item.source.questionNo} 题`
                        : `第 ${idx + 1} 题`;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          aria-current={active ? 'step' : undefined}
                          onClick={() => {
                            setAssignmentQueueIndex(idx);
                            setPinnedDetail(null);
                          }}
                          className={cn(
                            'inline-flex min-h-[34px] items-center gap-1 rounded-[3px] border px-2 text-[12px] font-medium transition-colors cursor-pointer',
                            'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)]',
                            done && 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]',
                            unchecked && getMistakeLearningStateMeta(st).badgeClass,
                            active && 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]',
                          )}
                        >
                          <span>{label}</span>
                          {done && <CheckCircle2 className="h-3 w-3" />}
                          {unchecked && <span>待 AI 复查</span>}
                          {skipped && <span>已跳过</span>}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={assignmentQueueIndex >= assignmentQueueMistakes.length - 1}
                      onClick={() => {
                        const cur = assignmentQueueMistakes[assignmentQueueIndex];
                        if (cur && !assignmentSkippedIds.includes(cur.id)) {
                          setAssignmentSkippedIds((prev) => [...prev, cur.id]);
                        }
                        setAssignmentQueueIndex((idx) =>
                          Math.min(assignmentQueueMistakes.length - 1, idx + 1),
                        );
                        setPinnedDetail(null);
                      }}
                      className="min-h-[40px] rounded-[4px] px-2.5 text-xs sm:min-h-[34px]"
                    >
                      <SkipForward className="h-3.5 w-3.5" />
                      跳过本题
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="brand"
                      disabled={assignmentQueueIndex >= assignmentQueueMistakes.length - 1}
                      onClick={() => {
                        setAssignmentQueueIndex((idx) =>
                          Math.min(assignmentQueueMistakes.length - 1, idx + 1),
                        );
                        setPinnedDetail(null);
                      }}
                      className="min-h-[44px] rounded-[4px] bg-[var(--action-primary)] px-3 text-xs text-white hover:bg-[var(--action-primary-hover)]"
                    >
                      下一题
                      <ChevronRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              </>
            )}
          </div>

          {isLoading ? (
            <div className="flex items-center justify-center rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] py-12 text-xs text-[var(--ink-secondary)]">
              <Spinner className="mr-2 h-3.5 w-3.5" />
              正在加载本次作业订正队列…
            </div>
          ) : mistakesQuery.isError ? (
            <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-8 text-center">
              <p className="text-xs text-[var(--verdict-wrong)]">
                加载错题失败：{(mistakesQuery.error as Error).message}
              </p>
              <Button
                variant="secondary"
                size="sm"
                className="mt-3 min-h-[38px]"
                onClick={() => void mistakesQuery.refetch()}
              >
                重试
              </Button>
            </div>
          ) : activeMistake ? (
            <ContentSoftSwap swapKey={`${currentUserId ?? 'anon'}:asgn:${activeMistake.id}`}>
              <MistakeWorkbookSheet
                key={`${currentUserId ?? 'anon'}:${activeMistake.id}`}
                userId={currentUserId}
                mistake={activeMistake}
                focus={attemptFocus}
                pageIndex={assignmentQueueIndex}
                totalCount={assignmentQueueMistakes.length}
                hideMobileBackBar
                recheckingIndex={recheckingMap[activeMistake.id] ?? null}
                onRecheckExisting={(mistakeId, index) => {
                  if (mistakeId in recheckingMap) return;
                  recheckExistingMutation.mutate({ mistakeId, index });
                }}
                onBack={exitAssignmentQueue}
                onNavigatePrev={
                  assignmentQueueIndex > 0
                    ? () => {
                        setAssignmentQueueIndex((idx) => Math.max(0, idx - 1));
                        setPinnedDetail(null);
                      }
                    : undefined
                }
                onNavigateNext={
                  assignmentQueueIndex < assignmentQueueMistakes.length - 1
                    ? () => {
                        setAssignmentQueueIndex((idx) =>
                          Math.min(assignmentQueueMistakes.length - 1, idx + 1),
                        );
                        setPinnedDetail(null);
                      }
                    : undefined
                }
                onToggleFavorite={() =>
                  patchLock.trigger(() =>
                    patchMutation.mutate({
                      id: activeMistake.id,
                      patch: { favorite: !activeMistake.favorite },
                    }),
                  )
                }
                onToggleMastered={() =>
                  patchLock.trigger(() =>
                    patchMutation.mutate({
                      id: activeMistake.id,
                      patch: { mastered: !activeMistake.mastered },
                    }),
                  )
                }
                patching={patchLock.locked || patchMutation.isPending}
                onCorrected={(updated, meta) => handleMistakeUpdated(updated, meta)}
              />
            </ContentSoftSwap>
          ) : (
            <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-12 text-center">
              <BookMarked className="mx-auto h-6 w-6 text-[var(--ink-muted)]" />
              <p className="mt-2.5 font-display text-sm font-semibold text-[var(--ink-primary)]">
                暂未在错题本中找到该作业队列对应的题目
              </p>
              <p className="mt-1 text-xs text-[var(--ink-muted)]">
                可返回成绩单核对或切换查看全部错题。
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <Link
                  to={assignmentBackPath}
                  className="inline-flex min-h-[40px] items-center rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 text-xs font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]"
                >
                  返回成绩单
                </Link>
                <Button
                  type="button"
                  variant="brand"
                  onClick={exitAssignmentQueue}
                  className="min-h-[44px] rounded-[4px] bg-[var(--action-primary)] px-3.5 text-xs text-white hover:bg-[var(--action-primary-hover)]"
                >
                  查看全部错题
                </Button>
              </div>
            </div>
          )}
        </section>
      ) : todayFocusSession ? (
        /* ==================== 专注模式 B：今日建议复习队列 ==================== */
        <section
          aria-label="今日复习专注模式"
          data-slot="today-review-focus-view"
          className="mx-auto w-full max-w-3xl space-y-3"
        >
          <div
            data-slot="today-review-focus-bar"
            className="space-y-2.5 rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-card)] px-4 py-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono-data text-xs font-semibold text-[var(--ink-primary)]">
                  {todayDone
                    ? `今日复习 · 已完成 ${todayTotal} / ${todayTotal} 题`
                    : `第 ${todayFocusSession.index + 1} / ${todayTotal} 题`}
                </span>
                {todayCurrentReason && !todayDone && (
                  <span className="rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--brand-ink)]">
                    {todayCurrentReason}
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={exitTodayReviewQueue}
                className="inline-flex min-h-[44px] items-center rounded-[4px] px-2.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] sm:min-h-[34px] cursor-pointer"
              >
                退出队列回到全部错题
              </button>
            </div>

            {todayTotal > 0 && (
              <div
                role="progressbar"
                aria-label="今日复习进度"
                aria-valuemin={0}
                aria-valuemax={todayTotal}
                aria-valuenow={Math.min(todayFocusSession.index + (todayDone ? 0 : 1), todayTotal)}
                className="h-1.5 w-full overflow-hidden rounded-[3px] bg-[var(--progress-empty)]"
              >
                <div
                  className="h-full bg-[var(--action-primary)] transition-[width] duration-150"
                  style={{
                    width: `${Math.round(
                      (Math.min(todayFocusSession.index + (todayDone ? 0 : 1), todayTotal) /
                        todayTotal) *
                        100,
                    )}%`,
                  }}
                />
              </div>
            )}

            {!todayDone && (
              <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => advanceTodayReview(true)}
                  className="min-h-[44px] rounded-[4px] px-3 text-xs sm:min-h-[34px]"
                >
                  <SkipForward className="h-3.5 w-3.5" />
                  跳过本题
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="brand"
                  onClick={() => advanceTodayReview(false)}
                  className="min-h-[44px] rounded-[4px] bg-[var(--action-primary)] px-3.5 text-xs font-medium text-white hover:bg-[var(--action-primary-hover)]"
                >
                  {todayFocusSession.index + 1 >= todayTotal ? '完成本轮复习' : '下一题'}
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            )}
          </div>

          {todayDone ? (
            <div
              data-slot="today-review-done-card"
              className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-10 text-center"
            >
              <CheckCircle2 className="mx-auto h-7 w-7 text-[var(--verdict-correct)]" />
              <h2 className="mt-2.5 font-display text-lg font-semibold text-[var(--ink-primary)]">
                本轮今日复习已过完
              </h2>
              <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-secondary)]">
                {todayFocusSession.skippedIds.length > 0
                  ? `共跳过 ${todayFocusSession.skippedIds.length} 道暂未作答的题目，可现在回看或先回到全部错题。`
                  : '你已完成本轮建议复习队列中的所有题目，可在全部错题目录中按需巩固。'}
              </p>
              <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                {todayFocusSession.skippedIds.length > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={reviewSkippedTodayItems}
                    className="min-h-[44px] rounded-[4px] px-4 text-xs sm:min-h-[38px]"
                  >
                    回看跳过的 {todayFocusSession.skippedIds.length} 道题
                  </Button>
                )}
                <Button
                  type="button"
                  variant="brand"
                  onClick={exitTodayReviewQueue}
                  className="min-h-[44px] rounded-[4px] bg-[var(--action-primary)] px-4 text-xs font-semibold text-white hover:bg-[var(--action-primary-hover)]"
                >
                  退出队列回到全部错题
                </Button>
              </div>
            </div>
          ) : activeMistake ? (
            <ContentSoftSwap swapKey={`${currentUserId ?? 'anon'}:today:${activeMistake.id}`}>
              <MistakeWorkbookSheet
                key={`${currentUserId ?? 'anon'}:${activeMistake.id}`}
                userId={currentUserId}
                mistake={activeMistake}
                pageIndex={todayFocusSession.index}
                totalCount={todayTotal}
                hideMobileBackBar
                recheckingIndex={recheckingMap[activeMistake.id] ?? null}
                onRecheckExisting={(mistakeId, index) => {
                  if (mistakeId in recheckingMap) return;
                  recheckExistingMutation.mutate({ mistakeId, index });
                }}
                onBack={exitTodayReviewQueue}
                onNavigatePrev={
                  todayFocusSession.index > 0
                    ? () => {
                        setTodayFocusSession((prev) =>
                          prev ? { ...prev, index: Math.max(0, prev.index - 1) } : prev,
                        );
                        setPinnedDetail(null);
                      }
                    : undefined
                }
                onNavigateNext={() => advanceTodayReview(false)}
                onToggleFavorite={() =>
                  patchLock.trigger(() =>
                    patchMutation.mutate({
                      id: activeMistake.id,
                      patch: { favorite: !activeMistake.favorite },
                    }),
                  )
                }
                onToggleMastered={() =>
                  patchLock.trigger(() =>
                    patchMutation.mutate({
                      id: activeMistake.id,
                      patch: { mastered: !activeMistake.mastered },
                    }),
                  )
                }
                patching={patchLock.locked || patchMutation.isPending}
                onCorrected={(updated, meta) => handleMistakeUpdated(updated, meta)}
              />
            </ContentSoftSwap>
          ) : null}
        </section>
      ) : (
        /* ==================== 常规浏览区：桌面左活页索引 + 右纯白单页纸；手机目录流与单页切换 ==================== */
        <div className="md:grid md:grid-cols-[288px_minmax(0,1fr)] md:items-start md:gap-6 lg:grid-cols-[312px_minmax(0,1fr)]">
          {/* 左侧：活页夹索引目录栏 */}
          <aside
            aria-label="错题活页索引"
            className={cn('min-w-0 space-y-3', mobileDetailOpen && 'hidden md:block')}
          >
            {/* 极简单一搜索框 + 拍照找同类题相机图标 */}
            <div className="flex items-center gap-1.5">
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
                <Input
                  aria-label="搜索错题"
                  value={searchInput}
                  onChange={(e) => {
                    cancelInFlightImageSearch();
                    setSearchInput(e.target.value);
                    setImageSearchState(null);
                    resetFocus();
                  }}
                  placeholder="搜题号、知识点或公式…"
                  className="min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] pl-8 pr-9 max-sm:text-[16px] sm:h-9 sm:min-h-[36px] sm:text-xs"
                />
                {searchInput && (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => {
                      cancelInFlightImageSearch();
                      setSearchInput('');
                      setImageSearchState(null);
                      resetFocus();
                    }}
                    className="absolute right-1 top-1/2 inline-flex min-h-[36px] min-w-[36px] -translate-y-1/2 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] sm:min-h-[28px] sm:min-w-[28px] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <input
                ref={imageSearchInputRef}
                type="file"
                accept="image/*"
                aria-label="拍照找同类错题文件选择"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void runImageSearch(file);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                aria-label="拍照找同类错题"
                title="拍下题目照片，在错题本中找同类错题"
                onClick={() => imageSearchInputRef.current?.click()}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--brand)] transition-colors hover:border-[var(--brand)] hover:bg-[var(--brand-tint)] sm:h-9 sm:w-9 sm:min-h-[36px] sm:min-w-[36px] cursor-pointer"
              >
                {imageSearchPending ? (
                  <Spinner className="h-3.5 w-3.5" />
                ) : (
                  <Camera className="h-4 w-4" />
                )}
              </button>
            </div>

            {imageSearchPending && (
              <div
                role="status"
                data-slot="image-search-pending-bar"
                className="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/75 px-2.5 py-2 text-xs text-[var(--brand-ink)]"
              >
                <span className="inline-flex items-center gap-1.5">
                  <Spinner className="h-3.5 w-3.5" />
                  正在识别拍照题目…
                </span>
                <button
                  type="button"
                  onClick={cancelInFlightImageSearch}
                  className="shrink-0 rounded-[4px] border border-[var(--brand-border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[12px] font-medium text-[var(--brand-ink)] hover:bg-[var(--bg-subtle)] cursor-pointer"
                >
                  取消搜题
                </button>
              </div>
            )}

            {imageSearchState && (
              <div className="flex items-start justify-between gap-2 rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-2 text-xs">
                <div className="min-w-0 flex-1 leading-relaxed text-[var(--ink-primary)]">
                  <span className="font-medium text-[var(--brand-ink)]">拍照识别：</span>
                  <span>「{imageSearchState.extractedSummary}」</span>
                  <span className="font-mono-data ml-1 text-[12px] text-[var(--ink-secondary)]">
                    · 命中 {rawMistakes.length} 道同类错题
                  </span>
                </div>
                <button
                  type="button"
                  aria-label="清除拍照找同类错题结果"
                  onClick={() => {
                    cancelInFlightImageSearch();
                    setImageSearchState(null);
                    resetFocus();
                  }}
                  className="inline-flex min-h-[32px] min-w-[32px] shrink-0 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {/* 清爽 1px 细线切换栏：全部 / 待复习 / 待订正 / 已掌握 / 收藏 */}
            <div
              role="group"
              aria-label="错题筛选"
              className="flex items-center border-b border-[var(--border-default)]"
            >
              {FILTER_OPTIONS.map((opt) => {
                const active = filter === opt.value && !imageSearchState;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      cancelInFlightImageSearch();
                      setFilter(opt.value);
                      setImageSearchState(null);
                      resetFocus();
                    }}
                    className={cn(
                      'relative inline-flex min-h-[44px] min-w-0 flex-1 items-center justify-center whitespace-nowrap px-1 py-2 text-center text-xs font-medium transition-colors sm:min-h-[36px] cursor-pointer',
                      active
                        ? 'font-semibold text-[var(--brand-ink)]'
                        : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    <span>{opt.label}</span>
                    {active && (
                      <motion.span
                        layoutId={reducedMotion ? undefined : 'student-mistakes-filter-indicator'}
                        transition={reducedMotion ? { duration: 0 } : TRANSITION_SNAPPY}
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-1.5 -bottom-px h-[2px] bg-[var(--brand)]"
                      />
                    )}
                  </button>
                );
              })}
            </div>

            {/* 1px 细线目录列表（零卡片堆叠、零框套框） */}
            <ContentSoftSwap swapKey={`${filter}:${imageSearchState ? 'img' : 'list'}`}>
              {isLoading ? (
                <div className="flex items-center justify-center py-12 text-xs text-[var(--ink-secondary)]">
                  <Spinner className="mr-2 h-3.5 w-3.5" />
                  {imageSearchPending ? '正在识别题目并检索同类错题…' : '正在翻阅错题目录…'}
                </div>
              ) : mistakesQuery.isError && !imageSearchState ? (
                <div className="border-y border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-6 text-center">
                  <p className="text-xs text-[var(--verdict-wrong)]">
                    加载错题失败：{(mistakesQuery.error as Error).message}
                  </p>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="mt-3 min-h-[36px]"
                    onClick={() => void mistakesQuery.refetch()}
                  >
                    重试
                  </Button>
                </div>
              ) : mistakes.length === 0 ? (
                <div className="border-y border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-10 text-center">
                  <BookMarked className="mx-auto h-6 w-6 text-[var(--ink-muted)]" />
                  <p className="mt-2.5 font-display text-sm font-semibold text-[var(--ink-primary)]">
                    {imageSearchState || searchInput.trim() || filter !== 'all'
                      ? '没有符合条件的错题'
                      : '错题本还是空白页'}
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--ink-muted)]">
                    {imageSearchState
                      ? '暂未在错题本中找到高度匹配的同类题，可清除拍照结果查看全部。'
                      : searchInput.trim() || filter !== 'all'
                        ? '可切换上方索引标签或清空搜索词。'
                        : '老师批改并发还作业后，错题与扣分题会自动收入此处。'}
                  </p>
                  {(imageSearchState || searchInput.trim() || filter !== 'all') && (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="mt-3 min-h-[36px]"
                      onClick={() => {
                        setFilter('all');
                        setSearchInput('');
                        setImageSearchState(null);
                        resetFocus();
                      }}
                    >
                      查看全部错题
                    </Button>
                  )}
                </div>
              ) : (
                <div
                  ref={listTopRef}
                  role="list"
                  aria-label="错题目录"
                  className="divide-y divide-[var(--border-default)] border-y border-[var(--border-default)] bg-[var(--bg-surface)] md:max-h-[calc(100dvh-260px)] md:overflow-y-auto md:rounded-[6px] md:border"
                >
                  {mistakes.map((m) => {
                    const isSelected = activeMistake?.id === m.id;
                    const reviewReminder = getReviewReminder(m);
                    const matchedTerms = m.matchMeta?.matchedTerms;
                    const sourceSummary = formatSourceSummary(m.source);
                    const learningState = deriveMistakeLearningState(m);
                    const stateMeta = getMistakeLearningStateMeta(learningState);

                    return (
                      <div key={m.id} role="listitem">
                        <button
                          type="button"
                          data-active={isSelected ? 'true' : 'false'}
                          data-learning-state={learningState}
                          onClick={() => openMistake(m.id)}
                          className={cn(
                            'group relative flex w-full items-start justify-between gap-2.5 px-3.5 py-3 text-left transition-colors cursor-pointer',
                            isSelected
                              ? 'md:bg-[var(--bg-subtle)]'
                              : 'hover:bg-[var(--bg-subtle)]/85',
                          )}
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            {/* 第一行：来源题号 · 五态真掌握标识 · 命中程度 · 复习节奏 */}
                            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px]">
                              <span className="truncate font-medium text-[var(--ink-muted)]">
                                {sourceSummary}
                              </span>

                              <span
                                className={cn(
                                  'inline-flex items-center rounded-[3px] border px-1.5 py-0 text-[12px] font-medium leading-4',
                                  stateMeta.badgeClass,
                                )}
                              >
                                {stateMeta.shortLabel}
                              </span>

                              {m.correctionCount > 0 && learningState !== 'unattempted' && (
                                <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                                  改 {m.correctionCount} 次
                                </span>
                              )}

                              {((m as EnrichedStudentMistakeView).attemptCount ?? 1) > 1 && (
                                <span
                                  data-slot="student-attempt-count-badge"
                                  className="rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-1 py-0 font-mono-data text-[12px] font-semibold leading-4 text-[var(--verdict-wrong)]"
                                >
                                  累计错 {(m as EnrichedStudentMistakeView).attemptCount} 次
                                </span>
                              )}

                              {m.favorite && (
                                <Star
                                  className="h-3 w-3 shrink-0 fill-[var(--brand)] text-[var(--brand)]"
                                  aria-label="已收藏"
                                />
                              )}

                              {m.matchMeta && (
                                <span
                                  className={cn(
                                    'font-mono-data inline-flex items-center rounded-[3px] border px-1 py-0 text-[12px] leading-4',
                                    matchTierBadgeClass(m.matchMeta.tier),
                                  )}
                                >
                                  {m.matchMeta.label} {m.matchMeta.score}%
                                </span>
                              )}

                              {reviewReminder && (
                                <span className="inline-flex items-center gap-0.5 text-[12px] font-medium text-[var(--verdict-review)]">
                                  <Clock className="h-2.5 w-2.5" aria-hidden="true" />
                                  {reviewReminder.label}
                                </span>
                              )}
                            </div>

                            {/* 第二行：错题标题 */}
                            <p
                              className={cn(
                                'line-clamp-1 text-[13.5px] font-medium leading-snug',
                                isSelected
                                  ? 'text-[var(--brand-ink)] md:font-semibold'
                                  : 'text-[var(--ink-primary)] group-hover:text-[var(--brand-ink)]',
                              )}
                            >
                              {renderHighlighted(m.title, matchedTerms)}
                            </p>

                            {/* 第三行：简明公式与题干摘要 */}
                            <p className="line-clamp-1 font-editorial-serif text-xs leading-relaxed text-[var(--ink-secondary)]">
                              {renderHighlighted(formatMathSummaryText(m.stemLatex), matchedTerms)}
                            </p>
                          </div>

                          <ChevronRight className="mt-1 h-4 w-4 shrink-0 text-[var(--ink-muted)] md:hidden" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </ContentSoftSwap>
          </aside>

          {/* 右侧：错题详情 */}
          <div className={cn('min-w-0 space-y-2.5', !mobileDetailOpen && 'hidden md:block')}>
            {bgRecheckNotice && (
              <div
                role="status"
                data-slot="bg-recheck-notice"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/80 px-3.5 py-2 text-xs text-[var(--ink-primary)]"
              >
                <span>
                  「<strong className="font-medium">{bgRecheckNotice.title}</strong>」AI 复批已完成（
                  {bgRecheckNotice.verdictLabel}）
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-7 px-2.5 text-[12px]"
                    onClick={() => openMistake(bgRecheckNotice.mistakeId)}
                  >
                    查看该题
                  </Button>
                  <button
                    type="button"
                    aria-label="关闭复批完成提示"
                    onClick={() => setBgRecheckNotice(null)}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}

            {activeMistake ? (
              <ContentSoftSwap swapKey={`${currentUserId ?? 'anon'}:${activeMistake.id}`}>
                <MistakeWorkbookSheet
                  key={`${currentUserId ?? 'anon'}:${activeMistake.id}`}
                  userId={currentUserId}
                  mistake={activeMistake}
                  focus={attemptFocus}
                  pageIndex={activeIndex}
                  totalCount={mistakes.length}
                  hiddenOnMobile={!mobileDetailOpen}
                  recheckingIndex={recheckingMap[activeMistake.id] ?? null}
                  onRecheckExisting={(mistakeId, index) => {
                    if (mistakeId in recheckingMap) return;
                    recheckExistingMutation.mutate({ mistakeId, index });
                  }}
                  onBack={() => {
                    setMobileDetailOpen(false);
                    setPinnedDetail(null);
                    clearDeepLinkParams();
                  }}
                  onNavigatePrev={
                    activeIndex > 0 ? () => openMistake(mistakes[activeIndex - 1].id) : undefined
                  }
                  onNavigateNext={
                    activeIndex < 0
                      ? mistakes.length > 0
                        ? () => openMistake(mistakes[0].id)
                        : undefined
                      : activeIndex < mistakes.length - 1
                        ? () => openMistake(mistakes[activeIndex + 1].id)
                        : undefined
                  }
                  onToggleFavorite={() =>
                    patchLock.trigger(() =>
                      patchMutation.mutate({
                        id: activeMistake.id,
                        patch: { favorite: !activeMistake.favorite },
                      }),
                    )
                  }
                  onToggleMastered={() =>
                    patchLock.trigger(() =>
                      patchMutation.mutate({
                        id: activeMistake.id,
                        patch: { mastered: !activeMistake.mastered },
                      }),
                    )
                  }
                  patching={patchLock.locked || patchMutation.isPending}
                  onCorrected={(updated, meta) => handleMistakeUpdated(updated, meta)}
                />
              </ContentSoftSwap>
            ) : (
              !isLoading && (
                <div className="hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-8 py-20 text-center md:block">
                  <p className="font-display text-base text-[var(--ink-secondary)]">
                    从左侧活页索引选择一道错题，即可在单页纸上专注复盘与订正
                  </p>
                </div>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function MistakeWorkbookSheet({
  userId,
  mistake: current,
  focus,
  pageIndex,
  totalCount,
  hideMobileBackBar = false,
  hiddenOnMobile = false,
  recheckingIndex,
  onRecheckExisting,
  onBack,
  onNavigatePrev,
  onNavigateNext,
  onToggleFavorite,
  onToggleMastered,
  patching,
  onCorrected,
}: {
  userId: string | null;
  mistake: StudentMistakeView;
  focus?: AttemptFocus;
  pageIndex: number;
  totalCount: number;
  hideMobileBackBar?: boolean;
  hiddenOnMobile?: boolean;
  recheckingIndex: number | null;
  onRecheckExisting: (mistakeId: string, index: number) => void;
  onBack: () => void;
  onNavigatePrev?: () => void;
  onNavigateNext?: () => void;
  onToggleFavorite: () => void;
  onToggleMastered: () => void;
  patching: boolean;
  onCorrected: (
    updated: StudentMistakeView,
    meta?: { isAsyncAiReview?: boolean; verdictLabel?: string },
  ) => void;
}) {
  const { push } = useToast();
  const { mistake, controls, status, showWarning } = useAttemptView(userId, current, focus);
  const submitLock = useSubmitLock();
  const questionRef = useRef<HTMLElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const albumRef = useRef<HTMLInputElement>(null);

  const initialDraft = useMemo(
    () => getStudentMistakeDraft(userId, mistake.id),
    // 仅按题目与用户初始化草稿
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [userId, mistake.id],
  );

  const [answer, setAnswer] = useState(() => initialDraft?.answer ?? '');
  const [note, setNote] = useState(() => initialDraft?.note ?? '');
  const [imageFile, setImageFile] = useState<File | null>(() => initialDraft?.imageFile ?? null);
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [analysisExpanded, setAnalysisExpanded] = useState<boolean>(() => mistake.corrected);
  const [masterConfirmOpen, setMasterConfirmOpen] = useState(false);

  const [lightboxItems, setLightboxItems] = useState<LightboxImageItem[]>([]);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const hydratedDraftKeyRef = useRef<string | null>(
    userId ? `${userId}:${mistake.id}` : null,
  );

  useEffect(() => {
    if (!userId) return;
    const key = `${userId}:${mistake.id}`;
    if (hydratedDraftKeyRef.current === key) return;
    hydratedDraftKeyRef.current = key;
    const cached = getStudentMistakeDraft(userId, mistake.id);
    setAnswer(cached?.answer ?? '');
    setNote(cached?.note ?? '');
    setImageFile(cached?.imageFile ?? null);
  }, [userId, mistake.id]);

  useEffect(() => {
    if (!userId) return;
    if (hydratedDraftKeyRef.current !== `${userId}:${mistake.id}`) return;
    setStudentMistakeDraft(userId, mistake.id, { answer, note, imageFile });
  }, [userId, mistake.id, answer, note, imageFile]);

  useEffect(() => {
    if (!imageFile || typeof URL.createObjectURL !== 'function') {
      setImagePreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(imageFile);
    setImagePreviewUrl(url);
    return () => {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url);
      }
    };
  }, [imageFile]);

  const clearSelectedImage = () => {
    setImageFile(null);
  };

  const applySelectedImage = (file: File) => {
    if (file.size === 0) {
      setFormError('所选图片为空文件');
      return;
    }
    if (file.size > SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES) {
      setFormError('订正照片超过 30 MB 上限，请先裁剪后重试');
      return;
    }
    setImageFile(file);
  };

  const handleSelectImage = (file: File | undefined) => {
    if (!file) return;
    setFormError(null);
    const syncMime = resolveCorrectionImageMime(file);
    if (syncMime) {
      applySelectedImage(file);
      return;
    }
    void resolveCorrectionImageMimeAsync(file).then((asyncMime) => {
      if (!asyncMime) {
        setFormError('订正照片仅支持 JPEG、PNG 或 WebP 格式');
        return;
      }
      applySelectedImage(file);
    });
  };

  const correctionMutation = useMutation({
    mutationFn: async () => {
      const startedEpoch = getSessionEpoch();
      const trimmedAnswer = answer.trim();
      const trimmedNote = note.trim();
      if (!trimmedAnswer && !imageFile) {
        throw new Error('请填写订正答案或拍摄上传订正照片');
      }
      const imagePayload = imageFile
        ? await prepareSingleQuestionPhoto(imageFile, {
            maxBytes: MISTAKE_IMAGE_MAX_BYTES,
            compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
          })
        : undefined;
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      const updated = await studentApi.addMyMistakeCorrection(mistake.id, {
        answer: trimmedAnswer,
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(imagePayload ? { image: imagePayload } : {}),
      });
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      return updated;
    },
    onSuccess: (updated) => {
      clearStudentMistakeDraft(userId, mistake.id);
      setAnswer('');
      setNote('');
      clearSelectedImage();
      setFormError(null);
      onCorrected(updated);
      push('订正记录已保存', 'success');
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setFormError((err as Error).message || '保存订正失败，请重试');
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const submitAndCheckMutation = useMutation({
    mutationFn: async () => {
      const startedEpoch = getSessionEpoch();
      const trimmedAnswer = answer.trim();
      const trimmedNote = note.trim();
      if (!trimmedAnswer && !imageFile) {
        throw new Error('请填写订正答案或拍摄上传订正照片');
      }
      const prepared = imageFile
        ? await prepareSingleQuestionPhoto(imageFile, {
            maxBytes: MISTAKE_IMAGE_MAX_BYTES,
            compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
          })
        : undefined;
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      const res = await mistakesApi.checkStudentMistakeCorrection(mistake.id, {
        answer: trimmedAnswer || undefined,
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(prepared ? { imageData: prepared.data, imageMime: prepared.mime } : {}),
        saveCorrection: true,
      });
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      return res;
    },
    onSuccess: (res) => {
      clearStudentMistakeDraft(userId, mistake.id);
      setAnswer('');
      setNote('');
      clearSelectedImage();
      setFormError(null);
      const verdictLabel = reviewVerdictMeta(res.review.verdict).label;
      onCorrected(res.mistake, { isAsyncAiReview: true, verdictLabel });
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setFormError((err as Error).message || 'AI 检查订正失败，请重试');
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const triggerRecheckExisting = (index: number) => {
    onRecheckExisting(mistake.id, index);
  };

  const handleSubmitCorrection = (e: React.FormEvent) => {
    e.preventDefault();
    if (recheckingIndex !== null) return;
    setFormError(null);
    if (!answer.trim() && !imageFile) {
      setFormError('请填写订正答案或拍摄上传订正照片');
      return;
    }
    submitLock.trigger(() => correctionMutation.mutate());
  };

  const handleSubmitAndAiCheck = () => {
    if (recheckingIndex !== null) return;
    setFormError(null);
    if (!answer.trim() && !imageFile) {
      setFormError('请填写订正答案或拍摄上传订正照片');
      return;
    }
    submitLock.trigger(() => submitAndCheckMutation.mutate());
  };

  const learningState = deriveMistakeLearningState(mistake);
  const stateMeta = getMistakeLearningStateMeta(learningState);
  const needConfirmToMaster = requiresMasteryConfirmation(learningState);

  const handleMasterActionClick = () => {
    if (mistake.mastered || !needConfirmToMaster) {
      onToggleMastered();
      return;
    }
    setMasterConfirmOpen(true);
  };

  const enrichedMistake = mistake as EnrichedStudentMistakeView;
  const attemptCount = enrichedMistake.attemptCount ?? 1;
  const allowShowAnswers = mistake.source ? mistake.source.showAnswers : true;
  const hasVisibleAnalysis = allowShowAnswers && hasAttemptFeedback(mistake);
  const reviewReminder = getReviewReminder(mistake);
  const reversedCorrections = useMemo(() => [...mistake.corrections].reverse(), [mistake.corrections]);
  const isSubmitting =
    submitLock.locked ||
    correctionMutation.isPending ||
    submitAndCheckMutation.isPending ||
    recheckingIndex !== null;

  const sourceLine = useMemo(() => {
    const items: string[] = [];
    if (mistake.source?.className) items.push(mistake.source.className);
    if (mistake.source?.assignmentTitle) items.push(mistake.source.assignmentTitle);
    if (mistake.source?.questionNo) items.push(`第 ${mistake.source.questionNo} 题`);
    items.push(`收录于 ${formatDateTime(mistake.createdAt)}`);
    return items;
  }, [mistake.source, mistake.createdAt]);
  // 历次作答由共享组件提供，在学生页内统一切换按钮的纸面与选中态。
  const attemptStyle = cn(
    '[&_button[aria-pressed]]:min-h-[44px] [&_button[aria-pressed]]:border-[var(--border-default)]',
    '[&_button[aria-pressed=true]]:bg-[var(--action-primary)]',
    status && '[&>div]:border-[var(--border-default)] [&>div]:bg-[var(--bg-surface)]',
  );
  if (status) return <div className={attemptStyle}>{status}</div>;

  return (
    <div className="space-y-2.5">
      {/* 手机竖屏返回目录顶条（< 768px） */}
      {!hideMobileBackBar && (
        <div className="flex items-center justify-between border-b border-[var(--border-default)] pb-1.5 md:hidden">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] px-2 text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
            返回错题目录
          </button>
          {pageIndex >= 0 && totalCount > 0 ? (
            <span className="font-mono-data text-xs text-[var(--ink-muted)]">
              {pageIndex + 1} / {totalCount}
            </span>
          ) : pageIndex < 0 ? (
            <span className="font-mono-data text-xs text-[var(--ink-muted)]">
              剩余 {totalCount} 题
            </span>
          ) : null}
        </div>
      )}

      {/* 错题、解析与订正共用同一张书页 */}
      <article
        data-slot="mistake-workbook-sheet"
        data-learning-state={learningState}
        className="rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-5 py-6 shadow-[var(--shadow-card)] sm:px-9 sm:py-8"
      >
        {/* ==================== 1. 纸眉（题源、五态真掌握语义与克制操作） ==================== */}
        <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
          <div className="min-w-0 sm:flex-1">
            <p className="text-[12px] tracking-[0.04em] text-[var(--ink-muted)]">
              {sourceLine.join(' · ')}
            </p>
            <h2 className="mt-1.5 flex flex-wrap items-center gap-2 font-display text-lg font-semibold leading-snug text-[var(--ink-primary)] sm:text-[21px]">
              <span>{mistake.title}</span>
              {attemptCount > 1 && (
                <span
                  data-slot="student-sheet-attempt-count"
                  className="inline-flex items-center rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-1.5 py-0.5 font-mono-data text-[12px] font-semibold leading-4 text-[var(--verdict-wrong)]"
                >
                  累计错 {attemptCount} 次
                </span>
              )}
            </h2>

            {controls && <div className={attemptStyle}>{controls}</div>}
            {/* 精细五态徽标 + 状态说明 + AI 复查非教师确认显式免责标示 */}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span
                data-slot="mistake-learning-state-badge"
                className={cn(
                  'inline-flex items-center rounded-[3px] border px-2 py-0.5 text-[12px] font-semibold',
                  stateMeta.badgeClass,
                )}
              >
                {stateMeta.label}
              </span>
              {learningState === 'ai_passed' && (
                <span
                  data-slot="ai-pass-disclaimer"
                  className="rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[12px] text-[var(--ink-secondary)]"
                >
                  {AI_PASS_DISCLAIMER}
                </span>
              )}
              {reviewReminder && learningState !== 'self_mastered' && (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--verdict-review)]">
                  <Clock className="h-3 w-3" aria-hidden="true" />
                  距上次练习已 {reviewReminder.days} 天，建议重做巩固
                </span>
              )}
            </div>
            <p className="mt-1 text-xs text-[var(--ink-secondary)]">{stateMeta.description}</p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={patching}
              aria-label={mistake.favorite ? '取消收藏此错题' : '收藏此错题'}
              aria-pressed={mistake.favorite}
              onClick={onToggleFavorite}
              className={cn(
                'inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] border px-3 text-xs font-medium transition-colors disabled:opacity-50 sm:min-h-[34px] sm:px-2.5 cursor-pointer',
                mistake.favorite
                  ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                  : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
              )}
            >
              <Star
                className={cn(
                  'h-3.5 w-3.5',
                  mistake.favorite && 'fill-[var(--brand)] text-[var(--brand)]',
                )}
              />
              <span>{mistake.favorite ? '已收藏' : '收藏'}</span>
            </button>

            {learningState === 'ai_passed' ? (
              <Button
                type="button"
                size="sm"
                variant="brand"
                disabled={patching}
                onClick={handleMasterActionClick}
                className="min-h-[44px] rounded-[4px] bg-[var(--action-primary)] px-3 text-xs font-semibold text-white hover:bg-[var(--action-primary-hover)]"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                确认已掌握
              </Button>
            ) : learningState === 'self_mastered' ? (
              <button
                type="button"
                disabled={patching}
                aria-pressed={true}
                onClick={handleMasterActionClick}
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] px-3 text-xs font-medium text-[var(--verdict-correct)] transition-colors hover:border-[var(--verdict-correct)] disabled:opacity-50 sm:min-h-[34px] sm:px-2.5 cursor-pointer"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>待继续攻克</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={patching}
                aria-pressed={false}
                onClick={handleMasterActionClick}
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] border border-dashed border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-secondary)] disabled:opacity-50 sm:min-h-[34px] sm:px-2.5 cursor-pointer"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>自评已掌握</span>
              </button>
            )}
          </div>
        </header>

        <div aria-hidden="true" className="mt-5 border-t border-[var(--border-default)]" />

        {/* ==================== 2. 原题（直接印在白纸上，零外框；数理图优先干净矢量） ==================== */}
        <section ref={questionRef} className="border-b border-[var(--border-default)] py-5">
          <div className="mb-2.5 text-[12px] font-medium tracking-[0.14em] text-[var(--ink-muted)]">
            原题
          </div>
          {showWarning && (
            <p className="mb-2 text-sm text-[var(--verdict-wrong)]">原作业历史题面不可还原，以下为当前错题内容，题干、选项和小问可能与当时不同。</p>
          )}
          <AttemptQuestion mistake={mistake} />
        </section>

        {/* ==================== 3. 我的作答与症结点破（含原卷作答笔迹/辅助线切片） ==================== */}
        <section className="border-b border-[var(--border-default)] py-5">
          <div className="mb-2.5 flex items-center gap-2 text-[12px] font-medium tracking-[0.14em] text-[var(--ink-muted)]">
            <span>我的作答与批改点评</span>
            <span className="rounded-[3px] border border-[var(--verdict-wrong-border)] px-1.5 py-0 text-[12px] tracking-normal text-[var(--verdict-wrong)]">
              原卷错解
            </span>
          </div>

          {mistake.studentWrongLatex ? (
            <div className="max-w-full overflow-x-auto border-l-2 border-[var(--verdict-wrong-border)] pl-3.5 font-editorial-serif text-[14.5px] leading-[1.9] text-[var(--ink-primary)]">
              <MathText text={mistake.studentWrongLatex} />
            </div>
          ) : !enrichedMistake.answerSliceUrl ? (
            <p className="text-xs text-[var(--ink-muted)]">未记录当时作答原文</p>
          ) : null}

          {enrichedMistake.answerSliceUrl && (
            <StudentAnswerSlice src={enrichedMistake.answerSliceUrl} hiddenOnMobile={hiddenOnMobile} />
          )}

          {/* 严格遵守 showAnswers=false 防泄题；有解析时用浅朱砂纸块点明（无刺眼粗红框），支持折叠防偷看 */}
          {!allowShowAnswers ? (
            <p className="mt-3 text-xs text-[var(--ink-muted)]">
              本次作业暂未公开参考解析，请先独立推导完成订正。
            </p>
          ) : hasVisibleAnalysis ? (
            <div
              data-slot="mistake-diagnostic-tint"
              className="mt-3.5 rounded-[4px] bg-[var(--verdict-wrong-tint)] px-3.5 py-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--verdict-wrong)]">
                  症结点破与标准解析
                </span>
                <button
                  type="button"
                  aria-expanded={analysisExpanded}
                  onClick={() => setAnalysisExpanded((v) => !v)}
                  className="inline-flex min-h-[36px] items-center gap-1 py-1 text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  {analysisExpanded ? (
                    <>
                      <ChevronUp className="h-3.5 w-3.5" />
                      <span>收起标准解析</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown className="h-3.5 w-3.5" />
                      <span>查看标准解析</span>
                    </>
                  )}
                </button>
              </div>
              {analysisExpanded && (
                <div className="mt-2 max-w-full overflow-x-auto border-t border-[var(--verdict-wrong-border)]/60 pt-2 font-editorial-serif text-[13.5px] leading-[1.85] text-[var(--ink-primary)]">
                  <AttemptFeedback mistake={mistake} />
                </div>
              )}
            </div>
          ) : null}
        </section>

        {/* ==================== 4. 订正与拍照 AI 复批 ==================== */}
        <section className="pt-5">
          <div className="mb-3.5 flex items-center justify-between">
            <span className="text-[12px] font-medium tracking-[0.14em] text-[var(--ink-muted)]">
              订正与复批
            </span>
            <span className="font-mono-data text-xs text-[var(--ink-muted)]">
              {mistake.corrections.length > 0
                ? `历次订正 ${mistake.corrections.length} 条`
                : '尚无订正记录'}
            </span>
          </div>

          {/* 历次订正记录（1px 细横线分隔，彻底拆掉框套框） */}
          {reversedCorrections.length > 0 && (
            <ol className="mb-6 divide-y divide-[var(--border-default)] border-b border-[var(--border-default)]">
              {reversedCorrections.map((corr) => {
                const imgUrl = corr.hasImage
                  ? studentApi.myCorrectionImageUrl(mistake.id, corr.index)
                  : null;
                const verdictUi = corr.aiReview ? reviewVerdictMeta(corr.aiReview.verdict) : null;

                return (
                  <li key={`${corr.index}-${corr.createdAt}`} className="space-y-2.5 py-4 first:pt-1">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2 text-[var(--ink-muted)]">
                        <span className="font-mono-data font-medium text-[var(--ink-primary)]">
                          第 {corr.index + 1} 次订正
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono-data">{formatDateTime(corr.createdAt)}</span>
                      </div>
                      {!corr.aiReview && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="min-h-[36px] rounded-[4px] px-2.5 text-[12px] sm:min-h-[30px]"
                          loading={recheckingIndex === corr.index}
                          disabled={recheckingIndex !== null}
                          onClick={() => triggerRecheckExisting(corr.index)}
                        >
                          <PenLine className="h-3 w-3 text-[var(--brand)]" />
                          AI 复批
                        </Button>
                      )}
                    </div>

                    {corr.answer && (
                      <div className="max-w-full overflow-x-auto font-editorial-serif text-[14.5px] leading-[1.9] text-[var(--ink-primary)]">
                        <MathText text={corr.answer} />
                      </div>
                    )}

                    {corr.note && (
                      <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
                        反思心得：{corr.note}
                      </p>
                    )}

                    {imgUrl && (
                      <button
                        type="button"
                        aria-label={`放大查看第 ${corr.index + 1} 次订正照片`}
                        onClick={() => {
                          setLightboxItems([
                            {
                              url: imgUrl,
                              title: `第 ${corr.index + 1} 次订正照片`,
                            },
                          ]);
                          setLightboxOpen(true);
                        }}
                        className="group inline-block overflow-hidden rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-zoom-in"
                      >
                        <SafeImage
                          src={imgUrl}
                          alt={`第 ${corr.index + 1} 次订正照片`}
                          compact
                          fallbackLabel="订正照片加载失败"
                          fallbackClassName="min-w-[160px] rounded-none border-0"
                          className="max-h-48 w-auto max-w-full object-contain transition-transform duration-150 group-hover:scale-[1.02]"
                        />
                      </button>
                    )}

                    {corr.aiReview && verdictUi && (
                      <div
                        className={cn(
                          'space-y-2 rounded-[4px] px-3.5 py-2.5 text-xs',
                          corr.aiReview.verdict === 'correct'
                            ? 'bg-[var(--verdict-correct-tint)]'
                            : corr.aiReview.verdict === 'partial'
                              ? 'bg-[var(--verdict-review-tint)]'
                              : 'bg-[var(--verdict-wrong-tint)]',
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={cn(
                                'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 text-[12px] font-semibold',
                                verdictUi.badgeClass,
                              )}
                            >
                              {verdictUi.label}
                            </span>
                            <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                              AI 复批 · {formatDateTime(corr.aiReview.checkedAt)}
                            </span>
                            {corr.aiReview.verdict === 'correct' && (
                              <span className="text-[12px] text-[var(--ink-secondary)]">
                                （{AI_PASS_DISCLAIMER}）
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {corr.aiReview.suggestMastered && !mistake.mastered && (
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                disabled={patching}
                                className="min-h-[44px] rounded-[4px] px-2.5 text-[12px]"
                                onClick={handleMasterActionClick}
                              >
                                <CheckCheck className="h-3 w-3" />
                                一键标为已掌握
                              </Button>
                            )}
                            <button
                              type="button"
                              disabled={recheckingIndex !== null}
                              onClick={() => triggerRecheckExisting(corr.index)}
                              className="inline-flex min-h-[36px] items-center px-1.5 py-1 text-[12px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] disabled:opacity-50 sm:min-h-[30px] cursor-pointer"
                            >
                              {recheckingIndex === corr.index ? '复批中…' : '重新复批'}
                            </button>
                          </div>
                        </div>

                        <div className="max-w-full overflow-x-auto leading-relaxed text-[var(--ink-primary)]">
                          <MathText className="font-editorial-serif" text={corr.aiReview.summary} />
                        </div>

                        {corr.aiReview.missingPoints.length > 0 && (
                          <div className="space-y-1">
                            <p className="text-[12px] font-medium text-[var(--ink-secondary)]">
                              待完善要点：
                            </p>
                            <ul className="list-disc space-y-0.5 pl-4 text-[12px] text-[var(--ink-secondary)]">
                              {corr.aiReview.missingPoints.map((pt, ptIdx) => (
                                <li key={ptIdx} className="max-w-full overflow-x-auto">
                                  <MathText className="font-editorial-serif" text={pt} />
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          )}

          {/* 订正前分步启发抽屉（#123 + 手机端 <=44dvh 限高底抽屉） */}
          <StudentHintBottomSheet mistakeId={mistake.id} questionRef={questionRef} />

          {/* 底部订正书写与拍照提交区（同纸流式排布，零外层灰盒） */}
          <form onSubmit={handleSubmitCorrection} className="space-y-3.5">
            <div>
              <label
                htmlFor={`corr-answer-${mistake.id}`}
                className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
              >
                订正答案与解题思路
              </label>
              <Textarea
                id={`corr-answer-${mistake.id}`}
                rows={3}
                disabled={isSubmitting}
                value={answer}
                onChange={(e) => {
                  setAnswer(e.target.value);
                  if (formError) setFormError(null);
                }}
                placeholder="在纸页写下正确的推导步骤，或直接拍下手写订正过程…"
                className="font-editorial-serif placeholder:font-sans rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] max-sm:text-[16px] sm:text-sm"
              />
            </div>

            <div>
              <label
                htmlFor={`corr-note-${mistake.id}`}
                className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
              >
                反思笔记（选填）
              </label>
              <Input
                id={`corr-note-${mistake.id}`}
                disabled={isSubmitting}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="例如：含参二次方程第一步先检验首项系数非零"
                className="min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] max-sm:text-[16px] sm:h-9 sm:min-h-[36px] sm:text-xs"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={cameraRef}
                type="file"
                accept="image/*"
                capture="environment"
                aria-label="拍订正照片"
                className="hidden"
                onChange={(e) => {
                  void handleSelectImage(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              <input
                ref={albumRef}
                type="file"
                accept="image/*"
                aria-label="选择订正照片"
                className="hidden"
                onChange={(e) => {
                  void handleSelectImage(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={isSubmitting}
                onClick={() => cameraRef.current?.click()}
                className="min-h-[44px] rounded-[4px] text-xs sm:min-h-[36px]"
              >
                <Camera className="h-3.5 w-3.5 text-[var(--brand)]" />
                拍订正照片
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={isSubmitting}
                onClick={() => albumRef.current?.click()}
                className="min-h-[44px] rounded-[4px] text-xs sm:min-h-[36px]"
              >
                <ImagePlus className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                从相册选图
              </Button>
            </div>

            {imageFile && (
              <div className="relative inline-flex max-w-full items-center gap-3 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2 pr-10">
                {imagePreviewUrl ? (
                  <img
                    src={imagePreviewUrl}
                    alt="待上传订正照片预览"
                    className="h-14 w-14 shrink-0 rounded-[3px] border border-[var(--border-default)] object-cover"
                  />
                ) : (
                  <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-[3px] bg-[var(--bg-canvas)] text-[var(--ink-muted)]">
                    <Camera className="h-4 w-4" />
                  </div>
                )}
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium text-[var(--ink-primary)]">
                    {imageFile.name}
                  </p>
                  <p className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                    {formatFileSize(imageFile.size)}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="清除订正照片"
                  disabled={isSubmitting}
                  onClick={clearSelectedImage}
                  className="absolute right-1 top-1 inline-flex min-h-[32px] min-w-[32px] items-center justify-center rounded-[3px] text-[var(--ink-muted)] hover:bg-[var(--verdict-wrong)] hover:text-white cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            <FormError>{formError}</FormError>

            <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
              <Button
                type="submit"
                variant="secondary"
                size="lg"
                loading={correctionMutation.isPending}
                disabled={isSubmitting}
                className="min-h-[44px] w-full rounded-[4px] text-xs font-medium sm:min-h-[40px] sm:text-sm"
              >
                <Send className="h-3.5 w-3.5" />
                提交本次订正
              </Button>
              <Button
                type="button"
                variant="brand"
                size="lg"
                loading={submitAndCheckMutation.isPending}
                disabled={isSubmitting}
                onClick={handleSubmitAndAiCheck}
                className="min-h-[44px] w-full rounded-[4px] bg-[var(--action-primary)] text-xs font-semibold text-white hover:bg-[var(--action-primary-hover)] sm:text-sm"
              >
                <PenLine className="h-3.5 w-3.5" />
                AI 检查订正
              </Button>
            </div>
          </form>
        </section>

        {/* 页脚：活页页码与前后翻题（支持当前驻留题已移出当前筛选列表时的友好提示与顺畅跳下一题） */}
        {(totalCount > 1 || pageIndex < 0) && (
          <footer className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-3.5">
            <span className="font-mono-data text-xs text-[var(--ink-muted)]">
              {pageIndex < 0
                ? `当前题已订正 · 本筛选剩余 ${totalCount} 题`
                : `第 ${pageIndex + 1} 题，共 ${totalCount} 题`}
            </span>
            {(totalCount > 1 || (pageIndex < 0 && totalCount > 0)) && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!onNavigatePrev}
                  onClick={onNavigatePrev}
                  className="inline-flex min-h-[40px] items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-35 sm:min-h-[32px] cursor-pointer"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  上一题
                </button>
                <button
                  type="button"
                  disabled={!onNavigateNext}
                  onClick={onNavigateNext}
                  className="inline-flex min-h-[40px] items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-35 sm:min-h-[32px] cursor-pointer"
                >
                  下一题
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </footer>
        )}
      </article>

      {/* 未通过订正复查时，点击自评已掌握弹出二次确认弹窗（防误点假清零） */}
      <ConfirmDialog
        open={masterConfirmOpen}
        onOpenChange={setMasterConfirmOpen}
        title="确认先自评为已掌握？"
        description={MASTER_UNVERIFIED_CONFIRM_TEXT}
        cancelLabel="先继续订正"
        confirmLabel="确认自评已掌握"
        tone="brand"
        loading={patching}
        onConfirm={() => {
          setMasterConfirmOpen(false);
          onToggleMastered();
        }}
      />

      <StudentImageLightbox
        items={lightboxItems}
        initialIndex={0}
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
      />
    </div>
  );
}
