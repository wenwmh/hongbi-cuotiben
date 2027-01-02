import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, FileCode2, Pencil, RotateCw } from 'lucide-react';
import { confirmDraftStandard } from '@/lib/internalGradingApi';
import { formatScore } from '@/lib/format';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { Badge, Button, Card } from '@/components/ui/primitives';
import { useToast } from '@/app/providers';
import type { useBatchPapers } from './useBatchPapers';
import type { useDraftStandard } from './useDraftStandard';
import type { LoadedBatch } from './useBatchDetail';

export function DraftStandardPanel({ detail, papers, draft }: {
  detail: LoadedBatch;
  papers: ReturnType<typeof useBatchPapers>;
  draft: ReturnType<typeof useDraftStandard>;
}) {
  const client = useQueryClient();
  const { push } = useToast();
  const { batch, summary } = detail;
  const { solveAnchorLock, promoteDraftLock, solveAnchorMutation, promoteDraftPaperMutation } = papers;
  const { openDraftEditor } = draft;
  const ds = batch.draftStandard;
  const blockers = ds?.anchorBlockers ?? [];
  const unconfirmedQuestions = (ds?.questions ?? []).filter(
    (q) => q.answerSource === 'ai_generated' || q.teacherConfirmed === false,
  );
  const needsConfirmation =
    ds?.status === 'needs_confirmation' ||
    blockers.length > 0 ||
    (ds?.status === 'ready' && unconfirmedQuestions.length > 0 && summary.done === 0);

  const confirmAnchor = useMutation({
    mutationFn: () => confirmDraftStandard(batch.id),
    onSuccess: async (res) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['batch', batch.id] }),
        client.invalidateQueries({ queryKey: ['batches'] }),
        client.invalidateQueries({ queryKey: ['submission'] }),
      ]);
      const woken = res.wokenSubmissions ?? res.queuedSubmissions ?? 0;
      push(
        woken
          ? `已确认标答并恢复批改（${woken} 份入队）`
          : '已确认共享标准答案，可继续批改',
        'success',
      );
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  if (
    batch.paper ||
    (!ds &&
      !(batch.solveBeforeGrade && !(batch.referenceText ?? '').trim() && (batch.referenceFiles?.length ?? 0) === 0))
  ) {
    return null;
  }

  return (
    <Card
      data-slot="draft-standard-panel"
      className={
        needsConfirmation
          ? 'space-y-2.5 border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/45 p-4'
          : 'space-y-2.5 border-[var(--border-default)] bg-[var(--bg-surface)] p-4'
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-[var(--ink-primary)]">
            本批共享参考答案与评分标准
          </span>
          {ds?.status === 'solving' ? (
            <Badge tone="info" pulse>正在独立求解定锚…</Badge>
          ) : needsConfirmation ? (
            <Badge tone="review">
              待确认标答 · {blockers.length || unconfirmedQuestions.length} 题需核对
            </Badge>
          ) : ds?.status === 'ready' ? (
            <Badge tone="correct">
              已定锚 · {ds.questions.length} 题 · 共{' '}
              {formatScore(ds.questions.reduce((acc, q) => acc + q.maxScore, 0))} 分
            </Badge>
          ) : ds?.status === 'failed' ? (
            <Badge tone="wrong">定锚失败</Badge>
          ) : !batch.classId && summary.done > 0 ? (
            <Badge tone="neutral">未启用定锚标准</Badge>
          ) : (
            <Badge tone="neutral">待首卷自动定锚</Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {needsConfirmation && (
            <Button
              size="sm"
              variant="brand"
              className="max-sm:min-h-[40px]"
              loading={confirmAnchor.isPending}
              onClick={() => confirmAnchor.mutate()}
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              确认标答并继续批改
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            disabled={
              ds?.status === 'solving' ||
              batch.submissions.length === 0 ||
              solveAnchorMutation.isPending ||
              solveAnchorLock.locked
            }
            loading={solveAnchorMutation.isPending || solveAnchorLock.locked}
            onClick={() => solveAnchorLock.trigger(() => solveAnchorMutation.mutate(batch.id))}
          >
            <RotateCw className="h-3.5 w-3.5" />
            {ds?.status === 'ready' ? '重新定锚求解' : '立即独立求解定锚'}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            disabled={ds?.status === 'solving'}
            onClick={openDraftEditor}
          >
            <Pencil className="h-3.5 w-3.5" />
            查看 / 编辑草稿标准
          </Button>
          {ds?.status === 'ready' && ds.questions.length > 0 && summary.done > 0 && (
            <Button
              size="sm"
              variant="primary"
              className="max-sm:min-h-[40px]"
              disabled={promoteDraftPaperMutation.isPending || promoteDraftLock.locked}
              loading={promoteDraftPaperMutation.isPending || promoteDraftLock.locked}
              onClick={() =>
                promoteDraftLock.trigger(() =>
                  promoteDraftPaperMutation.mutate({
                    targetBatchId: batch.id,
                    title: `${batch.title} · 标准试卷`,
                  }),
                )
              }
            >
              <FileCode2 className="h-3.5 w-3.5" />
              一键固化为标准试卷
            </Button>
          )}
        </div>
      </div>

      {ds?.status === 'failed' && ds.error ? (
        <ErrorDiagnosticPanel error={ds.error} submissionLabel={`${batch.title} · 共享标准`} variant="inline" />
      ) : needsConfirmation ? (
        <div className="space-y-1.5 text-xs text-[var(--ink-primary)]">
          <p className="flex items-center gap-1.5 text-[var(--verdict-review)]">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>
              开批前检测到冲突或待确认答案，请核对草稿标准后点击「确认标答并继续批改」：
            </span>
          </p>
          <ul className="list-disc space-y-0.5 pl-5 text-[var(--ink-secondary)]">
            {blockers.length > 0
              ? blockers.slice(0, 6).map((b, idx) => (
                  <li key={`${b.questionNo}-${idx}`}>
                    第 {b.questionNo} 题：{b.reason}
                  </li>
                ))
              : unconfirmedQuestions.slice(0, 6).map((q) => (
                  <li key={q.no}>
                    第 {q.no} 题：{q.answerSource === 'ai_generated' ? 'AI 拟定答案待确认' : '尚未教师确认'}
                  </li>
                ))}
          </ul>
        </div>
      ) : (
        <p className="text-xs text-[var(--ink-secondary)]">
          {ds?.status === 'ready'
            ? '全班后续答卷与单题重批均将复用这份共享答案与采分点；可随时调整并保存到试卷库。'
            : !batch.classId && summary.done > 0
              ? '本批已直接完成批改，未启用共享定锚标准；如需统一后续答卷口径，可点击「立即独立求解定锚」或手动编辑草稿标准。'
              : '上传首份答卷时将自动忽略学生笔迹独立求解建立共享标准，确保全班评分标准一致。'}
        </p>
      )}
    </Card>
  );
}
