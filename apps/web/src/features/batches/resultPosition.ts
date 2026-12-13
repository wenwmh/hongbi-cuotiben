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

  // 旧记录可能把异页首框中点写入主页面。没有同页框佐证时忽略这类锚点，保留独立的纵坐标。
  const first = regions[0];
  const y = result.anchorY;
  const copiedCenter = !primary && first && y === Math.round((first.bbox[1] + first.bbox[3]) * 5) / 10;
  const anchorY = inRange(result.page) && y != null && y >= 0 && y <= 1000 && !copiedCenter ? y : null;
  const defaultPage = primary?.page ?? first?.page ?? (inRange(result.page) ? result.page : pages[0]);
  return { regions, pages, defaultPage, anchorY };
}
