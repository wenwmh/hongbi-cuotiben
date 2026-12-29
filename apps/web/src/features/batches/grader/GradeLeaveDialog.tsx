import { api } from '@/lib/api';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function GradeLeaveDialog({ model }: { model: GradeWorkspaceModel }) {
  const {
    push, selectionOriginRef, setSelectionScrollSeq, setFocusAnchorSeq, pendingLeaveTarget,
    setPendingLeaveTarget,
  } = model.route;
  const { cardRestorersRef } = model.undo;
  const { results } = model.data;
  const { filteredResults, selectResult } = model.selection;
  const { executeGuardedNavigation, handleGuardedFilterChange } = model.navigation;
  const { openPdfPreview } = model.pdf;
  const { submission } = model;

  return (
    <ConfirmDialog
      open={Boolean(pendingLeaveTarget)}
      onOpenChange={(open) => {
        if (!open) setPendingLeaveTarget(null);
      }}
      tone="primary"
      title={
        pendingLeaveTarget?.kind === 'filter'
          ? '当前有未保存的改分、评语或采分点'
          : pendingLeaveTarget?.kind === 'pdf'
            ? '当前有未保存的改分或评语，确认导出旧版 PDF？'
            : '当前有未保存的改分或评语'
      }
      description={
        pendingLeaveTarget?.kind === 'question'
          ? '切题会放弃本题尚未保存的改动，可以先留在本题继续编辑。'
          : pendingLeaveTarget?.kind === 'filter'
            ? '切换筛选标签会隐藏当前正在编辑的题目并丢失尚未提交的改分、步骤分、采分点或评语改动。你可以先留在当前筛选下保存，或放弃改动并切换。'
            : pendingLeaveTarget?.kind === 'pdf'
              ? '直接预览或下载批注 PDF 将基于服务器已保存的旧分数与评语生成。建议先留在此卷保存后再导出，或确认继续导出当前服务端版本。'
              : '离开本份答卷将丢失尚未提交的分数、步骤分、采分点或评语改动。你可以先留在当前卷保存，或放弃未保存改动并跳转。'
      }
      cancelLabel={pendingLeaveTarget?.kind === 'question' ? '留在本题' : pendingLeaveTarget?.kind === 'filter' ? '留在此处' : '留在此卷'}
      confirmLabel={
        pendingLeaveTarget?.kind === 'filter' || pendingLeaveTarget?.kind === 'question'
          ? '放弃改动并切换'
          : pendingLeaveTarget?.kind === 'pdf'
            ? '仍导出旧版 PDF'
            : '放弃改动并跳转'
      }
      onConfirm={() => {
        const target = pendingLeaveTarget;
        setPendingLeaveTarget(null);
        if (!target) return;
        if (target.kind === 'question') {
          const current = results.find((item) => item.id === target.currentId);
          if (!current || !filteredResults.some((item) => item.id === target.nextId)) return;
          cardRestorersRef.current.get(current.id)?.(current);
          selectionOriginRef.current = 'keyboard';
          selectResult(target.nextId);
          setSelectionScrollSeq((n) => n + 1);
          setFocusAnchorSeq((n) => n + 1);
        } else if (target.kind === 'filter') {
          handleGuardedFilterChange(target.nextFilter, true);
        } else if (target.kind === 'pdf') {
          if (target.action === 'preview') {
            void openPdfPreview(target.mode);
          } else if (submission) {
            void api
              .downloadSubmissionPdf(submission.id, submission.label, target.mode)
              .catch((err) => push((err as Error).message, 'error'));
          }
        } else {
          executeGuardedNavigation(target.url, target.focus, true);
        }
      }}
    />
  );
}
