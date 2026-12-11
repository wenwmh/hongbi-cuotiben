import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Columns2,
  Crop,
  Maximize,
  RotateCw,
  ScanLine,
  Sparkles,
} from 'lucide-react';
import type { DocumentCorners, ScanImageOutput } from '@hongbi/schema';
import { api } from '@/lib/api';
import { base64JpegToFile, prepareImageForScan } from '@/lib/files';
import { Button, DialogActionBar, ModalDialog, Spinner } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

const SOLID_FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)]';

const FULL_PAGE_CORNERS: DocumentCorners = [
  [0, 0],
  [1000, 0],
  [1000, 1000],
  [0, 1000],
];

const CORNER_LABELS = ['左上角', '右上角', '右下角', '左下角'] as const;

type RotationDeg = 0 | 90 | 180 | 270;
type ScanWorkMode = 'perspective_scan' | 'shadow_clean';
type ViewTab = 'perspective_scan' | 'shadow_clean' | 'compare';

export interface ScanDocumentModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  file: File | null;
  onApply: (scannedFile: File) => void;
}

function clampCoord(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(Math.max(0, Math.min(1000, val)) * 10) / 10;
}

function rotateCornersClockwise90(corners: DocumentCorners): DocumentCorners {
  // 顺时针旋转 90°：(x, y) -> (1000 - y, x)，且原 [tl, tr, br, bl] 变为 [bl, tl, tr, br]
  const rotated = corners.map(([x, y]) => [clampCoord(1000 - y), clampCoord(x)] as [number, number]);
  return [rotated[3], rotated[0], rotated[1], rotated[2]];
}

async function createRotatedPreviewUrl(srcUrl: string, deg: RotationDeg): Promise<string | null> {
  if (deg === 0 || typeof document === 'undefined') return null;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('decode failed'));
      el.src = srcUrl;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return null;
    const maxEdge = 1400;
    const scale = Math.min(1, maxEdge / Math.max(w, h));
    const sw = Math.max(1, Math.round(w * scale));
    const sh = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    const swap = deg === 90 || deg === 270;
    canvas.width = swap ? sh : sw;
    canvas.height = swap ? sw : sh;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate((deg * Math.PI) / 180);
    ctx.drawImage(img, -sw / 2, -sh / 2, sw, sh);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
    canvas.width = 0;
    canvas.height = 0;
    return dataUrl;
  } catch {
    return null;
  }
}

function buildParamsKey(
  mode: ScanWorkMode,
  corners: DocumentCorners,
  rotationDeg: RotationDeg,
): string {
  const cKey =
    mode === 'perspective_scan'
      ? corners.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(';')
      : 'none';
  return `${mode}|${rotationDeg}|${cKey}`;
}

/**
 * 全能扫描王式本地 OpenCV 文档扫描弹窗：
 * - 打开时自动调用 /api/assets/detect-corners 识别四角，绘制高对比普鲁士群青选区线与 4 个可拖拽手柄；
 * - 支持鼠标与手机触屏 PointerEvent 流畅拖拽（热区 >= 44×44px）、旋转 90°、重置整页；
 * - 支持「切边拉平 + 白底扫描」「仅去阴影白底（不裁边）」「预览对比」三态切换。
 */
export function ScanDocumentModal({
  open,
  onOpenChange,
  file,
  onApply,
}: ScanDocumentModalProps) {
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [rotatedPreviewUrl, setRotatedPreviewUrl] = useState<string | null>(null);
  const [sourceB64, setSourceB64] = useState<string | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [confident, setConfident] = useState<boolean | null>(null);
  const [corners, setCorners] = useState<DocumentCorners>(FULL_PAGE_CORNERS);
  const [rotationDeg, setRotationDeg] = useState<RotationDeg>(0);
  const [workMode, setWorkMode] = useState<ScanWorkMode>('perspective_scan');
  const [viewTab, setViewTab] = useState<ViewTab>('perspective_scan');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewResult, setPreviewResult] = useState<{ key: string; output: ScanImageOutput } | null>(null);
  const [applying, setApplying] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | undefined>(undefined);
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const initRunIdRef = useRef(0);
  const previewRunIdRef = useRef(0);

  // 打开或切换文件时创建 ObjectURL 并自动识别四角
  useEffect(() => {
    if (!open || !file) {
      setSourceUrl(null);
      setRotatedPreviewUrl(null);
      setSourceB64(null);
      setPreviewResult(null);
      setErrorMsg(undefined);
      setDetecting(false);
      setApplying(false);
      setPreviewLoading(false);
      return;
    }

    const runId = ++initRunIdRef.current;
    const abortCtrl = new AbortController();
    const canBlob = typeof URL.createObjectURL === 'function';
    const nextUrl = canBlob ? URL.createObjectURL(file) : null;

    setSourceUrl(nextUrl);
    setRotatedPreviewUrl(null);
    setSourceB64(null);
    setCorners(FULL_PAGE_CORNERS);
    setRotationDeg(0);
    setConfident(null);
    setPreviewResult(null);
    setErrorMsg(undefined);
    setDetecting(true);

    void (async () => {
      try {
        const b64 = await prepareImageForScan(file);
        if (initRunIdRef.current !== runId) return;
        setSourceB64(b64);
        const det = await api.detectCorners(b64, { signal: abortCtrl.signal });
        if (initRunIdRef.current !== runId) return;
        setCorners(det.corners);
        setConfident(det.confident);
        const initialMode: ScanWorkMode = det.confident ? 'perspective_scan' : 'shadow_clean';
        setWorkMode(initialMode);
        setViewTab(initialMode);
      } catch (err) {
        if (initRunIdRef.current !== runId || abortCtrl.signal.aborted) return;
        setCorners(FULL_PAGE_CORNERS);
        setConfident(false);
        setWorkMode('shadow_clean');
        setViewTab('shadow_clean');
        setErrorMsg((err as Error).message || '自动识边失败，可手动拖拽四角或直接去阴影白底');
      } finally {
        if (initRunIdRef.current === runId) {
          setDetecting(false);
        }
      }
    })();

    return () => {
      abortCtrl.abort();
      if (nextUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(nextUrl);
      }
    };
  }, [open, file]);

  // 旋转角度变化时本地生成对应角度的预览图，使 0..1000 四角坐标与后端旋转后坐标系 1:1 对齐
  useEffect(() => {
    if (!sourceUrl || rotationDeg === 0) {
      setRotatedPreviewUrl(null);
      return;
    }
    let cancelled = false;
    void createRotatedPreviewUrl(sourceUrl, rotationDeg).then((url) => {
      if (!cancelled) setRotatedPreviewUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [sourceUrl, rotationDeg]);

  const currentParamsKey = useMemo(
    () => buildParamsKey(workMode, corners, rotationDeg),
    [workMode, corners, rotationDeg],
  );

  // 切换到「预览对比」时按当前参数拉取扫描效果
  useEffect(() => {
    if (!open || viewTab !== 'compare' || !sourceB64) return;
    if (previewResult && previewResult.key === currentParamsKey) return;

    const runId = ++previewRunIdRef.current;
    const abortCtrl = new AbortController();
    setPreviewLoading(true);
    setErrorMsg(undefined);

    void api
      .scanImage(
        {
          data: sourceB64,
          mode: workMode,
          corners: workMode === 'perspective_scan' ? corners : null,
          rotationDeg,
          deskew: true,
        },
        { signal: abortCtrl.signal },
      )
      .then((output) => {
        if (previewRunIdRef.current !== runId) return;
        setPreviewResult({ key: currentParamsKey, output });
      })
      .catch((err) => {
        if (previewRunIdRef.current !== runId || abortCtrl.signal.aborted) return;
        setErrorMsg((err as Error).message || '生成扫描预览失败，请重试');
      })
      .finally(() => {
        if (previewRunIdRef.current === runId) {
          setPreviewLoading(false);
        }
      });

    return () => {
      abortCtrl.abort();
    };
  }, [open, viewTab, sourceB64, workMode, corners, rotationDeg, currentParamsKey, previewResult]);

  const activeImageSrc = rotatedPreviewUrl ?? sourceUrl;

  const updateCornerFromPointer = (idx: number, clientX: number, clientY: number) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nx = clampCoord(((clientX - rect.left) / rect.width) * 1000);
    const ny = clampCoord(((clientY - rect.top) / rect.height) * 1000);
    setCorners((prev) => {
      const next: DocumentCorners = [
        [...prev[0]],
        [...prev[1]],
        [...prev[2]],
        [...prev[3]],
      ];
      next[idx] = [nx, ny];
      return next;
    });
    if (workMode !== 'perspective_scan') {
      setWorkMode('perspective_scan');
      setViewTab('perspective_scan');
    }
  };

  const handleCornerKeyDown = (idx: number, e: React.KeyboardEvent<HTMLButtonElement>) => {
    const step = e.shiftKey ? 30 : 10;
    let dx = 0;
    let dy = 0;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    else return;
    e.preventDefault();
    setCorners((prev) => {
      const next: DocumentCorners = [
        [...prev[0]],
        [...prev[1]],
        [...prev[2]],
        [...prev[3]],
      ];
      next[idx] = [clampCoord(prev[idx][0] + dx), clampCoord(prev[idx][1] + dy)];
      return next;
    });
    if (workMode !== 'perspective_scan') {
      setWorkMode('perspective_scan');
      setViewTab('perspective_scan');
    }
  };

  const handleRotate90 = () => {
    setRotationDeg((prev) => (((prev + 90) % 360) as RotationDeg));
    setCorners((prev) => rotateCornersClockwise90(prev));
    setPreviewResult(null);
  };

  const handleResetFullPage = () => {
    setCorners(FULL_PAGE_CORNERS);
    setPreviewResult(null);
  };

  const handleApply = async () => {
    if (!file || applying) return;
    setApplying(true);
    setErrorMsg(undefined);
    try {
      let output: ScanImageOutput;
      if (previewResult && previewResult.key === currentParamsKey) {
        output = previewResult.output;
      } else {
        const b64 = sourceB64 ?? (await prepareImageForScan(file));
        output = await api.scanImage({
          data: b64,
          mode: workMode,
          corners: workMode === 'perspective_scan' ? corners : null,
          rotationDeg,
          deskew: true,
        });
      }
      const nextFile = base64JpegToFile(output.data, file.name);
      onApply(nextFile);
      onOpenChange(false);
    } catch (err) {
      setErrorMsg((err as Error).message || '扫描处理失败，请调整选区后重试');
    } finally {
      setApplying(false);
    }
  };

  const polygonPoints = corners.map(([x, y]) => `${x},${y}`).join(' ');
  const outerMaskPath = `M 0 0 H 1000 V 1000 H 0 Z M ${corners[0][0]} ${corners[0][1]} L ${corners[1][0]} ${corners[1][1]} L ${corners[2][0]} ${corners[2][1]} L ${corners[3][0]} ${corners[3][1]} Z`;
  const busy = detecting || applying;

  return (
    <ModalDialog
      open={open}
      preventClose={applying}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && applying) return;
        onOpenChange(nextOpen);
      }}
      title="扫描裁边与去阴影白底"
      description="拖拽四角即可拉平倾斜纸面，自动去除台灯暗角发黄阴影并完整保留铅笔线与红笔批注。"
      widthClass="max-w-3xl"
      footer={
        <DialogActionBar error={errorMsg}>
          <Button
            variant="secondary"
            disabled={applying}
            onClick={() => onOpenChange(false)}
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
          >
            取消
          </Button>
          <Button
            variant="brand"
            loading={applying}
            disabled={detecting || !file}
            onClick={() => void handleApply()}
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
          >
            <Check className="h-3.5 w-3.5" />
            应用扫描件
          </Button>
        </DialogActionBar>
      }
    >
      <div className="space-y-3" data-slot="scan-document-modal">
        {/* 模式切换与快捷操作条 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] pb-2.5">
          <div
            role="tablist"
            aria-label="扫描处理模式"
            className="inline-flex flex-wrap items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewTab === 'perspective_scan'}
              disabled={busy}
              onClick={() => {
                setWorkMode('perspective_scan');
                setViewTab('perspective_scan');
              }}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-[3px] px-2.5 py-1.5 max-sm:min-h-[40px] text-xs font-medium transition-colors cursor-pointer disabled:opacity-50',
                SOLID_FOCUS_RING,
                viewTab === 'perspective_scan'
                  ? 'bg-[var(--brand)] text-white'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
              )}
            >
              <Crop className="h-3.5 w-3.5" />
              切边拉平 + 白底扫描
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewTab === 'shadow_clean'}
              disabled={busy}
              onClick={() => {
                setWorkMode('shadow_clean');
                setViewTab('shadow_clean');
              }}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-[3px] px-2.5 py-1.5 max-sm:min-h-[40px] text-xs font-medium transition-colors cursor-pointer disabled:opacity-50',
                SOLID_FOCUS_RING,
                viewTab === 'shadow_clean'
                  ? 'bg-[var(--brand)] text-white'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
              )}
            >
              <Sparkles className="h-3.5 w-3.5" />
              仅去阴影白底（不裁边）
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewTab === 'compare'}
              disabled={busy || !sourceB64}
              onClick={() => setViewTab('compare')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-[3px] px-2.5 py-1.5 max-sm:min-h-[40px] text-xs font-medium transition-colors cursor-pointer disabled:opacity-50',
                SOLID_FOCUS_RING,
                viewTab === 'compare'
                  ? 'bg-[var(--brand)] text-white'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
              )}
            >
              <Columns2 className="h-3.5 w-3.5" />
              预览对比
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={handleRotate90}
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            >
              <RotateCw className="h-3.5 w-3.5" />
              旋转 90°
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={handleResetFullPage}
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            >
              <Maximize className="h-3.5 w-3.5" />
              重置整页
            </Button>
          </div>
        </div>

        {/* 识别状态轻提示 */}
        {!detecting && confident === false && viewTab !== 'compare' && (
          <p className="text-xs text-[var(--ink-secondary)]">
            未检测到明显桌面边界，已默认保留整页做白底净底；如需裁边拉平，可直接拖动四个圆点选定纸角。
          </p>
        )}

        {/* 主画布区：四角拖拽 或 扫描前后对比 */}
        {viewTab === 'compare' ? (
          <div
            data-slot="scan-compare-view"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2"
          >
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs font-medium text-[var(--ink-secondary)]">
                <span>原图{rotationDeg ? `（已旋转 ${rotationDeg}°）` : ''}</span>
                <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">拍摄原件</span>
              </div>
              <div className="flex min-h-[240px] max-h-[52dvh] items-center justify-center overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-stage)] p-2">
                {activeImageSrc ? (
                  <img
                    src={activeImageSrc}
                    alt="原始拍照卷预览"
                    className="max-h-[48dvh] w-auto max-w-full object-contain"
                  />
                ) : (
                  <span className="text-xs text-white/70">暂无预览</span>
                )}
              </div>
            </div>

            <div className="order-first space-y-1.5 sm:order-none">
              <div className="flex items-center justify-between text-xs font-medium text-[var(--ink-primary)]">
                <span>扫描白底效果</span>
                <span className="font-mono-data text-[11px] text-[var(--brand)]">
                  {workMode === 'perspective_scan' ? '切边拉平 + 白底' : '不裁边去阴影'}
                </span>
              </div>
              <div className="flex min-h-[240px] max-h-[52dvh] items-center justify-center overflow-hidden rounded-[6px] border border-[var(--brand-border)] bg-[var(--bg-subtle)] p-2">
                {previewLoading ? (
                  <div className="flex flex-col items-center gap-2 text-xs text-[var(--ink-secondary)]">
                    <Spinner className="h-5 w-5 text-[var(--brand)]" />
                    <span>正在生成扫描效果…</span>
                  </div>
                ) : previewResult ? (
                  <img
                    src={`data:image/jpeg;base64,${previewResult.output.data}`}
                    alt="扫描白底效果预览"
                    className="max-h-[48dvh] w-auto max-w-full object-contain shadow-xs"
                  />
                ) : (
                  <span className="text-xs text-[var(--ink-muted)]">等待生成扫描预览</span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="relative flex min-h-[280px] items-center justify-center overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-stage)] p-3 sm:p-4">
            {detecting && (
              <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-[var(--bg-stage)]/75 text-xs text-white">
                <Spinner className="h-5 w-5 text-white" />
                <span>正在识别纸张四角边界…</span>
              </div>
            )}

            {activeImageSrc ? (
              <div
                ref={stageRef}
                data-slot="scan-corner-stage"
                className="relative inline-block max-w-full select-none touch-none"
              >
                <img
                  src={activeImageSrc}
                  alt={file ? `待扫描图片：${file.name}` : '待扫描图片'}
                  draggable={false}
                  className="block max-h-[54dvh] w-auto max-w-full object-contain"
                />

                {/* 仅在切边拉平模式下显示暗罩与四角拖拽选区 */}
                {workMode === 'perspective_scan' && (
                  <>
                    <svg
                      viewBox="0 0 1000 1000"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 h-full w-full"
                    >
                      <path d={outerMaskPath} fill="rgba(17, 22, 31, 0.48)" fillRule="evenodd" />
                      {/* 白色底描边保证深色桌面与白纸上均高对比可见 */}
                      <polygon
                        points={polygonPoints}
                        fill="none"
                        stroke="#FFFFFF"
                        strokeWidth={6}
                        vectorEffect="non-scaling-stroke"
                      />
                      <polygon
                        points={polygonPoints}
                        fill="none"
                        stroke="#16324F"
                        strokeWidth={3}
                        vectorEffect="non-scaling-stroke"
                      />
                    </svg>

                    {corners.map(([cx, cy], idx) => (
                      <button
                        key={idx}
                        type="button"
                        aria-label={`拖拽调整${CORNER_LABELS[idx]}坐标（${Math.round(cx)}, ${Math.round(cy)}）`}
                        data-corner-index={idx}
                        onPointerDown={(e) => {
                          e.preventDefault();
                          e.currentTarget.setPointerCapture?.(e.pointerId);
                          setDraggingIdx(idx);
                          updateCornerFromPointer(idx, e.clientX, e.clientY);
                        }}
                        onPointerMove={(e) => {
                          if (draggingIdx !== idx) return;
                          e.preventDefault();
                          updateCornerFromPointer(idx, e.clientX, e.clientY);
                        }}
                        onPointerUp={(e) => {
                          if (draggingIdx === idx) {
                            setDraggingIdx(null);
                            e.currentTarget.releasePointerCapture?.(e.pointerId);
                          }
                        }}
                        onPointerCancel={() => {
                          if (draggingIdx === idx) setDraggingIdx(null);
                        }}
                        onKeyDown={(e) => handleCornerKeyDown(idx, e)}
                        style={{
                          left: `${cx / 10}%`,
                          top: `${cy / 10}%`,
                        }}
                        className={cn(
                          'absolute z-10 flex h-11 w-11 -translate-x-1/2 -translate-y-1/2 touch-none items-center justify-center rounded-full bg-transparent cursor-grab active:cursor-grabbing',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white',
                        )}
                      >
                        <span
                          className={cn(
                            'flex h-5 w-5 items-center justify-center rounded-full border-2 border-[#16324F] bg-white shadow-sm transition-transform',
                            draggingIdx === idx && 'scale-125 border-[#16324F] ring-2 ring-white',
                          )}
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-[#16324F]" />
                        </span>
                      </button>
                    ))}
                  </>
                )}

                {workMode === 'shadow_clean' && (
                  <div className="pointer-events-none absolute inset-x-3 bottom-3 flex items-center justify-center">
                    <span className="inline-flex items-center gap-1.5 rounded-[4px] bg-[var(--bg-stage)]/85 px-2.5 py-1 text-[11px] font-medium text-white">
                      <ScanLine className="h-3.5 w-3.5" />
                      整页零裁切去阴影白底 · 保留铅笔与红笔字迹
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <span className="text-xs text-white/70">正在加载图片…</span>
            )}
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
