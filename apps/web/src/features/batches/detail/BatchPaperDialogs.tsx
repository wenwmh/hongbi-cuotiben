import { useNavigate } from 'react-router-dom';
import { Button, DialogActionBar, Field, ModalDialog, Select, Spinner } from '@/components/ui/primitives';
import { useToast } from '@/app/providers';
import { PromotePaperModal } from '../PromotePaperModal';
import type { useBatchPapers } from './useBatchPapers';
import type { LoadedBatch } from './useBatchDetail';

export function BatchPaperDialogs({ detail, papers }: {
  detail: LoadedBatch;
  papers: ReturnType<typeof useBatchPapers>;
}) {
  const { push } = useToast();
  const navigate = useNavigate();
  const { meQuery, batch } = detail;
  const {
    linkPaperOpen, setLinkPaperOpen, promoteModalOpen, setPromoteModalOpen, linkPaperId,
    setLinkPaperId, linkPaperFieldError, setLinkPaperFieldError, linkPaperFormError,
    setLinkPaperFormError, linkPaperLock, papersQuery, linkPaperMutation,
  } = papers;
  const linkablePapers = (papersQuery.data ?? []).filter(
    (p) => p.status === 'done' && p.ownerId === batch.ownerId,
  );
  return (
    <>
      <PromotePaperModal
        open={promoteModalOpen}
        onOpenChange={setPromoteModalOpen}
        batchId={batch.id}
        batchTitle={batch.title}
        hasDraftStandard={Boolean(
          batch.draftStandard?.status === 'ready' && batch.draftStandard.questions.length > 0,
        )}
        onPromoted={(res) => {
          if (res.mode === 'extract') {
            push(`已开始提取「${res.paper.title}」，完成后将为本批次错题自动关联原题`, 'success', {
              action: {
                label: '查看提取进度',
                onClick: () => navigate(`/papers/${res.paper.id}`),
              },
            });
          } else {
            push(`已存为待入库草稿卷（共 ${res.questionCount} 题）并关联 ${res.matched} 条答题记录`, 'success', {
              action: {
                label: '去校对试卷',
                onClick: () => navigate(`/papers/${res.paper.id}`),
              },
            });
          }
        }}
      />
      <ModalDialog
        open={linkPaperOpen}
        preventClose={linkPaperMutation.isPending || linkPaperLock.locked}
        onOpenChange={(open) => {
          if (!open && (linkPaperMutation.isPending || linkPaperLock.locked)) return;
          setLinkPaperOpen(open);
          if (!open) {
            setLinkPaperFieldError(undefined);
            setLinkPaperFormError(undefined);
          }
        }}
        title="按题号关联试卷"
        description="选择一份已完成提取的试卷。系统会按题号为本批次的答卷和错题关联原题与配图。"
        footer={
          <DialogActionBar error={linkPaperFormError}>
            <Button
              variant="secondary"
              disabled={linkPaperMutation.isPending || linkPaperLock.locked}
              onClick={() => {
                setLinkPaperOpen(false);
                setLinkPaperFieldError(undefined);
                setLinkPaperFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="batch-link-paper-form"
              variant="primary"
              disabled={papersQuery.isLoading || linkablePapers.length === 0}
              loading={linkPaperMutation.isPending || linkPaperLock.locked}
            >
              确认关联
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="batch-link-paper-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (linkPaperLock.lockedRef.current) return;
            if (!linkPaperId) {
              setLinkPaperFieldError('请选择要关联的试卷');
              setLinkPaperFormError(undefined);
              window.setTimeout(() => document.getElementById('batch-link-paper-select')?.focus(), 0);
              return;
            }
            setLinkPaperFieldError(undefined);
            setLinkPaperFormError(undefined);
            linkPaperLock.trigger(() => linkPaperMutation.mutate());
          }}
          className="space-y-4"
        >
          {papersQuery.isLoading ? (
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
            <Field id="batch-link-paper-select" label="选择要关联的试卷" required error={linkPaperFieldError}>
              <Select
                aria-label="选择要关联的试卷"
                value={linkPaperId}
                onChange={(e) => {
                  setLinkPaperId(e.target.value);
                  if (linkPaperFieldError) setLinkPaperFieldError(undefined);
                }}
              >
                <option value="">请选择试卷…</option>
                {linkablePapers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                    {p.subject ? ` · ${p.subject}` : ''}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {meQuery.data?.role === 'admin' && batch.ownerId !== meQuery.data.id && (
            <p className="text-xs text-[var(--ink-muted)]">仅显示与该批次归属同一教师的试卷。</p>
          )}
        </form>
      </ModalDialog>
    </>
  );
}
