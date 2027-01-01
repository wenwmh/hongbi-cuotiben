import { canonicalQuestionSlotNo } from '@hongbi/schema';
import { formatQuestionHeading, formatScore } from '@/lib/format';
import { Button, DialogActionBar, Field, ModalDialog, Textarea } from '@/components/ui/primitives';
import { Checkbox } from '@/components/ui/controls';
import { masteryLabels } from '../../review/decision';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function CalibrationDialog({ model }: { model: GradeWorkspaceModel }) {
  const { submissionId } = model.route;
  const {
    calibrateItem, setCalibrateItem, calibrateInstructions, setCalibrateInstructions,
    calibrateIncludeOverridden, setCalibrateIncludeOverridden, calibrateFormError,
    setCalibrateFormError, calibrateLock,
  } = model.dialogs;
  const { batchStatsQuery, batch } = model.data;
  const { calibrateQuestionMutation } = model.grading;
  const { submission } = model;

  return (
    <ModalDialog
      open={Boolean(calibrateItem)}
      preventClose={calibrateQuestionMutation.isPending || calibrateLock.locked}
      onOpenChange={(v) => {
        if (!v && (calibrateQuestionMutation.isPending || calibrateLock.locked)) return;
        if (!v) {
          setCalibrateItem(null);
          setCalibrateFormError(undefined);
        }
      }}
      title={`以${formatQuestionHeading(calibrateItem?.questionNo)}判例校准全班`}
      description={
        calibrateIncludeOverridden
          ? '将以你刚刚确认的本题判分为标尺，对本批次其余答卷的同一题号发起对齐重批（将同时重批覆盖其他已人工改判成绩，当前锚点判例本身除外）。'
          : '将以你刚刚确认的本题判分为标尺，对本批次其余未人工改判答卷的同一题号发起对齐重批（不覆盖已人工确认答卷）。'
      }
      footer={
        <DialogActionBar error={calibrateFormError}>
          <Button
            variant="secondary"
            disabled={calibrateQuestionMutation.isPending || calibrateLock.locked}
            onClick={() => {
              setCalibrateItem(null);
              setCalibrateFormError(undefined);
            }}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="grade-calibrate-form"
            variant="brand"
            loading={calibrateQuestionMutation.isPending || calibrateLock.locked}
          >
            确认校准全班本题
          </Button>
        </DialogActionBar>
      }
    >
      {calibrateItem && (
        <form
          id="grade-calibrate-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!batch || !calibrateItem || calibrateLock.lockedRef.current) return;
            setCalibrateFormError(undefined);
            calibrateLock.trigger(() => {
              calibrateQuestionMutation.mutate({
                targetBatchId: batch.id,
                targetSubmissionId: submissionId,
                questionNo: calibrateItem.questionNo,
                paperQuestionId: calibrateItem.paperQuestionId ?? calibrateItem.paperItemId ?? null,
                exampleResultId: calibrateItem.id,
                instructions: calibrateInstructions.trim() || undefined,
                includeAlreadyOverridden: calibrateIncludeOverridden,
              });
            });
          }}
          className="space-y-3"
        >
          <div className="rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2.5 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--ink-primary)]">
                锚点判例：{submission.label} · {formatQuestionHeading(calibrateItem.questionNo)}
              </span>
              <span className="font-mono-data font-semibold text-[var(--brand)]">
                {calibrateItem.maxScore === 0 ? masteryLabels[calibrateItem.verdict] : `${formatScore(calibrateItem.score)} / ${formatScore(calibrateItem.maxScore)} 分`}
              </span>
            </div>
            {calibrateItem.comment && (
              <p className="text-[12px] text-[var(--ink-secondary)]">{calibrateItem.comment}</p>
            )}
          </div>
          {(() => {
            const itemSlotId = calibrateItem.paperQuestionId ?? calibrateItem.paperItemId ?? null;
            const rows = (batchStatsQuery.data ?? []).filter((r) => {
              if (itemSlotId && r.paperQuestionId) {
                return r.paperQuestionId === itemSlotId;
              }
              return (
                canonicalQuestionSlotNo(r.questionNo) ===
                canonicalQuestionSlotNo(calibrateItem.questionNo)
              );
            });
            if (rows.length === 0) return null;
            const nonOverridden = rows.reduce((acc, r) => acc + (r.calibratableCount ?? 0), 0);
            const overriddenTargets = rows.reduce(
              (acc, r) => acc + (r.overriddenTargetCount ?? r.overriddenCount ?? 0),
              0,
            );
            const otherOverridden = Math.max(0, overriddenTargets - 1);
            const totalTargets = calibrateIncludeOverridden
              ? nonOverridden + otherOverridden
              : nonOverridden;
            return (
              <p className="text-[12px] text-[var(--ink-muted)]">
                当前预计重批其余答卷：约 <strong className="text-[var(--ink-primary)]">{totalTargets}</strong> 份
                {calibrateIncludeOverridden && otherOverridden > 0
                  ? `（含 ${otherOverridden} 份其他已人工改判成绩将被重批覆盖；当前锚点判例本身不会被覆盖）`
                  : calibrateIncludeOverridden
                    ? '（当前锚点判例本身不会被覆盖）'
                    : '（当前锚点判例及其他人工改判答卷不会被覆盖）'}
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
            <span>同时重批除本题外的其他已人工改判答卷</span>
          </label>
          <Field label="补充校准说明（可选）">
            <Textarea
              rows={2}
              value={calibrateInstructions}
              onChange={(e) => setCalibrateInstructions(e.target.value)}
              placeholder="例如：严格按此题对符号错误的扣分尺度执行"
              className="sm:text-xs max-sm:text-[16px]"
            />
          </Field>
        </form>
      )}
    </ModalDialog>
  );
}
