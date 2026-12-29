import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Columns2,
  Crop,
  Maximize,
  RotateCw,
  ScanLine,
  Sparkles,
  Undo2,
} from 'lucide-react';
import type { DocumentCorners, ScanImageOutput } from '@hongbi/schema';
import { api } from '@/lib/api';
import { base64JpegToFile, prepareImageForScan } from '@/lib/files';
import { Button, DialogActionBar, ModalDialog, Spinner } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

const SOLID_FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)]';

const DUAL_CONTRAST_FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)] focus-visible:ring-offset-2 focus-visible:ring-offset-white';

const FULL_PAGE_CORNERS: DocumentCorners = [
  [0, 0],
  [1000, 0],
  [1000, 1000],
  [0, 1000],
];

const CORNER_LABELS = ['左上角', '右上角', '右下角', '左下角'] as const;

type RotationDeg = 0 | 90 | 180 | 270;
type ScanWorkMode = 'perspective_scan' | 'shadow_clean';

export interface ScanDocumentModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  file: File | null;
  onApply: (scannedFile: File) => void;
  /** 若该图片曾被扫描过，提供单张还原原图回调 */
  onRestoreOriginal?: () => void;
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

/**
 * 校验 4 个顶点是否构成严格凸四边形（拒绝自交蝴蝶结或凹四边形）且面积 >= 5%。
 */
export function isConvexQuad(corners: DocumentCorners): boolean {
  let pos = 0;
  let neg = 0;
  let area2 = 0;
  for (let i = 0; i < 4; i++) {
    const p0 = corners[i];
    const p1 = corners[(i + 1) % 4];
    const p2 = corners[(i + 2) % 4];
    const v1x = p1[0] - p0[0];
    const v1y = p1[1] - p0[1];
    const v2x = p2[0] - p1[0];
    const v2y = p2[1] - p1[1];
    const cross = v1x * v2y - v1y * v2x;
    if (!Number.isFinite(cross) || Math.abs(cross) < 1) return false;
    if (cross > 0) pos++;
    else neg++;
    area2 += p0[0] * p1[1] - p1[0] * p0[1];
  }
  if (pos !== 4 && neg !== 4) return false;
  const area = Math.abs(area2) * 0.5;
  // 1000x1000 的 5% = 50_000
  return area >= 50_000;
}

async function createRotatedPreviewBlobUrl(srcUrl: string, deg: RotationDeg): Promise<string> {
  if (deg === 0) return srcUrl;
  if (typeof document === 'undefined') {
    throw new Error('当前环境不支持画布旋转预览');
  }
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('图片解码失败，无法旋转预览'));
    el.src = srcUrl;
  });
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (!w || !h) {
    throw new Error('图片尺寸无效，无法旋转预览');
  }
  const maxEdge = 1400;
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  const sw = Math.max(1, Math.round(w * scale));
  const sh = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  const swap = deg === 90 || deg === 270;
  canvas.width = swap ? sh : sw;
  canvas.height = swap ? sw : sh;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    throw new Error('画布上下文不可用，无法旋转预览');
  }
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((deg * Math.PI) / 180);
  ctx.drawImage(img, -sw / 2, -sh / 2, sw, sh);

  try {
    const blob = await new Promise<Blob | null>((resolve) => {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.88);
      } else {
        resolve(null);
      }
    });
    if (!blob || typeof URL.createObjectURL !== 'function') {
      throw new Error('旋转预览生成失败，请重试');
    }
    return URL.createObjectURL(blob);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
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
 * - 支持鼠标与手机触屏 PointerEvent 流畅拖拽（显式 44×44px 触控热区、抓取偏移防跳变、单指锁定）、原子旋转 90°、凸四边形校验；
 * - 顶部拆分为「处理模式切换（切边拉平 + 白底 / 仅去阴影白底）」与独立「预览对比」开关按钮。
 */
export function ScanDocumentModal({
  open,
  onOpenChange,
  file,
  onApply,
  onRestoreOriginal,
}: ScanDocumentModalProps) {
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  // 原子绑定 { deg, url }：旋转图片就绪后再与 rotationDeg / corners 同步切换，绝不拿 0° 原图配 90° 坐标
  const [rotatedView, setRotatedView] = useState<{ deg: RotationDeg; url: string } | null>(null);
  const [rotating, setRotating] = useState(false);
  const [sourceB64, setSourceB64] = useState<string | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [confident, setConfident] = useState<boolean | null>(null);
  const [corners, setCorners] = useState<DocumentCorners>(FULL_PAGE_CORNERS);
  const [rotationDeg, setRotationDeg] = useState<RotationDeg>(0);
  const [workMode, setWorkMode] = useState<ScanWorkMode>('perspective_scan');
  const [showCompare, setShowCompare] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewResult, setPreviewResult] = useState<{ key: string; output: ScanImageOutput } | null>(null);
  const [applying, setApplying] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | undefined>(undefined);
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const initRunIdRef = useRef(0);
  const rotateRunIdRef = useRef(0);
  const previewRunIdRef = useRef(0);
  const rotatedBlobUrlRef = useRef<string | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const grabOffsetRef = useRef<[number, number]>([0, 0]);

  const revokeRotatedBlob = () => {
    if (rotatedBlobUrlRef.current && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(rotatedBlobUrlRef.current);
    }
    rotatedBlobUrlRef.current = null;
  };

  // 打开或切换文件时创建 ObjectURL 并自动识别四角
  useEffect(() => {
    if (!open || !file) {
      revokeRotatedBlob();
      setSourceUrl(null);
      setRotatedView(null);
      setRotating(false);
      setSourceB64(null);
      setPreviewResult(null);
      setShowCompare(false);
      setErrorMsg(undefined);
      setDetecting(false);
      setApplying(false);
      setPreviewLoading(false);
      activePointerIdRef.current = null;
      setDraggingIdx(null);
      return;
    }

    const runId = ++initRunIdRef.current;
    rotateRunIdRef.current += 1;
    const abortCtrl = new AbortController();
    const canBlob = typeof URL.createObjectURL === 'function';
    const nextUrl = canBlob ? URL.createObjectURL(file) : null;

    revokeRotatedBlob();
    setSourceUrl(nextUrl);
    setRotatedView(null);
    setRotating(false);
    setSourceB64(null);
    setCorners(FULL_PAGE_CORNERS);
    setRotationDeg(0);
    setConfident(null);
    setShowCompare(false);
    setPreviewResult(null);
    setErrorMsg(undefined);
    setDetecting(true);
    activePointerIdRef.current = null;
    setDraggingIdx(null);

    void (async () => {
      try {
        const b64 = await prepareImageForScan(file);
        if (initRunIdRef.current !== runId) return;
        setSourceB64(b64);
        const det = await api.detectCorners(b64, { signal: abortCtrl.signal });
        if (initRunIdRef.current !== runId) return;
        setCorners(det.corners);
        setConfident(det.confident);
        setWorkMode(det.confident ? 'perspective_scan' : 'shadow_clean');
      } catch (err) {
        if (initRunIdRef.current !== runId || abortCtrl.signal.aborted) return;
        setCorners(FULL_PAGE_CORNERS);
        setConfident(false);
        setWorkMode('shadow_clean');
        setErrorMsg((err as Error).message || '自动识边失败，可手动拖拽四角或直接去阴影白底');
      } finally {
        if (initRunIdRef.current === runId) {
          setDetecting(false);
        }
      }
    })();

    return () => {
      abortCtrl.abort();
      revokeRotatedBlob();
      if (nextUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(nextUrl);
      }
    };
  }, [open, file]);

  const quadValid = useMemo(() => isConvexQuad(corners), [corners]);
  const currentParamsKey = useMemo(
    () => buildParamsKey(workMode, corners, rotationDeg),
    [workMode, corners, rotationDeg],
  );

  // 开启「预览对比」时按当前参数拉取扫描效果
  useEffect(() => {
    if (!open || !showCompare || !sourceB64 || rotating) return;
    if (workMode === 'perspective_scan' && !quadValid) return;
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
  }, [
    open,
    showCompare,
    sourceB64,
    rotating,
    workMode,
    quadValid,
    corners,
    rotationDeg,
    currentParamsKey,
    previewResult,
  ]);

  const activeImageSrc =
    rotationDeg === 0 ? sourceUrl : rotatedView && rotatedView.deg === rotationDeg ? rotatedView.url : null;

  const toStageNorm = (clientX: number, clientY: number): [number, number] | null => {
    const el = stageRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return [
      ((clientX - rect.left) / rect.width) * 1000,
      ((clientY - rect.top) / rect.height) * 1000,
    ];
  };

  const updateCornerWithOffset = (idx: number, clientX: number, clientY: number) => {
    const pt = toStageNorm(clientX, clientY);
    if (!pt) return;
    const [ox, oy] = grabOffsetRef.current;
    const nx = clampCoord(pt[0] + ox);
    const ny = clampCoord(pt[1] + oy);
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
    }
  };

  const handleRotate90 = async () => {
    if (!sourceUrl || rotating || detecting || applying) return;
    const nextDeg = (((rotationDeg + 90) % 360) as RotationDeg);
    const runId = ++rotateRunIdRef.current;
    setErrorMsg(undefined);

    if (nextDeg === 0) {
      revokeRotatedBlob();
      setRotatedView(null);
      setRotationDeg(0);
      setCorners((prev) => rotateCornersClockwise90(prev));
      setPreviewResult(null);
      return;
    }

    setRotating(true);
    try {
      const blobUrl = await createRotatedPreviewBlobUrl(sourceUrl, nextDeg);
      if (rotateRunIdRef.current !== runId) {
        if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(blobUrl);
        return;
      }
      revokeRotatedBlob();
      rotatedBlobUrlRef.current = blobUrl;
      // 原子切换旋转后的图片 URL、角度与四角坐标
      setRotatedView({ deg: nextDeg, url: blobUrl });
      setRotationDeg(nextDeg);
      setCorners((prev) => rotateCornersClockwise90(prev));
      setPreviewResult(null);
    } catch (err) {
      if (rotateRunIdRef.current === runId) {
        setErrorMsg((err as Error).message || '旋转图片失败，请重试');
      }
    } finally {
      if (rotateRunIdRef.current === runId) {
        setRotating(false);
      }
    }
  };

  const handleResetFullPage = () => {
    setCorners(FULL_PAGE_CORNERS);
    setPreviewResult(null);
  };

  const handleApply = async () => {
    if (!file || applying || rotating) return;
    if (workMode === 'perspective_scan' && !quadValid) {
      setErrorMsg('四角选区存在交叉或面积过小，请调整四个圆点组成凸四边形');
      return;
    }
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
  const busy = detecting || applying || rotating;
  const invalidQuadNotice = workMode === 'perspective_scan' && !quadValid;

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
          {onRestoreOriginal && (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                onRestoreOriginal();
                onOpenChange(false);
              }}
              className={cn(
                'mr-auto max-sm:min-h-[40px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                SOLID_FOCUS_RING,
              )}
            >
              <Undo2 className="h-3.5 w-3.5" />
              还原原图
            </Button>
          )}
          <div className="flex items-center justify-end gap-2 max-sm:w-full">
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
              disabled={detecting || rotating || !file || invalidQuadNotice}
              onClick={() => void handleApply()}
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            >
              <Check className="h-3.5 w-3.5" />
              应用扫描件
            </Button>
          </div>
        </DialogActionBar>
      }
    >
      <div className="space-y-3" data-slot="scan-document-modal">
        {/* 顶部控制条：左侧 2 项模式 tablist，右侧独立「预览对比」开关与旋转/重置按钮 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] pb-2.5">
          <div
            role="tablist"
            aria-label="扫描处理模式"
            className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-0.5 max-sm:w-full"
          >
            <button
              type="button"
              role="tab"
              aria-selected={workMode === 'perspective_scan'}
              disabled={busy}
              onClick={() => {
                setWorkMode('perspective_scan');
                setShowCompare(false);
              }}
              className={cn(
                'inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-[3px] px-2.5 py-1.5 max-sm:min-h-[40px] text-xs font-medium transition-colors cursor-pointer disabled:opacity-50',
                SOLID_FOCUS_RING,
                workMode === 'perspective_scan'
                  ? 'bg-[var(--brand)] text-white'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
              )}
            >
              <Crop className="h-3.5 w-3.5 shrink-0" />
              切边拉平 + 白底
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={workMode === 'shadow_clean'}
              disabled={busy}
              onClick={() => {
                setWorkMode('shadow_clean');
                setShowCompare(false);
              }}
              className={cn(
                'inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-[3px] px-2.5 py-1.5 max-sm:min-h-[40px] text-xs font-medium transition-colors cursor-pointer disabled:opacity-50',
                SOLID_FOCUS_RING,
                workMode === 'shadow_clean'
                  ? 'bg-[var(--brand)] text-white'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
              )}
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              仅去阴影白底
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 max-sm:w-full max-sm:justify-between">
            <Button
              size="sm"
              variant={showCompare ? 'brand' : 'secondary'}
              aria-pressed={showCompare}
              disabled={busy || !sourceB64 || invalidQuadNotice}
              onClick={() => setShowCompare((prev) => !prev)}
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            >
              <Columns2 className="h-3.5 w-3.5" />
              {showCompare ? '返回调整' : '预览对比'}
            </Button>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy || !sourceUrl}
                onClick={() => void handleRotate90()}
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              >
                <RotateCw className="h-3.5 w-3.5" />
                旋转 90°
              </Button>
              {workMode === 'perspective_scan' && !showCompare && (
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
              )}
            </div>
          </div>
        </div>

        {/* 凸四边形实时校验提示 */}
        {invalidQuadNotice && (
          <div
            role="alert"
            className="flex items-center gap-1.5 rounded-[4px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2.5 py-1.5 text-xs text-[var(--verdict-wrong)]"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>四角连线发生交叉或面积过小，请拖动四个圆点组成凸四边形后再预览或应用。</span>
          </div>
        )}

        {/* 识别状态轻提示 */}
        {!detecting && !invalidQuadNotice && confident === false && !showCompare && (
          <p className="text-xs text-[var(--ink-secondary)]">
            未检测到明显桌面边界，已默认保留整页做白底净底；如需裁边拉平，可切至「切边拉平 + 白底」拖拽四角。
          </p>
        )}

        {/* 主画布区：四角拖拽 或 扫描前后同屏对比 */}
        {showCompare ? (
          <div
            data-slot="scan-compare-view"
            className="grid grid-cols-2 gap-2 sm:gap-3"
          >
            <div className="min-w-0 space-y-1.5">
              <div className="flex items-center justify-between gap-1 text-xs font-medium text-[var(--ink-secondary)]">
                <span className="truncate">
                  原图{rotationDeg ? `（${rotationDeg}°）` : ''}
                </span>
                <span className="hidden font-mono-data text-[11px] text-[var(--ink-muted)] sm:inline">
                  拍摄原件
                </span>
              </div>
              <div className="flex min-h-[180px] max-h-[44dvh] items-center justify-center overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-stage)] p-1.5 sm:min-h-[240px] sm:max-h-[52dvh] sm:p-2">
                {activeImageSrc ? (
                  <img
                    src={activeImageSrc}
                    alt="原始拍照卷预览"
                    className="max-h-[40dvh] w-auto max-w-full object-contain sm:max-h-[48dvh]"
                  />
                ) : (
                  <span className="text-xs text-white/70">暂无预览</span>
                )}
              </div>
            </div>

            <div className="min-w-0 space-y-1.5">
              <div className="flex items-center justify-between gap-1 text-xs font-medium text-[var(--ink-primary)]">
                <span className="truncate">扫描白底效果</span>
                <span className="hidden font-mono-data text-[11px] text-[var(--brand)] sm:inline">
                  {workMode === 'perspective_scan' ? '切边拉平 + 白底' : '仅去阴影白底'}
                </span>
              </div>
              <div className="flex min-h-[180px] max-h-[44dvh] items-center justify-center overflow-hidden rounded-[6px] border border-[var(--brand-border)] bg-[var(--bg-subtle)] p-1.5 sm:min-h-[240px] sm:max-h-[52dvh] sm:p-2">
                {previewLoading ? (
                  <div className="flex flex-col items-center gap-2 text-xs text-[var(--ink-secondary)]">
                    <Spinner className="h-5 w-5 text-[var(--brand)]" />
                    <span>正在生成扫描效果…</span>
                  </div>
                ) : previewResult ? (
                  <img
                    src={`data:image/jpeg;base64,${previewResult.output.data}`}
                    alt="扫描白底效果预览"
                    className="max-h-[40dvh] w-auto max-w-full object-contain shadow-xs sm:max-h-[48dvh]"
                  />
                ) : (
                  <span className="text-xs text-[var(--ink-muted)]">等待生成扫描预览</span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="relative flex min-h-[280px] items-center justify-center overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-stage)] p-6">
            {(detecting || rotating) && (
              <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-[var(--bg-stage)]/75 text-xs text-white">
                <Spinner className="h-5 w-5 text-white" />
                <span>{rotating ? '正在旋转预览图像…' : '正在识别纸张四角边界…'}</span>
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
                  className="block max-h-[50dvh] w-auto max-w-full object-contain"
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
                        stroke={quadValid ? 'var(--ink-primary)' : 'var(--verdict-wrong)'}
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
                          if (busy) return;
                          if (e.pointerType === 'mouse' && e.button !== 0) return;
                          if (activePointerIdRef.current !== null) return;
                          const pt = toStageNorm(e.clientX, e.clientY);
                          if (!pt) return;
                          const pid = e.pointerId ?? 0;
                          e.preventDefault();
                          activePointerIdRef.current = pid;
                          // 记录抓取偏移，避免偏心按下瞬间手柄跳偏
                          grabOffsetRef.current = [corners[idx][0] - pt[0], corners[idx][1] - pt[1]];
                          e.currentTarget.setPointerCapture?.(pid);
                          setDraggingIdx(idx);
                        }}
                        onPointerMove={(e) => {
                          const pid = e.pointerId ?? 0;
                          if (draggingIdx !== idx || activePointerIdRef.current !== pid) return;
                          e.preventDefault();
                          updateCornerWithOffset(idx, e.clientX, e.clientY);
                        }}
                        onPointerUp={(e) => {
                          const pid = e.pointerId ?? 0;
                          if (activePointerIdRef.current === pid) {
                            activePointerIdRef.current = null;
                            setDraggingIdx(null);
                            e.currentTarget.releasePointerCapture?.(pid);
                          }
                        }}
                        onPointerCancel={(e) => {
                          const pid = e.pointerId ?? 0;
                          if (activePointerIdRef.current === pid) {
                            activePointerIdRef.current = null;
                            setDraggingIdx(null);
                          }
                        }}
                        onKeyDown={(e) => handleCornerKeyDown(idx, e)}
                        style={{
                          left: `${cx / 10}%`,
                          top: `${cy / 10}%`,
                        }}
                        className={cn(
                          'absolute z-10 flex h-[44px] w-[44px] -translate-x-1/2 -translate-y-1/2 touch-none items-center justify-center rounded-full bg-transparent cursor-grab active:cursor-grabbing',
                          DUAL_CONTRAST_FOCUS_RING,
                        )}
                      >
                        <span
                          className={cn(
                            'flex h-5 w-5 items-center justify-center rounded-full border-2 bg-white shadow-sm transition-transform',
                            quadValid ? 'border-[var(--ink-primary)]' : 'border-[var(--verdict-wrong)]',
                            draggingIdx === idx && 'scale-125 ring-2 ring-white',
                          )}
                        >
                          <span
                            className={cn(
                              'h-1.5 w-1.5 rounded-full',
                              quadValid ? 'bg-[var(--ink-primary)]' : 'bg-[var(--verdict-wrong)]',
                            )}
                          />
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
