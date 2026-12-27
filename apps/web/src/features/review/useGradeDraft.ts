import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'framer-motion';
import type { QuestionResult, RubricItem, StepScoreItem } from '@hongbi/schema';
import { sanitizeGradingDisplayText } from '@/lib/format';
import { useReviewChoices } from '../batches/CompactReviewEvidence';
import type { GradeCardProps } from './gradeCard';

export interface RubricAllocationDraft {
  key: string;
  stepId: string;
  step: string;
  maxScore: number;
  note: string;
  value: string;
}

export function buildStepKeys(steps: readonly StepScoreItem[]): string[] {
  const seen = new Map<string, number>();
  return steps.map((s) => {
    const base = s.stepId ? `id:${s.stepId}` : `step:${s.step.trim()}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}#${count}`;
  });
}

const EMPTY_STEP_SCORES: StepScoreItem[] = [];
const EMPTY_RUBRIC: RubricItem[] = [];

export function useGradeDraft(card: GradeCardProps) {
  const { item, selected, savePending, onRegisterRestorer, onDirtyChange } = card;

  const reducedMotion = useReducedMotion();

  const [scoreFlashing, setScoreFlashing] = useState(false);
  const prevItemScoreRef = useRef<number | null>(item.score);
  useEffect(() => {
    if (prevItemScoreRef.current === item.score) return;
    prevItemScoreRef.current = item.score;
    if (reducedMotion) return;
    setScoreFlashing(true);
    const timer = window.setTimeout(() => setScoreFlashing(false), 680);
    return () => window.clearTimeout(timer);
  }, [item.score, reducedMotion]);

  const serverStepScores = item.stepScores ?? EMPTY_STEP_SCORES;
  const paperRubric = item.paperQuestion?.rubric ?? EMPTY_RUBRIC;

  const [scoreInput, setScoreInput] = useState(item.score !== null ? String(item.score) : '');
  const [scoreDirty, setScoreDirty] = useState(false);
  // 每次编辑只允许一次自动提交。失败后仅显式重试、Enter 或再次编辑才能发起保存。
  const saveOnBlur = useRef(false);
  const scoreRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef(false);
  const [commentInput, setCommentInput] = useState(() =>
    item.teacherOverridden ? item.comment : sanitizeGradingDisplayText(item.comment),
  );
  const [commentDirty, setCommentDirty] = useState(false);
  const [commentEditing, setCommentEditing] = useState(false);
  const commentBoxRef = useRef<HTMLDivElement>(null);
  const commentTextareaRef = useRef<HTMLTextAreaElement>(null);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [scoresOpen, setScoresOpen] = useState(false);
  const review = useReviewChoices(item);
  const clearReview = review.clear;
  const [inkOpen, setInkOpen] = useState(false);
  const inkTrigger = useRef<HTMLButtonElement>(null);
  const [stemOpen, setStemOpen] = useState(false);
  const [commentExpanded, setCommentExpanded] = useState(false);
  const [refStepsOpen, setRefStepsOpen] = useState(false);
  const [rubricDrafts, setRubricDrafts] = useState<RubricAllocationDraft[] | null>(null);
  const [rubricDraftSourceSig, setRubricDraftSourceSig] = useState<string | null>(null);
  const [rubricDraftBaseUpdatedAt, setRubricDraftBaseUpdatedAt] = useState<string | null>(null);
  const [stepConflictNotice, setStepConflictNotice] = useState<string | null>(null);

  const paperRubricSig = useMemo(
    () => JSON.stringify(paperRubric.map((r) => [r.id, r.step, r.points, r.rule])),
    [paperRubric],
  );

  const serverStepKeys = useMemo(() => buildStepKeys(serverStepScores), [serverStepScores]);
  const serverStepScoresSig = useMemo(() => JSON.stringify(serverStepScores), [serverStepScores]);
  const stepStructureSig = useMemo(
    () => JSON.stringify(serverStepScores.map((s, i) => [serverStepKeys[i], s.maxScore])),
    [serverStepScores, serverStepKeys],
  );
  const prevStepStructureRef = useRef(stepStructureSig);
  const latestServerStepsRef = useRef<StepScoreItem[]>(serverStepScores);
  latestServerStepsRef.current = serverStepScores;
  const latestUpdatedAtRef = useRef(item.updatedAt);
  latestUpdatedAtRef.current = item.updatedAt;

  const [stepInputs, setStepInputs] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    serverStepScores.forEach((s, i) => {
      initial[serverStepKeys[i]] = String(s.score);
    });
    return initial;
  });
  const [stepDirty, setStepDirty] = useState<Record<string, 'editing' | 'unsaved'>>({});
  const stepDirtyRef = useRef(stepDirty);
  stepDirtyRef.current = stepDirty;

  useEffect(() => {
    if (serverStepScores.length > 0 && rubricDrafts !== null) {
      const hadTyped = rubricDrafts.some((d) => d.value.trim() !== '');
      setRubricDrafts(null);
      setRubricDraftSourceSig(null);
      setRubricDraftBaseUpdatedAt(null);
      if (hadTyped) {
        setStepConflictNotice('后台刷新已返回步骤分，原题待分配草稿已收起，请核对最新得分。');
      }
    }
  }, [serverStepScores.length, rubricDrafts]);

  useEffect(() => {
    if (rubricDrafts && rubricDraftSourceSig !== paperRubricSig) {
      setRubricDrafts(null);
      setRubricDraftSourceSig(null);
      setRubricDraftBaseUpdatedAt(null);
      setStepConflictNotice('原题采分点已在后台发生变化，旧待分配草稿已作废，请重新打开并分配。');
    }
  }, [paperRubricSig, rubricDrafts, rubricDraftSourceSig]);

  useEffect(() => {
    if (rubricDrafts && rubricDraftBaseUpdatedAt && item.updatedAt !== rubricDraftBaseUpdatedAt) {
      setRubricDrafts(null);
      setRubricDraftSourceSig(null);
      setRubricDraftBaseUpdatedAt(null);
      setStepConflictNotice('本题评分已在后台或其他页面被修改，旧待分配草稿已作废，请核对最新得分后重新打开。');
    }
  }, [item.updatedAt, rubricDrafts, rubricDraftBaseUpdatedAt]);

  useEffect(() => {
    const structureChanged = prevStepStructureRef.current !== stepStructureSig;
    prevStepStructureRef.current = stepStructureSig;

    const currentSteps = latestServerStepsRef.current;
    const currentKeys = buildStepKeys(currentSteps);

    if (structureChanged) {
      const hadDirty = Object.keys(stepDirtyRef.current).length > 0;
      const fresh: Record<string, string> = {};
      currentSteps.forEach((s, i) => {
        fresh[currentKeys[i]] = String(s.score);
      });
      setStepInputs(fresh);
      if (hadDirty) {
        setStepDirty({});
        setStepConflictNotice('后台刷新更新了采分点结构，未提交的步骤分草稿已重置，请核对后重新输入。');
      }
      return;
    }

    setStepInputs((prev) => {
      const next: Record<string, string> = {};
      currentSteps.forEach((s, i) => {
        const key = currentKeys[i];
        next[key] = stepDirtyRef.current[key] && prev[key] !== undefined ? prev[key] : String(s.score);
      });
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(next);
      if (prevKeys.length === nextKeys.length && nextKeys.every((k) => prev[k] === next[k])) {
        return prev;
      }
      return next;
    });
  }, [stepStructureSig, serverStepScoresSig, item.updatedAt]);

  // 后台刷新只同步非编辑中字段，绝不打断或覆盖教师正在输入的分数与评语
  useEffect(() => {
    if (!scoreDirty) setScoreInput(item.score !== null ? String(item.score) : '');
    if (!commentDirty) {
      setCommentInput(item.teacherOverridden ? item.comment : sanitizeGradingDisplayText(item.comment));
    }
  }, [item.score, item.comment, item.teacherOverridden, item.updatedAt, scoreDirty, commentDirty]);

  const applyRestoredResult = useCallback((restored: QuestionResult) => {
    clearReview();
    const restoredSteps = restored.stepScores ?? [];
    latestServerStepsRef.current = restoredSteps;
    latestUpdatedAtRef.current = restored.updatedAt;
    const restoredKeys = buildStepKeys(restoredSteps);
    const restoredInputs: Record<string, string> = {};
    restoredSteps.forEach((s, i) => {
      restoredInputs[restoredKeys[i]] = String(s.score);
    });
    prevStepStructureRef.current = JSON.stringify(
      restoredSteps.map((s, i) => [restoredKeys[i], s.maxScore]),
    );
    setScoreDirty(false);
    setCommentDirty(false);
    setStepDirty({});
    setStepConflictNotice(null);
    setRubricDrafts(null);
    setRubricDraftSourceSig(null);
    setRubricDraftBaseUpdatedAt(null);
    setStepInputs(restoredInputs);
    setScoreInput(restored.score !== null ? String(restored.score) : '');
    setCommentInput(
      restored.teacherOverridden ? restored.comment : sanitizeGradingDisplayText(restored.comment),
    );
  }, [clearReview]);

  useEffect(() => {
    onRegisterRestorer(item.id, applyRestoredResult);
    return () => onRegisterRestorer(item.id, null);
  }, [item.id, applyRestoredResult, onRegisterRestorer]);

  // 仅标记“尚未提交”的本地草稿（已按 Enter/保存发往服务端的在途请求不阻止慢网切卷）
  const hasUnsavedEdits = scoreDirty || commentDirty || Object.keys(stepDirty).length > 0 || rubricDrafts !== null;
  const hasUnsavedDraft = !savePending && (hasUnsavedEdits || review.count > 0);
  useEffect(() => {
    onDirtyChange?.(item.id, hasUnsavedDraft);
    return () => onDirtyChange?.(item.id, false);
  }, [item.id, hasUnsavedDraft, onDirtyChange]);
  useEffect(() => {
    if (!review.stale) return;
    clearReview();
    setStepConflictNotice('本题评分已更新，请核对最新分歧后重新选择。');
  }, [review.stale, clearReview]);

  const wasSelected = useRef(selected);
  useEffect(() => {
    const leaving = wasSelected.current && !selected;
    wasSelected.current = selected;
    if (!leaving) return;
    setStepsOpen(false);
    setRefStepsOpen(false);
    setInkOpen(false);
    setStemOpen(false);
    if (!Object.keys(stepDirtyRef.current).length) setScoresOpen(false);
  }, [selected]);

  return {
    reducedMotion, scoreFlashing, serverStepScores, paperRubric, scoreInput, setScoreInput, scoreDirty,
    setScoreDirty, saveOnBlur, scoreRef, returnFocus, commentInput, setCommentInput, commentDirty,
    setCommentDirty, commentEditing, setCommentEditing, commentBoxRef, commentTextareaRef, stepsOpen,
    setStepsOpen, scoresOpen, setScoresOpen, review, clearReview, inkOpen, setInkOpen, inkTrigger,
    stemOpen, setStemOpen, commentExpanded, setCommentExpanded, refStepsOpen, setRefStepsOpen,
    rubricDrafts, setRubricDrafts, rubricDraftSourceSig, setRubricDraftSourceSig,
    rubricDraftBaseUpdatedAt, setRubricDraftBaseUpdatedAt, stepConflictNotice, setStepConflictNotice,
    paperRubricSig, serverStepKeys, latestServerStepsRef, latestUpdatedAtRef, stepInputs, setStepInputs,
    stepDirty, setStepDirty, applyRestoredResult, hasUnsavedEdits,
  };
}

export type GradeDraft = ReturnType<typeof useGradeDraft>;
