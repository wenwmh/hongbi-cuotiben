import { type MouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { pickPrimaryPageRegion, resultPosition } from '../resultPosition';
import { requiresReview } from '../CompactReviewEvidence';
import { type QuestionDestination, type SelectionOrigin, isCardClippedInContainer } from './gradeRoute';
import type { useGradeRoute } from './useGradeRoute';
import type { useGradeData } from './useGradeData';

export function useGradeSelection(
  route: ReturnType<typeof useGradeRoute>,
  data: ReturnType<typeof useGradeData>,
) {
  const {
    submissionId, searchParams, prefersReducedMotion, cardRefs, cardsScrollRef, selectionOriginRef,
    selectionScrollSeq, selection, setSelection, narrowPane, filter, setFilter, selectedIdRef,
    setSelectionScrollSeq, setFocusAnchorSeq, singleQuestion, dirtyResultIdsRef, setPendingLeaveTarget,
  } = route;
  const { submission, isCurrentSubmission, results, batchMismatch } = data;

  const targetResultIdParam = searchParams.get('resultId');
  const targetPageParam = searchParams.get('page');
  const parsedTargetPage = useMemo(() => {
    if (!targetPageParam) return null;
    const n = Number(targetPageParam);
    return Number.isInteger(n) && n >= 1 ? n : null;
  }, [targetPageParam]);
  const selectionKey = JSON.stringify([submissionId, targetResultIdParam, parsedTargetPage]);
  const entering = selection?.key !== selectionKey;
  const deepTarget = entering && targetResultIdParam
    ? results.find((item) => item.id === targetResultIdParam)
    : undefined;
  const pendingDeepLinkScrollRef = useRef<{ submissionId: string; resultId: string } | null>(null);

  const filteredResults = useMemo(() => {
    if (deepTarget) return results;
    if (filter === 'needs_review') {
      return results.filter((r) => requiresReview(r) || r.status === 'regrading');
    }
    if (filter === 'wrong') return results.filter((r) => ['wrong', 'partial', 'blank'].includes(r.verdict));
    return results;
  }, [results, filter, deepTarget]);

  const pageCount = submission?.pageCount ?? 0;
  const positions = useMemo(() => new Map(filteredResults.map((r) => [r.id, resultPosition(r, pageCount)])),
    [filteredResults, pageCount]);
  const current = entering ? deepTarget : filteredResults.find((r) => r.id === selection.id);
  // 筛选移除当前题时跟随新题定位。手动翻到空页仍保留页码，禁用跨页改判。
  const requestedPage = entering ? parsedTargetPage : selection.id && !current ? undefined : selection.page;
  // 只在用户明确翻页时固定页码。正常选题跟随最新框，重框后无需再次点击题卡。
  const pinnedPage = requestedPage && requestedPage <= pageCount &&
    (!current || positions.get(current.id)?.pages.includes(requestedPage)) ? requestedPage : undefined;
  const candidates = pinnedPage ? filteredResults.filter((r) => positions.get(r.id)?.pages.includes(pinnedPage)) : filteredResults;
  const selectedResult = current ?? candidates.find(requiresReview) ?? candidates[0];
  const selectedResultId = selectedResult?.id ?? null;
  const position = selectedResult && positions.get(selectedResult.id);
  const clickedRegion = !entering && current
    ? position?.regions.find((region) => region.regionIndex === selection.regionIndex)
    : undefined;
  // 筛选内最后一道题确认后仍留在本卷当前页，避免题单清空时又请求第一页。
  const lastPage = useRef<{ submissionId?: string; page: number } | null>(null);
  const fallbackPage = lastPage.current && lastPage.current.submissionId === submissionId
    ? Math.min(lastPage.current.page, Math.max(1, pageCount)) : 1;
  const safePage = clickedRegion?.page ?? pinnedPage ?? position?.defaultPage ?? fallbackPage;
  useLayoutEffect(() => {
    if (isCurrentSubmission) lastPage.current = { submissionId, page: safePage };
  }, [isCurrentSubmission, submissionId, safePage]);
  const activeRegion = clickedRegion ?? (position ? pickPrimaryPageRegion(position.regions, safePage) : undefined);
  const selectResult = useCallback((id: string | null, page?: number, regionIndex?: number) => {
    setSelection({ key: selectionKey, id, page, regionIndex });
  }, [selectionKey]);

  const applyQuestionChange = useCallback((target: QuestionDestination) => {
    const { nextId, nextPage, regionIndex, origin } = target;
    selectionOriginRef.current = origin;
    selectResult(nextId, nextPage, regionIndex);
    if (origin === 'page_sync' && (!nextId || nextId === selectedResultId)) return;
    setSelectionScrollSeq(n => n + 1);
    setFocusAnchorSeq(n => n + 1);
  }, [selectResult, selectedResultId, selectionOriginRef, setSelectionScrollSeq, setFocusAnchorSeq]);

  const requestQuestionChange = useCallback((target: QuestionDestination, guardList = false) => {
    // 翻到空页也会隐藏逐题草稿。同题跨页和切换作答框则保留原草稿。
    if ((singleQuestion || guardList) && selectedResultId && target.nextId !== selectedResultId &&
        dirtyResultIdsRef.current.has(selectedResultId)) {
      setPendingLeaveTarget({ kind: 'question', currentId: selectedResultId, ...target });
      return false;
    }
    applyQuestionChange(target);
    return true;
  }, [singleQuestion, selectedResultId, dirtyResultIdsRef, setPendingLeaveTarget, applyQuestionChange]);

  // 保持输入焦点，先让导航按钮的 click 判断是否离题，避免提前触发失焦保存。
  function preserveDraftFocus(event: MouseEvent<HTMLElement>) {
    if (!singleQuestion || !selectedResultId || !dirtyResultIdsRef.current.has(selectedResultId)) return;
    if (cardsScrollRef.current?.contains(document.activeElement) &&
        event.target instanceof Element && event.target.closest('button')) {
      event.preventDefault();
    }
  }

  useLayoutEffect(() => {
    selectedIdRef.current = selectedResultId;
    if (!isCurrentSubmission || !submissionId || batchMismatch) {
      if (entering && selection) setSelection(undefined);
      return;
    }
    if (!entering && selection.id === selectedResultId && selection.page === pinnedPage &&
        selection.regionIndex === clickedRegion?.regionIndex) return;
    if (deepTarget) {
      pendingDeepLinkScrollRef.current = { submissionId, resultId: deepTarget.id };
      selectionOriginRef.current = 'deep_link';
      if (searchParams.has('filter')) {
        setFilter('all');
        return;
      }
    } else {
      pendingDeepLinkScrollRef.current = null;
      selectionOriginRef.current = 'init';
    }
    selectResult(selectedResultId, pinnedPage, clickedRegion?.regionIndex);
  }, [selectedResultId, pinnedPage, clickedRegion, submissionId, isCurrentSubmission, batchMismatch, entering, selection,
    deepTarget, searchParams, setFilter, selectResult]);

  // 区分选中来源的跟手滚动：
  // - 鼠标直接点卡：卡片已在容器视口内时绝不抢滚动，仅明显裁切时轻柔 nearest 补齐；
  // - 键盘切题 / 改判自动跳题 / 左图翻页联动 / 点左图锚点 / 深链回跳：平滑居中露出整卡，尊重 prefers-reduced-motion。
  useEffect(() => {
    if (!selectedResultId) return;
    const isDeepLink =
      pendingDeepLinkScrollRef.current?.submissionId === submissionId &&
      pendingDeepLinkScrollRef.current?.resultId === selectedResultId;
    const origin: SelectionOrigin = isDeepLink ? 'deep_link' : selectionOriginRef.current;
    const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth';

    const scrollTarget = () => {
      const el = cardRefs.current.get(selectedResultId);
      if (!el || typeof el.scrollIntoView !== 'function') return;
      if (isDeepLink) pendingDeepLinkScrollRef.current = null;
      if (origin === 'mouse' || origin === 'init') {
        if (isCardClippedInContainer(el, cardsScrollRef.current)) {
          el.scrollIntoView({ block: 'nearest', behavior });
        }
        return;
      }
      el.scrollIntoView({ block: 'center', behavior });
    };

    if (isDeepLink) {
      const timer = window.setTimeout(scrollTarget, 60);
      return () => window.clearTimeout(timer);
    }
    scrollTarget();
  }, [selectedResultId, selectionScrollSeq, prefersReducedMotion, selectionKey, narrowPane]);

  return {
    filteredResults, positions, selectedResult, selectedResultId, safePage, activeRegion,
    selectResult, requestQuestionChange, applyQuestionChange, preserveDraftFocus,
  };
}
