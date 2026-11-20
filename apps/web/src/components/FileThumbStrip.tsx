import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, FileText, X } from 'lucide-react';
import { resolveAllowedMime } from '@/lib/files';

interface FileThumbStripProps {
  files: File[];
  onMove: (index: number, delta: -1 | 1) => void;
  onRemove?: (index: number) => void;
}

/** 多页答卷图片缩略图条：在同一 effect 生命周期内配对创建与回收 ObjectURL（兼容 React StrictMode） */
export function FileThumbStrip({ files, onMove, onRemove }: FileThumbStripProps) {
  const [urls, setUrls] = useState<Array<string | null>>([]);

  useEffect(() => {
    const canBlob = typeof URL.createObjectURL === 'function';
    const created: Array<string | null> = files.map((file) => {
      const mime = resolveAllowedMime(file);
      return canBlob && mime && mime !== 'application/pdf' ? URL.createObjectURL(file) : null;
    });
    setUrls(created);
    return () => {
      if (typeof URL.revokeObjectURL !== 'function') return;
      for (const u of created) {
        if (u) URL.revokeObjectURL(u);
      }
    };
  }, [files]);

  return (
    <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-4 md:grid-cols-6">
      {files.map((file, idx) => {
        const url = urls[idx] ?? null;
        return (
          <div
            key={`${file.name}-${file.size}-${idx}`}
            className="group relative flex flex-col overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)]"
          >
            <div className="relative flex aspect-[3/4] w-full items-center justify-center overflow-hidden bg-[var(--bg-subtle)]">
              {url ? (
                <img
                  src={url}
                  alt={`第 ${idx + 1} 页`}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex flex-col items-center gap-1 px-2 text-center text-[10px] text-[var(--ink-muted)]">
                  <FileText className="h-6 w-6 text-[var(--brand)]" />
                  <span className="line-clamp-2 break-all">{file.name}</span>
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
              <span className="truncate px-0.5 font-mono-data text-[10px] text-[var(--ink-muted)]" title={file.name}>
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
        );
      })}
    </div>
  );
}
