import { ListChecks, Copy } from 'lucide-react';
import { formatDateTime, formatPercent, formatQuestionHeading } from '@/lib/format';
import { Badge, Button, Card } from '@/components/ui/primitives';
import type { useBatchLecture } from './useBatchLecture';
import type { LoadedBatch } from './useBatchDetail';

export function BatchSummary({ detail, lecture }: {
  detail: LoadedBatch;
  lecture: ReturnType<typeof useBatchLecture>;
}) {
  const { batch, gate, summary } = detail;
  const summaryBlocked = gate?.canGenerate === false;
  const { summaryLock, generateSummaryMutation, copySummaryMarkdown } = lecture;
  return (
    <Card className="space-y-3 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-display text-sm font-semibold text-[var(--ink-primary)]">
            AI 全班讲评总结
          </h3>
          <p className="text-xs text-[var(--ink-muted)]">
            {batch.aiSummary && !summaryBlocked
              ? `生成于 ${formatDateTime(batch.aiSummary.generatedAt)}`
              : '基于全班高频错题与典型错因自动生成讲评提纲'}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {!summaryBlocked && batch.aiSummary && (
            <Button size="sm" variant="secondary" onClick={() => void copySummaryMarkdown()}>
              <Copy className="h-3.5 w-3.5" />
              复制讲评稿
            </Button>
          )}
          <Button
            size="sm"
            variant="brand"
            disabled={
              summaryBlocked || summary.done === 0 ||
              generateSummaryMutation.isPending ||
              summaryLock.locked
            }
            loading={generateSummaryMutation.isPending || summaryLock.locked}
            onClick={() => !summaryBlocked && summaryLock.trigger(() => generateSummaryMutation.mutate())}
          >
            <ListChecks className="h-3.5 w-3.5" />
            {batch.aiSummary ? '重新生成总结' : 'AI 总结全班'}
          </Button>
        </div>
      </div>

      {summaryBlocked && <p role="status" className="text-xs text-[var(--verdict-wrong)]">
        请先处理讲评报告列出的 {gate.blockers.length} 项待处理问题，再生成 AI 全班总结。
      </p>}
      {!summaryBlocked && batch.aiSummary ? (
        <div className="space-y-3 text-xs">
          <p className="rounded-md bg-[var(--bg-subtle)] p-3 leading-relaxed text-[var(--ink-primary)]">
            {batch.aiSummary.overview}
          </p>
          {batch.aiSummary.weakQuestions.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-semibold text-[var(--ink-secondary)]">重点讲评题目</p>
              <div className="space-y-1.5">
                {batch.aiSummary.weakQuestions.map((w, i) => (
                  <div
                    key={`${w.questionNo}-${i}`}
                    className="rounded border border-[var(--border-default)] px-2.5 py-2"
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-mono-data font-semibold text-[var(--brand)]">
                        {formatQuestionHeading(w.questionNo)}
                      </span>
                      {w.errorRate !== undefined && (
                        <Badge tone="wrong">失分率 {formatPercent(w.errorRate)}</Badge>
                      )}
                    </div>
                    <p className="mt-1 text-[var(--ink-primary)]">错因：{w.issue}</p>
                    <p className="mt-0.5 text-[var(--ink-muted)]">讲评切入：{w.advice}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
          {batch.aiSummary.attentionStudents.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-semibold text-[var(--ink-secondary)]">重点关注学生</p>
              <ul className="divide-y divide-[var(--border-default)] rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)]">
                {batch.aiSummary.attentionStudents.map((st, i) => (
                  <li key={i} className="flex items-start justify-between gap-3 px-3 py-1.5 text-xs">
                    <span className="shrink-0 font-medium text-[var(--ink-primary)]">{st.label}</span>
                    <span className="text-right text-[var(--ink-secondary)]">{st.reason}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {batch.aiSummary.teachingAdvice.length > 0 && (
            <ul className="list-disc space-y-1 pl-4 text-[var(--ink-secondary)]">
              {batch.aiSummary.teachingAdvice.map((tip, i) => (
                <li key={i}>{tip}</li>
              ))}
            </ul>
          )}
        </div>
      ) : !summaryBlocked && (
        <p className="py-6 text-center text-xs text-[var(--ink-muted)]">
          {summary.done > 0
            ? '点击右上角「AI 总结全班」，提炼全班高频失分题、典型错因与课堂讲评建议。'
            : '等待至少 1 份答卷批改完成后即可生成全班讲评总结。'}
        </p>
      )}
    </Card>
  );
}
