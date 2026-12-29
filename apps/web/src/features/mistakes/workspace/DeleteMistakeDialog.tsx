import { ConfirmDialog } from '@/components/ui/alert-dialog';
import type { useMistakeDeletion } from './useMistakeDeletion';

export function DeleteMistakeDialog({ deletion }: {
  deletion: ReturnType<typeof useMistakeDeletion>;
}) {
  const {
    deleteTriggerRef, deleteTarget, setDeleteTarget, deleteError, setDeleteError, deleteLock,
    deleteTopicMutation, deleteMistakeMutation,
  } = deletion;
  return (
    <ConfirmDialog
      open={Boolean(deleteTarget)}
      onOpenChange={(v) => {
        const pending =
          deleteMistakeMutation.isPending || deleteTopicMutation.isPending || deleteLock.locked;
        if (!v && pending) return;
        if (!v) {
          setDeleteTarget(null);
          setDeleteError(undefined);
        }
      }}
      onCloseAutoFocus={(event) => {
        const button = deleteTriggerRef.current;
        deleteTriggerRef.current = null;
        if (button?.isConnected && !button.disabled) {
          event.preventDefault();
          button.focus({ preventScroll: true });
          return;
        }
        const fallback =
          document.querySelector<HTMLElement>('[aria-label="全选当前列表"]:not([disabled])') ??
          document.querySelector<HTMLElement>('[aria-label="搜索高频错题"]');
        if (fallback?.isConnected) {
          event.preventDefault();
          fallback.focus({ preventScroll: true });
        }
      }}
      title={
        deleteTarget?.kind === 'topic'
          ? `确认删除专题「${deleteTarget.item.title}」？`
          : `确认永久删除错题「${deleteTarget?.cluster.primary.title ?? ''}」？`
      }
      description={
        deleteTarget?.kind === 'topic'
          ? '删除专题不会删除其下错题，但会移除所有错题对该专题的归类标签。'
          : deleteTarget && deleteTarget.cluster.memberIds.length > 1
            ? `将移除该共性错题下的全部 ${deleteTarget.cluster.memberIds.length} 条学生错题记录，关联批注与变式题也将一并移除，操作不可撤销。`
            : '该操作不可撤销，关联的批注记录也将一并移除。'
      }
      confirmLabel="确认删除"
      loading={deleteMistakeMutation.isPending || deleteTopicMutation.isPending || deleteLock.locked}
      error={deleteError}
      onConfirm={() => {
        if (!deleteTarget) return;
        setDeleteError(undefined);
        deleteLock.trigger(() => {
          if (deleteTarget.kind === 'topic') deleteTopicMutation.mutate(deleteTarget.item.id);
          else deleteMistakeMutation.mutate(deleteTarget.cluster);
        });
      }}
    />
  );
}
