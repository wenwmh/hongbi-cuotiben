import { useEffect, useRef, useState } from 'react';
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

export interface RedrawFigureModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  initialFigureKind?: FigureKind | null;
  pending?: boolean;
  error?: string | null;
  onSubmit: (input: RedrawFigureInput) => void;
}

export function RedrawFigureModal({
  open,
  onOpenChange,
  title = 'AI 矢量重绘配图',
  initialFigureKind,
  pending = false,
  error,
  onSubmit,
}: RedrawFigureModalProps) {
  const [figureKind, setFigureKind] = useState<RedrawFigureKind>(() =>
    inferInitialRedrawKind(initialFigureKind),
  );
  const [instructions, setInstructions] = useState('');
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (!open) return;
    setFigureKind(inferInitialRedrawKind(initialFigureKind));
    setInstructions('');
  }, [open, initialFigureKind]);

  return (
    <ModalDialog
      open={open}
      preventClose={pending}
      onOpenChange={(next) => {
        if (!next && pending) return;
        onOpenChange(next);
      }}
      title={title}
      description="AI 引擎将识别原题配图并直接编译为无手写污染、出版级高清矢量 SVG，原有原图仍可随时切换核对。"
      widthClass="max-w-lg"
      footer={
        <DialogActionBar error={error ?? undefined}>
          <Button
            variant="secondary"
            disabled={pending}
            className="max-sm:min-h-[40px]"
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="redraw-figure-form"
            variant="brand"
            loading={pending}
            className="max-sm:min-h-[40px]"
          >
            <Sparkles className="h-3.5 w-3.5" />
            {pending ? '正在编译矢量图…' : '开始矢量重绘'}
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="redraw-figure-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (pending) return;
          const trimmed = instructions.trim();
          onSubmit({
            figureKind,
            ...(trimmed ? { instructions: trimmed } : {}),
          });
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
                    'flex flex-col items-start gap-0.5 rounded-[4px] border px-3 py-2.5 text-left transition-colors cursor-pointer max-sm:min-h-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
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
