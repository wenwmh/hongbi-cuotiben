import { Button, DialogActionBar, Field, ModalDialog, Select, Textarea } from '@/components/ui/primitives';
import { Checkbox } from '@/components/ui/controls';
import { AssessmentFields } from '../desk/AssessmentFields';
import type { useBatchStrategy } from './useBatchStrategy';
import type { LoadedBatch } from './useBatchDetail';

export function BatchStrategyDialog({ detail, strategy }: {
  detail: LoadedBatch;
  strategy: ReturnType<typeof useBatchStrategy>;
}) {
  const { batch } = detail;
  const {
    assessment, classId, setClassId, classes,
    strategyOpen, setStrategyOpen, strategyBatchId, setStrategyBatchId, strategyBatchIdRef,
    strategyTemplateId, setStrategyTemplateId, strategyHighRes, setStrategyHighRes,
    strategySolveBeforeGrade, setStrategySolveBeforeGrade, strategyRecheckMode,
    setStrategyRecheckMode, strategyInstructions, setStrategyInstructions, strategyFormError,
    setStrategyFormError, strategyLock, gradeTemplatesQuery, gradePromptOptions,
    updateStrategyMutation,
  } = strategy;
  return (
    <ModalDialog
      open={strategyOpen}
      preventClose={updateStrategyMutation.isPending || strategyLock.locked}
      onOpenChange={(open) => {
        if (!open && (updateStrategyMutation.isPending || strategyLock.locked)) return;
        setStrategyOpen(open);
        if (!open) {
          strategyBatchIdRef.current = null;
          setStrategyBatchId(null);
          setStrategyFormError(undefined);
        }
      }}
      title="调整本批批改策略"
      description="班级和测评信息保存后立即用于错题归档。批改策略对新卷和重批生效。"
      widthClass="max-w-xl"
      footer={
        <DialogActionBar error={strategyFormError}>
          <Button
            variant="secondary"
            disabled={updateStrategyMutation.isPending || strategyLock.locked}
            onClick={() => {
              strategyBatchIdRef.current = null;
              setStrategyOpen(false);
              setStrategyBatchId(null);
              setStrategyFormError(undefined);
            }}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="batch-strategy-form"
            variant="primary"
            disabled={!strategyBatchId}
            loading={updateStrategyMutation.isPending || strategyLock.locked}
          >
            保存批改策略
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="batch-strategy-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!strategyBatchId || strategyLock.lockedRef.current) return;
          setStrategyFormError(undefined);
          const solveChanged = strategySolveBeforeGrade !== Boolean(batch.solveBeforeGrade);
          const recheckChanged = strategyRecheckMode !== (batch.recheckMode ?? 'smart');
          const { assessmentDate, assessmentSource } = assessment.values;
          const sourceChanged = assessmentSource !== batch.assessmentSource;
          const dateChanged = assessmentDate !== batch.assessmentDate;
          const templateChanged = strategyTemplateId !== (batch.promptTemplateId ?? '');
          strategyLock.trigger(() => {
            updateStrategyMutation.mutate({
              targetBatchId: strategyBatchId,
              ...(sourceChanged ? { assessmentSource } : {}),
              ...(dateChanged ? { assessmentDate } : {}),
              ...(detail.isUploadBatch && classId !== (batch.classId ?? '') ? { classId: classId || null } : {}),
              ...(templateChanged ? { promptTemplateId: strategyTemplateId || null } : {}),
              highRes: strategyHighRes,
              ...(solveChanged ? { solveBeforeGrade: strategySolveBeforeGrade } : {}),
              ...(recheckChanged ? { recheckMode: strategyRecheckMode } : {}),
              instructions: strategyInstructions.trim(),
            });
          });
        }}
        className="space-y-4"
      >
        {detail.isUploadBatch && (
          <Field label="所属班级" error={classes.error?.message}>
            <Select aria-label="所属班级" value={classId} onValueChange={setClassId}
              disabled={classes.isLoading || updateStrategyMutation.isPending}
              options={[
                { value: '', label: '自由批改（未关联班级）' },
                ...(classes.data ?? []).filter(c => c.ownerId === batch.ownerId)
                  .map(c => ({ value: c.id, label: c.name })),
              ]} />
            {classes.isError && <Button size="sm" onClick={() => void classes.refetch()}>重试加载班级</Button>}
          </Field>
        )}
        <AssessmentFields fields={assessment} disabled={updateStrategyMutation.isPending} />
        <Field label="批改口径模板">
          <Select
            aria-label="批改口径模板"
            value={strategyTemplateId}
            options={gradePromptOptions}
            onValueChange={setStrategyTemplateId}
          />
          {gradeTemplatesQuery.isError && (
            <div className="mt-1 flex items-center justify-between gap-2 text-xs text-[var(--verdict-wrong)]">
              <span>自定义模板列表加载失败</span>
              <Button size="sm" variant="ghost" onClick={() => void gradeTemplatesQuery.refetch()}>
                重试
              </Button>
            </div>
          )}
        </Field>

        <label className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
          <Checkbox
            aria-labelledby="strategy-high-res-label"
            checked={strategyHighRes}
            onCheckedChange={(v) => setStrategyHighRes(Boolean(v))}
            className="mt-0.5"
          />
          <span>
            <span id="strategy-high-res-label" className="font-medium">高清原卷识别</span>
            <span className="block text-xs text-[var(--ink-muted)]">
              看清连笔笔迹、几何辅助线与小字角标
            </span>
          </span>
        </label>

        <label className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
          <Checkbox
            aria-labelledby="strategy-solve-label"
            checked={strategySolveBeforeGrade}
            onCheckedChange={(v) => setStrategySolveBeforeGrade(Boolean(v))}
            className="mt-0.5"
          />
          <span>
            <span id="strategy-solve-label" className="font-medium">先独立求解，再统一评分</span>
            <span className="block text-xs text-[var(--ink-muted)]">
              无参考答案时，首卷忽略学生笔迹生成共享标准与采分点，同批答卷复用同一评分尺度
            </span>
            {(Boolean(batch.paper) ||
              Boolean((batch.referenceText ?? '').trim()) ||
              (batch.referenceFiles?.length ?? 0) > 0) && (
              <span className="mt-0.5 block text-xs text-[var(--verdict-review)]">
                当前批次已关联正式试卷或附带参考答案，本开关仅在无卷无参考答案时自动触发
              </span>
            )}
          </span>
        </label>

        <label className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
          <Checkbox
            aria-labelledby="strategy-recheck-label"
            checked={strategyRecheckMode === 'smart'}
            onCheckedChange={(v) => setStrategyRecheckMode(v ? 'smart' : 'off')}
            className="mt-0.5"
          />
          <span>
            <span id="strategy-recheck-label" className="font-medium">自动独立复核</span>
            <span className="block text-xs text-[var(--ink-muted)]">
              独立核验作答和判分，有分歧时交由教师裁定
            </span>
          </span>
        </label>

        <Field
          label="批次附加阅卷口径（可选）"
          hint="将作为【本次补充要求】追加在所选模板正文之后，例如对特定题号的特殊给分说明。"
        >
          <Textarea
            rows={3}
            value={strategyInstructions}
            onChange={(e) => setStrategyInstructions(e.target.value)}
            placeholder="例如：第 19 题过程缺失但结果正确最多给一半分数"
            className="sm:text-xs max-sm:text-[16px]"
          />
        </Field>
      </form>
    </ModalDialog>
  );
}
