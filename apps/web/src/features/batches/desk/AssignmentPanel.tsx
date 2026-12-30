import { useQuery } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import { useToast } from '@/app/providers';
import { Button } from '@/components/ui/primitives';
import { assignmentsApi, type AssignmentSummaryView } from '@/lib/assignmentsApi';
import { formatDateTime } from '@/lib/format';
import { computeAssignmentRosterStats, useOnlineAssignmentActions } from '../BatchOnlineAssignmentSection';

type Panel = 'send' | 'missing';

export function AssignmentPanel({ assignment, panel }: { assignment: AssignmentSummaryView; panel: Panel }) {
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
