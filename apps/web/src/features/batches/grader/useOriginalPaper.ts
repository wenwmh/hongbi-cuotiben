import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { extractResultPositionWarning } from '@hongbi/schema';
import { api } from '@/lib/api';
import { gradingRegionApi } from '@/lib/gradingRegionApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { type RecropSaveMode } from '../AnswerRegionManagerBar';
import { formatQuestionHeading } from '@/lib/format';
import { type PageAnchorItem, type PageAnswerRegionItem } from '@/components/PageViewer';
import { requiresReview } from '../CompactReviewEvidence';
import { mergeResultIntoSubmissionCache, invalidateBatchAndAssignmentCaches } from '../../review/gradeCache';
import { type ResultItem } from './gradeRoute';
import type { useGradeRoute } from './useGradeRoute';
import type { useGradeDialogs } from './useGradeDialogs';
import type { useGradeData } from './useGradeData';
import type { useGradeSelection } from './useGradeSelection';

export function useOriginalPaper(
  route: ReturnType<typeof useGradeRoute>,
  dialogs: ReturnType<typeof useGradeDialogs>,
  data: ReturnType<typeof useGradeData>,
  selection: ReturnType<typeof useGradeSelection>,
) {
  const {
    batchId, queryClient, push, prefersReducedMotion, selectionOriginRef, setSelectionScrollSeq,
    setFocusAnchorSeq, setSelection, activeSubmissionIdRef,
  } = route;
  const { setRecropSliceTarget, setDeletingRegionByResult, inFlightRegionOpsRef, regionOpTokenRef } = dialogs;
  const { submission, isCurrentSubmission } = data;
  const { filteredResults, positions, selectedResultId, safePage, activeRegion, selectResult } = selection;

  const [totalScoreFlashing, setTotalScoreFlashing] = useState(false);
  const prevTotalScoreRef = useRef<{ id: string | undefined; score: number | null | undefined }>({
    id: submission?.id,
    score: submission?.totalScore,
  });
  useEffect(() => {
    const prev = prevTotalScoreRef.current;
    if (prev.id !== submission?.id) {
      prevTotalScoreRef.current = { id: submission?.id, score: submission?.totalScore };
      setTotalScoreFlashing(false);
      return;
    }
    if (prev.score === submission?.totalScore) return;
    prevTotalScoreRef.current = { id: submission?.id, score: submission?.totalScore };
    if (prefersReducedMotion || submission?.totalScore === null || submission?.totalScore === undefined) return;
    setTotalScoreFlashing(true);
    const timer = window.setTimeout(() => setTotalScoreFlashing(false), 680);
    return () => window.clearTimeout(timer);
  }, [submission?.id, submission?.totalScore, prefersReducedMotion]);

  const handleViewerPageChange = useCallback(
    (nextPage: number) => {
      const current = filteredResults.find((r) => r.id === selectedResultId);
      const onPage = filteredResults.filter((r) => positions.get(r.id)?.pages.includes(nextPage));
      const target = current && onPage.includes(current)
        ? current
        : onPage.find(requiresReview) ?? onPage[0];
      selectionOriginRef.current = 'page_sync';
      selectResult(target?.id ?? null, nextPage);
      if (target && target !== current) {
        setSelectionScrollSeq((n) => n + 1);
        setFocusAnchorSeq((n) => n + 1);
      }
    },
    [filteredResults, positions, selectedResultId, selectResult],
  );

  const handleSelectAnchor = useCallback((resultId: string, regionIndex?: number) => {
    selectionOriginRef.current = 'anchor_click';
    selectResult(resultId, safePage, regionIndex);
    setSelectionScrollSeq((n) => n + 1);
    setFocusAnchorSeq((n) => n + 1);
  }, [selectResult, safePage]);
  const pageAnchors = useMemo<PageAnchorItem[]>(() => {
    return filteredResults
      .filter((r) => r.page === safePage && positions.get(r.id)?.anchorY != null)
      .map((r) => ({
        id: r.id,
        y: r.anchorY!,
        label: formatQuestionHeading(r.questionNo),
        selected: r.id === selectedResultId,
        tone:
          r.status === 'needs_review'
            ? 'review'
            : r.verdict === 'correct'
              ? 'correct'
              : r.verdict === 'wrong' || r.verdict === 'partial' || r.verdict === 'blank'
                ? 'wrong'
                : 'neutral',
      }));
  }, [filteredResults, positions, safePage, selectedResultId]);

  const pageAnswerRegions = useMemo<PageAnswerRegionItem[]>(() => {
    const regions: PageAnswerRegionItem[] = [];
    for (const r of filteredResults) {
      const list = positions.get(r.id)?.regions ?? [];
      const tone: PageAnswerRegionItem['tone'] =
        r.status === 'needs_review'
          ? 'review'
          : r.verdict === 'correct'
            ? 'correct'
            : r.verdict === 'wrong' || r.verdict === 'partial' || r.verdict === 'blank'
              ? 'wrong'
              : 'neutral';
      list.forEach((reg) => {
        if (reg.page !== safePage) return;
        regions.push({
          id: r.id,
          page: reg.page,
          regionIndex: reg.regionIndex,
          bbox: reg.bbox,
          label: formatQuestionHeading(r.questionNo),
          kind: reg.kind,
          selected: r.id === selectedResultId && reg.regionIndex === activeRegion?.regionIndex,
          tone,
        });
      });
    }
    return regions;
  }, [filteredResults, positions, safePage, selectedResultId, activeRegion]);

  const preloadUrls = useMemo(() => {
    if (!isCurrentSubmission || !submission || submission.pageCount <= 1) return [];
    const urls: string[] = [];
    if (safePage > 1) urls.push(api.submissionPageUrl(submission.id, safePage - 1, 'full'));
    if (safePage < submission.pageCount) urls.push(api.submissionPageUrl(submission.id, safePage + 1, 'full'));
    return urls;
  }, [isCurrentSubmission, submission?.id, submission?.pageCount, safePage]);

  function openRecropSlice(item: ResultItem, initialMode?: RecropSaveMode) {
    if (!submission || !isCurrentSubmission || submission.status !== 'done' || item.status === 'regrading') {
      return;
    }
    if (inFlightRegionOpsRef.current.has(item.id)) {
      push('本题作答区域正在更新，请稍后再试', 'error');
      return;
    }
    const location = positions.get(item.id);
    const page = item.id === selectedResultId || location?.pages.includes(safePage)
      ? safePage
      : location?.defaultPage ?? 1;
    const region = item.id === selectedResultId ? activeRegion : location?.regions.find((r) => r.page === page);
    const existingCount = item.answerRegions?.length ?? 0;
    // 本页没有框时追加新区域，不能把别页的第一个框作为本次重框目标。
    const regionIndex = region?.regionIndex ?? existingCount;
    const resolvedMode: RecropSaveMode =
      initialMode ??
      (regionIndex >= 24 ||
      (existingCount >= 1 && regionIndex >= existingCount && Boolean(extractResultPositionWarning(item)))
        ? 'replace_all'
        : 'single');
    if (resolvedMode === 'single' && regionIndex >= 24) {
      push('每题最多保存 24 个作答区，请先删除多余框或切换整组替换', 'error');
      return;
    }
    setRecropSliceTarget({ item, regionIndex, page, bbox: region?.bbox ?? null, mode: resolvedMode });
  }

  async function handleDeleteAnswerRegion(item: ResultItem, regionIndex: number) {
    if (!submission || !isCurrentSubmission || submission.status !== 'done' || item.status === 'regrading') {
      return;
    }
    if (inFlightRegionOpsRef.current.has(item.id)) return;
    const opToken = ++regionOpTokenRef.current;
    inFlightRegionOpsRef.current.set(item.id, opToken);
    setDeletingRegionByResult((prev) => ({ ...prev, [item.id]: regionIndex }));
    const startedEpoch = getSessionEpoch();
    const targetSubId = submission.id;
    try {
      const updated = await gradingRegionApi.deleteAnswerRegion(
        item.id,
        regionIndex,
        item.updatedAt ? { expectedUpdatedAt: item.updatedAt } : undefined,
      );
      if (
        startedEpoch !== getSessionEpoch() ||
        activeSubmissionIdRef.current !== targetSubId ||
        inFlightRegionOpsRef.current.get(item.id) !== opToken
      ) {
        return;
      }
      mergeResultIntoSubmissionCache(queryClient, targetSubId, updated, batchId);
      setRecropSliceTarget((prev) => (prev?.item.id === updated.id ? null : prev));
      setSelection((latest) => {
        if (!latest || latest.id !== updated.id) return latest;
        const nextRegions = updated.answerRegions ?? [];
        const nextCount = nextRegions.length;
        if (nextCount === 0) {
          return { ...latest, page: undefined, regionIndex: undefined };
        }
        const curIdx = latest.regionIndex;
        if (curIdx === undefined) {
          const pageStillValid =
            latest.page !== undefined && nextRegions.some((r) => r.page === latest.page);
          return {
            ...latest,
            page: pageStillValid ? latest.page : nextRegions[0].page,
            regionIndex: undefined,
          };
        }
        const nextIdx =
          curIdx < regionIndex
            ? curIdx
            : curIdx > regionIndex
              ? curIdx - 1
              : Math.min(regionIndex, nextCount - 1);
        const clampedIdx = Math.max(0, Math.min(nextCount - 1, nextIdx));
        return {
          ...latest,
          page: nextRegions[clampedIdx]?.page,
          regionIndex: clampedIdx,
        };
      });
      void queryClient.invalidateQueries({ queryKey: ['submission', targetSubId] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      push(
        (updated.answerRegions?.length ?? 0) === 0
          ? `已清空${formatQuestionHeading(item.questionNo)}的作答区域`
          : `已删除${formatQuestionHeading(item.questionNo)}的区域 ${regionIndex + 1}`,
        'success',
      );
    } catch (err) {
      if (err instanceof StaleSessionError) return;
      if (
        startedEpoch !== getSessionEpoch() ||
        activeSubmissionIdRef.current !== targetSubId ||
        inFlightRegionOpsRef.current.get(item.id) !== opToken
      ) {
        return;
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', targetSubId] });
      push(err instanceof Error ? err.message : '删除作答区域失败', 'error');
    } finally {
      if (inFlightRegionOpsRef.current.get(item.id) === opToken) {
        inFlightRegionOpsRef.current.delete(item.id);
        if (startedEpoch === getSessionEpoch() && activeSubmissionIdRef.current === targetSubId) {
          setDeletingRegionByResult((prev) => {
            if (!(item.id in prev)) return prev;
            const next = { ...prev };
            delete next[item.id];
            return next;
          });
        }
      }
    }
  }

  return {
    totalScoreFlashing, handleViewerPageChange, handleSelectAnchor, pageAnchors, pageAnswerRegions,
    preloadUrls, openRecropSlice, handleDeleteAnswerRegion,
  };
}
