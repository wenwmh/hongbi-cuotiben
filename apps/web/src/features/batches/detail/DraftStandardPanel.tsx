import { RotateCw, Pencil, FileCode2 } from 'lucide-react';
import { formatScore } from '@/lib/format';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { Badge, Button, Card } from '@/components/ui/primitives';
import type { useBatchPapers } from './useBatchPapers';
import type { useDraftStandard } from './useDraftStandard';
import type { LoadedBatch } from './useBatchDetail';

export function DraftStandardPanel({ detail, papers, draft }: {
  detail: LoadedBatch;
  papers: ReturnType<typeof useBatchPapers>;
  draft: ReturnType<typeof useDraftStandard>;
}) {
  const { batch, summary } = detail;
  const { solveAnchorLock, promoteDraftLock, solveAnchorMutation, promoteDraftPaperMutation } = papers;
  const { openDraftEditor } = draft;
  return (
    <>
      {!batch.paper &&
        (Boolean(batch.draftStandard) ||
          (batch.solveBeforeGrade &&
            !batch.referenceText.trim() &&
            batch.referenceFiles.length === 0)) && (
        <Card className="space-y-2.5 border-[var(--border-default)] bg-[var(--bg-surface)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-[var(--ink-primary)]">
                本批共享参考答案与评分标准
              </span>
              {batch.draftStandard?.status === 'solving' ? (
                <Badge tone="info" pulse>
                  正在独立求解定锚…
                </Badge>
              ) : batch.draftStandard?.status === 'ready' ? (
                <Badge tone="correct">
                  已定锚 · {batch.draftStandard.questions.length} 题 · 共{' '}
                  {formatScore(
                    batch.draftStandard.questions.reduce((acc, q) => acc + q.maxScore, 0),
                  )}{' '}
                  分
                </Badge>
              ) : batch.draftStandard?.status === 'failed' ? (
                <Badge tone="wrong">定锚失败</Badge>
              ) : !batch.classId && summary.done > 0 ? (
                <Badge tone="neutral">未启用定锚标准</Badge>
              ) : (
                <Badge tone="neutral">待首卷自动定锚</Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
                disabled={
                  batch.draftStandard?.status === 'solving' ||
                  batch.submissions.length === 0 ||
                  solveAnchorMutation.isPending ||
                  solveAnchorLock.locked
                }
                loading={solveAnchorMutation.isPending || solveAnchorLock.locked}
                onClick={() => solveAnchorLock.trigger(() => solveAnchorMutation.mutate(batch.id))}
              >
                <RotateCw className="h-3.5 w-3.5" />
                {batch.draftStandard?.status === 'ready' ? '重新定锚求解' : '立即独立求解定锚'}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
                disabled={batch.draftStandard?.status === 'solving'}
                onClick={openDraftEditor}
              >
                <Pencil className="h-3.5 w-3.5" />
                查看 / 编辑草稿标准
              </Button>
              {batch.draftStandard?.status === 'ready' &&
                batch.draftStandard.questions.length > 0 &&
                summary.done > 0 && (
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
          {batch.draftStandard?.status === 'failed' && batch.draftStandard.error ? (
            <ErrorDiagnosticPanel
              error={batch.draftStandard.error}
              submissionLabel={`${batch.title} · 共享标准`}
              variant="inline"
            />
          ) : (
            <p className="text-xs text-[var(--ink-secondary)]">
              {batch.draftStandard?.status === 'ready'
                ? '全班后续答卷与单题重批均将复用这份共享答案与采分点；可随时调整并保存到试卷库。'
                : !batch.classId && summary.done > 0
                  ? '本批已直接完成批改，未启用共享定锚标准；如需统一后续答卷口径，可点击「立即独立求解定锚」或手动编辑草稿标准。'
                  : '上传首份答卷时将自动忽略学生笔迹独立求解建立共享标准，确保全班评分标准一致。'}
            </p>
          )}
        </Card>
      )}
    </>
  );
}
