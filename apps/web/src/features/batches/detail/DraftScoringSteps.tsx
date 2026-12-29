import { Trash2 } from 'lucide-react';
import { formatScore } from '@/lib/format';
import { Input } from '@/components/ui/primitives';
import type { useDraftStandard } from './useDraftStandard';

export function DraftScoringSteps({ draft, qIdx }: {
  draft: ReturnType<typeof useDraftStandard>;
  qIdx: number;
}) {
  const { draftQuestions, setDraftQuestions, draftFieldErrors, clearDraftFieldError } = draft;
  const q = draftQuestions[qIdx];
  const rubricRowErrors = q.rubric
    .map((_, rIdx) => [
      draftFieldErrors[`${q.localKey}:rubric:${rIdx}:step`],
      draftFieldErrors[`${q.localKey}:rubric:${rIdx}:points`],
    ])
    .flat()
    .filter((m): m is string => Boolean(m));
  if (!q.rubric.length) return null;
  return (
    <div className="space-y-1.5 border-t border-[var(--border-default)] pt-2">
      {q.rubric.map((r, rIdx) => {
        const stepKey = `${q.localKey}:rubric:${rIdx}:step`;
        const ptsKey = `${q.localKey}:rubric:${rIdx}:points`;
        return (
          <div key={`${q.localKey}-r-${rIdx}`} className="flex items-center gap-1.5">
            <Input
              id={`draft-q-${q.localKey}-r-${rIdx}-step`}
              aria-label={`草稿题 ${qIdx + 1} 采分点 ${rIdx + 1} 描述`}
              aria-invalid={Boolean(draftFieldErrors[stepKey]) || undefined}
              value={r.step}
              onChange={(e) => {
                setDraftQuestions((prev) =>
                  prev.map((item, i) =>
                    i === qIdx
                      ? {
                          ...item,
                          rubric: item.rubric.map((rr, j) =>
                            j === rIdx ? { ...rr, step: e.target.value } : rr,
                          ),
                        }
                      : item,
                  ),
                );
                clearDraftFieldError(stepKey);
              }}
              placeholder="采分点步骤"
              className="h-7 max-sm:h-9 flex-1 bg-white sm:text-xs max-sm:text-[16px]"
            />
            <Input
              id={`draft-q-${q.localKey}-r-${rIdx}-points`}
              aria-label={`草稿题 ${qIdx + 1} 采分点 ${rIdx + 1} 分值`}
              aria-invalid={Boolean(draftFieldErrors[ptsKey]) || undefined}
              type="number"
              min="0"
              step="0.5"
              value={r.pointsText}
              onChange={(e) => {
                setDraftQuestions((prev) =>
                  prev.map((item, i) =>
                    i === qIdx
                      ? {
                          ...item,
                          rubric: item.rubric.map((rr, j) =>
                            j === rIdx ? { ...rr, pointsText: e.target.value } : rr,
                          ),
                        }
                      : item,
                  ),
                );
                clearDraftFieldError(ptsKey);
              }}
              className="h-7 max-sm:h-9 w-16 bg-white text-right font-mono-data sm:text-xs max-sm:text-[16px]"
            />
            <button
              type="button"
              aria-label={`删除草稿题 ${qIdx + 1} 采分点 ${rIdx + 1}`}
              onClick={() =>
                setDraftQuestions((prev) =>
                  prev.map((item, i) =>
                    i === qIdx
                      ? { ...item, rubric: item.rubric.filter((_, j) => j !== rIdx) }
                      : item,
                  ),
                )
              }
              className="rounded p-1 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
      {rubricRowErrors.map((msg, errIdx) => (
        <p key={errIdx} role="alert" className="text-xs text-[var(--verdict-wrong)]">
          {msg}
        </p>
      ))}
      {(() => {
        const maxVal = Number(q.maxScoreText.trim());
        const activePoints = q.rubric
          .filter((r) => r.step.trim() || r.rule.trim() || r.pointsText.trim() !== '')
          .map((r) => Number(r.pointsText.trim()));
        if (
          !Number.isFinite(maxVal) ||
          activePoints.length === 0 ||
          activePoints.some((v) => !Number.isFinite(v))
        ) {
          return null;
        }
        const sum = Math.round(activePoints.reduce((acc, v) => acc + v, 0) * 100) / 100;
        if (Math.abs(sum - maxVal) <= 0.01) return null;
        return (
          <p className="text-xs text-[var(--verdict-review)]">
            提醒：当前采分点分值合计 {formatScore(sum)} 分，与本题满分 {formatScore(maxVal)} 分不一致
          </p>
        );
      })()}
    </div>
  );
}
