import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { allocateUniqueIds, normalizeQuestionNo } from '@hongbi/schema';
import { type DraftStandardQuestion, type PaperQuestion } from '@hongbi/schema';
import { api } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import type { useBatchDetail } from './useBatchDetail';

interface DraftRubricRow {
  id: string;
  step: string;
  pointsText: string;
  rule: string;
}
interface DraftQuestionRow {
  localKey: string;
  no: string;
  kind: PaperQuestion['kind'];
  maxScoreText: string;
  stemLatex: string;
  answerLatex: string;
  analysisLatex: string;
  rubric: DraftRubricRow[];
}

export function useDraftStandard({ detail }: {
  detail: ReturnType<typeof useBatchDetail>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { batchId, activeBatchIdRef, batch } = detail;
  const [draftEditorOpen, setDraftEditorOpen] = useState(false);
  const [draftEditorBaseUpdatedAt, setDraftEditorBaseUpdatedAt] = useState<string | null>(null);
  const [draftQuestions, setDraftQuestions] = useState<DraftQuestionRow[]>([]);

  const [draftFieldErrors, setDraftFieldErrors] = useState<Record<string, string>>({});

  const [draftEditorFormError, setDraftEditorFormError] = useState<string>();
  const draftSaveLock = useSubmitLock();

  useEffect(() => {
    setDraftEditorOpen(false);
    setDraftEditorBaseUpdatedAt(null);
    setDraftQuestions([]);
    setDraftFieldErrors({});
    setDraftEditorFormError(undefined);
  }, [batchId]);

  const saveDraftStandardMutation = useMutation({
    mutationFn: (vars: {
      targetBatchId: string;
      questions: DraftStandardQuestion[];
      expectedUpdatedAt: string | null;
    }) =>
      api.updateBatchDraftStandard(vars.targetBatchId, {
        questions: vars.questions,
        expectedUpdatedAt: vars.expectedUpdatedAt,
      }),
    onSuccess: (_saved, vars) => {
      if (activeBatchIdRef.current === vars.targetBatchId) {
        setDraftEditorOpen(false);
        setDraftEditorBaseUpdatedAt(null);
        setDraftFieldErrors({});
        setDraftEditorFormError(undefined);
      }
      void queryClient.invalidateQueries({ queryKey: ['batch', vars.targetBatchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push('批次共享草稿标准已保存，后续批改与重批将立即采用', 'success');
    },
    onError: (err, vars) => {
      setDraftEditorFormError((err as Error).message);
      if ((err as { status?: number }).status === 409) {
        void queryClient.invalidateQueries({ queryKey: ['batch', vars.targetBatchId] });
      }
    },
    onSettled: () => draftSaveLock.release(),
  });

  const clearDraftFieldError = (key: string) => {
    setDraftFieldErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleSaveDraftStandard = () => {
    if (!batch || draftSaveLock.lockedRef.current) return;
    if (draftQuestions.length === 0) {
      setDraftFieldErrors({});
      setDraftEditorFormError('草稿标准至少包含 1 道题目');
      return;
    }

    const errors: Record<string, string> = {};
    let firstInvalidId: string | null = null;
    const recordError = (key: string, elId: string, msg: string) => {
      if (!errors[key]) errors[key] = msg;
      if (!firstInvalidId) firstInvalidId = elId;
    };

    const seenNos = new Set<string>();
    const normalized: DraftStandardQuestion[] = [];

    draftQuestions.forEach((q, idx) => {
      const no = q.no.trim();
      const noKey = `${q.localKey}:no`;
      const noElId = `draft-q-${q.localKey}-no`;
      if (!no) {
        recordError(noKey, noElId, `第 ${idx + 1} 项题号不能为空`);
      } else {
        const normNo = normalizeQuestionNo(no);
        if (seenNos.has(normNo)) {
          recordError(noKey, noElId, `草稿标准中存在重复题号「${no}」`);
        } else {
          seenNos.add(normNo);
        }
      }

      const displayNo = no || String(idx + 1);
      const maxKey = `${q.localKey}:maxScore`;
      const maxElId = `draft-q-${q.localKey}-maxScore`;
      const rawMax = q.maxScoreText.trim();
      let maxScore = 0;
      if (rawMax === '') {
        recordError(maxKey, maxElId, `第 ${displayNo} 题满分不能为空（不计分请明确填 0）`);
      } else {
        maxScore = Number(rawMax);
        if (!Number.isFinite(maxScore) || maxScore < 0) {
          recordError(maxKey, maxElId, `第 ${displayNo} 题满分必须为非负数字`);
        }
      }

      const activeRubric: Array<{ id?: string; step: string; points: number; rule: string }> = [];
      q.rubric.forEach((r, rIdx) => {
        const step = r.step.trim();
        const rule = r.rule.trim();
        const rawPts = r.pointsText.trim();
        if (!step && !rule && rawPts === '') return;

        const stepKey = `${q.localKey}:rubric:${rIdx}:step`;
        const stepElId = `draft-q-${q.localKey}-r-${rIdx}-step`;
        const ptsKey = `${q.localKey}:rubric:${rIdx}:points`;
        const ptsElId = `draft-q-${q.localKey}-r-${rIdx}-points`;

        let rowValid = true;
        if (!step) {
          recordError(stepKey, stepElId, `第 ${displayNo} 题第 ${rIdx + 1} 条采分点描述不能为空`);
          rowValid = false;
        }
        let pts = 0;
        if (rawPts === '') {
          recordError(
            ptsKey,
            ptsElId,
            `第 ${displayNo} 题采分点「${step || `第 ${rIdx + 1} 条`}」的分值不能为空（不计分请明确填 0）`,
          );
          rowValid = false;
        } else {
          pts = Number(rawPts);
          if (!Number.isFinite(pts) || pts < 0) {
            recordError(
              ptsKey,
              ptsElId,
              `第 ${displayNo} 题采分点「${step || `第 ${rIdx + 1} 条`}」分值必须为非负数字`,
            );
            rowValid = false;
          }
        }
        if (rowValid) {
          activeRubric.push({
            id: r.id,
            step,
            points: Math.round(pts * 100) / 100,
            rule,
          });
        }
      });

      const allocatedIds = allocateUniqueIds(activeRubric.map((r) => r.id));
      const rubric = activeRubric.map((r, i) => ({
        id: allocatedIds[i],
        step: r.step,
        points: r.points,
        rule: r.rule,
      }));
      normalized.push({
        no,
        kind: q.kind,
        maxScore: Math.round(maxScore * 100) / 100,
        stemLatex: q.stemLatex.trim(),
        answerLatex: q.answerLatex.trim(),
        analysisLatex: q.analysisLatex.trim(),
        rubric,
      });
    });

    setDraftFieldErrors(errors);
    setDraftEditorFormError(undefined);
    if (firstInvalidId) {
      const targetId = firstInvalidId;
      window.setTimeout(() => document.getElementById(targetId)?.focus(), 0);
      return;
    }

    draftSaveLock.trigger(() => {
      saveDraftStandardMutation.mutate({
        targetBatchId: batch.id,
        questions: normalized,
        expectedUpdatedAt: draftEditorBaseUpdatedAt,
      });
    });
  };
  const openDraftEditor = () => {
    if (!batch) return;
    const src = batch.draftStandard?.questions ?? [];
    setDraftEditorBaseUpdatedAt(batch.draftStandard?.updatedAt ?? null);
    setDraftFieldErrors({});
    setDraftEditorFormError(undefined);
    setDraftQuestions(
      src.length > 0
        ? src.map((q, idx) => ({
            localKey: `dq-${idx}-${q.no}`,
            no: q.no,
            kind: q.kind,
            maxScoreText: String(q.maxScore),
            stemLatex: q.stemLatex,
            answerLatex: q.answerLatex,
            analysisLatex: q.analysisLatex,
            rubric: q.rubric.map((r) => ({
              id: r.id,
              step: r.step,
              pointsText: String(r.points),
              rule: r.rule,
            })),
          }))
        : [
            {
              localKey: `dq-new-${Date.now()}`,
              no: '1',
              kind: 'written',
              maxScoreText: '5',
              stemLatex: '',
              answerLatex: '',
              analysisLatex: '',
              rubric: [],
            },
          ],
    );
    setDraftEditorOpen(true);
  };

  return {
    draftEditorOpen, setDraftEditorOpen, setDraftEditorBaseUpdatedAt, draftQuestions,
    setDraftQuestions, draftFieldErrors, setDraftFieldErrors, draftEditorFormError,
    setDraftEditorFormError, draftSaveLock, saveDraftStandardMutation, clearDraftFieldError,
    handleSaveDraftStandard, openDraftEditor,
  };
}
