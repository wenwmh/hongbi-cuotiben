import { useEffect, useId, useMemo, useState } from 'react';
import { ImageOff } from 'lucide-react';
import { sanitizeSvgClient } from '@/components/SvgFigure';

export function OptionFigureThumbnail({
  imageUrl,
  figureSvg,
  optionKey,
}: {
  imageUrl: string | null;
  figureSvg: string | null | undefined;
  optionKey: string;
}) {
  const [failed, setFailed] = useState(false);
  const reactId = useId();
  const idPrefix = useMemo(() => `optthumb-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [reactId]);
  const safeSvg = useMemo(
    () => (figureSvg?.trim() ? sanitizeSvgClient(figureSvg, idPrefix) : ''),
    [figureSvg, idPrefix],
  );

  useEffect(() => {
    setFailed(false);
  }, [imageUrl]);

  if (imageUrl) {
    if (failed) {
      return (
        <div
          aria-hidden="true"
          title={`选项 ${optionKey} 缩略图加载失败`}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[4px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--ink-muted)]"
        >
          <ImageOff className="h-4 w-4" />
        </div>
      );
    }
    return (
      <img
        src={imageUrl}
        alt={`选项 ${optionKey} 缩略图`}
        onError={() => setFailed(true)}
        className="h-9 w-9 shrink-0 rounded-[4px] border border-[var(--border-default)] bg-white object-contain p-0.5"
      />
    );
  }
  if (safeSvg) {
    return (
      <div
        aria-hidden="true"
        className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-[4px] border border-[var(--border-default)] bg-white p-0.5 [&>svg]:max-h-full [&>svg]:max-w-full"
        dangerouslySetInnerHTML={{ __html: safeSvg }}
      />
    );
  }
  return null;
}
