import { useEffect } from 'react';
import {
  hasBlockingShortcutOverlay, isEditableShortcutTarget, isTextEntryShortcutTarget,
  shouldIgnoreGlobalShortcut,
} from '@/lib/shortcuts';
import { requiresReview } from '../CompactReviewEvidence';
import { isResultSaving } from '../../review/QuestionResultCard';
import { UNDO_MAX_AGE_MS } from './gradeRoute';
import type { useGradeRoute } from './useGradeRoute';
import type { useGradeUndo } from './useGradeUndo';
import type { useGradeDialogs } from './useGradeDialogs';
import type { useGradeData } from './useGradeData';
import type { useGradeSelection } from './useGradeSelection';
import type { useSubmissionNavigation } from './useSubmissionNavigation';
import type { useGradePdf } from './useGradePdf';
import type { useReviewAdvance } from './useReviewAdvance';

export function useGradeShortcuts(
  route: ReturnType<typeof useGradeRoute>,
  undo: ReturnType<typeof useGradeUndo>,
  dialogs: ReturnType<typeof useGradeDialogs>,
  data: ReturnType<typeof useGradeData>,
  selection: ReturnType<typeof useGradeSelection>,
  navigation: ReturnType<typeof useSubmissionNavigation>,
  pdf: ReturnType<typeof useGradePdf>,
  review: ReturnType<typeof useReviewAdvance>,
) {
  const {
    batchId, submissionId, navigate, queryClient, push, cardRefs, selectionOriginRef,
    setSelectionScrollSeq, setFocusAnchorSeq, selectedIdRef, keyboardFocusResultRef,
    activeSubmissionIdRef, dirtyResultIdsRef, setPendingLeaveTarget, speedActive,
  } = route;
  const { latestUndoRef, consumedUndoIdsRef, undoInFlightRef, executeUndoEntry } = undo;
  const {
    regradeTarget, pendingRegradeIds, splitTarget, mergeTarget, addOpen, deleteTarget, promoteOpen,
    linkPaperOpen, calibrateItem,
  } = dialogs;
  const { subQuery, submission, isCurrentSubmission, results, batchMismatch } = data;
  const { filteredResults, selectedResultId, selectResult } = selection;
  const {
    siblingSubs, subIdx, buildSiblingSubmissionUrl, sameQuestionEntries, sameQuestionNeighbors,
    executeGuardedNavigation, jumpToSameQuestion,
  } = navigation;
  const { pdfPreviewOpen } = pdf;
  const { quickShortcutPatchMutation } = review;

  // 阅卷键盘流：Alt+↑/↓ 切题、C 正确、P 半对、W 错误、[ / ] 切上下份卷、Ctrl/⌘+Z 安全撤销最近一次改判
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // 跨批次不匹配或加载失败渲染错误页时彻底禁用全局快捷键，绝不可改判不可见答卷
      if (speedActive || batchMismatch || subQuery.isError || !submission) return;
      if (
        regradeTarget ||
        splitTarget ||
        mergeTarget ||
        addOpen ||
        deleteTarget ||
        promoteOpen ||
        linkPaperOpen ||
        calibrateItem ||
        pdfPreviewOpen ||
        shouldIgnoreGlobalShortcut(e, { allowTextEntry: true })
      ) {
        return;
      }

      // Ctrl/⌘ + Z：仅在非输入态、无阻断弹层且存在有效未消费改判记录时撤销；严禁拦截输入框原生撤销与重做
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z') {
        if (!isCurrentSubmission) return;
        if (
          e.defaultPrevented ||
          e.isComposing ||
          e.repeat ||
          isTextEntryShortcutTarget(e.target) ||
          isTextEntryShortcutTarget(document.activeElement) ||
          hasBlockingShortcutOverlay()
        ) {
          return;
        }
        // 新改判仍在请求中时，不能用上一次的令牌替代；失败后仍可撤销最近一次成功操作。
        const entry = latestUndoRef.current;
        if (
          !entry ||
          queryClient.isMutating({
            mutationKey: ['grade-result', submission.id],
            predicate: ({ state }) => typeof state.context !== 'number' || state.context > entry.id,
          }) ||
          undoInFlightRef.current ||
          consumedUndoIdsRef.current.has(entry.id) ||
          entry.submissionId !== submission.id ||
          Date.now() - entry.createdAt > UNDO_MAX_AGE_MS ||
          submission.status !== 'done'
        ) {
          return;
        }
        const target = results.find((r) => r.id === entry.resultId);
        if (!target || target.status === 'regrading' || pendingRegradeIds[entry.resultId]) {
          return;
        }
        e.preventDefault();
        void executeUndoEntry(entry);
        return;
      }

      const lower = e.key.toLowerCase();
      const singleKey = !e.altKey && !e.metaKey && !e.ctrlKey &&
        !isEditableShortcutTarget(e.target) && !isEditableShortcutTarget(document.activeElement);
      const arrows = e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp');
      if ((arrows || (singleKey && (lower === 'j' || lower === 'k'))) && filteredResults.length) {
        if (!isCurrentSubmission) return;
        e.preventDefault();
        const idx = filteredResults.findIndex((r) => r.id === selectedResultId);
        const nextIdx =
          e.key === 'ArrowDown' || lower === 'j'
            ? Math.min(filteredResults.length - 1, Math.max(0, idx + 1))
            : Math.max(0, idx - 1);
        const next = filteredResults[nextIdx];
        if (next) {
          if (singleKey && selectedResultId && next.id !== selectedResultId && dirtyResultIdsRef.current.has(selectedResultId)) {
            setPendingLeaveTarget({ kind: 'question', currentId: selectedResultId, nextId: next.id });
            return;
          }
          // 从题内按钮切题后焦点跟到新题卡，保留 C/W 连续改分；输入态才进入得分框。
          const editScore = isTextEntryShortcutTarget(e.target);
          keyboardFocusResultRef.current =
            next.id !== selectedResultId && (editScore || document.activeElement?.closest('[data-result-id]'))
              ? { id: next.id, editScore }
              : null;
          selectionOriginRef.current = 'keyboard';
          selectResult(next.id);
          setSelectionScrollSeq((n) => n + 1);
          setFocusAnchorSeq((n) => n + 1);
        }
        return;
      }

      if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && sameQuestionEntries.length > 1) {
        if (isEditableShortcutTarget(e.target) || isEditableShortcutTarget(document.activeElement)) return;
        if (!isCurrentSubmission) return;
        e.preventDefault();
        const target = e.key === 'ArrowLeft' ? sameQuestionNeighbors.prev : sameQuestionNeighbors.next;
        if (target) jumpToSameQuestion(target, false);
        return;
      }

      // Alt+↑/↓ 已处理；Alt+←/→ 及单键改分与切卷在输入框、Textarea、下拉控件中始终禁用。
      if (isEditableShortcutTarget(e.target) || isEditableShortcutTarget(document.activeElement) ||
          e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '[' && subIdx > 0) {
        e.preventDefault();
        executeGuardedNavigation(buildSiblingSubmissionUrl(siblingSubs[subIdx - 1].id));
        return;
      }
      if (e.key === ']' && subIdx >= 0 && subIdx < siblingSubs.length - 1) {
        e.preventDefault();
        executeGuardedNavigation(buildSiblingSubmissionUrl(siblingSubs[subIdx + 1].id));
        return;
      }

      if (!isCurrentSubmission) return;

      // 严禁改判被筛选隐藏的题目：始终只从当前可见的 filteredResults 查找目标题
      const selected = filteredResults.find((r) => r.id === selectedResultId);
      if (!selected || submission?.status !== 'done' || selected.status === 'regrading') return;
      if (lower === 'r') {
        const card = cardRefs.current.get(selected.id)?.querySelector('article[aria-current=true]');
        const toggles = card?.querySelectorAll<HTMLButtonElement>('[data-slot="process-score-toggle"], [data-slot="part-score-toggle"]');
        if (!toggles?.length) return;
        e.preventDefault();
        const open = toggles[0].getAttribute('aria-expanded') === 'true';
        for (const toggle of toggles) {
          if ((toggle.getAttribute('aria-expanded') === 'true') === open) toggle.click();
        }
        return;
      }
      if (lower === 'c' || lower === 'w' || (selected.maxScore === 0 && lower === 'p')) {
        // 选题切换、紧凑行或旧卷控件仍持有焦点时，绝不能把快捷键写到另一题。
        const currentCard = cardRefs.current.get(selected.id)?.querySelector('article[aria-current=true]');
        if (dirtyResultIdsRef.current.has(selected.id)) return;
        if (!currentCard || selectedIdRef.current !== selected.id || selected.submissionId !== submission.id ||
            activeSubmissionIdRef.current !== submission.id || pendingRegradeIds[selected.id] ||
            isResultSaving(queryClient, submission.id, selected.id)) return;
        for (const target of [e.target, document.activeElement]) {
          const card = target instanceof Element && target.closest('[data-result-id]');
          if (card && card !== currentCard) return;
        }
        e.preventDefault();
        if (selected.maxScore === 0) {
          if (!e.shiftKey) currentCard.querySelector<HTMLButtonElement>(`button[aria-keyshortcuts="${lower.toUpperCase()}"]`)?.click();
          return;
        }
        quickShortcutPatchMutation.mutate({
          targetSubmissionId: submission.id,
          targetResultId: selected.id,
          body: lower === 'c' ? { verdict: 'correct', score: selected.maxScore } : { verdict: 'wrong', score: 0 },
          questionNo: selected.questionNo,
          label: lower === 'c' ? '满分' : '0 分',
          wasNeedsReview: requiresReview(selected),
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    speedActive,
    filteredResults,
    selectedResultId,
    selectResult,
    regradeTarget,
    splitTarget,
    mergeTarget,
    addOpen,
    deleteTarget,
    promoteOpen,
    linkPaperOpen,
    calibrateItem,
    pdfPreviewOpen,
    pendingRegradeIds,
    executeUndoEntry,
    subIdx,
    siblingSubs,
    batchId,
    buildSiblingSubmissionUrl,
    executeGuardedNavigation,
    sameQuestionEntries,
    sameQuestionNeighbors,
    jumpToSameQuestion,
    navigate,
    results,
    batchMismatch,
    subQuery.isError,
    submission,
    isCurrentSubmission,
    quickShortcutPatchMutation,
    submissionId,
    queryClient,
    push,
  ]);
}
