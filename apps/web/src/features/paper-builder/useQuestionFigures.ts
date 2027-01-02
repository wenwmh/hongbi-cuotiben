import { refreshSharedQuestion } from '../papers/libraryCache';
import { useEffect } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { PaperDetail, PaperQuestion } from '@hongbi/schema';
import { api, ApiError } from '@/lib/api';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';

import type { QuestionForm } from './useQuestionForm';
import { mergePaperQuestionMeta } from './questionSaveHelpers';

export function useQuestionFigures(
  form: QuestionForm,
) {
  const {
    paperId, question, queryClient, push, setBaseQuestion, baseQuestionRef, no, optionLayout,
    setOptionLayout, optionsText, setOptionsText, setFigureKind, setFigureSvg, setFigureTikz,
    setFigureCaption, setFigureMode, setPartDrafts, mountedRef, pendingFocusOptKeyRef,
    latestUpdatedAtRef, editedFigure, isGraphicChoiceMode,
  } = form;
  const applyRedraw = (updated: PaperQuestion, background = false) => {
    const current = queryClient.getQueryData<PaperDetail>(['paper', paperId])?.questions.find((q) => q.id === question.id);
    if (!current || updated.id !== question.id || current.questionId !== question.questionId ||
        current.updatedAt > updated.updatedAt) return;

    const patch = {
      figureSvg: updated.figureSvg,
      figureTikz: updated.figureTikz,
      ...(updated.figureKind ? { figureKind: updated.figureKind } : {}),
      ...(updated.figureMode ? { figureMode: updated.figureMode } : {}),
      ...(updated.updatedAt ? { updatedAt: updated.updatedAt } : {}),
      ...(updated.poolStatus ? { poolStatus: updated.poolStatus } : {}),
      ...(updated.sourcePage != null ? { sourcePage: updated.sourcePage } : {}),
    };
    // 切题后只合并配图字段。后台期间若改过配图，保留草稿及原版本交给保存冲突检查。
    if (mountedRef.current && (!background || (editedFigure.current.size === 0 &&
        current.updatedAt === question.updatedAt && baseQuestionRef.current.updatedAt === question.updatedAt))) {
      editedFigure.current.delete('figureSvg');
      editedFigure.current.delete('figureTikz');
      editedFigure.current.delete('figureMode');
      setFigureSvg(updated.figureSvg ?? '');
      setFigureTikz(updated.figureTikz ?? '');
      if (updated.figureKind) setFigureKind(updated.figureKind);
      if (updated.figureMode) setFigureMode(updated.figureMode);
      if (updated.updatedAt) latestUpdatedAtRef.current = updated.updatedAt;
      setBaseQuestion((prev) => {
        const next = { ...prev, ...patch };
        baseQuestionRef.current = next;
        return next;
      });
    }
    queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) => prev && ({
      ...prev,
      questions: prev.questions.map((q) => q.id === updated.id ? { ...q, ...patch } : q),
    }));
    refreshSharedQuestion(queryClient);
    push(`第 ${no.trim() || question.no} 题 AI 矢量重绘完成`, 'success');
  };

  const figureModeMutation = useMutation({
    mutationFn: (nextMode: 'image' | 'svg') =>
      api.updatePaperQuestion(question.id, {
        figureMode: nextMode,
        ...(baseQuestionRef.current.updatedAt
          ? { expectedUpdatedAt: baseQuestionRef.current.updatedAt }
          : {}),
      }),
    onSuccess: (updated) => {
      editedFigure.current.delete('figureMode');
      setFigureMode(updated.figureMode);
      if (updated.updatedAt) latestUpdatedAtRef.current = updated.updatedAt;
      setBaseQuestion((prev) => {
        const next: PaperQuestion = {
          ...prev,
          figureMode: updated.figureMode,
          ...(updated.updatedAt ? { updatedAt: updated.updatedAt } : {}),
        };
        baseQuestionRef.current = next;
        return next;
      });
      queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) =>
        prev
          ? {
              ...prev,
              questions: prev.questions.map((q) =>
                q.id === updated.id
                  ? {
                      ...q,
                      figureMode: updated.figureMode,
                      ...(updated.updatedAt ? { updatedAt: updated.updatedAt } : {}),
                    }
                  : q,
              ),
            }
          : prev,
      );
      refreshSharedQuestion(queryClient);
      push(updated.figureMode === 'svg' ? '已切换为矢量配图显示' : '已切换为高清原图显示', 'info');
    },
    onError: (err) => {
      setFigureMode(baseQuestionRef.current.figureMode ?? 'auto');
      push((err as Error).message, 'error');
    },
  });

  const applyOptionFigureUpdated = (
    updated: PaperQuestion,
    opts?: { partId?: string; clearStem?: boolean; switchedFromInStem?: string },
  ) => {
    if (updated.updatedAt > latestUpdatedAtRef.current) {
      latestUpdatedAtRef.current = updated.updatedAt;
    }
    setBaseQuestion((prev) => {
      const next: PaperQuestion = {
        ...prev,
        structuredOptions: updated.structuredOptions,
        optionLayout: updated.optionLayout,
        optionsJson: updated.optionsJson,
        parts: updated.parts,
        figureImageKey: updated.figureImageKey,
        figureSvg: updated.figureSvg,
        figureTikz: updated.figureTikz,
        figureMode: updated.figureMode,
        updatedAt: updated.updatedAt ?? prev.updatedAt,
        sourcePage: updated.sourcePage ?? prev.sourcePage,
        poolStatus: updated.poolStatus ?? prev.poolStatus,
      };
      baseQuestionRef.current = next;
      return next;
    });
    queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) =>
      prev
        ? {
            ...prev,
            questions: prev.questions.map((q) => (q.id === updated.id ? mergePaperQuestionMeta(q, updated) : q)),
          }
        : prev,
    );
    refreshSharedQuestion(queryClient);
    if (!mountedRef.current) return;

    const serverPrevLayout = question.optionLayout ?? 'auto';
    const switchedOutOfInStem =
      serverPrevLayout === 'in_stem_figure' && updated.optionLayout !== 'in_stem_figure';
    if (optionLayout === serverPrevLayout || switchedOutOfInStem) {
      setOptionLayout(updated.optionLayout ?? 'auto');
    }

    const serverPrevOptionsText = (question.optionsJson ?? []).join('\n');
    if (optionsText === serverPrevOptionsText) {
      setOptionsText((updated.optionsJson ?? []).join('\n'));
    }

    if (opts?.partId) {
      const updatedPart = (updated.parts ?? []).find((pt) => pt.id === opts.partId);
      if (updatedPart) {
        setPartDrafts((prev) =>
          prev.map((draft) =>
            draft.id === opts.partId
              ? {
                  ...draft,
                  structuredOptions: updatedPart.structuredOptions ?? [],
                  optionLayout: updatedPart.optionLayout ?? 'auto',
                }
              : draft,
          ),
        );
      }
    }

    if (opts?.clearStem) {
      editedFigure.current.clear();
      setFigureSvg(updated.figureSvg ?? '');
      setFigureTikz(updated.figureTikz ?? '');
      setFigureCaption(updated.figureCaption ?? '');
      setFigureKind(updated.figureKind ?? 'none');
      setFigureMode(updated.figureMode ?? 'auto');
    }

    if (opts?.switchedFromInStem) {
      pendingFocusOptKeyRef.current = opts.switchedFromInStem;
    }
  };

  useEffect(() => {
    const optKey = pendingFocusOptKeyRef.current;
    if (!optKey || isGraphicChoiceMode) return;
    pendingFocusOptKeyRef.current = null;
    const raf = window.requestAnimationFrame(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        `[data-option-recrop-key="${optKey}"]`,
      );
      btn?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isGraphicChoiceMode, optionLayout]);

  const clearOptionFigureMutation = useMutation({
    mutationFn: async ({
      optionKey,
      partId,
    }: {
      optionKey: string;
      partId?: string;
      partNo?: string;
    }) => {
      const epoch = getSessionEpoch();
      const targetNo = no.trim() || question.no;
      const updated = await api.clearPaperQuestionOptionFigure(paperId, question.id, optionKey, {
        partId,
        expectedUpdatedAt: latestUpdatedAtRef.current,
      });
      return { updated, epoch, targetNo };
    },
    onSuccess: ({ updated, epoch, targetNo }, vars) => {
      if (epoch !== getSessionEpoch()) return;
      applyOptionFigureUpdated(updated, { partId: vars.partId });
      if (mountedRef.current) {
        push(
          `已清除第 ${targetNo} 题${vars.partNo ? ` ${vars.partNo} ` : ''}选项 ${vars.optionKey} 配图`,
          'success',
        );
      }
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      if (err instanceof ApiError && err.status === 412) {
        void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
        if (mountedRef.current) {
          push('题目已被其他操作更新，已刷新最新内容，请重试', 'error');
        }
        return;
      }
      if (mountedRef.current) {
        push((err as Error).message || '清除选项配图失败', 'error');
      }
    },
  });

  const clearStemFigureMutation = useMutation({
    mutationFn: async () => {
      const epoch = getSessionEpoch();
      const targetNo = no.trim() || question.no;
      const updated = await api.clearPaperQuestionStemFigure(paperId, question.id, {
        expectedUpdatedAt: latestUpdatedAtRef.current,
      });
      return { updated, epoch, targetNo };
    },
    onSuccess: ({ updated, epoch, targetNo }) => {
      if (epoch !== getSessionEpoch()) return;
      applyOptionFigureUpdated(updated, { clearStem: true });
      if (mountedRef.current) {
        push(`已移除第 ${targetNo} 题旧题干整图`, 'success');
      }
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      if (err instanceof ApiError && err.status === 412) {
        void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
        if (mountedRef.current) {
          push('题目已被其他操作更新，已刷新最新内容，请重试', 'error');
        }
        return;
      }
      if (mountedRef.current) {
        push((err as Error).message || '移除旧题干整图失败', 'error');
      }
    },
  });

  const optionFigureActionBusy =
    clearOptionFigureMutation.isPending || clearStemFigureMutation.isPending;

  return {
    applyRedraw, figureModeMutation, applyOptionFigureUpdated, clearOptionFigureMutation,
    clearStemFigureMutation, optionFigureActionBusy,
  };
}
