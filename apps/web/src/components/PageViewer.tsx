import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ZoomIn,
  ZoomOut,
  Maximize2,
  RotateCw,
  Contrast,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';
import { cn, Button } from './ui/primitives';

export interface PageViewerProps {
  /** 实体标识（submissionId 或 paperId），切换时自动重置平移、缩放与旋转 */
  documentKey?: string;
  imageUrl: string | null;
  page: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  /** 可选粗略纵坐标定位提示（0–1000），在原卷左侧显示温和朱红题号指针 */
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
  const [rotation, setRotation] = useState(0);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [highContrast, setHighContrast] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragOriginRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);

  const [imgStatus, setImgStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  const [retrySeq, setRetrySeq] = useState(0);

  // 切卷或切页时重置视图与重试状态，杜绝残留旧卷图
  useEffect(() => {
    setScale(1);
    setRotation(0);
    setOffset({ x: 0, y: 0 });
    setRetrySeq(0);
    setImgStatus(imageUrl ? 'loading' : 'idle');
  }, [documentKey, imageUrl, page]);

  const resetView = useCallback(() => {
    setScale(1);
    setRotation(0);
    setOffset({ x: 0, y: 0 });
  }, []);

  const zoomBy = (factor: number) => {
    setScale((s) => Math.max(0.4, Math.min(4, Number((s * factor).toFixed(2)))));
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) < 4) return;
    e.preventDefault();
    zoomBy(e.deltaY > 0 ? 1 / 1.12 : 1.12);
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || imgStatus !== 'loaded') return;
    e.currentTarget.setPointerCapture(e.pointerId);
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

  const effectiveSrc =
    imageUrl && retrySeq > 0
      ? `${imageUrl}${imageUrl.includes('?') ? '&' : '?'}r=${retrySeq}`
      : imageUrl;

  return (
    <div className={cn('flex h-full flex-col bg-[var(--bg-stage)] text-white select-none', className)}>
      {/* 顶部工具栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#1B1D21] px-3 py-2 text-xs">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => onPageChange(Math.max(1, page - 1))}
            className="rounded px-2 py-1 text-white/80 hover:bg-white/10 disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
          >
            上一页
          </button>
          <span className="font-mono-data px-1.5 text-white/90">
            第 {page} / {Math.max(1, totalPages)} 页
          </span>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => onPageChange(Math.min(totalPages, page + 1))}
            className="rounded px-2 py-1 text-white/80 hover:bg-white/10 disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
          >
            下一页
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => zoomBy(1 / 1.18)}
            aria-label="缩小"
            className="rounded p-1.5 text-white/80 hover:bg-white/10 cursor-pointer"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <span className="w-11 text-center font-mono-data text-[11px] text-white/80">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => zoomBy(1.18)}
            aria-label="放大"
            className="rounded p-1.5 text-white/80 hover:bg-white/10 cursor-pointer"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={resetView}
            title="复位适配"
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-white/80 hover:bg-white/10 cursor-pointer"
          >
            <Maximize2 className="h-3.5 w-3.5" />
            适配
          </button>
          <button
            type="button"
            onClick={() => setRotation((r) => (r + 90) % 360)}
            title="顺时针旋转 90°"
            className="rounded p-1.5 text-white/80 hover:bg-white/10 cursor-pointer"
          >
            <RotateCw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setHighContrast((v) => !v)}
            title="铅笔/浅色字迹高对比度增强"
            className={cn(
              'inline-flex items-center gap-1 rounded px-2 py-1 cursor-pointer',
              highContrast ? 'bg-white/20 text-white' : 'text-white/75 hover:bg-white/10',
            )}
          >
            <Contrast className="h-3.5 w-3.5" />
            增强
          </button>
        </div>
      </div>

      {/* 原卷视口 */}
      <div
        ref={stageRef}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className={cn(
          'relative flex flex-1 items-center justify-center overflow-hidden p-5',
          dragging ? 'cursor-grabbing' : imgStatus === 'loaded' ? 'cursor-grab' : 'cursor-default',
        )}
      >
        {!imageUrl && (
          <p className="text-xs text-white/55">暂无可预览页面（请等待后台完成原卷渲染）</p>
        )}

        {imageUrl && imgStatus === 'loading' && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-[#23252A]/80 text-xs text-white/85">
            正在加载第 {page} 页高清原卷…
          </div>
        )}

        {imageUrl && imgStatus === 'error' && (
          <div className="z-10 flex flex-col items-center gap-3 text-center text-xs text-white/85">
            <AlertTriangle className="h-5 w-5 text-amber-400" />
            <p>第 {page} 页图像加载失败</p>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setImgStatus('loading');
                setRetrySeq((n) => n + 1);
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重试加载
            </Button>
          </div>
        )}

        {effectiveSrc && (
          <div
            style={{
              transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale}) rotate(${rotation}deg)`,
              transformOrigin: 'center center',
            }}
            className={cn(
              'relative inline-block transition-opacity duration-150',
              imgStatus === 'loaded' ? 'opacity-100' : 'opacity-0 pointer-events-none',
            )}
          >
            <img
              key={`${documentKey ?? ''}:${effectiveSrc}`}
              src={effectiveSrc}
              alt={`第 ${page} 页原卷`}
              draggable={false}
              onLoad={() => setImgStatus('loaded')}
              onError={() => setImgStatus('error')}
              className={cn(
                'max-h-[calc(100vh-140px)] max-w-full rounded shadow-2xl object-contain bg-white',
                highContrast && 'contrast-135 brightness-105',
              )}
            />

            {/* 轻量题号纵坐标锚点提示（非强制框） */}
            {anchor && imgStatus === 'loaded' && (
              <div
                style={{ top: `${Math.max(2, Math.min(96, anchor.y / 10))}%` }}
                className="pointer-events-none absolute left-0 right-0 flex items-center"
              >
                <span className="rounded-r bg-[var(--brand)] px-2 py-0.5 font-mono-data text-[11px] font-semibold text-white shadow">
                  {anchor.label}
                </span>
                <span className="h-[1.5px] flex-1 border-t border-dashed border-[var(--brand)]/75" />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
