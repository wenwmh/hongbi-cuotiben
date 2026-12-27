import { useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { StepScoreItem } from '@hongbi/schema';
import { formatScore } from '@/lib/format';
import { requiresReview } from '../batches/CompactReviewEvidence';
import { useToast } from '@/app/providers';
import { isResultSaving, type GradeCardProps } from './gradeCard';
import { buildStepKeys, type RubricAllocationDraft, type GradeDraft } from './useGradeDraft';
import type { GradeWrites } from './useGradeWrites';
import type { GradeEvidence } from './useGradeEvidence';

export function useStepEditing(card: GradeCardProps, draft: GradeDraft, writes: GradeWrites, evidence: GradeEvidence) {
  const { item } = card;
  const {
    paperRubric, rubricDrafts, setRubricDrafts, rubricDraftSourceSig, setRubricDraftSourceSig,
    rubricDraftBaseUpdatedAt, setRubricDraftBaseUpdatedAt, setStepConflictNotice, paperRubricSig,
    latestServerStepsRef, latestUpdatedAtRef, stepInputs, setStepInputs, stepDirty, setStepDirty,
  } = draft;
  const { patchMutation, busy } = writes;
  const { questionTitle } = evidence;
  const queryClient = useQueryClient();
  const { push } = useToast();

  const submitStepScoreByKey = (stepKey: string, nextScore: number) => {
    if (busy || isResultSaving(queryClient, item.submissionId, item.id)) return;
    const currentSteps = latestServerStepsRef.current;
    const currentKeys = buildStepKeys(currentSteps);
    const idx = currentKeys.indexOf(stepKey);
    if (idx < 0) {
      setStepConflictNotice('目标采分点已变更，请核对最新步骤后再提交。');
      return;
    }
    const target = currentSteps[idx];
    const rounded = Math.round(nextScore * 100) / 100;
    if (!Number.isFinite(rounded) || rounded < 0 || rounded > target.maxScore) {
      push(`步骤得分必须在 0 到 ${formatScore(target.maxScore)} 之间`, 'error');
      return;
    }
    if (rounded === target.score && !item.stepScoresOverridden) {
      setStepInputs((prev) => ({ ...prev, [stepKey]: String(target.score) }));
      setStepDirty((prev) => {
        if (!prev[stepKey]) return prev;
        const next = { ...prev };
        delete next[stepKey];
        return next;
      });
      return;
    }
    const normStep = (s: string) => s.normalize('NFKC').replace(/\s+/gu, '').trim().toLowerCase();
    const uniqueByName =
      currentSteps.filter((s) => normStep(s.step) === normStep(target.step)).length === 1;

    setStepInputs((prev) => ({ ...prev, [stepKey]: String(rounded) }));
    setStepDirty((prev) => ({ ...prev, [stepKey]: 'unsaved' }));

    if (target.stepId || uniqueByName) {
      // 原子单步更新：只提交目标采分点与新分值，服务端在数据库行锁内基于最新行更新，避免双标签页静默互相覆盖
      patchMutation.mutate({
        targetSubmissionId: item.submissionId,
        targetResultId: item.id,
        questionNo: item.questionNo,
        stepKey,
        body: {
          stepScoreUpdate: target.stepId
            ? { stepId: target.stepId, score: rounded }
            : { step: target.step, score: rounded },
        },
        allowUndo: true,
        wasNeedsReview: requiresReview(item),
        label: (updated) =>
          `${questionTitle}步骤分已保存（合计 ${formatScore(updated.score)} 分）`,
      });
      return;
    }

    const updatedSteps: StepScoreItem[] = currentSteps.map((s, i) =>
      i === idx ? { ...s, score: rounded } : s,
    );
    const total = Math.round(updatedSteps.reduce((acc, s) => acc + s.score, 0) * 100) / 100;
    if (total > item.maxScore) {
      push(
        `步骤得分合计（${formatScore(total)} 分）超过本题满分（${formatScore(item.maxScore)} 分）`,
        'error',
      );
      return;
    }
    patchMutation.mutate({
      targetSubmissionId: item.submissionId,
      targetResultId: item.id,
      questionNo: item.questionNo,
      stepKey,
      body: { stepScores: updatedSteps, expectedUpdatedAt: latestUpdatedAtRef.current },
      allowUndo: true,
      wasNeedsReview: requiresReview(item),
      label: (updated) =>
        `${questionTitle}步骤分已保存（合计 ${formatScore(updated.score)} 分）`,
    });
  };

  const commitStepInputByKey = (stepKey: string) => {
    if (!stepDirty[stepKey] || busy) return;
    const currentSteps = latestServerStepsRef.current;
    const currentKeys = buildStepKeys(currentSteps);
    const idx = currentKeys.indexOf(stepKey);
    if (idx < 0) return;
    const target = currentSteps[idx];
    const raw = (stepInputs[stepKey] ?? '').trim();
    if (!raw) {
      setStepDirty((prev) => {
        const next = { ...prev };
        delete next[stepKey];
        return next;
      });
      setStepInputs((prev) => ({ ...prev, [stepKey]: String(target.score) }));
      return;
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0 || num > target.maxScore) {
      push(`步骤得分必须在 0 到 ${formatScore(target.maxScore)} 之间`, 'error');
      return;
    }
    submitStepScoreByKey(stepKey, num);
  };

  const initFromPaperRubric = () => {
    if (!paperRubric.length || busy) return;
    const seeded: RubricAllocationDraft[] = paperRubric.map((r, idx) => ({
      key: r.id || `rubric-${idx}`,
      stepId: r.id,
      step: r.step,
      maxScore: r.points,
      note: r.rule ?? '',
      // 仅满分正确题默认预填满步骤分；其余判定明确置空为「待分配」，避免点击单步时把其余步骤悄悄按 0 分拉低原总分
      value: item.verdict === 'correct' ? String(r.points) : '',
    }));
    setStepConflictNotice(null);
    setRubricDraftSourceSig(paperRubricSig);
    setRubricDraftBaseUpdatedAt(latestUpdatedAtRef.current);
    setRubricDrafts(seeded);
  };

  const updateRubricDraftValue = (key: string, value: string) => {
    setRubricDrafts((prev) => (prev ? prev.map((d) => (d.key === key ? { ...d, value } : d)) : prev));
  };

  const draftAllocationSummary = useMemo(() => {
    if (!rubricDrafts) return null;
    let assignedCount = 0;
    let sum = 0;
    let allValid = rubricDrafts.length > 0;
    let invalidReason: string | null = null;
    for (const d of rubricDrafts) {
      const raw = d.value.trim();
      if (raw === '') {
        allValid = false;
        continue;
      }
      const num = Number(raw);
      if (!Number.isFinite(num) || num < 0 || num > d.maxScore) {
        allValid = false;
        invalidReason ??= `步骤「${d.step}」得分须在 0 到 ${formatScore(d.maxScore)} 之间`;
        continue;
      }
      assignedCount += 1;
      sum += Math.round(num * 100) / 100;
    }
    const roundedSum = Math.round(sum * 100) / 100;
    const paperMaxSum =
      Math.round(rubricDrafts.reduce((acc, d) => acc + d.maxScore, 0) * 100) / 100;
    const exceedsMax = roundedSum > item.maxScore;
    if (exceedsMax) {
      invalidReason ??= `拟保存合计（${formatScore(roundedSum)} 分）超过本题满分（${formatScore(item.maxScore)} 分）`;
    }
    return {
      assignedCount,
      totalCount: rubricDrafts.length,
      sum: roundedSum,
      paperMaxSum,
      paperMaxMismatch: Math.abs(paperMaxSum - item.maxScore) > 0.01,
      allValid: allValid && !exceedsMax,
      exceedsMax,
      invalidReason,
    };
  }, [rubricDrafts, item.maxScore]);

  const commitRubricAllocation = () => {
    if (!rubricDrafts || !draftAllocationSummary || busy) return;
    if (rubricDraftSourceSig !== paperRubricSig) {
      setStepConflictNotice('原题采分点已变化，请重新打开待分配草稿后再保存。');
      return;
    }
    if (rubricDraftBaseUpdatedAt && item.updatedAt !== rubricDraftBaseUpdatedAt) {
      setStepConflictNotice('本题评分已在后台或其他页面被修改，请核对最新得分后重新打开分配。');
      return;
    }
    if (draftAllocationSummary.invalidReason) {
      push(draftAllocationSummary.invalidReason, 'error');
      return;
    }
    if (!draftAllocationSummary.allValid) {
      push('请先完成全部采分点的得分分配后再保存（未得分步骤请明确填 0）', 'error');
      return;
    }
    const stepScores: StepScoreItem[] = rubricDrafts.map((d) => ({
      stepId: d.stepId,
      step: d.step,
      score: Math.round(Number(d.value.trim()) * 100) / 100,
      maxScore: d.maxScore,
      note: d.note,
    }));
    // 严格提交打开待分配面板时锁定的初始版本号，防止后台刷新悄悄用新版本号覆盖其他页面的改分
    patchMutation.mutate({
      targetSubmissionId: item.submissionId,
      targetResultId: item.id,
      questionNo: item.questionNo,
      body: { stepScores, expectedUpdatedAt: rubricDraftBaseUpdatedAt ?? latestUpdatedAtRef.current },
      allowUndo: true,
      wasNeedsReview: requiresReview(item),
      label: (updated) =>
        `${questionTitle}步骤分已保存（合计 ${formatScore(updated.score)} 分）`,
    });
  };

  return {
    submitStepScoreByKey, commitStepInputByKey, initFromPaperRubric, updateRubricDraftValue,
    draftAllocationSummary, commitRubricAllocation,
  };
}

export type StepEditing = ReturnType<typeof useStepEditing>;
