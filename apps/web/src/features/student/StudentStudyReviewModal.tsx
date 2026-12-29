import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { StudentAssignmentDetailView } from '@hongbi/schema';
import { Button, ModalDialog } from '@/components/ui/primitives';
import { formatScore, getErrorTagMeta } from '@/lib/format';
import { feedbackMode, needsCorrection } from './assignment/feedback';

function compact(text: string, limit: number) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > limit ? line.slice(0, limit) + '…' : line;
}

export function StudentStudyReviewModal({ detail }: { detail: StudentAssignmentDetailView }) {
  const [open, setOpen] = useState(false);
  const [withClass, setWithClass] = useState(false);
  const [notice, setNotice] = useState('');
  const { feedback } = detail;
  if (detail.state !== 'returned' || !feedback) return null;

  const missed = feedback.results.filter(needsCorrection);
  const topics = new Map<string, string[]>();
  for (const result of missed) {
    const label = getErrorTagMeta(result.errorTag)?.label ?? '复查解题步骤';
    const numbers = topics.get(label) ?? [];
    numbers.push(result.questionNo);
    topics.set(label, numbers);
  }

  // 三种输出只使用同一份公开字段，逐题讲评可能包含解法，不进入回顾。
  const heading = detail.title;
  const score = feedbackMode(feedback) === 'mastery_only'
    ? `答对 ${feedback.results.length - missed.length} 题，共 ${feedback.results.length} 题`
    : [formatScore(feedback.totalScore), formatScore(feedback.maxScore)].join(' / ');
  const lines = [
    withClass && compact(detail.className, 50),
    feedback.teacherNote && '老师寄语　' + compact(feedback.teacherNote, 320),
    '本次需订正 ' + missed.length + ' 题',
    ...Array.from(topics, ([topic, numbers]) =>
      topic + '（' + numbers.length + ' 题）　' + compact(numbers.join('、'), 100)),
  ].filter(Boolean);
  const sheet = (
    <article className="space-y-4 bg-[var(--bg-surface)] py-4 text-sm leading-relaxed [overflow-wrap:anywhere]">
      <h2 className="text-lg font-semibold">{heading}</h2>
      <strong className="inline-block border-b-4 border-double border-[var(--verdict-wrong)] text-2xl tabular-nums">{score}</strong>
      {lines.map((line, index) => <p key={index}>{line}</p>)}
    </article>
  );

  async function copy() {
    try {
      await navigator.clipboard.writeText([heading, score, ...lines].join('\n'));
      setNotice('已复制文字回顾');
    } catch {
      setNotice('复制失败，请选中回顾文字手动复制');
    }
  }

  return (
    <>
      <Button variant="secondary" className="min-h-[44px] text-[12px] sm:min-h-[38px]" onClick={() => {
        setWithClass(false);
        setNotice('');
        setOpen(true);
      }}>生成 1 页学习回顾</Button>
      <ModalDialog open={open} onOpenChange={setOpen} title="1 页学习回顾" widthClass="max-w-xl"
        footer={
          <div className="flex flex-wrap items-center gap-2">
            <span role="status" className="text-[12px]">{notice}</span>
            <Button variant="secondary" className="max-sm:min-h-[44px]" onClick={copy}>复制文字回顾</Button>
            <Button variant="brand" className="max-sm:min-h-[44px]" onClick={() => window.print()}>打印 / 存为 1 页 PDF</Button>
          </div>
        }>
        {sheet}
        <label className="flex min-h-[44px] items-center gap-2 border-t border-[var(--border-default)] text-sm">
          <input type="checkbox" checked={withClass} onChange={(event) => {
            setWithClass(event.target.checked);
            setNotice('');
          }} />
          显示班级名称
        </label>
      </ModalDialog>
      {open && createPortal(
        <div className="student-review-print" aria-hidden="true">{sheet}</div>, document.body,
      )}
    </>
  );
}
