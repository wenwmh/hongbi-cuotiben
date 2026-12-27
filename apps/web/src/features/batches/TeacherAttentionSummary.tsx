import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, ChevronDown, Copy } from 'lucide-react';
import { useToast } from '@/app/providers';
import { Select, Button } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import type { BatchFeedSummary } from '@/lib/api';
import { assignmentsApi, type AssignmentSummaryView } from '@/lib/assignmentsApi';
import { formatDateTime } from '@/lib/format';
import { computeAssignmentRosterStats, useOnlineAssignmentActions } from './BatchOnlineAssignmentSection';

export interface UnifiedAssessmentRow {
  batchId: string;
  title: string;
  classId: string | null;
  paperId: string | null;
  createdAt: string;
  batch: BatchFeedSummary | null;
  assignment: AssignmentSummaryView | null;
}

function resolveRowAttention(row: UnifiedAssessmentRow, now: number) {
  const bc = row.batch?.counts;
  const ac = row.assignment?.counts;
  const runningCount = Math.max(bc?.running ?? 0, ac?.gradingCount ?? 0);
  const reviewTopics = bc?.needsReview ?? 0;
  const reviewPapers = ac?.needsReviewCount ?? 0;
  const failedCount = bc?.failed ?? 0;
  const ungradedCount = ac ? Math.max(0, ac.submittedCount - ac.gradedCount - ac.gradingCount) : 0;
  // 已批改数包含已发还和待核分的答卷。其余已核清的答卷可独立发还。
  const returnableCount = ac ? Math.max(0, ac.gradedCount - ac.returnedCount - reviewPapers) : 0;
  const dueTime = row.assignment?.dueAt ? Date.parse(row.assignment.dueAt) : 0;
  const timeLeft = dueTime - now;
  const dueSoon = row.assignment?.status === 'open' && timeLeft > 0 && timeLeft <= 86_400_000
    && row.assignment.counts.studentCount > row.assignment.counts.submittedCount;
  const review = reviewTopics > 0 || reviewPapers > 0;
  const needsAttention = review || failedCount > 0 || ungradedCount > 0 || returnableCount > 0 || dueSoon;
  return {
    needsAttention, review, dueSoon, dueTime, reviewTopics, reviewPapers, runningCount, failedCount,
    ungradedCount, returnableCount,
  };
}

type AttentionItem = { row: UnifiedAssessmentRow; meta: ReturnType<typeof resolveRowAttention> };

export function useAssessmentRows(rows: UnifiedAssessmentRow[]) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return useMemo(() => rows.map((row) => ({ row, meta: resolveRowAttention(row, now) })), [rows, now]);
}

type Panel = 'send' | 'missing';

function AssignmentPanel({ assignment, panel }: { assignment: AssignmentSummaryView; panel: Panel }) {
  const { push } = useToast();
  const query = useQuery({
    queryKey: ['assignment', assignment.id],
    queryFn: async () => {
      const detail = await assignmentsApi.getAssignment(assignment.id);
      if (detail.id !== assignment.id || detail.batchId !== assignment.batchId || !Array.isArray(detail.roster)) {
        throw new Error('作业名册与当前批次不匹配');
      }
      return detail;
    },
    staleTime: 0,
  });
  const { batchGradeLock, batchGradeMutation } = useOnlineAssignmentActions({ detail: query.data ?? null });

  if (query.isError) {
    return <Button size="sm" onClick={() => void query.refetch()}>重试加载交卷名单</Button>;
  }
  if (!query.data || query.isFetching) return <span role="status">正在核对交卷名单…</span>;
  const { roster, status, dueAt } = query.data;
  if (panel === 'send') {
    const count = computeAssignmentRosterStats(roster).counts.submitted;
    return (
      <Button size="sm" disabled={!count} loading={batchGradeLock.locked}
        onClick={() => batchGradeLock.trigger(() => batchGradeMutation.mutate())}>
        送批新交答卷（{count}）
      </Button>
    );
  }

  const names = roster.filter((student) => student.state === 'not_submitted').map((student) => student.displayName || student.username);
  if (status !== 'open' || !dueAt || Date.parse(dueAt) <= Date.now()) return <span>收卷已截止</span>;
  if (Date.parse(dueAt) - Date.now() > 86_400_000) return <span>截止时间已延后</span>;
  if (!names.length) return <span>已全部交齐</span>;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(names.join('\n'));
      push(`已复制 ${names.length} 名未交学生的名单`, 'success');
    } catch {
      push('复制失败，请选中未交名单手动复制', 'error');
    }
  };
  return (
    <>
      <p className="min-w-0 flex-1 select-text break-words max-sm:basis-full">
        截止 {formatDateTime(dueAt)} · 未交 {names.length} 人　{names.join('、')}
      </p>
      <Button size="sm" onClick={copy}><Copy className="size-3.5" />一键复制未交名单</Button>
    </>
  );
}

export function TeacherAttentionSummary({ items, complete }: { items: AttentionItem[]; complete: boolean }) {
  const navigate = useNavigate();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const review = items.filter(({ meta }) => meta.review);
  const send = items.filter(({ meta }) => meta.ungradedCount > 0);
  const ready = items.filter(({ meta }) => meta.returnableCount > 0);
  const missing = items.filter(({ meta }) => meta.dueSoon)
    .sort((a, b) => a.meta.dueTime - b.meta.dueTime);
  const running = items.filter(({ meta }) => meta.runningCount > 0);
  const groups = [
    { label: '待核分', tasks: review },
    { label: '待送批', tasks: send, panel: 'send' },
    { label: '可发还', tasks: ready },
    { label: '24h 内临近截止未交', tasks: missing, panel: 'missing' },
  ] as const;
  const options = panel === 'missing' ? missing : send;
  const active = options.find(({ row }) => row.batchId === selectedId) ?? options[0];
  const assignment = active?.row.assignment;

  return (
    <>
      <section aria-label="今日需我处理"
        className="rounded-[6px] border border-t-2 border-[var(--border-default)] border-t-[var(--brand)] bg-[var(--bg-surface)] px-4 py-3 sm:px-5">
        <h2 className="mb-2 font-serif text-[16px] font-semibold">今日需我处理</h2>
        <div className="grid grid-cols-2 gap-y-2 md:grid-cols-4">
          {groups.map((group) => {
            const action = 'panel' in group ? group.panel : null;
            const { label, tasks } = group;
            const enabled = complete && tasks.length > 0;
            const Icon = action ? ChevronDown : ArrowRight;
            return (
              <button key={label} type="button" disabled={!enabled}
                aria-expanded={action ? enabled && action === panel : undefined}
                onClick={() => {
                  if (action) {
                    setSelectedId('');
                    setPanel(panel === action ? null : action);
                  } else {
                    navigate(`/batches/${tasks[0].row.batchId}${label === '待核分' ? '/review' : ''}`);
                  }
                }}
                className={cn(
                  'flex flex-col items-start gap-1 border-[var(--border-default)] px-3 py-1 text-left text-xs text-[var(--brand)] even:border-l md:border-l md:first:border-0 md:px-5',
                  'enabled:cursor-pointer enabled:hover:bg-[var(--bg-subtle)] disabled:text-[var(--ink-muted)]',
                )}>
                <span>{label}</span>
                <span className="flex w-full items-baseline gap-1.5">
                  <strong className="font-mono-data text-[length:var(--type-kpi-size)] leading-[1.1] tabular-nums">
                    {complete ? tasks.length : '—'}
                  </strong>
                  项
                  {enabled && <Icon className="ml-auto size-4 self-center" aria-hidden="true" />}
                </span>
              </button>
            );
          })}
        </div>
        {complete && panel && assignment && (
          <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-[var(--border-default)] pt-3 text-xs">
            {options.length > 1 ? (
              <Select aria-label="选择待办作业" value={active.row.batchId} onChange={(e) => setSelectedId(e.target.value)}
                className="max-w-full rounded-[4px] border border-[var(--border-strong)] bg-white p-2">
                {options.map(({ row }) => <option key={row.batchId} value={row.batchId}>{row.assignment?.className} · {row.title}</option>)}
              </Select>
            ) : (
              <Link className="font-medium text-[var(--brand)] hover:underline" to={`/batches/${assignment.batchId}`}>
                {assignment.className} · {assignment.title}
              </Link>
            )}
            <AssignmentPanel key={assignment.id} panel={panel} assignment={assignment} />
          </div>
        )}
      </section>
      {running.length > 0 && (
        <section aria-label="AI 正在批改中"
          className="max-h-28 space-y-1.5 overflow-y-auto rounded-[6px] bg-[var(--bg-subtle)] px-4 py-2 text-xs text-[var(--ink-muted)]">
          {running.map(({ row, meta }) => {
            const done = Math.max(row.batch?.counts.done ?? 0, row.assignment?.counts.gradedCount ?? 0);
            const total = Math.max(row.batch?.counts.total ?? 0, done + meta.runningCount);
            return (
              <div key={row.batchId} data-slot="batch-running-progress" className="flex items-center gap-3">
                <span>AI 正在批改中</span>
                <Link className="min-w-0 flex-1 truncate hover:underline" to={`/batches/${row.batchId}`}>{row.title}</Link>
                <progress aria-label={row.title} value={done} max={total}
                  className="h-1 w-1/4 appearance-none overflow-hidden rounded-[3px] [&::-webkit-progress-bar]:bg-[var(--border-default)] [&::-webkit-progress-value]:bg-[var(--ink-muted)]" />
                <span className="font-mono-data tabular-nums">{done}/{total}</span>
              </div>
            );
          })}
        </section>
      )}
    </>
  );
}
