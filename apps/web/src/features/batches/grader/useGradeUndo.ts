import { useCallback, useRef, useState } from 'react';
import type { QuestionResult } from '@hongbi/schema';
import { api } from '@/lib/api';
import { formatQuestionHeading } from '@/lib/format';
import { mergeResultIntoSubmissionCache, invalidateBatchAndAssignmentCaches } from '../../review/gradeCache';
import { type GradeWrite, type GradeSaved } from '../../review/QuestionResultCard';
import { type PendingUndoAction } from './gradeRoute';
import type { useGradeRoute } from './useGradeRoute';

export function useGradeUndo(route: ReturnType<typeof useGradeRoute>) {
  const { batchId, queryClient, push, activeSubmissionIdRef } = route;

  const [undoPendingResultId, setUndoPendingResultId] = useState<string | null>(null);
  const undoSeqRef = useRef(0);
  const lastSavedBySubmission = useRef(new Map<string, number>());
  const latestUndoRef = useRef<PendingUndoAction | null>(null);
  const consumedUndoIdsRef = useRef<Set<number>>(new Set());
  const undoInFlightRef = useRef(false);
  const cardRestorersRef = useRef<Map<string, (restored: QuestionResult) => void>>(new Map());
  const registerCardRestorer = useCallback(
    (resultId: string, fn: ((restored: QuestionResult) => void) | null) => {
      if (fn) cardRestorersRef.current.set(resultId, fn);
      else cardRestorersRef.current.delete(resultId);
    },
    [],
  );

  // 顺序在发起时分配，而不是按响应先后；卡片被 SSE 筛掉也不影响本卷登记撤销。
  const beginSave = useCallback(async ({ targetSubmissionId }: GradeWrite) => {
    const order = ++undoSeqRef.current;
    await queryClient.cancelQueries({ queryKey: ['submission', targetSubmissionId] });
    return order;
  }, [queryClient]);

  const clearUndoIfMatches = useCallback((resultId?: string) => {
    if (!latestUndoRef.current) return;
    if (!resultId || latestUndoRef.current.resultId === resultId) {
      latestUndoRef.current = null;
    }
  }, []);

  const executeUndoEntry = useCallback(
    async (entry: PendingUndoAction) => {
      if (undoInFlightRef.current) return;
      if (consumedUndoIdsRef.current.has(entry.id)) return;
      // 切卷或后续改分会使仍在显示的旧提示失效；点击与键盘只认同一条记录。
      if (activeSubmissionIdRef.current !== entry.submissionId || latestUndoRef.current !== entry) return;
      undoInFlightRef.current = true;
      consumedUndoIdsRef.current.add(entry.id);
      latestUndoRef.current = null;
      setUndoPendingResultId(entry.resultId);
      try {
        await queryClient.cancelQueries({ queryKey: ['submission', entry.submissionId] });
        const restored = await api.undoResult(entry.resultId, entry.token);
        mergeResultIntoSubmissionCache(queryClient, entry.submissionId, restored, batchId);
        void queryClient.invalidateQueries({ queryKey: ['submission', entry.submissionId] });
        invalidateBatchAndAssignmentCaches(queryClient, batchId);
        void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
        if (activeSubmissionIdRef.current !== entry.submissionId) return;
        cardRestorersRef.current.get(entry.resultId)?.(restored);
        push(entry.successMessage, 'info');
      } catch (err) {
        if (activeSubmissionIdRef.current === entry.submissionId) {
          push((err as Error).message, 'error');
          if ((err as { status?: number }).status === 409) {
            void queryClient.invalidateQueries({ queryKey: ['submission', entry.submissionId] });
          }
        }
      } finally {
        undoInFlightRef.current = false;
        setUndoPendingResultId((prev) => (prev === entry.resultId ? null : prev));
      }
    },
    [queryClient, push, batchId],
  );

  const gradeSaved = useCallback<GradeSaved>((write, order, label, token, successMessage) => {
    const { targetSubmissionId: submissionId, targetResultId: resultId, questionNo } = write;
    // 切卷只清空可用令牌，不把在途请求当作成功。后台完成也要按卷记序，避免旧响应抢回撤销权。
    if (order <= (lastSavedBySubmission.current.get(submissionId) ?? 0)) return;
    lastSavedBySubmission.current.set(submissionId, order);
    if (activeSubmissionIdRef.current !== submissionId) return;
    const entry = token ? { id: order, submissionId, resultId, questionNo, token, successMessage, createdAt: Date.now() } : null;
    if (entry || label) latestUndoRef.current = entry;
    else clearUndoIfMatches(resultId);
    if (entry) {
      push(label || `${formatQuestionHeading(questionNo)}已保存`, 'success', {
        action: { label: '撤销', onClick: () => void executeUndoEntry(entry) },
      });
    } else if (label) {
      push(label, 'success');
    }
  }, [clearUndoIfMatches, executeUndoEntry, push]);

  return {
    undoPendingResultId, latestUndoRef, consumedUndoIdsRef, undoInFlightRef, cardRestorersRef,
    registerCardRestorer, beginSave, clearUndoIfMatches, executeUndoEntry, gradeSaved,
  };
}
