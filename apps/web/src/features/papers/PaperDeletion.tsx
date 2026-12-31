import { useLayoutEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Paper } from '@hongbi/schema';
import { useToast } from '@/app/providers';
import { Button } from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useRouteConfirmation } from './useRouteConfirmation';
import { BatchProgress, SelectVisible, useLibraryBatch } from './LibraryBatch';
import { removePaper } from './libraryCache';

export function usePaperDeletion(papers: Paper[], filter: string, onDeleted: (id: string) => void) {
  const client = useQueryClient();
  const { push } = useToast();
  const batch = useLibraryBatch('papers');
  const dialog = useRouteConfirmation<Paper[]>();
  const [ids, setIds] = useState(new Set<string>());
  const available = papers.filter((p) => p.status !== 'queued' && p.status !== 'extracting' && !batch.busy(p.id));
  const selected = available.filter((p) => ids.has(p.id));

  useLayoutEffect(() => {
    setIds(new Set());
    dialog.dismiss();
  }, [filter, dialog.dismiss]);

  function select(id: string, checked: boolean) {
    setIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function submit(targets: Paper[]) {
    dialog.dismiss();
    if (!targets.every((target) => available.some((p) =>
      p.id === target.id && p.title === target.title && p.updatedAt === target.updatedAt,
    ))) {
      push('试卷状态已变化，请重新核对删除范围', 'info');
      return;
    }
    batch.run('删除试卷', targets, (p) => p.title, (p) => api.deletePaper(p.id, p.updatedAt), (p) => {
      removePaper(client, p.id);
      select(p.id, false);
      onDeleted(p.id);
    }, () => void client.invalidateQueries({ queryKey: ['papers'] }));
  }

  return {
    batch, dialog, available, selected, ids, select,
    prepare: (targets: Paper[], button: HTMLButtonElement) => {
      if (batch.versionsReady(targets)) dialog.open(targets, button);
    },
    toggleAll: () => setIds(new Set(selected.length === available.length ? [] : available.map((p) => p.id))),
    confirm: () => dialog.confirm(submit),
  };
}

type Deletion = ReturnType<typeof usePaperDeletion>;

export function PaperActions({ deletion, total }: { deletion: Deletion; total: number }) {
  const { batch, available, selected } = deletion;
  if (selected.length === 0) {
    return (
      <div className="mb-2.5 space-y-2 text-xs text-[var(--ink-secondary)]">
        {available.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-1">
            <label className="flex min-h-7 cursor-pointer items-center gap-2">
              <SelectVisible label="全选当前列表" count={0} total={available.length} toggle={deletion.toggleAll} />
              <span>全选当前列表（{available.length}）</span>
            </label>
            {available.length < total && <span className="text-[var(--ink-muted)]">{total - available.length} 份处理中</span>}
          </div>
        )}
        <BatchProgress batch={batch} />
      </div>
    );
  }
  return (
    <div className="sticky top-0 z-20 mb-3 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex min-h-8 cursor-pointer items-center gap-2 font-medium">
          <SelectVisible label="全选当前列表" count={selected.length} total={available.length} toggle={deletion.toggleAll} />
          全选当前列表（{available.length}）
        </label>
        <span aria-live="polite">已选 {selected.length} 份</span>
        {available.length < total && <span>{total - available.length} 份提取或删除中，已跳过</span>}
        <Button size="sm" variant="secondary" className="text-[var(--verdict-wrong)] max-sm:min-h-[40px]"
          onClick={(event) => deletion.prepare(selected, event.currentTarget)}>
          删除试卷（{selected.length}）
        </Button>
      </div>
      <BatchProgress batch={batch} />
    </div>
  );
}

export function PaperDeleteDialog({ deletion }: { deletion: Deletion }) {
  const { dialog, confirm } = deletion;
  const targets = dialog.target ?? [];
  return (
    <ConfirmDialog open={Boolean(dialog.target)} onOpenChange={(open) => { if (!open) dialog.cancel(); }}
      onCloseAutoFocus={dialog.onCloseAutoFocus} title={`永久删除以下 ${targets.length} 份试卷？`}
      description="删除试卷及本卷原卷、答案文件和题号分值编排。题库原题和其他试卷保留。"
      confirmLabel="确认永久删除" onConfirm={confirm}>
      <ol className="list-inside list-decimal space-y-2">
        {targets.map((p) => (
          <li key={p.id} className="break-all">{p.title} · {p.sourceKind === 'draft' ? '草稿卷' : '正式卷'} · {formatDateTime(p.createdAt)}{targets.filter((row) => row.title === p.title).length > 1 ? ` · ${p.id.slice(-8)}` : ''}</li>
        ))}
      </ol>
    </ConfirmDialog>
  );
}
