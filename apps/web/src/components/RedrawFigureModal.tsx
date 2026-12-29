import { getSessionEpoch } from '@/lib/sessionChanges';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Sparkles } from 'lucide-react';
import type { FigureKind } from '@hongbi/schema';
import type { RedrawFigureInput, RedrawFigureKind } from '@/lib/api';
import { CollapseMotion } from './ui/motion';
import { Button, DialogActionBar, Field, ModalDialog, Spinner, Textarea } from './ui/primitives';
import { cn } from './ui/utils';

const REDRAW_STAGES = [
  { key: 'analyze', label: '识别原图结构', detail: '正在识别原图几何结构、坐标关系与题干条件…' },
  { key: 'compile', label: '编译矢量图', detail: '正在合成并校验出版级 SVG / TikZ 矢量配图…' },
] as const;

const REDRAW_KIND_OPTIONS: Array<{
  value: RedrawFigureKind;
  label: string;
  hint: string;
}> = [
  { value: 'geometry', label: '几何图形', hint: '平面/立体几何、辅助线、角度与字母标注' },
  { value: 'function_plot', label: '函数图像', hint: '坐标系、抛物线、一次/反比例/三角函数' },
  { value: 'chart', label: '统计图表', hint: '条形图、折线图、扇形图、频数直方图' },
  { value: 'circuit', label: '物理电路图', hint: '电源、开关、电阻、电流/电压表电路' },
];

function inferInitialRedrawKind(kind?: FigureKind | null): RedrawFigureKind {
  if (
    kind === 'geometry' ||
    kind === 'function_plot' ||
    kind === 'chart' ||
    kind === 'circuit'
  ) {
    return kind;
  }
  return 'geometry';
}

export interface RedrawTask<T> {
  id: string;
  epoch: number;
  controller: AbortController;
  promise: Promise<T>;
}

export interface RedrawFigureModalProps<T> {
  onBackgroundStart?: (task: RedrawTask<T>) => void;
  targetId: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  initialFigureKind?: FigureKind | null;
  onSubmit: (id: string, input: RedrawFigureInput, signal: AbortSignal) => Promise<T>;
  onSuccess: (result: T) => void;
  returnFocus?: () => HTMLElement | null;
}

export function RedrawFigureModal<T>({
  targetId,
  open,
  onOpenChange,
  title = 'AI 矢量重绘配图',
  initialFigureKind,
  onSubmit,
  onSuccess,
  onBackgroundStart,
  returnFocus,
}: RedrawFigureModalProps<T>) {
  const stopButton = useRef<HTMLButtonElement>(null);
  const instructionsRef = useRef<HTMLTextAreaElement>(null);
  const focusInstructionsPending = useRef(false);
  const activeRequest = useRef<RedrawTask<T> | null>(null);
  const [pending, setPending] = useState(false);
  const [stageIndex, setStageIndex] = useState<0 | 1>(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [abortedInPlace, setAbortedInPlace] = useState(false);
  const [error, setError] = useState<string>();
  const [figureKind, setFigureKind] = useState<RedrawFigureKind>(() =>
    inferInitialRedrawKind(initialFigureKind),
  );
  const [instructions, setInstructions] = useState('');
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const stopWaiting = () => {
    activeRequest.current?.controller.abort();
    activeRequest.current = null;
  };

  useLayoutEffect(() => {
    if (!open) {
      focusInstructionsPending.current = false;
      return;
    }
    focusInstructionsPending.current = false;
    setPending(false);
    setStageIndex(0);
    setElapsedSec(0);
    setAbortedInPlace(false);
    setError(undefined);
    setFigureKind(inferInitialRedrawKind(initialFigureKind));
    setInstructions('');
    return stopWaiting;
    // 同题后台刷新不重置正在填写的说明；只在打开、换题时初始化。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, targetId]);

  useLayoutEffect(() => {
    if (open && pending) stopButton.current?.focus();
  }, [open, pending]);

  useLayoutEffect(() => {
    if (!open || pending || !focusInstructionsPending.current) return;
    focusInstructionsPending.current = false;
    const el = instructionsRef.current ?? document.getElementById('redraw-figure-instructions');
    if (el instanceof HTMLElement && el.isConnected) {
      el.focus();
    }
  }, [open, pending, abortedInPlace]);

  useEffect(() => {
    if (!open || !pending) {
      setStageIndex(0);
      setElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const stageTimer = window.setTimeout(() => setStageIndex(1), 2200);
    const tickTimer = window.setInterval(() => {
      setElapsedSec(Math.max(1, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => {
      window.clearTimeout(stageTimer);
      window.clearInterval(tickTimer);
    };
  }, [open, pending]);

  const close = () => {
    if (activeRequest.current && onBackgroundStart) {
      onBackgroundStart(activeRequest.current);
      activeRequest.current = null;
    } else {
      stopWaiting();
    }
    onOpenChange(false);
  };

  const abortAndStay = () => {
    stopWaiting();
    focusInstructionsPending.current = true;
    setPending(false);
    setAbortedInPlace(true);
    setError(undefined);
  };

  const submit = async () => {
    if (!open || !targetId || activeRequest.current) return;
    const controller = new AbortController();
    const epoch = getSessionEpoch();
    setPending(true);
    setStageIndex(0);
    setElapsedSec(0);
    setAbortedInPlace(false);
    setError(undefined);
    const trimmed = instructions.trim();
    let promise: Promise<T>;
    try {
      promise = onSubmit(
        targetId,
        { figureKind, ...(trimmed ? { instructions: trimmed } : {}) },
        controller.signal,
      );
    } catch (err) {
      promise = Promise.reject(err);
    }
    const task = { id: targetId, controller, epoch, promise };
    activeRequest.current = task;
    const isCurrent = () => activeRequest.current === task && epoch === getSessionEpoch();
    try {
      const updated = await promise;
      // 已中止的旧请求绝不写缓存、关窗或弹提示；后端同步基于 clientSignal 阻止覆盖原图。
      if (!isCurrent()) return;
      onSuccess(updated);
      onOpenChange(false);
    } catch (err) {
      if (!isCurrent()) return;
      setError(err instanceof Error && err.message ? err.message : 'AI 矢量重绘失败，请重试');
    } finally {
      if (activeRequest.current === task) {
        activeRequest.current = null;
        setPending(false);
      }
    }
  };

  const currentStage = REDRAW_STAGES[stageIndex];
  const actionClass = cn('max-sm:min-h-[40px]', pending && 'max-sm:min-w-max max-sm:grow max-sm:basis-2/5');

  return (
    <ModalDialog
      open={open}
      onCloseAutoFocus={(event) => {
        // 快速重开或切到另一弹窗时，不能让旧窗口的延迟卸载抢走焦点。
        if (document.activeElement?.closest('[role="dialog"][data-state="open"]')) return;
        const target = returnFocus?.();
        if (target?.isConnected) {
          event.preventDefault();
          target.focus();
        }
      }}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={title}
      description={onBackgroundStart
        ? '关闭窗口后继续重绘，可切换题目。中止会保留原图，停止等待不代表取消后台重绘计费。'
        : '中止会保留原图，停止等待不代表取消后台重绘计费。'}
      widthClass="max-w-2xl"
      footer={
        <DialogActionBar error={error}>
          <Button
            ref={stopButton}
            variant="secondary"
            className={actionClass}
            onClick={() => {
              stopWaiting();
              onOpenChange(false);
            }}
          >
            {pending ? '停止等待并取消重绘' : '取消'}
          </Button>
          {pending && onBackgroundStart && (
            <Button variant="secondary" className={actionClass} onClick={close}>转入后台继续</Button>
          )}
          {pending && (
            <Button variant="ghost" className={actionClass} onClick={abortAndStay}>
              仅中止并改说明
            </Button>
          )}
          <Button
            type="submit"
            form="redraw-figure-form"
            variant="brand"
            disabled={pending}
            aria-busy={pending || undefined}
            className={cn(actionClass, 'disabled:opacity-85')}
          >
            {pending ? <Spinner className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
            <span aria-live="polite">{pending ? '重绘中…' : error || abortedInPlace ? '重试重绘' : '开始矢量重绘'}</span>
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="redraw-figure-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="space-y-4"
      >
        <CollapseMotion open={pending || abortedInPlace}>
          <div
            role="status"
            aria-live="polite"
            data-slot="redraw-progress-panel"
            className={cn(
              'rounded-[6px] border px-3.5 py-3 text-xs space-y-2',
              abortedInPlace
                ? 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] text-[var(--verdict-review)]'
                : 'border-[var(--brand-border)] bg-[var(--brand-tint)]/65 text-[var(--ink-primary)]',
            )}
          >
            {abortedInPlace ? (
              <div className="space-y-1">
                <p className="font-medium">已中止本次重绘请求，原图不会被覆盖</p>
                <p className="text-[11px] text-[var(--ink-secondary)]">
                  若上游模型调用已在收尾阶段，后端会直接丢弃其返回结果。你可以调整图类或微调说明后立即重试。
                </p>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-medium text-[var(--brand-ink)]">
                    <span className="h-2 w-2 rounded-full bg-[var(--brand)] motion-safe:animate-pulse" aria-hidden="true" />
                    <span>{currentStage.detail}</span>
                  </div>
                  {elapsedSec > 0 && (
                    <span className="font-mono-data shrink-0 text-[11px] text-[var(--ink-muted)]">
                      {elapsedSec}s
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 text-[11px]">
                  {REDRAW_STAGES.map((stage, idx) => {
                    const done = stageIndex > idx;
                    const active = stageIndex === idx;
                    return (
                      <div key={stage.key} className="flex items-center gap-1.5">
                        {idx > 0 && <span className="text-[var(--ink-muted)]" aria-hidden="true">→</span>}
                        <span
                          className={cn(
                            'inline-flex items-center gap-1 rounded-[3px] px-1.5 py-0.5 font-medium transition-colors',
                            done
                              ? 'bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]'
                              : active
                                ? 'bg-[var(--bg-surface)] text-[var(--brand-ink)] shadow-2xs'
                                : 'text-[var(--ink-muted)]',
                          )}
                        >
                          {done && <Check className="h-3 w-3" />}
                          {idx + 1}. {stage.label}
                        </span>
                      </div>
                    );
                  })}
                </div>
                <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--border-default)]">
                  <div
                    className={cn(
                      'hb-progress-shimmer relative h-full rounded-full bg-[var(--brand)] transition-[width] duration-500',
                      stageIndex === 0 ? 'w-[42%]' : 'w-[82%]',
                    )}
                  />
                </div>
              </>
            )}
          </div>
        </CollapseMotion>

        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-[var(--ink-secondary)]">图形类别</span>
          <div role="radiogroup" aria-label="矢量重绘图形类别" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {REDRAW_KIND_OPTIONS.map((opt, idx) => {
              const active = figureKind === opt.value;
              return (
                <button
                  key={opt.value}
                  ref={(el) => {
                    radioRefs.current[idx] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  tabIndex={active ? 0 : -1}
                  disabled={pending}
                  onClick={() => setFigureKind(opt.value)}
                  onKeyDown={(e) => {
                    if (pending) return;
                    const total = REDRAW_KIND_OPTIONS.length;
                    let nextIdx: number | null = null;
                    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                      nextIdx = (idx + 1) % total;
                    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                      nextIdx = (idx - 1 + total) % total;
                    } else if (e.key === 'Home') {
                      nextIdx = 0;
                    } else if (e.key === 'End') {
                      nextIdx = total - 1;
                    }
                    if (nextIdx !== null) {
                      e.preventDefault();
                      setFigureKind(REDRAW_KIND_OPTIONS[nextIdx].value);
                      radioRefs.current[nextIdx]?.focus();
                    }
                  }}
                  className={cn(
                    'flex flex-col items-start gap-0.5 rounded-[4px] border px-3 py-2.5 text-left motion-safe:transition-colors motion-safe:duration-150 cursor-pointer max-sm:min-h-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                    active
                      ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                      : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-primary)] hover:border-[var(--border-strong)]',
                  )}
                >
                  <span className="text-xs font-semibold">{opt.label}</span>
                  <span className="text-[11px] leading-snug text-[var(--ink-muted)]">{opt.hint}</span>
                </button>
              );
            })}
          </div>
        </div>

        <Field
          id="redraw-figure-instructions"
          label="微调说明（可选）"
          hint="例如：标出直角符号与中点 M、去除卷面铅笔辅助线、只保留正方形 ABCD 与对角线"
        >
          <Textarea
            ref={instructionsRef}
            rows={3}
            disabled={pending}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="留空则由 AI 引擎结合题干与原图自动还原标准出版级矢量图…"
            className="max-sm:text-[16px] sm:text-xs"
          />
        </Field>
      </form>
    </ModalDialog>
  );
}
