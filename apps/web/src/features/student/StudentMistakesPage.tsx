import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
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
  Lightbulb,
  Search,
  Send,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import type { StudentMistakeView } from '@hongbi/schema';
import { api, ApiError } from '@/lib/api';
import {
  studentApi,
  type EnrichedStudentMistakeView,
  type StudentMistakeHintResponse,
} from '@/lib/studentApi';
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
  mistakesApi,
  resolveCorrectionImageMime,
  resolveCorrectionImageMimeAsync,
  reviewVerdictMeta,
  splitHighlightSegments,
} from '@/lib/mistakesApi';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Button, FormError, Input, Spinner, Textarea, cn } from '@/components/ui/primitives';
import { ContentSoftSwap, TRANSITION_SNAPPY } from '@/components/ui/motion';
import { formatMathSummaryText, MathText } from '@/components/MathText';
import { AnswerSlicePreview, CompositeQuestionView } from '@/components/CompositeQuestionView';
import { SafeImage } from '@/components/SafeImage';
import { useToast } from '@/app/providers';
import { formatFileSize, StudentImageLightbox, type LightboxImageItem } from './studentUi';
import {
  clearStudentMistakeDraft,
  getStudentMistakeDraft,
  setStudentMistakeDraft,
} from './studentDraftCache';

type MistakeFilter = 'all' | 'uncorrected' | 'corrected' | 'favorite';

const STUDENT_HINT_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const STUDENT_HINT_MAX_STEPS = 5;

function parseMistakeTs(updatedAt?: string): number {
  if (!updatedAt) return 0;
  const ms = Date.parse(updatedAt);
  return Number.isFinite(ms) ? ms : 0;
}

function isMistakeSnapshotStale(
  incoming: StudentMistakeView,
  current: StudentMistakeView,
): boolean {
  const inTs = parseMistakeTs(incoming.updatedAt);
  const curTs = parseMistakeTs(current.updatedAt);
  if (inTs && curTs && inTs !== curTs) {
    return inTs < curTs;
  }
  if (incoming.corrections.length < current.corrections.length) {
    return true;
  }
  if (incoming.corrections.length === current.corrections.length) {
    const inReviewed = incoming.corrections.filter((c) => Boolean(c.aiReview)).length;
    const curReviewed = current.corrections.filter((c) => Boolean(c.aiReview)).length;
    if (inReviewed < curReviewed) {
      return true;
    }
  }
  return false;
}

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
  { value: 'uncorrected', label: '待订正' },
  { value: 'corrected', label: '已订正' },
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
  const queryClient = useQueryClient();
  const { push } = useToast();
  const reducedMotion = useReducedMotion() ?? false;
  const patchLock = useSubmitLock();
  const [searchParams, setSearchParams] = useSearchParams();

  const [filter, setFilter] = useState<MistakeFilter>('all');
  const [searchInput, setSearchInput] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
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

  const resetFocus = () => {
    setSelectedId(null);
    setPinnedDetail(null);
    setMobileDetailOpen(false);
    clearDeepLinkParams();
    if (listTopRef.current) {
      listTopRef.current.scrollTop = 0;
    }
  };

  const queryParams = useMemo(() => {
    return {
      ...(filter === 'favorite' ? { favorite: true } : {}),
      ...(filter === 'uncorrected' ? { corrected: false } : {}),
      ...(filter === 'corrected' ? { corrected: true } : {}),
      ...(searchInput.trim() ? { q: searchInput.trim() } : {}),
    };
  }, [filter, searchInput]);

  const mistakesQuery = useQuery({
    queryKey: ['student', 'mistakes', queryParams],
    queryFn: () => studentApi.listMyMistakes(queryParams),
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
      setImageSearchState(res);
      resetFocus();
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

  const mistakes = imageSearchState ? imageSearchState.items : (mistakesQuery.data ?? []);

  const activeMistake = useMemo(() => {
    const deepMatchedId =
      (deepLinkMistakeId && mistakes.some((m) => m.id === deepLinkMistakeId)
        ? deepLinkMistakeId
        : null) ??
      (deepLinkQuestionResultId
        ? mistakes.find((m) => m.source?.questionResultId === deepLinkQuestionResultId)?.id ?? null
        : null);

    const targetId = selectedId ?? deepMatchedId ?? mistakes[0]?.id ?? null;

    if (!targetId) {
      return pinnedDetail ?? null;
    }
    const listMatch = mistakes.find((m) => m.id === targetId) ?? null;
    if (pinnedDetail && pinnedDetail.id === targetId) {
      if (listMatch && isMistakeSnapshotStale(pinnedDetail, listMatch)) {
        return listMatch;
      }
      return pinnedDetail;
    }
    return listMatch ?? mistakes[0] ?? null;
  }, [
    mistakes,
    selectedId,
    pinnedDetail,
    deepLinkMistakeId,
    deepLinkQuestionResultId,
  ]);

  const activeIndex = useMemo(() => {
    if (!activeMistake) return -1;
    return mistakes.findIndex((m) => m.id === activeMistake.id);
  }, [mistakes, activeMistake]);

  activeMistakeIdRef.current = activeMistake?.id ?? null;

  const syncMistakeCaches = (updated: StudentMistakeView) => {
    setImageSearchState((prev) =>
      prev
        ? {
            ...prev,
            items: prev.items.map((m) =>
              m.id === updated.id && !isMistakeSnapshotStale(updated, m)
                ? { ...updated, matchMeta: m.matchMeta }
                : m,
            ),
          }
        : prev,
    );
    queryClient.setQueriesData<StudentMistakeView[]>(
      { queryKey: ['student', 'mistakes'] },
      (prev) =>
        Array.isArray(prev)
          ? prev.map((m) =>
              m.id === updated.id && !isMistakeSnapshotStale(updated, m)
                ? { ...updated, matchMeta: m.matchMeta }
                : m,
            )
          : prev,
    );
    void queryClient.invalidateQueries({ queryKey: ['student', 'mistakes'] });
  };

  const handleMistakeUpdated = (
    updated: StudentMistakeView,
    meta?: { isAsyncAiReview?: boolean; verdictLabel?: string },
  ) => {
    syncMistakeCaches(updated);
    const stillOnSameMistake = activeMistakeIdRef.current === updated.id;
    const currentSnapshot =
      (pinnedDetail?.id === updated.id ? pinnedDetail : null) ??
      mistakes.find((m) => m.id === updated.id) ??
      null;
    const incomingStale = currentSnapshot ? isMistakeSnapshotStale(updated, currentSnapshot) : false;

    if (stillOnSameMistake) {
      setSelectedId(updated.id);
      if (!incomingStale) {
        setPinnedDetail(updated);
      }
      if (meta?.isAsyncAiReview && meta.verdictLabel) {
        push(`AI 复批完成：${meta.verdictLabel}`, 'info');
      }
      return;
    }
    // 学生已切到其他题目：绝不抢占焦点或篡改 selectedId，仅更新缓存并展示轻量非抢焦提示
    if (!incomingStale) {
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

  // 一次性消费深链参数 ?id= / ?questionResultId=（未命中回退首题），消费后立即从 URL 清理以防后续刷新劫持焦点
  useEffect(() => {
    if (!deepLinkMistakeId && !deepLinkQuestionResultId) return;
    if (!imageSearchState && !mistakesQuery.isSuccess) return;

    const matched = mistakes.find(
      (m) =>
        (deepLinkMistakeId && m.id === deepLinkMistakeId) ||
        (deepLinkQuestionResultId && m.source?.questionResultId === deepLinkQuestionResultId),
    );
    if (matched) {
      setSelectedId(matched.id);
      setMobileDetailOpen(true);
    } else if (mistakes.length > 0) {
      setSelectedId(mistakes[0].id);
    }

    const next = new URLSearchParams(searchParams);
    next.delete('id');
    next.delete('questionResultId');
    setSearchParams(next, { replace: true });
  }, [
    deepLinkMistakeId,
    deepLinkQuestionResultId,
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
      return updated;
    },
    onSuccess: (updated) => {
      syncMistakeCaches(updated);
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
    setSelectedId(id);
    setPinnedDetail(null);
    setMobileDetailOpen(true);
    setBgRecheckNotice((cur) => (cur?.mistakeId === id ? null : cur));
    clearDeepLinkParams();
  };

  const uncorrectedCount = useMemo(
    () => mistakes.filter((m) => !m.corrected).length,
    [mistakes],
  );

  const isLoading = mistakesQuery.isLoading || imageSearchPending;

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      {/* 练习册题头（手机进入单页订正时退场让位于单页纸眉） */}
      <header
        className={cn(
          'flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-[var(--border-default)] pb-3',
          mobileDetailOpen && 'hidden md:flex',
        )}
      >
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="font-editorial-serif text-xl font-semibold tracking-tight text-[var(--ink-primary)] sm:text-[22px]">
            个人错题本
          </h1>
          <span className="text-xs text-[var(--ink-muted)]">
            活页索引 · 一页一题专注订正
          </span>
        </div>

        {!isLoading && !mistakesQuery.isError && (
          <p className="font-mono-data text-xs text-[var(--ink-secondary)]">
            {imageSearchState ? (
              <>
                同类检索 <strong className="font-semibold text-[var(--brand-ink)]">{mistakes.length}</strong> 题
              </>
            ) : filter === 'all' && !searchInput.trim() ? (
              <>
                共 <strong className="font-semibold text-[var(--ink-primary)]">{mistakes.length}</strong> 题
                {' · '}
                待订正 <strong className="font-semibold text-[var(--verdict-wrong)]">{uncorrectedCount}</strong>
              </>
            ) : (
              <>
                当前筛选 <strong className="font-semibold text-[var(--ink-primary)]">{mistakes.length}</strong> 题
              </>
            )}
          </p>
        )}
      </header>

      {/* 主体：桌面/平板（>=768px）左活页索引 + 右纯白单页练习册；手机（<768px）1px 目录流与单页切换 */}
      <div className="md:grid md:grid-cols-[288px_minmax(0,1fr)] md:items-start md:gap-6 lg:grid-cols-[312px_minmax(0,1fr)]">
        {/* ==================== 左侧：活页夹索引目录栏 ==================== */}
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
                className="min-h-[44px] rounded-[3px] border-[var(--border-strong)] bg-[var(--bg-surface)] pl-8 pr-9 max-sm:text-[16px] sm:h-9 sm:min-h-[36px] sm:text-xs"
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
                  className="absolute right-1 top-1/2 inline-flex min-h-[36px] min-w-[36px] -translate-y-1/2 items-center justify-center rounded-[3px] text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] sm:min-h-[28px] sm:min-w-[28px] cursor-pointer"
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
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[3px] border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--brand)] transition-colors hover:border-[var(--brand)] hover:bg-[var(--brand-tint)] sm:h-9 sm:w-9 sm:min-h-[36px] sm:min-w-[36px] cursor-pointer"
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
              className="flex items-center justify-between gap-2 rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/75 px-2.5 py-2 text-xs text-[var(--brand-ink)]"
            >
              <span className="inline-flex items-center gap-1.5">
                <Spinner className="h-3.5 w-3.5" />
                正在识别拍照题目…
              </span>
              <button
                type="button"
                onClick={cancelInFlightImageSearch}
                className="shrink-0 rounded-[3px] border border-[var(--brand-border)] bg-white px-2 py-0.5 text-[11px] font-medium text-[var(--brand-ink)] hover:bg-[var(--bg-subtle)] cursor-pointer"
              >
                取消搜题
              </button>
            </div>
          )}

          {imageSearchState && (
            <div className="flex items-start justify-between gap-2 border-l-2 border-[var(--brand)] bg-[var(--brand-tint)]/75 px-2.5 py-2 text-xs">
              <div className="min-w-0 flex-1 leading-relaxed text-[var(--ink-primary)]">
                <span className="font-medium text-[var(--brand-ink)]">拍照识别：</span>
                <span>「{imageSearchState.extractedSummary}」</span>
                <span className="font-mono-data ml-1 text-[11px] text-[var(--ink-secondary)]">
                  · 命中 {imageSearchState.items.length} 道同类错题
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
                className="inline-flex min-h-[32px] min-w-[32px] shrink-0 items-center justify-center rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* 清爽 1px 细线切换栏：全部 / 待订正 / 已订正 / 收藏 */}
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
                    'relative inline-flex min-h-[42px] flex-1 items-center justify-center py-2 text-center text-xs font-medium transition-colors sm:min-h-[36px] cursor-pointer',
                    active
                      ? 'text-[var(--brand-ink)] font-semibold'
                      : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  <span>{opt.label}</span>
                  {active && (
                    <motion.span
                      layoutId={reducedMotion ? undefined : 'student-mistakes-filter-indicator'}
                      transition={reducedMotion ? { duration: 0 } : TRANSITION_SNAPPY}
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-x-2 -bottom-px h-[2px] bg-[var(--brand)]"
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
              <p className="mt-2.5 font-editorial-serif text-sm font-semibold text-[var(--ink-primary)]">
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
              className="divide-y divide-[var(--border-default)] border-y border-[var(--border-default)] bg-[var(--bg-surface)] md:max-h-[calc(100dvh-220px)] md:overflow-y-auto md:rounded-[3px] md:border"
            >
              {mistakes.map((m) => {
                const isSelected = activeMistake?.id === m.id;
                const reviewReminder = getReviewReminder(m);
                const matchedTerms = m.matchMeta?.matchedTerms;
                const sourceSummary = formatSourceSummary(m.source);

                return (
                  <div key={m.id} role="listitem">
                    <button
                      type="button"
                      data-active={isSelected ? 'true' : 'false'}
                      onClick={() => openMistake(m.id)}
                      className={cn(
                        'group relative flex w-full items-start justify-between gap-2.5 px-3.5 py-3 text-left transition-colors cursor-pointer',
                        isSelected
                          ? 'md:bg-[var(--brand-tint)]/55'
                          : 'hover:bg-[var(--bg-subtle)]/85',
                      )}
                    >
                      {isSelected && (
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-y-0 left-0 hidden w-[3px] bg-[var(--brand)] md:block"
                        />
                      )}

                      <div className="min-w-0 flex-1 space-y-1">
                        {/* 第一行：来源题号 · 订正状态 · 命中程度 · 复习节奏 */}
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
                          <span className="truncate font-medium text-[var(--ink-muted)]">
                            {sourceSummary}
                          </span>

                          {m.corrected ? (
                            <span className="font-mono-data text-[var(--verdict-correct)]">
                              已改 {m.correctionCount}
                            </span>
                          ) : (
                            <span className="font-medium text-[var(--verdict-wrong)]">待订正</span>
                          )}

                          {m.mastered && (
                            <span className="text-[var(--brand-ink)]">已掌握</span>
                          )}

                          {((m as EnrichedStudentMistakeView).attemptCount ?? 1) > 1 && (
                            <span
                              data-slot="student-attempt-count-badge"
                              className="rounded-[2px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-1 py-0 font-mono-data text-[10px] font-semibold leading-4 text-[var(--verdict-wrong)]"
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
                                'font-mono-data inline-flex items-center rounded-[2px] border px-1 py-0 text-[10px] leading-4',
                                matchTierBadgeClass(m.matchMeta.tier),
                              )}
                            >
                              {m.matchMeta.label} {m.matchMeta.score}%
                            </span>
                          )}

                          {reviewReminder && (
                            <span className="inline-flex items-center gap-0.5 text-[10.5px] font-medium text-[var(--verdict-review)]">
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
                        <p className="line-clamp-1 text-xs leading-relaxed text-[var(--ink-secondary)]">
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

        {/* ==================== 右侧：纯白练习册单页纸（#FFFFFF） ==================== */}
        <div className={cn('min-w-0 space-y-2.5', !mobileDetailOpen && 'hidden md:block')}>
          {bgRecheckNotice && (
            <div
              role="status"
              data-slot="bg-recheck-notice"
              className="flex flex-wrap items-center justify-between gap-2 rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/80 px-3.5 py-2 text-xs text-[var(--ink-primary)]"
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
                  className="h-7 px-2.5 text-[11px]"
                  onClick={() => openMistake(bgRecheckNotice.mistakeId)}
                >
                  查看该题
                </Button>
                <button
                  type="button"
                  aria-label="关闭复批完成提示"
                  onClick={() => setBgRecheckNotice(null)}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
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
              pageIndex={activeIndex}
              totalCount={mistakes.length}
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
              <div className="hidden rounded-[3px] border border-[var(--border-default)] bg-[#FFFFFF] px-8 py-20 text-center md:block">
                <p className="font-editorial-serif text-base text-[var(--ink-secondary)]">
                  从左侧活页索引选择一道错题，即可在单页纸上专注复盘与订正
                </p>
              </div>
            )
          )}
        </div>
      </div>
    </div>
  );
}

function MistakeWorkbookSheet({
  userId,
  mistake,
  pageIndex,
  totalCount,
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
  pageIndex: number;
  totalCount: number;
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
  const submitLock = useSubmitLock();
  const cameraRef = useRef<HTMLInputElement>(null);
  const albumRef = useRef<HTMLInputElement>(null);
  const hintImageInputRef = useRef<HTMLInputElement>(null);
  const hintAbortRef = useRef<AbortController | null>(null);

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

  // 订正前分步启发辅导状态 (#123)
  const [hintOpen, setHintOpen] = useState(false);
  const [hintDraftText, setHintDraftText] = useState('');
  const [hintDraftImage, setHintDraftImage] = useState<File | null>(null);
  const [hintSteps, setHintSteps] = useState<StudentMistakeHintResponse[]>([]);
  const [hintError, setHintError] = useState<string | null>(null);
  const [hintLoading, setHintLoading] = useState(false);
  const [remainingHintQuota, setRemainingHintQuota] = useState<number | null>(null);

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
    return () => {
      hintAbortRef.current?.abort();
      hintAbortRef.current = null;
    };
  }, []);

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

  const handleSelectHintImage = (file: File | undefined) => {
    if (!file) return;
    setHintError(null);
    if (file.size === 0) {
      setHintError('所选草稿图为空文件');
      return;
    }
    if (file.size > SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES) {
      setHintError('草稿图超过 30 MB 上限，请先裁剪后重试');
      return;
    }
    const syncMime = resolveCorrectionImageMime(file);
    if (syncMime) {
      setHintDraftImage(file);
      return;
    }
    void resolveCorrectionImageMimeAsync(file).then((asyncMime) => {
      if (!asyncMime) {
        setHintError('草稿图仅支持 JPEG、PNG 或 WebP 格式');
        return;
      }
      setHintDraftImage(file);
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

  const hintLimitReached = hintSteps.length >= STUDENT_HINT_MAX_STEPS;

  const handleRequestHint = async () => {
    if (hintLoading || hintLimitReached) return;
    const startedEpoch = getSessionEpoch();
    setHintError(null);
    hintAbortRef.current?.abort();
    const controller = new AbortController();
    hintAbortRef.current = controller;
    setHintLoading(true);
    try {
      const nextStep = Math.min(STUDENT_HINT_MAX_STEPS, hintSteps.length + 1);
      const draftImage = hintDraftImage
        ? await prepareSingleQuestionPhoto(hintDraftImage, {
            maxBytes: STUDENT_HINT_IMAGE_MAX_BYTES,
            compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
          })
        : undefined;
      if (controller.signal.aborted || getSessionEpoch() !== startedEpoch) return;
      const res = await studentApi.getMyMistakeHint(
        mistake.id,
        {
          step: nextStep,
          ...(hintDraftText.trim() ? { studentDraft: hintDraftText.trim() } : {}),
          ...(draftImage
            ? { draftImageBase64: draftImage.data, draftImageMime: draftImage.mime }
            : {}),
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted || getSessionEpoch() !== startedEpoch) return;
      setHintSteps((prev) => [...prev, res]);
      if (res.remainingQuota !== undefined && res.remainingQuota !== null) {
        setRemainingHintQuota(res.remainingQuota);
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        getSessionEpoch() !== startedEpoch ||
        err instanceof StaleSessionError ||
        (err as { name?: string })?.name === 'AbortError'
      ) {
        return;
      }
      if (err instanceof ApiError) {
        if (err.status === 429) {
          setHintError(err.message || '今日启发提示额度已用完，请稍后再试，你仍可直接完成下方订正。');
        } else if (err.status === 403) {
          setHintError(err.message || '当前账号暂未开通启发提示功能，你仍可直接完成下方订正。');
        } else {
          setHintError(err.message || '启发辅导服务暂时不可用，不影响下方常规订正提交。');
        }
      } else {
        setHintError((err as Error).message || '启发辅导服务暂时不可用，不影响下方常规订正提交。');
      }
    } finally {
      if (hintAbortRef.current === controller) {
        hintAbortRef.current = null;
        setHintLoading(false);
      }
    }
  };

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

  const enrichedMistake = mistake as EnrichedStudentMistakeView;
  const attemptCount = enrichedMistake.attemptCount ?? 1;
  const allowShowAnswers = mistake.source ? mistake.source.showAnswers : true;
  const hasVisibleAnalysis = allowShowAnswers && Boolean(mistake.analysisLatex.trim());
  const reviewReminder = getReviewReminder(mistake);
  const reversedCorrections = useMemo(
    () => [...mistake.corrections].reverse(),
    [mistake.corrections],
  );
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

  return (
    <div className="space-y-2.5">
      {/* 手机竖屏返回目录顶条（< 768px） */}
      <div className="flex items-center justify-between border-b border-[var(--border-default)] pb-1.5 md:hidden">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[3px] px-2 text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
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

      {/* 单张纯白练习册书页（#FFFFFF）：全部认知环节用 1px 细线排在同一张纸上，零框套框 */}
      <article
        data-slot="mistake-workbook-sheet"
        className="rounded-[3px] border border-[var(--border-default)] bg-[#FFFFFF] px-5 py-6 shadow-[0_1px_0_rgba(17,22,31,0.02),0_16px_40px_-34px_rgba(17,22,31,0.38)] sm:px-9 sm:py-8"
      >
        {/* ==================== 1. 纸眉（题源与状态） ==================== */}
        <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
          <div className="min-w-0 sm:flex-1">
            <p className="text-[11px] tracking-[0.04em] text-[var(--ink-muted)]">
              {sourceLine.join(' · ')}
            </p>
            <h2 className="mt-1.5 flex flex-wrap items-center gap-2 font-editorial-serif text-lg font-semibold leading-snug text-[var(--ink-primary)] sm:text-[21px]">
              <span>{mistake.title}</span>
              {attemptCount > 1 && (
                <span
                  data-slot="student-sheet-attempt-count"
                  className="inline-flex items-center rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-1.5 py-0.5 font-mono-data text-[11px] font-semibold leading-4 text-[var(--verdict-wrong)]"
                >
                  累计错 {attemptCount} 次
                </span>
              )}
            </h2>
            <p className="mt-1.5 text-xs text-[var(--ink-secondary)]">
              {mistake.mastered ? (
                <span className="text-[var(--verdict-correct)]">复习状态：已稳固掌握</span>
              ) : reviewReminder ? (
                <span className="text-[var(--verdict-review)]">
                  复习提醒：距上次练习已 {reviewReminder.days} 天，建议独立重做一遍
                </span>
              ) : mistake.corrected ? (
                <span>已完成 {mistake.correctionCount} 次订正 · 可随时复盘巩固</span>
              ) : (
                <span className="text-[var(--verdict-wrong)]">待完成首次订正</span>
              )}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={patching}
              aria-label={mistake.favorite ? '取消收藏此错题' : '收藏此错题'}
              aria-pressed={mistake.favorite}
              onClick={onToggleFavorite}
              className={cn(
                'inline-flex min-h-[38px] items-center gap-1.5 rounded-[3px] border px-3 text-xs font-medium transition-colors disabled:opacity-50 sm:min-h-[34px] sm:px-2.5 cursor-pointer',
                mistake.favorite
                  ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                  : 'border-[var(--border-default)] bg-[#FFFFFF] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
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

            <button
              type="button"
              disabled={patching}
              aria-pressed={mistake.mastered}
              onClick={onToggleMastered}
              className={cn(
                'inline-flex min-h-[38px] items-center gap-1.5 rounded-[3px] border px-3 text-xs font-medium transition-colors disabled:opacity-50 sm:min-h-[34px] sm:px-2.5 cursor-pointer',
                mistake.mastered
                  ? 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]'
                  : 'border-[var(--border-default)] bg-[#FFFFFF] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
              )}
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>{mistake.mastered ? '待继续攻克' : '标为已掌握'}</span>
            </button>
          </div>
        </header>

        {/* 纸眉深墨主横线 */}
        <div aria-hidden="true" className="mt-5 h-px bg-[var(--ink-primary)]/80" />

        {/* ==================== 2. 原题（直接印在白纸上，零外框；数理图优先干净矢量） ==================== */}
        <section className="border-b border-[var(--border-default)] py-5">
          <div className="mb-2.5 text-[11px] font-medium tracking-[0.14em] text-[var(--ink-muted)]">
            原题
          </div>
          <CompositeQuestionView
            questionId={mistake.questionId}
            stemLatex={mistake.stemLatex}
            stemClassName="max-w-full overflow-x-auto font-editorial-serif text-[15px] leading-[1.9] text-[var(--ink-primary)]"
            contentClassName="font-editorial-serif text-[14.5px] leading-[1.85] text-[var(--ink-primary)]"
            figureImageUrl={
              mistake.hasFigureImage
                ? studentApi.myMistakeFigureUrl(mistake.id, mistake.updatedAt)
                : null
            }
            figureSvg={mistake.figureSvg}
            figureMode={mistake.figureMode ?? 'auto'}
            figureKind={enrichedMistake.figureKind}
            figureClassName="w-full rounded-none border-0 bg-transparent p-0"
            structuredOptions={enrichedMistake.structuredOptions}
            optionsJson={enrichedMistake.optionsJson}
            optionLayout={enrichedMistake.optionLayout}
            parts={enrichedMistake.parts}
          />
        </section>

        {/* ==================== 3. 我的作答与症结点破（含原卷作答笔迹/辅助线切片） ==================== */}
        <section className="border-b border-[var(--border-default)] py-5">
          <div className="mb-2.5 flex items-center gap-2 text-[11px] font-medium tracking-[0.14em] text-[var(--ink-muted)]">
            <span>我的作答与批改点破</span>
            <span className="rounded-[2px] border border-[var(--verdict-wrong-border)] px-1.5 py-0 text-[10px] tracking-normal text-[var(--verdict-wrong)]">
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
            <div className="mt-3.5">
              <AnswerSlicePreview
                src={enrichedMistake.answerSliceUrl}
                label="我的原卷作答与辅助线切片（点击放大细看当时画法）"
              />
            </div>
          )}

          {/* 严格遵守 showAnswers=false 防泄题；有解析时用浅朱砂纸块点明（无刺眼粗红框），支持折叠防偷看 */}
          {!allowShowAnswers ? (
            <p className="mt-3 text-xs text-[var(--ink-muted)]">
              本次作业暂未公开参考解析，请先独立推导完成订正。
            </p>
          ) : hasVisibleAnalysis ? (
            <div
              data-slot="mistake-diagnostic-tint"
              className="mt-3.5 rounded-[2px] bg-[var(--verdict-wrong-tint)] px-3.5 py-2.5"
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
                <div className="mt-2 max-w-full overflow-x-auto border-t border-[var(--verdict-wrong-border)]/60 pt-2 text-[13.5px] leading-[1.85] text-[var(--ink-primary)]">
                  <MathText text={mistake.analysisLatex} />
                </div>
              )}
            </div>
          ) : null}
        </section>

        {/* ==================== 4. 订正与拍照 AI 复批 ==================== */}
        <section className="pt-5">
          <div className="mb-3.5 flex items-center justify-between">
            <span className="text-[11px] font-medium tracking-[0.14em] text-[var(--ink-muted)]">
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
                          className="min-h-[36px] rounded-[3px] px-2.5 text-[11px] sm:min-h-[30px]"
                          loading={recheckingIndex === corr.index}
                          disabled={recheckingIndex !== null}
                          onClick={() => triggerRecheckExisting(corr.index)}
                        >
                          <Sparkles className="h-3 w-3 text-[var(--brand)]" />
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
                        className="group inline-block overflow-hidden rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-zoom-in"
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
                          'space-y-2 rounded-[2px] px-3.5 py-2.5 text-xs',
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
                                'inline-flex items-center rounded-[2px] border px-1.5 py-0.5 text-[11px] font-semibold',
                                verdictUi.badgeClass,
                              )}
                            >
                              {verdictUi.label}
                            </span>
                            <span className="font-mono-data text-[10.5px] text-[var(--ink-muted)]">
                              AI 复批 · {formatDateTime(corr.aiReview.checkedAt)}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {corr.aiReview.suggestMastered && !mistake.mastered && (
                              <Button
                                type="button"
                                size="sm"
                                variant="brand"
                                disabled={patching}
                                className="min-h-[36px] rounded-[3px] px-2.5 text-[11px] sm:min-h-[30px]"
                                onClick={onToggleMastered}
                              >
                                <CheckCheck className="h-3 w-3" />
                                一键标为已掌握
                              </Button>
                            )}
                            <button
                              type="button"
                              disabled={recheckingIndex !== null}
                              onClick={() => triggerRecheckExisting(corr.index)}
                              className="inline-flex min-h-[36px] items-center px-1.5 py-1 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] disabled:opacity-50 sm:min-h-[30px] cursor-pointer"
                            >
                              {recheckingIndex === corr.index ? '复批中…' : '重新复批'}
                            </button>
                          </div>
                        </div>

                        <div className="max-w-full overflow-x-auto leading-relaxed text-[var(--ink-primary)]">
                          <MathText text={corr.aiReview.summary} />
                        </div>

                        {corr.aiReview.missingPoints.length > 0 && (
                          <div className="space-y-1">
                            <p className="text-[11px] font-medium text-[var(--ink-secondary)]">
                              待完善要点：
                            </p>
                            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-[var(--ink-secondary)]">
                              {corr.aiReview.missingPoints.map((pt, ptIdx) => (
                                <li key={ptIdx} className="max-w-full overflow-x-auto">
                                  <MathText text={pt} />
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

          {/* 订正前轻量分步启发辅导入口（#123） */}
          <div
            data-slot="student-hint-panel"
            className="mb-4 rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55 px-3.5 py-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                aria-expanded={hintOpen}
                onClick={() => setHintOpen((v) => !v)}
                className="inline-flex min-h-[40px] items-center gap-1.5 text-xs font-medium text-[var(--brand-ink)] hover:text-[var(--brand)] sm:min-h-[32px] cursor-pointer"
              >
                <Lightbulb className="h-3.5 w-3.5 text-[var(--brand)]" />
                <span>卡住了，给我一点提示</span>
                {hintSteps.length > 0 && (
                  <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                    （已获取 {hintSteps.length}/{STUDENT_HINT_MAX_STEPS} 步）
                  </span>
                )}
                {hintOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              </button>
              {remainingHintQuota !== null && (
                <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                  剩余提示次数：{remainingHintQuota}
                </span>
              )}
            </div>

            {hintOpen && (
              <div className="mt-2.5 space-y-2.5 border-t border-[var(--border-default)] pt-2.5 text-xs">
                <p className="text-[11px] leading-relaxed text-[var(--ink-secondary)]">
                  按步骤给你启发式思路提示，不直接泄露完整答案；可简要写下当前卡点或附一张草稿照片（最多 {STUDENT_HINT_MAX_STEPS} 步）。
                </p>

                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    aria-label="当前思路或卡点"
                    disabled={hintLoading || hintLimitReached}
                    maxLength={4000}
                    value={hintDraftText}
                    onChange={(e) => setHintDraftText(e.target.value)}
                    placeholder="选填：写下你目前的思路或卡在哪一步…"
                    className="min-h-[40px] flex-1 rounded-[3px] border-[var(--border-strong)] bg-white text-xs sm:h-8 sm:min-h-[32px]"
                  />
                  <input
                    ref={hintImageInputRef}
                    type="file"
                    accept="image/*"
                    aria-label="上传启发提示草稿图"
                    className="hidden"
                    onChange={(e) => {
                      handleSelectHintImage(e.target.files?.[0]);
                      e.target.value = '';
                    }}
                  />
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={hintLoading || hintLimitReached}
                      onClick={() => hintImageInputRef.current?.click()}
                      className="min-h-[40px] sm:min-h-[32px] text-xs"
                    >
                      <ImagePlus className="h-3.5 w-3.5" />
                      {hintDraftImage ? '已附草稿图' : '附草稿图'}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="brand"
                      loading={hintLoading}
                      disabled={hintLoading || hintLimitReached}
                      onClick={() => void handleRequestHint()}
                      className="min-h-[40px] sm:min-h-[32px] text-xs"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      {hintLimitReached
                        ? `已获取全部 ${STUDENT_HINT_MAX_STEPS} 步提示`
                        : hintSteps.length === 0
                          ? '给我一步提示'
                          : '再给一步提示'}
                    </Button>
                  </div>
                </div>

                {hintLimitReached && (
                  <p className="text-[11px] text-[var(--ink-muted)]">
                    已获取全部 {STUDENT_HINT_MAX_STEPS} 步提示，请先尝试在下方作答。
                  </p>
                )}

                {hintDraftImage && (
                  <div className="flex items-center justify-between gap-2 rounded-[3px] border border-[var(--border-default)] bg-white px-2.5 py-1 text-[11px] text-[var(--ink-secondary)]">
                    <span className="truncate">草稿图：{hintDraftImage.name}</span>
                    <button
                      type="button"
                      aria-label="移除启发提示草稿图"
                      onClick={() => setHintDraftImage(null)}
                      className="text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                )}

                {hintError && (
                  <div
                    role="alert"
                    data-slot="student-hint-error"
                    className="rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-2.5 py-2 text-[11.5px] text-[var(--ink-primary)]"
                  >
                    {hintError}
                  </div>
                )}

                {hintSteps.length > 0 && (
                  <ol className="space-y-2">
                    {hintSteps.map((item, idx) => (
                      <li
                        key={`${item.step}-${idx}`}
                        data-slot="student-hint-step"
                        className="rounded-[3px] border border-[var(--brand-border)]/70 bg-white px-3 py-2 space-y-1"
                      >
                        <div className="font-mono-data text-[10.5px] font-semibold text-[var(--brand-ink)]">
                          第 {item.step || idx + 1} 步启发提示
                        </div>
                        <div className="leading-relaxed text-[var(--ink-primary)]">
                          <MathText text={item.hint} />
                        </div>
                        {item.nextStepHint && (
                          <p className="text-[11px] text-[var(--ink-muted)]">
                            下一步思考方向：{item.nextStepHint}
                          </p>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            )}
          </div>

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
                className="rounded-[3px] border-[var(--border-strong)] bg-[#FFFFFF] max-sm:text-[16px] sm:text-sm"
              />
            </div>

            {/* 反思笔记独立占满一行，避免在 768px / 1440px 下被右侧按钮挤压截断占位符 */}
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
                className="min-h-[42px] rounded-[3px] border-[var(--border-strong)] bg-[#FFFFFF] max-sm:text-[16px] sm:h-9 sm:min-h-[36px] sm:text-xs"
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
                className="min-h-[40px] rounded-[3px] text-xs sm:min-h-[36px]"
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
                className="min-h-[40px] rounded-[3px] text-xs sm:min-h-[36px]"
              >
                <ImagePlus className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                从相册选图
              </Button>
            </div>

            {imageFile && (
              <div className="relative inline-flex max-w-full items-center gap-3 rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2 pr-10">
                {imagePreviewUrl ? (
                  <img
                    src={imagePreviewUrl}
                    alt="待上传订正照片预览"
                    className="h-14 w-14 shrink-0 rounded-[2px] border border-[var(--border-default)] object-cover"
                  />
                ) : (
                  <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-[2px] bg-[var(--bg-canvas)] text-[var(--ink-muted)]">
                    <Camera className="h-4 w-4" />
                  </div>
                )}
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium text-[var(--ink-primary)]">
                    {imageFile.name}
                  </p>
                  <p className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                    {formatFileSize(imageFile.size)}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="清除订正照片"
                  disabled={isSubmitting}
                  onClick={clearSelectedImage}
                  className="absolute right-1 top-1 inline-flex min-h-[32px] min-w-[32px] items-center justify-center rounded-[2px] text-[var(--ink-muted)] hover:bg-[var(--verdict-wrong)] hover:text-white cursor-pointer"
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
                className="min-h-[44px] w-full rounded-[3px] text-xs font-medium sm:min-h-[40px] sm:text-sm"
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
                className="min-h-[44px] w-full rounded-[3px] text-xs font-semibold sm:min-h-[40px] sm:text-sm"
              >
                <Sparkles className="h-3.5 w-3.5" />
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
                  className="inline-flex min-h-[36px] items-center gap-1 rounded-[3px] border border-[var(--border-default)] bg-[#FFFFFF] px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-35 sm:min-h-[32px] cursor-pointer"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  上一题
                </button>
                <button
                  type="button"
                  disabled={!onNavigateNext}
                  onClick={onNavigateNext}
                  className="inline-flex min-h-[36px] items-center gap-1 rounded-[3px] border border-[var(--border-default)] bg-[#FFFFFF] px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-35 sm:min-h-[32px] cursor-pointer"
                >
                  下一题
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </footer>
        )}
      </article>

      <StudentImageLightbox
        items={lightboxItems}
        initialIndex={0}
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
      />
    </div>
  );
}
