import { useCallback, useLayoutEffect, useMemo } from 'react';
import { requiresReview } from '../CompactReviewEvidence';
import { buildSameQuestionEntries, findSameQuestionNeighbors, type SameQuestionEntry } from '../SameQuestionNav';
import { type ResultFilter, serializeResultFilterParam } from './gradeRoute';
import type { useGradeRoute } from './useGradeRoute';
import type { useGradeUndo } from './useGradeUndo';
import type { useGradeData } from './useGradeData';
import type { useGradeSelection } from './useGradeSelection';

export function useSubmissionNavigation(
  route: ReturnType<typeof useGradeRoute>,
  undo: ReturnType<typeof useGradeUndo>,
  data: ReturnType<typeof useGradeData>,
  selection: ReturnType<typeof useGradeSelection>,
) {
  const {
    batchId, submissionId, searchParams, navigate, cardRefs, filter, setFilter, keyboardFocusResultRef,
    bypassRouteBlockerRef, dirtyResultIdsRef, setPendingLeaveTarget, sameQuestionFocusRef,
    sameQuestionScope,
  } = route;
  const { cardRestorersRef } = undo;
  const { batchStatsQuery, batch, isCurrentSubmission, results } = data;
  const { selectedResult, selectedResultId } = selection;

  // 同批次内上一份/下一份答卷切换 & 下一份待核答卷
  const siblingSubs = batch?.submissions ?? [];
  const subIdx = siblingSubs.findIndex((s) => s.id === submissionId);
  const nextReviewSub = useMemo(
    () => siblingSubs.find((s) => s.id !== submissionId && s.status === 'done' && s.needsReviewCount > 0) ?? null,
    [siblingSubs, submissionId],
  );
  const unfinishedSiblingCount = useMemo(
    () => siblingSubs.filter((s) => s.id !== submissionId && s.status !== 'done').length,
    [siblingSubs, submissionId],
  );
  const buildSiblingSubmissionUrl = useCallback(
    (targetSubId: string) => {
      const rawFilter = searchParams.get('filter');
      const activeFilterParam =
        filter === 'all'
          ? null
          : rawFilter === 'review' || rawFilter === 'needs_review' || rawFilter === 'lost'
            ? rawFilter
            : serializeResultFilterParam(filter);
      return `/batches/${batchId}/submissions/${targetSubId}${
        activeFilterParam ? `?filter=${encodeURIComponent(activeFilterParam)}` : ''
      }`;
    },
    [batchId, filter, searchParams],
  );

  // 在首次渲染就解析目标题和页；不能等 effect 再从 P1 纠正，图片请求会提前发出。
  const sameQuestionEntries = useMemo(
    () => buildSameQuestionEntries(batchStatsQuery.data, selectedResult, siblingSubs),
    [batchStatsQuery.data, selectedResult, siblingSubs],
  );
  const sameQuestionNeighbors = useMemo(
    () => findSameQuestionNeighbors(sameQuestionEntries, submissionId ?? '', sameQuestionScope),
    [sameQuestionEntries, submissionId, sameQuestionScope],
  );

  const executeGuardedNavigation = useCallback(
    (
      url: string,
      focus?: { submissionId: string; resultId: string; editScore: boolean } | null,
      bypassDirty = false,
    ) => {
      if (!bypassDirty && dirtyResultIdsRef.current.size > 0) {
        setPendingLeaveTarget({ kind: 'navigate', url, focus: focus ?? null });
        return;
      }
      dirtyResultIdsRef.current.clear();
      sameQuestionFocusRef.current = focus ?? null;
      bypassRouteBlockerRef.current = true;
      navigate(url, { flushSync: true });
      queueMicrotask(() => {
        bypassRouteBlockerRef.current = false;
      });
    },
    [navigate],
  );

  const handleGuardedFilterChange = useCallback(
    (nextFilter: ResultFilter, bypassDirty = false) => {
      const nextVisibleIds = new Set(
        results
          .filter((r) => {
            if (nextFilter === 'needs_review') {
              return requiresReview(r) || r.status === 'regrading';
            }
            if (nextFilter === 'wrong') {
              return ['wrong', 'partial', 'blank'].includes(r.verdict);
            }
            return true;
          })
          .map((r) => r.id),
      );
      const hiddenDirtyIds = Array.from(dirtyResultIdsRef.current).filter(
        (id) => !nextVisibleIds.has(id),
      );
      if (!bypassDirty && nextFilter !== filter && hiddenDirtyIds.length > 0) {
        setPendingLeaveTarget({ kind: 'filter', nextFilter });
        return;
      }
      if (bypassDirty && dirtyResultIdsRef.current.size > 0) {
        // 真正还原每一个脏题卡的表单草稿，避免仍可见题卡保留未提交输入却被清出 dirtyResultIdsRef 沦为假守卫
        const resultById = new Map(results.map((r) => [r.id, r]));
        for (const id of Array.from(dirtyResultIdsRef.current)) {
          const item = resultById.get(id);
          const restorer = cardRestorersRef.current.get(id);
          if (item && restorer) {
            restorer(item);
          }
          dirtyResultIdsRef.current.delete(id);
        }
      }
      setFilter(nextFilter);
    },
    [filter, results, setFilter],
  );

  const buildSameQuestionUrl = useCallback(
    (entry: SameQuestionEntry) => {
      const sp = new URLSearchParams();
      sp.set('resultId', entry.resultId);
      if (entry.page && entry.page >= 1) sp.set('page', String(entry.page));
      if (sameQuestionScope === 'issues') sp.set('sameQ', 'issues');
      return `/batches/${batchId}/submissions/${entry.submissionId}?${sp.toString()}`;
    },
    [batchId, sameQuestionScope],
  );

  const jumpToSameQuestion = useCallback(
    (entry: SameQuestionEntry, editScore = false) => {
      executeGuardedNavigation(buildSameQuestionUrl(entry), {
        submissionId: entry.submissionId,
        resultId: entry.resultId,
        editScore,
      });
    },
    [buildSameQuestionUrl, executeGuardedNavigation],
  );

  // 目标正在保存时，焦点落到题卡而非留在旧题输入框，后续 Enter 不会误改旧题。
  useLayoutEffect(() => {
    const crossTarget = sameQuestionFocusRef.current;
    if (crossTarget && isCurrentSubmission && submissionId === crossTarget.submissionId) {
      if (selectedResultId === crossTarget.resultId) {
        sameQuestionFocusRef.current = null;
        const card = cardRefs.current.get(crossTarget.resultId);
        if (crossTarget.editScore) {
          const input = card?.querySelector<HTMLInputElement>('input[data-score-input]');
          if (input && !input.disabled) {
            input.focus({ preventScroll: true });
            if (document.activeElement === input) return;
          }
        }
        card?.querySelector<HTMLElement>('article')?.focus({ preventScroll: true });
        return;
      }
    }
    const target = keyboardFocusResultRef.current;
    if (!target) return;
    if (!selectedResultId || target.id !== selectedResultId) {
      if (selectedResultId) keyboardFocusResultRef.current = null;
      return;
    }
    keyboardFocusResultRef.current = null;
    const card = cardRefs.current.get(target.id);
    if (target.editScore) {
      const input = card?.querySelector<HTMLInputElement>('input[data-score-input]');
      if (input && !input.disabled) {
        input.focus({ preventScroll: true });
        if (document.activeElement === input) return;
      }
    }
    card?.querySelector<HTMLElement>('article')?.focus({ preventScroll: true });
  }, [selectedResultId, isCurrentSubmission, submissionId]);

  return {
    siblingSubs, subIdx, nextReviewSub, unfinishedSiblingCount, buildSiblingSubmissionUrl,
    sameQuestionEntries, sameQuestionNeighbors, executeGuardedNavigation, handleGuardedFilterChange,
    jumpToSameQuestion,
  };
}
