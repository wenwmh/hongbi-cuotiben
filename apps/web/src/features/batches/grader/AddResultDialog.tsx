import { Button, DialogActionBar, Field, Input, ModalDialog } from '@/components/ui/primitives';
import { Checkbox } from '@/components/ui/controls';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function AddResultDialog({ model }: { model: GradeWorkspaceModel }) {
  const {
    addOpen, setAddOpen, addNo, setAddNo, addMaxScore, setAddMaxScore, addPage, setAddPage,
    addAutoRegrade, setAddAutoRegrade, addFieldErrors, setAddFieldErrors, addFormError, setAddFormError,
    addLock,
  } = model.dialogs;
    const { addResultMutation } = model.edits;
  const { submission } = model;

  return (
    <ModalDialog
      open={addOpen}
      preventClose={addResultMutation.isPending || addLock.locked}
      onClose={() => {
        if (addResultMutation.isPending || addLock.locked) return;
        setAddOpen(false);
        setAddFieldErrors({});
        setAddFormError(undefined);
      }}
      title="原地补录漏题"
      description="AI 漏看某道题时无需整卷重跑，原地补录题号与所在页码即可单题补批或人工给分。"
      footer={
        <DialogActionBar error={addFormError}>
          <Button
            variant="secondary"
            disabled={addResultMutation.isPending || addLock.locked}
            onClick={() => {
              setAddOpen(false);
              setAddFieldErrors({});
              setAddFormError(undefined);
            }}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="add-result-form"
            variant="brand"
            loading={addResultMutation.isPending || addLock.locked}
          >
            {addAutoRegrade ? '补录并启动 AI 批改' : '补录题目'}
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="add-result-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!submission || addLock.lockedRef.current) return;
          const errors: { questionNo?: string; maxScore?: string; page?: string } = {};
          const qNo = addNo.trim();
          const maxScore = Number(addMaxScore);
          const pg = Number(addPage);
          const maxPages = Math.max(1, submission.pageCount);
          if (!qNo) errors.questionNo = '请填写题号';
          if (!Number.isFinite(maxScore) || maxScore <= 0) errors.maxScore = '满分须大于 0';
          if (!Number.isInteger(pg) || pg < 1 || pg > maxPages) {
            errors.page = `页码须为 1–${maxPages} 的整数`;
          }
          setAddFieldErrors(errors);
          setAddFormError(undefined);
          const firstInvalid = errors.questionNo
            ? 'add-result-no'
            : errors.maxScore
              ? 'add-result-max'
              : errors.page
                ? 'add-result-page'
                : null;
          if (firstInvalid) {
            window.setTimeout(() => document.getElementById(firstInvalid)?.focus(), 0);
            return;
          }
          addLock.trigger(() => {
            addResultMutation.mutate({
              targetSubmissionId: submission.id,
              questionNo: qNo,
              page: pg,
              maxScore,
              autoRegrade: addAutoRegrade,
            });
          });
        }}
        className="space-y-3"
      >
        <div className="grid grid-cols-3 gap-3">
          <Field id="add-result-no" label="题号" required error={addFieldErrors.questionNo}>
            <Input
              value={addNo}
              onChange={(e) => {
                setAddNo(e.target.value);
                if (addFieldErrors.questionNo) setAddFieldErrors((p) => ({ ...p, questionNo: undefined }));
              }}
              placeholder="如 21 或 19(2)"
              autoFocus
            />
          </Field>
          <Field id="add-result-max" label="满分" required error={addFieldErrors.maxScore}>
            <Input
              type="number"
              min="0.5"
              step="0.5"
              value={addMaxScore}
              onChange={(e) => {
                setAddMaxScore(e.target.value);
                if (addFieldErrors.maxScore) setAddFieldErrors((p) => ({ ...p, maxScore: undefined }));
              }}
            />
          </Field>
          <Field id="add-result-page" label="所在页码" required error={addFieldErrors.page}>
            <Input
              type="number"
              min="1"
              max={Math.max(1, submission.pageCount)}
              value={addPage}
              onChange={(e) => {
                setAddPage(e.target.value);
                if (addFieldErrors.page) setAddFieldErrors((p) => ({ ...p, page: undefined }));
              }}
            />
          </Field>
        </div>
        <label className="inline-flex items-center gap-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
          <Checkbox checked={addAutoRegrade} onCheckedChange={(v) => setAddAutoRegrade(Boolean(v))} />
          <span>补录后立即触发单题 AI 定向批改（不锁整卷）</span>
        </label>
      </form>
    </ModalDialog>
  );
}
