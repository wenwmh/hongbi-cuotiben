import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ZoomIn,
  ZoomOut,
  Maximize2,
  RotateCw,
  Contrast,
  AlertTriangle,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  Lock,
  Unlock,
  LocateFixed,
} from 'lucide-react';
import { cn, Button } from './ui/primitives';
import { IconButton } from './ui/icon-button';

export interface PageViewerDimensions {
  width: number;
  height: number;
}

export interface PageAnchorItem {
  id: string;
  y: number;
  label: string;
  selected?: boolean;
  tone?: 'correct' | 'review' | 'wrong' | 'neutral';
}

export interface PageAnswerRegionItem {
  id: string;
  page?: number;
  regionIndex?: number;
  bbox: [number, number, number, number];
  label: string;
  kind?: 'work' | 'annotated_figure';
  selected?: boolean;
  tone?: 'correct' | 'review' | 'wrong' | 'neutral';
}

export interface ComputeAnchorFocusOffsetInput {
  stageSize: PageViewerDimensions | null;
  fittedSize: PageViewerDimensions | null;
  scale: number;
  rotation: number;
  anchorY: number | null | undefined;
  bbox?: PageAnswerRegionItem['bbox'];
}

const FOCUS_SCALE_THRESHOLD = 1.02;
const TARGET_READING_RATIO = 0.4; // 距舞台顶部 40%（38%–42% 舒适阅读区）
const FOCUS_ZOOM_TARGET = 1.55;
const ANCHOR_MIN_VISUAL_GAP = 45;

const round2 = (n: number): number => {
  const v = Math.round(n * 100) / 100;
  return Object.is(v, -0) ? 0 : v;
};

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export function visibleRegionBox(box: PageAnswerRegionItem['bbox']): PageAnswerRegionItem['bbox'] | null {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return null;
  const [left, top, right, bottom] = box.map((v) => clamp(v, 0, 1000));
  return right > left && bottom > top ? [left, top, right, bottom] : null;
}

function isReducedMotionPreferred(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 计算原卷在当前舞台可用区与旋转角度下的基准贴合尺寸（scale=1 且旋转前的自身宽高）。
 * - 0° / 180°：视觉宽高与原图一致，按 (stageW / natW, stageH / natH) 适配；
 * - 90° / 270°：旋转后视觉宽高互换，按 (stageW / natH, stageH / natW) 适配，
 *   保证横/竖试卷旋转后在 scale=1 时完整贴合画布中心，不裁边也无异常巨幅留黑。
 */
export function computeFittedPageSize(
  stage: PageViewerDimensions | null,
  natural: PageViewerDimensions | null,
  rotation: number,
): PageViewerDimensions | null {
  if (
    !stage ||
    !natural ||
    stage.width <= 0 ||
    stage.height <= 0 ||
    natural.width <= 0 ||
    natural.height <= 0
  ) {
    return null;
  }

  const normalized = ((rotation % 360) + 360) % 360;
  const isQuarterTurn = normalized === 90 || normalized === 270;
  const fitRatio = isQuarterTurn
    ? Math.min(stage.width / natural.height, stage.height / natural.width)
    : Math.min(stage.width / natural.width, stage.height / natural.height);

  return {
    width: Math.floor(natural.width * fitRatio * 100) / 100,
    height: Math.floor(natural.height * fitRatio * 100) / 100,
  };
}

/**
 * 以旋转后的作答框中心为目标；仅有 anchorY 时只沿原卷纵轴平移。
 * 在保证整框可见的前提下优先靠近距顶 40% 的阅读区，平移不超过纸张溢出量。
 */
export function computeAnchorFocusOffset({
  stageSize,
  fittedSize,
  scale,
  rotation,
  anchorY,
  bbox,
}: ComputeAnchorFocusOffsetInput): { x: number; y: number } | null {
  const box = bbox && visibleRegionBox(bbox);
  const y = box ? (box[1] + box[3]) / 2 : anchorY;
  if (
    !stageSize ||
    !fittedSize ||
    stageSize.width <= 0 ||
    stageSize.height <= 0 ||
    fittedSize.width <= 0 ||
    fittedSize.height <= 0 ||
    !Number.isFinite(scale) ||
    scale <= FOCUS_SCALE_THRESHOLD ||
    y == null ||
    !Number.isFinite(y)
  ) {
    return { x: 0, y: 0 };
  }

  const width = fittedSize.width * scale;
  const height = fittedSize.height * scale;
  const localX = box ? ((box[0] + box[2]) / 2000 - 0.5) * width : 0;
  const localY = (clamp(y, 0, 1000) / 1000 - 0.5) * height;
  const normalized = ((rotation % 360) + 360) % 360;
  if (normalized % 90 !== 0) return { x: 0, y: 0 };
  const quarterTurn = normalized === 90 || normalized === 270;
  const sign = normalized >= 180 ? -1 : 1;
  const rotX = sign * (quarterTurn ? -localY : localX);
  const rotY = sign * (quarterTurn ? localX : localY);
  const maxPanX = Math.max(0, ((quarterTurn ? height : width) - stageSize.width) / 2);
  const maxPanY = Math.max(0, ((quarterTurn ? width : height) - stageSize.height) / 2);
  const boxHeight = box
    ? (quarterTurn ? (box[2] - box[0]) * width : (box[3] - box[1]) * height) / 1000
    : 0;
  const readingOffset = Math.min((0.5 - TARGET_READING_RATIO) * stageSize.height,
    Math.max(0, (stageSize.height - boxHeight) / 2));
  return {
    x: round2(clamp(-rotX, -maxPanX, maxPanX)),
    y: quarterTurn && !box ? 0 : round2(clamp(-readingOffset - rotY, -maxPanY, maxPanY)),
  };
}

/**
 * 为同一页上纵坐标过于接近的多道题锚点做轻量视觉错峰（不修改真实 anchorY），防止标签互相遮挡。
 */
export function layoutPageAnchors(
  anchors: readonly PageAnchorItem[],
  minGap = ANCHOR_MIN_VISUAL_GAP,
): Array<PageAnchorItem & { displayY: number }> {
  if (anchors.length === 0) return [];
  const indexed = anchors.map((item, index) => ({
    item,
    index,
    displayY: clamp(item.y, 20, 980),
  }));
  indexed.sort((a, b) => a.displayY - b.displayY || a.index - b.index);

  for (let i = 1; i < indexed.length; i += 1) {
    if (indexed[i].displayY - indexed[i - 1].displayY < minGap) {
      indexed[i].displayY = indexed[i - 1].displayY + minGap;
    }
  }

  const maxY = 975;
  const minY = 25;
  if (indexed[indexed.length - 1].displayY > maxY) {
    indexed[indexed.length - 1].displayY = maxY;
    for (let i = indexed.length - 2; i >= 0; i -= 1) {
      const upper = indexed[i + 1].displayY - minGap;
      if (indexed[i].displayY > upper) {
        indexed[i].displayY = Math.max(minY, upper);
      }
    }
  }

  const result = new Array<PageAnchorItem & { displayY: number }>(anchors.length);
  for (const entry of indexed) {
    result[entry.index] = {
      ...entry.item,
      displayY: round2(clamp(entry.displayY, minY, maxY)),
    };
  }
  return result;
}

function anchorToneDotClass(tone?: PageAnchorItem['tone']): string {
  switch (tone) {
    case 'correct':
      return 'bg-[var(--verdict-correct)]';
    case 'review':
      return 'bg-[var(--verdict-review)]';
    case 'wrong':
      return 'bg-[var(--verdict-wrong)]';
    default:
      return 'bg-[var(--ink-muted)]';
  }
}

export interface PageViewerProps {
  /** 实体标识（submissionId 或 paperId），切换时自动重置平移、缩放与旋转 */
  documentKey?: string;
  imageUrl: string | null;
  /** 切卷时仅保留工具栏和纸面，不展示尚未确定的页码。 */
  documentPending?: boolean;
  page: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  onImageAvailability?: (available: boolean) => void;
  /** 可选粗略纵坐标定位提示（0–1000），在原卷右缘显示题号指针 */
  anchor?: { y: number; label: string } | null;
  /** 可选：当前页所有有 anchorY 的题目锚点；未传时完全沿用单 anchor 兼容渲染 */
  pageAnchors?: PageAnchorItem[];
  /** 可选：当前页二维作答区域取景框（0–1000 归一化坐标），支持双向点击定位 */
  answerRegions?: PageAnswerRegionItem[];
  /** 点击左图题号锚点或二维取景框时回调，用于反向选中右侧对应题卡 */
  onSelectAnchor?: (id: string) => void;
  onSelectRegion?: (id: string, regionIndex: number) => void;
  /** 外部显式触发跟焦计数器（如切题/点击页码/深链回跳时递增） */
  focusAnchorSeq?: number;
  /** 前后相邻页原图 URL，后台静默预加载并去重 */
  preloadUrls?: string[];
  /** 无可展示页图时的空态语义：waiting 表示后台渲染中，failed 表示渲染失败 */
  emptyState?: 'waiting' | 'failed';
  /** 渲染失败空态下的可选引导操作（如重新提取/重试按钮） */
  emptyAction?: ReactNode;
  className?: string;
}

export function PageViewer({
  documentKey,
  imageUrl,
  documentPending = false,
  page,
  totalPages,
  onPageChange,
  onImageAvailability,
  anchor,
  pageAnchors,
  answerRegions,
  onSelectAnchor,
  onSelectRegion,
  focusAnchorSeq = 0,
  preloadUrls,
  emptyState = 'waiting',
  emptyAction,
  className,
}: PageViewerProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [scale, setScale] = useState(1);
  const [zoomLocked, setZoomLocked] = useState(false);
  const [rotation, setRotation] = useState(0);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [highContrast, setHighContrast] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [smoothTransform, setSmoothTransform] = useState(false);
  const [anchorPulseSeq, setAnchorPulseSeq] = useState(0);
  const [anchorPulsing, setAnchorPulsing] = useState(false);

  const dragOriginRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const zoomLockedRef = useRef(zoomLocked);
  zoomLockedRef.current = zoomLocked;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const prevDocumentKeyRef = useRef(documentKey);
  const loadedPageKeyRef = useRef<string | null>(null);
  const pendingAutoFocusAfterLoadRef = useRef(false);
  const lastFocusTriggerRef = useRef<string | null>(null);
  const manualViewRef = useRef(false);
  const lastPulseKeyRef = useRef<string | null>(null);
  const preloadedUrlsRef = useRef<Set<string>>(new Set());
  const source = documentPending ? null : imageUrl;
  const currentPageKey = JSON.stringify([documentKey, source, page]);

  const [stageSize, setStageSize] = useState<PageViewerDimensions | null>(null);
  const [naturalSize, setNaturalSize] = useState<PageViewerDimensions | null>(null);

  const [imgStatus, setImgStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  const [retry, setRetry] = useState({ key: currentPageKey, seq: 0 });
  const retrySeq = retry.key === currentPageKey ? retry.seq : 0;
  const imageKey = `${currentPageKey}:${retrySeq}`;
  // 同一份卷子只保留最后成功解码的一页，作为短暂的切页底图。
  const [painted, setPainted] = useState<{
    documentKey: string;
    key: string;
    src: string;
    size: PageViewerDimensions | null;
  } | null>(null);

  const visibleAnswerRegions = useMemo(
    () =>
      (answerRegions ?? []).flatMap((r, index) => {
        if (r.page !== undefined && r.page !== page) return [];
        const bbox = visibleRegionBox(r.bbox);
        return bbox ? [{ ...r, regionIndex: r.regionIndex ?? index, bbox }] : [];
      }),
    [answerRegions, page],
  );
  const regionsById = useMemo(() => {
    const groups = new Map<string, typeof visibleAnswerRegions>();
    for (const region of visibleAnswerRegions) {
      const group = groups.get(region.id);
      if (group) group.push(region);
      else groups.set(region.id, [region]);
    }
    return groups;
  }, [visibleAnswerRegions]);
  // 只有本页缺少有效框时才显示题号锚点，避免锚点拦截具体区域的点击。
  const laidOutAnchors = useMemo(
    () => layoutPageAnchors((pageAnchors ?? []).filter((item) => !regionsById.has(item.id))),
    [pageAnchors, regionsById],
  );
  const selectedPageAnchor = laidOutAnchors.find((a) => a.selected);
  const selectedRegion = useMemo(
    () => visibleAnswerRegions.find((r) => r.selected) ?? null,
    [visibleAnswerRegions],
  );
  const activeBox = selectedRegion?.bbox;
  const activeAnchorY = activeBox ? (activeBox[1] + activeBox[3]) / 2 : anchor?.y ?? selectedPageAnchor?.y ?? null;
  const activeAnchorId =
    (selectedRegion ? `${selectedRegion.id}:${selectedRegion.regionIndex}` : selectedPageAnchor?.id) ??
    (anchor ? `single:${anchor.label}:${anchor.y}` : null);

  // 监听主画布舞台可用尺寸，支撑 90°/270° 旋转时的视口自适应尺寸计算；无 ResizeObserver 时安全降级。
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    const updateSize = (width: number, height: number, fromResizeObserver: boolean) => {
      if (width <= 0 || height <= 0) return;
      if (fromResizeObserver) {
        setSmoothTransform(false);
      }
      setStageSize((prev) =>
        prev && Math.abs(prev.width - width) < 0.5 && Math.abs(prev.height - height) < 0.5
          ? prev
          : { width, height },
      );
    };

    const measureFromElement = (fromResizeObserver: boolean) => {
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(stage) : null;
      const padX = style
        ? (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
        : 0;
      const padY = style
        ? (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
        : 0;
      const width = Math.max(0, stage.clientWidth - padX);
      const height = Math.max(0, stage.clientHeight - padY);
      updateSize(width, height, fromResizeObserver);
    };

    measureFromElement(false);

    if (typeof ResizeObserver === 'undefined') {
      return;
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) {
        updateSize(width, height, true);
      } else {
        measureFromElement(true);
      }
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  // 切卷或切页必须在浏览器绘制前复位：不能让新页先沿用旧页的旋转、偏移或未结束拖拽闪现一帧；
  // 同一试卷内开启「锁定缩放」时仅保留 scale，其余状态仍同步归零，并在新图 onLoad 拿到 naturalSize 后平滑跟焦。
  useLayoutEffect(() => {
    const documentChanged = prevDocumentKeyRef.current !== documentKey;
    prevDocumentKeyRef.current = documentKey;
    if (documentChanged || !source) setPainted(null);
    loadedPageKeyRef.current = null;
    manualViewRef.current = false;
    setSmoothTransform(false);
    setDragging(false);
    dragOriginRef.current = null;
    if (documentChanged || !zoomLockedRef.current) {
      setScale(1);
      pendingAutoFocusAfterLoadRef.current = false;
    } else {
      pendingAutoFocusAfterLoadRef.current = scaleRef.current > FOCUS_SCALE_THRESHOLD;
    }
    setRotation(0);
    setOffset({ x: 0, y: 0 });
    setRetry({ key: currentPageKey, seq: 0 });
    // A 已解码、B 仍在等待就切回 A 时，浏览器复用底图节点，不会再派发 load。
    if (painted?.key === imageKey) {
      loadedPageKeyRef.current = currentPageKey;
      setNaturalSize(painted.size);
      setImgStatus('loaded');
    } else {
      setNaturalSize(null);
      setImgStatus(source ? 'loading' : 'idle');
    }
    // 仅由新页面触发复位，解码成功更新底图和重试次数变化时保留当前视图。
  }, [documentKey, source, page, currentPageKey]);

  const fittedSize = useMemo(
    () => computeFittedPageSize(stageSize, naturalSize, rotation),
    [stageSize, naturalSize, rotation],
  );

  // 同一目标下保留用户的拖动和指针缩放；切题、换框、显式定位时重新跟焦。
  useLayoutEffect(() => {
    const triggerKey = `${currentPageKey}:${activeAnchorId}:${activeBox ?? activeAnchorY}:${focusAnchorSeq}`;
    if (imgStatus !== 'loaded' || !fittedSize || loadedPageKeyRef.current !== currentPageKey) {
      return;
    }
    const needAfterLoad = pendingAutoFocusAfterLoadRef.current;
    const triggerChanged = lastFocusTriggerRef.current !== triggerKey;
    lastFocusTriggerRef.current = triggerKey;

    if (needAfterLoad || triggerChanged) manualViewRef.current = false;
    pendingAutoFocusAfterLoadRef.current = false;

    if (manualViewRef.current || activeAnchorY === null) return;
    const nextOffset = computeAnchorFocusOffset({
      stageSize,
      fittedSize,
      scale,
      rotation,
      anchorY: activeAnchorY,
      bbox: activeBox,
    });
    if (!nextOffset) return;
    if (scale > FOCUS_SCALE_THRESHOLD && (triggerChanged || needAfterLoad)) setSmoothTransform(true);
    setOffset((prev) => prev.x === nextOffset.x && prev.y === nextOffset.y ? prev : nextOffset);
  }, [currentPageKey, activeAnchorId, activeBox, activeAnchorY, focusAnchorSeq, imgStatus, fittedSize, stageSize, scale, rotation]);

  // 选中题锚点切换时附带 450ms 克制一次性脉冲（尊重 prefers-reduced-motion）
  useLayoutEffect(() => {
    if (imgStatus !== 'loaded' || !activeAnchorId || loadedPageKeyRef.current !== currentPageKey) {
      setAnchorPulsing(false);
      return;
    }
    const pulseKey = `${currentPageKey}:${activeAnchorId}:${focusAnchorSeq}`;
    const prevKey = lastPulseKeyRef.current;
    lastPulseKeyRef.current = pulseKey;
    if (prevKey === null || prevKey === pulseKey) return;
    if (isReducedMotionPreferred()) {
      setAnchorPulsing(false);
      return;
    }
    setAnchorPulseSeq((n) => n + 1);
  }, [currentPageKey, activeAnchorId, focusAnchorSeq, imgStatus]);

  useLayoutEffect(() => {
    if (anchorPulseSeq === 0) return;
    setAnchorPulsing(true);
    const timer = window.setTimeout(() => setAnchorPulsing(false), 460);
    return () => window.clearTimeout(timer);
  }, [anchorPulseSeq]);

  // 相邻页原图静默预加载并去重
  const preloadKey = documentPending ? '' : preloadUrls?.filter(Boolean).join('|') ?? '';
  useLayoutEffect(() => {
    if (!preloadKey || typeof Image === 'undefined') return;
    for (const url of preloadKey.split('|')) {
      if (!url || preloadedUrlsRef.current.has(url)) continue;
      if (preloadedUrlsRef.current.size >= 64) {
        const oldest = preloadedUrlsRef.current.values().next().value;
        if (oldest !== undefined) preloadedUrlsRef.current.delete(oldest);
      }
      preloadedUrlsRef.current.add(url);
      const preloader = new Image();
      preloader.decoding = 'async';
      preloader.src = url;
    }
  }, [preloadKey]);

  const counterRotation = rotation === 0 ? 0 : -rotation;
  // 接口没有页图尺寸，先按 A4 占位，再按实际宽高适配。
  const paperSize = fittedSize ?? computeFittedPageSize(stageSize, { width: 210, height: 297 }, rotation);
  const loading = documentPending || imgStatus === 'loading';
  const [showSkeleton, setShowSkeleton] = useState(false);
  const previousPage = source && painted && painted.documentKey === documentKey && painted.key !== imageKey
    ? painted : null;
  // 计时涵盖图片解码，切页、重试和取消均在绘制前撤掉上一张纸面的计时器。
  useLayoutEffect(() => {
    setShowSkeleton(false);
    if (!loading) {
      if (imgStatus === 'error') setPainted(null);
      return;
    }
    const timer = window.setTimeout(() => {
      setPainted(null);
      setShowSkeleton(true);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [loading, imgStatus, currentPageKey, retrySeq]);

  // 放大态若页宽超出舞台可视区，动态把右侧题号锚点内收到舞台右缘内侧，避免高倍率下文字被舞台右边界裁切
  const anchorRightPx = useMemo(() => {
    const normalized = ((rotation % 360) + 360) % 360;
    if (normalized !== 0 || !fittedSize || !stageSize || scale <= 1.02) {
      return 8;
    }
    const overflowRightScreenPx = Math.max(0, (fittedSize.width * scale - stageSize.width) / 2 + offset.x);
    if (overflowRightScreenPx <= 0) return 8;
    const neededLocalPx = (overflowRightScreenPx + 12) / scale;
    return round2(clamp(neededLocalPx, 8, Math.max(8, fittedSize.width * 0.42)));
  }, [rotation, fittedSize, stageSize, scale, offset.x]);

  // 标记随纸张一同缩放，按旋转前的纸面尺寸给题号留出空间。
  const unitsX = 1000 / (paperSize?.width || 1000);
  const unitsY = 1000 / (paperSize?.height || 1000);
  const labelHeight = 26 * unitsY;
  const labelWidth = 100 * unitsX;
  const anchorLeft = 1000 - labelWidth - anchorRightPx * unitsX;
  const anchorHalfHeight = rotation % 180 === 0 ? labelHeight / 2 : 50 * unitsY;
  const anchorObstacles = visibleAnswerRegions.filter(({ bbox }) => bbox[2] >= anchorLeft);
  const displayAnchors = laidOutAnchors.map((item) => {
    const isFree = (y: number) => anchorObstacles.every(({ bbox }) =>
      y <= bbox[1] - anchorHalfHeight || y >= bbox[3] + anchorHalfHeight);
    if (isFree(item.displayY)) return item;
    const candidates = anchorObstacles.flatMap(({ bbox }) => [
      bbox[1] - anchorHalfHeight, bbox[3] + anchorHalfHeight,
    ]);
    const nearest = candidates.filter((y) => y >= 0 && y <= 1000)
      .sort((a, b) => Math.abs(a - item.displayY) - Math.abs(b - item.displayY)).find(isFree);
    return { ...item, displayY: nearest ?? item.displayY };
  });

  function regionLabelPosition([left, top, right, bottom]: PageAnswerRegionItem['bbox']) {
    const x = left > 500 ? right - labelWidth : left;
    const fits = (y: number) => y >= 0 && y + labelHeight <= 1000 &&
      visibleAnswerRegions.every(({ bbox }) => bbox[2] <= x || bbox[0] >= x + labelWidth ||
        bbox[3] <= y || bbox[1] >= y + labelHeight) &&
      (x + labelWidth < anchorLeft || displayAnchors.every(({ displayY }) =>
        displayY + anchorHalfHeight <= y || displayY - anchorHalfHeight >= y + labelHeight));
    if (fits(bottom)) return 'top-full mt-1';
    if (fits(top - labelHeight)) return 'bottom-full mb-1';
    return null;
  }

  const resetView = useCallback(() => {
    manualViewRef.current = false;
    setSmoothTransform(true);
    setScale(1);
    setRotation(0);
    setOffset({ x: 0, y: 0 });
  }, []);

  const zoomBy = (factor: number, smooth = true) => {
    setSmoothTransform(smooth);
    setScale((s) => Math.max(0.4, Math.min(4, Number((s * factor).toFixed(2)))));
  };

  const handleLocateCurrentAnchor = useCallback(() => {
    if (activeAnchorY === null) return;
    manualViewRef.current = false;
    const targetScale = scale <= 1.05 ? FOCUS_ZOOM_TARGET : scale;
    const targetOffset =
      computeAnchorFocusOffset({
        stageSize,
        fittedSize,
        scale: targetScale,
        rotation,
        anchorY: activeAnchorY,
        bbox: activeBox,
      }) ?? { x: 0, y: 0 };

    const alreadyFocused =
      scale > 1.05 &&
      Math.abs(offset.x - targetOffset.x) <= 4 &&
      Math.abs(offset.y - targetOffset.y) <= 4;

    if (alreadyFocused) {
      resetView();
      return;
    }
    setSmoothTransform(true);
    if (scale <= 1.05) {
      setScale(FOCUS_ZOOM_TARGET);
    }
    setOffset(targetOffset);
  }, [activeAnchorY, activeBox, scale, stageSize, fittedSize, rotation, offset.x, offset.y, resetView]);

  // 真正的指针中心缩放：滚轮缩放即时响应无延迟，光标所指笔迹保持不动
  const handleWheel = (e: React.WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) < 4) return;
    e.preventDefault();
    manualViewRef.current = true;
    const stage = stageRef.current;
    const factor = e.deltaY > 0 ? 1 / 1.12 : 1.12;
    setSmoothTransform(false);
    setScale((prevScale) => {
      const nextScale = Math.max(0.4, Math.min(4, Number((prevScale * factor).toFixed(3))));
      if (stage && nextScale !== prevScale) {
        const rect = stage.getBoundingClientRect();
        const px = e.clientX - (rect.left + rect.width / 2);
        const py = e.clientY - (rect.top + rect.height / 2);
        const ratio = nextScale / prevScale;
        setOffset((prev) => ({
          x: px - (px - prev.x) * ratio,
          y: py - (py - prev.y) * ratio,
        }));
      }
      return nextScale;
    });
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || imgStatus !== 'loaded') return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setSmoothTransform(false);
    setDragging(true);
    dragOriginRef.current = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y };
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!dragging || !dragOriginRef.current) return;
    manualViewRef.current = true;
    setOffset({
      x: dragOriginRef.current.ox + (e.clientX - dragOriginRef.current.x),
      y: dragOriginRef.current.oy + (e.clientY - dragOriginRef.current.y),
    });
  };

  const handlePointerUp = () => {
    setDragging(false);
    dragOriginRef.current = null;
  };

  const handleDoubleClick = () => {
    if (Math.abs(scale - 1) > 0.05 || offset.x !== 0 || offset.y !== 0) {
      resetView();
    } else {
      zoomBy(1.75, true);
    }
  };

  const handleImageError = (img: HTMLImageElement) => {
    if (imageRef.current !== img) return;
    setImgStatus('error');
    onImageAvailability?.(false);
  };
  const handleImageLoad = async (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    if (img !== imageRef.current) return;
    const { naturalWidth, naturalHeight } = img;
    const size = naturalWidth > 0 && naturalHeight > 0 ? { width: naturalWidth, height: naturalHeight } : null;
    // 用节点身份而非 URL 拦截 A → B → A 及重试时迟到的解码结果。
    if (img.decode) {
      try {
        await img.decode();
      } catch {
        handleImageError(img);
        return;
      }
    }
    if (imageRef.current !== img) return;
    loadedPageKeyRef.current = currentPageKey;
    setNaturalSize(size);
    if (documentKey && effectiveSrc) setPainted({ documentKey, key: imageKey, src: effectiveSrc, size });
    setImgStatus('loaded');
    onImageAvailability?.(true);
  };

  const effectiveSrc = source && retrySeq > 0
    ? `${source}${source.includes('?') ? '&' : '?'}r=${retrySeq}`
    : source;

  const isAnchorFocusedZoomed = useMemo(() => {
    if (activeAnchorY === null || scale <= 1.05) return false;
    const targetOffset = computeAnchorFocusOffset({
      stageSize, fittedSize, scale, rotation, anchorY: activeAnchorY, bbox: activeBox,
    });
    if (!targetOffset) return false;
    return Math.abs(offset.x - targetOffset.x) <= 4 && Math.abs(offset.y - targetOffset.y) <= 4;
  }, [activeAnchorY, activeBox, scale, stageSize, fittedSize, rotation, offset.x, offset.y]);

  return (
    <div className={cn('flex h-full flex-col bg-[var(--bg-stage)] text-white select-none', className)}>
      {/* 顶部工具栏：按 翻页 | 缩放与锁定 | 定位与适配 | 高对比 清晰分组 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#1B1D21] px-3 py-1.5 text-xs">
        <div className="flex items-center gap-1">
          <IconButton
            aria-label="上一页"
            tooltip="上一页"
            tone="dark"
            disabled={documentPending || totalPages <= 0 || page <= 1}
            onClick={() => onPageChange(Math.max(1, page - 1))}
          >
            <ChevronLeft className="h-4 w-4" />
          </IconButton>
          <span className="font-mono-data px-1.5 text-white/90">
            {documentPending ? '—' : totalPages <= 0 ? 0 : page} / {Math.max(0, totalPages)}
          </span>
          <IconButton
            aria-label="下一页"
            tooltip="下一页"
            tone="dark"
            disabled={documentPending || totalPages <= 0 || page >= totalPages}
            onClick={() => onPageChange(Math.min(totalPages, page + 1))}
          >
            <ChevronRight className="h-4 w-4" />
          </IconButton>
        </div>

        <div className="flex items-center gap-1">
          <IconButton aria-label="缩小" tooltip="缩小视图" tone="dark" onClick={() => zoomBy(1 / 1.18, true)}>
            <ZoomOut className="h-3.5 w-3.5" />
          </IconButton>
          <span className="w-11 text-center font-mono-data text-[11px] text-white/80">
            {Math.round(scale * 100)}%
          </span>
          <IconButton aria-label="放大" tooltip="放大视图（滚轮可按指针居中缩放）" tone="dark" onClick={() => zoomBy(1.18, true)}>
            <ZoomIn className="h-3.5 w-3.5" />
          </IconButton>
          <button
            type="button"
            aria-pressed={zoomLocked}
            title={
              zoomLocked
                ? '已开启锁定缩放：同一试卷翻页时保持当前倍率（点击关闭）'
                : '锁定缩放：开启后翻页时保持当前缩放倍率'
            }
            onClick={() => setZoomLocked((v) => !v)}
            className={cn(
              'inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[4px] px-2 text-[11px] font-medium transition-[background-color,color,border-color,transform] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/40 active:scale-[0.96]',
              zoomLocked
                ? 'bg-[var(--brand)] text-white shadow-sm'
                : 'text-white/80 hover:bg-white/12 hover:text-white',
            )}
          >
            {zoomLocked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
            <span>锁定缩放</span>
          </button>

          {activeAnchorY !== null && (
            <IconButton
              aria-label="定位当前题"
              tooltip={
                isAnchorFocusedZoomed
                  ? '已对准当前题（再次点击复位视图）'
                  : scale <= 1.05
                    ? '定位当前题（自动放大至 155% 并对准题号）'
                    : '平滑回对准当前题位置'
              }
              tone="dark"
              pressed={isAnchorFocusedZoomed}
              onClick={handleLocateCurrentAnchor}
            >
              <LocateFixed className="h-3.5 w-3.5" />
            </IconButton>
          )}

          <span className="mx-1 h-4 w-px bg-white/15" aria-hidden="true" />

          <IconButton aria-label="复位适配" tooltip="重置视图 / 100% 适配窗口（双击画布切换）" tone="dark" onClick={resetView}>
            <Maximize2 className="h-3.5 w-3.5" />
          </IconButton>
          <IconButton
            aria-label="顺时针旋转 90°"
            tooltip="顺时针旋转 90°"
            tone="dark"
            onClick={() => {
              setSmoothTransform(true);
              setRotation((r) => (r + 90) % 360);
            }}
          >
            <RotateCw className="h-3.5 w-3.5" />
          </IconButton>

          <span className="mx-1 h-4 w-px bg-white/15" aria-hidden="true" />

          <IconButton
            aria-label="铅笔浅色字迹高对比增强"
            tooltip="高对比增强（清晰查看浅色铅笔字迹）"
            tone="dark"
            pressed={highContrast}
            onClick={() => setHighContrast((v) => !v)}
          >
            <Contrast className="h-3.5 w-3.5" />
          </IconButton>
        </div>
      </div>

      {/* 顶部细加载进度条：切页时不清空画面，保持平滑反馈 */}
      <div className="relative h-0.5 w-full overflow-hidden bg-transparent">
        {loading && (
          <div className="hb-indeterminate h-full w-1/3 bg-[var(--brand)]" />
        )}
      </div>

      {/* 主画布舞台 */}
      <div
        ref={stageRef}
        onWheel={handleWheel}
        onDoubleClick={handleDoubleClick}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className={cn(
          'relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4',
          dragging ? 'cursor-grabbing' : imgStatus === 'loaded' ? 'cursor-grab' : 'cursor-default',
        )}
      >
        {!effectiveSrc && !documentPending ? (
          emptyState === 'failed' ? (
            <div
              data-slot="page-viewer-render-failed"
              className="flex max-w-xs flex-col items-center gap-3 text-center text-xs text-white/75"
            >
              <AlertTriangle className="h-6 w-6 text-amber-400" />
              <div className="space-y-1">
                <p className="font-medium text-white/90">原卷页面渲染失败</p>
                <p className="text-[11px] leading-relaxed text-white/60">
                  已上传源文件但未生成可用页图，可尝试重新提取整卷或检查源文件格式。
                </p>
              </div>
              {emptyAction}
            </div>
          ) : (
            <p data-slot="page-viewer-waiting" className="text-xs text-white/60">
              暂无可展示的原卷页面（等待后台渲染完成）
            </p>
          )
        ) : imgStatus === 'error' ? (
          <div className="flex flex-col items-center gap-3 text-center text-xs text-white/75">
            <AlertTriangle className="h-6 w-6 text-amber-400" />
            <p>第 {page} 页原图加载失败</p>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setImgStatus('loading');
                setRetry({ key: currentPageKey, seq: retrySeq + 1 });
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重新加载
            </Button>
          </div>
        ) : (
          <div
            data-testid="page-transform-layer"
            style={{
              width: paperSize?.width,
              height: paperSize?.height,
              transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale}) rotate(${rotation}deg)`,
              transition:
                smoothTransform && !dragging
                  ? 'transform 180ms var(--ease-editorial), width 180ms var(--ease-editorial), height 180ms var(--ease-editorial)'
                  : 'none',
            }}
            className={cn(
              'relative flex items-center justify-center origin-center will-change-transform',
              imgStatus === 'loaded' && 'rounded-[4px] bg-[var(--bg-subtle)]',
              paperSize ? 'shrink-0 max-h-none max-w-none' : 'max-h-full max-w-full',
            )}
          >
            {loading && (
              <span aria-live="polite" className="sr-only">
                {documentPending ? '正在加载答卷…' : `正在加载第 ${page} 页…`}
              </span>
            )}
            {loading && showSkeleton && (
              <div
                data-slot="page-paper-skeleton"
                aria-hidden="true"
                className="absolute inset-0 overflow-hidden rounded-[4px] bg-[var(--bg-subtle)] shadow-2xl"
              >
                <div className="absolute inset-x-[10%] top-[12%] space-y-[8%] motion-safe:animate-pulse">
                  {[72, 92, 60, 84, 66].map((width) => (
                    <div key={width} className="h-2 rounded-[3px] bg-[var(--border-default)]" style={{ width: `${width}%` }} />
                  ))}
                </div>
              </div>
            )}
            {previousPage && (
              <img
                key={previousPage.key}
                aria-hidden="true"
                alt=""
                src={previousPage.src}
                draggable={false}
                className="pointer-events-none absolute inset-0 h-full w-full rounded-[4px] object-contain"
              />
            )}
            {effectiveSrc && (
              <img
                key={imageKey}
                ref={imageRef}
                src={effectiveSrc}
                alt={`原卷第 ${page} 页`}
                decoding="async"
                draggable={false}
                onLoad={handleImageLoad}
                onError={(e) => handleImageError(e.currentTarget)}
                className={cn(
                  'relative rounded-[4px] bg-white object-contain shadow-2xl motion-safe:transition-opacity motion-safe:duration-150',
                  paperSize ? 'h-full w-full' : 'max-h-full max-w-full',
                  highContrast && 'contrast-125 brightness-105',
                  imgStatus === 'loaded' ? 'opacity-100' : 'opacity-0',
                )}
              />
            )}
            {imgStatus === 'loaded' && visibleAnswerRegions.length > 0 && (
              <div data-slot="page-answer-regions-layer" className="pointer-events-none absolute inset-0 z-30">
                {visibleAnswerRegions.map((region) => {
                  const hasSelectedRegion = visibleAnswerRegions.some((r) => r.selected);
                  const [cx1, cy1, cx2, cy2] = region.bbox;
                  const left = Math.min(cx1 / 10, 99);
                  const top = Math.min(cy1 / 10, 99);
                  const width = Math.min(100 - left, Math.max(1, (cx2 - cx1) / 10));
                  const height = Math.min(100 - top, Math.max(1, (cy2 - cy1) / 10));
                  const isSelected = Boolean(region.selected);
                  const interactive = Boolean(onSelectRegion || onSelectAnchor);
                  const group = regionsById.get(region.id)!;
                  const isPrimaryBox = region === (group.find((item) => item.selected) ?? group[0]);
                  const labelPos = regionLabelPosition(region.bbox), outsideBottom = labelPos === 'top-full mt-1';
                  const showBadge = isPrimaryBox && labelPos !== null && (isSelected || !hasSelectedRegion);
                  const ordinal = group.length > 1 ? `，本页第 ${group.indexOf(region) + 1} 框` : '';
                  return (
                    <button
                      key={`${region.id}-${region.regionIndex}`}
                      type="button"
                      data-slot="page-answer-region"
                      data-region-id={region.id}
                      data-selected={isSelected ? 'true' : 'false'}
                      aria-label={`定位到${region.label}作答区${ordinal}`}
                      aria-pressed={isSelected}
                      disabled={!interactive}
                      onPointerDown={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (onSelectRegion) onSelectRegion(region.id, region.regionIndex);
                        else onSelectAnchor?.(region.id);
                      }}
                      style={{ left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` }}
                      className={cn(
                        'group/region absolute rounded-[3px] text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                        interactive ? 'pointer-events-auto cursor-pointer' : 'pointer-events-none',
                        isSelected
                          ? cn('z-20 border-[1.5px] border-[var(--brand)] bg-transparent shadow-[0_0_0_1px_rgba(255,255,255,0.85)]', anchorPulsing && 'hb-anchor-pulse')
                          : hasSelectedRegion
                            ? 'z-10 border border-dashed border-transparent bg-transparent hover:border-[var(--brand)]/45 hover:bg-[var(--brand)]/[0.03]'
                            : 'z-10 border border-dashed border-[var(--brand)]/45 bg-transparent hover:border-[var(--brand)]',
                      )}
                    >
                      {showBadge && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'pointer-events-none absolute right-1 inline-flex max-w-[96px] items-center gap-1 whitespace-nowrap rounded-[3px] border px-1.5 py-0.5 font-mono-data text-xs font-semibold shadow-xs backdrop-blur-[2px]',
                            outsideBottom ? 'top-full mt-1' : 'bottom-1',
                            isSelected
                              ? 'border-[var(--brand)] bg-white/92 text-[var(--ink-primary)]'
                              : 'border-[var(--brand-border)] bg-white/85 text-[var(--brand-ink)]',
                          )}
                        >
                          <span className="truncate">{region.label}</span>
                          {region.kind === 'annotated_figure' && <span className="opacity-80">· 附图</span>}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
            {imgStatus === 'loaded' && pageAnchors?.length
              ? displayAnchors.map((item) => {
                  const isSelected = Boolean(item.selected);
                  const interactive = Boolean(onSelectAnchor);
                  return (
                    <div
                      key={item.id}
                      data-testid={isSelected ? 'page-anchor' : `page-anchor-${item.id}`}
                      data-anchor-id={item.id}
                      data-selected={isSelected ? 'true' : 'false'}
                      style={{
                        top: `${Math.max(0, Math.min(100, item.displayY / 10))}%`,
                        right: `${anchorRightPx}px`,
                        transition: 'top 180ms var(--ease-editorial), right 180ms var(--ease-editorial), opacity 150ms ease',
                      }}
                      className={cn(
                        'absolute -translate-y-1/2',
                        isSelected ? 'z-20' : 'z-10',
                        interactive ? 'pointer-events-auto' : 'pointer-events-none',
                      )}
                    >
                      <button
                        type="button"
                        data-testid={isSelected ? 'page-anchor-badge' : `page-anchor-badge-${item.id}`}
                        aria-label={`定位到${item.label}`}
                        aria-pressed={isSelected}
                        disabled={!interactive}
                        onPointerDown={(e) => e.stopPropagation()}
                        onDoubleClick={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectAnchor?.(item.id);
                        }}
                        style={{
                          transform: `rotate(${counterRotation}deg)`,
                          transition:
                            smoothTransform && !dragging
                              ? 'transform 180ms var(--ease-editorial)'
                              : 'none',
                        }}
                        className={cn(
                          'flex max-w-[96px] origin-center items-center gap-1 rounded-[4px] px-1.5 py-0.5 font-mono-data text-[10px] font-semibold transition-[background-color,color,border-color,opacity,box-shadow] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/50',
                          interactive && 'cursor-pointer',
                          isSelected
                            ? cn(
                                'bg-[var(--brand)] text-white shadow ring-1 ring-white/85',
                                anchorPulsing && 'hb-anchor-pulse',
                              )
                            : 'border border-[var(--border-strong)]/90 bg-white/85 text-[var(--ink-primary)] opacity-85 shadow-xs backdrop-blur-[2px] hover:border-[var(--brand)] hover:bg-white hover:text-[var(--brand)] hover:opacity-100',
                        )}
                      >
                        <span
                          className={cn(
                            'h-2 w-2 shrink-0 rounded-full',
                            isSelected ? 'bg-white ring-1 ring-white/40' : anchorToneDotClass(item.tone),
                          )}
                        />
                        <span className="truncate">{item.label}</span>
                      </button>
                    </div>
                  );
                })
              : anchor &&
                imgStatus === 'loaded' && (
                  <div
                    data-testid="page-anchor"
                    style={{
                      top: `${Math.max(0, Math.min(100, anchor.y / 10))}%`,
                      right: `${anchorRightPx}px`,
                      transition: 'top 180ms var(--ease-editorial), right 180ms var(--ease-editorial), opacity 150ms ease',
                    }}
                    className="pointer-events-none absolute -translate-y-1/2"
                  >
                    <div
                      data-testid="page-anchor-badge"
                      style={{
                        transform: `rotate(${counterRotation}deg)`,
                        transition:
                          smoothTransform && !dragging
                            ? 'transform 180ms var(--ease-editorial)'
                            : 'none',
                      }}
                      className="flex origin-center items-center gap-1"
                    >
                      <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--brand)] ring-2 ring-white shadow" />
                      <span
                        className={cn(
                          'whitespace-nowrap rounded-[3px] bg-[var(--brand)] px-1.5 py-0.5 font-mono-data text-[10px] font-semibold text-white shadow',
                          anchorPulsing && 'hb-anchor-pulse',
                        )}
                      >
                        {anchor.label}
                      </span>
                    </div>
                  </div>
                )}
          </div>
        )}
      </div>
    </div>
  );
}
