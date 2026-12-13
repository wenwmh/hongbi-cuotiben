import { useLayoutEffect, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import type { FigureKind } from '@hongbi/schema';
import type { RedrawFigureInput, RedrawFigureKind } from '@/lib/api';
import { Button, DialogActionBar, Field, ModalDialog, Textarea } from './ui/primitives';
import { cn } from './ui/utils';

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

export interface RedrawFigureModalProps<T> {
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
  returnFocus,
}: RedrawFigureModalProps<T>) {
  const stopButton = useRef<HTMLButtonElement>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [figureKind, setFigureKind] = useState<RedrawFigureKind>(() =>
    inferInitialRedrawKind(initialFigureKind),
  );
  const [instructions, setInstructions] = useState('');
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const stopWaiting = () => {
    activeRequest.current?.abort();
    activeRequest.current = null;
  };

  useLayoutEffect(() => {
    if (!open) return;
    setPending(false);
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

  const close = () => {
    stopWaiting();
    onOpenChange(false);
  };

  const submit = async () => {
    if (!open || !targetId || activeRequest.current) return;
    const request = new AbortController();
    activeRequest.current = request;
    setPending(true);
    setError(undefined);
    const trimmed = instructions.trim();
    try {
      const updated = await onSubmit(
        targetId,
        { figureKind, ...(trimmed ? { instructions: trimmed } : {}) },
        request.signal,
      );
      // 断连并不保证后台取消；即使旧请求仍正常返回，也不能写缓存、关窗或弹提示。
      if (activeRequest.current !== request) return;
      onSuccess(updated);
      onOpenChange(false);
    } catch (err) {
      if (activeRequest.current !== request) return;
      setError(err instanceof Error && err.message ? err.message : 'AI 矢量重绘失败，请重试');
    } finally {
      if (activeRequest.current === request) {
        activeRequest.current = null;
        setPending(false);
      }
    }
  };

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
      description="停止等待不代表取消后台重绘。结果仍可能更新本题及关联试卷、错题；再次重绘前请刷新核对，避免互相覆盖。"
      widthClass="max-w-lg"
      footer={
        <DialogActionBar error={error}>
          <Button
            ref={stopButton}
            variant="secondary"
            className="max-sm:min-h-[40px]"
            onClick={close}
          >
            {pending ? '停止等待并关闭' : '取消'}
          </Button>
          <Button
            type="submit"
            form="redraw-figure-form"
            variant="brand"
            loading={pending}
            className="max-sm:min-h-[40px]"
          >
            {!pending && <Sparkles className="h-3.5 w-3.5" />}
            <span aria-live="polite">{pending ? '重绘中…' : error ? '重试重绘' : '开始矢量重绘'}</span>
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
