import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
} from 'lucide-react';
import { cn, Button } from './ui/primitives';
import { IconButton } from './ui/icon-button';

export interface PageViewerDimensions {
  width: number;
  height: number;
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

export interface PageViewerProps {
  /** 实体标识（submissionId 或 paperId），切换时自动重置平移、缩放与旋转 */
  documentKey?: string;
  imageUrl: string | null;
  page: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  /** 可选粗略纵坐标定位提示（0–1000），在原卷右缘显示温和朱红题号指针 */
  anchor?: { y: number; label: string } | null;
  className?: string;
}

export function PageViewer({
  documentKey,
  imageUrl,
  page,
  totalPages,
  onPageChange,
  anchor,
  className,
}: PageViewerProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [zoomLocked, setZoomLocked] = useState(false);
  const [rotation, setRotation] = useState(0);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [highContrast, setHighContrast] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [smoothTransform, setSmoothTransform] = useState(false);
  const dragOriginRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const zoomLockedRef = useRef(zoomLocked);
  zoomLockedRef.current = zoomLocked;
  const prevDocumentKeyRef = useRef(documentKey);

  const [stageSize, setStageSize] = useState<PageViewerDimensions | null>(null);
  const [naturalSize, setNaturalSize] = useState<PageViewerDimensions | null>(null);

  const [imgStatus, setImgStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  const [retrySeq, setRetrySeq] = useState(0);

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
  // 同一试卷内开启「锁定缩放」时仅保留 scale，其余状态仍同步归零。
  useLayoutEffect(() => {
    const documentChanged = prevDocumentKeyRef.current !== documentKey;
    prevDocumentKeyRef.current = documentKey;
    setSmoothTransform(false);
    setDragging(false);
    dragOriginRef.current = null;
    if (documentChanged || !zoomLockedRef.current) {
      setScale(1);
    }
    setRotation(0);
    setOffset({ x: 0, y: 0 });
    setRetrySeq(0);
    setNaturalSize(null);
    setImgStatus(imageUrl ? 'loading' : 'idle');
  }, [documentKey, imageUrl, page]);

  const fittedSize = useMemo(
    () => computeFittedPageSize(stageSize, naturalSize, rotation),
    [stageSize, naturalSize, rotation],
  );

  const counterRotation = rotation === 0 ? 0 : -rotation;

  const resetView = useCallback(() => {
    setSmoothTransform(true);
    setScale(1);
    setRotation(0);
    setOffset({ x: 0, y: 0 });
  }, []);

  const zoomBy = (factor: number, smooth = true) => {
    setSmoothTransform(smooth);
    setScale((s) => Math.max(0.4, Math.min(4, Number((s * factor).toFixed(2)))));
  };

  // 真正的指针中心缩放：滚轮缩放即时响应无延迟，光标所指笔迹保持不动
  const handleWheel = (e: React.WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) < 4) return;
    e.preventDefault();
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

  const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const { naturalWidth, naturalHeight } = e.currentTarget;
    if (naturalWidth > 0 && naturalHeight > 0) {
      setNaturalSize({ width: naturalWidth, height: naturalHeight });
    } else {
      setNaturalSize(null);
    }
    setImgStatus('loaded');
  };

  const effectiveSrc =
    imageUrl && retrySeq > 0
      ? `${imageUrl}${imageUrl.includes('?') ? '&' : '?'}r=${retrySeq}`
      : imageUrl;

  return (
    <div className={cn('flex h-full flex-col bg-[var(--bg-stage)] text-white select-none', className)}>
      {/* 顶部工具栏：按 翻页 | 缩放与锁定 | 适配与旋转 | 高对比 清晰分组 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#1B1D21] px-3 py-1.5 text-xs">
        <div className="flex items-center gap-1">
          <IconButton
            aria-label="上一页"
            tooltip="上一页"
            tone="dark"
            disabled={page <= 1}
            onClick={() => onPageChange(Math.max(1, page - 1))}
          >
            <ChevronLeft className="h-4 w-4" />
          </IconButton>
          <span className="font-mono-data px-1.5 text-white/90">
            {page} / {Math.max(1, totalPages)}
          </span>
          <IconButton
            aria-label="下一页"
            tooltip="下一页"
            tone="dark"
            disabled={page >= totalPages}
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
              'inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-[background-color,color,border-color,transform] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/40 active:scale-[0.96]',
              zoomLocked
                ? 'bg-[var(--brand)] text-white shadow-sm'
                : 'text-white/80 hover:bg-white/12 hover:text-white',
            )}
          >
            {zoomLocked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
            <span>锁定缩放</span>
          </button>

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
        {imgStatus === 'loading' && (
          <div className="tiji-indeterminate h-full w-1/3 bg-[var(--brand)]" />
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
        {!effectiveSrc ? (
          <p className="text-xs text-white/60">暂无可展示的原卷页面（等待后台渲染完成）</p>
        ) : imgStatus === 'error' ? (
          <div className="flex flex-col items-center gap-3 text-center text-xs text-white/75">
            <AlertTriangle className="h-6 w-6 text-amber-400" />
            <p>第 {page} 页原图加载失败</p>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setImgStatus('loading');
                setRetrySeq((n) => n + 1);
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
              width: fittedSize ? `${fittedSize.width}px` : undefined,
              height: fittedSize ? `${fittedSize.height}px` : undefined,
              transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale}) rotate(${rotation}deg)`,
              transition:
                smoothTransform && !dragging
                  ? 'transform 160ms var(--ease-editorial), width 160ms var(--ease-editorial), height 160ms var(--ease-editorial)'
                  : 'none',
            }}
            className={cn(
              'relative flex items-center justify-center origin-center will-change-transform',
              fittedSize ? 'shrink-0 max-h-none max-w-none' : 'max-h-full max-w-full',
            )}
          >
            <img
              src={effectiveSrc}
              alt={`原卷第 ${page} 页`}
              draggable={false}
              onLoad={handleImageLoad}
              onError={() => setImgStatus('error')}
              className={cn(
                'rounded bg-white object-contain shadow-2xl transition-opacity duration-150',
                fittedSize ? 'h-full w-full' : 'max-h-full max-w-full',
                highContrast && 'contrast-125 brightness-105',
                imgStatus === 'loading' ? 'opacity-65' : 'opacity-100',
              )}
            />
            {anchor && imgStatus === 'loaded' && (
              <div
                data-testid="page-anchor"
                style={{
                  top: `${Math.max(0, Math.min(100, anchor.y / 10))}%`,
                  transition: 'top 180ms var(--ease-editorial), opacity 150ms ease',
                }}
                className="pointer-events-none absolute right-2 -translate-y-1/2"
              >
                <div
                  data-testid="page-anchor-badge"
                  style={{
                    transform: `rotate(${counterRotation}deg)`,
                    transition:
                      smoothTransform && !dragging
                        ? 'transform 160ms var(--ease-editorial)'
                        : 'none',
                  }}
                  className="flex origin-center items-center gap-1"
                >
                  <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--brand)] ring-2 ring-white shadow" />
                  <span className="whitespace-nowrap rounded bg-[var(--brand)] px-1.5 py-0.5 font-mono-data text-[10px] font-semibold text-white shadow">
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
