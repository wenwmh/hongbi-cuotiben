import { ConfirmDialog } from '@/components/ui/alert-dialog';
import type { useSubmissionActions } from './useSubmissionActions';
import type { LoadedBatch } from './useBatchDetail';

export function BatchDeleteDialogs({ detail, actions }: {
  detail: LoadedBatch;
  actions: ReturnType<typeof useSubmissionActions>;
}) {
  const { batch } = detail;
  const {
    deleteSubTarget, setDeleteSubTarget, deleteSubError, setDeleteSubError, deleteSubLock,
    deleteBatchOpen, setDeleteBatchOpen, deleteBatchError, setDeleteBatchError, deleteBatchLock,
    deleteSubMutation, deleteBatchMutation,
  } = actions;
  return (
    <>
      <ConfirmDialog
        open={Boolean(deleteSubTarget)}
        onOpenChange={(v) => {
          if (!v && (deleteSubMutation.isPending || deleteSubLock.locked)) return;
          if (!v) {
            setDeleteSubTarget(null);
            setDeleteSubError(undefined);
          }
        }}
        title={`确认删除答卷「${deleteSubTarget?.label ?? ''}」？`}
        description="删除后该答卷的原卷文件与批改记录将被永久清除。"
        confirmLabel="确认删除"
        loading={deleteSubMutation.isPending || deleteSubLock.locked}
        error={deleteSubError}
        onConfirm={() => {
          if (!deleteSubTarget) return;
          setDeleteSubError(undefined);
          deleteSubLock.trigger(() => deleteSubMutation.mutate(deleteSubTarget.id));
        }}
      />

      {/* 删除整个批次确认 */}
      <ConfirmDialog
        open={deleteBatchOpen}
        onOpenChange={(v) => {
          if (!v && (deleteBatchMutation.isPending || deleteBatchLock.locked)) return;
          setDeleteBatchOpen(v);
          if (!v) setDeleteBatchError(undefined);
        }}
        title={`确认删除整个阅卷任务「${batch.title}」？`}
        description="将一并删除任务下的全部答卷文件与批改结果，无法恢复。"
        confirmLabel="确认永久删除"
        loading={deleteBatchMutation.isPending || deleteBatchLock.locked}
        error={deleteBatchError}
        onConfirm={() => {
          setDeleteBatchError(undefined);
          deleteBatchLock.trigger(() => deleteBatchMutation.mutate());
        }}
      />
    </>
  );
}
