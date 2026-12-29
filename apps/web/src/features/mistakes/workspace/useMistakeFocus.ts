import { useEffect, useMemo } from 'react';
import { findClusterByDeepLink } from '../clusters';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useMistakeSearch } from './useMistakeSearch';

export function useMistakeFocus({ filters, search }: {
  filters: ReturnType<typeof useMistakeFilters>;
  search: ReturnType<typeof useMistakeSearch>;
}) {
  const {
    urlId, urlMistakeId, urlQuestionResultId, selectedClusterKey, setSelectedClusterKey,
    narrowPane, deepLinkFlashKey, setDeepLinkFlashKey, prefersReducedMotion, itemRefs,
    pendingDeepLinkRef, consumedDeepLinkRef,
  } = filters;
  const { renderedClusters } = search;
  // 详情区严格与当前渲染列表同步，并支持首次深链命中
  const selectedCluster = useMemo(() => {
    if (renderedClusters.length === 0) return null;
    if (selectedClusterKey) {
      const hit = renderedClusters.find((c) => c.key === selectedClusterKey);
      if (hit) return hit;
    }
    if (pendingDeepLinkRef.current) {
      const dl = findClusterByDeepLink(renderedClusters, urlId, urlMistakeId, urlQuestionResultId);
      if (dl) return dl;
    }
    return renderedClusters[0];
  }, [renderedClusters, selectedClusterKey, urlId, urlMistakeId, urlQuestionResultId]);

  // 一次性消费深链：滚入视野并短暂脉冲提示，后续切换筛选/搜索绝不再跳回
  useEffect(() => {
    const token = pendingDeepLinkRef.current;
    if (!token || renderedClusters.length === 0) return;
    const target = findClusterByDeepLink(renderedClusters, urlId, urlMistakeId, urlQuestionResultId);
    if (!target) return;
    const el = itemRefs.current.get(target.key);
    if (!el) return;
    consumedDeepLinkRef.current = token;
    pendingDeepLinkRef.current = null;
    setSelectedClusterKey(target.key);
    const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth';
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', behavior });
    }
    if (!prefersReducedMotion) {
      setDeepLinkFlashKey(target.key);
    }
  }, [renderedClusters, prefersReducedMotion, urlId, urlMistakeId, urlQuestionResultId]);

  useEffect(() => {
    if (!deepLinkFlashKey) return;
    const timer = window.setTimeout(() => {
      setDeepLinkFlashKey((cur) => (cur === deepLinkFlashKey ? null : cur));
    }, 700);
    return () => window.clearTimeout(timer);
  }, [deepLinkFlashKey]);

  const effectiveNarrowPane = selectedCluster ? narrowPane : 'list';

  return { selectedCluster, effectiveNarrowPane };
}
