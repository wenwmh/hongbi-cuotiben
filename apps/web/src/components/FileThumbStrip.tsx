import { useEffect, useMemo } from 'react';
import { ChevronLeft, ChevronRight, FileText, X } from 'lucide-react';
import { resolveAllowedMime } from '@/lib/files';

interface FileThumbStripProps {
  files: File[];
  onMove: (index: number, delta: -1 | 1) => void;
  onRemove?: (index: number) => void;
}

/** 多页答卷图片缩略图条：一眼看清每一页顺序，支持一键调序与剔除错选页 */
export function FileThumbStrip({ files, onMove, onRemove }: FileThumbStripProps) {
  const previews = useMemo(
    () =>
      files.map((file) => {
        const mime = resolveAllowedMime(file);
        const isImage = Boolean(mime && mime !== 'application/pdf');
        return {
          file,
          isImage,
          url: isImage ? URL.createObjectURL(file) : null,
        };
      }),
    [files],
  );

  useEffect(() => {
    return () => {
      for (const item of previews) {
        if (item.url) URL.revokeObjectURL(item.url);
      }
    };
  }, [previews]);

  return (
    <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-4 md:grid-cols-6">
      {previews.map((item, idx) => (
        <div
          key={`${item.file.name}-${item.file.size}-${idx}`}
          className="group relative flex flex-col overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)]"
        >
          <div className="relative flex aspect-[3/4] w-full items-center justify-center overflow-hidden bg-[var(--bg-subtle)]">
            {item.url ? (
              <img
                src={item.url}
                alt={`第 ${idx + 1} 页`}
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex flex-col items-center gap-1 px-2 text-center text-[10px] text-[var(--ink-muted)]">
                <FileText className="h-6 w-6 text-[var(--brand)]" />
                <span className="line-clamp-2 break-all">{item.file.name}</span>
              </div>
            )}
            <span className="absolute left-1.5 top-1.5 rounded bg-black/70 px-1.5 py-0.5 font-mono-data text-[10px] font-medium text-white">
              P{idx + 1}
            </span>
            {onRemove && files.length > 1 && (
              <button
                type="button"
                title="移除此页"
                onClick={() => onRemove(idx)}
                className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-black/65 text-white opacity-80 transition hover:bg-[var(--verdict-wrong)] hover:opacity-100"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <div className="flex items-center justify-between border-t border-[var(--border-default)] px-1 py-1">
            <button
              type="button"
              disabled={idx === 0}
              title="往前移一页"
              onClick={() => onMove(idx, -1)}
              className="rounded p-0.5 text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-30"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <span className="truncate px-0.5 font-mono-data text-[10px] text-[var(--ink-muted)]" title={item.file.name}>
              第{idx + 1}页
            </span>
            <button
              type="button"
              disabled={idx === files.length - 1}
              title="往后移一页"
              onClick={() => onMove(idx, 1)}
              className="rounded p-0.5 text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-30"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
