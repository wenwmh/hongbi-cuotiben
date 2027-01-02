import { importSourcePath } from '@/lib/classAnswerImport';
import type { PendingSubmissionDraft } from './draftActions';

export function ImportRowPages({
  row,
  onMoveFile,
  onRemoveFile,
}: {
  row: PendingSubmissionDraft;
  onMoveFile: (localId: string, index: number, delta: -1 | 1) => void;
  onRemoveFile: (localId: string, index: number) => void;
}) {
  if (row.entries.length <= 1) return null;
  return (
    <details className="col-span-full min-w-0 text-xs">
      <summary className="cursor-pointer text-[var(--ink-secondary)]">展开页序 / 删页</summary>
      <ol className="mt-1.5 divide-y divide-[var(--border-default)] rounded bg-[var(--bg-subtle)] px-2">
        {row.entries.map((entry, pageIndex) => (
          <li key={entry.sourceId} className="flex min-w-0 items-center gap-2 py-1">
            <span className="w-4 shrink-0 text-right font-mono-data text-[12px] text-[var(--ink-muted)]">
              {pageIndex + 1}
            </span>
            <span className="min-w-0 flex-1 break-all font-mono-data" title={importSourcePath(entry.file)}>
              {importSourcePath(entry.file)}
            </span>
            <span className="flex shrink-0 items-center gap-1 whitespace-nowrap">
              <button
                type="button"
                aria-label={`第 ${row.label} 卷第 ${pageIndex + 1} 页上移`}
                disabled={row.frozen || pageIndex === 0}
                className="rounded-[3px] px-1.5 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40"
                onClick={() => onMoveFile(row.localId, pageIndex, -1)}
              >
                上移
              </button>
              <button
                type="button"
                aria-label={`第 ${row.label} 卷第 ${pageIndex + 1} 页下移`}
                disabled={row.frozen || pageIndex === row.entries.length - 1}
                className="rounded-[3px] px-1.5 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40"
                onClick={() => onMoveFile(row.localId, pageIndex, 1)}
              >
                下移
              </button>
              <button
                type="button"
                aria-label={`删除第 ${row.label} 卷第 ${pageIndex + 1} 页`}
                disabled={row.frozen || row.entries.length <= 1}
                className="rounded-[3px] px-1.5 py-1 text-xs text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)] disabled:opacity-40"
                onClick={() => onRemoveFile(row.localId, pageIndex)}
              >
                删页
              </button>
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}
