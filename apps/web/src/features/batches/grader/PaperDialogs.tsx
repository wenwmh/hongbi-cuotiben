import { formatQuestionHeading } from '@/lib/format';
import { PromotePaperModal } from '../PromotePaperModal';
import { Button, DialogActionBar, Field, ModalDialog, Select, Spinner } from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function PaperDialogs({ model }: { model: GradeWorkspaceModel }) {
  const { navigate, push } = model.route;
  const {
    deleteTarget, setDeleteTarget, deleteError, setDeleteError, deleteLock, promoteOpen, setPromoteOpen,
    linkPaperOpen, setLinkPaperOpen, linkPaperId, setLinkPaperId, linkPaperFormError,
    setLinkPaperFormError, linkPaperLock,
  } = model.dialogs;
  const { batch, results } = model.data;
  const { linkPapersQuery, linkablePapers, linkPaperMutation } = model.grading;
  const { deleteResultMutation } = model.edits;
  const { submission } = model;

  return (
    <>
      {/* 删除幽灵题确认（Radix AlertDialog，默认焦点在取消） */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(v) => {
          if (!v && (deleteResultMutation.isPending || deleteLock.locked)) return;
          if (!v) {
            setDeleteTarget(null);
            setDeleteError(undefined);
          }
        }}
        title={`删除${formatQuestionHeading(deleteTarget?.questionNo)}`}
        description="删除多余或误识别题目后，将自动重算本卷总分并清理对应自动错题，此操作不可撤销。"
        confirmLabel="确认删除"
        loading={deleteResultMutation.isPending || deleteLock.locked}
        error={deleteError}
        onConfirm={() => {
          if (!deleteTarget) return;
          setDeleteError(undefined);
          deleteLock.trigger(() =>
            deleteResultMutation.mutate({
              id: deleteTarget.id,
              targetSubmissionId: submission.id,
            }),
          );
        }}
      />

      {/* 沉淀进题库（高保真提取入库 / 快速存为待入库草稿卷） */}
      {batch && promoteOpen && (
        <PromotePaperModal
          open={promoteOpen}
          onOpenChange={setPromoteOpen}
          batchId={batch.id}
          batchTitle={batch.title}
          submissionId={submission.id}
          hasDraftStandard={Boolean(
            batch.draftStandard?.status === 'ready' && batch.draftStandard.questions.length > 0,
          )}
          questionCountHint={results.length}
          onPromoted={(res) => {
            if (res.mode === 'extract') {
              push(`已启动「${res.paper.title}」高保真结构化提取，完成后将自动回绑升级全部错题`, 'success', {
                action: {
                  label: '查看提取进度',
                  onClick: () => navigate(`/papers/${res.paper.id}`),
                },
              });
            } else {
              push(`已存为待入库草稿卷（共 ${res.questionCount} 题）并关联本批次`, 'success', {
                action: {
                  label: '去校对转正',
                  onClick: () => navigate(`/papers/${res.paper.id}`),
                },
              });
            }
          }}
        />
      )}

      {/* 纯答题卡一键关联题库试卷弹窗 */}
      {linkPaperOpen && (
        <ModalDialog
          open={linkPaperOpen}
          preventClose={linkPaperMutation.isPending || linkPaperLock.locked}
          onOpenChange={(open) => {
            if (!open && (linkPaperMutation.isPending || linkPaperLock.locked)) return;
            setLinkPaperOpen(open);
            if (!open) setLinkPaperFormError(undefined);
          }}
          title="关联题库试卷"
          description="关联原卷后系统将直接复用题库题干与高清配图，并支持一键重批提升纯答题卡判分精度。"
          footer={
            <DialogActionBar error={linkPaperFormError}>
              <Button
                variant="secondary"
                disabled={linkPaperMutation.isPending || linkPaperLock.locked}
                onClick={() => setLinkPaperOpen(false)}
              >
                取消
              </Button>
              <Button
                variant="brand"
                disabled={!linkPaperId || linkPapersQuery.isLoading || linkablePapers.length === 0}
                loading={linkPaperMutation.isPending || linkPaperLock.locked}
                onClick={() => {
                  if (!linkPaperId) return;
                  setLinkPaperFormError(undefined);
                  linkPaperLock.trigger(() => linkPaperMutation.mutate());
                }}
              >
                确认关联试卷
              </Button>
            </DialogActionBar>
          }
        >
          <div className="space-y-3">
            {linkPapersQuery.isLoading ? (
              <div className="flex items-center gap-2 text-xs text-[var(--ink-muted)]">
                <Spinner />
                正在加载试卷库…
              </div>
            ) : linkablePapers.length === 0 ? (
              <div className="space-y-2 text-xs text-[var(--ink-secondary)]">
                <p>暂无可关联的试卷。请先在试卷库上传空白试卷，完成提取后再回来关联。</p>
                <Button size="sm" variant="secondary" onClick={() => navigate('/papers?tab=papers')}>
                  前往试卷库
                </Button>
              </div>
            ) : (
              <Field label="选择目标试卷" required>
                <Select
                  aria-label="选择目标试卷"
                  value={linkPaperId}
                  onChange={(e) => setLinkPaperId(e.target.value)}
                >
                  <option value="">请选择已完成的试卷…</option>
                  {linkablePapers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                      {p.sourceKind === 'draft' ? '（草稿卷）' : ''}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
          </div>
        </ModalDialog>
      )}
    </>
  );
}
