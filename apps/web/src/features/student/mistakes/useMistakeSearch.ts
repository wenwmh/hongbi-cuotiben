import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { MistakeHistoryQuery, StudentMistakeView } from '@hongbi/schema';
import { type MistakeSourceFilter } from '@/lib/studentApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { prepareSingleQuestionPhoto, UPLOAD_COMPRESS_THRESHOLD_BYTES } from '@/lib/files';
import {
  MISTAKE_IMAGE_MAX_BYTES,
  listStudentMistakes,
  mistakesApi,
  normalizeStudentMistake,
} from '@/lib/mistakesApi';
import { useToast } from '@/app/providers';
import { matchesSource, sourceOf } from '../../mistakes/assessment';
import {
  buildTodayReviewQueue,
  deriveMistakeLearningState,
  isPendingReviewMistake,
  summarizeMistakeStates,
} from '../mistakeLearningState';

export type MistakeFilter = 'all' | 'pending_review' | 'uncorrected' | 'mastered' | 'favorite';

export function useMistakeSearch(
  source: MistakeSourceFilter | undefined,
  inAssignmentQueue: boolean,
  onImageResults: () => void,
) {
  const { push } = useToast();
  const [range, setRange] = useState<MistakeHistoryQuery>(() => (source ? { source } : {}));
  const [customSources, setCustomSources] = useState<string[]>(() => {
    if (!source || source === 'all') return [];
    if (source === 'daily') return ['homework', 'exit_ticket'];
    return [source];
  });
  const [filter, setFilter] = useState<MistakeFilter>('all');
  const [searchInput, setSearchInput] = useState('');
  const [imageSearchState, setImageSearchState] = useState<{
    extractedQuery: string;
    extractedSummary: string;
    items: StudentMistakeView[];
  } | null>(null);
  const [imageSearchPending, setImageSearchPending] = useState(false);
  const imageSearchAbortRef = useRef<AbortController | null>(null);
  const imageSearchGenRef = useRef(0);
  const activeSource = range.source;
  const sourceFiltered = Boolean(
    customSources.length > 0 || (activeSource && activeSource !== 'all') || (!inAssignmentQueue && range.from),
  );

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

  const queryParams = useMemo(() => {
    if (inAssignmentQueue) return { source: activeSource };
    return {
      source: activeSource, ...range,
      ...(filter === 'favorite' ? { favorite: true } : {}),
      ...(filter === 'uncorrected' ? { corrected: false } : {}),
      ...(searchInput.trim() ? { q: searchInput.trim() } : {}),
    };
  }, [filter, searchInput, inAssignmentQueue, activeSource, range]);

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
      setImageSearchState({ ...res, items: res.items.map(normalizeStudentMistake) });
      onImageResults();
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
    const bySource =
      customSources.length > 0 && customSources.length < 3 && !activeSource
        ? rawMistakes.filter((m) =>
            matchesSource(
              sourceOf(
                m.attempts?.[0]?.batchTitle ?? m.source?.assignmentTitle ?? '',
                m.attempts?.[0]?.source ?? null,
              ),
              customSources,
            ),
          )
        : rawMistakes;
    if (filter === 'pending_review') return bySource.filter((m) => isPendingReviewMistake(m));
    if (filter === 'mastered') {
      return bySource.filter((m) => deriveMistakeLearningState(m) === 'self_mastered');
    }
    return bySource;
  }, [rawMistakes, customSources, activeSource, filter, imageSearchState, inAssignmentQueue]);

  const stateSummary = useMemo(() => summarizeMistakeStates(rawMistakes), [rawMistakes]);
  const todayReviewQueue = useMemo(() => buildTodayReviewQueue(rawMistakes), [rawMistakes]);

  function clearSearch() {
    cancelInFlightImageSearch();
    setImageSearchState(null);
    setFilter('all');
    setSearchInput('');
  }

  return {
    activeSource, range, setRange, customSources, setCustomSources, filter, setFilter, searchInput, setSearchInput,
    imageSearchPending, imageSearchState, setImageSearchState,
    cancelInFlightImageSearch, runImageSearch, clearSearch, sourceFiltered,
    mistakesQuery, rawMistakes, mistakes, stateSummary, todayReviewQueue,
  };
}

export type MistakeSearch = ReturnType<typeof useMistakeSearch>;
