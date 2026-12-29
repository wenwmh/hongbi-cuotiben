import { X, Plus } from 'lucide-react';
import { formatQuestionHeading, formatScore } from '@/lib/format';
import { Button, DialogActionBar, Field, Input, ModalDialog } from '@/components/ui/primitives';
import { Checkbox } from '@/components/ui/controls';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function SplitDialog({ model }: { model: GradeWorkspaceModel }) {
  const {
    splitTarget, setSplitTarget, splitParts, setSplitParts, splitAutoRegrade, setSplitAutoRegrade,
    splitFieldErrors, setSplitFieldErrors, splitFormError, setSplitFormError, splitLock,
  } = model.dialogs;
    const { splitMutation } = model.edits;
  const { submission } = model;

  return (
    <ModalDialog
      open={Boolean(splitTarget)}
      preventClose={splitMutation.isPending || splitLock.locked}
      onClose={() => {
        if (splitMutation.isPending || splitLock.locked) return;
        setSplitTarget(null);
        setSplitFieldErrors({});
        setSplitFormError(undefined);
      }}
      title={`原地拆题 · ${formatQuestionHeading(splitTarget?.questionNo)}`}
      description="把合并的大题拆成多个小问（如 19 → 19(1), 19(2)），可选择拆完立即对各小问触发 AI 定向重批。"
      maxWidth="max-w-xl"
      footer={
        <DialogActionBar error={splitFormError}>
          <Button
            variant="secondary"
            disabled={splitMutation.isPending || splitLock.locked}
            onClick={() => {
              setSplitTarget(null);
              setSplitFieldErrors({});
              setSplitFormError(undefined);
            }}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="split-result-form"
            variant="brand"
            loading={splitMutation.isPending || splitLock.locked}
          >
            确认拆分（{splitParts.length} 题）
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="split-result-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!splitTarget || splitLock.lockedRef.current) return;
          const errors: Record<string, string> = {};
          let firstInvalidId: string | null = null;
          const recordErr = (key: string, elId: string, msg: string) => {
            if (!errors[key]) errors[key] = msg;
            if (!firstInvalidId) firstInvalidId = elId;
          };
          const parts: Array<{ questionNo: string; maxScore: number; score?: number; comment?: string }> = [];
          splitParts.forEach((p, idx) => {
            const qNo = p.questionNo.trim();
            const maxScore = Number(p.maxScore);
            const scoreNum = p.score.trim() && !splitAutoRegrade ? Number(p.score) : undefined;
            if (!qNo) recordErr(`${idx}:no`, `split-part-${idx}-no`, '请填写小问题号');
            if (!Number.isFinite(maxScore) || maxScore <= 0) {
              recordErr(`${idx}:maxScore`, `split-part-${idx}-max`, '满分须大于 0');
            }
            if (
              scoreNum !== undefined &&
              (!Number.isFinite(scoreNum) || scoreNum < 0 || (Number.isFinite(maxScore) && maxScore > 0 && scoreNum > maxScore))
            ) {
              recordErr(`${idx}:score`, `split-part-${idx}-score`, `得分须在 0 到 ${maxScore} 之间`);
            }
            parts.push({
              questionNo: qNo,
              maxScore,
              ...(scoreNum !== undefined ? { score: scoreNum } : {}),
              ...(p.comment.trim() ? { comment: p.comment.trim() } : {}),
            });
          });
          setSplitFieldErrors(errors);
          setSplitFormError(undefined);
          if (firstInvalidId) {
            const targetId = firstInvalidId;
            window.setTimeout(() => document.getElementById(targetId)?.focus(), 0);
            return;
          }
          splitLock.trigger(() => {
            splitMutation.mutate({
              targetSubmissionId: submission.id,
              targetId: splitTarget.id,
              parts,
              autoRegrade: splitAutoRegrade,
            });
          });
        }}
        className="space-y-3"
      >
        {splitTarget && (
          <div className="flex items-center justify-between rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-1.5 text-xs">
            <span className="text-[var(--ink-secondary)]">小问满分合计核对</span>
            <span
              className={`font-mono-data font-semibold ${
                Math.abs(
                  splitParts.reduce((sum, p) => sum + (Number(p.maxScore) || 0), 0) - splitTarget.maxScore,
                ) < 0.001
                  ? 'text-[var(--verdict-correct)]'
                  : 'text-[var(--verdict-review)]'
              }`}
            >
              {formatScore(splitParts.reduce((sum, p) => sum + (Number(p.maxScore) || 0), 0))} / 原题{' '}
              {formatScore(splitTarget.maxScore)} 分
            </span>
          </div>
        )}
        {splitParts.map((part, idx) => (
          <div
            key={idx}
            className="grid grid-cols-12 items-start gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 p-2.5"
          >
            <div className="col-span-4">
              <Field
                id={`split-part-${idx}-no`}
                label={`小问 ${idx + 1} 题号`}
                required
                error={splitFieldErrors[`${idx}:no`]}
              >
                <Input
                  value={part.questionNo}
                  onChange={(e) => {
                    setSplitParts((prev) =>
                      prev.map((x, i) => (i === idx ? { ...x, questionNo: e.target.value } : x)),
                    );
                    setSplitFieldErrors((prev) => {
                      if (!prev[`${idx}:no`]) return prev;
                      const next = { ...prev };
                      delete next[`${idx}:no`];
                      return next;
                    });
                  }}
                />
              </Field>
            </div>
            <div className="col-span-3">
              <Field
                id={`split-part-${idx}-max`}
                label="满分"
                required
                error={splitFieldErrors[`${idx}:maxScore`]}
              >
                <Input
                  type="number"
                  min="0.5"
                  step="0.5"
                  value={part.maxScore}
                  onChange={(e) => {
                    setSplitParts((prev) =>
                      prev.map((x, i) => (i === idx ? { ...x, maxScore: e.target.value } : x)),
                    );
                    setSplitFieldErrors((prev) => {
                      if (!prev[`${idx}:maxScore`]) return prev;
                      const next = { ...prev };
                      delete next[`${idx}:maxScore`];
                      return next;
                    });
                  }}
                />
              </Field>
            </div>
            <div className="col-span-4">
              <Field
                id={`split-part-${idx}-score`}
                label={splitAutoRegrade ? '初始得分（由 AI 判）' : '当前得分（可留空）'}
                error={splitFieldErrors[`${idx}:score`]}
              >
                <Input
                  type="number"
                  min="0"
                  step="0.5"
                  disabled={splitAutoRegrade}
                  value={part.score}
                  onChange={(e) => {
                    setSplitParts((prev) =>
                      prev.map((x, i) => (i === idx ? { ...x, score: e.target.value } : x)),
                    );
                    setSplitFieldErrors((prev) => {
                      if (!prev[`${idx}:score`]) return prev;
                      const next = { ...prev };
                      delete next[`${idx}:score`];
                      return next;
                    });
                  }}
                  placeholder={splitAutoRegrade ? '自动批改' : '留空标存疑'}
                />
              </Field>
            </div>
            <div className="col-span-1 flex justify-end pt-6">
              {splitParts.length > 2 && (
                <button
                  type="button"
                  onClick={() => {
                    setSplitParts((prev) => prev.filter((_, i) => i !== idx));
                    setSplitFieldErrors({});
                  }}
                  className="rounded p-1 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
                  aria-label="移除该小问"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        ))}
        <div className="flex items-center justify-between pt-1">
          <Button
            size="sm"
            variant="secondary"
            disabled={splitParts.length >= 10}
            onClick={() => {
              const base = (splitTarget?.questionNo ?? '').replace(/[（(]\d+[)）]$/, '');
              setSplitParts((prev) => [
                ...prev,
                { questionNo: `${base}(${prev.length + 1})`, maxScore: '2', score: '', comment: '' },
              ]);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            再加 1 道小问
          </Button>

          <label className="inline-flex items-center gap-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox
              checked={splitAutoRegrade}
              onCheckedChange={(v) => setSplitAutoRegrade(Boolean(v))}
            />
            <span>拆完后立即对各小问启动 AI 定向重批</span>
          </label>
        </div>
      </form>
    </ModalDialog>
  );
}
