import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Link,
} from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import { extractResultPositionWarning } from '@hongbi/schema';
import type {
  ErrorTag,
  QuestionResult,
  RubricItem,
  StepScoreItem,
} from '@hongbi/schema';
import {
  RotateCw,
  Check,
  X,
  Minus,
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Scissors,
  Merge,
  Trash2,
  SlidersHorizontal,
  FileText,
  ListChecks,
  Scale,
  ShieldCheck,
  ExternalLink,
  Pencil,
} from 'lucide-react';
import { api } from '@/lib/api';
import {
  AnswerRegionManagerBar,
  PositionWarningBanner,
} from '../batches/AnswerRegionManagerBar';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';
import { QuickCommentChips, appendQuickCommentPhrase } from '../batches/QuickCommentChips';
import {
  ERROR_TAG_OPTIONS,
  formatQuestionHeading,
  formatScore,
  getErrorTagMeta,
  getResultStatusMeta,
  getVerdictMeta,
  sanitizeGradingDisplayText,
} from '@/lib/format';
import { resultPosition } from '../batches/resultPosition';
import { AnswerSlicePreview } from '@/components/CompositeQuestionView';
import { MathText } from '@/components/MathText';
import {
  buildCompactJudgmentModel,
  classifyObjectiveQuestion,
  CompactPartResultsBar,
  CompactStemSection,
  ProcessScoreBar,
  requiresReview,
  ReviewActions,
  ReviewDisputes,
  useReviewChoices,
  type ReviewChoice,
  extractCompactTriageFocus,
  shouldDeferAnswerSlice,
} from '../batches/CompactReviewEvidence';
import {
  Badge,
  Button,
  Input,
  Select,
  Textarea,
} from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  CollapseMotion,
  EASE_EDITORIAL,
} from '@/components/ui/motion';
import { useToast } from '@/app/providers';

import { mergeResultIntoSubmissionCache, invalidateBatchAndAssignmentCaches } from './gradeCache';
type ResultItem = EnrichedSubmissionResult;
const ERROR_TAG_SELECT_OPTIONS = [{ value: '', label: '未标注' }, ...ERROR_TAG_OPTIONS];
export interface GradeWrite {
  targetSubmissionId: string;
  targetResultId: string;
  questionNo: string;
}

export type GradeSaved = (write: GradeWrite, order: number, label: string, token: string | null, undoLabel: string) => void;

// React 重绘前也要拦截同一题的重复保存（如失焦后立即点击判分或按快捷键）。
export function isResultSaving(client: ReturnType<typeof useQueryClient>, submissionId: string, resultId: string) {
  return client.isMutating({
    mutationKey: ['grade-result', submissionId],
    predicate: (mutation) => (mutation.state.variables as GradeWrite).targetResultId === resultId,
  }) > 0;
}

export interface SplitPartDraft {
  questionNo: string;
  maxScore: string;
  score: string;
  comment: string;
}

interface RubricAllocationDraft {
  key: string;
  stepId: string;
  step: string;
  maxScore: number;
  note: string;
  value: string;
}

function buildStepKeys(steps: readonly StepScoreItem[]): string[] {
  const seen = new Map<string, number>();
  return steps.map((s) => {
    const base = s.stepId ? `id:${s.stepId}` : `step:${s.step.trim()}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}#${count}`;
  });
}

const EMPTY_STRINGS: string[] = [];
const EMPTY_STEP_SCORES: StepScoreItem[] = [];
const EMPTY_RUBRIC: RubricItem[] = [];

const STANDALONE_MATH_STEM_PROMPT_RE =
  /^(?:[\d（(一二三四五六七八九十]+[.)、）]\s*)?(?:计算|化简|先化简|解方程|解不等式|分解因式|求值|求证|证明|已知|如图|设|若|求下列|下列说法|下列)/;
const LATEX_MATH_EXPR_RE =
  /(?:\\(?:frac|dfrac|tfrac|sqrt|sum|int|lim|sin|cos|tan|log|ln)|\$[^$]+\$)/;
const GRADING_META_LEAK_RE =
  /(?:待复核|待确认|分值未知|未显示对应题号|暂填|留空|扣\s*\d|漏写|笔误|批改|评语)/;

function hasStandaloneMathStemStructure(stem: string): boolean {
  const trimmed = stem.trim();
  if (!trimmed || GRADING_META_LEAK_RE.test(trimmed)) return false;
  return STANDALONE_MATH_STEM_PROMPT_RE.test(trimmed) || LATEX_MATH_EXPR_RE.test(trimmed);
}

function normalizeForDedupe(text: string): string {
  return sanitizeGradingDisplayText(text)
    .replace(/\\[a-zA-Z]+/g, ' ')
    .replace(/[{}]/g, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s$，,。.;；:：!！?？、()（）[\]【】'"`~·\-—_]+/g, '');
}

/** 智能去重：识别原题与 AI 批改评语完全一致或高度重合时返回 true，避免同段长文重复贴两遍 */
export function isRedundantStemVsComment(stem: string, comment: string): boolean {
  const a = normalizeForDedupe(stem);
  const b = normalizeForDedupe(comment);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length < b.length * 0.55) return false;
  if (hasStandaloneMathStemStructure(stem)) return false;

  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length >= 12 && longer.includes(shorter) && shorter.length / longer.length >= 0.72) {
    return true;
  }
  if (shorter.length >= 20) {
    const bigramsA = new Set<string>();
    for (let i = 0; i < a.length - 1; i++) bigramsA.add(a.slice(i, i + 2));
    const bigramsB = new Set<string>();
    for (let i = 0; i < b.length - 1; i++) bigramsB.add(b.slice(i, i + 2));
    if (bigramsA.size === 0 || bigramsB.size === 0) return false;
    let intersection = 0;
    for (const bg of bigramsA) {
      if (bigramsB.has(bg)) intersection += 1;
    }
    const dice = (2 * intersection) / (bigramsA.size + bigramsB.size);
    if (dice >= 0.82) return true;
  }
  return false;
}

function sameReading(a: string, b: string): boolean {
  const clean = (value: string) => value.trim().replace(/[。！？]+$/, '');
  return clean(a) === clean(b);
}

export function defaultSplitParts(item: ResultItem): SplitPartDraft[] {
  const half1 = Math.floor((item.maxScore / 2) * 2) / 2;
  const half2 = Math.max(0, Number((item.maxScore - half1).toFixed(2)));
  const base = item.questionNo.replace(/[（(]\d+[)）]$/, '');
  return [
    { questionNo: `${base}(1)`, maxScore: String(half1 || 1), score: '', comment: '' },
    { questionNo: `${base}(2)`, maxScore: String(half2 || 1), score: '', comment: '' },
  ];
}

/** 题卡：1 键秒改（带 6 秒 Toast 撤销与 Ctrl/⌘+Z 撤销）+ 紧凑摘要行 + 原地拆小问 / 与下题合并 / 删题 / 独立 AI 重批 */
export function QuestionResultCard({
  batchId,
  item,
  nextItem,
  selected,
  compact,
  actionHost,
  advance,
  currentPage,
  aiCallScope,
  regradingPending,
  undoPendingExternal,
  savePending,
  submissionDone,
  onSelect,
  onJumpPage,
  onAfterReview,
  onRegisterRestorer,
  onBeginSave,
  onGradeSaved,
  onQuickRegrade,
  onOpenCustomRegrade,
  onOpenCalibrate,
  onRequestSplit,
  onRequestMergeWithNext,
  onRequestDelete,
  onRequestRecropSlice,
  onRequestRecropReplaceAll,
  onSelectRegion,
  onDeleteRegion,
  activeRegionIndex = null,
  deletingRegionIndex = null,
  onDirtyChange,
  submissionPageCount = 0,
}: {
  batchId?: string;
  item: ResultItem;
  nextItem: ResultItem | null;
  selected: boolean;
  compact: boolean;
  actionHost: HTMLElement | null;
  advance: boolean;
  currentPage: number;
  aiCallScope: 'whole_paper' | 'single_regrade';
  regradingPending: boolean;
  undoPendingExternal: boolean;
  savePending: boolean;
  submissionDone: boolean;
  submissionPageCount?: number;
  activeRegionIndex?: number | null;
  deletingRegionIndex?: number | null;
  onSelect: () => void;
  onJumpPage: (page: number) => void;
  onAfterReview: (itemId: string, targetSubmissionId: string, includeDisputes?: boolean) => void;
  onRegisterRestorer: (resultId: string, fn: ((restored: QuestionResult) => void) | null) => void;
  onBeginSave: (write: GradeWrite) => Promise<number>;
  onGradeSaved: GradeSaved;
  onQuickRegrade: (item: ResultItem) => void;
  onOpenCustomRegrade?: (item: ResultItem) => void;
  onOpenCalibrate?: (item: ResultItem) => void;
  onRequestSplit: (item: ResultItem) => void;
  onRequestMergeWithNext: (first: ResultItem, second: ResultItem) => void;
  onRequestDelete: (item: ResultItem) => void;
  onRequestRecropSlice?: (item: ResultItem) => void;
  onRequestRecropReplaceAll?: (item: ResultItem) => void;
  onSelectRegion?: (item: ResultItem, regionIndex: number, page: number) => void;
  onDeleteRegion?: (item: ResultItem, regionIndex: number) => void;
  onDirtyChange?: (resultId: string, dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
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

  const distinctPages = useMemo(() => resultPosition(item, submissionPageCount).pages, [item, submissionPageCount]);
  const studentSteps = item.studentSteps ?? EMPTY_STRINGS;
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

  const patchMutation = useMutation({
    mutationKey: ['grade-result', item.submissionId],
    onMutate: onBeginSave,
    mutationFn: async (vars: {
      targetSubmissionId: string;
      targetResultId: string;
      questionNo: string;
      body: Parameters<typeof api.patchResult>[1];
      stepKey?: string;
      allowUndo?: boolean;
      wasNeedsReview?: boolean;
      includeDisputes?: boolean;
      label?: string | ((updated: QuestionResult) => string);
    }) => {
      const updated = await api.patchResult(vars.targetResultId, vars.body);
      const undoToken = api.getLastUndoToken(vars.targetResultId);
      return { updated, undoToken };
    },
    onSuccess: ({ updated, undoToken }, vars, order) => {
      clearReview();
      const nextSteps = updated.stepScores ?? [];
      latestServerStepsRef.current = nextSteps;
      latestUpdatedAtRef.current = updated.updatedAt;
      // 同步合入详情缓存（保留 paperQuestion 并重算总分与待核数），连续修改多个采分点绝不使用旧快照
      mergeResultIntoSubmissionCache(queryClient, vars.targetSubmissionId, updated, batchId);
      if (vars.body.score !== undefined) setScoreDirty(false);
      if (vars.body.comment !== undefined) {
        setCommentDirty(false);
        setCommentEditing(false);
      }
      // 单步重试期间，其他步骤可能仍有未提交的修改。
      const savedKey = vars.stepKey;
      if (savedKey) {
        setStepDirty((prev) => {
          const next = { ...prev };
          delete next[savedKey];
          return next;
        });
        const hasOtherStepDraft = Object.keys(stepDirty).some((key) => key !== savedKey);
        if (!selected && !hasOtherStepDraft && !scoreDirty && !commentDirty && rubricDrafts === null) {
          setScoresOpen(false);
        }
      }
      setStepConflictNotice(null);
      if (nextSteps.length > 0) {
        setRubricDrafts(null);
        setRubricDraftSourceSig(null);
        setRubricDraftBaseUpdatedAt(null);
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      const resolvedHeading = formatQuestionHeading(vars.questionNo);
      const resolvedLabel = typeof vars.label === 'function' ? vars.label(updated) : vars.label;
      onGradeSaved(vars, order, resolvedLabel || '', vars.allowUndo ? undoToken : null,
        `已撤销${resolvedHeading}改判并恢复原状态`);
      if (vars.wasNeedsReview && updated.status === 'ok') {
        onAfterReview(vars.targetResultId, vars.targetSubmissionId, vars.includeDisputes);
      }
    },
    onError: (err, vars) => {
      push((err as Error).message, 'error');
      const status = (err as { status?: number }).status;
      if (status === 409) {
        void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      }
    },
  });

  const resolveRecheckMutation = useMutation({
    mutationKey: ['grade-result', item.submissionId],
    mutationFn: async (vars: {
      targetResultId: string;
      targetSubmissionId: string;
      questionNo: string;
      choice: 'primary' | 'recheck';
      expectedUpdatedAt: string;
      wasNeedsReview: boolean;
    }) => {
      const updated = await api.resolveRecheck(vars.targetResultId, {
        choice: vars.choice,
        expectedUpdatedAt: vars.expectedUpdatedAt,
      });
      const undoToken = api.getLastUndoToken(vars.targetResultId);
      return { updated, undoToken };
    },
    onMutate: onBeginSave,
    onSuccess: ({ updated, undoToken }, vars, order) => {
      clearReview();
      const nextSteps = updated.stepScores ?? [];
      latestServerStepsRef.current = nextSteps;
      latestUpdatedAtRef.current = updated.updatedAt;
      const nextKeys = buildStepKeys(nextSteps);
      const nextInputs: Record<string, string> = {};
      nextSteps.forEach((s, i) => {
        nextInputs[nextKeys[i]] = String(s.score);
      });
      prevStepStructureRef.current = JSON.stringify(nextSteps.map((s, i) => [nextKeys[i], s.maxScore]));
      mergeResultIntoSubmissionCache(queryClient, vars.targetSubmissionId, updated, batchId);
      setScoreDirty(false);
      setCommentDirty(false);
      setCommentEditing(false);
      setStepDirty({});
      setStepConflictNotice(null);
      setRubricDrafts(null);
      setRubricDraftSourceSig(null);
      setRubricDraftBaseUpdatedAt(null);
      setStepInputs(nextInputs);
      setScoreInput(updated.score !== null ? String(updated.score) : '');
      setCommentInput(
        updated.teacherOverridden ? updated.comment : sanitizeGradingDisplayText(updated.comment),
      );
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      const resolvedHeading = formatQuestionHeading(vars.questionNo);
      const toastLabel =
        vars.choice === 'recheck'
          ? updated.score !== null
            ? `${resolvedHeading}已采纳自动复核建议（${formatScore(updated.score)} 分）`
            : `${resolvedHeading}已采纳自动复核建议（转人工判分）`
          : `${resolvedHeading}已采纳主审原判`;
      onGradeSaved(vars, order, toastLabel, undoToken, `已撤销${resolvedHeading}复核裁定并恢复分歧状态`);
      if (vars.wasNeedsReview && updated.status === 'ok') {
        onAfterReview(vars.targetResultId, vars.targetSubmissionId, true);
      }
    },
    onError: (err, vars) => {
      push((err as Error).message, 'error');
      if ((err as { status?: number }).status === 409) {
        void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      }
    },
  });

  useLayoutEffect(() => {
    if (patchMutation.isPending || !returnFocus.current) return;
    returnFocus.current = false;
    if (patchMutation.isError && selected && document.activeElement === document.body) {
      scoreRef.current?.focus({ preventScroll: true });
    }
  }, [patchMutation.isError, patchMutation.isPending, selected]);

  const isRegrading = item.status === 'regrading' || regradingPending;
  const saving =
    savePending ||
    patchMutation.isPending ||
    resolveRecheckMutation.isPending ||
    undoPendingExternal ||
    isRegrading ||
    !submissionDone;
  const deciding = review.count > 0;
  const busy = saving || deciding;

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
  const vMeta = getVerdictMeta(item.verdict);
  const sMeta = getResultStatusMeta(item.status);
  const showCompactRow =
    compact &&
    !hasUnsavedEdits &&
    !review.differences.length &&
    !savePending &&
    !patchMutation.isPending &&
    !resolveRecheckMutation.isPending &&
    !undoPendingExternal;

  const questionTitle = formatQuestionHeading(item.questionNo);
  const scoreMaxPending =
    item.maxScore === 0 && (item.score === null || item.status === 'needs_review');

  const quickGrade = (verdict: 'correct' | 'wrong' | 'blank', score: number, label: string) => {
    if (busy || isResultSaving(queryClient, item.submissionId, item.id)) return;
    if (verdict === 'correct' && item.maxScore <= 0) return;
    saveOnBlur.current = false;
    if (!selected) onSelect();
    patchMutation.mutate({
      targetSubmissionId: item.submissionId,
      targetResultId: item.id,
      questionNo: item.questionNo,
      body: { verdict, score },
      allowUndo: true,
      wasNeedsReview: requiresReview(item),
      label: `${questionTitle}已标为${label}`,
    });
  };

  const commitScore = () => {
    if (!scoreDirty || busy || isResultSaving(queryClient, item.submissionId, item.id)) return;
    const raw = scoreInput.trim();
    if (!raw) {
      setScoreDirty(false);
      setScoreInput(item.score !== null ? String(item.score) : '');
      return;
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0 || num > item.maxScore) {
      push(`得分必须在 0 到 ${item.maxScore} 之间`, 'error');
      return;
    }
    if (num === item.score && item.status === 'ok') {
      setScoreDirty(false);
      return;
    }
    saveOnBlur.current = false;
    returnFocus.current = document.activeElement === scoreRef.current;
    patchMutation.mutate({
      targetSubmissionId: item.submissionId,
      targetResultId: item.id,
      questionNo: item.questionNo,
      body: { score: num },
      allowUndo: true,
      wasNeedsReview: requiresReview(item),
      label: `${questionTitle}得分已改为 ${formatScore(num)} 分`,
    });
  };

  const commitComment = () => {
    if (!commentDirty || busy) return;
    patchMutation.mutate({
      targetSubmissionId: item.submissionId,
      targetResultId: item.id,
      questionNo: item.questionNo,
      body: { comment: commentInput },
    });
  };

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

  // 满分正确题隐藏错因编辑，与后端「verdict === 'correct' 强制清空 errorTag」保持严格一致
  const showErrorTagSelector = item.verdict !== 'correct';
  const activeErrorTag = item.errorTag && getErrorTagMeta(item.errorTag) ? item.errorTag : '';
  const refAnswerLatex =
    item.paperQuestion?.answerLatex?.trim() || item.draftQuestion?.answerLatex?.trim() || '';
  const refKeySteps = !item.paperQuestion ? (item.draftQuestion?.keySteps ?? EMPTY_STRINGS) : EMPTY_STRINGS;
  const hasRefSection = Boolean(refAnswerLatex) || refKeySteps.length > 0;
  const studentAnswer = item.studentAnswerLatex?.trim() || item.selectedOption?.trim() || '';
  const visibleAnswer = studentAnswer || studentSteps[0];
  const hasStudentSection = Boolean(visibleAnswer);
  const showTranscript = studentSteps.length > 1 ||
    (studentSteps.length === 1 && !sameReading(studentSteps[0], visibleAnswer));
  const objectiveCls = useMemo(() => classifyObjectiveQuestion(item), [item]);
  const isChoice = objectiveCls.isChoice;
  const isObjective = objectiveCls.isObjective;
  const needsReview = item.status === 'needs_review' || item.verdict === 'review' ||
    item.recheck?.status === 'pending' || review.differences.length > 0;
  const positionWarning = useMemo(() => extractResultPositionWarning(item), [item]);
  const hasInk = Boolean(item.answerSliceKey || item.answerRegions?.length);
  const deferInk = !needsReview && shouldDeferAnswerSlice(item, objectiveCls);
  const regionActionsDisabled = busy || !submissionDone || item.status === 'regrading';
  const recropDisabled = regionActionsDisabled || deletingRegionIndex !== null;
  const recrop = submissionPageCount > 0 && onRequestRecropSlice
    ? () => {
        if (recropDisabled) return;
        setInkOpen(true);
        onRequestRecropSlice(item);
      }
    : undefined;
  const recropReplaceAll = submissionPageCount > 0 && onRequestRecropReplaceAll
    ? () => {
        if (recropDisabled) return;
        setInkOpen(true);
        onRequestRecropReplaceAll(item);
      }
    : undefined;
  const handleCardDeleteRegion = onDeleteRegion
    ? (idx: number) => {
        setInkOpen(true);
        onDeleteRegion(item, idx);
      }
    : undefined;
  const rawRecognizedStem = !item.paperQuestion
    ? item.wrongExcerptLatex?.trim() || item.draftQuestion?.stemLatex?.trim() || ''
    : '';
  const sanitizedCommentDisplay = useMemo(
    () => sanitizeGradingDisplayText(commentInput),
    [commentInput],
  );
  const recognizedStemLatex = useMemo(() => {
    if (!rawRecognizedStem) return '';
    if (isRedundantStemVsComment(rawRecognizedStem, item.comment)) return '';
    return sanitizeGradingDisplayText(rawRecognizedStem);
  }, [rawRecognizedStem, item.comment]);
  const triageFocusSummary = useMemo(
    () => (needsReview ? extractCompactTriageFocus(item) : null),
    [item, needsReview],
  );
  const judgment = useMemo(
    () =>
      buildCompactJudgmentModel({
        needsReview,
        triageFocusSummary,
        sanitizedComment: sanitizedCommentDisplay,
        recheckPending: item.recheck?.status === 'pending',
        teacherOverridden: item.teacherOverridden,
      }),
    [needsReview, triageFocusSummary, sanitizedCommentDisplay, item.recheck?.status, item.teacherOverridden],
  );
  const hasStemBlock = Boolean(item.paperQuestion || recognizedStemLatex);
  const paperFigureImageUrl = item.paperQuestion?.figureImageKey
    ? item.paperQuestion.fromPool
      ? api.poolQuestionFigureUrl(item.paperQuestion.id, item.paperQuestion.figureImageKey)
      : api.paperQuestionFigureUrl(
          item.paperQuestion.paperId,
          item.paperQuestion.id,
          item.paperQuestion.figureImageKey,
        )
    : null;
  const commentLabel = item.teacherOverridden || commentDirty ? '教师评语' : 'AI 批改评语';
  const openCommentEditor = () => {
    if (busy) return;
    if (!commentDirty && !item.teacherOverridden) {
      setCommentInput(sanitizeGradingDisplayText(item.comment));
    }
    setCommentEditing(true);
    window.setTimeout(() => {
      const el = commentTextareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }, 0);
  };
  const handlePickQuickPhrase = (phrase: string) => {
    if (busy) return;
    const next = appendQuickCommentPhrase(commentInput, phrase);
    setCommentInput(next);
    setCommentDirty(true);
    setCommentEditing(true);
    window.setTimeout(() => commentTextareaRef.current?.focus(), 0);
  };

  const pendingReview = item.recheck?.status === 'pending';
  const alreadyConfirmed = item.status === 'ok' && item.teacherOverridden && !pendingReview && !review.differences.length;
  const needsScore = item.score === null || (pendingReview && item.verdict === 'review');
  const canConfirm = !saving && !hasUnsavedEdits && (!alreadyConfirmed || advance) &&
    (!deciding || review.count === review.differences.length);
  const confirm = (whole?: ReviewChoice) => {
    if (!canConfirm || isResultSaving(queryClient, item.submissionId, item.id)) return;
    if (!whole && !deciding && needsScore) {
      scoreRef.current?.focus();
      return;
    }
    const write = {
      targetResultId: item.id,
      targetSubmissionId: item.submissionId,
      questionNo: item.questionNo,
      wasNeedsReview: advance || requiresReview(item),
    };
    const decision = review.decision(whole ?? (deciding ? undefined : 'primary'));
    if (typeof decision === 'string') {
      resolveRecheckMutation.mutate({ ...write, choice: decision, expectedUpdatedAt: item.updatedAt });
    } else if (alreadyConfirmed) {
      onAfterReview(item.id, item.submissionId, true);
    } else {
      patchMutation.mutate({ ...write, body: decision, allowUndo: true, includeDisputes: true, label: `${questionTitle}已确认` });
    }
  };

  if (showCompactRow) {
    const pageLabel =
      distinctPages.length > 1
        ? `P${distinctPages[0]}-${distinctPages[distinctPages.length - 1]}`
        : `P${distinctPages[0] ?? '—'}`;
    return (
      <div
        role="button"
        tabIndex={0}
        data-compact-row="true"
        data-result-id={item.id}
        aria-label={`展开${questionTitle}（${pageLabel}，${vMeta.label}，${formatScore(item.score)} / ${formatScore(item.maxScore)} 分）`}
        onClick={onSelect}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelect();
          }
        }}
        className="group flex min-w-0 items-center justify-between gap-2 px-5 py-2.5 text-xs transition-colors hover:bg-[var(--bg-subtle)]/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)] cursor-pointer"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <span title={questionTitle} className="w-24 shrink-0 truncate whitespace-nowrap font-serif text-[14.5px] font-semibold tabular-nums text-[var(--ink-primary)]">
            {questionTitle}
          </span>
          <span className="shrink-0 whitespace-nowrap font-mono-data text-[12px] tabular-nums text-[var(--ink-muted)]">
            {pageLabel}
          </span>
          <span
            className={cn(
              'truncate whitespace-nowrap text-[12px] font-medium',
              vMeta.tone === 'correct'
                ? 'text-[var(--verdict-correct)]'
                : vMeta.tone === 'wrong'
                  ? 'text-[var(--verdict-wrong)]'
                  : 'text-[var(--verdict-review)]',
            )}
          >
            {vMeta.symbol} {vMeta.label}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          <span className="min-w-16 whitespace-nowrap text-right font-mono-data text-[13.5px] font-semibold tabular-nums text-[var(--ink-primary)]">
            {scoreMaxPending ? '分值待定' : `${formatScore(item.score)} / ${formatScore(item.maxScore)}`}
          </span>
          <span className="inline-flex items-center gap-0.5 whitespace-nowrap text-[12px] text-[var(--ink-muted)] group-hover:text-[var(--brand)]">
            展开
            <ChevronDown className="h-3 w-3" />
          </span>
        </div>
      </div>
    );
  }

  return (
    <article
      onFocusCapture={(event) => {
        // 子控件会阻止 click 冒泡，键盘聚焦时也要同步右栏选题与左侧原卷。排除 Portal 内控件。
        if (!selected && event.currentTarget.contains(event.target)) onSelect();
      }}
      onClickCapture={(event) => {
        // 部分触屏浏览器点击按钮不会先聚焦。
        if (!selected && event.currentTarget.contains(event.target as Node)) onSelect();
      }}
      onClick={onSelect}
      data-result-card="expanded"
      tabIndex={-1}
      aria-current={selected || undefined}
      data-result-id={item.id}
      className={cn(
        'relative space-y-2 px-3.5 py-2.5 transition-colors duration-150 cursor-pointer',
        selected
          ? 'bg-[var(--brand-tint)]/35 shadow-[inset_3px_0_0_var(--brand)]'
          : needsReview
            ? 'bg-[var(--bg-subtle)] shadow-[inset_3px_0_0_var(--verdict-review)] hover:bg-[var(--bg-canvas)]'
            : 'hover:bg-[var(--bg-subtle)]/40',
      )}
    >
      {/* 1. 题号主标与右对齐放大赋分锚点行 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-serif text-[17px] sm:text-[18px] font-bold tracking-tight text-[var(--ink-primary)]">
            {questionTitle}
          </span>
          {distinctPages.length > 1 ? (
            <div className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
              {distinctPages.map((p) => {
                const activePage = selected && currentPage === p;
                return (
                  <button
                    key={p}
                    type="button"
                    aria-label={`${questionTitle}跳转到第 ${p} 页`}
                    aria-pressed={activePage}
                    onClick={() => onJumpPage(p)}
                    className={cn(
                      'border-b px-1 font-mono-data text-[12px] leading-tight transition-colors cursor-pointer',
                      activePage
                        ? 'border-[var(--brand)] font-semibold text-[var(--brand)]'
                        : 'border-transparent text-[var(--ink-muted)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    P{p}
                  </button>
                );
              })}
            </div>
          ) : distinctPages.length === 1 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onJumpPage(distinctPages[0]);
              }}
              title={`定位到原卷第 ${distinctPages[0]} 页`}
              className="border-b border-transparent px-0.5 font-mono-data text-[12px] leading-tight text-[var(--ink-muted)] hover:border-[var(--brand)] hover:text-[var(--brand)] cursor-pointer"
            >
              P{distinctPages[0]}
            </button>
          )}
          <span
            className={cn(
              'text-[12.5px] font-semibold',
              vMeta.tone === 'correct'
                ? 'text-[var(--verdict-correct)]'
                : vMeta.tone === 'wrong'
                  ? 'text-[var(--verdict-wrong)]'
                  : 'text-[var(--verdict-review)]',
            )}
          >
            {vMeta.symbol} {vMeta.label}
          </span>
          {item.status !== 'ok' && (
            <Badge tone={sMeta.tone} pulse={sMeta.pulse}>
              {sMeta.label}
            </Badge>
          )}
          {item.teacherOverridden && (
            <span className="text-[12px] text-[var(--ink-muted)]">已人工改判</span>
          )}
          {item.recheck?.status === 'agreed' && !review.differences.length && (
            <span
              title="自动复核核验一致"
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--verdict-correct)]"
            >
              <ShieldCheck className="h-3 w-3" />
              复核一致
            </span>
          )}
          {item.recheck?.status === 'adopted_primary' && (
            <span className="text-[12px] text-[var(--ink-muted)]">已采纳主审</span>
          )}
          {item.recheck?.status === 'adopted_recheck' && (
            <span className="text-[12px] text-[var(--brand)]">已采纳复核</span>
          )}

          {showErrorTagSelector && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="inline-flex items-center"
              title="点击原地切换本题错因标签"
            >
              <Select
                aria-label="错因标签"
                size="sm"
                value={activeErrorTag}
                placeholder="未标注"
                options={ERROR_TAG_SELECT_OPTIONS}
                disabled={busy}
                onValueChange={(val) => {
                  const nextTag = (val || null) as ErrorTag | null;
                  if (nextTag === (item.errorTag ?? null)) return;
                  patchMutation.mutate({
                    targetSubmissionId: item.submissionId,
                    targetResultId: item.id,
                    questionNo: item.questionNo,
                    body: { errorTag: nextTag },
                    allowUndo: true,
                    label: nextTag
                      ? `${questionTitle}错因已标为「${getErrorTagMeta(nextTag)?.label ?? nextTag}」`
                      : `已清除${questionTitle}错因标签`,
                  });
                }}
                className={cn(
                  'h-6 max-sm:min-h-[40px] w-auto min-w-[92px] max-w-[144px] rounded-[3px] px-2 text-[12px] font-medium',
                  activeErrorTag
                    ? 'border-[var(--verdict-wrong-border)] bg-[var(--bg-subtle)] text-[var(--verdict-wrong)]'
                    : 'border-[var(--border-default)] bg-transparent text-[var(--ink-secondary)]',
                )}
              />
            </div>
          )}
        </div>

        {/* 右侧：1 键秒改控件 + 18px 等宽得分大锚点 */}
        <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          <motion.button
            type="button"
            disabled={busy || item.maxScore <= 0}
            whileTap={reducedMotion || busy || item.maxScore <= 0 ? undefined : { scale: 0.94 }}
            animate={
              !reducedMotion && item.verdict === 'correct'
                ? { scale: [1, 1.04, 1] }
                : { scale: 1 }
            }
            transition={reducedMotion ? { duration: 0 } : { duration: 0.18, ease: EASE_EDITORIAL }}
            title={
              item.maxScore <= 0
                ? '原题满分待定，请在右侧得分框输入实际得分'
                : `标为满分（${formatScore(item.maxScore)} 分，快捷键 C）`
            }
            onClick={() => quickGrade('correct', item.maxScore, `满分（${formatScore(item.maxScore)}分）`)}
            className={cn(
              'inline-flex h-8 max-sm:min-h-[40px] items-center gap-0.5 rounded-[3px] border px-2 max-sm:px-3 text-xs font-medium transition-colors duration-150 disabled:opacity-40 cursor-pointer',
              item.verdict === 'correct'
                ? 'border-[var(--verdict-correct)] bg-white text-[var(--verdict-correct)]'
                : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--verdict-correct)] hover:text-[var(--verdict-correct)]',
            )}
          >
            <Check className="h-3.5 w-3.5" />
            满分
          </motion.button>
          <motion.button
            type="button"
            disabled={busy}
            whileTap={reducedMotion || busy ? undefined : { scale: 0.94 }}
            animate={
              !reducedMotion && item.verdict === 'wrong'
                ? { scale: [1, 1.04, 1] }
                : { scale: 1 }
            }
            transition={reducedMotion ? { duration: 0 } : { duration: 0.18, ease: EASE_EDITORIAL }}
            title="标为错误（0 分，快捷键 W）"
            onClick={() => quickGrade('wrong', 0, '0 分')}
            className={cn(
              'inline-flex h-8 max-sm:min-h-[40px] items-center gap-0.5 rounded-[3px] border px-2 max-sm:px-3 text-xs font-medium transition-colors duration-150 disabled:opacity-40 cursor-pointer',
              item.verdict === 'wrong'
                ? 'border-[var(--verdict-wrong)] bg-white text-[var(--verdict-wrong)]'
                : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--verdict-wrong)] hover:text-[var(--verdict-wrong)]',
            )}
          >
            <X className="h-3.5 w-3.5" />
            0分
          </motion.button>
          <motion.button
            type="button"
            disabled={busy}
            whileTap={reducedMotion || busy ? undefined : { scale: 0.94 }}
            animate={
              !reducedMotion && item.verdict === 'blank'
                ? { scale: [1, 1.04, 1] }
                : { scale: 1 }
            }
            transition={reducedMotion ? { duration: 0 } : { duration: 0.18, ease: EASE_EDITORIAL }}
            title="标为未作答（0 分）"
            onClick={() => quickGrade('blank', 0, '未作答')}
            className={cn(
              'inline-flex h-8 max-sm:min-h-[40px] items-center gap-0.5 rounded-[3px] border px-2 max-sm:px-3 text-xs transition-colors duration-150 disabled:opacity-40 cursor-pointer',
              item.verdict === 'blank'
                ? 'border-[var(--ink-primary)] bg-[var(--ink-primary)] font-medium text-white'
                : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-muted)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
            )}
          >
            <Minus className="h-3 w-3" />
            空
          </motion.button>
          <div
            className={cn(
              'ml-1 flex items-center gap-1 rounded-[3px] px-0.5 transition-colors',
              scoreFlashing && 'hb-score-flash',
            )}
          >
            <Input
              value={scoreInput}
              ref={scoreRef}
              disabled={busy}
              aria-busy={savePending}
              onChange={(e) => {
                saveOnBlur.current = true;
                setScoreInput(e.target.value);
                setScoreDirty(true);
              }}
              onBlur={() => { if (saveOnBlur.current) commitScore(); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitScore();
                }
              }}
              aria-label={`${questionTitle}得分`}
              data-score-input
              className="h-8 max-sm:min-h-[40px] w-16 rounded-[3px] text-right font-mono-data text-[16px] sm:text-[18px] max-sm:text-[16px] font-bold tabular-nums"
            />
            {scoreMaxPending ? (
              <span
                data-slot="score-max-pending"
                className="whitespace-nowrap rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--verdict-review)]"
              >
                分值待定
              </span>
            ) : (
              <span className="font-mono-data text-[13px] font-medium text-[var(--ink-muted)]">
                / {formatScore(item.maxScore)}
              </span>
            )}
          </div>
        </div>
      </div>

      {patchMutation.isError && scoreDirty && patchMutation.variables.body.score !== undefined && (
        <div role="alert" className="flex items-center justify-between text-xs text-[var(--verdict-wrong)]">
          得分未保存，已保留输入
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              commitScore();
            }}
          >
            重试保存
          </Button>
        </div>
      )}

      {/* 2. 学生作答（真正的视觉主角 16px-17px）与参考答案对照 */}
      {(hasStudentSection || hasRefSection) && (
        <div
          className={cn(
            'grid grid-cols-1 gap-1.5 border-t border-[var(--border-default)]/55 pt-1.5',
            hasStudentSection && hasRefSection && 'sm:grid-cols-2 sm:divide-x sm:divide-[var(--border-default)]/55',
            isChoice && hasStudentSection && hasRefSection && 'grid-cols-2 divide-x divide-[var(--border-default)]/55',
          )}
        >
          {hasStudentSection && (
            <div data-slot="student-answer-hero" className="min-w-0 space-y-0.5">
              <div className="flex items-baseline gap-2">
                <span className="text-[11.5px] font-semibold tracking-wide text-[var(--ink-muted)]">
                  学生作答
                </span>
              </div>
              <div className="font-serif text-[16px] sm:text-[17px] font-semibold leading-snug text-[var(--brand-ink)]">
                <MathText text={visibleAnswer} />
              </div>
              {showTranscript && (
                <div onClick={(e) => e.stopPropagation()} className="pt-0.5">
                  <button
                    type="button"
                    aria-expanded={stepsOpen}
                    onClick={() => setStepsOpen((v) => !v)}
                    className="inline-flex items-center gap-1 max-sm:min-h-[40px] text-left text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--brand)] cursor-pointer"
                  >
                    <FileText className="h-3 w-3 text-[var(--ink-muted)]" />
                    <span>AI 抄录了 {studentSteps.length} 步手写过程</span>
                    <ChevronRight
                      className={`h-3 w-3 text-[var(--ink-muted)] transition-transform duration-150 ${
                        stepsOpen ? 'rotate-90' : ''
                      }`}
                    />
                  </button>
                  <CollapseMotion open={stepsOpen}>
                    <ol className="mt-1 divide-y divide-[var(--border-default)]/50 border-t border-[var(--border-default)]/50 pt-1">
                      {studentSteps.map((step, idx) => (
                        <li key={idx} className="flex items-start gap-2 py-1 text-[13px] leading-snug">
                          <span className="mt-0.5 w-4 shrink-0 font-mono-data text-[11.5px] text-[var(--ink-muted)]">
                            {idx + 1}.
                          </span>
                          <div className="min-w-0 flex-1 font-serif text-[var(--ink-primary)]">
                            <MathText text={step} />
                          </div>
                        </li>
                      ))}
                    </ol>
                  </CollapseMotion>
                </div>
              )}
            </div>
          )}

          {hasRefSection && (
            <div
              onClick={(e) => e.stopPropagation()}
              className={cn('min-w-0 space-y-0.5', hasStudentSection && (isChoice ? 'pl-3' : 'sm:pl-3.5'))}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-[11.5px] font-semibold tracking-wide text-[var(--verdict-correct)]">
                  参考答案
                </span>
                {!item.paperQuestion && item.draftQuestion && (
                  <span className="text-[11.5px] font-medium text-[var(--brand)]">
                    定锚标准
                  </span>
                )}
              </div>
              {refAnswerLatex ? (
                <div className="font-serif text-[14px] leading-snug text-[var(--ink-secondary)]">
                  <MathText text={refAnswerLatex} />
                </div>
              ) : (
                <p className="text-[12px] text-[var(--ink-muted)]">（见下方参考步骤）</p>
              )}
              {refKeySteps.length > 0 && (
                <div className="pt-0.5">
                  <button
                    type="button"
                    aria-expanded={refStepsOpen}
                    onClick={() => setRefStepsOpen((v) => !v)}
                    className="inline-flex items-center gap-1 max-sm:min-h-[40px] text-left text-[11.5px] font-medium text-[var(--verdict-correct)] hover:underline cursor-pointer"
                  >
                    <span>展开参考步骤（{refKeySteps.length} 步）</span>
                    <ChevronRight
                      className={`h-3 w-3 transition-transform duration-150 ${
                        refStepsOpen ? 'rotate-90' : ''
                      }`}
                    />
                  </button>
                  <CollapseMotion open={refStepsOpen}>
                    <ol className="mt-1 space-y-1 border-t border-[var(--border-default)]/50 pt-1 text-[12px] text-[var(--ink-secondary)]">
                      {refKeySteps.map((ks, idx) => (
                        <li key={idx} className="flex items-start gap-1.5 leading-snug">
                          <span className="shrink-0 font-mono-data text-[11px] text-[var(--ink-muted)]">
                            {idx + 1}.
                          </span>
                          <div className="min-w-0 flex-1 font-serif">
                            <MathText text={ks} />
                          </div>
                        </li>
                      ))}
                    </ol>
                  </CollapseMotion>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 3. 单一核心判断 / 评语区（消除「待裁定焦点」与「AI 批改评语」上下复读） */}
      <div
        ref={commentBoxRef}
        onClick={(e) => e.stopPropagation()}
        className={cn(
          needsReview && !commentEditing && !commentDirty
            ? 'rounded-[4px] border border-[var(--verdict-review-border)] border-l-[3px] border-l-[var(--verdict-review)] bg-[var(--bg-subtle)] px-2.5 py-1.5 space-y-1'
            : 'border-t border-[var(--border-default)]/55 pt-1.5 space-y-1',
        )}
        data-slot={needsReview && !commentEditing && !commentDirty ? 'needs-review-focus' : undefined}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {needsReview && !commentEditing && !commentDirty ? (
              <>
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--verdict-review)]" />
                <span className="text-[11.5px] font-semibold text-[var(--verdict-review)]">
                  待裁定焦点
                </span>
              </>
            ) : (
              <span className="text-[11.5px] font-medium tracking-wide text-[var(--ink-muted)]">
                {commentLabel}
              </span>
            )}
            {commentDirty && (
              <span className="text-[11.5px] font-medium text-[var(--verdict-review)]">
                · 未保存
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {!commentEditing && !commentDirty && judgment.collapsible && (
              <button
                type="button"
                aria-expanded={commentExpanded}
                onClick={() => setCommentExpanded((v) => !v)}
                className="inline-flex items-center gap-0.5 max-sm:min-h-[40px] text-[11.5px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
              >
                {commentExpanded ? '收起评语' : '完整评语'}
                <ChevronDown
                  className={cn('h-3 w-3 transition-transform duration-150', commentExpanded && 'rotate-180')}
                />
              </button>
            )}
            {commentDirty && (
              <Button
                size="sm"
                variant="secondary"
                loading={patchMutation.isPending}
                onClick={commitComment}
                className="h-6 max-sm:min-h-[40px] px-2 text-[11px]"
              >
                保存评语
              </Button>
            )}
            {commentEditing ? (
              <button
                type="button"
                onClick={() => {
                  if (commentDirty) commitComment();
                  setCommentEditing(false);
                }}
                className="inline-flex items-center max-sm:min-h-[40px] text-[11.5px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
              >
                完成
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={openCommentEditor}
                className="inline-flex items-center gap-1 max-sm:min-h-[40px] text-[11.5px] text-[var(--ink-muted)] hover:text-[var(--brand)] disabled:opacity-40 cursor-pointer"
              >
                <Pencil className="h-3 w-3" />
                编辑评语
              </button>
            )}
          </div>
        </div>

        {!commentEditing && !commentDirty ? (
          <div
            role="button"
            tabIndex={0}
            data-slot="grading-comment-display"
            aria-label={`编辑${questionTitle}评语`}
            onClick={openCommentEditor}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openCommentEditor();
              }
            }}
            className={cn(
              'text-[13.5px] leading-snug transition-colors cursor-text',
              needsReview
                ? 'font-medium text-[var(--ink-primary)]'
                : cn(
                    'border-l-2 pl-2.5 py-0.5',
                    sanitizedCommentDisplay.trim()
                      ? item.verdict === 'correct'
                        ? 'border-[var(--verdict-correct)]/55 text-[var(--ink-primary)] hover:border-[var(--verdict-correct)]'
                        : 'border-[var(--verdict-wrong)]/65 text-[var(--ink-primary)] hover:border-[var(--verdict-wrong)]'
                      : 'border-[var(--border-strong)] text-[var(--ink-muted)] hover:border-[var(--brand)]',
                  ),
            )}
          >
            {(() => {
              const showFullComment = commentExpanded && judgment.collapsible;
              const displayComment = showFullComment ? judgment.fullText : judgment.leadText;
              return displayComment ? (
                <MathText text={displayComment} />
              ) : (
                <span className="text-[12.5px]">暂无评语，点击添加教师红笔评语或选用快捷短语…</span>
              );
            })()}
          </div>
        ) : (
          <>
            <Textarea
              ref={commentTextareaRef}
              rows={2}
              disabled={busy}
              value={commentInput}
              onFocus={() => setCommentEditing(true)}
              onChange={(e) => {
                setCommentInput(e.target.value);
                setCommentDirty(true);
                setCommentEditing(true);
              }}
              onBlur={(e) => {
                const nextFocus = e.relatedTarget as Node | null;
                if (nextFocus && commentBoxRef.current?.contains(nextFocus)) return;
                if (commentDirty) {
                  commitComment();
                }
                setCommentEditing(false);
              }}
              placeholder="批改评语（输入后失焦自动保存，支持 $LaTeX$ 公式）"
              className="rounded-[4px] sm:text-xs max-sm:text-[16px]"
            />
            <QuickCommentChips disabled={busy} onPick={handlePickQuickPhrase} />
          </>
        )}
      </div>

      {actionHost && (
        <ReviewActions
          host={actionHost}
          title={questionTitle}
          summary={deciding ? `已裁定 ${review.count} / ${review.differences.length}`
            : needsScore ? '请先判分' : `${pendingReview ? '保留主审 ' : ''}${formatScore(item.score)} / ${formatScore(item.maxScore)} 分`}
          busy={busy}
          disabled={!canConfirm}
          onEdit={() => scoreRef.current?.focus()}
          onConfirm={() => confirm()}
          advance={advance && (!needsScore || deciding)}
        />
      )}
      <ReviewDisputes
        item={item}
        review={review}
        disabled={saving || hasUnsavedEdits}
        focus={triageFocusSummary}
        onResolve={confirm}
      />

      {/* 过程分与单步改分 */}
      {stepConflictNotice && (
        <div
          role="status"
          onClick={(e) => e.stopPropagation()}
          className="flex items-center justify-between gap-2 border-l-2 border-[var(--verdict-review)] pl-2.5 py-1 text-[11px] text-[var(--verdict-review)]"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            {stepConflictNotice}
          </span>
          <button
            type="button"
            onClick={() => setStepConflictNotice(null)}
            className="shrink-0 text-[11px] underline cursor-pointer"
          >
            知道了
          </button>
        </div>
      )}

      {serverStepScores.length > 0 ? (
        <ProcessScoreBar
          steps={serverStepScores}
          maxScore={item.maxScore}
          overridden={item.stepScoresOverridden}
          busy={busy}
          dirty={Object.keys(stepDirty).length > 0}
          open={scoresOpen}
          onToggle={() => setScoresOpen((value) => !value)}
        >
          <ul className="divide-y divide-[var(--border-default)]/55 px-0.5 py-1">
            {serverStepScores.map((st, idx) => {
              const stepKey = serverStepKeys[idx];
              return (
                <li
                  key={stepKey}
                  className="flex flex-wrap items-center justify-between gap-2 py-1.5"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-start gap-1.5 text-xs text-[var(--ink-primary)]">
                      <span className="mt-0.5 shrink-0 font-mono-data text-[10.5px] text-[var(--ink-muted)]">
                        {idx + 1}.
                      </span>
                      <div className="min-w-0 flex-1 font-serif text-[13px] leading-relaxed">
                        <MathText text={st.step} />
                      </div>
                    </div>
                    {st.note && !sameReading(st.note, st.step) && !sameReading(st.note, sanitizedCommentDisplay) && (
                      <p className="pl-4 text-[11px] leading-snug text-[var(--ink-muted)]">
                        <MathText text={st.note} />
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1 max-sm:[&>button]:min-h-9 max-sm:[&>button]:min-w-10">
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`${questionTitle}步骤 ${idx + 1} 满分`}
                      title={`给步骤 ${idx + 1} 满分（${formatScore(st.maxScore)} 分）`}
                      onClick={() => submitStepScoreByKey(stepKey, st.maxScore)}
                      className={cn(
                        'rounded-[3px] border px-1.5 py-0.5 text-[11px] font-medium transition disabled:opacity-40 cursor-pointer',
                        st.score >= st.maxScore && !item.stepScoresOverridden
                          ? 'border-[var(--verdict-correct)] bg-[var(--bg-subtle)] text-[var(--verdict-correct)]'
                          : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--verdict-correct)] hover:text-[var(--verdict-correct)]',
                      )}
                    >
                      满分
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`${questionTitle}步骤 ${idx + 1} 0分`}
                      title={`给步骤 ${idx + 1} 0 分`}
                      onClick={() => submitStepScoreByKey(stepKey, 0)}
                      className={cn(
                        'rounded-[3px] border px-1.5 py-0.5 text-[11px] font-medium transition disabled:opacity-40 cursor-pointer',
                        st.score === 0 && !item.stepScoresOverridden
                          ? 'border-[var(--verdict-wrong)] bg-[var(--bg-subtle)] text-[var(--verdict-wrong)]'
                          : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--verdict-wrong)] hover:text-[var(--verdict-wrong)]',
                      )}
                    >
                      0分
                    </button>
                    <Input
                      aria-label={`${questionTitle}步骤 ${idx + 1} 得分`}
                      readOnly={busy}
                      aria-busy={busy}
                      inputMode="decimal"
                      value={stepInputs[stepKey] ?? String(st.score)}
                      onChange={(e) => {
                        const val = e.target.value;
                        setStepInputs((prev) => ({ ...prev, [stepKey]: val }));
                        setStepDirty((prev) => ({ ...prev, [stepKey]: 'editing' }));
                      }}
                      onBlur={() => {
                        if (stepDirty[stepKey] === 'editing') commitStepInputByKey(stepKey);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitStepInputByKey(stepKey);
                        }
                      }}
                      className="h-6 max-sm:min-h-[36px] w-12 max-sm:w-14 rounded-[3px] px-1.5 text-right font-mono-data sm:text-[11px] max-sm:text-[16px] font-semibold"
                    />
                    <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                      /{formatScore(st.maxScore)}
                    </span>
                  </div>
                  {stepDirty[stepKey] === 'unsaved' && !busy && (
                    <div role="alert" className="flex w-full items-center justify-between text-[var(--verdict-wrong)]">
                      步骤 {idx + 1} 未保存，已保留输入
                      <Button
                        size="sm"
                        variant="secondary"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.currentTarget.closest('li')?.querySelector('input')?.focus({ preventScroll: true });
                          commitStepInputByKey(stepKey);
                        }}
                      >
                        重试保存
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </ProcessScoreBar>
      ) : rubricDrafts && draftAllocationSummary ? (
        <div
          onClick={(e) => e.stopPropagation()}
          className="space-y-2 border-t border-[var(--border-default)]/65 pt-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-semibold text-[var(--brand-ink)]">
                按原题采分点分配
              </span>
              <span className="text-[11px] text-[var(--brand)]">待分配（未保存）</span>
              <span className="font-mono-data text-[11px] text-[var(--ink-secondary)]">
                当前总分 {item.score !== null ? formatScore(item.score) : '待核'} 分 · 拟保存{' '}
                {formatScore(draftAllocationSummary.sum)} / {formatScore(item.maxScore)} 分（已填{' '}
                {draftAllocationSummary.assignedCount}/{draftAllocationSummary.totalCount} 步）
              </span>
            </div>
          </div>

          {draftAllocationSummary.paperMaxMismatch && (
            <div
              role="status"
              className="flex items-center gap-1.5 border-l-2 border-[var(--verdict-review)] pl-2.5 py-0.5 text-[11px] text-[var(--verdict-review)]"
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>
                原题采分点满分合计（{formatScore(draftAllocationSummary.paperMaxSum)} 分）与本题满分（
                {formatScore(item.maxScore)} 分）不一致，请按实际分配，保存总分不可超过本题满分。
              </span>
            </div>
          )}

          {draftAllocationSummary.invalidReason && (
            <p className="text-[11px] text-[var(--verdict-wrong)]">{draftAllocationSummary.invalidReason}</p>
          )}

          <ul className="divide-y divide-[var(--border-default)]/60">
            {rubricDrafts.map((st, idx) => (
              <li
                key={st.key}
                className="flex flex-wrap items-start justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-start gap-1.5 text-xs text-[var(--ink-primary)]">
                    <span className="mt-0.5 shrink-0 font-mono-data text-[10px] text-[var(--ink-muted)]">
                      {idx + 1}.
                    </span>
                    <div className="min-w-0 flex-1 font-serif">
                      <MathText text={st.step} />
                    </div>
                  </div>
                  {st.note && (
                    <p className="pl-4 text-[11px] leading-snug text-[var(--ink-muted)]">
                      <MathText text={st.note} />
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`${questionTitle}步骤 ${idx + 1} 满分`}
                    onClick={() => updateRubricDraftValue(st.key, String(st.maxScore))}
                    className={cn(
                      'rounded-[3px] border px-1.5 py-0.5 text-[11px] font-medium transition disabled:opacity-40 cursor-pointer',
                      st.value.trim() !== '' && Number(st.value) === st.maxScore
                        ? 'border-[var(--verdict-correct)] bg-[var(--bg-subtle)] text-[var(--verdict-correct)]'
                        : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--verdict-correct)] hover:text-[var(--verdict-correct)]',
                    )}
                  >
                    满分
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`${questionTitle}步骤 ${idx + 1} 0分`}
                    onClick={() => updateRubricDraftValue(st.key, '0')}
                    className={cn(
                      'rounded-[3px] border px-1.5 py-0.5 text-[11px] font-medium transition disabled:opacity-40 cursor-pointer',
                      st.value.trim() === '0'
                        ? 'border-[var(--verdict-wrong)] bg-[var(--bg-subtle)] text-[var(--verdict-wrong)]'
                        : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--verdict-wrong)] hover:text-[var(--verdict-wrong)]',
                    )}
                  >
                    0分
                  </button>
                  <Input
                    aria-label={`${questionTitle}步骤 ${idx + 1} 得分`}
                    disabled={busy}
                    placeholder="待填"
                    value={st.value}
                    onChange={(e) => updateRubricDraftValue(st.key, e.target.value)}
                    className="h-6 w-12 rounded-[3px] px-1.5 text-right font-mono-data text-[11px] font-semibold"
                  />
                  <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                    /{formatScore(st.maxScore)}
                  </span>
                </div>
              </li>
            ))}
          </ul>

          <div className="flex items-center justify-end gap-1.5 pt-1">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setRubricDrafts(null);
                setRubricDraftSourceSig(null);
                setRubricDraftBaseUpdatedAt(null);
              }}
              className="h-6 px-2 text-[11px]"
            >
              取消
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || !draftAllocationSummary.allValid}
              onClick={commitRubricAllocation}
              className="h-6 px-2.5 text-[11px]"
            >
              保存步骤分
            </Button>
          </div>
        </div>
      ) : paperRubric.length > 0 ? (
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex items-center border-t border-[var(--border-default)]/50 pt-2"
        >
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={initFromPaperRubric}
            className="h-6 px-2 text-[11px] text-[var(--brand)]"
          >
            <ListChecks className="h-3 w-3" />
            按原题采分点打分（{paperRubric.length} 步）
          </Button>
        </div>
      ) : null}

      {/* 4. 复合大题分小问得分胶囊条（默认收拢单行，按需展开明细） */}
      {item.partResults && item.partResults.length > 0 && (
        <CompactPartResultsBar partResults={item.partResults} />
      )}

      {/* 4b. 定位异常轻提示条（左竖线无套框，保留原评分；下方已有重框切片按钮时不重复摆手动重框） */}
      {positionWarning && (
        <PositionWarningBanner
          warning={positionWarning}
          onLocateOriginal={() => {
            const targetPage = distinctPages[0] ?? item.page ?? 1;
            onJumpPage(targetPage);
          }}
          onRecrop={hasInk && !deferInk ? undefined : recrop}
          recropDisabled={recropDisabled}
        />
      )}

      {/* 5. 学生原卷作答切片（大题/存疑题/定位待确认题紧凑展示；清晰选择/填空题默认收起至下方轻按钮） */}
      {hasInk && !deferInk ? (
        <div onClick={(e) => e.stopPropagation()} className="space-y-1.5 border-t border-[var(--border-default)]/55 pt-1.5">
          {isObjective && <p className="text-xs text-[var(--ink-muted)]">正常涂改不扣分</p>}
          <AnswerSlicePreview
            src={api.resultSliceUrl(item.id, { cacheBust: item.answerSliceKey || item.updatedAt })}
            label="学生原卷作答与辅助线切片"
            compact
            className="[&_img]:max-h-28"
            onRecrop={recrop}
            recropDisabled={recropDisabled}
          />
          {item.answerRegions && item.answerRegions.length > 0 && (
            <AnswerRegionManagerBar
              regions={item.answerRegions}
              activeRegionIndex={selected ? activeRegionIndex : null}
              deletingIndex={deletingRegionIndex}
              disabled={regionActionsDisabled}
              onSelectRegion={onSelectRegion ? (idx, page) => onSelectRegion(item, idx, page) : undefined}
              onDeleteRegion={handleCardDeleteRegion}
              onRecropReplaceAll={recropReplaceAll}
            />
          )}
        </div>
      ) : !hasInk && selected && recrop ? (
        <button
          type="button"
          disabled={recropDisabled}
          className="inline-flex min-h-7 items-center gap-1 text-xs text-[var(--brand-ink)] hover:text-[var(--brand)] disabled:pointer-events-none disabled:opacity-45 max-sm:min-h-10 cursor-pointer"
          onClick={(event) => {
            event.stopPropagation();
            recrop();
          }}
        >
          <Scissors className="size-3.5" /> 框选作答切片
        </button>
      ) : null}

      {/* 6. 客观题（选择/填空）轻辅助展开条 + 默认收拢原题/按需切片 */}
      {((isObjective && hasStemBlock) || (hasInk && deferInk)) && (
        <div
          data-slot="compact-auxiliary-toggles"
          onClick={(e) => e.stopPropagation()}
          className="space-y-1.5 border-t border-[var(--border-default)]/50 pt-1.5"
        >
          <div className="flex flex-wrap items-center gap-3">
            {isObjective && hasStemBlock && (
              <button
                type="button"
                aria-expanded={stemOpen}
                onClick={() => setStemOpen((v) => !v)}
                className="inline-flex min-h-7 items-center gap-1 text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--brand)] max-sm:min-h-10 cursor-pointer"
              >
                <ChevronRight
                  className={cn('size-3.5 motion-safe:transition-transform', stemOpen && 'rotate-90')}
                />
                {stemOpen ? '收起原题' : '查看原题'}
              </button>
            )}
            {hasInk && deferInk && (
              <button
                ref={inkTrigger}
                type="button"
                aria-label={inkOpen ? '收起原卷切片' : '查看原卷切片'}
                aria-expanded={inkOpen}
                onClick={() => setInkOpen((open) => !open)}
                className="inline-flex min-h-7 items-center gap-1 text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--brand)] max-sm:min-h-10 cursor-pointer"
              >
                {inkOpen ? '收起原卷笔迹 ▾' : '按需查看原卷笔迹 ▸'}
              </button>
            )}
          </div>
          {isObjective && hasStemBlock && (
            <CompactStemSection
              isObjective
              paperQuestion={item.paperQuestion ?? null}
              recognizedStemLatex={recognizedStemLatex}
              figureImageUrl={paperFigureImageUrl}
              expanded={stemOpen}
              onToggle={() => setStemOpen((v) => !v)}
            />
          )}
          {hasInk && deferInk && (
            <CollapseMotion open={inkOpen} triggerRef={inkTrigger}>
              <div className="space-y-1.5">
                <AnswerSlicePreview
                  src={api.resultSliceUrl(item.id, { cacheBust: item.answerSliceKey || item.updatedAt })}
                  label="学生原卷作答与辅助线切片"
                  compact
                  className="[&_img]:max-h-28"
                  onRecrop={recrop}
                  recropDisabled={recropDisabled}
                />
                {item.answerRegions && item.answerRegions.length > 0 && (
                  <AnswerRegionManagerBar
                    regions={item.answerRegions}
                    activeRegionIndex={selected ? activeRegionIndex : null}
                    deletingIndex={deletingRegionIndex}
                    disabled={regionActionsDisabled}
                    onSelectRegion={onSelectRegion ? (idx, page) => onSelectRegion(item, idx, page) : undefined}
                    onDeleteRegion={handleCardDeleteRegion}
                    onRecropReplaceAll={recropReplaceAll}
                  />
                )}
              </div>
            </CollapseMotion>
          )}
        </div>
      )}

      {/* 7. 解答题/大题原题（默认收起为单行摘要，点击展开全文） */}
      {!isObjective && hasStemBlock && (
        <CompactStemSection
          isObjective={false}
          paperQuestion={item.paperQuestion ?? null}
          recognizedStemLatex={recognizedStemLatex}
          figureImageUrl={paperFigureImageUrl}
          expanded={stemOpen}
          onToggle={() => setStemOpen((v) => !v)}
        />
      )}

      {/* 9. 低频动作底栏：克制安静，彻底移除 Token/费用账单与原始模型 ID */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)]/50 pt-1.5"
      >
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--ink-muted)]">
          {item.aiMeta ? (
            <span>{aiCallScope === 'single_regrade' ? '单题重批' : '整卷批改'}</span>
          ) : (
            <span>改分自动同步总分与错题本</span>
          )}
          {item.mistakeId && (
            <Link
              to={`/mistakes?id=${encodeURIComponent(item.mistakeId)}`}
              className="inline-flex items-center gap-1 border-b border-[var(--brand)]/35 pb-px text-[11px] font-medium text-[var(--brand)] hover:border-[var(--brand)]"
            >
              已入错题本
              <ExternalLink className="h-2.5 w-2.5" />
            </Link>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {item.teacherOverridden && item.status === 'ok' && item.score !== null && onOpenCalibrate && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || hasUnsavedEdits}
              title={
                hasUnsavedEdits
                  ? '请先保存或取消当前未提交的改分、评语或采分点草稿后再发起校准'
                  : '以本题人工改判结果为标尺，重新校准本批次同题其余答卷'
              }
              onClick={() => onOpenCalibrate(item)}
              className="h-6 max-sm:min-h-[40px] px-2 text-[11px] text-[var(--brand)] hover:bg-[var(--brand-tint)]"
            >
              <Scale className="h-3 w-3" />
              以此题校准全班
            </Button>
          )}
          <div className="inline-flex items-center">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              title="一键以高清原图和本批模板立即重批此题（不锁整卷）"
              onClick={() => onQuickRegrade(item)}
              className="h-6 max-sm:min-h-[40px] rounded-r-none px-2 text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
            >
              <RotateCw className={`h-3 w-3 ${isRegrading ? 'animate-spin' : ''}`} />
              {isRegrading ? '重批中' : 'AI 重批此题'}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || !onOpenCustomRegrade}
                  aria-label={`${questionTitle}更多重批选项`}
                  title={
                    onOpenCustomRegrade
                      ? '带补充口径或临时切换模板重批'
                      : '批次信息同步完成后可选择批改模板重批'
                  }
                  className="h-6 max-sm:min-h-[40px] max-sm:min-w-[40px] rounded-l-none px-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                >
                  <ChevronDown className="h-3 w-3" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => onOpenCustomRegrade?.(item)}>
                  <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  带补充口径 / 换模板重批…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div className="ml-0.5 inline-flex items-center gap-0.5 border-l border-[var(--border-default)] pl-1.5">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              title="将本题原地拆分为多个小问（如 19 → 19(1), 19(2)）"
              onClick={() => onRequestSplit(item)}
              className="h-6 max-sm:min-h-[40px] px-1.5 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <Scissors className="h-3 w-3" />
              拆小问
            </Button>
            {nextItem && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || nextItem.status === 'regrading'}
                title={`将${questionTitle}与${formatQuestionHeading(nextItem.questionNo)}合并`}
                onClick={() => onRequestMergeWithNext(item, nextItem)}
                className="h-6 max-sm:min-h-[40px] px-1.5 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                <Merge className="h-3 w-3" />
                合下题
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              title="删除此误识别题"
              aria-label={`删除${questionTitle}`}
              onClick={() => onRequestDelete(item)}
              className="h-6 max-sm:min-h-[40px] max-sm:min-w-[40px] px-1.5 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)]"
            >
              <Trash2 className="h-3 w-3" />
            </Button>
          </div>
        </div>
      </div>
    </article>
  );
}
