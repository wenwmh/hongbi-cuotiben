import { normalizeQuestionNo } from '@hongbi/schema';
import { formatQuestionHeading, formatScore } from '@/lib/format';
import { Button, DialogActionBar, Field, ModalDialog, Textarea } from '@/components/ui/primitives';
import { Checkbox } from '@/components/ui/controls';
import type { useCalibration } from './useCalibration';
import type { LoadedBatch } from './useBatchDetail';

export function CalibrationDialog({ detail, calibration }: {
  detail: LoadedBatch;
  calibration: ReturnType<typeof useCalibration>;
}) {
  const { statsQuery, batch } = detail;
  const {
    calibrateTarget, setCalibrateTarget, calibrateExampleIds, setCalibrateExampleIds,
    calibrateInstructions, setCalibrateInstructions, calibrateIncludeOverridden,
    setCalibrateIncludeOverridden, calibrateFieldError, setCalibrateFieldError,
    calibrateFormError, setCalibrateFormError, calibrateLock, calibrateMutation,
  } = calibration;
  return (
    <ModalDialog
      open={Boolean(calibrateTarget)}
      preventClose={calibrateMutation.isPending || calibrateLock.locked}
      onOpenChange={(open) => {
        if (!open && (calibrateMutation.isPending || calibrateLock.locked)) return;
        if (!open) {
          setCalibrateTarget(null);
          setCalibrateFieldError(undefined);
          setCalibrateFormError(undefined);
        }
      }}
      title={`${formatQuestionHeading(calibrateTarget?.questionNo)} · 教师判例尺度校准`}
      description="选择 1–3 份你已人工确认的判例作为松紧标尺，AI 将严格对齐你的扣分口径重新批改本批其余同题答卷。"
      footer={
        <DialogActionBar error={calibrateFormError}>
          <Button
            variant="secondary"
            disabled={calibrateMutation.isPending || calibrateLock.locked}
            onClick={() => {
              setCalibrateTarget(null);
              setCalibrateFieldError(undefined);
              setCalibrateFormError(undefined);
            }}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="batch-calibrate-form"
            variant="brand"
            loading={calibrateMutation.isPending || calibrateLock.locked}
          >
            启动全班本题校准
          </Button>
        </DialogActionBar>
      }
    >
      {calibrateTarget && (
        <form
          id="batch-calibrate-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!batch || !calibrateTarget || calibrateLock.lockedRef.current) return;
            if (calibrateExampleIds.length === 0) {
              setCalibrateFieldError('请至少选择 1 份教师判例作为校准标尺');
              setCalibrateFormError(undefined);
              window.setTimeout(
                () => document.getElementById('batch-calibrate-first-example')?.focus(),
                0,
              );
              return;
            }
            setCalibrateFieldError(undefined);
            setCalibrateFormError(undefined);
            calibrateLock.trigger(() => {
              calibrateMutation.mutate({
                targetBatchId: batch.id,
                questionNo: calibrateTarget.questionNo,
                exampleResultIds: calibrateExampleIds.slice(0, 3),
                instructions: calibrateInstructions.trim() || undefined,
                includeAlreadyOverridden: calibrateIncludeOverridden,
              });
            });
          }}
          className="space-y-3.5"
        >
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-[var(--ink-primary)]">
              选择作为标尺的教师判例（已选 {calibrateExampleIds.length} / 3）
            </p>
            <div className="space-y-1.5">
              {(calibrateTarget.samples ?? [])
                .filter(
                  (sp) =>
                    Boolean(sp.resultId) &&
                    sp.teacherOverridden &&
                    sp.status === 'ok' &&
                    sp.score !== null,
                )
                .map((sp, spIdx) => {
                  const rid = sp.resultId!;
                  const checked = calibrateExampleIds.includes(rid);
                  const disabled = !checked && calibrateExampleIds.length >= 3;
                  return (
                    <label
                      key={rid}
                      className="flex items-start gap-2.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 p-2.5 text-xs cursor-pointer select-none"
                    >
                      <Checkbox
                        id={spIdx === 0 ? 'batch-calibrate-first-example' : undefined}
                        aria-label={`选用判例 ${sp.label}`}
                        aria-invalid={Boolean(calibrateFieldError) || undefined}
                        checked={checked}
                        disabled={disabled}
                        onCheckedChange={(v) => {
                          if (calibrateFieldError) setCalibrateFieldError(undefined);
                          setCalibrateExampleIds((prev) =>
                            v
                              ? prev.length < 3
                                ? [...prev, rid]
                                : prev
                              : prev.filter((id) => id !== rid),
                          );
                        }}
                        className="mt-0.5"
                      />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-[var(--ink-primary)]">{sp.label}</span>
                          <span className="font-mono-data font-semibold text-[var(--brand)]">
                            {formatScore(sp.score)} / {formatScore(sp.maxScore)} 分
                          </span>
                        </div>
                        {sp.comment && (
                          <p className="line-clamp-2 text-xs text-[var(--ink-secondary)]">
                            {sp.comment}
                          </p>
                        )}
                      </div>
                    </label>
                  );
                })}
            </div>
            {calibrateFieldError && (
              <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
                {calibrateFieldError}
              </p>
            )}
          </div>

          {(() => {
            const targetNorm = normalizeQuestionNo(calibrateTarget.questionNo);
            const matchedRows = (statsQuery.data ?? []).filter(
              (r) => normalizeQuestionNo(r.questionNo) === targetNorm,
            );
            const sourceRows = matchedRows.length > 0 ? matchedRows : [calibrateTarget];
            const nonOverridden = sourceRows.reduce((acc, r) => acc + (r.calibratableCount ?? 0), 0);
            const overriddenTargets = sourceRows.reduce(
              (acc, r) => acc + (r.overriddenTargetCount ?? r.overriddenCount ?? 0),
              0,
            );
            const otherOverridden = Math.max(0, overriddenTargets - calibrateExampleIds.length);
            const totalTargets = calibrateIncludeOverridden
              ? nonOverridden + otherOverridden
              : nonOverridden;
            return (
              <p className="text-xs text-[var(--ink-muted)]">
                当前预计重批其余答卷：约 <strong className="text-[var(--ink-primary)]">{totalTargets}</strong> 份
                {calibrateIncludeOverridden && otherOverridden > 0
                  ? `（含 ${otherOverridden} 份其他已人工改判成绩将被重批覆盖；所选 ${calibrateExampleIds.length} 条判例本身不会被覆盖）`
                  : calibrateIncludeOverridden
                    ? `（所选 ${calibrateExampleIds.length} 条判例本身不会被覆盖）`
                    : '（已选判例及其他人工改判答卷不会被覆盖）'}
                。
              </p>
            );
          })()}

          <label className="flex items-center gap-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox
              aria-label="同时重批其他已人工改判的答卷"
              checked={calibrateIncludeOverridden}
              onCheckedChange={(v) => setCalibrateIncludeOverridden(Boolean(v))}
            />
            <span>同时重批除所选判例外的其他已人工改判答卷</span>
          </label>

          <Field label="补充校准说明（可选）">
            <Textarea
              rows={2}
              value={calibrateInstructions}
              onChange={(e) => setCalibrateInstructions(e.target.value)}
              placeholder="例如：只扣漏写定义域 1 分，其余步骤等价给满分"
              className="sm:text-xs max-sm:text-[16px]"
            />
          </Field>
        </form>
      )}
    </ModalDialog>
  );
}
