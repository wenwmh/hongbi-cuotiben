import { useEffect, useState, type ImgHTMLAttributes } from 'react';
import { ImageOff, RotateCw } from 'lucide-react';
import { cn } from '@/components/ui/utils';

export function appendImageRetryParam(url: string, retrySeq: number): string {
  if (!url || retrySeq <= 0) return url;
  if (/^(?:blob:|data:)/i.test(url)) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}_retry=${retrySeq}`;
}

export interface SafeImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'onError'> {
  src: string;
  alt: string;
  fallbackLabel?: string;
  retryLabel?: string;
  compact?: boolean;
  dark?: boolean;
  fallbackClassName?: string;
  onError?: () => void;
}

/**
 * 轻量安全图片组件：
 * - 加载失败时不再静默消失或留裂图，改为清晰中文占位 + 「重新加载」按钮；
 * - 支持自动追加缓存穿透参数重新拉取，src 变更自动复位错误态。
 */
export function SafeImage({
  src,
  alt,
  className,
  fallbackClassName,
  fallbackLabel = '图片加载失败',
  retryLabel = '重新加载',
  compact = false,
  dark = false,
  onError,
  ...rest
}: SafeImageProps) {
  const [failed, setFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);

  useEffect(() => {
    setFailed(false);
    setRetrySeq(0);
  }, [src]);

  if (failed) {
    return (
      <div
        role="img"
        aria-label={`${alt}（${fallbackLabel}）`}
        data-slot="safe-image-error"
        onClick={(e) => e.stopPropagation()}
        className={cn(
          'flex flex-col items-center justify-center gap-2 rounded-[4px] border border-dashed text-center',
          compact ? 'min-h-[84px] px-2.5 py-3 text-[11px]' : 'min-h-[120px] px-4 py-5 text-xs',
          dark
            ? 'border-white/25 bg-white/5 text-white/85'
            : 'border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)]',
          fallbackClassName,
        )}
      >
        <ImageOff
          className={cn(
            compact ? 'h-4 w-4' : 'h-5 w-5',
            dark ? 'text-white/60' : 'text-[var(--ink-muted)]',
          )}
          aria-hidden="true"
        />
        <span className="max-w-full truncate font-medium">{fallbackLabel}</span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setFailed(false);
            setRetrySeq((n) => n + 1);
          }}
          className={cn(
            'inline-flex items-center gap-1 rounded-[4px] border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer',
            dark
              ? 'border-white/30 bg-white/10 text-white hover:bg-white/20'
              : 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--ink-primary)] hover:border-[var(--brand)] hover:text-[var(--brand)]',
          )}
        >
          <RotateCw className="h-3 w-3" aria-hidden="true" />
          {retryLabel}
        </button>
      </div>
    );
  }

  return (
    <img
      {...rest}
      src={appendImageRetryParam(src, retrySeq)}
      alt={alt}
      className={className}
      onError={() => {
        setFailed(true);
        onError?.();
      }}
    />
  );
}
