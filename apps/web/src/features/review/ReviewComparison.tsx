import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PartResult, QuestionResult, StepScoreItem } from '@hongbi/schema';
import { MathText } from '@/components/MathText';
import { retryIncompleteRechecks } from '@/lib/reviewStateApi';
import { candidateText, masteryLabels, technicalReason } from './decision';

type Mark = { key: string; label: string; value: string; note: string };

function marks(steps: StepScoreItem[] = [], parts: PartResult[] = []) {
  const stepMarks = (items: StepScoreItem[], prefix = ''): Mark[] => items.map((s) => ({
    key: prefix + (s.stepId ?? s.step), label: prefix + s.step, value: s.score + '/' + s.maxScore, note: s.note,
  }));
  return [...stepMarks(steps), ...parts.flatMap((p) => [
    { key: p.partId ?? p.partNo, label: p.partNo,
      value: p.maxScore ? (p.score ?? '待定') + '/' + p.maxScore : masteryLabels[p.verdict],
      note: [p.studentAnswerLatex, p.comment].filter(Boolean).join(' · ') },
    ...stepMarks(p.stepScores ?? [], p.partNo + ' · '),
  ])];
}

function ReviewMarks({ item }: { item: QuestionResult }) {
  const primary = marks(item.stepScores, item.partResults);
  const blind = marks(item.recheck?.stepScores, item.recheckPartResults ?? []);
  const rows = [...primary, ...blind.filter((b) => !primary.some((p) => p.key === b.key))];
  if (!rows.length) return null;
  return <table className="mt-2 w-full table-fixed text-left text-xs">
    <thead><tr><th>采分点</th><th>初审</th><th>独立复核</th></tr></thead>
    <tbody>{rows.map((row, i) => <tr key={i} className="border-t border-[var(--border-default)] align-top">
      <th className="py-2 font-normal"><MathText text={row.label} /></th>
      {[primary, blind].map((side, index) => {
        const mark = side.find((s) => s.key === row.key);
        return <td key={index} className="break-words py-2">{mark?.value ?? '—'}
          {mark?.note && <MathText text={mark.note} />}</td>;
      })}
    </tr>)}</tbody>
  </table>;
}

export function RetryRecheck({ item, disabled }: { item: QuestionResult; disabled: boolean }) {
  const client = useQueryClient();
  const retry = useMutation({
    mutationFn: retryIncompleteRechecks,
    onSettled: (_, __, id) => Promise.all([
      client.invalidateQueries({ queryKey: ['submission', id] }),
      client.invalidateQueries({ queryKey: ['batch'] }),
    ]),
  });
  const retryable = item.recheckStatus === 'failed' ||
    ['budget_exceeded', 'provider_unavailable', 'timeout', 'rate_limited'].includes(item.recheckReason ?? '');
  if (!retryable || item.teacherOverridden || item.status !== 'needs_review') return null;
  return <div className="my-2">
    <button type="button" disabled={disabled || retry.isPending} className="desk-primary"
      onClick={() => retry.mutate(item.submissionId)}>{retry.isPending ? '正在提交…' : '一键补复核'}</button>
    <small className="ml-2">补跑本卷未完成的独立复核</small>
    {retry.isError && <p role="alert">{retry.error.message}</p>}
    {retry.data && <p role="status">{retry.data.queued ? '已提交 ' + retry.data.queued + ' 题' : '暂无可补复核的题目'}</p>}
  </div>;
}

export function ReviewComparison({ item }: { item: QuestionResult }) {
  const blind = item.recheck;
  const explanation = technicalReason(item.recheckReason ?? (!blind ? item.recheckStatus : undefined));
  const preferred = item.reviewCandidates?.[0];
  return <>
    {item.intentSummary && <div><b>解题思路</b><MathText text={item.intentSummary} /></div>}
    {explanation && <p className="review-reason">{explanation}</p>}
    <div className="review-compare">
      {[
        { title: 'AI 初审', grade: item, reading: item.primaryReading || item.studentAnswerLatex },
        { title: '独立复核', grade: blind, reading: item.recheckReading },
      ].map(({ title, grade, reading }) => <div key={title}>
        <small>{title}</small>
        <b>{item.maxScore === 0 ? masteryLabels[grade?.verdict ?? 'review'] : grade?.score == null ? '待定' : grade.score + ' 分'}</b>
        <small>识别到的学生作答</small><MathText text={reading} emptyFallback="未确认读数" />
        {grade?.comment && <><small>判分依据</small><MathText text={grade.comment} /></>}
      </div>)}
    </div>
    {Boolean(blind?.issues?.length) && <ul className="list-disc pl-4">
      {blind?.issues.map((issue, i) => <li key={i}><MathText text={issue} /></li>)}
    </ul>}
    <ReviewMarks item={item} />
    {preferred && <div className="mt-2"><b>方案 A</b><MathText text={candidateText(preferred)} /></div>}
  </>;
}
