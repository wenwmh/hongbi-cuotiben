import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Check, ChevronLeft, ChevronRight, Crop, RotateCcw, SquareDashed } from 'lucide-react';
import type { FigureBbox, PaperQuestion } from '@hongbi/schema';
import { api } from '@/lib/api';
import { StaleSessionError } from '@/lib/sessionChanges';
import { Switch } from '@/components/ui/controls';
import { Button, DialogActionBar, ModalDialog } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

const SOLID_FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)]';

const DUAL_CONTRAST_FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)] focus-visible:ring-offset-2 focus-visible:ring-offset-white';

const MIN_BOX_SPAN = 14;
const DRAW_THRESHOLD_PX = 4;
const DEFAULT_KEYBOARD_BBOX: FigureBbox = [200, 200, 800, 800];

type ResizeHandle = 'nw' | 'ne' | 'se' | 'sw' | 'n' | 'e' | 's' | 'w';

type DragKind =
  | { type: 'draw_pending'; startClientX: number; startClientY: number; startX: number; startY: number }
  | { type: 'draw'; startX: number; startY: number }
  | { type: 'move'; startX: number; startY: number; orig: FigureBbox }
  | { type: 'handle'; handle: ResizeHandle; orig: FigureBbox };

export interface FigureRecropModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  paperId?: string;
  questionId?: string;
  questionNo: string;
  pageCount: number;
  initialPage?: number;
  initialBbox?: FigureBbox | null;
  title?: string;
  description?: string;
  saveLabel?: string;
  selectionSubjectLabel?: string;
  showCleanBackground?: boolean;
  modeSelector?: ReactNode | ((state: { saving: boolean }) => ReactNode);
  customPageUrl?: (pageNum: number) => string;
  customSave?: (payload: { page: number; bbox: FigureBbox; cleanBackground: boolean }) => Promise<void>;
  onSaved?: (updated: PaperQuestion) => void;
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
 * - 支持鼠标、触屏（4px 防误触阈值 + 单指针锁定 + 显式 44×44px 触控手柄）及全键盘（「默认选框」+ 方向键微调 8 手柄与选框平移）；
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
  initialBbox = null,
  title,
  description,
  saveLabel,
  selectionSubjectLabel = '配图',
  showCleanBackground = true,
  modeSelector,
  customPageUrl,
  customSave,
  onSaved,
}: FigureRecropModalProps) {
  const safeMaxPage = Math.max(1, pageCount);
  const [activePage, setActivePage] = useState(() =>
    Math.max(1, Math.min(safeMaxPage, initialPage)),
  );
  const [bbox, setBbox] = useState<FigureBbox | null>(initialBbox);
  const [cleanBackground, setCleanBackground] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | undefined>(undefined);
  const [imgFailed, setImgFailed] = useState(false);
  const [dragging, setDragging] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const recropBoxRef = useRef<HTMLDivElement>(null);
  const defaultBoxBtnRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<DragKind | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setActivePage(Math.max(1, Math.min(Math.max(1, pageCount), initialPage)));
    setBbox(initialBbox ?? null);
    setCleanBackground(true);
    setErrorMsg(undefined);
    setImgFailed(false);
    setDragging(false);
    dragRef.current = null;
    activePointerIdRef.current = null;
  }, [open, initialPage, initialBbox, pageCount, questionId]);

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

    if (drag.type === 'draw_pending') {
      const dist = Math.hypot(clientX - drag.startClientX, clientY - drag.startClientY);
      if (dist < DRAW_THRESHOLD_PX) return;
      dragRef.current = { type: 'draw', startX: drag.startX, startY: drag.startY };
      setDragging(true);
      setBbox(normalizeBox(drag.startX, drag.startY, px, py));
      return;
    }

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
    activePointerIdRef.current = null;
    setDragging(false);
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (saving || imgFailed) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activePointerIdRef.current !== null) return;
    const pt = toStageCoords(e.clientX, e.clientY);
    if (!pt) return;
    const pid = e.pointerId ?? 0;
    e.preventDefault();
    activePointerIdRef.current = pid;
    e.currentTarget.setPointerCapture?.(pid);
    // 超过 4px 拖动阈值才覆盖旧选框，防止框外误点丢失已拉好的框
    dragRef.current = {
      type: 'draw_pending',
      startClientX: e.clientX,
      startClientY: e.clientY,
      startX: pt[0],
      startY: pt[1],
    };
    setErrorMsg(undefined);
  };

  const handleMovePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (saving || !isValidBox(bbox)) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activePointerIdRef.current !== null) return;
    const pt = toStageCoords(e.clientX, e.clientY);
    if (!pt) return;
    const pid = e.pointerId ?? 0;
    e.stopPropagation();
    e.preventDefault();
    activePointerIdRef.current = pid;
    stageRef.current?.setPointerCapture?.(pid);
    dragRef.current = { type: 'move', startX: pt[0], startY: pt[1], orig: [...bbox] as FigureBbox };
    setDragging(true);
  };

  const startHandleDrag = (
    handle: ResizeHandle,
    e: React.PointerEvent<HTMLButtonElement>,
  ) => {
    if (saving || !isValidBox(bbox)) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activePointerIdRef.current !== null) return;
    const pid = e.pointerId ?? 0;
    e.stopPropagation();
    e.preventDefault();
    activePointerIdRef.current = pid;
    stageRef.current?.setPointerCapture?.(pid);
    dragRef.current = { type: 'handle', handle, orig: [...bbox] as FigureBbox };
    setDragging(true);
  };

  const handleHandleKeyDown = (handle: ResizeHandle, e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (saving) return;
    const step = e.shiftKey ? 30 : 10;
    let dx = 0;
    let dy = 0;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    else return;
    e.preventDefault();
    setBbox((prev) => {
      if (!isValidBox(prev)) return prev;
      let [x1, y1, x2, y2] = prev;
      if (handle.includes('w') && dx !== 0) x1 = Math.min(x2 - MIN_BOX_SPAN, Math.max(0, x1 + dx));
      if (handle.includes('e') && dx !== 0) x2 = Math.max(x1 + MIN_BOX_SPAN, Math.min(1000, x2 + dx));
      if (handle.includes('n') && dy !== 0) y1 = Math.min(y2 - MIN_BOX_SPAN, Math.max(0, y1 + dy));
      if (handle.includes('s') && dy !== 0) y2 = Math.max(y1 + MIN_BOX_SPAN, Math.min(1000, y2 + dy));
      return [clamp1000(x1), clamp1000(y1), clamp1000(x2), clamp1000(y2)];
    });
  };

  const handleBoxKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (saving) return;
    const step = e.shiftKey ? 30 : 10;
    let dx = 0;
    let dy = 0;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    else return;
    e.preventDefault();
    setBbox((prev) => {
      if (!isValidBox(prev)) return prev;
      const [ox1, oy1, ox2, oy2] = prev;
      const w = ox2 - ox1;
      const h = oy2 - oy1;
      const nx1 = clamp1000(Math.max(0, Math.min(1000 - w, ox1 + dx)));
      const ny1 = clamp1000(Math.max(0, Math.min(1000 - h, oy1 + dy)));
      return [nx1, ny1, clamp1000(nx1 + w), clamp1000(ny1 + h)];
    });
  };

  const handleSave = async () => {
    if (!isValidBox(bbox) || saving) return;
    setSaving(true);
    setErrorMsg(undefined);
    try {
      if (customSave) {
        await customSave({ page: activePage, bbox, cleanBackground });
      } else if (paperId && questionId) {
        const updated = await api.recropPaperQuestionFigure(paperId, questionId, {
          page: activePage,
          bbox,
          cleanBackground,
        });
        onSaved?.(updated);
      }
      if (mountedRef.current) {
        onOpenChange(false);
      }
    } catch (err) {
      if (err instanceof StaleSessionError || !mountedRef.current) return;
      setErrorMsg((err as Error).message || '重裁区域失败，请重试');
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const pageUrl = customPageUrl
    ? customPageUrl(activePage)
    : paperId
      ? api.paperPageUrl(paperId, activePage, 'full')
      : '';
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
      title={title ?? `从原卷框选配图 · 第 ${questionNo} 题`}
      description={
        description ??
        '在原卷页面直接按下拖拽拉出矩形选框，或点「默认选框」配合方向键精准微调，所见即所得裁剪。'
      }
      widthClass="max-w-4xl"
      footer={
        <DialogActionBar error={errorMsg}>
          {showCleanBackground && (
            <label
              htmlFor="figure-recrop-clean-bg"
              className="mr-auto inline-flex min-h-[40px] cursor-pointer items-center gap-2.5 text-xs font-medium text-[var(--ink-primary)]"
            >
              <Switch
                id="figure-recrop-clean-bg"
                checked={cleanBackground}
                onCheckedChange={setCleanBackground}
                disabled={saving}
              />
              <span>自动去阴影白底增强</span>
            </label>
          )}
          <div className="flex items-center justify-end gap-2 max-sm:w-full">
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
              {saveLabel ?? '保存为本题配图'}
            </Button>
          </div>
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

          <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-secondary)]">
            {validSelection ? (
              <>
                <span className="inline-flex items-center gap-1 font-medium text-[var(--brand)]">
                  <Crop className="h-3.5 w-3.5" />
                  已框选{selectionSubjectLabel}区域（支持拖拽或方向键微调）
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => {
                    setBbox(null);
                    window.requestAnimationFrame(() => defaultBoxBtnRef.current?.focus());
                  }}
                  className={cn('h-7 max-sm:min-h-[40px] px-2 text-xs', SOLID_FOCUS_RING)}
                >
                  <RotateCcw className="h-3 w-3" />
                  重选
                </Button>
              </>
            ) : (
              <>
                <span className="text-[var(--ink-muted)]">在下方原卷上按下拖拽框选{selectionSubjectLabel}</span>
                <Button
                  ref={defaultBoxBtnRef}
                  size="sm"
                  variant="secondary"
                  disabled={saving || imgFailed}
                  onClick={() => {
                    setErrorMsg(undefined);
                    setBbox([...DEFAULT_KEYBOARD_BBOX]);
                    window.requestAnimationFrame(() => recropBoxRef.current?.focus());
                  }}
                  className={cn('h-7 max-sm:min-h-[40px] px-2.5 text-xs', SOLID_FOCUS_RING)}
                >
                  <SquareDashed className="h-3.5 w-3.5" />
                  默认选框
                </Button>
              </>
            )}
          </div>
        </div>

        {/* 可选保存模式切换条（如多区域仅替换当前 vs 整组替换） */}
        {typeof modeSelector === 'function' ? modeSelector({ saving }) : modeSelector}

        {/* 原卷大图 + 拖框选区覆盖层（p-6 防止边界 44px 手柄被外框裁切） */}
        <div className="flex min-h-[300px] items-center justify-center overflow-auto rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-stage)] p-6">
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
                const pid = e.pointerId ?? 0;
                if (!dragRef.current || activePointerIdRef.current !== pid) return;
                e.preventDefault();
                applyDragPointer(e.clientX, e.clientY);
              }}
              onPointerUp={(e) => {
                const pid = e.pointerId ?? 0;
                if (!dragRef.current || activePointerIdRef.current !== pid) return;
                applyDragPointer(e.clientX, e.clientY);
                e.currentTarget.releasePointerCapture?.(pid);
                endDrag();
              }}
              onPointerCancel={(e) => {
                const pid = e.pointerId ?? 0;
                if (activePointerIdRef.current === pid) endDrag();
              }}
              className="relative inline-block max-w-full cursor-crosshair select-none touch-none"
            >
              <img
                src={pageUrl}
                alt={`试卷第 ${activePage} 页原卷`}
                draggable={false}
                onError={() => setImgFailed(true)}
                className="block max-h-[54dvh] w-auto max-w-full object-contain"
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
                      stroke="var(--ink-primary)"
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

                  {/* 内部平移热区（支持键盘聚焦 + 方向键整框平移） */}
                  <div
                    ref={recropBoxRef}
                    role="region"
                    tabIndex={0}
                    aria-label="选区位置微调，按方向键平移"
                    data-slot="figure-recrop-box"
                    onPointerDown={handleMovePointerDown}
                    onKeyDown={handleBoxKeyDown}
                    style={{
                      left: `${bbox[0] / 10}%`,
                      top: `${bbox[1] / 10}%`,
                      width: `${(bbox[2] - bbox[0]) / 10}%`,
                      height: `${(bbox[3] - bbox[1]) / 10}%`,
                    }}
                    className={cn('absolute cursor-move touch-none', DUAL_CONTRAST_FOCUS_RING)}
                  />

                  {/* 4 个角微调手柄（显式 44×44px 触控命中区 + 键盘方向键微调） */}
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
                      onKeyDown={(e) => handleHandleKeyDown(handle, e)}
                      style={{ left: `${hx / 10}%`, top: `${hy / 10}%` }}
                      className={cn(
                        'absolute z-10 flex h-[44px] w-[44px] -translate-x-1/2 -translate-y-1/2 touch-none items-center justify-center rounded-full bg-transparent',
                        DUAL_CONTRAST_FOCUS_RING,
                        cursorCls,
                      )}
                    >
                      <span className="h-3.5 w-3.5 rounded-full border-2 border-[var(--ink-primary)] bg-white shadow-sm" />
                    </button>
                  ))}

                  {/* 4 条边中点微调手柄（显式 44×44px 触控命中区 + 键盘方向键微调） */}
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
                      onKeyDown={(e) => handleHandleKeyDown(handle, e)}
                      style={{ left: `${hx / 10}%`, top: `${hy / 10}%` }}
                      className={cn(
                        'absolute z-10 flex h-[44px] w-[44px] -translate-x-1/2 -translate-y-1/2 touch-none items-center justify-center rounded-full bg-transparent',
                        DUAL_CONTRAST_FOCUS_RING,
                        cursorCls,
                      )}
                    >
                      <span
                        className={cn(
                          'rounded-[2px] border border-[var(--ink-primary)] bg-white shadow-xs',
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
