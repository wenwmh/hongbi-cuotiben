import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { BatchDetail } from '@hongbi/schema';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { Card, Button } from '@/components/ui/primitives';
import { requestJson } from '@/lib/api';
import { claimSubmission } from '@/lib/internalGradingApi';
import { formatPercent } from '@/lib/format';
import { invalidateBatchAndAssignmentCaches } from './gradeCache';

interface Gate {
  canGenerate: boolean;
  blockers: { submissionId: string; resultId?: string; reason?: string; label: string; questionNo: string; reviewState: string }[];
}
interface Stat {
  applicableCount: number;
  affectedStudents: number;
  errorRate: number;
  fullScoreRate: number;
}
interface Report {
  questions: (Stat & { questionNo: string })[];
  topics: (Stat & { topic: string })[];
}

export function reportGate(batch?: BatchDetail) {
  return (batch as (BatchDetail & { reportGate?: Gate }) | undefined)?.reportGate;
}

export function ReportBlockers({ gate, batchId }: { gate: Gate; batchId: string }) {
  const queryClient = useQueryClient();
  const [busySubId, setBusySubId] = useState<string | null>(null);

  const dismissAnomaly = async (submissionId: string) => {
    if (busySubId) return;
    setBusySubId(submissionId);
    try {
      await claimSubmission(submissionId, { dismissAnomalies: true });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId, 'report'] });
      toast.success('已核销越界/重号异常告警');
    } catch (err) {
      toast.error((err as Error)?.message || '解除异常告警失败');
    } finally {
      setBusySubId(null);
    }
  };

  return <div>
    <p>还有 {gate.blockers.length} 项需要处理，完成后可生成讲评报告。</p>
    <ul className="mt-2 space-y-1.5">{gate.blockers.map((item, index) => {
      const base = '/batches/' + batchId;
      const target = item.submissionId ? base + '/submissions/' + encodeURIComponent(item.submissionId)
        + (item.resultId ? '?resultId=' + encodeURIComponent(item.resultId) : '') : base;
      return <li key={index} className="flex flex-wrap items-center gap-2">
        <Link className="text-[var(--brand-ink)] underline" to={target}>
          {item.label || '批次详情'}{item.questionNo && ' 第 ' + item.questionNo + ' 题'} · {item.reason || '待处理'}
        </Link>
        {item.reviewState === 'anomaly_pending' && item.submissionId && (
          <Button
            size="sm"
            variant="secondary"
            loading={busySubId === item.submissionId}
            disabled={busySubId !== null && busySubId !== item.submissionId}
            onClick={() => void dismissAnomaly(item.submissionId)}
          >
            已核对原卷，忽略异常
          </Button>
        )}
      </li>;
    })}</ul>
  </div>;
}

export function BatchReport({ batchId, gate }: { batchId: string; gate: Gate }) {
  const report = useQuery({
    queryKey: ['batch', batchId, 'report'],
    queryFn: () => requestJson<Report>('/batches/' + encodeURIComponent(batchId) + '/report'),
    enabled: gate.canGenerate,
    retry: false,
  });
  return <Card className="space-y-3 p-5">
    <h3 className="font-semibold">讲评报告</h3>
    {!gate.canGenerate ? <>
      <ReportBlockers gate={gate} batchId={batchId} />
      <Link className="desk-primary" to={'/batches/' + batchId + '/review'}>进入人工复核台</Link>
    </> : report.isError ? <div role="alert">
      讲评报告加载失败　<Button size="sm" onClick={() => void report.refetch()}>重试</Button>
    </div> : !report.data ? <p>正在生成讲评报告…</p> :
      [report.data.topics, report.data.questions].map((rows, index) => rows.length > 0 &&
        <table key={index} className="w-full table-fixed text-right text-xs sm:text-sm">
          <thead><tr>
            <th className="text-left">{index ? '题号' : '知识点'}</th>
            <th>有效作答</th><th>失分人数</th><th>失分率</th><th>满分率</th>
          </tr></thead>
          <tbody>{rows.map((row) => {
            const label = 'topic' in row ? row.topic : '第 ' + row.questionNo + ' 题';
            return <tr key={label} className="border-t border-[var(--border-default)]">
              <th className="break-all py-2 text-left font-medium">{label}</th>
              <td>{row.applicableCount}</td><td>{row.affectedStudents}</td>
              <td>{formatPercent(row.errorRate)}</td><td>{formatPercent(row.fullScoreRate)}</td>
            </tr>;
          })}</tbody>
        </table>)}
  </Card>;
}
