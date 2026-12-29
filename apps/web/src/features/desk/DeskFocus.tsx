import { useEffect, useId, useState, type CSSProperties } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Submission } from '@hongbi/schema';
import { ArrowRight, FileUp, Layers3 } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useBatchEvents } from '@/lib/sse';
import { withClassId } from './useTeacherNav';
import type { UnifiedAssessmentRow } from '../batches/TeacherAttentionSummary';

export function studentProgress(submissions: Submission[]) {
  const groups = new Map<string, Submission[]>();
  for (const submission of submissions) {
    const key = submission.studentId ? 'student:' + submission.studentId : 'paper:' + submission.id;
    const group = groups.get(key) ?? [];
    group.push(submission);
    groups.set(key, group);
  }
  return Array.from(groups, ([key, papers]) => {
    const count = papers.reduce((sum, item) => sum + item.needsReviewCount, 0);
    // 每人只占一格，状态和跳转目标使用同一份优先处理的答卷。
    const review = papers.find((item) => item.needsReviewCount > 0);
    const failed = papers.find((item) => item.status === 'failed');
    const target = review ?? failed ?? papers.find((item) => item.status !== 'done') ?? papers[0];
    const state = review ? 'pending' : failed ? 'failed' : target.status === 'done' ? 'complete' : 'processing';
    return { key, label: target.label, submissionId: target.id, count, state };
  });
}

export function useDeskFocus(row?: UnifiedAssessmentRow) {
  const batchId = row?.batchId;
  const running = row?.batch?.counts.running || row?.assignment?.counts.gradingCount;
  const query = useQuery({
    queryKey: ['batch', batchId],
    queryFn: () => api.getBatch(batchId!),
    enabled: Boolean(batchId),
    retry: false,
    refetchInterval: running ? 3000 : false,
  });
  useBatchEvents(running ? batchId : undefined);
  const submissions = query.data?.submissions;
  if (!row || query.data?.id !== batchId || !submissions?.length) return null;
  const people = studentProgress(submissions);
  const remaining = people.reduce((sum, person) => sum + person.count, 0);
  return { row, submissions, people, remaining };
}

type Progress = ReturnType<typeof studentProgress>[number];

function cellStatus(person: Progress) {
  if (person.count) return '待复核 ' + person.count + ' 项';
  if (person.state === 'failed') return '批改失败';
  return person.state === 'complete' ? '已完成' : '处理中';
}

function ProgressMatrix({ path, people, total }: { path: string; people: Progress[]; total: number }) {
  const tooltipId = useId();
  const [anchor, setAnchor] = useState<{ key: string; x: number; y: number; width: number }>();
  const active = people.find((person) => person.key === anchor?.key);
  useEffect(() => {
    // 换行后原格子的像素坐标已失效。
    const dismiss = () => setAnchor(undefined);
    window.addEventListener('resize', dismiss);
    return () => window.removeEventListener('resize', dismiss);
  }, []);

  function show(cell: HTMLElement, key: string) {
    setAnchor({
      key,
      x: cell.offsetLeft + cell.offsetWidth / 2,
      y: cell.offsetTop,
      width: cell.parentElement!.clientWidth,
    });
  }
  return (
    <div className="desk-cells" style={{ '--total': total } as CSSProperties}
      onPointerLeave={() => setAnchor(undefined)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setAnchor(undefined);
      }}
      onKeyDown={(event) => { if (event.key === 'Escape') setAnchor(undefined); }}>
      {people.map((person) => (
        <Link key={person.key}
          to={path + '/submissions/' + encodeURIComponent(person.submissionId) + (person.count ? '?filter=review' : '')}
          aria-label={person.label + ' · ' + cellStatus(person)}
          aria-describedby={active === person ? tooltipId : undefined}
          className={person.state}
          onFocus={(event) => show(event.currentTarget, person.key)}
          onPointerEnter={(event) => show(event.currentTarget, person.key)} />
      ))}
      {Array.from({ length: total - people.length }, (_, index) => (
        <i key={index} aria-hidden="true" onPointerEnter={(event) => show(event.currentTarget, 'missing')} />
      ))}
      {anchor && (active || anchor.key === 'missing') && (
        <span id={tooltipId} role="tooltip" className="text-hb-meta" style={{
          transform: `translate3d(clamp(0px, ${anchor.x}px - 50%, ${anchor.width}px - 100%), calc(${anchor.y}px - 100% - 8px), 0)`,
        }}>
          {active ? active.label + ' · ' + cellStatus(active) + '（点击直达）' : '批次未收'}
        </span>
      )}
    </div>
  );
}

function deskStatus(remaining: number, failed: number, processing: number, missing: number) {
  if (remaining) return { label: '待复核', tone: 'review' };
  if (failed) return { label: '批改异常', tone: 'wrong' };
  if (processing) return { label: '处理中' };
  if (missing) return { label: '收卷中' };
  return { label: '已完成', tone: 'correct' };
}

export function DeskFocus({ focus, className, title }: {
  focus: NonNullable<ReturnType<typeof useDeskFocus>>; className?: string; title: string;
}) {
  const { row, submissions, people, remaining } = focus;
  const { batchId, assignment } = row;
  const done = people.filter((person) => person.state === 'complete').length;
  const pending = people.filter((person) => person.state === 'pending').length;
  const failed = people.filter((person) => person.state === 'failed').length;
  const unbound = submissions.some((paper) => !paper.studentId);
  const unit = unbound ? '格' : '人';
  const total = Math.max(people.length, assignment?.counts.studentCount ?? 0);
  const missing = total - people.length;
  const path = '/batches/' + encodeURIComponent(batchId);
  const finished = done === total;
  const action = remaining ? '/review' : finished ? '?tab=stats' : '';
  const processing = people.length - done - pending - failed;
  const status = deskStatus(remaining, failed, processing, missing);
  const waiting = [processing && '处理中', missing && `批次未收 ${missing} 人`].filter(Boolean).join(' / ');
  return (
    <section className="desk-focus" aria-label="当前作业">
      <header>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <span data-slot="desk-status" data-tone={status.tone}>{status.label}</span>
          <h2>{title}</h2>
          <p className="text-hb-meta">{[
            assignment ? '班级作业' : '教师传卷', className || assignment?.className, formatDateTime(row.createdAt),
          ].filter(Boolean).join(' · ')}</p>
        </div>
        <div className="desk-decision">
          {remaining > 0 && (
            <span className="text-hb-meta">待复核题项 <strong className="tabular-nums">{remaining}</strong> 项</span>
          )}
          <Link to={path + action} className={remaining ? 'desk-primary' : 'desk-primary desk-outline'}>
            {remaining ? '继续复核' : finished ? '查看讲评' : '查看进度'} <ArrowRight size={16} />
          </Link>
        </div>
      </header>
      <ProgressMatrix key={batchId} path={path} people={people} total={total} />
      <footer className="text-hb-meta">
        <b className="font-medium">已收 {submissions.length} 份</b>
        <span className="complete">已完成 {done} / {total} {unit}</span>
        {pending > 0 && <span className="pending">待复核 {pending} {unit} · {remaining} 项</span>}
        {failed > 0 && <span className="failed">批改失败 {failed} {unit}</span>}
        {waiting && <span>{waiting}</span>}
        <small>{unbound ? '未绑定学生的答卷按每份一格显示' : '每格一人，点击查看答卷'}</small>
      </footer>
    </section>
  );
}

export function DeskShortcuts({ classId }: { classId: string }) {
  return (
    <footer className="desk-shortcuts">
      <Link to={withClassId('/papers?tab=papers&create=1', classId)}><FileUp />录入新试卷</Link>
      <Link to={withClassId('/papers', classId)}><Layers3 />从题库组卷</Link>
    </footer>
  );
}
