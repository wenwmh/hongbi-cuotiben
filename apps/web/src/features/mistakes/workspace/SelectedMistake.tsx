import { ArrowLeft, BookmarkCheck, Plus } from 'lucide-react';
import { Button, EmptyState } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { MistakeDetailPane } from '../MistakeDetailPane';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useMistakeSearch } from './useMistakeSearch';
import type { useMistakeSelection } from './useMistakeSelection';
import type { useMistakeFocus } from './useMistakeFocus';
import type { useMistakeWorksheet } from './useMistakeWorksheet';
import type { useMistakeEntry } from './useMistakeEntry';
import type { useMistakeDeletion } from './useMistakeDeletion';

export function SelectedMistake({ filters, search, selection, focus, worksheet, entry, deletion }: {
  filters: ReturnType<typeof useMistakeFilters>;
  search: ReturnType<typeof useMistakeSearch>;
  selection: ReturnType<typeof useMistakeSelection>;
  focus: ReturnType<typeof useMistakeFocus>;
  worksheet: ReturnType<typeof useMistakeWorksheet>;
  entry: ReturnType<typeof useMistakeEntry>;
  deletion: ReturnType<typeof useMistakeDeletion>;
}) {
  const { setNarrowPane, topics } = filters;
  const { renderedClusters, patchLocalMistakeCaches } = search;
  const { checkedIds, bulkDelete, toggleClusterChecked } = selection;
  const { selectedCluster, effectiveNarrowPane } = focus;
  const { setPrintOpen } = worksheet;
  const { setNewMistakeOpen, setNewMistakeFieldErrors, setNewMistakeFormError } = entry;
  const { deleteTriggerRef, setDeleteTarget, setDeleteError } = deletion;
  return (
    <div
      data-slot="mistakes-detail-pane"
      className={cn(
        'print-flow min-w-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)] p-4 lg:p-6',
        effectiveNarrowPane === 'list' ? 'hidden lg:block' : 'block',
      )}
    >
      {selectedCluster && (
        <div className="no-print mx-auto mb-3 flex max-w-3xl items-center justify-between gap-2 lg:hidden">
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            onClick={() => setNarrowPane('list')}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            返回错题列表
          </Button>
          <span className="truncate font-mono-data text-xs text-[var(--ink-muted)]">
            共 {renderedClusters.length} 题
          </span>
        </div>
      )}

      {!selectedCluster ? (
        <div className="flex h-full items-center justify-center">
          <EmptyState
            icon={<BookmarkCheck className="h-7 w-7" />}
            title="选择或录入一道错题"
            description="全班阅卷产生的错题会自动按题归集于此，便于备课讲评、抽样错解与一键组卷打印。"
            action={
              <Button
                variant="primary"
                className="max-sm:min-h-[40px]"
                onClick={() => {
                  setNewMistakeFieldErrors({});
                  setNewMistakeFormError(undefined);
                  setNewMistakeOpen(true);
                }}
              >
                <Plus className="h-4 w-4" />
                手动录入错题
              </Button>
            }
          />
        </div>
      ) : (
        <MistakeDetailPane
          key={`${selectedCluster.key}:${selectedCluster.primary.id}`}
          cluster={selectedCluster}
          topics={topics}
          inWorksheet={
            selectedCluster.memberIds.length > 0 &&
            selectedCluster.memberIds.every((id) => checkedIds.has(id))
          }
          deleting={bulkDelete.busy(selectedCluster.key)}
          onToggleWorksheet={() =>
            toggleClusterChecked(
              selectedCluster,
              !(
                selectedCluster.memberIds.length > 0 &&
                selectedCluster.memberIds.every((id) => checkedIds.has(id))
              ),
            )
          }
          onOpenPrintWorksheet={() => {
            if (!selectedCluster.memberIds.some((id) => checkedIds.has(id))) {
              toggleClusterChecked(selectedCluster, true);
            }
            setPrintOpen(true);
          }}
          onUpdated={patchLocalMistakeCaches}
          onRequestDelete={(cluster, trigger) => {
            deleteTriggerRef.current = trigger ?? null;
            setDeleteError(undefined);
            setDeleteTarget({ kind: 'mistake', cluster });
          }}
        />
      )}
    </div>
  );
}
