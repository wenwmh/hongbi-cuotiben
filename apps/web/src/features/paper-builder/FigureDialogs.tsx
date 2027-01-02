import { refreshSharedQuestion } from '../papers/libraryCache';
import type { PaperDetail, PaperQuestion } from '@hongbi/schema';
import { api, ApiError } from '@/lib/api';
import { getSessionEpoch } from '@/lib/sessionChanges';
import { FigureRecropModal } from '@/components/FigureRecropModal';
import { RedrawFigureModal } from '@/components/RedrawFigureModal';

import type { QuestionEditor } from './useQuestionEditor';
import { mergePaperQuestionMeta } from './questionSaveHelpers';

export function FigureDialogs({ editor }: { editor: QuestionEditor }) {
  const {
    redraws, paperId, pageCount, currentPage, question, queryClient, push, setBaseQuestion,
    baseQuestionRef, no, figureKind, setFigureMode, recropOpen, setRecropOpen, recropOptionTarget,
    setRecropOptionTarget, displayRecropTarget, mountedRef, latestUpdatedAtRef, redrawOpen,
    setRedrawOpen, redrawTrigger, saveButton, editedFigure, applyRedraw, applyOptionFigureUpdated,
  } = editor;
  return (
    <>
      <RedrawFigureModal
        targetId={question.id}
        returnFocus={() => redrawTrigger.current ?? saveButton.current}
        open={redrawOpen}
        onOpenChange={setRedrawOpen}
        title={`AI 矢量重绘 · 第 ${no || question.no} 题`}
        initialFigureKind={figureKind}
        onSubmit={(id, input, signal) => api.redrawPaperQuestionFigure(paperId, id, input, { signal })}
        onBackgroundStart={(task) => redraws.start(task, (updated) => applyRedraw(updated, true))}
        onSuccess={applyRedraw}
      />

      {pageCount > 0 && (
        <FigureRecropModal
          open={recropOpen}
          onOpenChange={setRecropOpen}
          paperId={paperId}
          questionId={question.id}
          questionNo={no || question.no}
          pageCount={pageCount}
          initialPage={currentPage}
          onSaved={(updated) => {
            editedFigure.current.delete('figureMode');
            setFigureMode(updated.figureMode);
            if (updated.updatedAt) latestUpdatedAtRef.current = updated.updatedAt;
            setBaseQuestion((prev) => {
              const next: PaperQuestion = {
                ...prev,
                figureMode: updated.figureMode,
                figureImageKey: updated.figureImageKey,
                ...(updated.updatedAt ? { updatedAt: updated.updatedAt } : {}),
                ...(updated.poolStatus ? { poolStatus: updated.poolStatus } : {}),
                ...(updated.sourcePage != null ? { sourcePage: updated.sourcePage } : {}),
              };
              baseQuestionRef.current = next;
              return next;
            });
            queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) =>
              prev
                ? {
                    ...prev,
                    questions: prev.questions.map((q) =>
                      q.id === updated.id ? mergePaperQuestionMeta(q, updated) : q,
                    ),
                  }
                : prev,
            );
            refreshSharedQuestion(queryClient);
            push(`已更新第 ${no.trim() || question.no} 题原图配图`, 'success');
          }}
        />
      )}

      {pageCount > 0 && (
        <FigureRecropModal
          open={Boolean(recropOptionTarget)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setRecropOptionTarget(null);
          }}
          paperId={paperId}
          questionId={`${question.id}-${displayRecropTarget?.partId ?? 'root'}-opt-${displayRecropTarget?.optionKey ?? ''}`}
          questionNo={no || question.no}
          pageCount={pageCount}
          initialPage={currentPage}
          title={`框选${displayRecropTarget?.partNo ? ` ${displayRecropTarget.partNo} ` : ''}选项 ${displayRecropTarget?.optionKey ?? ''} 配图 · 第 ${no || question.no} 题`}
          description={`在原卷页面框选仅属于${displayRecropTarget?.partNo ? `小问 ${displayRecropTarget.partNo} ` : ''}选项 ${displayRecropTarget?.optionKey ?? ''} 的图案或图标，系统将自动净底增强并保存为该选项独立配图。`}
          saveLabel={`保存为${displayRecropTarget?.partNo ? ` ${displayRecropTarget.partNo} ` : ''}选项 ${displayRecropTarget?.optionKey ?? ''} 配图`}
          customSave={async ({ page, bbox, cleanBackground }) => {
            const target = recropOptionTarget;
            if (!target) return;
            const epoch = getSessionEpoch();
            const targetNo = no.trim() || question.no;
            const wasInStem = !target.partId && question.optionLayout === 'in_stem_figure';
            let updated: PaperQuestion;
            try {
              updated = await api.recropPaperQuestionOptionFigure(
                paperId,
                question.id,
                target.optionKey,
                {
                  page,
                  bbox,
                  cleanBackground,
                  expectedUpdatedAt: latestUpdatedAtRef.current,
                  ...(target.partId ? { partId: target.partId } : {}),
                },
              );
            } catch (err) {
              if (err instanceof ApiError && err.status === 412) {
                void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
                throw new Error('题目已被其他操作更新，已刷新最新内容，请重试');
              }
              throw err;
            }
            if (epoch !== getSessionEpoch()) return;
            applyOptionFigureUpdated(updated, {
              partId: target.partId,
              switchedFromInStem: wasInStem ? target.optionKey : undefined,
            });
            if (mountedRef.current) {
              push(
                `已更新第 ${targetNo} 题${target.partNo ? ` ${target.partNo} ` : ''}选项 ${target.optionKey} 配图`,
                'success',
              );
            }
          }}
        />
      )}
    </>
  );
}
