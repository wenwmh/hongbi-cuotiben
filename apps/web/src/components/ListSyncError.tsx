import { RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/primitives';

export function ListSyncError({ query, label, slot }: {
  query: { error: Error | null; isFetching: boolean; refetch: () => Promise<unknown> };
  label: string;
  slot?: string;
}) {
  if (!query.error) return null;
  return (
    <div
      role="status"
      data-slot={slot}
      className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-4 py-2.5 text-[13px] text-[var(--verdict-review)]"
    >
      <span className="min-w-0 break-words">{label}暂时无法同步：{query.error.message}</span>
      <Button type="button" variant="secondary" size="sm" className="max-sm:min-h-[40px]" disabled={query.isFetching} onClick={() => void query.refetch()}>
        <RotateCw className="h-3.5 w-3.5" />
        重试{label}
      </Button>
    </div>
  );
}
