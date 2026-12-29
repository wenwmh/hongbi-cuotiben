import { formatQuestionHeading } from '@/lib/format';
import { Button, DialogActionBar, Field, ModalDialog, Select, Textarea } from '@/components/ui/primitives';
import { REGRADE_SYSTEM_DEFAULT_VALUE } from './gradeRoute';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function RegradeDialog({ model }: { model: GradeWorkspaceModel }) {
  const {
    regradeTarget, setRegradeTarget, regradeInstructions, setRegradeInstructions, regradeTemplateId,
    setRegradeTemplateId, regradeFormError, setRegradeFormError, regradeLock,
  } = model.dialogs;
  const { gradeTemplatesQuery, batchTemplateName, regradeTemplateOptions } = model.data;
  const { regradeMutation } = model.grading;
  const { submission } = model;

  return (
    <ModalDialog
      open={Boolean(regradeTarget)}
      preventClose={regradeMutation.isPending || regradeLock.locked}
      onClose={() => {
        if (regradeMutation.isPending || regradeLock.locked) return;
        setRegradeTarget(null);
        setRegradeInstructions('');
        setRegradeTemplateId('');
        setRegradeFormError(undefined);
      }}
      title={`带补充口径 / 换模板重批「${regradeTarget?.submissionLabel ?? ''}」${formatQuestionHeading(regradeTarget?.questionNo)}`}
      description="单题重批默认以高清原卷识别并仅锁定这一题（不锁整卷），其余题目仍可正常改分。"
      widthClass="max-w-lg"
      footer={
        <DialogActionBar error={regradeFormError}>
          <Button
            variant="secondary"
            disabled={regradeMutation.isPending || regradeLock.locked}
            onClick={() => {
              setRegradeTarget(null);
              setRegradeInstructions('');
              setRegradeTemplateId('');
              setRegradeFormError(undefined);
            }}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="regrade-result-form"
            variant="brand"
            loading={regradeMutation.isPending || regradeLock.locked}
          >
            确认重批此题
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="regrade-result-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!regradeTarget || regradeLock.lockedRef.current) return;
          setRegradeFormError(undefined);
          const trimmed = regradeInstructions.trim();
          const isSystemDefault = regradeTemplateId === REGRADE_SYSTEM_DEFAULT_VALUE;
          const hasTemplateOverride = isSystemDefault || Boolean(regradeTemplateId);
          const hasOverride = Boolean(trimmed || hasTemplateOverride);
          regradeLock.trigger(() => {
            regradeMutation.mutate({
              targetSubmissionId: submission.id,
              resultId: regradeTarget.resultId,
              fromModal: true,
              input: hasOverride
                ? {
                    ...(trimmed ? { instructions: trimmed } : {}),
                    ...(isSystemDefault
                      ? { promptTemplateId: null }
                      : regradeTemplateId
                        ? { promptTemplateId: regradeTemplateId }
                        : {}),
                  }
                : undefined,
            });
          });
        }}
        className="space-y-3"
      >
        <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
          将以 <strong>高清原卷</strong> 重新审阅{' '}
          <strong>{regradeTarget?.submissionLabel}</strong> 的
          <strong>{formatQuestionHeading(regradeTarget?.questionNo)}</strong>并覆盖该题当前得分与评语（当前本批口径：
          <strong>{batchTemplateName}</strong>）。
        </p>

        <div className="space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3">
          <Field
            label="本次单题临时补充口径（可选）"
            hint="仅对本次单题重批生效，不会修改批次设置。"
          >
            <Textarea
              rows={3}
              value={regradeInstructions}
              onChange={(e) => setRegradeInstructions(e.target.value)}
              placeholder="例如：本题重点核查第二步移项符号，若符号有误扣 2 分"
              className="bg-[var(--bg-surface)] sm:text-xs max-sm:text-[16px]"
              autoFocus
            />
          </Field>
          <Field label="临时切换批改口径模板（可选）">
            <Select
              aria-label="单题重批口径模板"
              value={regradeTemplateId}
              options={regradeTemplateOptions}
              onValueChange={setRegradeTemplateId}
            />
            {gradeTemplatesQuery.isError && (
              <div className="mt-1 flex items-center justify-between gap-2 text-[12px] text-[var(--verdict-wrong)]">
                <span>自定义模板列表加载失败</span>
                <Button size="sm" variant="ghost" onClick={() => void gradeTemplatesQuery.refetch()}>
                  重试
                </Button>
              </div>
            )}
          </Field>
        </div>
      </form>
    </ModalDialog>
  );
}
