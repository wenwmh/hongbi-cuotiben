import { useQuery } from '@tanstack/react-query';
import type { Submission } from '@hongbi/schema';
import { ArrowRight, ChevronRight, FileUp, Layers3 } from 'lucide-react';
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
    const complete = !count && papers.every((item) => item.status === 'done');
    return { key, label: papers[0].label, count, complete };
  });
}

export function useDeskFocus(row?: UnifiedAssessmentRow) {
  const batchId = row?.batchId;
  const running = row?.batch?.counts.running;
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

export function DeskFocus({ focus, className, title }: {
  focus: NonNullable<ReturnType<typeof useDeskFocus>>; className?: string; title: string;
}) {
  const { row, submissions, people, remaining } = focus;
  const { batchId, assignment } = row;
  const done = people.filter((person) => person.complete).length;
  const pending = people.filter((person) => person.count > 0).length;
  const unbound = submissions.some((paper) => !paper.studentId);
  const total = Math.max(people.length, assignment?.counts.studentCount ?? 0);
  const path = '/batches/' + batchId;
  const finished = done === total;
  const action = remaining ? '/review' : finished ? '?tab=stats' : '';
  return (
    <section className="desk-focus" aria-label="当前作业">
      <div className="desk-banner">
        <svg viewBox="0 0 660 110" fill="none" aria-hidden="true" preserveAspectRatio="none">
          {Array.from({ length: 11 }, (_, i) =>
            <path key={i} d={`M${i * 18} 120 Q${140 + i * 10} 114 ${233 + i * 9} 57 T450 ${50 + i * 2} T700 ${-60 + i * 12}`} />)}
        </svg>
        <div>
          <h2>{title}<span data-risk={Boolean(remaining)}>{remaining ? '待复核' : finished ? '已完成' : '处理中'}</span></h2>
          <p>{[className || assignment?.className, formatDateTime(row.createdAt), assignment ? '班级在线收卷' : '教师传卷'].filter(Boolean).join('　·　')}</p>
        </div>
        <Link to={path + action} className={remaining ? 'desk-primary' : 'desk-primary desk-outline'}>
          {remaining ? '继续复核' : finished ? '查看讲评' : '查看进度'} <ArrowRight size={16} />
        </Link>
      </div>
      <dl>
        <div><dt>已收答卷</dt><dd>{submissions.length} <small>份</small></dd></div>
        <div><dt>已完成</dt><dd>{done} <small>/ {total} 人</small></dd></div>
        <div><dt>需要人工</dt><dd>{pending} <small>人</small></dd></div>
        <div><dt>剩余裁决</dt><dd data-risk={Boolean(remaining)}>{remaining} <small>项</small></dd></div>
      </dl>
      <div className="desk-cells" style={{gridTemplateColumns: `repeat(${Math.min(50,total)},1fr)`}}>
        {people.map(({key,label,count,complete}) =>
          <i key={key} className={count ? 'pending' : complete ? 'complete' : ''}
             title={label + (count ? ` · 待审 ${count} 项` : complete ? ' · 已完成' : ' · 处理中')} />)}
        {Array.from({length: total - people.length}, (_, index) => <i key={index} title="未交卷" />)}
      </div>
      <footer>
        <span>已完成 {done} 人</span><span>待复核 {pending} 人</span>
        <small>{unbound ? '未绑定学生的答卷按每份一格显示' : '每格一人，一人可有多项裁决'}</small>
      </footer>
    </section>
  );
}

export function DeskShortcuts({ classId }: { classId: string }) {
  return <div className="desk-shortcuts">
    <Link to={withClassId('/papers?tab=papers&create=1', classId)}><FileUp /><div><b>录入新试卷</b><p>Word、PDF、拍照或图片，提取后校对入库</p></div><ChevronRight /></Link>
    <Link to={withClassId('/papers', classId)}><Layers3 /><div><b>从题库组卷</b><p>按考点选题、调整题序与分值</p></div><ChevronRight /></Link>
  </div>;
}
