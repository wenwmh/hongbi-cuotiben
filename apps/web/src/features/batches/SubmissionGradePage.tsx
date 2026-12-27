import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Link,
  UNSAFE_DataRouterContext,
  useBlocker,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import { extractResultPositionWarning, normalizeQuestionNo } from '@hongbi/schema';
import type {
  BatchDetail,
  ErrorTag,
  QuestionResult,
  RubricItem,
  StepScoreItem,
  SubmissionDetail,
} from '@hongbi/schema';
import {
  ArrowLeft,
  ArrowRight,
  Download,
  RotateCw,
  Check,
  X,
  Minus,
  AlertCircle,
  ChevronDown,
  ChevronRight,
  ChevronLeft,
  Scissors,
  Merge,
  Plus,
  Trash2,
  Eye,
  CheckCircle2,
  FileCode2,
  Radio,
  Keyboard,
  SlidersHorizontal,
  FileText,
  ListChecks,
  Scale,
  ShieldCheck,
  Rows3,
  ExternalLink,
  Link2,
  Pencil,
} from 'lucide-react';
import { api, type ExportPdfMode, type RegradeInput } from '@/lib/api';
import { gradingRegionApi } from '@/lib/gradingRegionApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import {
  AnswerRegionManagerBar,
  PositionWarningBanner,
  RecropModeToggle,
  type RecropSaveMode,
} from './AnswerRegionManagerBar';
import { SubmissionDuplicatePageNotice } from './BatchDuplicatePagesNotice';
import { ListSyncError } from '@/components/ListSyncError';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';
import { QuickCommentChips, appendQuickCommentPhrase } from './QuickCommentChips';
import {
  buildPromptSelectOptions,
  DEFAULT_GRADE_PROMPT_ID,
  filterTemplatesForOwner,
  resolvePromptTemplateName,
} from '@/lib/prompts';
import {
  ERROR_TAG_OPTIONS,
  formatQuestionHeading,
  formatScore,
  getErrorTagMeta,
  getResultStatusMeta,
  getSubmissionStatusMeta,
  getVerdictMeta,
  sanitizeGradingDisplayText,
} from '@/lib/format';
import { useBatchStream } from './BatchLayout';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import {
  hasBlockingShortcutOverlay,
  isEditableShortcutTarget,
  isTextEntryShortcutTarget,
  shouldIgnoreGlobalShortcut,
} from '@/lib/shortcuts';
import { PageViewer, type PageAnchorItem, type PageAnswerRegionItem } from '@/components/PageViewer';
import { resultPosition } from './resultPosition';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { FigureRecropModal } from '@/components/FigureRecropModal';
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
} from './CompactReviewEvidence';
import { PromotePaperModal } from './PromotePaperModal';
import { TaskProgressPanel, resolveTaskStartedAt } from '@/components/TaskProgressPanel';
import {
  Badge,
  Button,
  DialogActionBar,
  EmptyState,
  Field,
  Input,
  ModalDialog,
  Select,
  Spinner,
  Textarea,
} from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { parseEnumParam, patchSearchParams } from '@/lib/urlState';
import { Checkbox, Skeleton, Switch } from '@/components/ui/controls';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { IconButton } from '@/components/ui/icon-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import {
  AnimatedLayoutItem,
  ClearCelebration,
  CollapseMotion,
  EASE_EDITORIAL,
} from '@/components/ui/motion';
import { SameQuestionSpeedGrader } from './SameQuestionSpeedGrader';
import {
  buildSameQuestionEntries,
  findSameQuestionNeighbors,
  SameQuestionNav,
  type SameQuestionEntry,
  type SameQuestionScope,
} from './SameQuestionNav';
import { useToast } from '@/app/providers';

type ResultItem = EnrichedSubmissionResult;
type ResultFilter = 'all' | 'needs_review' | 'wrong';
type ResultFilterUrl = 'all' | 'review' | 'needs_review' | 'lost';
type GradeNarrowPane = 'cards' | 'viewer';
type SelectionOrigin =
  | 'mouse'
  | 'keyboard'
  | 'auto_advance'
  | 'page_sync'
  | 'anchor_click'
  | 'deep_link'
  | 'init';

/** 判断题卡在右栏滚动容器内是否被上下边界明显裁切（可见时不抢鼠标滚动） */
function isCardClippedInContainer(el: HTMLElement, container: HTMLElement | null): boolean {
  if (!container) return false;
  const cRect = container.getBoundingClientRect();
  const eRect = el.getBoundingClientRect();
  if (cRect.height <= 0 || eRect.height <= 0) return false;
  if (eRect.top < cRect.top - 4) return true;
  if (eRect.height <= cRect.height) {
    return eRect.bottom > cRect.bottom + 4;
  }
  const visibleHeight = Math.min(eRect.bottom, cRect.bottom) - Math.max(eRect.top, cRect.top);
  return visibleHeight < Math.max(140, cRect.height * 0.55);
}

const RESULT_FILTER_URL_VALUES: readonly ResultFilterUrl[] = ['all', 'review', 'needs_review', 'lost'];

function parseResultFilterParam(raw: string | null): ResultFilter {
  const parsed = parseEnumParam(raw, RESULT_FILTER_URL_VALUES, 'all');
  if (parsed === 'lost') return 'wrong';
  if (parsed === 'review' || parsed === 'needs_review') return 'needs_review';
  return 'all';
}

function serializeResultFilterParam(value: ResultFilter): string | null {
  if (value === 'all') return null;
  return value === 'wrong' ? 'lost' : value;
}

const REGRADE_SYSTEM_DEFAULT_VALUE = '__system_default__';
const ERROR_TAG_SELECT_OPTIONS = [{ value: '', label: '未标注' }, ...ERROR_TAG_OPTIONS];
/** 与后端 UNDO_TTL_MS 对齐，避免前端持有已必然过期的撤销记录 */
const UNDO_MAX_AGE_MS = 15 * 60_000;

interface PendingUndoAction {
  id: number;
  submissionId: string;
  resultId: string;
  questionNo: string;
  token: string;
  successMessage: string;
  createdAt: number;
}

interface GradeWrite {
  targetSubmissionId: string;
  targetResultId: string;
  questionNo: string;
}

type GradeSaved = (write: GradeWrite, order: number, label: string, token: string | null, undoLabel: string) => void;

// React 重绘前也要拦截同一题的重复保存（如失焦后立即点击判分或按快捷键）。
function isResultSaving(client: ReturnType<typeof useQueryClient>, submissionId: string, resultId: string) {
  return client.isMutating({
    mutationKey: ['grade-result', submissionId],
    predicate: (mutation) => (mutation.state.variables as GradeWrite).targetResultId === resultId,
  }) > 0;
}

interface SplitPartDraft {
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

function mergeResultIntoSubmissionCache(
  queryClient: ReturnType<typeof useQueryClient>,
  submissionId: string,
  updated: QuestionResult,
  batchId?: string,
) {
  queryClient.setQueryData<SubmissionDetail>(['submission', submissionId], (prev) => {
    if (!prev) return prev;
    const nextResults = prev.results.map((r) => {
      if (r.id !== updated.id) return r;
      const enriched = r as EnrichedSubmissionResult;
      return {
        ...updated,
        paperQuestion: enriched.paperQuestion,
        ...(enriched.draftQuestion !== undefined ? { draftQuestion: enriched.draftQuestion } : {}),
        ...(enriched.mistakeId !== undefined
          ? { mistakeId: updated.verdict === 'correct' ? null : enriched.mistakeId }
          : {}),
      };
    });
    return {
      ...prev,
      totalScore: Math.round(nextResults.reduce((sum, r) => sum + (r.score ?? 0), 0) * 100) / 100,
      maxScore: Math.round(nextResults.reduce((sum, r) => sum + r.maxScore, 0) * 100) / 100,
      needsReviewCount: nextResults.filter(requiresReview).length,
      updatedAt: updated.updatedAt,
      results: nextResults,
    };
  });

  if (batchId) {
    const nextSub = queryClient.getQueryData<SubmissionDetail>(['submission', submissionId]);
    if (nextSub) {
      queryClient.setQueryData<BatchDetail>(['batch', batchId], (prev) => {
        if (!prev || !prev.submissions.some((s) => s.id === submissionId)) return prev;
        return {
          ...prev,
          submissions: prev.submissions.map((s) =>
            s.id === submissionId
              ? {
                  ...s,
                  totalScore: nextSub.totalScore,
                  maxScore: nextSub.maxScore,
                  needsReviewCount: nextSub.needsReviewCount,
                  updatedAt: nextSub.updatedAt,
                }
              : s,
          ),
        };
      });
    }
  }
}

function invalidateBatchAndAssignmentCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  targetBatchId: string | undefined,
) {
  if (targetBatchId) {
    void queryClient.invalidateQueries({ queryKey: ['batch', targetBatchId] });
    void queryClient.invalidateQueries({ queryKey: ['batch', targetBatchId, 'stats'] });
  }
  void queryClient.invalidateQueries({ queryKey: ['batches'] });
  void queryClient.invalidateQueries({ queryKey: ['assignment'] });
  void queryClient.invalidateQueries({ queryKey: ['assignments'] });
  void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
}

export { formatQuestionHeading, sanitizeGradingDisplayText };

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

function defaultSplitParts(item: ResultItem): SplitPartDraft[] {
  const half1 = Math.floor((item.maxScore / 2) * 2) / 2;
  const half2 = Math.max(0, Number((item.maxScore - half1).toFixed(2)));
  const base = item.questionNo.replace(/[（(]\d+[)）]$/, '');
  return [
    { questionNo: `${base}(1)`, maxScore: String(half1 || 1), score: '', comment: '' },
    { questionNo: `${base}(2)`, maxScore: String(half2 || 1), score: '', comment: '' },
  ];
}

/** 题卡：1 键秒改（带 6 秒 Toast 撤销与 Ctrl/⌘+Z 撤销）+ 紧凑摘要行 + 原地拆小问 / 与下题合并 / 删题 / 独立 AI 重批 */
function QuestionResultCard({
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

function GradeDirtyRouteBlocker({
  speedResultId,
  shouldBlock,
  onDiscardBeforeProceed,
}: {
  speedResultId?: string;
  shouldBlock: () => boolean;
  onDiscardBeforeProceed: (nextResultId: string | null) => void;
}) {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (currentLocation.pathname === nextLocation.pathname) {
      // 同卷深链切题只改变查询参数，仍需先处理快判草稿。
      const target = new URLSearchParams(nextLocation.search).get('resultId');
      if (!speedResultId || !target || target === speedResultId ||
          target === new URLSearchParams(currentLocation.search).get('resultId')) return false;
    }
    return shouldBlock();
  });

  return (
    <ConfirmDialog
      open={blocker.state === 'blocked'}
      onOpenChange={(open) => {
        if (!open && blocker.state === 'blocked') blocker.reset();
      }}
      tone="primary"
      title="当前有未保存的改分或评语"
      description="离开本份答卷将丢失尚未提交的分数、步骤分、采分点或评语改动。你可以先留在当前卷保存，或放弃未保存改动并跳转。"
      cancelLabel="留在此卷"
      confirmLabel="放弃改动并跳转"
      onConfirm={() => {
        if (blocker.state !== 'blocked') return;
        onDiscardBeforeProceed(new URLSearchParams(blocker.location.search).get('resultId'));
        blocker.proceed();
      }}
    />
  );
}

export function SubmissionGradePage() {
  const { batchId, submissionId } = useParams<{ batchId: string; submissionId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { autoAdvanceOnReview, setAutoAdvanceOnReview, setShortcutsHelpOpen } = useWorkbenchStore();
  const prefersReducedMotion = useReducedMotion();
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const cardsScrollRef = useRef<HTMLDivElement>(null);
  const selectionOriginRef = useRef<SelectionOrigin>('init');
  const [selectionScrollSeq, setSelectionScrollSeq] = useState(0);
  const [focusAnchorSeq, setFocusAnchorSeq] = useState(0);

  // 复用父级 BatchLayout 共享的单一 SSE 连接，不重复建立 EventSource
  const { connection } = useBatchStream();
  const safeStorage =
    typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function'
      ? window.localStorage
      : undefined;
  const splitLayout = useDefaultLayout({ id: 'hb-grade-split', storage: safeStorage });

  const [selection, setSelection] = useState<{
    key: string;
    id: string | null;
    page?: number;
    regionIndex?: number;
  }>();
  const [narrowPane, setNarrowPane] = useState<GradeNarrowPane>('cards');
  const filter = parseResultFilterParam(searchParams.get('filter'));
  const setFilter = useCallback(
    (next: ResultFilter) => {
      patchSearchParams(setSearchParams, { filter: serializeResultFilterParam(next) });
    },
    [setSearchParams],
  );
  const selectedIdRef = useRef<string | null>(null);
  const [actionHost, setActionHost] = useState<HTMLDivElement | null>(null);
  // 默认只收拢已由老师改判或裁定的题。手动开启后覆盖全部无争议的定分题。
  const [compactConfirmed, setCompactConfirmed] = useState<boolean | null>(null);
  const [undoPendingResultId, setUndoPendingResultId] = useState<string | null>(null);
  const undoSeqRef = useRef(0);
  const lastSavedBySubmission = useRef(new Map<string, number>());
  const latestUndoRef = useRef<PendingUndoAction | null>(null);
  const consumedUndoIdsRef = useRef<Set<number>>(new Set());
  const undoInFlightRef = useRef(false);
  const cardRestorersRef = useRef<Map<string, (restored: QuestionResult) => void>>(new Map());
  const keyboardFocusResultRef = useRef<{ id: string; editScore: boolean } | null>(null);
  const [regradeTarget, setRegradeTarget] = useState<{
    resultId: string;
    questionNo: string;
    submissionLabel: string;
  } | null>(null);
  const [regradeInstructions, setRegradeInstructions] = useState('');
  const [regradeTemplateId, setRegradeTemplateId] = useState('');
  const [regradeFormError, setRegradeFormError] = useState<string>();
  const regradeLock = useSubmitLock();
  const [pendingRegradeIds, setPendingRegradeIds] = useState<Record<string, boolean>>({});

  // 原地拆题、合题、补漏题、删题、固化标准卷与 PDF 预览抽屉状态
  const [splitTarget, setSplitTarget] = useState<ResultItem | null>(null);
  const [splitParts, setSplitParts] = useState<SplitPartDraft[]>([]);
  const [splitAutoRegrade, setSplitAutoRegrade] = useState(true);
  const [splitFieldErrors, setSplitFieldErrors] = useState<Record<string, string>>({});
  const [splitFormError, setSplitFormError] = useState<string>();
  const splitLock = useSubmitLock();

  const [mergeTarget, setMergeTarget] = useState<{
    first: ResultItem;
    second: ResultItem;
    questionNo: string;
    maxScore: string;
  } | null>(null);
  const [mergeFieldErrors, setMergeFieldErrors] = useState<{ questionNo?: string; maxScore?: string }>({});
  const [mergeFormError, setMergeFormError] = useState<string>();
  const mergeLock = useSubmitLock();

  const [addOpen, setAddOpen] = useState(false);
  const [addNo, setAddNo] = useState('');
  const [addMaxScore, setAddMaxScore] = useState('5');
  const [addPage, setAddPage] = useState('1');
  const [addAutoRegrade, setAddAutoRegrade] = useState(true);
  const [addFieldErrors, setAddFieldErrors] = useState<{ questionNo?: string; maxScore?: string; page?: string }>({});
  const [addFormError, setAddFormError] = useState<string>();
  const addLock = useSubmitLock();

  const [deleteTarget, setDeleteTarget] = useState<ResultItem | null>(null);
  const [deleteError, setDeleteError] = useState<string>();
  const deleteLock = useSubmitLock();

  const [recropSliceTarget, setRecropSliceTarget] = useState<{
    item: ResultItem;
    regionIndex: number;
    page: number;
    bbox: PageAnswerRegionItem['bbox'] | null;
    mode: RecropSaveMode;
  } | null>(null);
  const [deletingRegionByResult, setDeletingRegionByResult] = useState<Record<string, number>>({});
  const inFlightRegionOpsRef = useRef<Map<string, number>>(new Map());
  const regionOpTokenRef = useRef(0);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [linkPaperOpen, setLinkPaperOpen] = useState(false);
  const [linkPaperId, setLinkPaperId] = useState('');
  const [linkPaperFormError, setLinkPaperFormError] = useState<string>();
  const linkPaperLock = useSubmitLock();
  const [calibrateItem, setCalibrateItem] = useState<ResultItem | null>(null);
  const [calibrateInstructions, setCalibrateInstructions] = useState('');
  const [calibrateIncludeOverridden, setCalibrateIncludeOverridden] = useState(false);
  const [calibrateFormError, setCalibrateFormError] = useState<string>();
  const calibrateLock = useSubmitLock();
  const activeSubmissionIdRef = useRef<string | undefined>(submissionId);
  useLayoutEffect(() => {
    activeSubmissionIdRef.current = submissionId;
    return () => { activeSubmissionIdRef.current = undefined; };
  }, [submissionId]);

  useLayoutEffect(() => {
    setRecropSliceTarget(null);
    setDeletingRegionByResult({});
    inFlightRegionOpsRef.current.clear();
    if (cardsScrollRef.current) {
      cardsScrollRef.current.scrollTop = 0;
    }
    setRegradeTarget(null);
    setRegradeInstructions('');
    setRegradeTemplateId('');
    setRegradeFormError(undefined);
    setSplitTarget(null);
    setSplitFieldErrors({});
    setSplitFormError(undefined);
    setMergeTarget(null);
    setMergeFieldErrors({});
    setMergeFormError(undefined);
    setAddOpen(false);
    setAddFieldErrors({});
    setAddFormError(undefined);
    setDeleteTarget(null);
    setDeleteError(undefined);
    setPromoteOpen(false);
    setLinkPaperOpen(false);
    setLinkPaperFormError(undefined);
    setPdfMenuOpen(false);
    setCalibrateItem(null);
    setCalibrateInstructions('');
    setCalibrateIncludeOverridden(false);
    setCalibrateFormError(undefined);
    latestUndoRef.current = null;
    consumedUndoIdsRef.current.clear();
  }, [submissionId]);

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

  const [pdfMenuOpen, setPdfMenuOpen] = useState(false);
  const [pdfPreviewOpen, setPdfPreviewOpen] = useState(false);
  const [pdfPreviewMode, setPdfPreviewMode] = useState<ExportPdfMode>('compact');
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const pdfUrlRef = useRef<string | null>(null);
  const pdfAbortRef = useRef<AbortController | null>(null);
  const pdfReqIdRef = useRef(0);
  const submissionIdRef = useRef(submissionId);
  submissionIdRef.current = submissionId;
  const mountedRef = useRef(true);

  const hasDataRouter = Boolean(useContext(UNSAFE_DataRouterContext));
  const bypassRouteBlockerRef = useRef(false);
  const dirtyResultIdsRef = useRef<Set<string>>(new Set());
  const handleResultDirtyChange = useCallback((resultId: string, dirty: boolean) => {
    if (dirty) dirtyResultIdsRef.current.add(resultId);
    else dirtyResultIdsRef.current.delete(resultId);
  }, []);
  const [pendingLeaveTarget, setPendingLeaveTarget] = useState<
    | {
        kind: 'navigate';
        url: string;
        focus?: { submissionId: string; resultId: string; editScore: boolean } | null;
      }
    | {
        kind: 'question';
        currentId: string;
        nextId: string;
      }
    | {
        kind: 'filter';
        nextFilter: ResultFilter;
      }
    | {
        kind: 'pdf';
        action: 'preview' | 'download';
        mode: ExportPdfMode;
      }
    | null
  >(null);

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (dirtyResultIdsRef.current.size > 0) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);
  const sameQuestionFocusRef = useRef<{ submissionId: string; resultId: string; editScore: boolean } | null>(null);

  const [speedSession, setSpeedSession] = useState<{
    batchId: string;
    questionNo: string;
    entries: SameQuestionEntry[];
  } | null>(null);
  const speedEntry = speedSession?.entries.find((entry) => entry.submissionId === submissionId);
  const speedActive = speedSession && speedSession.batchId === batchId && !!speedEntry;
  const sameQuestionScope: SameQuestionScope = searchParams.get('sameQ') === 'issues' ? 'issues' : 'all';
  const setSameQuestionScope = useCallback(
    (next: SameQuestionScope) => {
      patchSearchParams(setSearchParams, { sameQ: next === 'issues' ? 'issues' : null });
    },
    [setSearchParams],
  );

  const batchQuery = useQuery({
    queryKey: ['batch', batchId],
    queryFn: async () => {
      const batch = await api.getBatch(batchId!);
      if (batch.id !== batchId) throw new Error('阅卷任务与当前批次不匹配');
      return batch;
    },
    enabled: Boolean(batchId),
  });

  const hasMultipleSiblings = (batchQuery.data?.submissions.length ?? 0) > 1;
  const batchStatsQuery = useQuery({
    queryKey: ['batch', batchId, 'stats'],
    queryFn: () => api.getBatchStats(batchId!),
    enabled: Boolean(batchId && (calibrateItem || hasMultipleSiblings)),
  });

  const subQuery = useQuery({
    queryKey: ['submission', submissionId],
    queryFn: async () => {
      const detail = await api.getSubmission(submissionId!);
      // 快判刷新失败时保留缓存中的题卡，避免卸载仍有草稿的编辑器。
      if (speedActive) {
        if (detail.id !== submissionId || detail.batchId !== batchId ||
            detail.results.some((row) => row.submissionId !== submissionId) ||
            !detail.results.some((row) => row.id === speedEntry.resultId && Number.isFinite(Date.parse(row.updatedAt)))) {
          throw new Error('未读取到当前答卷的最新裁定');
        }
      }
      return detail;
    },
    enabled: Boolean(submissionId),
    // 只使用目标卷自己的批次摘要维持外壳，绝不复用上一位学生的题卡、分数或页图。
    placeholderData: () => {
      const target = batchQuery.data?.submissions.find((s) => s.id === submissionId && s.batchId === batchId);
      return target ? { ...target, results: [] } : undefined;
    },
  });
  const gradeTemplatesQuery = useQuery({
    queryKey: ['prompt-templates', 'grade'],
    queryFn: () => api.listPromptTemplates('grade'),
  });

  const batch = batchQuery.isSuccess ? batchQuery.data : undefined;
  const submission = subQuery.data?.id === submissionId ? subQuery.data : undefined;
  const isCurrentSubmission = Boolean(submission && !subQuery.isPlaceholderData);
  const results = (submission?.results ?? []) as ResultItem[];

  const aiCallKeyCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of results) {
      if (!r.aiMeta) continue;
      const k = r.aiMeta.callId
        ? `id:${r.aiMeta.callId}`
        : `legacy:${r.aiMeta.model}:${r.aiMeta.durationMs}:${r.aiMeta.inputTokens}:${r.aiMeta.outputTokens}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
  }, [results]);

  const targetResultIdParam = searchParams.get('resultId');
  const targetPageParam = searchParams.get('page');
  const parsedTargetPage = useMemo(() => {
    if (!targetPageParam) return null;
    const n = Number(targetPageParam);
    return Number.isInteger(n) && n >= 1 ? n : null;
  }, [targetPageParam]);
  const selectionKey = JSON.stringify([submissionId, targetResultIdParam, parsedTargetPage]);
  const entering = selection?.key !== selectionKey;
  const deepTarget = entering && targetResultIdParam
    ? results.find((item) => item.id === targetResultIdParam)
    : undefined;
  const pendingDeepLinkScrollRef = useRef<{ submissionId: string; resultId: string } | null>(null);

  const gradeTemplates = gradeTemplatesQuery.data ?? [];
  const gradeTemplatesLoadState = gradeTemplatesQuery.isLoading
    ? 'loading'
    : gradeTemplatesQuery.isError
      ? 'error'
      : 'ready';
  const usableGradeTemplates = useMemo(
    () => filterTemplatesForOwner(gradeTemplates, batch?.ownerId),
    [gradeTemplates, batch?.ownerId],
  );
  const batchTemplateName = useMemo(
    () => resolvePromptTemplateName(usableGradeTemplates, batch?.promptTemplateId, 'grade', gradeTemplatesLoadState),
    [usableGradeTemplates, batch?.promptTemplateId, gradeTemplatesLoadState],
  );
  const regradeTemplateOptions = useMemo(() => {
    const base = buildPromptSelectOptions(
      usableGradeTemplates,
      'grade',
      batch?.promptTemplateId ?? undefined,
      `沿用本批模板（${batchTemplateName}）`,
      undefined,
      gradeTemplatesLoadState,
    );
    const systemDefaultName = resolvePromptTemplateName(usableGradeTemplates, DEFAULT_GRADE_PROMPT_ID, 'grade');
    return [
      base[0],
      {
        value: REGRADE_SYSTEM_DEFAULT_VALUE,
        label: `恢复系统默认（${systemDefaultName}）`,
      },
      ...base.slice(1),
    ];
  }, [usableGradeTemplates, batch?.promptTemplateId, batchTemplateName, gradeTemplatesLoadState]);

  const batchMismatch = Boolean(submission && (submission.batchId !== batchId ||
    results.some((item) => item.submissionId !== undefined && item.submissionId !== submission.id)));

  const filteredResults = useMemo(() => {
    if (deepTarget) return results;
    if (filter === 'needs_review') {
      return results.filter((r) => requiresReview(r) || r.status === 'regrading');
    }
    if (filter === 'wrong') return results.filter((r) => ['wrong', 'partial', 'blank'].includes(r.verdict));
    return results;
  }, [results, filter, deepTarget]);

  // 同批次内上一份/下一份答卷切换 & 下一份待核答卷
  const siblingSubs = batch?.submissions ?? [];
  const subIdx = siblingSubs.findIndex((s) => s.id === submissionId);
  const nextReviewSub = useMemo(
    () => siblingSubs.find((s) => s.id !== submissionId && s.status === 'done' && s.needsReviewCount > 0) ?? null,
    [siblingSubs, submissionId],
  );
  const unfinishedSiblingCount = useMemo(
    () => siblingSubs.filter((s) => s.id !== submissionId && s.status !== 'done').length,
    [siblingSubs, submissionId],
  );
  const buildSiblingSubmissionUrl = useCallback(
    (targetSubId: string) => {
      const rawFilter = searchParams.get('filter');
      const activeFilterParam =
        filter === 'all'
          ? null
          : rawFilter === 'review' || rawFilter === 'needs_review' || rawFilter === 'lost'
            ? rawFilter
            : serializeResultFilterParam(filter);
      return `/batches/${batchId}/submissions/${targetSubId}${
        activeFilterParam ? `?filter=${encodeURIComponent(activeFilterParam)}` : ''
      }`;
    },
    [batchId, filter, searchParams],
  );

  // 在首次渲染就解析目标题和页；不能等 effect 再从 P1 纠正，图片请求会提前发出。
  const pageCount = submission?.pageCount ?? 0;
  const positions = useMemo(() => new Map(filteredResults.map((r) => [r.id, resultPosition(r, pageCount)])),
    [filteredResults, pageCount]);
  const current = entering ? deepTarget : filteredResults.find((r) => r.id === selection.id);
  const requestedPage = entering ? parsedTargetPage : selection.page;
  // 只在用户明确翻页时固定页码。正常选题跟随最新框，重框后无需再次点击题卡。
  const pinnedPage = requestedPage && requestedPage <= pageCount &&
    (!current || positions.get(current.id)?.pages.includes(requestedPage)) ? requestedPage : undefined;
  const candidates = pinnedPage ? filteredResults.filter((r) => positions.get(r.id)?.pages.includes(pinnedPage)) : filteredResults;
  const selectedResult = current ?? candidates.find(requiresReview) ?? candidates[0];
  const selectedResultId = selectedResult?.id ?? null;
  const position = selectedResult && positions.get(selectedResult.id);
  const clickedRegion = !entering && current
    ? position?.regions.find((region) => region.regionIndex === selection.regionIndex)
    : undefined;
  // 筛选内最后一道题确认后仍留在本卷当前页，避免题单清空时又请求第一页。
  const lastPage = useRef<{ submissionId?: string; page: number } | null>(null);
  const fallbackPage = lastPage.current && lastPage.current.submissionId === submissionId
    ? Math.min(lastPage.current.page, Math.max(1, pageCount)) : 1;
  const safePage = clickedRegion?.page ?? pinnedPage ?? position?.defaultPage ?? fallbackPage;
  useLayoutEffect(() => {
    if (isCurrentSubmission) lastPage.current = { submissionId, page: safePage };
  }, [isCurrentSubmission, submissionId, safePage]);
  const activeRegion = clickedRegion ?? position?.regions.find((region) => region.page === safePage);
  const selectResult = useCallback((id: string | null, page?: number, regionIndex?: number) => {
    setSelection({ key: selectionKey, id, page, regionIndex });
  }, [selectionKey]);

  useLayoutEffect(() => {
    selectedIdRef.current = selectedResultId;
    if (!isCurrentSubmission || !submissionId || batchMismatch) {
      if (entering && selection) setSelection(undefined);
      return;
    }
    if (!entering && selection.id === selectedResultId && selection.page === pinnedPage &&
        selection.regionIndex === clickedRegion?.regionIndex) return;
    if (deepTarget) {
      pendingDeepLinkScrollRef.current = { submissionId, resultId: deepTarget.id };
      selectionOriginRef.current = 'deep_link';
      if (searchParams.has('filter')) {
        setFilter('all');
        return;
      }
    } else {
      pendingDeepLinkScrollRef.current = null;
      selectionOriginRef.current = 'init';
    }
    selectResult(selectedResultId, pinnedPage, clickedRegion?.regionIndex);
  }, [selectedResultId, pinnedPage, clickedRegion, submissionId, isCurrentSubmission, batchMismatch, entering, selection,
    deepTarget, searchParams, setFilter, selectResult]);

  // 区分选中来源的跟手滚动：
  // - 鼠标直接点卡：卡片已在容器视口内时绝不抢滚动，仅明显裁切时轻柔 nearest 补齐；
  // - 键盘切题 / 改判自动跳题 / 左图翻页联动 / 点左图锚点 / 深链回跳：平滑居中露出整卡，尊重 prefers-reduced-motion。
  useEffect(() => {
    if (!selectedResultId) return;
    const isDeepLink =
      pendingDeepLinkScrollRef.current?.submissionId === submissionId &&
      pendingDeepLinkScrollRef.current?.resultId === selectedResultId;
    const origin: SelectionOrigin = isDeepLink ? 'deep_link' : selectionOriginRef.current;
    const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth';

    const scrollTarget = () => {
      const el = cardRefs.current.get(selectedResultId);
      if (!el || typeof el.scrollIntoView !== 'function') return;
      if (isDeepLink) pendingDeepLinkScrollRef.current = null;
      if (origin === 'mouse' || origin === 'init') {
        if (isCardClippedInContainer(el, cardsScrollRef.current)) {
          el.scrollIntoView({ block: 'nearest', behavior });
        }
        return;
      }
      el.scrollIntoView({ block: 'center', behavior });
    };

    if (isDeepLink) {
      const timer = window.setTimeout(scrollTarget, 60);
      return () => window.clearTimeout(timer);
    }
    scrollTarget();
  }, [selectedResultId, selectionScrollSeq, prefersReducedMotion, selectionKey, narrowPane]);

  const sameQuestionEntries = useMemo(
    () => buildSameQuestionEntries(batchStatsQuery.data, selectedResult, siblingSubs),
    [batchStatsQuery.data, selectedResult, siblingSubs],
  );
  const sameQuestionNeighbors = useMemo(
    () => findSameQuestionNeighbors(sameQuestionEntries, submissionId ?? '', sameQuestionScope),
    [sameQuestionEntries, submissionId, sameQuestionScope],
  );

  const executeGuardedNavigation = useCallback(
    (
      url: string,
      focus?: { submissionId: string; resultId: string; editScore: boolean } | null,
      bypassDirty = false,
    ) => {
      if (!bypassDirty && dirtyResultIdsRef.current.size > 0) {
        setPendingLeaveTarget({ kind: 'navigate', url, focus: focus ?? null });
        return;
      }
      dirtyResultIdsRef.current.clear();
      sameQuestionFocusRef.current = focus ?? null;
      bypassRouteBlockerRef.current = true;
      navigate(url, { flushSync: true });
      queueMicrotask(() => {
        bypassRouteBlockerRef.current = false;
      });
    },
    [navigate],
  );

  const handleGuardedFilterChange = useCallback(
    (nextFilter: ResultFilter, bypassDirty = false) => {
      const nextVisibleIds = new Set(
        results
          .filter((r) => {
            if (nextFilter === 'needs_review') {
              return requiresReview(r) || r.status === 'regrading';
            }
            if (nextFilter === 'wrong') {
              return ['wrong', 'partial', 'blank'].includes(r.verdict);
            }
            return true;
          })
          .map((r) => r.id),
      );
      const hiddenDirtyIds = Array.from(dirtyResultIdsRef.current).filter(
        (id) => !nextVisibleIds.has(id),
      );
      if (!bypassDirty && nextFilter !== filter && hiddenDirtyIds.length > 0) {
        setPendingLeaveTarget({ kind: 'filter', nextFilter });
        return;
      }
      if (bypassDirty && dirtyResultIdsRef.current.size > 0) {
        // 真正还原每一个脏题卡的表单草稿，避免仍可见题卡保留未提交输入却被清出 dirtyResultIdsRef 沦为假守卫
        const resultById = new Map(results.map((r) => [r.id, r]));
        for (const id of Array.from(dirtyResultIdsRef.current)) {
          const item = resultById.get(id);
          const restorer = cardRestorersRef.current.get(id);
          if (item && restorer) {
            restorer(item);
          }
          dirtyResultIdsRef.current.delete(id);
        }
      }
      setFilter(nextFilter);
    },
    [filter, results, setFilter],
  );

  const buildSameQuestionUrl = useCallback(
    (entry: SameQuestionEntry) => {
      const sp = new URLSearchParams();
      sp.set('resultId', entry.resultId);
      if (entry.page && entry.page >= 1) sp.set('page', String(entry.page));
      if (sameQuestionScope === 'issues') sp.set('sameQ', 'issues');
      return `/batches/${batchId}/submissions/${entry.submissionId}?${sp.toString()}`;
    },
    [batchId, sameQuestionScope],
  );

  const jumpToSameQuestion = useCallback(
    (entry: SameQuestionEntry, editScore = false) => {
      executeGuardedNavigation(buildSameQuestionUrl(entry), {
        submissionId: entry.submissionId,
        resultId: entry.resultId,
        editScore,
      });
    },
    [buildSameQuestionUrl, executeGuardedNavigation],
  );

  // 目标正在保存时，焦点落到题卡而非留在旧题输入框，后续 Enter 不会误改旧题。
  useLayoutEffect(() => {
    const crossTarget = sameQuestionFocusRef.current;
    if (crossTarget && isCurrentSubmission && submissionId === crossTarget.submissionId) {
      if (selectedResultId === crossTarget.resultId) {
        sameQuestionFocusRef.current = null;
        const card = cardRefs.current.get(crossTarget.resultId);
        if (crossTarget.editScore) {
          const input = card?.querySelector<HTMLInputElement>('input[data-score-input]');
          if (input && !input.disabled) {
            input.focus({ preventScroll: true });
            if (document.activeElement === input) return;
          }
        }
        card?.querySelector<HTMLElement>('article')?.focus({ preventScroll: true });
        return;
      }
    }
    const target = keyboardFocusResultRef.current;
    if (!target) return;
    if (!selectedResultId || target.id !== selectedResultId) {
      if (selectedResultId) keyboardFocusResultRef.current = null;
      return;
    }
    keyboardFocusResultRef.current = null;
    const card = cardRefs.current.get(target.id);
    if (target.editScore) {
      const input = card?.querySelector<HTMLInputElement>('input[data-score-input]');
      if (input && !input.disabled) {
        input.focus({ preventScroll: true });
        if (document.activeElement === input) return;
      }
    }
    card?.querySelector<HTMLElement>('article')?.focus({ preventScroll: true });
  }, [selectedResultId, isCurrentSubmission, submissionId]);

  const closePdfPreview = useCallback(() => {
    pdfReqIdRef.current += 1;
    pdfAbortRef.current?.abort();
    pdfAbortRef.current = null;
    if (pdfUrlRef.current) {
      URL.revokeObjectURL(pdfUrlRef.current);
      pdfUrlRef.current = null;
    }
    setPdfPreviewUrl(null);
    setPdfLoading(false);
    setPdfPreviewOpen(false);
  }, []);

  // 切换答卷（路由仅变更 submissionId）时立即中止在途 PDF 请求、释放旧 Blob URL 并关闭抽屉，杜绝串显上一位学生的 PDF
  useEffect(() => {
    keyboardFocusResultRef.current = null;
    dirtyResultIdsRef.current.clear();
    setPendingLeaveTarget(null);
    if (sameQuestionFocusRef.current && sameQuestionFocusRef.current.submissionId !== submissionId) {
      sameQuestionFocusRef.current = null;
    }
    closePdfPreview();
  }, [submissionId, closePdfPreview]);

  // 卸载时中止未完成请求并释放 PDF Blob URL
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pdfReqIdRef.current += 1;
      pdfAbortRef.current?.abort();
      pdfAbortRef.current = null;
      if (pdfUrlRef.current) {
        URL.revokeObjectURL(pdfUrlRef.current);
        pdfUrlRef.current = null;
      }
    };
  }, []);

  const triggerGuardedPdf = (action: 'preview' | 'download', mode: ExportPdfMode) => {
    if (!isCurrentSubmission || !submission) return;
    if (dirtyResultIdsRef.current.size > 0) {
      setPdfMenuOpen(false);
      setPendingLeaveTarget({ kind: 'pdf', action, mode });
      return;
    }
    if (action === 'preview') {
      void openPdfPreview(mode);
    } else {
      setPdfMenuOpen(false);
      void api
        .downloadSubmissionPdf(submission.id, submission.label, mode)
        .catch((err) => push((err as Error).message, 'error'));
    }
  };

  const openPdfPreview = async (mode: ExportPdfMode = 'compact') => {
    if (!isCurrentSubmission || !submission) return;
    const targetSubId = submission.id;
    pdfAbortRef.current?.abort();
    const controller = new AbortController();
    pdfAbortRef.current = controller;
    const reqId = ++pdfReqIdRef.current;
    setPdfPreviewMode(mode);
    setPdfPreviewOpen(true);
    setPdfLoading(true);
    try {
      const blob = await api.fetchSubmissionPdfBlob(targetSubId, controller.signal, mode);
      // 响应返回时若已卸载、切换答卷、关闭或被更新请求取代，直接丢弃，绝不泄漏或串显 Blob URL
      if (!mountedRef.current || pdfReqIdRef.current !== reqId || submissionIdRef.current !== targetSubId) return;
      if (pdfUrlRef.current) URL.revokeObjectURL(pdfUrlRef.current);
      const url = URL.createObjectURL(blob);
      pdfUrlRef.current = url;
      setPdfPreviewUrl(url);
    } catch (err) {
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        pdfReqIdRef.current !== reqId ||
        submissionIdRef.current !== targetSubId
      ) {
        return;
      }
      push((err as Error).message, 'error');
      setPdfPreviewOpen(false);
    } finally {
      if (mountedRef.current && pdfReqIdRef.current === reqId && submissionIdRef.current === targetSubId) {
        setPdfLoading(false);
      }
    }
  };

  const advanceToNextReview = useCallback(
    (justReviewedId: string, targetSubmissionId: string, includeDisputes = false) => {
      if (!autoAdvanceOnReview || selectedIdRef.current !== justReviewedId) return;
      if (!targetSubmissionId || activeSubmissionIdRef.current !== targetSubmissionId) return;
      const latest = queryClient.getQueryData<SubmissionDetail>(['submission', targetSubmissionId]);
      const visible = filter === 'wrong'
        ? latest?.results.filter((r) => ['wrong', 'partial', 'blank'].includes(r.verdict))
        : latest?.results;
      if (!visible) return;
      const curIdx = visible.findIndex((r) => r.id === justReviewedId);
      const remaining = [...visible.slice(curIdx + 1), ...visible.slice(0, Math.max(0, curIdx))]
        // 确认按钮同时推进未裁定分歧。快捷改分仍遵循原有存疑队列。
        .find((r) => r.id !== justReviewedId && (includeDisputes ? requiresReview(r) : r.status === 'needs_review'));
      if (remaining) {
        if (cardRefs.current.get(justReviewedId)?.contains(document.activeElement)) {
          keyboardFocusResultRef.current = {
            id: remaining.id,
            editScore: isTextEntryShortcutTarget(document.activeElement),
          };
        }
        selectionOriginRef.current = 'auto_advance';
        selectResult(remaining.id);
        setSelectionScrollSeq((n) => n + 1);
        setFocusAnchorSeq((n) => n + 1);
      }
    },
    [autoAdvanceOnReview, queryClient, filter, selectResult],
  );

  // 同一道题的按钮、得分框与快捷键共用在途状态；切到别题无需等待。
  const saveKey = ['grade-result', submissionId];
  const savingIds = useMutationState({
    filters: { mutationKey: saveKey, status: 'pending' },
    select: (mutation) => (mutation.state.variables as { targetResultId: string }).targetResultId,
  });
  const quickShortcutPatchMutation = useMutation({
    mutationKey: saveKey,
    onMutate: beginSave,
    mutationFn: async ({
      targetResultId: resultId,
      body,
    }: {
      targetSubmissionId: string;
      targetResultId: string;
      body: Parameters<typeof api.patchResult>[1];
      questionNo: string;
      label: string;
      wasNeedsReview: boolean;
    }) => {
      const updated = await api.patchResult(resultId, body);
      const undoToken = api.getLastUndoToken(resultId);
      return { updated, undoToken };
    },
    onSuccess: ({ updated, undoToken }, vars, order) => {
      mergeResultIntoSubmissionCache(queryClient, vars.targetSubmissionId, updated, batchId);
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      const resolvedHeading = formatQuestionHeading(vars.questionNo);
      gradeSaved(vars, order, `${resolvedHeading}已标为${vars.label}`, undoToken, `已撤销${resolvedHeading}改判`);
      if (vars.wasNeedsReview && updated.status === 'ok') {
        advanceToNextReview(vars.targetResultId, vars.targetSubmissionId);
      }
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  // 阅卷键盘流：Alt+↑/↓ 切题、C 满分、W 0分、[ / ] 切上下份卷、Ctrl/⌘+Z 安全撤销最近一次改判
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
      if (lower === 'c' || lower === 'w') {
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
        if (lower === 'c' && selected.maxScore <= 0) {
          const card = cardRefs.current.get(selected.id);
          card?.querySelector<HTMLInputElement>('input[data-score-input]')?.focus();
          push('本题原题分值待定，请直接输入实际得分', 'info');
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

  const rerunSubMutation = useMutation({
    mutationFn: (vars: { targetSubmissionId: string }) => api.runSubmission(vars.targetSubmissionId),
    onSuccess: (_res, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        clearUndoIfMatches();
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      push('已重新提交本卷 AI 批改', 'info');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const regradeMutation = useMutation({
    mutationFn: ({
      resultId,
      input,
    }: {
      targetSubmissionId: string;
      resultId: string;
      input?: RegradeInput;
      fromModal?: boolean;
    }) => (input ? api.regradeResult(resultId, input) : api.regradeResult(resultId)),
    onMutate: ({ resultId }) => {
      setPendingRegradeIds((prev) => ({ ...prev, [resultId]: true }));
    },
    onSuccess: (_res, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        clearUndoIfMatches(vars.resultId);
        if (regradeTarget?.resultId === vars.resultId) {
          setRegradeTarget(null);
          setRegradeInstructions('');
          setRegradeTemplateId('');
          setRegradeFormError(undefined);
        }
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      push('已提交单题高清 AI 重批，其余题目可继续正常改分', 'info');
    },
    onError: (err, vars) => {
      const message = (err as Error).message;
      if (vars.fromModal) setRegradeFormError(message);
      else push(message, 'error');
    },
    onSettled: (_data, _err, vars) => {
      if (vars.fromModal) regradeLock.release();
      setPendingRegradeIds((prev) => {
        if (!prev[vars.resultId]) return prev;
        const next = { ...prev };
        delete next[vars.resultId];
        return next;
      });
    },
  });

  const splitMutation = useMutation({
    mutationFn: (vars: {
      targetSubmissionId: string;
      targetId: string;
      parts: Array<{ questionNo: string; maxScore: number; score?: number; comment?: string }>;
      autoRegrade: boolean;
    }) => api.splitResult(vars.targetId, { parts: vars.parts, autoRegrade: vars.autoRegrade }),
    onSuccess: (created, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        clearUndoIfMatches(vars.targetId);
        setSplitTarget(null);
        setSplitFieldErrors({});
        setSplitFormError(undefined);
        if (created[0]) selectResult(created[0].id);
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push(
        vars.autoRegrade
          ? `已拆分为 ${created.length} 道小问并提交 AI 定向重批`
          : `已拆分为 ${created.length} 道小问`,
        'success',
      );
    },
    onError: (err) => setSplitFormError((err as Error).message),
    onSettled: () => splitLock.release(),
  });

  const mergeMutation = useMutation({
    mutationFn: (vars: {
      targetSubmissionId: string;
      resultIds: [string, string];
      questionNo: string;
      maxScore: number;
    }) =>
      api.mergeResults(vars.targetSubmissionId, {
        resultIds: vars.resultIds,
        questionNo: vars.questionNo,
        maxScore: vars.maxScore,
      }),
    onSuccess: (merged, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        vars.resultIds.forEach((id) => clearUndoIfMatches(id));
        setMergeTarget(null);
        setMergeFieldErrors({});
        setMergeFormError(undefined);
        selectResult(merged.id);
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push(`已合并为${formatQuestionHeading(merged.questionNo)}`, 'success');
    },
    onError: (err) => setMergeFormError((err as Error).message),
    onSettled: () => mergeLock.release(),
  });

  const addResultMutation = useMutation({
    mutationFn: (vars: {
      targetSubmissionId: string;
      questionNo: string;
      page: number;
      maxScore: number;
      autoRegrade: boolean;
    }) =>
      api.createQuestionResult(vars.targetSubmissionId, {
        questionNo: vars.questionNo,
        page: vars.page,
        maxScore: vars.maxScore,
        autoRegrade: vars.autoRegrade,
      }),
    onSuccess: (created, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        setAddOpen(false);
        setAddNo('');
        setAddFieldErrors({});
        setAddFormError(undefined);
        selectResult(created.id);
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      const heading = formatQuestionHeading(created.questionNo);
      push(
        vars.autoRegrade ? `已补录${heading}并启动 AI 批改` : `已补录${heading}`,
        'success',
      );
    },
    onError: (err) => setAddFormError((err as Error).message),
    onSettled: () => addLock.release(),
  });

  const deleteResultMutation = useMutation({
    mutationFn: (vars: { id: string; targetSubmissionId: string }) => api.deleteResult(vars.id),
    onSuccess: (_data, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        clearUndoIfMatches(vars.id);
        setDeleteTarget(null);
        setDeleteError(undefined);
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', vars.targetSubmissionId] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push('已删除该题并重算总分', 'info');
    },
    onError: (err) => setDeleteError((err as Error).message),
    onSettled: () => deleteLock.release(),
  });

  const linkPapersQuery = useQuery({
    queryKey: ['papers'],
    queryFn: () => api.listPapers(),
    enabled: linkPaperOpen,
  });
  const linkablePapers = useMemo(
    () => (linkPapersQuery.data ?? []).filter((p) => p.status === 'done'),
    [linkPapersQuery.data],
  );
  const linkPaperMutation = useMutation({
    mutationFn: () => api.linkBatchPaper(batchId!, linkPaperId),
    onSuccess: (res) => {
      setLinkPaperOpen(false);
      setLinkPaperFormError(undefined);
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push(`已关联题库试卷并回绑 ${res.matched} 条题次，可直接重批实现零重复提取`, 'success');
    },
    onError: (err) => setLinkPaperFormError((err as Error).message),
    onSettled: () => linkPaperLock.release(),
  });

  const calibrateQuestionMutation = useMutation({
    mutationFn: (vars: {
      targetBatchId: string;
      targetSubmissionId: string | undefined;
      questionNo: string;
      exampleResultId: string;
      instructions?: string;
      includeAlreadyOverridden: boolean;
    }) =>
      api.calibrateBatchQuestion(vars.targetBatchId, {
        questionNo: vars.questionNo,
        exampleResultIds: [vars.exampleResultId],
        ...(vars.instructions ? { instructions: vars.instructions } : {}),
        includeAlreadyOverridden: vars.includeAlreadyOverridden,
      }),
    onSuccess: (res, vars) => {
      if (activeSubmissionIdRef.current === vars.targetSubmissionId) {
        setCalibrateItem(null);
        setCalibrateInstructions('');
        setCalibrateIncludeOverridden(false);
        setCalibrateFormError(undefined);
      }
      invalidateBatchAndAssignmentCaches(queryClient, vars.targetBatchId);
      if (res.queued === 0) {
        push(`${formatQuestionHeading(vars.questionNo)}其余答卷均已人工确认或正在重批中，无需重复校准`, 'info');
      } else {
        push(`已用当前判例向全班其余 ${res.queued} 份${formatQuestionHeading(vars.questionNo)}发起尺度校准`, 'success');
      }
    },
    onError: (err) => setCalibrateFormError((err as Error).message),
    onSettled: () => calibrateLock.release(),
  });

  const [totalScoreFlashing, setTotalScoreFlashing] = useState(false);
  const prevTotalScoreRef = useRef<{ id: string | undefined; score: number | null | undefined }>({
    id: submission?.id,
    score: submission?.totalScore,
  });
  useEffect(() => {
    const prev = prevTotalScoreRef.current;
    if (prev.id !== submission?.id) {
      prevTotalScoreRef.current = { id: submission?.id, score: submission?.totalScore };
      setTotalScoreFlashing(false);
      return;
    }
    if (prev.score === submission?.totalScore) return;
    prevTotalScoreRef.current = { id: submission?.id, score: submission?.totalScore };
    if (prefersReducedMotion || submission?.totalScore === null || submission?.totalScore === undefined) return;
    setTotalScoreFlashing(true);
    const timer = window.setTimeout(() => setTotalScoreFlashing(false), 680);
    return () => window.clearTimeout(timer);
  }, [submission?.id, submission?.totalScore, prefersReducedMotion]);

  const handleViewerPageChange = useCallback(
    (nextPage: number) => {
      const current = filteredResults.find((r) => r.id === selectedResultId);
      const onPage = filteredResults.filter((r) => positions.get(r.id)?.pages.includes(nextPage));
      const target = current && onPage.includes(current)
        ? current
        : onPage.find(requiresReview) ?? onPage[0];
      selectionOriginRef.current = 'page_sync';
      selectResult(target?.id ?? null, nextPage);
      if (target && target !== current) {
        setSelectionScrollSeq((n) => n + 1);
        setFocusAnchorSeq((n) => n + 1);
      }
    },
    [filteredResults, positions, selectedResultId, selectResult],
  );

  const handleSelectAnchor = useCallback((resultId: string, regionIndex?: number) => {
    selectionOriginRef.current = 'anchor_click';
    selectResult(resultId, safePage, regionIndex);
    setSelectionScrollSeq((n) => n + 1);
    setFocusAnchorSeq((n) => n + 1);
  }, [selectResult, safePage]);
  const pageAnchors = useMemo<PageAnchorItem[]>(() => {
    return filteredResults
      .filter((r) => r.page === safePage && positions.get(r.id)?.anchorY != null)
      .map((r) => ({
        id: r.id,
        y: r.anchorY!,
        label: formatQuestionHeading(r.questionNo),
        selected: r.id === selectedResultId,
        tone:
          r.status === 'needs_review'
            ? 'review'
            : r.verdict === 'correct'
              ? 'correct'
              : r.verdict === 'wrong' || r.verdict === 'partial' || r.verdict === 'blank'
                ? 'wrong'
                : 'neutral',
      }));
  }, [filteredResults, positions, safePage, selectedResultId]);

  const pageAnswerRegions = useMemo<PageAnswerRegionItem[]>(() => {
    const regions: PageAnswerRegionItem[] = [];
    for (const r of filteredResults) {
      const list = positions.get(r.id)?.regions ?? [];
      const tone: PageAnswerRegionItem['tone'] =
        r.status === 'needs_review'
          ? 'review'
          : r.verdict === 'correct'
            ? 'correct'
            : r.verdict === 'wrong' || r.verdict === 'partial' || r.verdict === 'blank'
              ? 'wrong'
              : 'neutral';
      list.forEach((reg) => {
        if (reg.page !== safePage) return;
        regions.push({
          id: r.id,
          page: reg.page,
          regionIndex: reg.regionIndex,
          bbox: reg.bbox,
          label: formatQuestionHeading(r.questionNo),
          kind: reg.kind,
          selected: r.id === selectedResultId && reg.regionIndex === activeRegion?.regionIndex,
          tone,
        });
      });
    }
    return regions;
  }, [filteredResults, positions, safePage, selectedResultId, activeRegion]);

  const preloadUrls = useMemo(() => {
    if (!isCurrentSubmission || !submission || submission.pageCount <= 1) return [];
    const urls: string[] = [];
    if (safePage > 1) urls.push(api.submissionPageUrl(submission.id, safePage - 1, 'full'));
    if (safePage < submission.pageCount) urls.push(api.submissionPageUrl(submission.id, safePage + 1, 'full'));
    return urls;
  }, [isCurrentSubmission, submission?.id, submission?.pageCount, safePage]);

  const dirtyRouteBlocker = hasDataRouter && (
    <GradeDirtyRouteBlocker
      speedResultId={speedActive ? speedEntry.resultId : undefined}
      shouldBlock={() => !bypassRouteBlockerRef.current && dirtyResultIdsRef.current.size > 0}
      onDiscardBeforeProceed={(nextResultId) => {
        dirtyResultIdsRef.current.clear();
        if (speedActive && nextResultId && !speedSession.entries.some((entry) => entry.resultId === nextResultId)) {
          setSpeedSession(null);
        }
      }}
    />
  );

  if (speedActive && submissionId && !batchMismatch) {
    return (
      <>
        <SameQuestionSpeedGrader
          {...speedSession}
          submissionId={submissionId}
          submission={isCurrentSubmission ? submission : undefined}
          failed={subQuery.isError}
          retry={() => void subQuery.refetch()}
          refreshConflict={async (resultId) => {
            const { data } = await subQuery.refetch({ throwOnError: true });
            const latest = data?.results.find((row) => row.id === resultId && row.submissionId === submissionId);
            if (data?.status !== 'done' || !latest) throw new Error('当前答卷暂不可用');
            clearUndoIfMatches(resultId);
            invalidateBatchAndAssignmentCaches(queryClient, batchId);
            void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
            return latest.updatedAt;
          }}
          initialScope={sameQuestionScope}
          onJump={jumpToSameQuestion}
          onExit={(entry) => {
            setSpeedSession(null);
            selectResult(entry.resultId);
            jumpToSameQuestion(entry);
            setSelectionScrollSeq((n) => n + 1);
          }}
          onDirty={handleResultDirtyChange}
          onSaved={(updated) => {
            clearUndoIfMatches(updated.id);
            void queryClient.cancelQueries({ queryKey: ['submission', submissionId], exact: true });
            mergeResultIntoSubmissionCache(queryClient, submissionId, updated, batchId);
            invalidateBatchAndAssignmentCaches(queryClient, batchId);
            void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
          }}
        />
        {dirtyRouteBlocker}
      </>
    );
  }

  if (subQuery.isPending) {
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <div className="flex h-14 items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-5">
          <Skeleton className="h-5 w-52" />
          <Skeleton className="h-7 w-36" />
        </div>
        <div className="flex flex-1 gap-4 p-5">
          <Skeleton className="h-full flex-[3] rounded-lg" />
          <div className="flex flex-[2] flex-col gap-3">
            <Skeleton className="h-28 w-full rounded-lg" />
            <Skeleton className="h-28 w-full rounded-lg" />
            <Skeleton className="h-28 w-full rounded-lg" />
          </div>
        </div>
      </div>
    );
  }

  if (batchMismatch || subQuery.isError || !submission) {
    return (
      <div className="p-8">
        <EmptyState
          icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-wrong)]" />}
          title={batchMismatch ? '答卷不属于当前阅卷任务' : '无法加载答卷详情'}
          description={batchMismatch ? '请从任务详情页重新进入对应答卷。' : (subQuery.error as Error)?.message}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {!batchMismatch && (
                <Button
                  variant="primary"
                  onClick={() => void subQuery.refetch()}
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  重新加载
                </Button>
              )}
              <Button variant="secondary" onClick={() => navigate(`/batches/${batchId ?? ''}`)}>
                返回任务详情
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  const imageUrl =
    isCurrentSubmission && submission.pageCount > 0 ? api.submissionPageUrl(submission.id, safePage, 'full') : null;
  const subMeta = getSubmissionStatusMeta(submission.status);
  function openRecropSlice(item: ResultItem, initialMode?: RecropSaveMode) {
    if (!submission || !isCurrentSubmission || submission.status !== 'done' || item.status === 'regrading') {
      return;
    }
    if (inFlightRegionOpsRef.current.has(item.id)) {
      push('本题作答区域正在更新，请稍后再试', 'error');
      return;
    }
    const location = positions.get(item.id);
    const page = item.id === selectedResultId || location?.pages.includes(safePage)
      ? safePage
      : location?.defaultPage ?? 1;
    const region = item.id === selectedResultId ? activeRegion : location?.regions.find((r) => r.page === page);
    const existingCount = item.answerRegions?.length ?? 0;
    // 本页没有框时追加新区域，不能把别页的第一个框作为本次重框目标。
    const regionIndex = region?.regionIndex ?? existingCount;
    const resolvedMode: RecropSaveMode =
      initialMode ??
      (regionIndex >= 24 ||
      (existingCount >= 1 && regionIndex >= existingCount && Boolean(extractResultPositionWarning(item)))
        ? 'replace_all'
        : 'single');
    if (resolvedMode === 'single' && regionIndex >= 24) {
      push('每题最多保存 24 个作答区，请先删除多余框或切换整组替换', 'error');
      return;
    }
    setRecropSliceTarget({ item, regionIndex, page, bbox: region?.bbox ?? null, mode: resolvedMode });
  }

  async function handleDeleteAnswerRegion(item: ResultItem, regionIndex: number) {
    if (!submission || !isCurrentSubmission || submission.status !== 'done' || item.status === 'regrading') {
      return;
    }
    if (inFlightRegionOpsRef.current.has(item.id)) return;
    const opToken = ++regionOpTokenRef.current;
    inFlightRegionOpsRef.current.set(item.id, opToken);
    setDeletingRegionByResult((prev) => ({ ...prev, [item.id]: regionIndex }));
    const startedEpoch = getSessionEpoch();
    const targetSubId = submission.id;
    try {
      const updated = await gradingRegionApi.deleteAnswerRegion(
        item.id,
        regionIndex,
        item.updatedAt ? { expectedUpdatedAt: item.updatedAt } : undefined,
      );
      if (
        startedEpoch !== getSessionEpoch() ||
        activeSubmissionIdRef.current !== targetSubId ||
        inFlightRegionOpsRef.current.get(item.id) !== opToken
      ) {
        return;
      }
      mergeResultIntoSubmissionCache(queryClient, targetSubId, updated, batchId);
      setRecropSliceTarget((prev) => (prev?.item.id === updated.id ? null : prev));
      setSelection((latest) => {
        if (!latest || latest.id !== updated.id) return latest;
        const nextRegions = updated.answerRegions ?? [];
        const nextCount = nextRegions.length;
        if (nextCount === 0) {
          return { ...latest, page: undefined, regionIndex: undefined };
        }
        const curIdx = latest.regionIndex;
        if (curIdx === undefined) {
          const pageStillValid =
            latest.page !== undefined && nextRegions.some((r) => r.page === latest.page);
          return {
            ...latest,
            page: pageStillValid ? latest.page : nextRegions[0].page,
            regionIndex: undefined,
          };
        }
        const nextIdx =
          curIdx < regionIndex
            ? curIdx
            : curIdx > regionIndex
              ? curIdx - 1
              : Math.min(regionIndex, nextCount - 1);
        const clampedIdx = Math.max(0, Math.min(nextCount - 1, nextIdx));
        return {
          ...latest,
          page: nextRegions[clampedIdx]?.page,
          regionIndex: clampedIdx,
        };
      });
      void queryClient.invalidateQueries({ queryKey: ['submission', targetSubId] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      invalidateBatchAndAssignmentCaches(queryClient, batchId);
      push(
        (updated.answerRegions?.length ?? 0) === 0
          ? `已清空${formatQuestionHeading(item.questionNo)}的作答区域`
          : `已删除${formatQuestionHeading(item.questionNo)}的区域 ${regionIndex + 1}`,
        'success',
      );
    } catch (err) {
      if (err instanceof StaleSessionError) return;
      if (
        startedEpoch !== getSessionEpoch() ||
        activeSubmissionIdRef.current !== targetSubId ||
        inFlightRegionOpsRef.current.get(item.id) !== opToken
      ) {
        return;
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', targetSubId] });
      push(err instanceof Error ? err.message : '删除作答区域失败', 'error');
    } finally {
      if (inFlightRegionOpsRef.current.get(item.id) === opToken) {
        inFlightRegionOpsRef.current.delete(item.id);
        if (startedEpoch === getSessionEpoch() && activeSubmissionIdRef.current === targetSubId) {
          setDeletingRegionByResult((prev) => {
            if (!(item.id in prev)) return prev;
            const next = { ...prev };
            delete next[item.id];
            return next;
          });
        }
      }
    }
  }

  const isLiveGrading = submission.status === 'queued' || submission.status === 'grading';
  const remainingCount = isCurrentSubmission ? results.filter(requiresReview).length : submission.needsReviewCount;
  const regradingCount = results.filter((r) => r.status === 'regrading').length;
  // 必须同时排除仍在单题重批（regrading）的题目，避免拆题自动重批尚未出分就提前显示“本卷已核清”
  const isVerifiedClear =
    isCurrentSubmission && submission.status === 'done' &&
    results.length > 0 &&
    remainingCount === 0 &&
    regradingCount === 0;

  return (
    <div className="teacher-assessment flex h-full flex-col overflow-hidden bg-[var(--bg-surface)]" data-narrow-pane={narrowPane}>
      {/* 顶栏极简文档条（高 48px，单行清爽，零 Token/费用账单与冗长快捷键说明） */}
      <header
        data-slot="proof-docbar"
        className="flex h-12 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 max-sm:h-auto max-sm:flex-col max-sm:items-stretch max-sm:gap-0 sm:gap-2 sm:px-5"
      >
        <div className="flex min-w-0 items-center gap-1.5 sm:gap-3">
          <Link
            to={`/batches/${batchId}`}
            aria-label="返回批次"
            onClick={(e) => {
              if (dirtyResultIdsRef.current.size > 0) {
                e.preventDefault();
                executeGuardedNavigation(`/batches/${batchId}`);
              }
            }}
            className="inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:justify-center shrink-0 items-center gap-1 rounded-[4px] px-1.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">返回批次</span>
          </Link>

          <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-[var(--border-default)]" />

          <h1 className="min-w-0 max-w-[96px] truncate font-serif text-sm font-semibold text-[var(--ink-primary)] sm:max-w-[260px] sm:text-[15px]">
            {submission.label}
          </h1>

          {isCurrentSubmission && submission.status === 'done' && results.length > 0 && (
            <span data-slot="grade-review-progress" className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-[var(--ink-secondary)] sm:text-xs">
              已核 {results.length - remainingCount - regradingCount}/{results.length}
            </span>
          )}
          <span
            className={cn(
              'shrink-0 whitespace-nowrap rounded-[3px] px-0.5 font-mono-data text-[11px] font-semibold tabular-nums text-[var(--brand)] transition-colors sm:px-1 sm:text-sm',
              totalScoreFlashing && 'hb-score-flash',
            )}
          >
            {formatScore(submission.totalScore)} / {formatScore(submission.maxScore)} 分
          </span>

          {regradingCount > 0 && (
            <span className="shrink-0 whitespace-nowrap text-[11px] font-medium tabular-nums text-[var(--verdict-info)] sm:text-xs">
              {regradingCount} 题重批中
            </span>
          )}
          {remainingCount > 0 ? (
            <span className="shrink-0 whitespace-nowrap font-mono-data text-[11px] font-semibold tabular-nums text-[var(--verdict-review)] sm:text-xs">
              {remainingCount} 题待裁
            </span>
          ) : isVerifiedClear ? (
            <ClearCelebration>
              <span className="hidden items-center gap-1 whitespace-nowrap text-xs font-medium text-[var(--verdict-correct)] sm:inline-flex">
                <CheckCircle2 className="h-3.5 w-3.5" />
                本卷已核清
              </span>
            </ClearCelebration>
          ) : submission.status !== 'done' ? (
            <Badge tone={subMeta.tone} pulse={subMeta.pulse}>
              {subMeta.label}
            </Badge>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1 max-sm:justify-between max-sm:overflow-x-auto max-sm:pb-1 sm:gap-2">
          {isLiveGrading && connection === 'connected' && (
            <Badge tone="info" pulse className="hidden sm:inline-flex">
              <Radio className="h-3 w-3" />
              实时同步
            </Badge>
          )}
          {connection === 'reconnecting' && (
            <div className="inline-flex items-center gap-1">
              <Badge tone="review">
                <Radio className="h-3 w-3" />
                <span className="hidden sm:inline">重连中…</span>
              </Badge>
              <Button
                size="sm"
                variant="ghost"
                disabled={subQuery.isFetching}
                onClick={() => {
                  void subQuery.refetch();
                  void batchQuery.refetch();
                }}
                className="h-7 px-2 text-xs"
              >
                <RotateCw className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">刷新状态</span>
              </Button>
            </div>
          )}

          {(isVerifiedClear || filter === 'needs_review') && nextReviewSub && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                executeGuardedNavigation(`/batches/${batchId}/submissions/${nextReviewSub.id}?filter=review`)
              }
            >
              <span className="hidden sm:inline">下一份待核卷（{nextReviewSub.label}）</span>
              <span className="sm:hidden">下一待核</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          )}

          {siblingSubs.length > 1 && subIdx >= 0 && (
            <div className="flex items-center rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
              <button
                type="button"
                disabled={subIdx <= 0}
                onClick={() => executeGuardedNavigation(buildSiblingSubmissionUrl(siblingSubs[subIdx - 1].id))}
                className="inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center px-1.5 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-35 cursor-pointer"
                aria-label="上一份答卷"
                title="上一份答卷 ([)"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="px-1.5 font-mono-data text-[11px] tabular-nums text-[var(--ink-secondary)]">
                {subIdx + 1}/{siblingSubs.length}
                <span className="hidden sm:inline"> 卷</span>
              </span>
              <button
                type="button"
                disabled={subIdx >= siblingSubs.length - 1}
                onClick={() => executeGuardedNavigation(buildSiblingSubmissionUrl(siblingSubs[subIdx + 1].id))}
                className="inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center px-1.5 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-35 cursor-pointer"
                aria-label="下一份答卷"
                title="下一份答卷 (])"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {batch && submission.status === 'done' && !batch.paperId && results.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              disabled={!isCurrentSubmission}
              onClick={() => {
                if (!isCurrentSubmission) return;
                setPromoteOpen(true);
              }}
              className="hidden md:inline-flex"
            >
              <FileCode2 className="h-3.5 w-3.5" />
              沉淀进题库
            </Button>
          )}

          {submission.status === 'done' && (
            <DropdownMenu
              open={pdfMenuOpen && isCurrentSubmission}
              onOpenChange={(open) => {
                if (!isCurrentSubmission) {
                  setPdfMenuOpen(false);
                  return;
                }
                setPdfMenuOpen(open);
              }}
            >
              <DropdownMenuTrigger asChild>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!isCurrentSubmission}
                  aria-label="导出批注 PDF"
                  className="max-sm:min-h-[40px] max-sm:min-w-[40px]"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">导出批注 PDF</span>
                  <ChevronDown className="h-3 w-3 opacity-70" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[240px]">
                <DropdownMenuLabel>简洁版红笔批注</DropdownMenuLabel>
                <DropdownMenuItem onSelect={() => triggerGuardedPdf('preview', 'compact')}>
                  <Eye className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  预览红笔批注 PDF（简洁版）
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <a
                    href={api.submissionPdfUrl(submission.id, 'compact')}
                    onClick={(e) => {
                      e.preventDefault();
                      triggerGuardedPdf('download', 'compact');
                    }}
                  >
                    <Download className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                    下载红笔批注 PDF（简洁版）
                  </a>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>讲评版（附扣分理由与错因）</DropdownMenuLabel>
                <DropdownMenuItem onSelect={() => triggerGuardedPdf('preview', 'detailed')}>
                  <Eye className="h-3.5 w-3.5 text-[var(--brand)]" />
                  预览讲评批注 PDF（附扣分理由）
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <a
                    href={api.submissionPdfUrl(submission.id, 'detailed')}
                    onClick={(e) => {
                      e.preventDefault();
                      triggerGuardedPdf('download', 'detailed');
                    }}
                  >
                    <Download className="h-3.5 w-3.5 text-[var(--brand)]" />
                    下载讲评批注 PDF（附扣分理由）
                  </a>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          <IconButton
            aria-label="快捷键速查"
            tooltip="阅卷快捷键速查"
            shortcut="?"
            onClick={() => setShortcutsHelpOpen(true)}
            className="border border-[var(--border-default)] max-sm:min-h-[40px] max-sm:min-w-[40px]"
          >
            <Keyboard className="h-3.5 w-3.5" />
          </IconButton>
        </div>
      </header>

      {batchQuery.isPending && (
        <p
          role="status"
          data-slot="batch-sync-pending"
          className="shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-4 py-1.5 text-xs text-[var(--ink-muted)] sm:px-5"
        >
          正在同步批次信息…
        </p>
      )}
      {batchQuery.error && (
        <div className="shrink-0 border-b border-[var(--border-default)] px-3 py-2 sm:px-5">
          <ListSyncError query={batchQuery} label="批次信息" slot="batch-sync-error" />
        </div>
      )}

      {isCurrentSubmission && (
        <SubmissionDuplicatePageNotice
          batchId={submission.batchId}
          currentSubmissionId={submission.id}
          duplicatePages={batch?.duplicatePages}
        />
      )}

      {batch && submission.answerSheetWarning && !batch.paperId && (
        <div
          role="alert"
          data-slot="answer-sheet-warning-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--verdict-review-border)] bg-[var(--bg-subtle)] px-5 py-2.5 text-xs"
        >
          <div className="flex min-w-0 items-center gap-2 text-[var(--ink-primary)]">
            <AlertCircle className="h-4 w-4 shrink-0 text-[var(--verdict-review)]" />
            <span className="font-semibold text-[var(--verdict-review)]">检测到纯答题卡：</span>
            <span className="text-[var(--ink-primary)]">{submission.answerSheetWarning}</span>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={!isCurrentSubmission}
            onClick={() => {
              if (!isCurrentSubmission) return;
              setLinkPaperId('');
              setLinkPaperFormError(undefined);
              setLinkPaperOpen(true);
            }}
          >
            <Link2 className="h-3.5 w-3.5" />
            关联题库试卷
          </Button>
        </div>
      )}

      {/* 窄屏（<1024px）原卷与边批栏切换条，确保 390px 手机端零水平挤压溢出 */}
      {!(isLiveGrading && results.length === 0 && submission.pageCount === 0) && (
        <div
          data-slot="grade-narrow-switcher"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2 lg:hidden"
        >
          <SegmentedControl<GradeNarrowPane>
            aria-label="窄屏原卷与边批切换"
            size="xs"
            value={narrowPane}
            onValueChange={setNarrowPane}
            className="max-sm:min-h-[40px] max-sm:[&_button]:min-h-[36px]"
            options={[
              { value: 'cards', label: `逐题边批（${results.length}）` },
              { value: 'viewer', label: isCurrentSubmission ? `原卷影像（P${safePage}/${Math.max(1, submission.pageCount)}）` : '原卷影像（加载中）' },
            ]}
          />
          {isVerifiedClear && (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--verdict-correct)]">
              <CheckCircle2 className="h-3 w-3" />
              已核清
            </span>
          )}
        </div>
      )}

      {/* 主舞台：批改中且尚无已渲染页图时居中展示 4 阶段进度台；其余保持左原卷 + 右校样边批栏 */}
      {isLiveGrading && results.length === 0 && submission.pageCount === 0 ? (
        <div
          data-slot="submission-grading-centered"
          className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto bg-[var(--bg-canvas)] p-6 sm:p-8"
        >
          <TaskProgressPanel
            mode="grade"
            status={submission.status}
            progressText={submission.progressText}
            pageCount={0}
            startedAt={resolveTaskStartedAt(submission.createdAt, submission.updatedAt)}
            backLabel="返回批次详情，后台继续批改"
            onBack={() => navigate(`/batches/${batchId}`)}
          />
        </div>
      ) : (
      <Group
        data-slot="grade-split-group"
        orientation="horizontal"
        defaultLayout={splitLayout.defaultLayout}
        onLayoutChanged={splitLayout.onLayoutChanged}
        className={cn(
          'min-h-0 flex-1 overflow-hidden',
          narrowPane === 'viewer'
            ? 'max-lg:[&>#cards]:!hidden max-lg:[&>#viewer]:!flex'
            : 'max-lg:[&>#viewer]:!hidden max-lg:[&>#cards]:!flex',
        )}
      >
        <Panel id="viewer" defaultSize="56%" minSize="30%" className="min-w-0">
          <div className="h-full w-full">
            <PageViewer
              documentPending={!isCurrentSubmission}
              documentKey={submission.id}
              imageUrl={imageUrl}
              page={safePage}
              totalPages={Math.max(1, submission.pageCount)}
              onPageChange={handleViewerPageChange}
              pageAnchors={pageAnchors}
              answerRegions={pageAnswerRegions}
              onSelectAnchor={handleSelectAnchor}
              onSelectRegion={handleSelectAnchor}
              focusAnchorSeq={focusAnchorSeq}
              preloadUrls={preloadUrls}
            />
          </div>
        </Panel>

        <Separator className="hb-resize-handle hidden lg:block" aria-label="拖拽调节左右分栏宽度" />

        <Panel
          id="cards"
          style={{ overflow: 'hidden' }}
          defaultSize="44%"
          minSize="28%"
          className="flex min-w-0 flex-col border-l border-[var(--border-default)] bg-[var(--bg-surface)] lg:min-w-[340px]"
        >
          {/* 边批栏顶条：题目筛选 + 紧凑开关 + 补漏题 */}
          {!(isLiveGrading && results.length === 0) && (
          <div className="shrink-0 space-y-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SegmentedControl
                aria-label="题目筛选"
                size="xs"
                value={filter}
                onValueChange={(next) => handleGuardedFilterChange(next)}
                className="max-sm:min-h-[40px] max-sm:[&_button]:min-h-[36px]"
                options={[
                  { value: 'all', label: `全部（${results.length}）` },
                  {
                    value: 'needs_review',
                    label: `存疑（${remainingCount}）`,
                  },
                  {
                    value: 'wrong',
                    label: `失分（${results.filter((r) => ['wrong', 'partial', 'blank'].includes(r.verdict)).length}）`,
                  },
                ]}
              />
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  aria-pressed={compactConfirmed ?? false}
                  title={
                    compactConfirmed
                      ? '关闭紧凑已核题，恢复全部题目完整展开'
                      : '将非当前且已定分无异议的题目折叠为单行，聚焦存疑与分歧题'
                  }
                  onClick={() => setCompactConfirmed((v) => !v)}
                  className={cn(
                    'inline-flex h-7 max-sm:min-h-[40px] shrink-0 items-center gap-1 rounded-[4px] border px-2 text-[11px] font-medium whitespace-nowrap transition-colors cursor-pointer',
                    compactConfirmed
                      ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand)]'
                      : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  <Rows3 className="h-3.5 w-3.5" />
                  <span>紧凑已核题</span>
                </button>
                {submission.status === 'done' && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!isCurrentSubmission}
                    className="shrink-0 max-sm:min-h-[40px]"
                    onClick={() => {
                      if (!isCurrentSubmission) return;
                      setAddPage(String(safePage));
                      setAddFieldErrors({});
                      setAddFormError(undefined);
                      setAddOpen(true);
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    补漏题
                  </Button>
                )}
              </div>
            </div>
            <div
              data-slot="grade-filter-meta-row"
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 text-[11px] leading-snug text-[var(--ink-muted)]"
            >
              <label className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[var(--ink-secondary)] cursor-pointer select-none">
                <Switch
                  className="rounded-[4px] [&>span]:rounded-[3px]"
                  checked={autoAdvanceOnReview}
                  onCheckedChange={setAutoAdvanceOnReview}
                />
                <span>改判后自动跳下一道存疑题</span>
              </label>
              <span
                data-slot="grade-shortcut-hint"
                className="hidden xl:inline font-mono-data text-[10.5px] whitespace-nowrap text-[var(--ink-muted)]"
              >
                J/K 切题 · R 过程分 · C/W 改分 · ⌘Z 撤销
              </span>
            </div>
            {isCurrentSubmission && selectedResult && sameQuestionEntries.length > 1 && (
              <SameQuestionNav
                questionNo={selectedResult.questionNo}
                entries={sameQuestionEntries}
                currentSubmissionId={submission.id}
                scope={sameQuestionScope}
                onScopeChange={setSameQuestionScope}
                onStartSpeedGrading={() => {
                  if (dirtyResultIdsRef.current.size || queryClient.isMutating({ mutationKey: ['grade-result'] })) {
                    push('请先保存当前改动，等待保存完成后再快判', 'info');
                    return;
                  }
                  setSpeedSession({ batchId: submission.batchId, questionNo: selectedResult.questionNo, entries: sameQuestionEntries });
                }}
                onJump={(entry) => jumpToSameQuestion(entry, false)}
              />
            )}
          </div>
          )}

          <div
            ref={cardsScrollRef}
            data-slot="grade-cards-scroll"
            className={cn(
              'min-h-0 flex-1 overflow-y-auto overscroll-contain bg-[var(--bg-surface)]',
              isLiveGrading && results.length === 0
                ? 'flex items-center justify-center p-5'
                : submission.status === 'failed' || filteredResults.length === 0
                  ? 'p-5'
                  : 'divide-y divide-[var(--border-default)]',
            )}
          >
            {/* 状态 2：LIVE_GRADING 实时直播进度态 */}
            {!isCurrentSubmission ? (
              <div role="status" className="space-y-4 text-xs text-[var(--ink-muted)]">
                正在加载逐题结果…
                <Skeleton className="h-28 w-full" />
                <Skeleton className="h-28 w-full" />
              </div>
            ) : isLiveGrading ? (
              <TaskProgressPanel
                mode="grade"
                status={submission.status}
                progressText={submission.progressText}
                pageCount={submission.pageCount}
                startedAt={resolveTaskStartedAt(submission.createdAt, submission.updatedAt)}
                backLabel="返回批次详情，后台继续批改"
                onBack={() => navigate(`/batches/${batchId}`)}
              />
            ) : submission.status === 'failed' ? (
              /* 状态 2b：FAILED 明确归因、脱敏详情、一键复制与一键重试 */
              <ErrorDiagnosticPanel
                error={submission.error}
                submissionLabel={submission.label}
                variant="card"
                defaultExpanded
                actions={
                  <Button
                    size="sm"
                    variant="brand"
                    disabled={!isCurrentSubmission}
                    loading={rerunSubMutation.isPending}
                    onClick={() => {
                      if (!isCurrentSubmission) return;
                      rerunSubMutation.mutate({ targetSubmissionId: submission.id });
                    }}
                  >
                    <RotateCw className="h-3.5 w-3.5" />
                    一键重新批改本卷
                  </Button>
                }
              />
            ) : filteredResults.length === 0 ? (
              filter === 'needs_review' && results.length > 0 && regradingCount === 0 ? (
                <div
                  data-slot="cross-submission-review-clear"
                  className="mx-auto max-w-sm space-y-4 py-12 text-center"
                >
                  <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-[6px] bg-[var(--bg-subtle)] text-[var(--verdict-correct)]">
                    <CheckCircle2 className="h-5 w-5" />
                  </div>
                  <div className="space-y-1">
                    <h2 className="font-serif text-base font-semibold text-[var(--ink-primary)]">
                      {!batch || nextReviewSub
                        ? '本卷存疑已全部核清'
                        : unfinishedSiblingCount > 0
                          ? `当前已批答卷存疑已核清（仍有 ${unfinishedSiblingCount} 份答卷未完成批改）`
                          : '全班所有存疑题目已全部核清'}
                    </h2>
                    <p className="text-xs text-[var(--ink-muted)]">
                      当前卷面得分{' '}
                      <span className="font-mono-data font-semibold text-[var(--ink-primary)]">
                        {formatScore(submission.totalScore)} / {formatScore(submission.maxScore)}
                      </span>{' '}
                      分
                    </p>
                  </div>
                  <div className="flex flex-col items-center justify-center gap-2 pt-1 sm:flex-row">
                    {nextReviewSub ? (
                      <Button
                        variant="brand"
                        onClick={() =>
                          navigate(
                            `/batches/${batchId}/submissions/${nextReviewSub.id}?filter=review`,
                            { flushSync: true },
                          )
                        }
                      >
                        继续裁定：{nextReviewSub.label}（{nextReviewSub.needsReviewCount} 题）
                        <ArrowRight className="h-3.5 w-3.5" />
                      </Button>
                    ) : (
                      <Button variant="primary" onClick={() => navigate(`/batches/${batchId}`)}>
                        返回批次诊断台
                        <ArrowRight className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    <Button variant="secondary" onClick={() => setFilter('all')}>
                      查看本卷全部题目
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="py-12 text-center text-xs text-[var(--ink-muted)]">
                  {results.length === 0
                    ? '本卷未识别出题目结果，可点击上方「+ 补漏题」手动添加或重新批改。'
                    : '当前筛选条件下没有题目'}
                </div>
              )
            ) : (
              <>
                {filteredResults.map((item) => {
                  // 始终基于完整有序题单判断紧邻下一题（仅当紧邻题存在且在当前视图可见时允许合并，严禁隔题合并）
                  const fullIdx = results.findIndex((r) => r.id === item.id);
                  const adjacentNext = fullIdx >= 0 ? (results[fullIdx + 1] ?? null) : null;
                  const canMergeNext =
                    adjacentNext && (filter === 'all' || filteredResults.some((r) => r.id === adjacentNext.id))
                      ? adjacentNext
                      : null;
                  const isSelected = item.id === selectedResultId;
                  const isRegradingPending = Boolean(pendingRegradeIds[item.id]);
                  const shouldCompact =
                    (compactConfirmed ?? (item.teacherOverridden || item.recheck?.status === 'adopted_primary' ||
                      item.recheck?.status === 'adopted_recheck')) &&
                    !isSelected &&
                    item.status === 'ok' &&
                    !isRegradingPending &&
                    item.score !== null &&
                    item.verdict !== 'review' &&
                    item.recheck?.status !== 'pending' &&
                    !extractResultPositionWarning(item);
                  const aiCallScope: 'whole_paper' | 'single_regrade' = (() => {
                    if (!item.aiMeta) return 'whole_paper';
                    if (item.regradeOptions?.requestId) return 'single_regrade';
                    const k = item.aiMeta.callId
                      ? `id:${item.aiMeta.callId}`
                      : `legacy:${item.aiMeta.model}:${item.aiMeta.durationMs}:${item.aiMeta.inputTokens}:${item.aiMeta.outputTokens}`;
                    const sharedCount = aiCallKeyCounts.get(k) ?? 1;
                    if (sharedCount > 1) return 'whole_paper';
                    if (results.length > 1 && item.aiMeta.callId) return 'single_regrade';
                    return 'whole_paper';
                  })();
                  return (
                  <AnimatedLayoutItem
                    key={`${submission.id}:${item.id}`}
                    initial={false}
                    transition={{ duration: prefersReducedMotion ? 0 : 0.15, ease: EASE_EDITORIAL }}
                    ref={(node) => {
                      if (node) cardRefs.current.set(item.id, node);
                      else cardRefs.current.delete(item.id);
                    }}
                  >
                    <QuestionResultCard
                      batchId={batchId}
                      item={item}
                      nextItem={canMergeNext}
                      selected={isSelected}
                      compact={Boolean(shouldCompact)}
                      actionHost={isSelected && isCurrentSubmission && submission.status === 'done' ? actionHost : null}
                      advance={isSelected && autoAdvanceOnReview && filteredResults.some((r) => r.id !== item.id && requiresReview(r))}
                      currentPage={safePage}
                      aiCallScope={aiCallScope}
                      regradingPending={isRegradingPending}
                      undoPendingExternal={undoPendingResultId === item.id}
                      savePending={savingIds.includes(item.id)}
                      submissionDone={submission.status === 'done' && isCurrentSubmission}
                      submissionPageCount={submission.pageCount}
                      activeRegionIndex={isSelected ? (activeRegion?.regionIndex ?? null) : null}
                      deletingRegionIndex={deletingRegionByResult[item.id] ?? null}
                      onRequestRecropSlice={(target) => openRecropSlice(target)}
                      onRequestRecropReplaceAll={(target) => openRecropSlice(target, 'replace_all')}
                      onSelectRegion={(target, regionIdx, targetPage) => {
                        selectionOriginRef.current = 'mouse';
                        selectResult(target.id, targetPage, regionIdx);
                        setSelectionScrollSeq((n) => n + 1);
                        setFocusAnchorSeq((n) => n + 1);
                      }}
                      onDeleteRegion={(target, regionIdx) => {
                        void handleDeleteAnswerRegion(target, regionIdx);
                      }}
                      onDirtyChange={handleResultDirtyChange}
                      onSelect={() => {
                        selectionOriginRef.current = 'mouse';
                        selectResult(item.id);
                        setSelectionScrollSeq((n) => n + 1);
                        setFocusAnchorSeq((n) => n + 1);
                      }}
                      onJumpPage={(targetPage) => {
                        selectionOriginRef.current = 'mouse';
                        selectResult(item.id, targetPage);
                        setNarrowPane('viewer');
                        setSelectionScrollSeq((n) => n + 1);
                        setFocusAnchorSeq((n) => n + 1);
                      }}
                      onAfterReview={advanceToNextReview}
                      onRegisterRestorer={registerCardRestorer}
                      onBeginSave={beginSave}
                      onGradeSaved={gradeSaved}
                      onQuickRegrade={(target) => {
                        if (!isCurrentSubmission) return;
                        regradeMutation.mutate({
                          targetSubmissionId: submission.id,
                          resultId: target.id,
                        });
                      }}
                      onOpenCustomRegrade={batch ? (target) => {
                        setRegradeInstructions('');
                        setRegradeTemplateId('');
                        setRegradeFormError(undefined);
                        setRegradeTarget({
                          resultId: target.id,
                          questionNo: target.questionNo,
                          submissionLabel: submission.label,
                        });
                      } : undefined}
                      onOpenCalibrate={batch ? (target) => {
                        setCalibrateItem(target);
                        setCalibrateInstructions('');
                        setCalibrateIncludeOverridden(false);
                        setCalibrateFormError(undefined);
                      } : undefined}
                      onRequestSplit={(target) => {
                        setSplitTarget(target);
                        setSplitParts(defaultSplitParts(target));
                        setSplitAutoRegrade(true);
                        setSplitFieldErrors({});
                        setSplitFormError(undefined);
                      }}
                      onRequestMergeWithNext={(first, second) => {
                        setMergeFieldErrors({});
                        setMergeFormError(undefined);
                        setMergeTarget({
                          first,
                          second,
                          questionNo: first.questionNo,
                          maxScore: String(Number((first.maxScore + second.maxScore).toFixed(2))),
                        });
                      }}
                      onRequestDelete={(target) => {
                        setDeleteError(undefined);
                        setDeleteTarget(target);
                      }}
                    />
                  </AnimatedLayoutItem>
                  );
                })}
              </>
            )}
          </div>
          <div ref={setActionHost} data-slot="grade-confirm-anchor" className="shrink-0 empty:hidden" />
        </Panel>
      </Group>
      )}

      {/* 单题带补充口径 / 换模板重批弹窗 */}
      <ModalDialog
        open={Boolean(regradeTarget)}
        preventClose={regradeMutation.isPending || regradeLock.locked}
        onClose={() => {
          if (regradeMutation.isPending || regradeLock.locked) return;
          setRegradeTarget(null);
          setRegradeInstructions('');
          setRegradeTemplateId('');
          setRegradeFormError(undefined);
        }}
        title={`带补充口径 / 换模板重批「${regradeTarget?.submissionLabel ?? ''}」${formatQuestionHeading(regradeTarget?.questionNo)}`}
        description="单题重批默认以高清原卷识别并仅锁定这一题（不锁整卷），其余题目仍可正常改分。"
        widthClass="max-w-lg"
        footer={
          <DialogActionBar error={regradeFormError}>
            <Button
              variant="secondary"
              disabled={regradeMutation.isPending || regradeLock.locked}
              onClick={() => {
                setRegradeTarget(null);
                setRegradeInstructions('');
                setRegradeTemplateId('');
                setRegradeFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="regrade-result-form"
              variant="brand"
              loading={regradeMutation.isPending || regradeLock.locked}
            >
              确认重批此题
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="regrade-result-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!regradeTarget || regradeLock.lockedRef.current) return;
            setRegradeFormError(undefined);
            const trimmed = regradeInstructions.trim();
            const isSystemDefault = regradeTemplateId === REGRADE_SYSTEM_DEFAULT_VALUE;
            const hasTemplateOverride = isSystemDefault || Boolean(regradeTemplateId);
            const hasOverride = Boolean(trimmed || hasTemplateOverride);
            regradeLock.trigger(() => {
              regradeMutation.mutate({
                targetSubmissionId: submission.id,
                resultId: regradeTarget.resultId,
                fromModal: true,
                input: hasOverride
                  ? {
                      ...(trimmed ? { instructions: trimmed } : {}),
                      ...(isSystemDefault
                        ? { promptTemplateId: null }
                        : regradeTemplateId
                          ? { promptTemplateId: regradeTemplateId }
                          : {}),
                    }
                  : undefined,
              });
            });
          }}
          className="space-y-3"
        >
          <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
            将以 <strong>高清原卷</strong> 重新审阅{' '}
            <strong>{regradeTarget?.submissionLabel}</strong> 的
            <strong>{formatQuestionHeading(regradeTarget?.questionNo)}</strong>并覆盖该题当前得分与评语（当前本批口径：
            <strong>{batchTemplateName}</strong>）。
          </p>

          <div className="space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3">
            <Field
              label="本次单题临时补充口径（可选）"
              hint="仅对本次单题重批生效，不会修改批次设置。"
            >
              <Textarea
                rows={3}
                value={regradeInstructions}
                onChange={(e) => setRegradeInstructions(e.target.value)}
                placeholder="例如：本题重点核查第二步移项符号，若符号有误扣 2 分"
                className="bg-[var(--bg-surface)] sm:text-xs max-sm:text-[16px]"
                autoFocus
              />
            </Field>
            <Field label="临时切换批改口径模板（可选）">
              <Select
                aria-label="单题重批口径模板"
                value={regradeTemplateId}
                options={regradeTemplateOptions}
                onValueChange={setRegradeTemplateId}
              />
              {gradeTemplatesQuery.isError && (
                <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[var(--verdict-wrong)]">
                  <span>自定义模板列表加载失败</span>
                  <Button size="sm" variant="ghost" onClick={() => void gradeTemplatesQuery.refetch()}>
                    重试
                  </Button>
                </div>
              )}
            </Field>
          </div>
        </form>
      </ModalDialog>

      {/* 原地拆题弹窗 */}
      <ModalDialog
        open={Boolean(splitTarget)}
        preventClose={splitMutation.isPending || splitLock.locked}
        onClose={() => {
          if (splitMutation.isPending || splitLock.locked) return;
          setSplitTarget(null);
          setSplitFieldErrors({});
          setSplitFormError(undefined);
        }}
        title={`原地拆题 · ${formatQuestionHeading(splitTarget?.questionNo)}`}
        description="把合并的大题拆成多个小问（如 19 → 19(1), 19(2)），可选择拆完立即对各小问触发 AI 定向重批。"
        maxWidth="max-w-xl"
        footer={
          <DialogActionBar error={splitFormError}>
            <Button
              variant="secondary"
              disabled={splitMutation.isPending || splitLock.locked}
              onClick={() => {
                setSplitTarget(null);
                setSplitFieldErrors({});
                setSplitFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="split-result-form"
              variant="brand"
              loading={splitMutation.isPending || splitLock.locked}
            >
              确认拆分（{splitParts.length} 题）
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="split-result-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!splitTarget || splitLock.lockedRef.current) return;
            const errors: Record<string, string> = {};
            let firstInvalidId: string | null = null;
            const recordErr = (key: string, elId: string, msg: string) => {
              if (!errors[key]) errors[key] = msg;
              if (!firstInvalidId) firstInvalidId = elId;
            };
            const parts: Array<{ questionNo: string; maxScore: number; score?: number; comment?: string }> = [];
            splitParts.forEach((p, idx) => {
              const qNo = p.questionNo.trim();
              const maxScore = Number(p.maxScore);
              const scoreNum = p.score.trim() && !splitAutoRegrade ? Number(p.score) : undefined;
              if (!qNo) recordErr(`${idx}:no`, `split-part-${idx}-no`, '请填写小问题号');
              if (!Number.isFinite(maxScore) || maxScore <= 0) {
                recordErr(`${idx}:maxScore`, `split-part-${idx}-max`, '满分须大于 0');
              }
              if (
                scoreNum !== undefined &&
                (!Number.isFinite(scoreNum) || scoreNum < 0 || (Number.isFinite(maxScore) && maxScore > 0 && scoreNum > maxScore))
              ) {
                recordErr(`${idx}:score`, `split-part-${idx}-score`, `得分须在 0 到 ${maxScore} 之间`);
              }
              parts.push({
                questionNo: qNo,
                maxScore,
                ...(scoreNum !== undefined ? { score: scoreNum } : {}),
                ...(p.comment.trim() ? { comment: p.comment.trim() } : {}),
              });
            });
            setSplitFieldErrors(errors);
            setSplitFormError(undefined);
            if (firstInvalidId) {
              const targetId = firstInvalidId;
              window.setTimeout(() => document.getElementById(targetId)?.focus(), 0);
              return;
            }
            splitLock.trigger(() => {
              splitMutation.mutate({
                targetSubmissionId: submission.id,
                targetId: splitTarget.id,
                parts,
                autoRegrade: splitAutoRegrade,
              });
            });
          }}
          className="space-y-3"
        >
          {splitTarget && (
            <div className="flex items-center justify-between rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-1.5 text-xs">
              <span className="text-[var(--ink-secondary)]">小问满分合计核对</span>
              <span
                className={`font-mono-data font-semibold ${
                  Math.abs(
                    splitParts.reduce((sum, p) => sum + (Number(p.maxScore) || 0), 0) - splitTarget.maxScore,
                  ) < 0.001
                    ? 'text-[var(--verdict-correct)]'
                    : 'text-[var(--verdict-review)]'
                }`}
              >
                {formatScore(splitParts.reduce((sum, p) => sum + (Number(p.maxScore) || 0), 0))} / 原题{' '}
                {formatScore(splitTarget.maxScore)} 分
              </span>
            </div>
          )}
          {splitParts.map((part, idx) => (
            <div
              key={idx}
              className="grid grid-cols-12 items-start gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 p-2.5"
            >
              <div className="col-span-4">
                <Field
                  id={`split-part-${idx}-no`}
                  label={`小问 ${idx + 1} 题号`}
                  required
                  error={splitFieldErrors[`${idx}:no`]}
                >
                  <Input
                    value={part.questionNo}
                    onChange={(e) => {
                      setSplitParts((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, questionNo: e.target.value } : x)),
                      );
                      setSplitFieldErrors((prev) => {
                        if (!prev[`${idx}:no`]) return prev;
                        const next = { ...prev };
                        delete next[`${idx}:no`];
                        return next;
                      });
                    }}
                  />
                </Field>
              </div>
              <div className="col-span-3">
                <Field
                  id={`split-part-${idx}-max`}
                  label="满分"
                  required
                  error={splitFieldErrors[`${idx}:maxScore`]}
                >
                  <Input
                    type="number"
                    min="0.5"
                    step="0.5"
                    value={part.maxScore}
                    onChange={(e) => {
                      setSplitParts((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, maxScore: e.target.value } : x)),
                      );
                      setSplitFieldErrors((prev) => {
                        if (!prev[`${idx}:maxScore`]) return prev;
                        const next = { ...prev };
                        delete next[`${idx}:maxScore`];
                        return next;
                      });
                    }}
                  />
                </Field>
              </div>
              <div className="col-span-4">
                <Field
                  id={`split-part-${idx}-score`}
                  label={splitAutoRegrade ? '初始得分（由 AI 判）' : '当前得分（可留空）'}
                  error={splitFieldErrors[`${idx}:score`]}
                >
                  <Input
                    type="number"
                    min="0"
                    step="0.5"
                    disabled={splitAutoRegrade}
                    value={part.score}
                    onChange={(e) => {
                      setSplitParts((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, score: e.target.value } : x)),
                      );
                      setSplitFieldErrors((prev) => {
                        if (!prev[`${idx}:score`]) return prev;
                        const next = { ...prev };
                        delete next[`${idx}:score`];
                        return next;
                      });
                    }}
                    placeholder={splitAutoRegrade ? '自动批改' : '留空标存疑'}
                  />
                </Field>
              </div>
              <div className="col-span-1 flex justify-end pt-6">
                {splitParts.length > 2 && (
                  <button
                    type="button"
                    onClick={() => {
                      setSplitParts((prev) => prev.filter((_, i) => i !== idx));
                      setSplitFieldErrors({});
                    }}
                    className="rounded p-1 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
                    aria-label="移除该小问"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
            </div>
          ))}
          <div className="flex items-center justify-between pt-1">
            <Button
              size="sm"
              variant="secondary"
              disabled={splitParts.length >= 10}
              onClick={() => {
                const base = (splitTarget?.questionNo ?? '').replace(/[（(]\d+[)）]$/, '');
                setSplitParts((prev) => [
                  ...prev,
                  { questionNo: `${base}(${prev.length + 1})`, maxScore: '2', score: '', comment: '' },
                ]);
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              再加 1 道小问
            </Button>

            <label className="inline-flex items-center gap-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
              <Checkbox
                checked={splitAutoRegrade}
                onCheckedChange={(v) => setSplitAutoRegrade(Boolean(v))}
              />
              <span>拆完后立即对各小问启动 AI 定向重批</span>
            </label>
          </div>
        </form>
      </ModalDialog>

      {/* 原地合并相邻题弹窗 */}
      <ModalDialog
        open={Boolean(mergeTarget)}
        preventClose={mergeMutation.isPending || mergeLock.locked}
        onClose={() => {
          if (mergeMutation.isPending || mergeLock.locked) return;
          setMergeTarget(null);
          setMergeFieldErrors({});
          setMergeFormError(undefined);
        }}
        title="合并两道误拆题"
        description="将两道被 AI 误拆开的题目合并为一道完整题目，得分、满分、作答与评语自动合并。"
        footer={
          <DialogActionBar error={mergeFormError}>
            <Button
              variant="secondary"
              disabled={mergeMutation.isPending || mergeLock.locked}
              onClick={() => {
                setMergeTarget(null);
                setMergeFieldErrors({});
                setMergeFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="merge-result-form"
              variant="brand"
              loading={mergeMutation.isPending || mergeLock.locked}
            >
              确认合并
            </Button>
          </DialogActionBar>
        }
      >
        {mergeTarget && (
          <form
            id="merge-result-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!mergeTarget || !submission || mergeLock.lockedRef.current) return;
              const errors: { questionNo?: string; maxScore?: string } = {};
              const qNo = mergeTarget.questionNo.trim();
              const maxScore = Number(mergeTarget.maxScore);
              if (!qNo) errors.questionNo = '请填写合并后题号';
              if (!Number.isFinite(maxScore) || maxScore <= 0) errors.maxScore = '合并后满分须大于 0';
              setMergeFieldErrors(errors);
              setMergeFormError(undefined);
              const firstInvalid = errors.questionNo
                ? 'merge-result-no'
                : errors.maxScore
                  ? 'merge-result-max'
                  : null;
              if (firstInvalid) {
                window.setTimeout(() => document.getElementById(firstInvalid)?.focus(), 0);
                return;
              }
              mergeLock.trigger(() => {
                mergeMutation.mutate({
                  targetSubmissionId: submission.id,
                  resultIds: [mergeTarget.first.id, mergeTarget.second.id],
                  questionNo: qNo,
                  maxScore,
                });
              });
            }}
            className="space-y-3"
          >
            <p className="text-xs text-[var(--ink-secondary)]">
              即将合并 <strong>{formatQuestionHeading(mergeTarget.first.questionNo)}</strong> 与{' '}
              <strong>{formatQuestionHeading(mergeTarget.second.questionNo)}</strong>：
            </p>
            <div className="grid grid-cols-2 gap-3">
              <Field id="merge-result-no" label="合并后题号" required error={mergeFieldErrors.questionNo}>
                <Input
                  value={mergeTarget.questionNo}
                  onChange={(e) => {
                    setMergeTarget((prev) => (prev ? { ...prev, questionNo: e.target.value } : null));
                    if (mergeFieldErrors.questionNo) {
                      setMergeFieldErrors((prev) => ({ ...prev, questionNo: undefined }));
                    }
                  }}
                />
              </Field>
              <Field id="merge-result-max" label="合并后满分" required error={mergeFieldErrors.maxScore}>
                <Input
                  type="number"
                  min="0.5"
                  step="0.5"
                  value={mergeTarget.maxScore}
                  onChange={(e) => {
                    setMergeTarget((prev) => (prev ? { ...prev, maxScore: e.target.value } : null));
                    if (mergeFieldErrors.maxScore) {
                      setMergeFieldErrors((prev) => ({ ...prev, maxScore: undefined }));
                    }
                  }}
                />
              </Field>
            </div>
          </form>
        )}
      </ModalDialog>

      {/* 原地补录漏题弹窗 */}
      <ModalDialog
        open={addOpen}
        preventClose={addResultMutation.isPending || addLock.locked}
        onClose={() => {
          if (addResultMutation.isPending || addLock.locked) return;
          setAddOpen(false);
          setAddFieldErrors({});
          setAddFormError(undefined);
        }}
        title="原地补录漏题"
        description="AI 漏看某道题时无需整卷重跑，原地补录题号与所在页码即可单题补批或人工给分。"
        footer={
          <DialogActionBar error={addFormError}>
            <Button
              variant="secondary"
              disabled={addResultMutation.isPending || addLock.locked}
              onClick={() => {
                setAddOpen(false);
                setAddFieldErrors({});
                setAddFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="add-result-form"
              variant="brand"
              loading={addResultMutation.isPending || addLock.locked}
            >
              {addAutoRegrade ? '补录并启动 AI 批改' : '补录题目'}
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="add-result-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!submission || addLock.lockedRef.current) return;
            const errors: { questionNo?: string; maxScore?: string; page?: string } = {};
            const qNo = addNo.trim();
            const maxScore = Number(addMaxScore);
            const pg = Number(addPage);
            const maxPages = Math.max(1, submission.pageCount);
            if (!qNo) errors.questionNo = '请填写题号';
            if (!Number.isFinite(maxScore) || maxScore <= 0) errors.maxScore = '满分须大于 0';
            if (!Number.isInteger(pg) || pg < 1 || pg > maxPages) {
              errors.page = `页码须为 1–${maxPages} 的整数`;
            }
            setAddFieldErrors(errors);
            setAddFormError(undefined);
            const firstInvalid = errors.questionNo
              ? 'add-result-no'
              : errors.maxScore
                ? 'add-result-max'
                : errors.page
                  ? 'add-result-page'
                  : null;
            if (firstInvalid) {
              window.setTimeout(() => document.getElementById(firstInvalid)?.focus(), 0);
              return;
            }
            addLock.trigger(() => {
              addResultMutation.mutate({
                targetSubmissionId: submission.id,
                questionNo: qNo,
                page: pg,
                maxScore,
                autoRegrade: addAutoRegrade,
              });
            });
          }}
          className="space-y-3"
        >
          <div className="grid grid-cols-3 gap-3">
            <Field id="add-result-no" label="题号" required error={addFieldErrors.questionNo}>
              <Input
                value={addNo}
                onChange={(e) => {
                  setAddNo(e.target.value);
                  if (addFieldErrors.questionNo) setAddFieldErrors((p) => ({ ...p, questionNo: undefined }));
                }}
                placeholder="如 21 或 19(2)"
                autoFocus
              />
            </Field>
            <Field id="add-result-max" label="满分" required error={addFieldErrors.maxScore}>
              <Input
                type="number"
                min="0.5"
                step="0.5"
                value={addMaxScore}
                onChange={(e) => {
                  setAddMaxScore(e.target.value);
                  if (addFieldErrors.maxScore) setAddFieldErrors((p) => ({ ...p, maxScore: undefined }));
                }}
              />
            </Field>
            <Field id="add-result-page" label="所在页码" required error={addFieldErrors.page}>
              <Input
                type="number"
                min="1"
                max={Math.max(1, submission.pageCount)}
                value={addPage}
                onChange={(e) => {
                  setAddPage(e.target.value);
                  if (addFieldErrors.page) setAddFieldErrors((p) => ({ ...p, page: undefined }));
                }}
              />
            </Field>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox checked={addAutoRegrade} onCheckedChange={(v) => setAddAutoRegrade(Boolean(v))} />
            <span>补录后立即触发单题 AI 定向批改（不锁整卷）</span>
          </label>
        </form>
      </ModalDialog>

      {/* PR #3C：以此题人工判例校准全班同题 */}
      <ModalDialog
        open={Boolean(calibrateItem)}
        preventClose={calibrateQuestionMutation.isPending || calibrateLock.locked}
        onOpenChange={(v) => {
          if (!v && (calibrateQuestionMutation.isPending || calibrateLock.locked)) return;
          if (!v) {
            setCalibrateItem(null);
            setCalibrateFormError(undefined);
          }
        }}
        title={`以${formatQuestionHeading(calibrateItem?.questionNo)}判例校准全班`}
        description={
          calibrateIncludeOverridden
            ? '将以你刚刚确认的本题判分为标尺，对本批次其余答卷的同一题号发起对齐重批（将同时重批覆盖其他已人工改判成绩，当前锚点判例本身除外）。'
            : '将以你刚刚确认的本题判分为标尺，对本批次其余未人工改判答卷的同一题号发起对齐重批（不覆盖已人工确认答卷）。'
        }
        footer={
          <DialogActionBar error={calibrateFormError}>
            <Button
              variant="secondary"
              disabled={calibrateQuestionMutation.isPending || calibrateLock.locked}
              onClick={() => {
                setCalibrateItem(null);
                setCalibrateFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="grade-calibrate-form"
              variant="brand"
              loading={calibrateQuestionMutation.isPending || calibrateLock.locked}
            >
              确认校准全班本题
            </Button>
          </DialogActionBar>
        }
      >
        {calibrateItem && (
          <form
            id="grade-calibrate-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!batch || !calibrateItem || calibrateLock.lockedRef.current) return;
              setCalibrateFormError(undefined);
              calibrateLock.trigger(() => {
                calibrateQuestionMutation.mutate({
                  targetBatchId: batch.id,
                  targetSubmissionId: submissionId,
                  questionNo: calibrateItem.questionNo,
                  exampleResultId: calibrateItem.id,
                  instructions: calibrateInstructions.trim() || undefined,
                  includeAlreadyOverridden: calibrateIncludeOverridden,
                });
              });
            }}
            className="space-y-3"
          >
            <div className="rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2.5 text-xs space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[var(--ink-primary)]">
                  锚点判例：{submission.label} · {formatQuestionHeading(calibrateItem.questionNo)}
                </span>
                <span className="font-mono-data font-semibold text-[var(--brand)]">
                  {formatScore(calibrateItem.score)} / {formatScore(calibrateItem.maxScore)} 分
                </span>
              </div>
              {calibrateItem.comment && (
                <p className="text-[11px] text-[var(--ink-secondary)]">{calibrateItem.comment}</p>
              )}
            </div>
            {(() => {
              const rows = (batchStatsQuery.data ?? []).filter(
                (r) =>
                  normalizeQuestionNo(r.questionNo) ===
                  normalizeQuestionNo(calibrateItem.questionNo),
              );
              if (rows.length === 0) return null;
              const nonOverridden = rows.reduce((acc, r) => acc + (r.calibratableCount ?? 0), 0);
              const overriddenTargets = rows.reduce(
                (acc, r) => acc + (r.overriddenTargetCount ?? r.overriddenCount ?? 0),
                0,
              );
              const otherOverridden = Math.max(0, overriddenTargets - 1);
              const totalTargets = calibrateIncludeOverridden
                ? nonOverridden + otherOverridden
                : nonOverridden;
              return (
                <p className="text-[11px] text-[var(--ink-muted)]">
                  当前预计重批其余答卷：约 <strong className="text-[var(--ink-primary)]">{totalTargets}</strong> 份
                  {calibrateIncludeOverridden && otherOverridden > 0
                    ? `（含 ${otherOverridden} 份其他已人工改判成绩将被重批覆盖；当前锚点判例本身不会被覆盖）`
                    : calibrateIncludeOverridden
                      ? '（当前锚点判例本身不会被覆盖）'
                      : '（当前锚点判例及其他人工改判答卷不会被覆盖）'}
                  。
                </p>
              );
            })()}
            <label className="flex items-center gap-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
              <Checkbox
                aria-label="同时重批其他已人工改判的答卷"
                checked={calibrateIncludeOverridden}
                onCheckedChange={(v) => setCalibrateIncludeOverridden(Boolean(v))}
              />
              <span>同时重批除本题外的其他已人工改判答卷</span>
            </label>
            <Field label="补充校准说明（可选）">
              <Textarea
                rows={2}
                value={calibrateInstructions}
                onChange={(e) => setCalibrateInstructions(e.target.value)}
                placeholder="例如：严格按此题对符号错误的扣分尺度执行"
                className="sm:text-xs max-sm:text-[16px]"
              />
            </Field>
          </form>
        )}
      </ModalDialog>

      {/* 删除幽灵题确认（Radix AlertDialog，默认焦点在取消） */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(v) => {
          if (!v && (deleteResultMutation.isPending || deleteLock.locked)) return;
          if (!v) {
            setDeleteTarget(null);
            setDeleteError(undefined);
          }
        }}
        title={`删除${formatQuestionHeading(deleteTarget?.questionNo)}`}
        description="删除多余或误识别题目后，将自动重算本卷总分并清理对应自动错题，此操作不可撤销。"
        confirmLabel="确认删除"
        loading={deleteResultMutation.isPending || deleteLock.locked}
        error={deleteError}
        onConfirm={() => {
          if (!deleteTarget) return;
          setDeleteError(undefined);
          deleteLock.trigger(() =>
            deleteResultMutation.mutate({
              id: deleteTarget.id,
              targetSubmissionId: submission.id,
            }),
          );
        }}
      />

      {/* 沉淀进题库（高保真提取入库 / 快速存为待入库草稿卷） */}
      {batch && promoteOpen && (
        <PromotePaperModal
          open={promoteOpen}
          onOpenChange={setPromoteOpen}
          batchId={batch.id}
          batchTitle={batch.title}
          submissionId={submission.id}
          hasDraftStandard={Boolean(
            batch.draftStandard?.status === 'ready' && batch.draftStandard.questions.length > 0,
          )}
          questionCountHint={results.length}
          onPromoted={(res) => {
            if (res.mode === 'extract') {
              push(`已启动「${res.paper.title}」高保真结构化提取，完成后将自动回绑升级全部错题`, 'success', {
                action: {
                  label: '查看提取进度',
                  onClick: () => navigate(`/papers/${res.paper.id}`),
                },
              });
            } else {
              push(`已存为待入库草稿卷（共 ${res.questionCount} 题）并关联本批次`, 'success', {
                action: {
                  label: '去校对转正',
                  onClick: () => navigate(`/papers/${res.paper.id}`),
                },
              });
            }
          }}
        />
      )}

      {/* 纯答题卡一键关联题库试卷弹窗 */}
      {linkPaperOpen && (
        <ModalDialog
          open={linkPaperOpen}
          preventClose={linkPaperMutation.isPending || linkPaperLock.locked}
          onOpenChange={(open) => {
            if (!open && (linkPaperMutation.isPending || linkPaperLock.locked)) return;
            setLinkPaperOpen(open);
            if (!open) setLinkPaperFormError(undefined);
          }}
          title="关联题库试卷"
          description="关联原卷后系统将直接复用题库题干与高清配图，并支持一键重批提升纯答题卡判分精度。"
          footer={
            <DialogActionBar error={linkPaperFormError}>
              <Button
                variant="secondary"
                disabled={linkPaperMutation.isPending || linkPaperLock.locked}
                onClick={() => setLinkPaperOpen(false)}
              >
                取消
              </Button>
              <Button
                variant="brand"
                disabled={!linkPaperId || linkPapersQuery.isLoading || linkablePapers.length === 0}
                loading={linkPaperMutation.isPending || linkPaperLock.locked}
                onClick={() => {
                  if (!linkPaperId) return;
                  setLinkPaperFormError(undefined);
                  linkPaperLock.trigger(() => linkPaperMutation.mutate());
                }}
              >
                确认关联试卷
              </Button>
            </DialogActionBar>
          }
        >
          <div className="space-y-3">
            {linkPapersQuery.isLoading ? (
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
              <Field label="选择目标试卷" required>
                <Select
                  aria-label="选择目标试卷"
                  value={linkPaperId}
                  onChange={(e) => setLinkPaperId(e.target.value)}
                >
                  <option value="">请选择已完成的试卷…</option>
                  {linkablePapers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                      {p.sourceKind === 'draft' ? '（草稿卷）' : ''}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
          </div>
        </ModalDialog>
      )}

      {recropSliceTarget && submission.pageCount > 0 && (
        <FigureRecropModal
          open={Boolean(recropSliceTarget)}
          onOpenChange={(open) => {
            if (!open) setRecropSliceTarget(null);
          }}
          questionNo={recropSliceTarget.item.questionNo}
          pageCount={submission.pageCount}
          initialPage={recropSliceTarget.page}
          initialBbox={recropSliceTarget.bbox}
          title={`重框原卷作答与辅助线切片 · ${formatQuestionHeading(recropSliceTarget.item.questionNo)}`}
          description="拖拽框选学生在该页的手写过程与几何辅助线区域，保存后同步更新班级高频错题与学生个人错题本。"
          saveLabel={
            recropSliceTarget.mode === 'replace_all'
              ? (recropSliceTarget.item.answerRegions?.length ?? 0) >= 2
                ? '整组替换并保存切片'
                : '替换并保存切片'
              : '保存作答切片'
          }
          selectionSubjectLabel="作答"
          showCleanBackground={false}
          modeSelector={({ saving }) => (
            <RecropModeToggle
              mode={recropSliceTarget.mode}
              onModeChange={(nextMode) =>
                setRecropSliceTarget((prev) => (prev ? { ...prev, mode: nextMode } : prev))
              }
              regionIndex={recropSliceTarget.regionIndex}
              existingRegionCount={recropSliceTarget.item.answerRegions?.length ?? 0}
              disabled={saving}
            />
          )}
          customPageUrl={(pageNum) => api.submissionPageUrl(submission.id, pageNum, 'full')}
          customSave={async ({ page: cropPage, bbox }) => {
            const { item, regionIndex, mode } = recropSliceTarget;
            const effectiveMode: RecropSaveMode =
              mode === 'single' && regionIndex >= 24 ? 'replace_all' : mode;
            if (inFlightRegionOpsRef.current.has(item.id)) {
              throw new Error('本题作答区域正在更新，请稍后再试');
            }
            const opToken = ++regionOpTokenRef.current;
            inFlightRegionOpsRef.current.set(item.id, opToken);
            const startedEpoch = getSessionEpoch();
            const targetSubId = submission.id;
            try {
              const singlePayload = {
                page: cropPage,
                bbox,
                regionIndex,
                ...(item.updatedAt ? { expectedUpdatedAt: item.updatedAt } : {}),
              };
              const updated =
                effectiveMode === 'replace_all'
                  ? await gradingRegionApi.recropReplaceAll(item.id, {
                      page: cropPage,
                      bbox,
                      ...(item.updatedAt ? { expectedUpdatedAt: item.updatedAt } : {}),
                    })
                  : await api.recropResultSlice(
                      item.id,
                      singlePayload as Parameters<typeof api.recropResultSlice>[1],
                    );
              if (
                startedEpoch !== getSessionEpoch() ||
                activeSubmissionIdRef.current !== targetSubId ||
                inFlightRegionOpsRef.current.get(item.id) !== opToken
              ) {
                throw new StaleSessionError();
              }
              mergeResultIntoSubmissionCache(queryClient, targetSubId, updated, batchId);
              const nextRegionIdx = effectiveMode === 'replace_all' ? 0 : regionIndex;
              setSelection((latest) =>
                latest && latest.id === updated.id
                  ? { ...latest, page: cropPage, regionIndex: nextRegionIdx }
                  : latest,
              );
              void queryClient.invalidateQueries({ queryKey: ['submission', targetSubId] });
              void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
              invalidateBatchAndAssignmentCaches(queryClient, batchId);
              push(
                effectiveMode === 'replace_all'
                  ? `已整组替换${formatQuestionHeading(item.questionNo)}的原卷作答切片`
                  : `已更新${formatQuestionHeading(item.questionNo)}原卷作答切片`,
                'success',
              );
            } catch (err) {
              if (
                !(err instanceof StaleSessionError) &&
                startedEpoch === getSessionEpoch() &&
                activeSubmissionIdRef.current === targetSubId
              ) {
                void queryClient.invalidateQueries({ queryKey: ['submission', targetSubId] });
              }
              throw err;
            } finally {
              if (inFlightRegionOpsRef.current.get(item.id) === opToken) {
                inFlightRegionOpsRef.current.delete(item.id);
              }
            }
          }}
        />
      )}

      {/* 未保存改分/评语/采分点切卷、离页、切换筛选与导出 PDF 保护确认 */}
      <ConfirmDialog
        open={Boolean(pendingLeaveTarget)}
        onOpenChange={(open) => {
          if (!open) setPendingLeaveTarget(null);
        }}
        tone="primary"
        title={
          pendingLeaveTarget?.kind === 'filter'
            ? '当前有未保存的改分、评语或采分点'
            : pendingLeaveTarget?.kind === 'pdf'
              ? '当前有未保存的改分或评语，确认导出旧版 PDF？'
              : '当前有未保存的改分或评语'
        }
        description={
          pendingLeaveTarget?.kind === 'question'
            ? '切题会放弃本题尚未保存的改动，可以先留在本题继续编辑。'
            : pendingLeaveTarget?.kind === 'filter'
              ? '切换筛选标签会隐藏当前正在编辑的题目并丢失尚未提交的改分、步骤分、采分点或评语改动。你可以先留在当前筛选下保存，或放弃改动并切换。'
              : pendingLeaveTarget?.kind === 'pdf'
                ? '直接预览或下载批注 PDF 将基于服务器已保存的旧分数与评语生成。建议先留在此卷保存后再导出，或确认继续导出当前服务端版本。'
                : '离开本份答卷将丢失尚未提交的分数、步骤分、采分点或评语改动。你可以先留在当前卷保存，或放弃未保存改动并跳转。'
        }
        cancelLabel={pendingLeaveTarget?.kind === 'question' ? '留在本题' : pendingLeaveTarget?.kind === 'filter' ? '留在此处' : '留在此卷'}
        confirmLabel={
          pendingLeaveTarget?.kind === 'filter' || pendingLeaveTarget?.kind === 'question'
            ? '放弃改动并切换'
            : pendingLeaveTarget?.kind === 'pdf'
              ? '仍导出旧版 PDF'
              : '放弃改动并跳转'
        }
        onConfirm={() => {
          const target = pendingLeaveTarget;
          setPendingLeaveTarget(null);
          if (!target) return;
          if (target.kind === 'question') {
            const current = results.find((item) => item.id === target.currentId);
            if (!current || !filteredResults.some((item) => item.id === target.nextId)) return;
            cardRestorersRef.current.get(current.id)?.(current);
            selectionOriginRef.current = 'keyboard';
            selectResult(target.nextId);
            setSelectionScrollSeq((n) => n + 1);
            setFocusAnchorSeq((n) => n + 1);
          } else if (target.kind === 'filter') {
            handleGuardedFilterChange(target.nextFilter, true);
          } else if (target.kind === 'pdf') {
            if (target.action === 'preview') {
              void openPdfPreview(target.mode);
            } else if (submission) {
              void api
                .downloadSubmissionPdf(submission.id, submission.label, target.mode)
                .catch((err) => push((err as Error).message, 'error'));
            }
          } else {
            executeGuardedNavigation(target.url, target.focus, true);
          }
        }}
      />

      {dirtyRouteBlocker}

      {/* 红笔批注 PDF 在线预览侧抽屉 */}
      <Sheet
        open={pdfPreviewOpen}
        onOpenChange={(open) => {
          if (!open) closePdfPreview();
          else setPdfPreviewOpen(true);
        }}
      >
        <SheetContent
          title={`${pdfPreviewMode === 'detailed' ? '讲评批注 PDF（附扣分理由）' : '红笔批注 PDF（简洁版）'}预览 · ${submission.label}`}
          description="实时核查页边得分标注与中文评语排版，确认无误可直接下载归档"
          widthClass="max-w-4xl"
          headerRight={
            <Button
              size="sm"
              variant="brand"
              onClick={() => triggerGuardedPdf('download', pdfPreviewMode)}
            >
              <Download className="h-3.5 w-3.5" />
              下载 PDF
            </Button>
          }
        >
          {pdfLoading ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--ink-muted)]">
              <Spinner />
              正在生成并加载红笔批注 PDF…
            </div>
          ) : pdfPreviewUrl ? (
            <iframe
              src={pdfPreviewUrl}
              title="红笔批注 PDF 预览"
              className="h-full w-full border-0 bg-[var(--bg-stage)]"
            />
          ) : (
            <div className="p-8 text-center text-xs text-[var(--ink-muted)]">暂无可预览内容</div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
