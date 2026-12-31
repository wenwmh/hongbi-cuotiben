import { visibleRegionBox, type PageAnswerRegionItem } from '@/components/PageViewer';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';

type Box = PageAnswerRegionItem['bbox'];
type LocationFields = Pick<EnrichedSubmissionResult, 'page' | 'pages' | 'anchorY' | 'answerRegions'>;

export type ResolvedAnswerRegion = Omit<NonNullable<LocationFields['answerRegions']>[number], 'bbox'> & {
  bbox: Box;
  regionIndex: number;
};

function boxHeight(b: Box): number {
  return Math.max(0, b[3] - b[1]);
}

function boxArea(b: Box): number {
  return Math.max(0, b[2] - b[0]) * boxHeight(b);
}

function boxesTouchOrOverlap(a: Box, b: Box, gap = 10): boolean {
  const xOverlap = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const yOverlap = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (xOverlap > 0 && yOverlap > 0) return true;
  if (xOverlap > 24 && yOverlap >= -gap) return true;
  if (yOverlap > 24 && xOverlap >= -gap) return true;
  return false;
}

function filterPrintedStemStrips<T extends { bbox: Box }>(items: readonly T[]): T[] {
  if (items.length < 2) return [...items];
  const maxMainArea = Math.max(...items.filter((r) => boxHeight(r.bbox) >= 70).map((r) => boxArea(r.bbox)), 0);
  if (maxMainArea <= 0) return [...items];
  const filtered = items.filter((r) => !(boxHeight(r.bbox) < 42 && boxArea(r.bbox) * 2.5 <= maxMainArea));
  return filtered.length > 0 ? filtered : [...items];
}

export function mergeOverlappingBoxes(boxes: readonly Box[]): Box[] {
  const list = boxes.map((b) => [...b] as Box);
  let merged = true;
  while (merged && list.length > 1) {
    merged = false;
    for (let i = 0; i < list.length && !merged; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (boxesTouchOrOverlap(list[i], list[j])) {
          list[i] = [
            Math.min(list[i][0], list[j][0]),
            Math.min(list[i][1], list[j][1]),
            Math.max(list[i][2], list[j][2]),
            Math.max(list[i][3], list[j][3]),
          ];
          list.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
  }
  return list;
}

export function pickPrimaryPageRegion(
  regions: readonly ResolvedAnswerRegion[],
  page: number,
): ResolvedAnswerRegion | undefined {
  const onPage = regions.filter((r) => r.page === page);
  if (onPage.length === 0) return undefined;
  const workOnly = onPage.filter((r) => r.kind !== 'annotated_figure');
  const pool = filterPrintedStemStrips(workOnly.length > 0 ? workOnly : onPage);
  return pool[0] ?? onPage[0];
}

export function resolveStageFocusBoxes(result: LocationFields, pageCount: number, page: number): {
  boxes: Box[];
  primaryBox: Box | null;
  fallbackAnchorY: number | null;
} {
  const pos = resultPosition(result, pageCount);
  const onPage = pos.regions.filter((r) => r.page === page);
  if (onPage.length === 0) {
    return {
      boxes: [],
      primaryBox: null,
      fallbackAnchorY: page === result.page ? pos.anchorY : null,
    };
  }
  if (onPage.every((r) => r.source === 'anchor_fallback')) {
    const first = onPage[0].bbox;
    return {
      boxes: [],
      primaryBox: first,
      fallbackAnchorY: pos.anchorY ?? Math.round((first[1] + first[3]) / 2),
    };
  }
  const realRegions = onPage.filter((r) => r.source !== 'anchor_fallback');
  const candidates = realRegions.length > 0 ? realRegions : onPage;
  const workOnly = candidates.filter((r) => r.kind !== 'annotated_figure');
  const meaningful = filterPrintedStemStrips(workOnly.length > 0 ? workOnly : candidates);
  const boxes = mergeOverlappingBoxes(meaningful.map((r) => r.bbox));
  return {
    boxes,
    primaryBox: boxes[0] ?? null,
    fallbackAnchorY: null,
  };
}

export function resultPosition(result: LocationFields, pageCount: number) {
  const inRange = (page: number) => Number.isInteger(page) && page >= 1 && page <= pageCount;
  const regions: ResolvedAnswerRegion[] = (result.answerRegions ?? []).flatMap((region, regionIndex) => {
    if (!region || !inRange(region.page)) return [];
    const bbox = visibleRegionBox(region.bbox);
    return bbox ? [{ ...region, bbox, regionIndex }] : [];
  });
  const primary = pickPrimaryPageRegion(regions, result.page) ?? regions.find((region) => region.page === result.page);
  const pages = [...new Set([result.page, ...(result.pages ?? []), ...regions.map((region) => region.page)]
    .filter(inRange))].sort((a, b) => a - b);

  // anchorY 只属于主页面。异页框即使同高也不能证明这个锚点是复制的。
  const y = result.anchorY;
  const anchorY = inRange(result.page) && y != null && Number.isFinite(y) && y >= 0 && y <= 1000 ? y : null;
  const defaultPage = primary?.page ?? regions[0]?.page ?? (inRange(result.page) ? result.page : pages[0]);
  return { regions, pages, defaultPage, anchorY };
}
