import { useMutation } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { getPoolStatusMeta } from '@/lib/format';
import { ModalDialog } from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { AssemblePaperModal } from '@/components/AssemblePaperModal';
import { RedrawFigureModal } from '@/components/RedrawFigureModal';
import { PoolPhotoCaptureDialog } from '../papers/QuestionPoolWorkbench';
import { patchPoolLists, refreshSharedQuestion } from '../papers/libraryCache';
import { QuestionReferences } from '../papers/QuestionActions';
import { QuestionDeleteDialog } from '../papers/QuestionDeleteDialog';
import { Question, EditQuestion } from './Question';
import { evidencePanels, isMissingFigure, type BankQuestion } from './catalog';
import { paperEditorPath } from './usePaperList';
import type { BankState } from './useBank';

export function BankDialogs({ bank }: { bank: BankState }) {
  const {
    papers,
    selectedMap,
    setSelectedMap,
    client,
    navigate,
    push,
    editing,
    setEditing,
    photo,
    setPhoto,
    quick,
    setQuick,
    review,
    setReview,
    redraw,
    setRedraw,
    redrawTrigger,
    search,
    redraws,
    items,
    manage,
    ready,
    deleting,
    verifying,
    update,
    applyRedraw,
  } = bank;
  const approve = useMutation({
    mutationFn: async (q: BankQuestion) => {
      if (!q.updatedAt?.trim()) throw new Error('缺少题图版本，请刷新后重新核对。');
      const patch = { editMode: 'errata' as const, vectorReviewed: true, expectedUpdatedAt: q.updatedAt };
      const result = await api.updatePoolQuestion(q.id, patch);
      return 'question' in result ? result.question : result;
    },
    onSuccess: (row) => {
      patchPoolLists(client, row.id, row);
      update(row);
      refreshSharedQuestion(client);
      setReview(undefined);
      push('矢量图已审核', 'success');
    },
    onError: (error) => {
      refreshSharedQuestion(client);
      push(
        (error as { status?: number }).status === 412
          ? '题图已变更，请重新打开并核对最新题图。'
          : error.message,
        'error',
      );
    },
  });
  return (
    <>
      {editing && (
        <EditQuestion
          q={editing === 'new' ? undefined : editing}
          close={() => setEditing(undefined)}
          update={update}
        />
      )}
      <PoolPhotoCaptureDialog
        open={photo}
        onOpenChange={setPhoto}
        papers={papers}
        onCreated={() => refreshSharedQuestion(client)}
      />
      <AssemblePaperModal
        open={quick}
        onOpenChange={setQuick}
        items={ready.map((q) => ({ ...q, questionId: q.id }))}
        defaultTitle={'精选练习卷（' + ready.length + ' 题）'}
        onAssembled={(res) => {
          refreshSharedQuestion(client);
          setSelectedMap(new Map());
          push('已生成「' + res.paper.title + '」（共 ' + res.questions.length + ' 题）', 'success', {
            action: { label: '编辑试卷', onClick: () => navigate(paperEditorPath(res.paper.id, bank.classId)) },
          });
        }}
      />
      {review && (
        <ModalDialog
          open
          title="审矢量图"
          preventClose={approve.isPending}
          onClose={() => setReview(undefined)}
        >
          <div className="hb-work hb-stack">
            <Question q={review} />
            {evidencePanels(review).map(({ key, label }) => (
              <details key={key}>
                <summary>{label}原卷裁片（仅供教师核对）</summary>
                <img
                  loading="lazy"
                  src={'/api/assets/' + key.split('/').map(encodeURIComponent).join('/')}
                  alt={label + '原卷证据裁片'}
                  className="max-h-80 max-w-full"
                />
              </details>
            ))}
            {isMissingFigure(review) && <p className="hb-risk">请先重绘缺失的矢量图，或打开引用试卷重框。</p>}
            <QuestionReferences question={review} open={review.usageCount > 0} />
            <div className="hb-row">
              <button
                className="hb-btn"
                disabled={approve.isPending}
                onClick={() => {
                  setReview(undefined);
                  setRedraw(review);
                }}
              >
                重新绘制
              </button>
              {review.pendingVector ? (
                <button
                  className="hb-btn hb-primary"
                  disabled={approve.isPending || isMissingFigure(review)}
                  onClick={() => approve.mutate(review)}
                >
                  核对无误，确认矢量图
                </button>
              ) : (
                review.poolStatus === 'candidate' && (
                  <button
                    className="hb-btn hb-primary"
                    disabled={isMissingFigure(review)}
                    onClick={() => {
                      manage.verify(review);
                      setReview(undefined);
                    }}
                  >
                    核对无误，确认入库
                  </button>
                )
              )}
            </div>
          </div>
        </ModalDialog>
      )}
      <RedrawFigureModal
        targetId={redraw?.id}
        title={redraw?.usageCount ? 'AI 矢量重绘配图（将同步更新引用试卷与关联错题配图）' : 'AI 矢量重绘配图'}
        returnFocus={() => (redrawTrigger.current?.isConnected ? redrawTrigger.current : search.current)}
        open={!!redraw}
        onOpenChange={(open) => {
          if (!open) setRedraw(undefined);
        }}
        initialFigureKind={redraw?.figureKind}
        onSubmit={(id, input, signal) => api.redrawPoolQuestionFigure(id, input, { signal })}
        onBackgroundStart={(task) => redraws.start(task, applyRedraw)}
        onSuccess={applyRedraw}
      />
      <QuestionDeleteDialog
        open={deleting}
        rows={deleting ? manage.plan!.targets : []}
        allPageItems={items}
        busySkipped={deleting ? manage.plan!.skipped : []}
        inBasketIds={new Set(selectedMap.keys())}
        onCloseAutoFocus={manage.onCloseAutoFocus}
        onCancel={manage.cancel}
        onConfirm={manage.confirmDelete}
      />
      <ConfirmDialog
        open={verifying}
        onCloseAutoFocus={manage.onCloseAutoFocus}
        onOpenChange={(open) => {
          if (!open) manage.cancel();
        }}
        title={'确认将 ' + (manage.plan?.targets.length ?? 0) + ' 道题入库？'}
        description="以下待确认题目将标记为已入库，已有试卷的内容和分值保持原样。"
        tone="brand"
        confirmLabel="确认入库"
        onConfirm={manage.confirmVerify}
      >
        {verifying &&
          manage.plan?.skipped.map((q) => (
            <p key={q.id}>
              已跳过「{q.stemLatex}」· {getPoolStatusMeta(q.poolStatus).label}
            </p>
          ))}
        {verifying &&
          manage.plan?.targets.map((q) => (
            <p key={q.id}>
              本页第 {items.findIndex((item) => item.id === q.id) + 1} 题 · {q.stemLatex}
            </p>
          ))}
      </ConfirmDialog>
    </>
  );
}
