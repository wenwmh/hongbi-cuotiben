import { Button } from '@/components/ui/primitives';
import { importSourcePath } from '@/lib/classAnswerImport';
import { validateFileGroup } from '@/lib/files';
import type { AnswerRow } from './classAnswerRows';

export function ClassAnswerPagesDetails({
  row,
  number,
  locked,
  onUpdate,
}: {
  row: AnswerRow;
  number: number;
  locked: boolean;
  onUpdate: (next: AnswerRow) => void;
}) {
  if (row.files.length <= 1 || row.state.status !== 'unsent') return null;
  return (
    <details className="w-full border-t border-[var(--border-default)] pt-1.5 text-xs">
      <summary className="cursor-pointer text-[var(--ink-secondary)]">
        查看页序与删页（{row.files.length} 页）
      </summary>
      <ol className="mt-1.5 space-y-1">
        {row.files.map((file, pageIndex) => (
          <li key={`${file.name}-${file.size}-${pageIndex}`} className="flex min-w-0 items-center gap-2">
            <span className="w-5 shrink-0 font-mono-data text-[12px] text-[var(--ink-muted)]">
              {pageIndex + 1}
            </span>
            <span className="min-w-0 flex-1 break-all">{importSourcePath(file)}</span>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 max-sm:min-h-[40px]"
              disabled={pageIndex === 0 || locked}
              aria-label={`第 ${number} 份答卷第 ${pageIndex + 1} 页上移`}
              onClick={() => {
                const next = [...row.files];
                [next[pageIndex - 1], next[pageIndex]] = [next[pageIndex], next[pageIndex - 1]];
                onUpdate({ ...row, files: next });
              }}
            >
              上移
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 max-sm:min-h-[40px]"
              disabled={pageIndex === row.files.length - 1 || locked}
              aria-label={`第 ${number} 份答卷第 ${pageIndex + 1} 页下移`}
              onClick={() => {
                const next = [...row.files];
                [next[pageIndex], next[pageIndex + 1]] = [next[pageIndex + 1], next[pageIndex]];
                onUpdate({ ...row, files: next });
              }}
            >
              下移
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-[var(--verdict-wrong)] max-sm:min-h-[40px]"
              disabled={row.files.length <= 1 || locked}
              aria-label={`删除第 ${number} 份答卷第 ${pageIndex + 1} 页`}
              onClick={() => {
                const nextFiles = row.files.filter((_, idx) => idx !== pageIndex);
                const validation = validateFileGroup(nextFiles);
                onUpdate({ ...row, files: nextFiles, blockedReason: validation.ok ? undefined : validation.error });
              }}
            >
              删页
            </Button>
          </li>
        ))}
      </ol>
    </details>
  );
}
