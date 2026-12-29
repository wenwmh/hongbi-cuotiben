import { useEffect, useState } from 'react';
import { Crop, Maximize2 } from 'lucide-react';
import { SafeImage } from './SafeImage';
import { ModalDialog, cn } from './ui/primitives';

/** 学生原卷作答笔迹 / 辅助线切片预览（点击灯箱放大，支持加载失败静默兜底与可选重框微调） */
export function AnswerSlicePreview({
  src,
  label = '原卷作答与辅助线切片',
  compact = false,
  silentOnError = true,
  onRecrop,
  recropDisabled = false,
  className,
}: {
  src: string | null | undefined;
  label?: string;
  compact?: boolean;
  silentOnError?: boolean;
  onRecrop?: () => void;
  recropDisabled?: boolean;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (!src) return null;
  if (failed && silentOnError) {
    return onRecrop ? (
      <div
        data-slot="answer-slice-empty-action"
        className={cn('flex items-center justify-between gap-2 text-xs text-[var(--ink-muted)]', className)}
      >
        <span>暂未切出原卷手写切片</span>
        <button
          type="button"
          disabled={recropDisabled}
          onClick={(e) => {
            e.stopPropagation();
            onRecrop();
          }}
          className="inline-flex min-h-[44px] max-sm:min-h-[44px] items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--brand)] hover:border-[var(--brand)] hover:bg-[var(--brand-tint)] disabled:pointer-events-none disabled:opacity-45 cursor-pointer"
        >
          <Crop className="h-3.5 w-3.5" />
          框选作答切片
        </button>
      </div>
    ) : null;
  }

  return (
    <>
      <div
        data-slot="answer-slice-preview"
        onClick={(e) => e.stopPropagation()}
        className={cn('space-y-1.5', className)}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[12px] font-medium tracking-wide text-[var(--ink-muted)]">
            {label}
          </span>
          <div className="flex items-center gap-2">
            {onRecrop && (
              <button
                type="button"
                disabled={recropDisabled}
                onClick={(e) => {
                  e.stopPropagation();
                  onRecrop();
                }}
                className="inline-flex min-h-[44px] max-sm:min-h-[44px] items-center gap-1 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-2 text-[12px] font-medium text-[var(--brand-ink)] hover:bg-[var(--brand-tint)] disabled:pointer-events-none disabled:opacity-45 cursor-pointer"
              >
                <Crop className="h-3 w-3" />
                重框切片
              </button>
            )}
            <button
              type="button"
              onClick={() => setExpanded(true)}
              aria-label={`放大查看${label}`}
              className="inline-flex min-h-[44px] max-sm:min-h-[44px] items-center gap-1 text-[12px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
            >
              <Maximize2 className="h-3 w-3" />
              放大细看
            </button>
          </div>
        </div>
        {silentOnError ? (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            aria-label={`放大查看${label}`}
            className="group relative block max-w-full overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-white p-2 text-left transition-colors hover:border-[var(--brand)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-zoom-in"
          >
            <img
              key={src}
              src={src}
              alt={label}
              loading="lazy"
              onLoad={(event) => event.currentTarget.setAttribute('data-loaded', 'true')}
              onError={() => setFailed(true)}
              className={cn(
                'mx-auto w-auto max-w-full rounded-[3px] object-contain motion-safe:data-[loaded=true]:animate-[hb-fade-in_var(--duration-fast)_var(--ease-editorial)]',
                compact ? 'max-h-36' : 'max-h-52',
              )}
            />
          </button>
        ) : (
          <SafeImage
            src={src}
            alt={label}
            compact={compact}
            fallbackLabel="作答切片加载失败"
            onClick={() => setExpanded(true)}
            className={cn(
              'w-auto max-w-full cursor-zoom-in rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-2 object-contain hover:border-[var(--brand)]',
              compact ? 'max-h-36' : 'max-h-52',
            )}
          />
        )}
      </div>

      <ModalDialog
        open={expanded}
        onOpenChange={setExpanded}
        title={label}
        description="原卷手写笔迹与辅助线高清切片，便于核对作图痕迹与涂改过程。"
        widthClass="max-w-3xl"
      >
        <div className="flex justify-center rounded-[6px] border border-[var(--border-default)] bg-white p-4">
          <SafeImage
            src={src}
            alt={label}
            fallbackLabel="作答切片加载失败"
            className="max-h-[72dvh] w-auto max-w-full object-contain"
          />
        </div>
      </ModalDialog>
    </>
  );
}
