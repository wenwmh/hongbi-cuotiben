import { visibleRegionBox } from '@/components/PageViewer';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';

type LocationFields = Pick<EnrichedSubmissionResult, 'page' | 'pages' | 'anchorY' | 'answerRegions'>;

export function resultPosition(result: LocationFields, pageCount: number) {
  const inRange = (page: number) => Number.isInteger(page) && page >= 1 && page <= pageCount;
  const regions = (result.answerRegions ?? []).flatMap((region, regionIndex) => {
    if (!region || !inRange(region.page)) return [];
    const bbox = visibleRegionBox(region.bbox);
    return bbox ? [{ ...region, bbox, regionIndex }] : [];
  });
  const primary = regions.find((region) => region.page === result.page);
  const pages = [...new Set([result.page, ...(result.pages ?? []), ...regions.map((region) => region.page)]
    .filter(inRange))].sort((a, b) => a - b);

  // anchorY 只属于主页面。异页框即使同高也不能证明这个锚点是复制的。
  const y = result.anchorY;
  const anchorY = inRange(result.page) && y != null && Number.isFinite(y) && y >= 0 && y <= 1000 ? y : null;
  const defaultPage = primary?.page ?? regions[0]?.page ?? (inRange(result.page) ? result.page : pages[0]);
  return { regions, pages, defaultPage, anchorY };
}
