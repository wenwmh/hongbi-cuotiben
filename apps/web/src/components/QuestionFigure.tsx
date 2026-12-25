import { useEffect, useId, useMemo, useState } from 'react';
import { ImageOff, Maximize2, RotateCw } from 'lucide-react';
import type { FigureKind, MistakeFigureMode } from '@hongbi/schema';
import { isMathVectorFigureKind } from '@/lib/format';
import { sanitizeSvgClient } from './SvgFigure';
import { appendImageRetryParam, SafeImage } from './SafeImage';
import { ModalDialog, cn } from './ui/primitives';

export interface QuestionFigureProps {
  imageUrl?: string | null;
  svg?: string | null;
  mode?: MistakeFigureMode;
  /** 图形类型：数理图形（geometry/function_plot/chart/circuit）在 auto 模式下默认优先高清矢量 SVG */
  figureKind?: FigureKind;
  caption?: string | null;
  onModeChange?: (mode: 'image' | 'svg') => void;
  compact?: boolean;
  className?: string;
}

export function QuestionFigure({
  imageUrl,
  svg,
  mode = 'auto',
  figureKind,
  caption,
  onModeChange,
  compact = false,
  className,
}: QuestionFigureProps) {
  const [expanded, setExpanded] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [localMode, setLocalMode] = useState<'image' | 'svg' | null>(null);
  const reactId = useId();
  const svgIdPrefix = useMemo(() => `qf-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [reactId]);
  const safeSvg = useMemo(() => (svg ? sanitizeSvgClient(svg, svgIdPrefix) : ''), [svg, svgIdPrefix]);
  const modalSafeSvg = useMemo(
    () => (svg && expanded ? sanitizeSvgClient(svg, `${svgIdPrefix}-modal`) : ''),
    [svg, expanded, svgIdPrefix],
  );

  useEffect(() => {
    setImgFailed(false);
    setRetrySeq(0);
    setLocalMode(null);
  }, [imageUrl, safeSvg, mode, figureKind]);

  const hasImageSource = Boolean(imageUrl);
  const hasHealthyImage = hasImageSource && !imgFailed;
  const hasSvg = Boolean(safeSvg);
  const preferVectorInAuto = isMathVectorFigureKind(figureKind);

  if (!hasImageSource && !hasSvg) return null;

  const effectiveMode: MistakeFigureMode = onModeChange ? mode : (localMode ?? mode);

  const activeKind: 'image' | 'svg' =
    effectiveMode === 'svg'
      ? hasSvg
        ? 'svg'
        : 'image'
      : effectiveMode === 'image'
        ? hasImageSource
          ? 'image'
          : 'svg'
        : preferVectorInAuto && hasSvg
          ? 'svg'
          : hasHealthyImage
            ? 'image'
            : hasSvg
              ? 'svg'
              : 'image';

  const isImageErrorOnly = activeKind === 'image' && imgFailed;
  const canSwitch = hasImageSource && hasSvg;
  const handleSelectMode = (next: 'image' | 'svg') => {
    if (onModeChange) {
      onModeChange(next);
    } else {
      setLocalMode(next);
    }
  };
  const boxHeightClass = compact ? 'max-h-36' : 'max-h-60';
  const innerHeightClass = compact ? 'max-h-32' : 'max-h-56';
  const resolvedImageUrl = imageUrl ? appendImageRetryParam(imageUrl, retrySeq) : null;

  return (
    <>
      <div
        data-slot="question-figure"
        data-figure-kind={activeKind}
        className={cn(
          'group relative inline-flex max-w-full flex-col items-center rounded-[6px] border border-[var(--border-default)] bg-white p-3',
          // 只有 viewBox 的 SVG 没有固有宽度，内层百分比宽度会让外框收缩到零。
          activeKind === 'svg' && (compact ? 'w-40' : 'w-64'),
          className,
        )}
      >
        {canSwitch && (
          <div
            role="group"
            aria-label="配图显示方式"
            className="no-print absolute right-2 top-2 z-10 inline-flex items-center rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)]/95 p-0.5 text-[11px] shadow-xs backdrop-blur-xs"
          >
            {preferVectorInAuto ? (
              <>
                <button
                  type="button"
                  aria-pressed={activeKind === 'svg'}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectMode('svg');
                  }}
                  className={cn(
                    'rounded-[3px] px-2 py-0.5 font-medium transition-colors cursor-pointer max-sm:inline-flex max-sm:min-h-[36px] max-sm:min-w-[40px] max-sm:items-center max-sm:justify-center max-sm:px-2.5 max-sm:text-xs',
                    activeKind === 'svg'
                      ? 'bg-[var(--brand)] text-white'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  矢量
                </button>
                <button
                  type="button"
                  aria-pressed={activeKind === 'image'}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectMode('image');
                  }}
                  className={cn(
                    'rounded-[3px] px-2 py-0.5 font-medium transition-colors cursor-pointer max-sm:inline-flex max-sm:min-h-[36px] max-sm:min-w-[40px] max-sm:items-center max-sm:justify-center max-sm:px-2.5 max-sm:text-xs',
                    activeKind === 'image'
                      ? 'bg-[var(--brand)] text-white'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  原图
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  aria-pressed={activeKind === 'image'}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectMode('image');
                  }}
                  className={cn(
                    'rounded-[3px] px-2 py-0.5 font-medium transition-colors cursor-pointer max-sm:inline-flex max-sm:min-h-[36px] max-sm:min-w-[40px] max-sm:items-center max-sm:justify-center max-sm:px-2.5 max-sm:text-xs',
                    activeKind === 'image'
                      ? 'bg-[var(--brand)] text-white'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  原图
                </button>
                <button
                  type="button"
                  aria-pressed={activeKind === 'svg'}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectMode('svg');
                  }}
                  className={cn(
                    'rounded-[3px] px-2 py-0.5 font-medium transition-colors cursor-pointer max-sm:inline-flex max-sm:min-h-[36px] max-sm:min-w-[40px] max-sm:items-center max-sm:justify-center max-sm:px-2.5 max-sm:text-xs',
                    activeKind === 'svg'
                      ? 'bg-[var(--brand)] text-white'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  矢量
                </button>
              </>
            )}
          </div>
        )}

        {activeKind === 'image' && resolvedImageUrl ? (
          isImageErrorOnly ? (
            <div
              role="group"
              aria-label={caption ? `${caption}（配图加载失败）` : compact ? '配图加载失败' : '原题配图加载失败'}
              data-slot="question-figure-error"
              className={cn(
                'flex w-full min-w-0 flex-col items-center justify-center gap-2 rounded-[4px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 text-center text-xs text-[var(--ink-secondary)]',
                compact ? 'py-3' : 'min-w-[200px] px-4 py-6',
              )}
            >
              <ImageOff className="h-5 w-5 text-[var(--ink-muted)]" aria-hidden="true" />
              <p className="font-medium text-[var(--ink-primary)]">
                {compact ? '配图加载失败' : '原题配图加载失败'}
              </p>
              <p className="text-[11px] text-[var(--ink-muted)]">
                可能是网络波动或登录态刷新导致，请点击重新加载
              </p>
              <button
                type="button"
                onClick={() => {
                  setImgFailed(false);
                  setRetrySeq((n) => n + 1);
                }}
                className="inline-flex max-sm:min-h-[40px] items-center gap-1.5 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--brand)] hover:text-[var(--brand)] cursor-pointer"
              >
                <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                重新加载
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              aria-label={caption ? `放大查看配图：${caption}` : '放大查看原题配图'}
              className={cn(
                'flex w-full items-center justify-center overflow-hidden rounded-[4px] bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-zoom-in',
                boxHeightClass,
              )}
            >
              <img
                src={resolvedImageUrl}
                alt={caption || '原题高清配图'}
                onError={() => setImgFailed(true)}
                className={cn('mx-auto w-auto max-w-full object-contain', innerHeightClass)}
              />
            </button>
          )
        ) : (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            aria-label={caption ? `放大查看矢量配图：${caption}` : '放大查看矢量配图'}
            className="block w-full overflow-hidden rounded-[4px] bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-zoom-in"
          >
            <div
              role="img"
              aria-label={caption ? `矢量配图：${caption}` : '原题矢量配图'}
              className={cn(
                'w-full overflow-hidden [&>svg]:mx-auto [&>svg]:max-w-full [&>svg]:h-auto',
                compact ? 'max-h-36 [&>svg]:max-h-32' : 'max-h-56 [&>svg]:max-h-52',
              )}
              dangerouslySetInnerHTML={{ __html: safeSvg }}
            />
          </button>
        )}

        {!isImageErrorOnly && !compact && (
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            onClick={() => setExpanded(true)}
            className={cn(
              'no-print absolute inline-flex items-center justify-center rounded-[4px] bg-black/60 p-1.5 text-white transition-opacity duration-150 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer max-sm:min-h-[40px] max-sm:min-w-[40px]',
              canSwitch ? 'bottom-2 right-2' : 'right-2 top-2',
            )}
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <ModalDialog
        open={expanded}
        onOpenChange={setExpanded}
        title={activeKind === 'image' ? '原题高清配图预览' : '矢量配图预览'}
        widthClass="max-w-3xl"
      >
        {activeKind === 'image' && resolvedImageUrl ? (
          <div className="flex justify-center rounded-[6px] border border-[var(--border-default)] bg-white p-4">
            <SafeImage
              src={resolvedImageUrl}
              alt={caption || '原题高清配图'}
              fallbackLabel="原题配图加载失败"
              className="max-h-[72dvh] w-auto max-w-full object-contain"
            />
          </div>
        ) : (
          <div
            role="img"
            aria-label={caption ? `矢量配图：${caption}` : '原题矢量配图'}
            className="flex justify-center rounded-[6px] border border-[var(--border-default)] bg-white p-6 [&>svg]:max-h-[65dvh] [&>svg]:max-w-full [&>svg]:h-auto"
            dangerouslySetInnerHTML={{ __html: modalSafeSvg || safeSvg }}
          />
        )}
      </ModalDialog>
    </>
  );
}
