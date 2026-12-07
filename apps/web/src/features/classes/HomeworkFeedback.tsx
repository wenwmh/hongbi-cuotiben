import { Sparkles } from 'lucide-react';
import { MathText } from '@/components/MathText';
import type { AssignmentTurnIn } from '@hongbi/schema';
import { Button } from '@/components/ui/primitives';
import { formatDateTime } from '@/lib/format';
import { AttachmentLinks } from './AssignmentFields';
import type { HintTarget } from './HomeworkHintDialog';

export function homeworkStatus(turnIn: AssignmentTurnIn) {
  if (turnIn.reviews.some((r) => r.revisionId === turnIn.requestId)) return '已发还';
  return turnIn.reviews.length ? '待复批' : '待批改';
}

export function HomeworkFeedback({
  turnIn,
  onAskHint,
}: {
  turnIn: AssignmentTurnIn;
  onAskHint?: (target: HintTarget) => void;
}) {
  if (!turnIn.reviews.length) return null;
  return <section className="space-y-2 border-t pt-3">
    <h3 className="text-sm font-semibold">老师反馈</h3>
    {turnIn.reviews.slice().reverse().map((r) => {
      const current = r.revisionId === turnIn.requestId;
      return <div key={r.revisionId} className="space-y-2 rounded-md bg-[var(--bg-subtle)] p-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-[var(--ink-secondary)]">
            {current ? '本次提交' : '历史提交'} · {formatDateTime(r.returnedAt)} 发还
          </p>
          {onAskHint && r.questions.length === 0 && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                onAskHint({
                  revisionId: r.revisionId,
                  scoreText: r.score !== null ? String(r.score) : undefined,
                  feedbackText: r.comment || undefined,
                })
              }
            >
              <Sparkles size={13} />AI 订正提示
            </Button>
          )}
        </div>
        {r.score !== null && <p className="font-semibold">得分 {r.score}</p>}
        {r.comment && <p className="break-words"><MathText text={r.comment} /></p>}
        {r.questions.length > 0 && <details open={Boolean(onAskHint)}><summary className="cursor-pointer">逐题反馈（{r.questions.length}）</summary>
          <ul className="mt-2 space-y-2">{r.questions.map((q) => {
            const lostScore = q.score === null || q.score < q.maxScore;
            return <li key={q.no} className="rounded border border-transparent py-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong>第 {q.no} 题 · {q.score ?? '—'} / {q.maxScore}</strong>
                {onAskHint && (
                  <Button
                    size="sm"
                    variant={lostScore ? 'primary' : 'secondary'}
                    aria-label={`第 ${q.no} 题 AI 思路提示`}
                    onClick={() =>
                      onAskHint({
                        revisionId: r.revisionId,
                        questionNo: q.no,
                        scoreText: `${q.score ?? '—'} / ${q.maxScore}`,
                        feedbackText: q.comment || r.comment || undefined,
                      })
                    }
                  >
                    <Sparkles size={13} />AI 思路提示
                  </Button>
                )}
              </div>
              {q.comment && <p className="mt-1 break-words"><MathText text={q.comment} /></p>}
            </li>;
          })}</ul></details>}
        {!current && <details>
          <summary className="cursor-pointer">查看这次提交的答案</summary>
          <div className="mt-2 space-y-2">
            {r.answer && <p className="whitespace-pre-wrap break-words">{r.answer}</p>}
            <AttachmentLinks type="turn-ins" record={{ id: turnIn.id, files: r.files }} />
          </div>
        </details>}
      </div>;
    })}
  </section>;
}
