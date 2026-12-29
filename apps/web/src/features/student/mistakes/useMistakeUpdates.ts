import { isMistakeSnapshotStale } from '../../mistakes/useCorrectionSources';
import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { StudentMistakeView } from '@hongbi/schema';
import { studentApi } from '@/lib/studentApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { mistakesApi, normalizeStudentMistake, reviewVerdictMeta } from '@/lib/mistakesApi';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import type { MistakeBook } from './useMistakeBook';

export function useMistakeUpdates(book: MistakeBook) {
  const {
    activeMistake, pinnedDetail, setPinnedDetail, selectedId, setSelectedId,
    setFocusedResult, setMobileDetailOpen, clearDeepLinkParams,
  } = book;
  const { sourceFiltered, rawMistakes, setImageSearchState } = book.search;
  const queryClient = useQueryClient();
  const { push } = useToast();
  const patchLock = useSubmitLock();
  const [recheckingMap, setRecheckingMap] = useState<Record<string, number>>({});
  const [bgRecheckNotice, setBgRecheckNotice] = useState<{
    mistakeId: string;
    title: string;
    verdictLabel: string;
  } | null>(null);

  const activeMistakeIdRef = useRef<string | null>(null);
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

  function sheetActions(mistake: StudentMistakeView) {
    const patch = (changes: { favorite?: boolean; mastered?: boolean }) =>
      patchLock.trigger(() => patchMutation.mutate({ id: mistake.id, patch: changes }));

    return {
      recheckingIndex: recheckingMap[mistake.id] ?? null,
      onRecheckExisting(mistakeId: string, index: number) {
        if (mistakeId in recheckingMap) return;
        recheckExistingMutation.mutate({ mistakeId, index });
      },
      onToggleFavorite: () => patch({ favorite: !mistake.favorite }),
      onToggleMastered: () => patch({ mastered: !mistake.mastered }),
      patching: patchLock.locked || patchMutation.isPending,
      onCorrected: handleMistakeUpdated,
    };
  }

  return { openMistake, bgRecheckNotice, setBgRecheckNotice, sheetActions };
}

export type MistakeUpdates = ReturnType<typeof useMistakeUpdates>;
