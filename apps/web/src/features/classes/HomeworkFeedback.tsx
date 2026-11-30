import { MathText } from '@/components/MathText';
import type { AssignmentTurnIn } from '@hongbi/schema';
import { formatDateTime } from '@/lib/format';
import { AttachmentLinks } from './AssignmentFields';

export function homeworkStatus(turnIn: AssignmentTurnIn) {
  if (turnIn.reviews.some((r) => r.revisionId === turnIn.requestId)) return '已发还';
  return turnIn.reviews.length ? '待复批' : '待批改';
}

export function HomeworkFeedback({ turnIn }: { turnIn: AssignmentTurnIn }) {
  if (!turnIn.reviews.length) return null;
  return <section className="space-y-2 border-t pt-3">
    <h3 className="text-sm font-semibold">老师反馈</h3>
    {turnIn.reviews.slice().reverse().map((r) => {
      const current = r.revisionId === turnIn.requestId;
      return <div key={r.revisionId} className="space-y-2 rounded-md bg-[var(--bg-subtle)] p-3 text-sm">
        <p className="text-xs text-[var(--ink-secondary)]">
          {current ? '本次提交' : '历史提交'} · {formatDateTime(r.returnedAt)} 发还
        </p>
        {r.score !== null && <p className="font-semibold">得分 {r.score}</p>}
        {r.comment && <p className="break-words"><MathText text={r.comment} /></p>}
        {r.questions.length > 0 && <details><summary className="cursor-pointer">逐题反馈（{r.questions.length}）</summary>
          <ul className="mt-2 space-y-2">{r.questions.map((q) => <li key={q.no}>
            <strong>第 {q.no} 题 · {q.score ?? '—'} / {q.maxScore}</strong>
            {q.comment && <p className="break-words"><MathText text={q.comment} /></p>}
          </li>)}</ul></details>}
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
