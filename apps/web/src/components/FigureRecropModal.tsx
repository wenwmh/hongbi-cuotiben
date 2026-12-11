import { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Crop, RotateCcw } from 'lucide-react';
import type { FigureBbox, PaperQuestion } from '@hongbi/schema';
import { api } from '@/lib/api';
import { Switch } from '@/components/ui/controls';
import { Button, DialogActionBar, ModalDialog } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

const SOLID_FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)]';

const MIN_BOX_SPAN = 14;

type DragKind =
  | { type: 'draw'; startX: number; startY: number }
  | { type: 'move'; startX: number; startY: number; orig: FigureBbox }
  | { type: 'handle'; handle: 'nw' | 'ne' | 'se' | 'sw' | 'n' | 'e' | 's' | 'w'; orig: FigureBbox };

export interface FigureRecropModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  paperId: string;
  questionId: string;
  questionNo: string;
  pageCount: number;
  initialPage?: number;
  onSaved: (updated: PaperQuestion) => void;
}

function clamp1000(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.round(Math.max(0, Math.min(1000, v)) * 10) / 10;
}

function normalizeBox(ax: number, ay: number, bx: number, by: number): FigureBbox {
  const x1 = clamp1000(Math.min(ax, bx));
  const y1 = clamp1000(Math.min(ay, by));
  const x2 = clamp1000(Math.max(ax, bx));
  const y2 = clamp1000(Math.max(ay, by));
  return [x1, y1, x2, y2];
}

function isValidBox(box: FigureBbox | null): box is FigureBbox {
  return Boolean(box && box[2] - box[0] > 10 && box[3] - box[1] > 10);
}

/**
 * 校对页 1 秒原卷拖框重裁配图弹窗：
 * - 清晰展示高清原卷大图并支持页码切换；
 * - 支持鼠标与触屏按下直接拖拽框选 0..1000 归一化选区，以及四角/四边微调与整框平移，带选区外暗罩；
 * - 底部提供「自动去阴影白底增强」开关（默认开启）与「保存为本题配图」主按钮。
 */
export function FigureRecropModal({
  open,
  onOpenChange,
  paperId,
  questionId,
  questionNo,
  pageCount,
  initialPage = 1,
  onSaved,
}: FigureRecropModalProps) {
  const safeMaxPage = Math.max(1, pageCount);
  const [activePage, setActivePage] = useState(() =>
    Math.max(1, Math.min(safeMaxPage, initialPage)),
  );
  const [bbox, setBbox] = useState<FigureBbox | null>(null);
  const [cleanBackground, setCleanBackground] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | undefined>(undefined);
  const [imgFailed, setImgFailed] = useState(false);
  const [dragging, setDragging] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragKind | null>(null);

  useEffect(() => {
    if (!open) return;
    setActivePage(Math.max(1, Math.min(Math.max(1, pageCount), initialPage)));
    setBbox(null);
    setCleanBackground(true);
    setErrorMsg(undefined);
    setImgFailed(false);
    setDragging(false);
    dragRef.current = null;
  }, [open, initialPage, pageCount, questionId]);

  const toStageCoords = (clientX: number, clientY: number): [number, number] | null => {
    const el = stageRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return [
      clamp1000(((clientX - rect.left) / rect.width) * 1000),
      clamp1000(((clientY - rect.top) / rect.height) * 1000),
    ];
  };

  const applyDragPointer = (clientX: number, clientY: number) => {
    const drag = dragRef.current;
    if (!drag) return;
    const pt = toStageCoords(clientX, clientY);
    if (!pt) return;
    const [px, py] = pt;

    if (drag.type === 'draw') {
      setBbox(normalizeBox(drag.startX, drag.startY, px, py));
      return;
    }

    if (drag.type === 'move') {
      const [ox1, oy1, ox2, oy2] = drag.orig;
      const w = ox2 - ox1;
      const h = oy2 - oy1;
      const dx = px - drag.startX;
      const dy = py - drag.startY;
      const nx1 = clamp1000(Math.max(0, Math.min(1000 - w, ox1 + dx)));
      const ny1 = clamp1000(Math.max(0, Math.min(1000 - h, oy1 + dy)));
      setBbox([nx1, ny1, clamp1000(nx1 + w), clamp1000(ny1 + h)]);
      return;
    }

    const [ox1, oy1, ox2, oy2] = drag.orig;
    let x1 = ox1;
    let y1 = oy1;
    let x2 = ox2;
    let y2 = oy2;
    const h = drag.handle;
    if (h.includes('w')) x1 = Math.min(ox2 - MIN_BOX_SPAN, Math.max(0, px));
    if (h.includes('e')) x2 = Math.max(ox1 + MIN_BOX_SPAN, Math.min(1000, px));
    if (h.includes('n')) y1 = Math.min(oy2 - MIN_BOX_SPAN, Math.max(0, py));
    if (h.includes('s')) y2 = Math.max(oy1 + MIN_BOX_SPAN, Math.min(1000, py));
    setBbox([clamp1000(x1), clamp1000(y1), clamp1000(x2), clamp1000(y2)]);
  };

  const endDrag = () => {
    dragRef.current = null;
    setDragging(false);
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (saving || imgFailed) return;
    const pt = toStageCoords(e.clientX, e.clientY);
    if (!pt) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    dragRef.current = { type: 'draw', startX: pt[0], startY: pt[1] };
    setDragging(true);
    setErrorMsg(undefined);
    setBbox([pt[0], pt[1], pt[0], pt[1]]);
  };

  const handleMovePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (saving || !isValidBox(bbox)) return;
    const pt = toStageCoords(e.clientX, e.clientY);
    if (!pt) return;
    e.stopPropagation();
    e.preventDefault();
    stageRef.current?.setPointerCapture?.(e.pointerId);
    dragRef.current = { type: 'move', startX: pt[0], startY: pt[1], orig: [...bbox] as FigureBbox };
    setDragging(true);
  };

  const startHandleDrag = (
    handle: 'nw' | 'ne' | 'se' | 'sw' | 'n' | 'e' | 's' | 'w',
    e: React.PointerEvent<HTMLButtonElement>,
  ) => {
    if (saving || !isValidBox(bbox)) return;
    e.stopPropagation();
    e.preventDefault();
    stageRef.current?.setPointerCapture?.(e.pointerId);
    dragRef.current = { type: 'handle', handle, orig: [...bbox] as FigureBbox };
    setDragging(true);
  };

  const handleSave = async () => {
    if (!isValidBox(bbox) || saving) return;
    setSaving(true);
    setErrorMsg(undefined);
    try {
      const updated = await api.recropPaperQuestionFigure(paperId, questionId, {
        page: activePage,
        bbox,
        cleanBackground,
      });
      onSaved(updated);
      onOpenChange(false);
    } catch (err) {
      setErrorMsg((err as Error).message || '重裁配图失败，请重试');
    } finally {
      setSaving(false);
    }
  };

  const pageUrl = api.paperPageUrl(paperId, activePage, 'full');
  const validSelection = isValidBox(bbox);
  const outerMaskPath = validSelection
    ? `M 0 0 H 1000 V 1000 H 0 Z M ${bbox[0]} ${bbox[1]} H ${bbox[2]} V ${bbox[3]} H ${bbox[0]} Z`
    : '';

  return (
    <ModalDialog
      open={open}
      preventClose={saving}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && saving) return;
        onOpenChange(nextOpen);
      }}
      title={`从原卷框选配图 · 第 ${questionNo} 题`}
      description="在原卷页面直接按下拖拽拉出矩形选框，拖动四角或四边即可精准微调，确保完整包含几何字母标注。"
      widthClass="max-w-4xl"
      footer={
        <DialogActionBar error={errorMsg}>
          <div className="mr-auto flex items-center gap-2.5">
            <Switch
              id="figure-recrop-clean-bg"
              checked={cleanBackground}
              onCheckedChange={setCleanBackground}
              disabled={saving}
            />
            <label
              htmlFor="figure-recrop-clean-bg"
              className="cursor-pointer text-xs font-medium text-[var(--ink-primary)]"
            >
              自动去阴影白底增强
            </label>
          </div>
          <Button
            variant="secondary"
            disabled={saving}
            onClick={() => onOpenChange(false)}
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
          >
            取消
          </Button>
          <Button
            variant="brand"
            loading={saving}
            disabled={!validSelection}
            onClick={() => void handleSave()}
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
          >
            <Check className="h-3.5 w-3.5" />
            保存为本题配图
          </Button>
        </DialogActionBar>
      }
    >
      <div className="space-y-3" data-slot="figure-recrop-modal">
        {/* 页码导航与选区提示栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] pb-2.5">
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              aria-label="上一页"
              disabled={saving || activePage <= 1}
              onClick={() => {
                setActivePage((p) => Math.max(1, p - 1));
                setBbox(null);
                setImgFailed(false);
              }}
              className={cn('max-sm:min-h-[40px] max-sm:min-w-[40px]', SOLID_FOCUS_RING)}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </Button>
            <span className="px-2 font-mono-data text-xs font-medium text-[var(--ink-primary)]">
              第 {activePage} / {safeMaxPage} 页
            </span>
            <Button
              size="sm"
              variant="secondary"
              aria-label="下一页"
              disabled={saving || activePage >= safeMaxPage}
              onClick={() => {
                setActivePage((p) => Math.min(safeMaxPage, p + 1));
                setBbox(null);
                setImgFailed(false);
              }}
              className={cn('max-sm:min-h-[40px] max-sm:min-w-[40px]', SOLID_FOCUS_RING)}
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>

          <div className="flex items-center gap-2 text-xs text-[var(--ink-secondary)]">
            {validSelection ? (
              <>
                <span className="inline-flex items-center gap-1 text-[var(--brand)] font-medium">
                  <Crop className="h-3.5 w-3.5" />
                  已框选配图区域（可拖边角微调）
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => setBbox(null)}
                  className={cn('h-7 max-sm:min-h-[40px] px-2 text-xs', SOLID_FOCUS_RING)}
                >
                  <RotateCcw className="h-3 w-3" />
                  重选
                </Button>
              </>
            ) : (
              <span className="text-[var(--ink-muted)]">在下方原卷上按下拖拽框选配图</span>
            )}
          </div>
        </div>

        {/* 原卷大图 + 拖框选区覆盖层 */}
        <div className="flex min-h-[300px] items-center justify-center overflow-auto rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-stage)] p-3 sm:p-4">
          {imgFailed ? (
            <div className="flex flex-col items-center gap-2 py-12 text-center text-xs text-white/80">
              <p>原卷第 {activePage} 页加载失败</p>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setImgFailed(false)}
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              >
                重新加载
              </Button>
            </div>
          ) : (
            <div
              ref={stageRef}
              data-slot="figure-recrop-stage"
              onPointerDown={handleStagePointerDown}
              onPointerMove={(e) => {
                if (!dragRef.current) return;
                e.preventDefault();
                applyDragPointer(e.clientX, e.clientY);
              }}
              onPointerUp={(e) => {
                if (!dragRef.current) return;
                applyDragPointer(e.clientX, e.clientY);
                e.currentTarget.releasePointerCapture?.(e.pointerId);
                endDrag();
              }}
              onPointerCancel={endDrag}
              className="relative inline-block max-w-full cursor-crosshair select-none touch-none"
            >
              <img
                src={pageUrl}
                alt={`试卷第 ${activePage} 页原卷`}
                draggable={false}
                onError={() => setImgFailed(true)}
                className="block max-h-[58dvh] w-auto max-w-full object-contain"
              />

              {validSelection && (
                <>
                  <svg
                    viewBox="0 0 1000 1000"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 h-full w-full"
                  >
                    <path d={outerMaskPath} fill="rgba(17, 22, 31, 0.52)" fillRule="evenodd" />
                    <rect
                      x={bbox[0]}
                      y={bbox[1]}
                      width={bbox[2] - bbox[0]}
                      height={bbox[3] - bbox[1]}
                      fill="none"
                      stroke="#FFFFFF"
                      strokeWidth={5}
                      vectorEffect="non-scaling-stroke"
                    />
                    <rect
                      x={bbox[0]}
                      y={bbox[1]}
                      width={bbox[2] - bbox[0]}
                      height={bbox[3] - bbox[1]}
                      fill="none"
                      stroke="#16324F"
                      strokeWidth={2.5}
                      vectorEffect="non-scaling-stroke"
                    />
                    {dragging && (
                      <>
                        <line
                          x1={bbox[0] + (bbox[2] - bbox[0]) / 3}
                          y1={bbox[1]}
                          x2={bbox[0] + (bbox[2] - bbox[0]) / 3}
                          y2={bbox[3]}
                          stroke="rgba(255,255,255,0.65)"
                          strokeWidth={1}
                          vectorEffect="non-scaling-stroke"
                        />
                        <line
                          x1={bbox[0] + ((bbox[2] - bbox[0]) * 2) / 3}
                          y1={bbox[1]}
                          x2={bbox[0] + ((bbox[2] - bbox[0]) * 2) / 3}
                          y2={bbox[3]}
                          stroke="rgba(255,255,255,0.65)"
                          strokeWidth={1}
                          vectorEffect="non-scaling-stroke"
                        />
                        <line
                          x1={bbox[0]}
                          y1={bbox[1] + (bbox[3] - bbox[1]) / 3}
                          x2={bbox[2]}
                          y2={bbox[1] + (bbox[3] - bbox[1]) / 3}
                          stroke="rgba(255,255,255,0.65)"
                          strokeWidth={1}
                          vectorEffect="non-scaling-stroke"
                        />
                        <line
                          x1={bbox[0]}
                          y1={bbox[1] + ((bbox[3] - bbox[1]) * 2) / 3}
                          x2={bbox[2]}
                          y2={bbox[1] + ((bbox[3] - bbox[1]) * 2) / 3}
                          stroke="rgba(255,255,255,0.65)"
                          strokeWidth={1}
                          vectorEffect="non-scaling-stroke"
                        />
                      </>
                    )}
                  </svg>

                  {/* 内部平移热区 */}
                  <div
                    role="presentation"
                    data-slot="figure-recrop-box"
                    onPointerDown={handleMovePointerDown}
                    style={{
                      left: `${bbox[0] / 10}%`,
                      top: `${bbox[1] / 10}%`,
                      width: `${(bbox[2] - bbox[0]) / 10}%`,
                      height: `${(bbox[3] - bbox[1]) / 10}%`,
                    }}
                    className="absolute cursor-move touch-none"
                  />

                  {/* 4 个角微调手柄（>= 44×44px 移动端命中区） */}
                  {(
                    [
                      ['nw', bbox[0], bbox[1], '调整左上角', 'cursor-nwse-resize'],
                      ['ne', bbox[2], bbox[1], '调整右上角', 'cursor-nesw-resize'],
                      ['se', bbox[2], bbox[3], '调整右下角', 'cursor-nwse-resize'],
                      ['sw', bbox[0], bbox[3], '调整左下角', 'cursor-nesw-resize'],
                    ] as const
                  ).map(([handle, hx, hy, label, cursorCls]) => (
                    <button
                      key={handle}
                      type="button"
                      aria-label={label}
                      onPointerDown={(e) => startHandleDrag(handle, e)}
                      style={{ left: `${hx / 10}%`, top: `${hy / 10}%` }}
                      className={cn(
                        'absolute z-10 flex h-11 w-11 -translate-x-1/2 -translate-y-1/2 touch-none items-center justify-center rounded-full bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white',
                        cursorCls,
                      )}
                    >
                      <span className="h-3.5 w-3.5 rounded-full border-2 border-[#16324F] bg-white shadow-sm" />
                    </button>
                  ))}

                  {/* 4 条边中点微调手柄 */}
                  {(
                    [
                      ['n', (bbox[0] + bbox[2]) / 2, bbox[1], '调整上边缘', 'cursor-ns-resize', 'h-2 w-6'],
                      ['s', (bbox[0] + bbox[2]) / 2, bbox[3], '调整下边缘', 'cursor-ns-resize', 'h-2 w-6'],
                      ['w', bbox[0], (bbox[1] + bbox[3]) / 2, '调整左边缘', 'cursor-ew-resize', 'h-6 w-2'],
                      ['e', bbox[2], (bbox[1] + bbox[3]) / 2, '调整右边缘', 'cursor-ew-resize', 'h-6 w-2'],
                    ] as const
                  ).map(([handle, hx, hy, label, cursorCls, pillCls]) => (
                    <button
                      key={handle}
                      type="button"
                      aria-label={label}
                      onPointerDown={(e) => startHandleDrag(handle, e)}
                      style={{ left: `${hx / 10}%`, top: `${hy / 10}%` }}
                      className={cn(
                        'absolute z-10 flex h-9 w-9 -translate-x-1/2 -translate-y-1/2 touch-none items-center justify-center bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white',
                        cursorCls,
                      )}
                    >
                      <span
                        className={cn(
                          'rounded-[2px] border border-[#16324F] bg-white shadow-xs',
                          pillCls,
                        )}
                      />
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
