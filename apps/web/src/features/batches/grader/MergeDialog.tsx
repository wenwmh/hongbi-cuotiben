import { formatQuestionHeading } from '@/lib/format';
import { Button, DialogActionBar, Field, Input, ModalDialog } from '@/components/ui/primitives';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function MergeDialog({ model }: { model: GradeWorkspaceModel }) {
  const {
    mergeTarget, setMergeTarget, mergeFieldErrors, setMergeFieldErrors, mergeFormError,
    setMergeFormError, mergeLock,
  } = model.dialogs;
    const { mergeMutation } = model.edits;
  const { submission } = model;

  return (
    <ModalDialog
      open={Boolean(mergeTarget)}
      preventClose={mergeMutation.isPending || mergeLock.locked}
      onClose={() => {
        if (mergeMutation.isPending || mergeLock.locked) return;
        setMergeTarget(null);
        setMergeFieldErrors({});
        setMergeFormError(undefined);
      }}
      title="合并两道误拆题"
      description="将两道被 AI 误拆开的题目合并为一道完整题目，得分、满分、作答与评语自动合并。"
      footer={
        <DialogActionBar error={mergeFormError}>
          <Button
            variant="secondary"
            disabled={mergeMutation.isPending || mergeLock.locked}
            onClick={() => {
              setMergeTarget(null);
              setMergeFieldErrors({});
              setMergeFormError(undefined);
            }}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="merge-result-form"
            variant="brand"
            loading={mergeMutation.isPending || mergeLock.locked}
          >
            确认合并
          </Button>
        </DialogActionBar>
      }
    >
      {mergeTarget && (
        <form
          id="merge-result-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!mergeTarget || !submission || mergeLock.lockedRef.current) return;
            const errors: { questionNo?: string; maxScore?: string } = {};
            const qNo = mergeTarget.questionNo.trim();
            const maxScore = Number(mergeTarget.maxScore);
            if (!qNo) errors.questionNo = '请填写合并后题号';
            if (!Number.isFinite(maxScore) || maxScore <= 0) errors.maxScore = '合并后满分须大于 0';
            setMergeFieldErrors(errors);
            setMergeFormError(undefined);
            const firstInvalid = errors.questionNo
              ? 'merge-result-no'
              : errors.maxScore
                ? 'merge-result-max'
                : null;
            if (firstInvalid) {
              window.setTimeout(() => document.getElementById(firstInvalid)?.focus(), 0);
              return;
            }
            mergeLock.trigger(() => {
              mergeMutation.mutate({
                targetSubmissionId: submission.id,
                resultIds: [mergeTarget.first.id, mergeTarget.second.id],
                questionNo: qNo,
                maxScore,
              });
            });
          }}
          className="space-y-3"
        >
          <p className="text-xs text-[var(--ink-secondary)]">
            即将合并 <strong>{formatQuestionHeading(mergeTarget.first.questionNo)}</strong> 与{' '}
            <strong>{formatQuestionHeading(mergeTarget.second.questionNo)}</strong>：
          </p>
          <div className="grid grid-cols-2 gap-3">
            <Field id="merge-result-no" label="合并后题号" required error={mergeFieldErrors.questionNo}>
              <Input
                value={mergeTarget.questionNo}
                onChange={(e) => {
                  setMergeTarget((prev) => (prev ? { ...prev, questionNo: e.target.value } : null));
                  if (mergeFieldErrors.questionNo) {
                    setMergeFieldErrors((prev) => ({ ...prev, questionNo: undefined }));
                  }
                }}
              />
            </Field>
            <Field id="merge-result-max" label="合并后满分" required error={mergeFieldErrors.maxScore}>
              <Input
                type="number"
                min="0.5"
                step="0.5"
                value={mergeTarget.maxScore}
                onChange={(e) => {
                  setMergeTarget((prev) => (prev ? { ...prev, maxScore: e.target.value } : null));
                  if (mergeFieldErrors.maxScore) {
                    setMergeFieldErrors((prev) => ({ ...prev, maxScore: undefined }));
                  }
                }}
              />
            </Field>
          </div>
        </form>
      )}
    </ModalDialog>
  );
}
