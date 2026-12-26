import { useBackgroundRedraw } from './useBackgroundRedraw';
import { EditorPreview, PaperEditorFocusRail, usePaperLayout } from './PaperEditorFocusRail';
import { refreshReferences, refreshSharedQuestion } from './libraryCache';
import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Link,
  UNSAFE_DataRouterContext,
  useBlocker,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import type {
  FigureKind,
  MistakeFigureMode,
  OptionLayout,
  PaperDetail,
  PaperQuestion,
  QuestionPart,
  RubricItem,
  StructuredOption,
} from '@hongbi/schema';
import {
  DOCX_MIME,
  normalizeQuestionNo,
  scalePartScores,
  sumPartsMaxScore,
} from '@hongbi/schema';
import {
  ArrowLeft,
  Save,
  Plus,
  Trash2,
  Download,
  Sparkles,
  RotateCw,
  ClipboardCheck,
  Code2,
  Copy,
  Check,
  AlertCircle,
  AlertTriangle,
  Camera,
  Crop,
  FileCode2,
  GitFork,
  Scissors,
  Merge,
  X,
  ChevronDown,
  ChevronRight,
  PanelLeft,
  BookOpenText,
  ListChecks,
  Upload,
  WifiOff,
  ImageOff,
} from 'lucide-react';
import { api, ApiError, type RecognizeQuestionResponse } from '@/lib/api';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import {
  analyzeQuestionsMerge,
  buildQuestionOutline,
  isOutOfNaturalOrder,
  type OutlineGroupNode,
} from '@/lib/questionOutline';
import {
  extractClipboardImageFiles,
  prepareSingleQuestionPhoto,
  SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES,
} from '@/lib/files';
import { resolveCorrectionImageMime } from '@/lib/mistakesApi';
import {
  paperExportApi,
  type PaperExportFormat,
  type PaperExportPreflightIssue,
  type PaperExportPreflightResponse,
} from '@/lib/paperExportApi';
import { PaperExportPreflightDialog } from './PaperExportPreflightDialog';
import {
  buildDirtyQuestionPatch,
  computeQuestionConflictDiffs,
  extractConflictRemoteQuestion,
  isQuestionVersionConflictError,
  type NormalizedQuestionDraft,
  type QuestionConflictDiffItem,
} from './paperQuestionDraft';
import {
  buildPromptSelectOptions,
  DEFAULT_EXTRACT_PROMPT_ID,
  filterTemplatesForOwner,
  resolveEffectiveDefaultPromptId,
} from '@/lib/prompts';
import { usePaperEvents } from '@/lib/sse';
import {
  formatScore,
  getPaperStatusMeta,
  getQuestionKindLabel,
  QUESTION_KIND_LABEL,
} from '@/lib/format';
import { PageViewer } from '@/components/PageViewer';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { FigureRecropModal } from '@/components/FigureRecropModal';
import { CompositeQuestionView, parseOptionLinePrefix } from '@/components/CompositeQuestionView';
import { RedrawFigureModal } from '@/components/RedrawFigureModal';
import { MathText } from '@/components/MathText';
import { sanitizeSvgClient } from '@/components/SvgFigure';
import { TaskProgressPanel, resolveTaskStartedAt } from '@/components/TaskProgressPanel';
import { ContentSoftSwap } from '@/components/ui/motion';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Badge,
  Button,
  Card,
  DialogActionBar,
  EmptyState,
  Field,
  Input,
  ModalDialog,
  Select,
  Spinner,
  Textarea,
} from '@/components/ui/primitives';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Checkbox } from '@/components/ui/controls';
import { EASE_EDITORIAL } from '@/components/ui/motion';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { IconButton } from '@/components/ui/icon-button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/components/ui/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useToast } from '@/app/providers';

const SOLID_FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)]';

interface ActiveQuestionEditorHandle {
  questionId: string;
  isDirty: () => boolean;
  discardDraft: () => void;
  saveBeforeMerge: () => Promise<PaperQuestion>;
  saveCurrent: () => Promise<PaperQuestion>;
}

function PaperDirtyRouteBlocker({
  shouldBlock,
  onSaveBeforeProceed,
  activeQuestionNo,
}: {
  shouldBlock: () => boolean;
  onSaveBeforeProceed: () => Promise<unknown>;
  activeQuestionNo: string;
}) {
  const [saving, setSaving] = useState(false);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (
      currentLocation.pathname === nextLocation.pathname &&
      currentLocation.search === nextLocation.search
    ) {
      return false;
    }
    return shouldBlock();
  });

  return (
    <ModalDialog
      open={blocker.state === 'blocked'}
      onOpenChange={(open) => {
        if (!open && !saving && blocker.state === 'blocked') blocker.reset();
      }}
      title="当前题目有未保存的修改"
      description="离开当前试卷校对页面将丢失尚未保存的修改。请选择处理方式："
      widthClass="max-w-md"
      footer={
        <>
          <Button
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              if (blocker.state === 'blocked') blocker.reset();
            }}
          >
            留在当前题
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={saving}
            onClick={() => {
              if (blocker.state === 'blocked') blocker.proceed();
            }}
          >
            放弃修改
          </Button>
          <Button
            size="sm"
            variant="primary"
            loading={saving}
            onClick={() => {
              setSaving(true);
              void onSaveBeforeProceed()
                .then(() => {
                  if (blocker.state === 'blocked') blocker.proceed();
                })
                .catch(() => {
                  if (blocker.state === 'blocked') blocker.reset();
                })
                .finally(() => setSaving(false));
            }}
          >
            <Save className="h-3.5 w-3.5" />
            保存并继续
          </Button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
        当前正在编辑第 {activeQuestionNo || '?'} 题，检测到尚未提交的表单改动。
      </p>
    </ModalDialog>
  );
}

function estimateTextareaRows(
  text: string,
  minRows: number,
  maxRows: number,
  colsPerLine = 64,
): number {
  if (!text) return minRows;
  const lines = text.split('\n');
  let totalRows = 0;
  for (const line of lines) {
    let cols = 0;
    for (const ch of line) {
      cols += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
    }
    totalRows += Math.max(1, Math.ceil(cols / colsPerLine));
  }
  return Math.min(maxRows, Math.max(minRows, totalRows));
}

interface PaperSplitDraft {
  no: string;
  maxScore: string;
  stemLatex: string;
  answerLatex: string;
}

interface RubricDraft {
  id: string;
  step: string;
  pointsText: string;
  rule: string;
}

interface PartDraft {
  id: string;
  partNo: string;
  kind: QuestionPart['kind'];
  maxScoreText: string;
  stemLatex: string;
  answerLatex: string;
  analysisLatex: string;
  rubric: RubricItem[];
  structuredOptions: QuestionPart['structuredOptions'];
  optionLayout: OptionLayout;
  figureSvg: string | null;
  figureImageKey: string | null;
}

function toPartDrafts(parts: readonly QuestionPart[] | undefined): PartDraft[] {
  return (parts ?? []).map((p, idx) => ({
    id: p.id || `p-${idx + 1}`,
    partNo: p.partNo || `(${idx + 1})`,
    kind: p.kind ?? 'written',
    maxScoreText: String(p.maxScore),
    stemLatex: p.stemLatex,
    answerLatex: p.answerLatex ?? '',
    analysisLatex: p.analysisLatex ?? '',
    rubric: p.rubric ?? [],
    structuredOptions: p.structuredOptions ?? [],
    optionLayout: p.optionLayout ?? 'auto',
    figureSvg: p.figureSvg ?? null,
    figureImageKey: p.figureImageKey ?? null,
  }));
}

function analyzePartDrafts(drafts: readonly PartDraft[]): {
  normalized: QuestionPart[];
  firstError: string | null;
  totalScore: number;
} {
  const normalized: QuestionPart[] = [];
  const seenNos = new Set<string>();
  let firstError: string | null = null;
  drafts.forEach((d, idx) => {
    const partNo = d.partNo.trim();
    const stem = d.stemLatex.trim();
    const score = Number(d.maxScoreText);
    if (!partNo) {
      firstError ??= `第 ${idx + 1} 个小问的编号不能为空`;
    } else {
      const norm = normalizeQuestionNo(partNo);
      if (seenNos.has(norm)) {
        firstError ??= `小问编号「${partNo}」重复`;
      }
      seenNos.add(norm);
    }
    if (!stem) {
      firstError ??= `小问 ${partNo || `(${idx + 1})`} 的题干不能为空`;
    }
    if (d.maxScoreText.trim() === '' || !Number.isFinite(score) || score < 0) {
      firstError ??= `小问 ${partNo || `(${idx + 1})`} 的分值必须为非负数字`;
    }
    normalized.push({
      id: /^[a-zA-Z0-9_-]{1,128}$/.test(d.id) ? d.id : `p-${idx + 1}`,
      partNo: partNo || `(${idx + 1})`,
      kind: d.kind,
      maxScore: Number.isFinite(score) && score >= 0 ? Math.round(score * 100) / 100 : 0,
      stemLatex: stem || '请补充小问题干',
      structuredOptions: d.structuredOptions ?? [],
      optionLayout: d.optionLayout ?? 'auto',
      answerLatex: d.answerLatex.trim(),
      analysisLatex: d.analysisLatex.trim(),
      rubric: d.rubric ?? [],
      figureSvg: d.figureSvg ?? null,
      figureImageKey: d.figureImageKey ?? null,
    });
  });
  return {
    normalized,
    firstError,
    totalScore: sumPartsMaxScore(normalized),
  };
}

interface RubricAnalysis {
  normalized: RubricItem[];
  invalidRowIndices: Set<number>;
  firstError: string | null;
  sum: number;
  activeCount: number;
}

/** 预览、合计与提交共用同一规范化结果：空行不计入合计，严格区分空分值与显式 0 分，统一按项保留两位小数 */
function analyzeRubricDrafts(drafts: readonly RubricDraft[]): RubricAnalysis {
  const usedIds = new Set<string>();
  const normalized: RubricItem[] = [];
  const invalidRowIndices = new Set<number>();
  let firstError: string | null = null;
  let activeCount = 0;

  drafts.forEach((row, idx) => {
    const step = row.step.trim();
    const rule = row.rule.trim();
    const rawPts = row.pointsText.trim();
    if (!step && !rule) return;
    activeCount += 1;
    if (!step) {
      invalidRowIndices.add(idx);
      firstError ??= `第 ${idx + 1} 条采分点的步骤描述不能为空`;
      return;
    }
    if (rawPts === '') {
      invalidRowIndices.add(idx);
      firstError ??= `采分点「${step}」的分值不能为空（不计分请明确填 0）`;
      return;
    }
    const pts = Number(rawPts);
    if (!Number.isFinite(pts) || pts < 0) {
      invalidRowIndices.add(idx);
      firstError ??= `采分点「${step}」的分值必须为非负数字`;
      return;
    }
    let rid = /^[a-zA-Z0-9_-]{1,128}$/.test(row.id) ? row.id : `r-${normalized.length + 1}`;
    let suffix = normalized.length + 1;
    while (usedIds.has(rid)) {
      rid = `r-${suffix++}`;
    }
    usedIds.add(rid);
    normalized.push({
      id: rid,
      step,
      points: Math.round(pts * 100) / 100,
      rule,
    });
  });

  const sum = Math.round(normalized.reduce((acc, item) => acc + item.points, 0) * 100) / 100;
  return { normalized, invalidRowIndices, firstError, sum, activeCount };
}

function defaultPaperSplitDrafts(q: PaperQuestion): PaperSplitDraft[] {
  const base = q.no.replace(/[（(]\d+[)）]$/, '');
  const half1 = Math.floor((q.maxScore / 2) * 2) / 2 || 1;
  const half2 = Math.max(0.5, Number((q.maxScore - half1).toFixed(2)));
  // 尝试自动按 (2) 或 （2） 切分题干
  const splitMatch = q.stemLatex.search(/(?:\n|\s)(?:\(2\)|（2）|②)/);
  const stem1 = splitMatch > 0 ? q.stemLatex.slice(0, splitMatch).trim() : q.stemLatex.trim();
  const stem2 =
    splitMatch > 0 ? q.stemLatex.slice(splitMatch).trim() : `（接第 ${base} 题条件）请补充第 (2) 问内容`;
  return [
    { no: `${base}(1)`, maxScore: String(half1), stemLatex: stem1 || '第 (1) 问', answerLatex: q.answerLatex },
    { no: `${base}(2)`, maxScore: String(half2), stemLatex: stem2, answerLatex: '' },
  ];
}

function OptionFigureThumbnail({
  imageUrl,
  figureSvg,
  optionKey,
}: {
  imageUrl: string | null;
  figureSvg: string | null | undefined;
  optionKey: string;
}) {
  const [failed, setFailed] = useState(false);
  const reactId = useId();
  const idPrefix = useMemo(() => `optthumb-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [reactId]);
  const safeSvg = useMemo(
    () => (figureSvg?.trim() ? sanitizeSvgClient(figureSvg, idPrefix) : ''),
    [figureSvg, idPrefix],
  );

  useEffect(() => {
    setFailed(false);
  }, [imageUrl]);

  if (imageUrl) {
    if (failed) {
      return (
        <div
          aria-hidden="true"
          title={`选项 ${optionKey} 缩略图加载失败`}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[4px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--ink-muted)]"
        >
          <ImageOff className="h-4 w-4" />
        </div>
      );
    }
    return (
      <img
        src={imageUrl}
        alt={`选项 ${optionKey} 缩略图`}
        onError={() => setFailed(true)}
        className="h-9 w-9 shrink-0 rounded-[4px] border border-[var(--border-default)] bg-white object-contain p-0.5"
      />
    );
  }
  if (safeSvg) {
    return (
      <div
        aria-hidden="true"
        className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-[4px] border border-[var(--border-default)] bg-white p-0.5 [&>svg]:max-h-full [&>svg]:max-w-full"
        dangerouslySetInnerHTML={{ __html: safeSvg }}
      />
    );
  }
  return null;
}

/** 按 question.id 强隔离的单题 LaTeX & 矢量配图编辑器（含复合小问、图形选项、AI 矢量重绘与原地拆合题） */
function QuestionEditorPane({
  focusLayout,
  redraws,
  paperId,
  pageCount,
  currentPage,
  question,
  nextQuestion,
  focusPartRequest,
  recropRequest,
  onConsumeRecropRequest,
  onDeleted,
  onStaleReload,
  onSelectQuestion,
  onRequestMerge,
  editorHandleRef,
}: {
  focusLayout: boolean;
  redraws: ReturnType<typeof useBackgroundRedraw<PaperQuestion>>;
  paperId: string;
  pageCount: number;
  currentPage: number;
  question: PaperQuestion;
  nextQuestion: PaperQuestion | null;
  focusPartRequest?: { partId: string; seq: number } | null;
  recropRequest?: {
    paperQuestionId: string;
    target: 'stem' | 'option' | 'part' | 'part_option';
    optionKey?: string;
    partId?: string;
    partNo?: string;
    seq: number;
  } | null;
  onConsumeRecropRequest?: (seq: number) => void;
  onDeleted: (questionId: string) => void;
  onStaleReload: () => Promise<void> | void;
  onSelectQuestion: (qid: string, rebuild?: boolean) => void;
  onRequestMerge: (targets: PaperQuestion[]) => void;
  editorHandleRef?: React.MutableRefObject<ActiveQuestionEditorHandle | null>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();

  // 冻结当前表单所基于的快照版本，防止切回标签页触发 usePaperEvents 重拉后静默推进 updatedAt 绕过 412 乐观锁
  const [baseQuestion, setBaseQuestion] = useState<PaperQuestion>(question);
  const baseQuestionRef = useRef<PaperQuestion>(question);
  baseQuestionRef.current = baseQuestion;

  const [no, setNo] = useState(question.no);
  const [kind, setKind] = useState<PaperQuestion['kind']>(question.kind);
  const [optionLayout, setOptionLayout] = useState<OptionLayout>(question.optionLayout ?? 'auto');
  const [maxScoreText, setMaxScoreText] = useState(String(question.maxScore));
  const [stemLatex, setStemLatex] = useState(question.stemLatex);
  const [optionsText, setOptionsText] = useState(question.optionsJson.join('\n'));
  const [answerLatex, setAnswerLatex] = useState(question.answerLatex);
  const [analysisLatex, setAnalysisLatex] = useState(question.analysisLatex);
  const [figureKind, setFigureKind] = useState<FigureKind>(question.figureKind ?? 'none');
  const [figureSvg, setFigureSvg] = useState(question.figureSvg ?? '');
  const [figureTikz, setFigureTikz] = useState(question.figureTikz ?? '');
  const [figureCaption, setFigureCaption] = useState(question.figureCaption ?? '');
  const [figureMode, setFigureMode] = useState<MistakeFigureMode>(question.figureMode ?? 'auto');
  const [kpText, setKpText] = useState(question.knowledgePoints.join(', '));
  const [partDrafts, setPartDrafts] = useState<PartDraft[]>(() => toPartDrafts(question.parts));
  const [highlightedPartId, setHighlightedPartId] = useState<string | null>(null);
  const [rubricDrafts, setRubricDrafts] = useState<RubricDraft[]>(() =>
    (question.rubric ?? []).map((item, idx) => ({
      id: item.id || `r-${idx + 1}`,
      step: item.step,
      pointsText: String(item.points),
      rule: item.rule ?? '',
    })),
  );
  const [rubricOpen, setRubricOpen] = useState<boolean>(
    () => question.kind === 'written' || (question.rubric ?? []).length > 0,
  );
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();
  const deleteVersionRef = useRef<string | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const deleteLock = useSubmitLock();
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitDrafts, setSplitDrafts] = useState<PaperSplitDraft[]>([]);
  const [splitFieldErrors, setSplitFieldErrors] = useState<Record<string, string>>({});
  const [splitFormError, setSplitFormError] = useState<string>();
  const splitLock = useSubmitLock();
  const [recropOpen, setRecropOpen] = useState(false);
  const [recropOptionTarget, setRecropOptionTarget] = useState<{
    optionKey: string;
    partId?: string;
    partNo?: string;
  } | null>(null);
  const lastRecropTargetRef = useRef<{
    optionKey: string;
    partId?: string;
    partNo?: string;
  } | null>(null);
  if (recropOptionTarget) {
    lastRecropTargetRef.current = recropOptionTarget;
  }
  const displayRecropTarget = recropOptionTarget ?? lastRecropTargetRef.current;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const pendingFocusOptKeyRef = useRef<string | null>(null);
  const latestUpdatedAtRef = useRef(question.updatedAt);
  if (question.updatedAt > latestUpdatedAtRef.current) {
    latestUpdatedAtRef.current = question.updatedAt;
  }
  const [redrawOpen, setRedrawOpen] = useState(false);
  const redrawTrigger = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const [conflictState, setConflictState] = useState<{
    remote: PaperQuestion;
    diffs: QuestionConflictDiffItem[];
    message: string;
  } | null>(null);
  const [confirmAnswerOpen, setConfirmAnswerOpen] = useState(false);
  const [reverifyNotice, setReverifyNotice] = useState<string | null>(null);
  // 同题后台可能已更新；仅提交教师亲自编辑的图字段，不能靠与最新缓存的差异推断编辑。
  const editedFigure = useRef(new Set<'figureSvg' | 'figureTikz' | 'figureCaption' | 'figureMode'>());

  const partsAnalysis = useMemo(() => analyzePartDrafts(partDrafts), [partDrafts]);
  const hasParts = partDrafts.length > 0;
  const isGraphicChoiceMode = kind === 'choice' && optionLayout === 'in_stem_figure';

  useEffect(() => {
    if (!focusPartRequest?.partId) return;
    setHighlightedPartId(focusPartRequest.partId);
    const el = document.getElementById(`part-editor-${focusPartRequest.partId}`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    const timer = window.setTimeout(() => setHighlightedPartId(null), 1200);
    return () => window.clearTimeout(timer);
  }, [focusPartRequest]);

  const consumedRecropSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!recropRequest || recropRequest.paperQuestionId !== question.id) return;
    if (consumedRecropSeqRef.current === recropRequest.seq) return;
    consumedRecropSeqRef.current = recropRequest.seq;
    onConsumeRecropRequest?.(recropRequest.seq);

    if (recropRequest.partId) {
      const partEl = document.getElementById(`part-editor-${recropRequest.partId}`);
      if (partEl && typeof partEl.scrollIntoView === 'function') {
        partEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      setHighlightedPartId(recropRequest.partId);
    }

    if (pageCount > 0) {
      if (
        (recropRequest.target === 'option' || recropRequest.target === 'part_option') &&
        recropRequest.optionKey
      ) {
        setRecropOptionTarget({
          optionKey: recropRequest.optionKey,
          partId: recropRequest.partId,
          partNo: recropRequest.partNo,
        });
      } else if (recropRequest.target === 'stem') {
        setRecropOpen(true);
      }
    }
  }, [recropRequest, question.id, pageCount, onConsumeRecropRequest]);

  const buildNormalizedDraft = (): NormalizedQuestionDraft => {
    const rawMaxScore = Number(maxScoreText);
    if (!Number.isFinite(rawMaxScore) || rawMaxScore < 0) {
      throw new Error('分值必须为非负数字');
    }
    if (!no.trim() || !stemLatex.trim()) {
      throw new Error('题号与题干 LaTeX 不能为空');
    }
    if (hasParts && partsAnalysis.firstError) {
      throw new Error(partsAnalysis.firstError);
    }
    const resolvedMaxScore = hasParts ? partsAnalysis.totalScore : rawMaxScore;
    const optionsJson = isGraphicChoiceMode
      ? []
      : optionsText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean);
    const knowledgePoints = kpText
      .split(/[,，、\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const rubricAnalysisNow = analyzeRubricDrafts(rubricDrafts);
    if (rubricAnalysisNow.firstError) {
      throw new Error(rubricAnalysisNow.firstError);
    }
    return {
      no: no.trim(),
      kind,
      maxScore: resolvedMaxScore,
      stemLatex: stemLatex.trim(),
      optionsJson,
      isGraphicChoiceMode,
      optionLayout: kind === 'choice' ? optionLayout : ('auto' as const),
      parts: partsAnalysis.normalized,
      answerLatex: answerLatex.trim(),
      analysisLatex: analysisLatex.trim(),
      figureSvg: figureSvg.trim() || null,
      figureTikz: figureTikz.trim() || null,
      figureCaption: figureCaption.trim() || null,
      figureMode,
      editedFigureFields: editedFigure.current,
      knowledgePoints,
      rubric: rubricAnalysisNow.normalized,
    };
  };

  const toRubricDraftsFromQuestion = (rubric?: PaperQuestion['rubric']): RubricDraft[] =>
    (rubric ?? []).map((item, idx) => ({
      id: item.id || `r-${idx + 1}`,
      step: item.step,
      pointsText: String(item.points),
      rule: item.rule ?? '',
    }));

  const syncFormToQuestionSnapshot = (snapshot: PaperQuestion) => {
    if (snapshot.updatedAt) {
      latestUpdatedAtRef.current = snapshot.updatedAt;
    }
    baseQuestionRef.current = snapshot;
    setBaseQuestion(snapshot);
    setNo(snapshot.no);
    setKind(snapshot.kind);
    setOptionLayout(snapshot.optionLayout ?? 'auto');
    setMaxScoreText(String(snapshot.maxScore));
    setStemLatex(snapshot.stemLatex);
    setOptionsText((snapshot.optionsJson ?? []).join('\n'));
    setAnswerLatex(snapshot.answerLatex);
    setAnalysisLatex(snapshot.analysisLatex);
    editedFigure.current.clear();
    setFigureKind(snapshot.figureKind ?? 'none');
    setFigureSvg(snapshot.figureSvg ?? '');
    setFigureTikz(snapshot.figureTikz ?? '');
    setFigureCaption(snapshot.figureCaption ?? '');
    setFigureMode(snapshot.figureMode ?? 'auto');
    setKpText((snapshot.knowledgePoints ?? []).join(', '));
    setPartDrafts(toPartDrafts(snapshot.parts));
    setRubricDrafts(toRubricDraftsFromQuestion(snapshot.rubric));
  };

  const applySavedQuestion = (updated: PaperQuestion) => {
    syncFormToQuestionSnapshot(updated);
    queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) =>
      prev
        ? {
            ...prev,
            questions: prev.questions.map((q) => (q.id === updated.id ? updated : q)),
          }
        : prev,
    );
    refreshSharedQuestion(queryClient);
  };

  const handleVersionConflict = async (err: unknown, draft: NormalizedQuestionDraft) => {
    let remote = extractConflictRemoteQuestion(err);
    if (!remote) {
      try {
        const latestPaper = await api.getPaper(paperId);
        remote = latestPaper.questions.find((q) => q.id === question.id) ?? null;
      } catch {
        remote = null;
      }
    }
    if (!mountedRef.current) return;
    if (remote) {
      const diffs = computeQuestionConflictDiffs(baseQuestionRef.current, draft, remote);
      setConflictState({
        remote,
        diffs,
        message: (err as Error).message || '该题已被其他窗口修改，请选择保留本地草稿或重新加载远端版本',
      });
      return;
    }
    push((err as Error).message || '检测到版本冲突，请刷新后重试（本地草稿已保留）', 'error');
  };

  const saveMutation = useMutation({
    mutationFn: async (opts?: { forceRemote?: PaperQuestion }) => {
      const draft = buildNormalizedDraft();
      // 始终以本地基线快照 baseQuestionRef.current 计算脏字段；覆盖提交时仅替换 expectedUpdatedAt 为远端最新版本，绝不回滚远端未冲突字段
      const baseSnap = baseQuestionRef.current;
      const expectedUpdatedAt = opts?.forceRemote?.updatedAt ?? baseSnap.updatedAt;
      const { patch, dirtyFields, substantiveStemOrScoreChanged, answerEdited } =
        buildDirtyQuestionPatch(baseSnap, draft, { expectedUpdatedAt });
      if (dirtyFields.length === 0) {
        return {
          updated: opts?.forceRemote ?? baseSnap,
          noOp: true,
          substantiveStemOrScoreChanged: false,
          answerEdited: false,
          draft,
        };
      }
      try {
        const updated = await api.updatePaperQuestion(question.id, patch);
        return { updated, noOp: false, substantiveStemOrScoreChanged, answerEdited, draft };
      } catch (err) {
        if (isQuestionVersionConflictError(err)) {
          await handleVersionConflict(err, draft);
        }
        throw err;
      }
    },
    onSuccess: ({ updated, noOp, substantiveStemOrScoreChanged, answerEdited }) => {
      setConflictState(null);
      if (noOp) {
        push('本题暂无未保存改动', 'info');
        return;
      }
      applySavedQuestion(updated);
      if (answerEdited) {
        setReverifyNotice(null);
      } else if (substantiveStemOrScoreChanged) {
        setReverifyNotice('已修改题干、分值或采分点，请核对参考答案与解析是否仍与题目一致。');
      }
      push(
        substantiveStemOrScoreChanged && !answerEdited
          ? `第 ${updated.no.trim()} 题已保存，请核对参考答案是否需要同步更新`
          : `第 ${updated.no.trim()} 题已保存并同步整卷 LaTeX`,
        'success',
      );
    },
    onError: (err) => {
      if (isQuestionVersionConflictError(err)) return;
      push((err as Error).message, 'error');
    },
  });

  const confirmAnswerMutation = useMutation({
    mutationFn: async () => {
      const draft = buildNormalizedDraft();
      const baseSnap = baseQuestionRef.current;
      const hasPartAnswers = draft.parts.some((p) => (p.answerLatex ?? '').trim().length > 0);
      if (!draft.answerLatex && !hasPartAnswers) {
        throw new Error('参考答案为空，请先填写后再确认');
      }
      const patch: Parameters<typeof api.updatePaperQuestion>[1] = {
        answerSource: 'teacher',
        ...(draft.answerLatex !== baseSnap.answerLatex.trim() ? { answerLatex: draft.answerLatex } : {}),
        ...(draft.analysisLatex !== baseSnap.analysisLatex.trim()
          ? { analysisLatex: draft.analysisLatex }
          : {}),
        ...(baseSnap.updatedAt ? { expectedUpdatedAt: baseSnap.updatedAt } : {}),
      };
      try {
        return await api.updatePaperQuestion(question.id, patch);
      } catch (err) {
        if (isQuestionVersionConflictError(err)) {
          setConfirmAnswerOpen(false);
          await handleVersionConflict(err, draft);
        }
        throw err;
      }
    },
    onSuccess: (updated) => {
      setConfirmAnswerOpen(false);
      setConflictState(null);
      setReverifyNotice(null);
      // 仅同步答案/解析/来源与时间戳，绝不覆盖教师正在编辑但尚未保存的题干、分值、小问或采分点草稿
      if (updated.updatedAt) {
        latestUpdatedAtRef.current = updated.updatedAt;
      }
      setAnswerLatex(updated.answerLatex);
      setAnalysisLatex(updated.analysisLatex);
      setBaseQuestion((prev) => {
        const next: PaperQuestion = {
          ...prev,
          answerLatex: updated.answerLatex,
          analysisLatex: updated.analysisLatex,
          answerSource: updated.answerSource,
          updatedAt: updated.updatedAt ?? prev.updatedAt,
        };
        baseQuestionRef.current = next;
        return next;
      });
      queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) =>
        prev
          ? {
              ...prev,
              questions: prev.questions.map((q) => (q.id === updated.id ? updated : q)),
            }
          : prev,
      );
      refreshSharedQuestion(queryClient);
      push(`已确认第 ${updated.no.trim()} 题参考答案（来源：教师审定）`, 'success');
    },
    onError: (err) => {
      if (isQuestionVersionConflictError(err)) return;
      push((err as Error).message, 'error');
    },
  });

  const forkVariantMutation = useMutation({
    mutationFn: async () => {
      if (!question.questionId) {
        throw new Error('本题还未关联题库原题，请点击「保存本题」');
      }
      const draft = buildNormalizedDraft();
      const baseSnap = baseQuestionRef.current;
      const answerEdited = draft.answerLatex !== baseSnap.answerLatex.trim();
      const nextAnswerSource =
        answerEdited && draft.answerLatex
          ? ('teacher' as const)
          : answerEdited && !draft.answerLatex
            ? ('none' as const)
            : (baseSnap.answerSource ?? 'none');
      const forkedRes = await api.updatePoolQuestion(question.questionId, {
        editMode: 'fork_variant',
        rebindPaperItemId: question.id,
        kind: draft.kind,
        defaultMaxScore: draft.maxScore,
        stemLatex: draft.stemLatex,
        optionsJson: draft.optionsJson,
        ...(draft.isGraphicChoiceMode ? { structuredOptions: [] } : {}),
        optionLayout: draft.optionLayout,
        parts: draft.parts,
        answerLatex: draft.answerLatex,
        analysisLatex: draft.analysisLatex,
        answerSource: nextAnswerSource,
        ...(draft.editedFigureFields.has('figureSvg') ? { figureSvg: draft.figureSvg } : {}),
        ...(draft.editedFigureFields.has('figureTikz') ? { figureTikz: draft.figureTikz } : {}),
        ...(draft.editedFigureFields.has('figureCaption') ? { figureCaption: draft.figureCaption } : {}),
        ...(draft.editedFigureFields.has('figureMode') ? { figureMode: draft.figureMode } : {}),
        knowledgePoints: draft.knowledgePoints,
        rubric: draft.rubric,
      });
      let updatedPaperQuestion: PaperQuestion | null = null;
      if (draft.no && draft.no !== baseSnap.no.trim()) {
        updatedPaperQuestion = await api.updatePaperQuestion(question.id, {
          no: draft.no,
          ...(baseSnap.updatedAt ? { expectedUpdatedAt: baseSnap.updatedAt } : {}),
        });
      }
      return { forkedRes, updatedPaperQuestion, targetNo: draft.no };
    },
    onSuccess: ({ forkedRes, updatedPaperQuestion, targetNo }) => {
      const forkedQ = 'question' in forkedRes ? forkedRes.question : forkedRes;
      const resolvedNo = updatedPaperQuestion?.no ?? (targetNo || question.no);
      const mergedForked: PaperQuestion = {
        ...baseQuestionRef.current,
        ...(updatedPaperQuestion ?? {}),
        questionId: forkedQ.id,
        no: resolvedNo,
        kind: forkedQ.kind,
        maxScore: forkedQ.defaultMaxScore,
        stemLatex: forkedQ.stemLatex,
        optionsJson: forkedQ.optionsJson,
        structuredOptions: forkedQ.structuredOptions,
        optionLayout: forkedQ.optionLayout,
        parts: forkedQ.parts,
        answerLatex: forkedQ.answerLatex,
        analysisLatex: forkedQ.analysisLatex,
        answerSource: forkedQ.answerSource,
        figureKind: forkedQ.figureKind,
        figureSvg: forkedQ.figureSvg,
        figureTikz: forkedQ.figureTikz,
        figureCaption: forkedQ.figureCaption,
        figureMode: forkedQ.figureMode,
        figureImageKey: forkedQ.figureImageKey ?? baseQuestionRef.current.figureImageKey,
        knowledgePoints: forkedQ.knowledgePoints,
        rubric: forkedQ.rubric,
      };
      applySavedQuestion(mergedForked);
      push(`已在题库新建变式，本卷第 ${resolvedNo} 题已改用该变式`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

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

  const deleteMutation = useMutation({
    mutationFn: (expectedUpdatedAt: string) => api.deletePaperQuestion(question.id, expectedUpdatedAt),
    onSuccess: () => {
      setDeleteOpen(false);
      setDeleteError(undefined);
      deleteVersionRef.current = null;
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      refreshReferences(queryClient);
      push('已从本卷移除该题', 'info');
      onDeleted(question.id);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 412) {
        setDeleteOpen(false);
        setDeleteError(undefined);
        deleteVersionRef.current = null;
        push('本题内容已变更或已重新关联，未执行移除。已重新加载最新题面，请核对后再决定。', 'info');
        void onStaleReload();
        return;
      }
      setDeleteError((err as Error).message);
    },
    onSettled: () => deleteLock.release(),
  });

  const splitMutation = useMutation({
    mutationFn: (parts: Array<{ no: string; maxScore: number; stemLatex: string; answerLatex: string }>) =>
      api.splitPaperQuestion(question.id, { parts }),
    onSuccess: (created) => {
      setSplitOpen(false);
      setSplitFieldErrors({});
      setSplitFormError(undefined);
      // 同步将拆分结果写入缓存并触发编辑器重建，避免留在第一题直接保存时覆盖刚拆分的新题干/采分点
      queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) => {
        if (!prev) return prev;
        const idx = prev.questions.findIndex((q) => q.id === question.id);
        if (idx < 0) return prev;
        const nextQuestions = [
          ...prev.questions.slice(0, idx),
          ...created,
          ...prev.questions.slice(idx + 1),
        ].map((q, orderIndex) => ({ ...q, orderIndex }));
        return { ...prev, questions: nextQuestions };
      });
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      refreshReferences(queryClient);
      if (created[0]) onSelectQuestion(created[0].id, true);
      push(`已拆分为 ${created.length} 道小问`, 'success');
    },
    onError: (err) => setSplitFormError((err as Error).message),
    onSettled: () => splitLock.release(),
  });

  const previewOptions = useMemo(
    () =>
      optionsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
    [optionsText],
  );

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
      };
      baseQuestionRef.current = next;
      return next;
    });
    queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) =>
      prev
        ? {
            ...prev,
            questions: prev.questions.map((q) => (q.id === updated.id ? updated : q)),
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

  const previewStructuredOptions = useMemo(() => {
    if (kind !== 'choice' || isGraphicChoiceMode) return [];
    const origStructured = question.structuredOptions ?? [];
    const hasOptionFigure = origStructured.some(
      (o) => Boolean(o.figureSvg?.trim()) || Boolean(o.figureImageKey?.trim()),
    );
    if (!hasOptionFigure) {
      return undefined;
    }
    if (previewOptions.length === 0) {
      return origStructured;
    }
    const figByKey = new Map(
      origStructured.map((o) => [o.key.trim().toUpperCase(), o]),
    );
    return previewOptions.map((raw, idx) => {
      const parsed = parseOptionLinePrefix(raw, idx);
      const prev = figByKey.get(parsed.key);
      return {
        key: parsed.key,
        contentLatex: parsed.contentLatex,
        figureSvg: prev?.figureSvg ?? null,
        figureImageKey: prev?.figureImageKey ?? null,
      };
    });
  }, [kind, isGraphicChoiceMode, question.structuredOptions, previewOptions]);

  const editableOptionFigureRows = useMemo(() => {
    if (kind !== 'choice') return [];
    const byKey = new Map<
      string,
      { key: string; label: string; figureSvg: string | null; figureImageKey: string | null }
    >();
    const order: string[] = [];
    const upsert = (
      rawKey: string,
      patch: Partial<{ label: string; figureSvg: string | null; figureImageKey: string | null }>,
    ) => {
      const k = rawKey.trim().toUpperCase();
      if (!k) return;
      const existing = byKey.get(k);
      if (!existing) {
        order.push(k);
        byKey.set(k, {
          key: k,
          label: patch.label ?? '',
          figureSvg: patch.figureSvg ?? null,
          figureImageKey: patch.figureImageKey ?? null,
        });
      } else {
        byKey.set(k, {
          ...existing,
          ...(patch.label !== undefined ? { label: patch.label } : {}),
          ...(patch.figureSvg !== undefined ? { figureSvg: patch.figureSvg } : {}),
          ...(patch.figureImageKey !== undefined ? { figureImageKey: patch.figureImageKey } : {}),
        });
      }
    };
    for (const o of question.structuredOptions ?? []) {
      upsert(o.key, {
        label: o.contentLatex.trim(),
        figureSvg: o.figureSvg ?? null,
        figureImageKey: o.figureImageKey ?? null,
      });
    }
    previewOptions.forEach((raw, idx) => {
      const parsed = parseOptionLinePrefix(raw, idx);
      upsert(parsed.key, { label: parsed.contentLatex });
    });
    if (order.length === 0) {
      for (const k of ['A', 'B', 'C', 'D']) {
        upsert(k, {});
      }
    }
    return order.map((k) => {
      const item = byKey.get(k)!;
      return {
        ...item,
        imageUrl: item.figureImageKey
          ? api.paperQuestionOptionFigureUrl(paperId, question.id, item.key, item.figureImageKey)
          : null,
        hasSvg: Boolean(item.figureSvg?.trim() && sanitizeSvgClient(item.figureSvg)),
      };
    });
  }, [kind, question.structuredOptions, previewOptions, paperId, question.id]);

  const hasAnyEditableOptionFigure = editableOptionFigureRows.some(
    (row) => Boolean(row.imageUrl || row.hasSvg),
  );
  const hasStemFigure = Boolean(question.figureImageKey || figureSvg.trim());

  const parsedMaxScore = hasParts ? partsAnalysis.totalScore : Number(maxScoreText);
  const rubricAnalysis = useMemo(() => analyzeRubricDrafts(rubricDrafts), [rubricDrafts]);
  const rubricSum = rubricAnalysis.sum;
  const previewRubric = rubricAnalysis.normalized;
  const rubricSumMismatch =
    rubricAnalysis.normalized.length > 0 &&
    Number.isFinite(parsedMaxScore) &&
    Math.abs(rubricSum - parsedMaxScore) > 0.01;

  const addPartRow = () => {
    if (saveMutation.isPending) return;
    setPartDrafts((prev) => {
      if (prev.length >= 20) return prev;
      const usedIds = new Set(prev.map((p) => p.id));
      let seq = prev.length + 1;
      let pid = `p-${seq}`;
      while (usedIds.has(pid)) {
        seq += 1;
        pid = `p-${seq}`;
      }
      const nextPart: PartDraft = {
        id: pid,
        partNo: `(${prev.length + 1})`,
        kind: 'written',
        maxScoreText: '3',
        stemLatex: '',
        answerLatex: '',
        analysisLatex: '',
        rubric: [],
        structuredOptions: [],
        optionLayout: 'auto',
        figureSvg: null,
        figureImageKey: null,
      };
      const nextList = [...prev, nextPart];
      const nextSum = analyzePartDrafts(nextList).totalScore;
      setMaxScoreText(String(nextSum));
      return nextList;
    });
  };

  const scalePartsToParentTotal = () => {
    const target = Number(maxScoreText);
    if (!Number.isFinite(target) || target < 0 || partDrafts.length === 0) return;
    const scaled = scalePartScores(partsAnalysis.normalized, target);
    setPartDrafts((prev) =>
      prev.map((p) => ({
        ...p,
        maxScoreText: String(scaled[p.id] ?? p.maxScoreText),
      })),
    );
  };

  const normalizedKps = useMemo(
    () =>
      kpText
        .split(/[,，、\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
    [kpText],
  );

  const isDirty = useMemo(() => {
    if (
      Boolean(partsAnalysis.firstError) ||
      Boolean(rubricAnalysis.firstError) ||
      maxScoreText.trim() === '' ||
      !Number.isFinite(parsedMaxScore) ||
      parsedMaxScore < 0
    ) {
      return true;
    }
    const resolvedMaxScore = hasParts ? partsAnalysis.totalScore : parsedMaxScore;
    const draft: NormalizedQuestionDraft = {
      no: no.trim(),
      kind,
      maxScore: resolvedMaxScore,
      stemLatex: stemLatex.trim(),
      optionsJson: isGraphicChoiceMode ? [] : previewOptions,
      isGraphicChoiceMode,
      optionLayout: kind === 'choice' ? optionLayout : 'auto',
      parts: partsAnalysis.normalized,
      answerLatex: answerLatex.trim(),
      analysisLatex: analysisLatex.trim(),
      figureSvg: figureSvg.trim() || null,
      figureTikz: figureTikz.trim() || null,
      figureCaption: figureCaption.trim() || null,
      figureMode,
      editedFigureFields: editedFigure.current,
      knowledgePoints: normalizedKps,
      rubric: rubricAnalysis.normalized,
    };
    const { dirtyFields } = buildDirtyQuestionPatch(baseQuestion, draft, {
      includeExpectedUpdatedAt: false,
    });
    return dirtyFields.length > 0;
  }, [
    baseQuestion,
    no,
    kind,
    optionLayout,
    isGraphicChoiceMode,
    hasParts,
    partsAnalysis,
    maxScoreText,
    parsedMaxScore,
    stemLatex,
    previewOptions,
    answerLatex,
    analysisLatex,
    figureSvg,
    figureTikz,
    figureCaption,
    figureMode,
    normalizedKps,
    rubricAnalysis,
  ]);

  // 后台重拉（如切回标签页触发 usePaperEvents）带来更新时：
  // 仅当本地无未保存改动时无感同步到最新快照；若已有本地脏草稿，则冻结 baseQuestion 确保保存时触发 412 冲突弹窗
  useEffect(() => {
    if (question.id !== baseQuestionRef.current.id) return;
    if (question.updatedAt === baseQuestionRef.current.updatedAt) return;
    if (!isDirty) {
      syncFormToQuestionSnapshot(question);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [question.id, question.updatedAt]);

  if (editorHandleRef) {
    editorHandleRef.current = {
      questionId: question.id,
      isDirty: () => isDirty,
      discardDraft: () => syncFormToQuestionSnapshot(baseQuestionRef.current),
      saveBeforeMerge: () => saveMutation.mutateAsync({}).then((res) => res.updated),
      saveCurrent: () => saveMutation.mutateAsync({}).then((res) => res.updated),
    };
  }
  useEffect(() => {
    return () => {
      if (editorHandleRef && editorHandleRef.current?.questionId === question.id) {
        editorHandleRef.current = null;
      }
    };
  }, [editorHandleRef, question.id]);

  const stemRows = useMemo(() => estimateTextareaRows(stemLatex, 5, 8, 46), [stemLatex]);
  const answerRows = useMemo(() => estimateTextareaRows(answerLatex, 2, 6, 50), [answerLatex]);

  const addRubricRow = () => {
    if (saveMutation.isPending) return;
    setRubricOpen(true);
    setRubricDrafts((prev) => {
      if (prev.length >= 30) return prev;
      const used = new Set(prev.map((r) => r.id));
      let n = prev.length + 1;
      let candidate = `r-${n}`;
      while (used.has(candidate)) {
        n += 1;
        candidate = `r-${n}`;
      }
      return [...prev, { id: candidate, step: '', pointsText: '2', rule: '' }];
    });
  };

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col overflow-y-auto', !focusLayout && 'lg:grid lg:grid-cols-2 lg:overflow-hidden')}>
      {/* 中栏：LaTeX / SVG 源码编辑 */}
      <div className={cn('shrink-0 min-w-0 border-b border-[var(--border-default)] bg-white p-4 space-y-3', !focusLayout && 'lg:overflow-y-auto lg:border-r lg:border-b-0')}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] pb-2.5">
          <div className="flex items-baseline gap-2 min-w-0">
            <h2
              data-slot="editor-active-question-title"
              className="font-display font-mono-data text-[19px] leading-tight font-bold tracking-tight text-[var(--ink-primary)]"
            >
              第 {no || '?'} 题
            </h2>
            <span className="font-mono-data text-xs text-[var(--ink-muted)]">
              {formatScore(Number.isFinite(parsedMaxScore) ? parsedMaxScore : question.maxScore)} 分 ·{' '}
              {getQuestionKindLabel(kind)}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              title="将当前题拆分为多个小问"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              onClick={() => {
                setSplitDrafts(defaultPaperSplitDrafts(question));
                setSplitFieldErrors({});
                setSplitFormError(undefined);
                setSplitOpen(true);
              }}
            >
              <Scissors className="h-3.5 w-3.5" />
              拆小问
            </Button>
            {nextQuestion && (
              <Button
                size="sm"
                variant="ghost"
                title={`将第 ${question.no} 题与第 ${nextQuestion.no} 题合并`}
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                onClick={() => onRequestMerge([question, nextQuestion])}
              >
                <Merge className="h-3.5 w-3.5" />
                合下题
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              aria-label="从本卷移除本题"
              title="从本卷移除本题"
              className={cn(
                'text-[var(--verdict-wrong)] max-sm:min-h-[40px] max-sm:min-w-[40px]',
                SOLID_FOCUS_RING,
              )}
              onClick={() => {
                setDeleteError(undefined);
                if (!question.updatedAt?.trim()) {
                  deleteVersionRef.current = null;
                  void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
                  push('本题缺少更新时间，正在重新读取试卷，请核对后再操作', 'info');
                  return;
                }
                deleteVersionRef.current = question.updatedAt;
                setDeleteOpen(true);
              }}
              ref={deleteTrigger}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
            <div className="inline-flex items-center">
              <Button
                size="sm"
                variant="primary"
                className={cn(
                  'max-sm:min-h-[40px]',
                  question.questionId && 'rounded-r-none',
                  SOLID_FOCUS_RING,
                )}
                ref={saveButton}
                loading={saveMutation.isPending}
                disabled={forkVariantMutation.isPending}
                onClick={() => saveMutation.mutate({})}
              >
                <Save className="h-3.5 w-3.5" />
                保存本题
              </Button>
              {question.questionId && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label="更多保存方式"
                      title="切换原地勘误同步或另存为本卷独立变式题"
                      disabled={saveMutation.isPending || forkVariantMutation.isPending}
                      className={cn(
                        'max-sm:min-h-[40px] rounded-l-none border-l-0 px-1.5',
                        SOLID_FOCUS_RING,
                      )}
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-60">
                    <DropdownMenuItem onSelect={() => saveMutation.mutate({})}>
                      <Save className="h-3.5 w-3.5" />
                      <div className="flex flex-col">
                        <span>勘误同步（默认）</span>
                        <span className="text-[10.5px] text-[var(--ink-muted)]">
                          同步更新引用此题的所有试卷
                        </span>
                      </div>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => forkVariantMutation.mutate()}>
                      <GitFork className="h-3.5 w-3.5 text-[var(--brand)]" />
                      <div className="flex flex-col">
                        <span>另存为本卷独立变式题</span>
                        <span className="text-[10.5px] text-[var(--ink-muted)]">
                          在题库新建变式，仅将本卷这一题改为引用变式
                        </span>
                      </div>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
          </div>
        </div>

        {question.questionId && (
          <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
            保存、重裁或重绘会同步题库原题、引用试卷和关联错题，已发回答卷中的题干、答案或配图也可能变化。仅改本卷这道题，请在“更多保存方式”中另存变式后再改图。
          </p>
        )}
        <div className="grid grid-cols-3 gap-2">
          <div>
            <label htmlFor={`q-${question.id}-no`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
              题号
            </label>
            <Input
              id={`q-${question.id}-no`}
              value={no}
              onChange={(e) => setNo(e.target.value)}
              className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
            />
          </div>
          <Field label="题型">
            <Select
              aria-label="题型"
              value={kind}
              onChange={(e) => {
                const nextKind = e.target.value as PaperQuestion['kind'];
                setKind(nextKind);
                if (nextKind === 'written') setRubricOpen(true);
              }}
              className={cn('sm:h-8 max-sm:min-h-[40px] sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
            >
              {(Object.entries(QUESTION_KIND_LABEL) as Array<[PaperQuestion['kind'], string]>).map(([k, lbl]) => (
                <option key={k} value={k}>
                  {lbl}
                </option>
              ))}
            </Select>
          </Field>
          <div>
            <div className="mb-1 flex items-center justify-between gap-1">
              <label htmlFor={`q-${question.id}-max-score`} className="block text-[11px] text-[var(--ink-secondary)]">
                {hasParts ? '母题总分（自动汇总）' : '满分'}
              </label>
              {hasParts && Math.abs(Number(maxScoreText) - partsAnalysis.totalScore) > 0.01 && (
                <button
                  type="button"
                  onClick={scalePartsToParentTotal}
                  className="text-[10.5px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
                >
                  等比缩放小问
                </button>
              )}
            </div>
            <Input
              id={`q-${question.id}-max-score`}
              value={maxScoreText}
              onChange={(e) => setMaxScoreText(e.target.value)}
              className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
            />
          </div>
        </div>

        <div>
          <label
            htmlFor={`q-${question.id}-stem`}
            className="mb-1 block text-[11px] font-medium text-[var(--ink-secondary)]"
          >
            {hasParts ? '母题公共题干 LaTeX 源码 *' : '题干 LaTeX 源码 *'}
          </label>
          <Textarea
            id={`q-${question.id}-stem`}
            rows={stemRows}
            value={stemLatex}
            onChange={(e) => setStemLatex(e.target.value)}
            className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
          />
        </div>

        {kind === 'choice' && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-[var(--ink-secondary)]">选项呈现方式</span>
              <div
                role="group"
                aria-label="选择题选项模式"
                className="inline-flex rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-0.5 text-[11px]"
              >
                <button
                  type="button"
                  aria-pressed={!isGraphicChoiceMode}
                  onClick={() => setOptionLayout('auto')}
                  className={cn(
                    'rounded-[3px] px-2 py-0.5 max-sm:min-h-[36px] font-medium transition-colors cursor-pointer',
                    !isGraphicChoiceMode
                      ? 'bg-[var(--brand-tint)] text-[var(--brand)] ring-1 ring-inset ring-[var(--brand-border)]'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  文字/公式选项
                </button>
                <button
                  type="button"
                  aria-pressed={isGraphicChoiceMode}
                  onClick={() => setOptionLayout('in_stem_figure')}
                  className={cn(
                    'rounded-[3px] px-2 py-0.5 max-sm:min-h-[36px] font-medium transition-colors cursor-pointer',
                    isGraphicChoiceMode
                      ? 'bg-[var(--brand-tint)] text-[var(--brand)] ring-1 ring-inset ring-[var(--brand-border)]'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  选项已在配图中
                </button>
              </div>
            </div>

            {isGraphicChoiceMode ? (
              <div
                data-slot="in-stem-figure-answer-picker"
                className="space-y-2 rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-3 py-2.5 text-xs"
              >
                <p className="text-[11px] leading-snug text-[var(--brand-ink)]">
                  图形选项已直接包含在配图中，右栏预览与导出不会在图下方重复显示空壳 A/B/C/D。
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-[var(--ink-secondary)]">快捷选定标准答案：</span>
                  {(['A', 'B', 'C', 'D'] as const).map((key) => {
                    const active = answerLatex.trim().toUpperCase() === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setAnswerLatex(key)}
                        className={cn(
                          'inline-flex h-7 w-9 max-sm:min-h-[40px] max-sm:w-11 items-center justify-center rounded-[4px] border font-mono-data text-xs font-bold transition-colors cursor-pointer',
                          SOLID_FOCUS_RING,
                          active
                            ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand)]'
                            : 'border-[var(--border-default)] bg-white text-[var(--ink-primary)] hover:border-[var(--brand)]',
                        )}
                      >
                        {key}
                      </button>
                    );
                  })}
                </div>
                {pageCount > 0 && (
                  <div className="border-t border-[var(--brand-border)]/70 pt-2 space-y-1.5">
                    <p className="text-[11px] text-[var(--ink-secondary)]">
                      若是四幅独立图标/图形选项，可直接逐项从原卷框选为独立选项图：
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(['A', 'B', 'C', 'D'] as const).map((optKey) => (
                        <button
                          key={optKey}
                          type="button"
                          disabled={optionFigureActionBusy}
                          onClick={() => setRecropOptionTarget({ optionKey: optKey })}
                          className={cn(
                            'inline-flex sm:h-7 max-sm:min-h-[40px] items-center gap-1 rounded-[4px] border border-[var(--brand-border)] bg-white px-2.5 text-[11px] font-medium text-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer disabled:opacity-50',
                            SOLID_FOCUS_RING,
                          )}
                        >
                          <Crop className="h-3 w-3" />
                          框选 {optKey}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-2.5">
                <div>
                  <label htmlFor={`q-${question.id}-options`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
                    选项（每行一个，支持 LaTeX）
                  </label>
                  <Textarea
                    id={`q-${question.id}-options`}
                    rows={4}
                    value={optionsText}
                    onChange={(e) => setOptionsText(e.target.value)}
                    placeholder={'A. $x = 1$\nB. $x = 2$'}
                    className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                  />
                </div>

                {(pageCount > 0 || hasAnyEditableOptionFigure) && (
                  <div
                    data-slot="per-option-figures-editor"
                    className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55 p-2.5 space-y-2"
                  >
                    {hasStemFigure && hasAnyEditableOptionFigure && (
                      <div
                        data-slot="stem-figure-cleanup-banner"
                        className="flex flex-col gap-2 rounded-[5px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/55 px-2.5 py-2 text-[11px] text-[var(--ink-primary)]"
                      >
                        <span className="leading-relaxed">
                          题干仍挂有旧整图，若已拆分为独立选项图可移除避免双图重复展示：
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {pageCount > 0 && (
                            <button
                              type="button"
                              disabled={optionFigureActionBusy}
                              onClick={() => setRecropOpen(true)}
                              className={cn(
                                'inline-flex sm:h-7 max-sm:min-h-[40px] items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--brand-border)] bg-white px-2 text-[11px] font-medium text-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer disabled:opacity-50',
                                SOLID_FOCUS_RING,
                              )}
                            >
                              <Crop className="h-3 w-3" />
                              重框题干图
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={optionFigureActionBusy}
                            onClick={() => clearStemFigureMutation.mutate()}
                            className={cn(
                              'inline-flex sm:h-7 max-sm:min-h-[40px] items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--verdict-wrong-border)] bg-white px-2 text-[11px] font-medium text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)] cursor-pointer disabled:opacity-50',
                              SOLID_FOCUS_RING,
                            )}
                          >
                            <Trash2 className="h-3 w-3" />
                            {clearStemFigureMutation.isPending ? '移除中…' : '移除旧题干整图'}
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-[var(--ink-secondary)]">
                        分选项独立配图（A/B/C/D 各自框图）
                      </span>
                      {hasAnyEditableOptionFigure && (
                        <div
                          role="group"
                          aria-label="图文选项排列方式"
                          className="inline-flex rounded-[4px] border border-[var(--border-default)] bg-white p-0.5 text-[10.5px]"
                        >
                          {(
                            [
                              ['inline-4', '4列', '宽屏、题库与学生端按 4 列并排展示；窄预览栏会自动折为 2×2'],
                              ['grid-2', '2×2', '以 2×2 网格展示各选项配图'],
                              ['auto', '自动', '按选项字数与配图情况自动排布'],
                            ] as const
                          ).map(([val, text, hint]) => (
                            <button
                              key={val}
                              type="button"
                              title={hint}
                              aria-pressed={optionLayout === val}
                              onClick={() => setOptionLayout(val)}
                              className={cn(
                                'inline-flex items-center justify-center rounded-[3px] px-2 py-0.5 max-sm:min-h-[40px] max-sm:px-2.5 max-sm:text-xs font-medium transition-colors cursor-pointer',
                                optionLayout === val
                                  ? 'bg-[var(--brand-tint)] text-[var(--brand)]'
                                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                              )}
                            >
                              {text}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      {editableOptionFigureRows.map((row) => {
                        const hasOptFig = Boolean(row.imageUrl || row.hasSvg);
                        return (
                          <div
                            key={row.key}
                            data-slot="option-figure-editor-row"
                            data-option-key={row.key}
                            className="flex items-center gap-2.5 rounded-[5px] border border-[var(--border-default)] bg-white px-2.5 py-1.5"
                          >
                            <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] bg-[var(--brand-tint)] font-mono-data text-xs font-bold text-[var(--brand-ink)]">
                              {row.key}
                            </span>
                            <OptionFigureThumbnail
                              imageUrl={row.imageUrl}
                              figureSvg={row.figureSvg}
                              optionKey={row.key}
                            />
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-xs font-medium text-[var(--ink-primary)]">
                                选项 {row.key}
                              </p>
                              <p className="truncate text-[10.5px] text-[var(--ink-muted)]">
                                {row.imageUrl ? '独立原图' : row.hasSvg ? '矢量配图' : '未配图'}
                              </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {pageCount > 0 && (
                                <button
                                  type="button"
                                  data-option-recrop-key={row.key}
                                  disabled={optionFigureActionBusy}
                                  aria-label={`${hasOptFig ? '重框' : '框选'}选项 ${row.key} 配图`}
                                  onClick={() => setRecropOptionTarget({ optionKey: row.key })}
                                  className={cn(
                                    'inline-flex sm:h-7 max-sm:min-h-[40px] shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-2.5 text-[11px] font-medium text-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer disabled:opacity-50',
                                    SOLID_FOCUS_RING,
                                  )}
                                >
                                  <Crop className="h-3 w-3" />
                                  {hasOptFig ? '重框' : '框选配图'}
                                </button>
                              )}
                              {hasOptFig && (
                                <button
                                  type="button"
                                  disabled={optionFigureActionBusy}
                                  aria-label={`清除选项 ${row.key} 配图`}
                                  onClick={() =>
                                    clearOptionFigureMutation.mutate({ optionKey: row.key })
                                  }
                                  className={cn(
                                    'inline-flex sm:h-7 max-sm:min-h-[40px] shrink-0 items-center justify-center gap-0.5 whitespace-nowrap rounded-[4px] border border-[var(--border-default)] bg-white px-2.5 text-[11px] text-[var(--ink-secondary)] hover:border-[var(--verdict-wrong-border)] hover:text-[var(--verdict-wrong)] cursor-pointer disabled:opacity-50',
                                    SOLID_FOCUS_RING,
                                  )}
                                >
                                  <X className="h-3 w-3" />
                                  <span>清除</span>
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* 复合大题小问（parts[]）原生结构化编辑区 */}
        <section
          aria-label="复合小问编辑区"
          data-slot="composite-parts-editor"
          className="border-t border-[var(--border-default)] pt-3 space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs">
              <span className="font-semibold text-[var(--ink-primary)]">复合小问</span>
              {hasParts && (
                <Badge tone="info">
                  {partDrafts.length} 小问 · 合计 {formatScore(partsAnalysis.totalScore)} 分
                </Badge>
              )}
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={partDrafts.length >= 20 || saveMutation.isPending}
              onClick={addPartRow}
              className={cn('sm:h-6 max-sm:min-h-[40px] px-2 text-[11px]', SOLID_FOCUS_RING)}
            >
              <Plus className="h-3 w-3" />
              添加小问
            </Button>
          </div>

          {hasParts && partsAnalysis.firstError && (
            <div
              role="alert"
              className="flex items-center gap-1.5 rounded-[4px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2.5 py-1.5 text-[11px] text-[var(--verdict-wrong)]"
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{partsAnalysis.firstError}</span>
            </div>
          )}

          {hasParts && (
            <div className="divide-y divide-[var(--border-default)] border-t border-[var(--border-default)]">
              {partDrafts.map((part, idx) => (
                <div
                  key={part.id}
                  id={`part-editor-${part.id}`}
                  data-part-editor-id={part.id}
                  className={cn(
                    'py-3 space-y-2 transition-colors',
                    highlightedPartId === part.id && 'bg-[var(--brand-tint)]/55 px-2 -mx-2 rounded-[4px]',
                  )}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      aria-label={`小问 ${idx + 1} 编号`}
                      value={part.partNo}
                      onChange={(e) =>
                        setPartDrafts((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, partNo: e.target.value } : x)),
                        )
                      }
                      className={cn('sm:h-7 w-20 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                    />
                    <Select
                      aria-label={`小问 ${part.partNo} 题型`}
                      value={part.kind}
                      onChange={(e) =>
                        setPartDrafts((prev) =>
                          prev.map((x, i) =>
                            i === idx ? { ...x, kind: e.target.value as QuestionPart['kind'] } : x,
                          ),
                        )
                      }
                      className={cn('sm:h-7 w-24 max-sm:min-h-[40px] sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                    >
                      {(Object.entries(QUESTION_KIND_LABEL) as Array<[PaperQuestion['kind'], string]>).map(
                        ([k, lbl]) => (
                          <option key={k} value={k}>
                            {lbl}
                          </option>
                        ),
                      )}
                    </Select>
                    <div className="flex items-center gap-1">
                      <Input
                        aria-label={`小问 ${part.partNo} 分值`}
                        type="number"
                        inputMode="decimal"
                        min="0"
                        step="0.5"
                        value={part.maxScoreText}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setPartDrafts((prev) => {
                            const updated = prev.map((x, i) =>
                              i === idx ? { ...x, maxScoreText: nextVal } : x,
                            );
                            setMaxScoreText(String(analyzePartDrafts(updated).totalScore));
                            return updated;
                          });
                        }}
                        className={cn(
                          'sm:h-7 w-20 max-sm:min-h-[40px] px-2 text-right font-mono-data sm:text-xs max-sm:text-[16px] [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none',
                          SOLID_FOCUS_RING,
                        )}
                      />
                      <span className="text-[11px] text-[var(--ink-muted)]">分</span>
                    </div>
                    <button
                      type="button"
                      aria-label={`删除小问 ${part.partNo}`}
                      onClick={() =>
                        setPartDrafts((prev) => {
                          const updated = prev.filter((_, i) => i !== idx);
                          if (updated.length > 0) {
                            setMaxScoreText(String(analyzePartDrafts(updated).totalScore));
                          }
                          return updated;
                        })
                      }
                      className={cn(
                        'ml-auto inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded-[4px] p-1 text-[var(--ink-muted)] hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)] cursor-pointer',
                        SOLID_FOCUS_RING,
                      )}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <Textarea
                    aria-label={`小问 ${part.partNo} 题干`}
                    rows={2}
                    value={part.stemLatex}
                    onChange={(e) =>
                      setPartDrafts((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, stemLatex: e.target.value } : x)),
                      )
                    }
                    placeholder={`输入第 ${part.partNo} 问设问内容（不再重复抄母题公共条件）…`}
                    className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                  />
                  {(part.kind === 'choice' || part.structuredOptions.length > 0) &&
                    (pageCount > 0 ||
                      part.structuredOptions.some(
                        (o) => Boolean(o.figureImageKey?.trim() || o.figureSvg?.trim()),
                      )) && (() => {
                      const partOptRows =
                        part.structuredOptions.length > 0
                          ? part.structuredOptions.map((o) => ({
                              key: o.key.trim().toUpperCase(),
                              figureSvg: o.figureSvg ?? null,
                              figureImageKey: o.figureImageKey ?? null,
                            }))
                          : (['A', 'B', 'C', 'D'] as const).map((k) => ({
                              key: k,
                              figureSvg: null,
                              figureImageKey: null,
                            }));
                      const partHasAnyOptFig = partOptRows.some(
                        (o) => Boolean(o.figureImageKey?.trim() || (o.figureSvg?.trim() && sanitizeSvgClient(o.figureSvg))),
                      );
                      return (
                        <div
                          data-slot="part-option-figures-editor"
                          data-part-id={part.id}
                          className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55 p-2.5 space-y-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] font-medium text-[var(--ink-secondary)]">
                              小问 {part.partNo} 分选项独立配图
                            </span>
                            {partHasAnyOptFig && (
                              <div
                                role="group"
                                aria-label={`小问 ${part.partNo} 图文选项排列方式`}
                                className="inline-flex rounded-[4px] border border-[var(--border-default)] bg-white p-0.5 text-[10.5px]"
                              >
                                {(
                                  [
                                    ['inline-4', '4列', '宽屏、题库与学生端按 4 列并排展示；窄预览栏会自动折为 2×2'],
                                    ['grid-2', '2×2', '以 2×2 网格展示各选项配图'],
                                    ['auto', '自动', '按选项字数与配图情况自动排布'],
                                  ] as const
                                ).map(([val, text, hint]) => (
                                  <button
                                    key={val}
                                    type="button"
                                    title={hint}
                                    aria-pressed={part.optionLayout === val}
                                    onClick={() =>
                                      setPartDrafts((prev) =>
                                        prev.map((x, i) =>
                                          i === idx ? { ...x, optionLayout: val } : x,
                                        ),
                                      )
                                    }
                                    className={cn(
                                      'inline-flex items-center justify-center rounded-[3px] px-2 py-0.5 max-sm:min-h-[40px] max-sm:px-2.5 max-sm:text-xs font-medium transition-colors cursor-pointer',
                                      part.optionLayout === val
                                        ? 'bg-[var(--brand-tint)] text-[var(--brand)]'
                                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                                    )}
                                  >
                                    {text}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                          <div className="space-y-1.5">
                            {partOptRows.map((row) => {
                              const rowImageUrl = row.figureImageKey
                                ? api.paperQuestionOptionFigureUrl(
                                    paperId,
                                    question.id,
                                    row.key,
                                    row.figureImageKey,
                                    part.id,
                                  )
                                : null;
                              const rowHasSvg = Boolean(
                                row.figureSvg?.trim() && sanitizeSvgClient(row.figureSvg),
                              );
                              const rowHasFig = Boolean(rowImageUrl || rowHasSvg);
                              return (
                                <div
                                  key={`${part.id}-${row.key}`}
                                  data-slot="part-option-figure-row"
                                  data-part-id={part.id}
                                  data-option-key={row.key}
                                  className="flex items-center gap-2.5 rounded-[5px] border border-[var(--border-default)] bg-white px-2.5 py-1.5"
                                >
                                  <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] bg-[var(--brand-tint)] font-mono-data text-xs font-bold text-[var(--brand-ink)]">
                                    {row.key}
                                  </span>
                                  <OptionFigureThumbnail
                                    imageUrl={rowImageUrl}
                                    figureSvg={row.figureSvg}
                                    optionKey={row.key}
                                  />
                                  <div className="min-w-0 flex-1">
                                    <p className="truncate text-xs font-medium text-[var(--ink-primary)]">
                                      {part.partNo} 选项 {row.key}
                                    </p>
                                    <p className="truncate text-[10.5px] text-[var(--ink-muted)]">
                                      {rowImageUrl ? '独立原图' : rowHasSvg ? '矢量配图' : '未配图'}
                                    </p>
                                  </div>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    {pageCount > 0 && (
                                      <button
                                        type="button"
                                        disabled={optionFigureActionBusy}
                                        aria-label={`${rowHasFig ? '重框' : '框选'}小问 ${part.partNo} 选项 ${row.key} 配图`}
                                        onClick={() =>
                                          setRecropOptionTarget({
                                            optionKey: row.key,
                                            partId: part.id,
                                            partNo: part.partNo,
                                          })
                                        }
                                        className={cn(
                                          'inline-flex sm:h-7 max-sm:min-h-[40px] shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-2.5 text-[11px] font-medium text-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer disabled:opacity-50',
                                          SOLID_FOCUS_RING,
                                        )}
                                      >
                                        <Crop className="h-3 w-3" />
                                        {rowHasFig ? '重框' : '框选配图'}
                                      </button>
                                    )}
                                    {rowHasFig && (
                                      <button
                                        type="button"
                                        disabled={optionFigureActionBusy}
                                        aria-label={`清除小问 ${part.partNo} 选项 ${row.key} 配图`}
                                        onClick={() =>
                                          clearOptionFigureMutation.mutate({
                                            optionKey: row.key,
                                            partId: part.id,
                                            partNo: part.partNo,
                                          })
                                        }
                                        className={cn(
                                          'inline-flex sm:h-7 max-sm:min-h-[40px] shrink-0 items-center justify-center gap-0.5 whitespace-nowrap rounded-[4px] border border-[var(--border-default)] bg-white px-2.5 text-[11px] text-[var(--ink-secondary)] hover:border-[var(--verdict-wrong-border)] hover:text-[var(--verdict-wrong)] cursor-pointer disabled:opacity-50',
                                          SOLID_FOCUS_RING,
                                        )}
                                      >
                                        <X className="h-3 w-3" />
                                        <span>清除</span>
                                      </button>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label
                        htmlFor={`q-${question.id}-part-${part.id}-answer`}
                        className="block text-[11px] text-[var(--ink-secondary)]"
                      >
                        小问参考答案
                      </label>
                      <Textarea
                        id={`q-${question.id}-part-${part.id}-answer`}
                        aria-label={`小问 ${part.partNo} 参考答案`}
                        rows={2}
                        value={part.answerLatex}
                        onChange={(e) =>
                          setPartDrafts((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, answerLatex: e.target.value } : x)),
                          )
                        }
                        placeholder="输入本小问参考答案（支持 LaTeX）"
                        className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                      />
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor={`q-${question.id}-part-${part.id}-analysis`}
                        className="block text-[11px] text-[var(--ink-secondary)]"
                      >
                        小问解析要点
                      </label>
                      <Textarea
                        id={`q-${question.id}-part-${part.id}-analysis`}
                        aria-label={`小问 ${part.partNo} 解析`}
                        rows={2}
                        value={part.analysisLatex}
                        onChange={(e) =>
                          setPartDrafts((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, analysisLatex: e.target.value } : x)),
                          )
                        }
                        placeholder="输入本小问解析要点（可选）"
                        className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <div>
          <div className="mb-1 flex flex-wrap items-center justify-between gap-1.5">
            <label htmlFor={`q-${question.id}-answer`} className="block text-[11px] text-[var(--ink-secondary)]">
              参考答案 LaTeX
            </label>
            <div className="flex flex-wrap items-center gap-1.5">
              {baseQuestion.answerSource === 'ai_generated' && (
                <span
                  data-slot="ai-answer-source-badge"
                  className="inline-flex items-center rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--brand-ink)]"
                >
                  AI 拟答 · 待确认
                </span>
              )}
              {(baseQuestion.answerSource === 'ai_generated' ||
                ((!baseQuestion.answerSource || baseQuestion.answerSource === 'none') &&
                  Boolean(
                    answerLatex.trim() || partDrafts.some((p) => p.answerLatex.trim()),
                  ))) && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={
                    confirmAnswerMutation.isPending ||
                    saveMutation.isPending ||
                    !(answerLatex.trim() || partDrafts.some((p) => p.answerLatex.trim()))
                  }
                  onClick={() => setConfirmAnswerOpen(true)}
                  className={cn('sm:h-6 max-sm:min-h-[40px] px-2 text-[11px]', SOLID_FOCUS_RING)}
                >
                  <Check className="h-3 w-3 text-[var(--verdict-correct)]" />
                  确认参考答案
                </Button>
              )}
            </div>
          </div>
          {reverifyNotice && (
            <div
              role="status"
              data-slot="answer-reverify-notice"
              className="mb-1.5 flex items-center justify-between gap-2 rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-2.5 py-1.5 text-[11px] text-[var(--ink-primary)]"
            >
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--verdict-review)]" />
                {reverifyNotice}
              </span>
              <button
                type="button"
                aria-label="关闭核对提醒"
                onClick={() => setReverifyNotice(null)}
                className="shrink-0 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
          <Textarea
            id={`q-${question.id}-answer`}
            rows={answerRows}
            value={answerLatex}
            onChange={(e) => setAnswerLatex(e.target.value)}
            className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
          />
        </div>

        <div>
          <label htmlFor={`q-${question.id}-analysis`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
            解析 LaTeX
          </label>
          <Textarea
            id={`q-${question.id}-analysis`}
            rows={3}
            value={analysisLatex}
            onChange={(e) => setAnalysisLatex(e.target.value)}
            className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
          />
        </div>

        <div>
          <label htmlFor={`q-${question.id}-kp`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
            知识点标签（逗号分隔）
          </label>
          <Input
            id={`q-${question.id}-kp`}
            value={kpText}
            onChange={(e) => setKpText(e.target.value)}
            placeholder="二次根式, 因式分解, 勾股定理"
            className={cn('sm:h-8 max-sm:min-h-[40px] sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
          />
        </div>

        {/* 采分点（Rubric）编辑区：解答题默认展开，客观题可按需折叠/添加 */}
        <section
          aria-label="采分点编辑区"
          className="border-t border-[var(--border-default)] pt-3 space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={rubricOpen}
              onClick={() => setRubricOpen((v) => !v)}
              className={cn(
                'inline-flex max-sm:min-h-[40px] items-center gap-1.5 rounded-[3px] text-xs font-medium text-[var(--ink-primary)] hover:text-[var(--brand)] cursor-pointer',
                SOLID_FOCUS_RING,
              )}
            >
              <ChevronRight
                className={`h-3.5 w-3.5 text-[var(--ink-muted)] transition-transform duration-150 ${
                  rubricOpen ? 'rotate-90' : ''
                }`}
              />
              <ListChecks className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
              <span>采分点（Rubric）</span>
              {rubricDrafts.length > 0 && <Badge tone="neutral">{rubricDrafts.length} 步</Badge>}
            </button>
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`font-mono-data text-[11px] ${
                  rubricSumMismatch
                    ? 'font-semibold text-[var(--verdict-review)]'
                    : 'text-[var(--ink-secondary)]'
                }`}
              >
                采分点合计 {formatScore(rubricSum)} 分 / 本题满分{' '}
                {formatScore(Number.isFinite(parsedMaxScore) ? parsedMaxScore : question.maxScore)} 分
              </span>
              <Button
                size="sm"
                variant="secondary"
                disabled={rubricDrafts.length >= 30 || saveMutation.isPending}
                onClick={addRubricRow}
                className={cn('sm:h-6 max-sm:min-h-[40px] px-2 text-[11px]', SOLID_FOCUS_RING)}
              >
                <Plus className="h-3 w-3" />
                添加采分点
              </Button>
            </div>
          </div>

          {rubricAnalysis.firstError && (
            <div
              role="alert"
              className="flex items-center gap-1.5 rounded-[6px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2.5 py-1.5 text-[11px] text-[var(--verdict-wrong)]"
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{rubricAnalysis.firstError}</span>
            </div>
          )}

          {rubricSumMismatch && (
            <div
              role="status"
              className="flex items-center gap-1.5 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-2.5 py-1.5 text-[11px] text-[var(--verdict-review)]"
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>
                采分点合计（{formatScore(rubricSum)} 分）与本题满分（
                {formatScore(parsedMaxScore)} 分）不一致，可核对分值，仍可直接保存。
              </span>
            </div>
          )}

          {rubricOpen && (
            <div className="pt-0.5">
              {rubricDrafts.length === 0 ? (
                <p className="rounded-[6px] border border-dashed border-[var(--border-default)] px-3 py-2 text-[11px] text-[var(--ink-muted)]">
                  暂未设置采分点。点击「添加采分点」可拆解解答题步骤分，AI 阅卷将逐项输出过程分。
                </p>
              ) : (
                <div className="divide-y divide-[var(--border-default)] border-t border-[var(--border-default)]">
                  {rubricDrafts.map((row, idx) => (
                    <div
                      key={row.id}
                      className={`py-2.5 space-y-1.5 ${
                        rubricAnalysis.invalidRowIndices.has(idx)
                          ? 'border-l-2 border-l-[var(--verdict-wrong)] pl-2'
                          : ''
                      }`}
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="w-5 shrink-0 font-mono-data text-[11px] text-[var(--ink-muted)]">
                          {idx + 1}.
                        </span>
                        <Input
                          aria-label={`采分点 ${idx + 1} 步骤描述`}
                          disabled={saveMutation.isPending}
                          value={row.step}
                          onChange={(e) =>
                            setRubricDrafts((prev) =>
                              prev.map((x, i) => (i === idx ? { ...x, step: e.target.value } : x)),
                            )
                          }
                          placeholder="步骤描述（支持 $LaTeX$，如：列出判别式 $\Delta \ge 0$）"
                          className={cn('sm:h-7 max-sm:min-h-[40px] flex-1 sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                        />
                        <div className="flex items-center gap-1 shrink-0">
                          <Input
                            aria-label={`采分点 ${idx + 1} 分值`}
                            disabled={saveMutation.isPending}
                            type="number"
                            min="0"
                            step="0.01"
                            value={row.pointsText}
                            onChange={(e) =>
                              setRubricDrafts((prev) =>
                                prev.map((x, i) => (i === idx ? { ...x, pointsText: e.target.value } : x)),
                              )
                            }
                            className={cn('sm:h-7 max-sm:min-h-[40px] w-16 text-right font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                          />
                          <span className="text-[11px] text-[var(--ink-muted)]">分</span>
                        </div>
                        <button
                          type="button"
                          disabled={saveMutation.isPending}
                          aria-label={`删除采分点 ${idx + 1}`}
                          onClick={() => setRubricDrafts((prev) => prev.filter((_, i) => i !== idx))}
                          className={cn(
                            'inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--verdict-wrong)] disabled:opacity-40 cursor-pointer',
                            SOLID_FOCUS_RING,
                          )}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <div className="pl-6">
                        <Input
                          aria-label={`采分点 ${idx + 1} 判分细则`}
                          disabled={saveMutation.isPending}
                          value={row.rule}
                          onChange={(e) =>
                            setRubricDrafts((prev) =>
                              prev.map((x, i) => (i === idx ? { ...x, rule: e.target.value } : x)),
                            )
                          }
                          placeholder="判分细则（可选，如：等价变形即可给分，漏等号扣 1 分）"
                          className={cn('sm:h-7 max-sm:min-h-[40px] sm:text-[11px] max-sm:text-[16px]', SOLID_FOCUS_RING)}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        <details className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2.5 text-xs">
          <summary
            className={cn(
              'cursor-pointer rounded-[3px] font-medium text-[var(--ink-primary)] max-sm:py-2',
              SOLID_FOCUS_RING,
            )}
          >
            重绘矢量配图源码（SVG / TikZ，不抠脏图）
          </summary>
          <div className="mt-2.5 space-y-2">
            <div>
              <label htmlFor={`q-${question.id}-fig-caption`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
                图注（可选）
              </label>
              <Input
                id={`q-${question.id}-fig-caption`}
                value={figureCaption}
                onChange={(e) => {
                  editedFigure.current.add('figureCaption');
                  setFigureCaption(e.target.value);
                }}
                className={cn('sm:h-7 max-sm:min-h-[40px] bg-white sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
              />
            </div>
            <div>
              <label htmlFor={`q-${question.id}-fig-svg`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
                SVG 矢量源码（网页渲染）
              </label>
              <Textarea
                id={`q-${question.id}-fig-svg`}
                rows={4}
                value={figureSvg}
                onChange={(e) => {
                  editedFigure.current.add('figureSvg');
                  setFigureSvg(e.target.value);
                }}
                placeholder="<svg viewBox='0 0 240 160' ...>...</svg>"
                className={cn('bg-white font-mono-data sm:text-[11px] max-sm:text-[16px]', SOLID_FOCUS_RING)}
              />
            </div>
            <div>
              <label htmlFor={`q-${question.id}-fig-tikz`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
                TikZ 源码（导出 .tex 使用）
              </label>
              <Textarea
                id={`q-${question.id}-fig-tikz`}
                rows={3}
                value={figureTikz}
                onChange={(e) => {
                  editedFigure.current.add('figureTikz');
                  setFigureTikz(e.target.value);
                }}
                placeholder="\begin{tikzpicture}...\end{tikzpicture}"
                className={cn('bg-white font-mono-data sm:text-[11px] max-sm:text-[16px]', SOLID_FOCUS_RING)}
              />
            </div>
          </div>
        </details>
      </div>

      {/* 右栏：单页纸面 KaTeX + 矢量图实时预览（无框套框） */}
      <EditorPreview focus={focusLayout}>
        <Card className="divide-y divide-[var(--border-default)]">
          <div className="space-y-3 p-5">
            <div className="flex items-center justify-between border-b border-[var(--border-default)] pb-2.5">
              <span className="font-mono-data text-[18px] leading-snug font-bold text-[var(--ink-primary)]">
                第 {no || '?'} 题（{formatScore(Number.isFinite(parsedMaxScore) ? parsedMaxScore : question.maxScore)} 分）
              </span>
              <Badge tone="neutral">{getQuestionKindLabel(kind)}</Badge>
            </div>

            <CompositeQuestionView
              stemLatex={stemLatex}
              emptyStemFallback="在左侧输入题干 LaTeX 即时渲染…"
              paperId={paperId}
              paperQuestionId={question.id}
              questionId={question.questionId}
              figureImageUrl={
                question.figureImageKey
                  ? api.paperQuestionFigureUrl(paperId, question.id, question.figureImageKey)
                  : null
              }
              figureSvg={figureSvg}
              figureMode={figureMode}
              figureKind={figureKind}
              figureCaption={figureCaption}
              onFigureModeChange={(nextMode) => {
                editedFigure.current.add('figureMode');
                setFigureMode(nextMode);
                figureModeMutation.mutate(nextMode);
              }}
              structuredOptions={kind !== 'choice' || isGraphicChoiceMode ? [] : previewStructuredOptions}
              optionsJson={kind !== 'choice' || isGraphicChoiceMode ? [] : previewOptions}
              optionLayout={kind === 'choice' ? optionLayout : 'auto'}
              parts={partsAnalysis.normalized}
              showPartAnswers
              showPartRubric
              figureActions={
                <div className="flex flex-wrap items-center gap-2">
                  {pageCount > 0 && (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setRecropOpen(true)}
                      className={cn(
                        'max-sm:min-h-[40px] border-[var(--brand-border)] bg-[var(--brand-tint)]/65 text-[var(--brand)] hover:bg-[var(--brand-tint)]',
                        SOLID_FOCUS_RING,
                      )}
                    >
                      <Crop className="h-3.5 w-3.5" />
                      {question.figureImageKey || figureSvg.trim() ? '重框配图' : '从原卷框选配图'}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="secondary"
                    ref={redrawTrigger}
                    disabled={redraws.pending.includes(question.id)}
                    onClick={() => setRedrawOpen(true)}
                    className={cn(
                      'max-sm:min-h-[40px] border-[var(--brand-border)] bg-[var(--bg-surface)] text-[var(--brand-ink)] hover:border-[var(--brand)] hover:bg-[var(--brand-tint)]',
                      SOLID_FOCUS_RING,
                    )}
                  >
                    <Sparkles className="h-3.5 w-3.5 text-[var(--brand)]" />
                    AI 矢量重绘
                  </Button>
                </div>
              }
            />
          </div>

          {(answerLatex || analysisLatex) && (
            <div className="space-y-3 p-5 text-xs">
              {answerLatex && (
                <div className="border-l-2 border-[var(--verdict-correct)] pl-3 space-y-1">
                  <p className="font-semibold text-[var(--verdict-correct)]">
                    {hasParts ? '母题汇总答案' : '参考答案'}
                  </p>
                  <MathText text={answerLatex} />
                </div>
              )}

              {analysisLatex && (
                <div className="border-l-2 border-[var(--brand-border)] pl-3 space-y-1">
                  <p className="font-semibold text-[var(--ink-secondary)]">
                    {hasParts ? '母题总解析' : '解析'}
                  </p>
                  <MathText text={analysisLatex} />
                </div>
              )}
            </div>
          )}

          {previewRubric.length > 0 && (
            <div className="text-xs">
              <div className="flex items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-5 py-2.5">
                <span className="font-semibold text-[var(--ink-primary)]">采分点明细（Rubric）</span>
                <span
                  className={`font-mono-data text-[11px] ${
                    rubricSumMismatch ? 'text-[var(--verdict-review)] font-semibold' : 'text-[var(--ink-muted)]'
                  }`}
                >
                  合计 {formatScore(rubricSum)} / {formatScore(Number.isFinite(parsedMaxScore) ? parsedMaxScore : question.maxScore)} 分
                </span>
              </div>
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[11px] text-[var(--ink-secondary)]">
                  <tr>
                    <th className="px-5 py-1.5">步骤</th>
                    <th className="px-3 py-1.5 w-16 text-right">分值</th>
                    <th className="px-5 py-1.5">判分细则</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-default)]">
                  {previewRubric.map((row, idx) => (
                    <tr key={row.id}>
                      <td className="px-5 py-2 text-[var(--ink-primary)]">
                        <span className="mr-1.5 font-mono-data text-[11px] text-[var(--ink-muted)]">
                          {idx + 1}.
                        </span>
                        <MathText text={row.step} />
                      </td>
                      <td className="px-3 py-2 text-right font-mono-data font-medium text-[var(--ink-primary)] whitespace-nowrap">
                        {formatScore(row.points)} 分
                      </td>
                      <td className="px-5 py-2 text-[var(--ink-secondary)]">
                        {row.rule ? <MathText text={row.rule} /> : <span className="text-[var(--ink-muted)]">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </EditorPreview>

      <ConfirmDialog
        open={deleteOpen}
        onCloseAutoFocus={(event) => {
          if (deleteMutation.isSuccess) return;
          const trigger = deleteTrigger.current;
          if (trigger?.isConnected && !trigger.disabled) {
            event.preventDefault();
            trigger.focus({ preventScroll: true });
          }
        }}
        onOpenChange={(v) => {
          if (!v && (deleteMutation.isPending || deleteLock.locked)) return;
          setDeleteOpen(v);
          if (!v) {
            setDeleteError(undefined);
            deleteVersionRef.current = null;
          }
        }}
        title={`从本卷移除第 ${question.no} 题？`}
        description="只移除本卷编排中的这道题及其卷内文件，题库原题和其他试卷保留。"
        confirmLabel="确认移除"
        loading={deleteMutation.isPending || deleteLock.locked}
        error={deleteError}
        onConfirm={() => {
          const expectedVersion = deleteVersionRef.current;
          if (!expectedVersion || expectedVersion !== question.updatedAt) {
            setDeleteOpen(false);
            setDeleteError(undefined);
            deleteVersionRef.current = null;
            push('本题内容已变更或已重新关联，未执行移除。正在重新加载最新题面，请核对后再决定。', 'info');
            void onStaleReload();
            return;
          }
          setDeleteError(undefined);
          deleteLock.trigger(() => deleteMutation.mutate(expectedVersion));
        }}
      />

      {/* 原地拆题弹窗 */}
      <ModalDialog
        open={splitOpen}
        preventClose={splitMutation.isPending || splitLock.locked}
        onOpenChange={(open) => {
          if (!open && (splitMutation.isPending || splitLock.locked)) return;
          setSplitOpen(open);
          if (!open) {
            setSplitFieldErrors({});
            setSplitFormError(undefined);
          }
        }}
        title={`原地拆题 · 第 ${question.no} 题`}
        description="将大题拆为多个独立小问，题号紧邻插入并自动重建整卷 LaTeX。"
        widthClass="max-w-2xl"
        footer={
          <DialogActionBar error={splitFormError}>
            <Button
              variant="secondary"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              disabled={splitMutation.isPending || splitLock.locked}
              onClick={() => {
                setSplitOpen(false);
                setSplitFieldErrors({});
                setSplitFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="paper-split-form"
              variant="brand"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              loading={splitMutation.isPending || splitLock.locked}
            >
              确认拆分为 {splitDrafts.length} 题
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="paper-split-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (splitLock.lockedRef.current) return;
            const errors: Record<string, string> = {};
            let firstInvalidId: string | null = null;
            const recordErr = (key: string, elId: string, msg: string) => {
              if (!errors[key]) errors[key] = msg;
              if (!firstInvalidId) firstInvalidId = elId;
            };
            const parts: Array<{ no: string; maxScore: number; stemLatex: string; answerLatex: string }> = [];
            splitDrafts.forEach((d, idx) => {
              const qNo = d.no.trim();
              const ms = Number(d.maxScore);
              const stem = d.stemLatex.trim();
              if (!qNo) recordErr(`${idx}:no`, `paper-split-${idx}-no`, '请填写小问题号');
              if (!Number.isFinite(ms) || ms <= 0) {
                recordErr(`${idx}:maxScore`, `paper-split-${idx}-max`, '满分须大于 0');
              }
              if (!stem) recordErr(`${idx}:stem`, `paper-split-${idx}-stem`, '请填写小问题干 LaTeX');
              parts.push({
                no: qNo,
                maxScore: ms,
                stemLatex: stem,
                answerLatex: d.answerLatex.trim(),
              });
            });
            setSplitFieldErrors(errors);
            setSplitFormError(undefined);
            if (firstInvalidId) {
              const targetId = firstInvalidId;
              window.setTimeout(() => document.getElementById(targetId)?.focus(), 0);
              return;
            }
            splitLock.trigger(() => splitMutation.mutate(parts));
          }}
          className="space-y-3"
        >
          {splitDrafts.map((d, idx) => (
            <div key={idx} className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 p-3 space-y-2">
              <div className="flex items-start gap-2">
                <div className="flex-1">
                  <Field
                    id={`paper-split-${idx}-no`}
                    label={`小问 ${idx + 1} 题号`}
                    required
                    error={splitFieldErrors[`${idx}:no`]}
                  >
                    <Input
                      value={d.no}
                      onChange={(e) => {
                        setSplitDrafts((prev) => prev.map((x, i) => (i === idx ? { ...x, no: e.target.value } : x)));
                        setSplitFieldErrors((prev) => {
                          if (!prev[`${idx}:no`]) return prev;
                          const next = { ...prev };
                          delete next[`${idx}:no`];
                          return next;
                        });
                      }}
                      className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                    />
                  </Field>
                </div>
                <div className="w-24">
                  <Field
                    id={`paper-split-${idx}-max`}
                    label="满分"
                    required
                    error={splitFieldErrors[`${idx}:maxScore`]}
                  >
                    <Input
                      type="number"
                      min="0.01"
                      step="0.01"
                      value={d.maxScore}
                      onChange={(e) => {
                        setSplitDrafts((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, maxScore: e.target.value } : x)),
                        );
                        setSplitFieldErrors((prev) => {
                          if (!prev[`${idx}:maxScore`]) return prev;
                          const next = { ...prev };
                          delete next[`${idx}:maxScore`];
                          return next;
                        });
                      }}
                      className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                    />
                  </Field>
                </div>
                {splitDrafts.length > 2 && (
                  <button
                    type="button"
                    aria-label={`移除小问 ${idx + 1}`}
                    onClick={() => {
                      setSplitDrafts((prev) => prev.filter((_, i) => i !== idx));
                      setSplitFieldErrors({});
                    }}
                    className={cn(
                      'mt-6 inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded p-1 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer',
                      SOLID_FOCUS_RING,
                    )}
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
              <Field
                id={`paper-split-${idx}-stem`}
                label="小问题干 LaTeX"
                required
                error={splitFieldErrors[`${idx}:stem`]}
              >
                <Textarea
                  rows={2}
                  value={d.stemLatex}
                  onChange={(e) => {
                    setSplitDrafts((prev) =>
                      prev.map((x, i) => (i === idx ? { ...x, stemLatex: e.target.value } : x)),
                    );
                    setSplitFieldErrors((prev) => {
                      if (!prev[`${idx}:stem`]) return prev;
                      const next = { ...prev };
                      delete next[`${idx}:stem`];
                      return next;
                    });
                  }}
                  className={cn('font-mono-data sm:text-xs max-sm:text-[16px] bg-white', SOLID_FOCUS_RING)}
                />
              </Field>
              <Field label="参考答案（可选）">
                <Input
                  value={d.answerLatex}
                  onChange={(e) =>
                    setSplitDrafts((prev) =>
                      prev.map((x, i) => (i === idx ? { ...x, answerLatex: e.target.value } : x)),
                    )
                  }
                  className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px] bg-white', SOLID_FOCUS_RING)}
                />
              </Field>
            </div>
          ))}
          <Button
            size="sm"
            variant="secondary"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            disabled={splitDrafts.length >= 10}
            onClick={() => {
              const base = question.no.replace(/[（(]\d+[)）]$/, '');
              setSplitDrafts((prev) => [
                ...prev,
                { no: `${base}(${prev.length + 1})`, maxScore: '2', stemLatex: '', answerLatex: '' },
              ]);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            再加 1 道小问
          </Button>
        </form>
      </ModalDialog>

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
              };
              baseQuestionRef.current = next;
              return next;
            });
            queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) =>
              prev
                ? {
                    ...prev,
                    questions: prev.questions.map((q) => (q.id === updated.id ? updated : q)),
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
      {/* 显式确认参考答案弹窗（与普通保存解耦） */}
      <ModalDialog
        open={confirmAnswerOpen}
        onOpenChange={setConfirmAnswerOpen}
        title={`确认第 ${no || question.no} 题参考答案`}
        description="确认后将把本题参考答案来源标记为「教师审定」，后续 AI 阅卷将以该答案作为正式标准。"
        widthClass="max-w-xl"
        footer={
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={confirmAnswerMutation.isPending}
              onClick={() => setConfirmAnswerOpen(false)}
            >
              取消
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={confirmAnswerMutation.isPending}
              onClick={() => confirmAnswerMutation.mutate()}
            >
              <Check className="h-3.5 w-3.5" />
              确认设为教师审定答案
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-xs">
          <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 p-3">
            <div className="mb-1 text-[11px] font-medium text-[var(--ink-secondary)]">当前参考答案</div>
            <div className="text-[var(--ink-primary)] space-y-1.5">
              {answerLatex.trim() ? (
                <MathText text={answerLatex.trim()} />
              ) : partDrafts.some((p) => p.answerLatex.trim()) ? (
                partDrafts
                  .filter((p) => p.answerLatex.trim())
                  .map((p) => (
                    <div key={p.id}>
                      <span className="font-mono-data font-medium text-[var(--ink-secondary)]">
                        {p.partNo}{' '}
                      </span>
                      <MathText text={p.answerLatex.trim()} />
                    </div>
                  ))
              ) : (
                '（空）'
              )}
            </div>
          </div>
          {analysisLatex.trim() && (
            <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/50 p-3">
              <div className="mb-1 text-[11px] font-medium text-[var(--ink-secondary)]">当前解析</div>
              <div className="text-[var(--ink-primary)]">
                <MathText text={analysisLatex.trim()} />
              </div>
            </div>
          )}
        </div>
      </ModalDialog>

      {/* 乐观锁并发冲突处理弹窗（保留本地草稿不清空） */}
      <ModalDialog
        open={Boolean(conflictState)}
        onOpenChange={(open) => {
          if (!open) setConflictState(null);
        }}
        title="检测到并发编辑冲突"
        description={
          conflictState?.message ||
          '该题已在其他标签页或窗口更新，本地草稿已完整保留。请核对以下差异并选择处理方式：'
        }
        widthClass="max-w-2xl"
        footer={
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={saveMutation.isPending}
              onClick={() => setConflictState(null)}
            >
              取消继续编辑
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={saveMutation.isPending}
              onClick={() => {
                if (!conflictState) return;
                const latestRemote = conflictState.remote;
                setConflictState(null);
                applySavedQuestion(latestRemote);
                void onStaleReload();
                push('已重新加载远端最新版本', 'info');
              }}
            >
              <RotateCw className="h-3.5 w-3.5" />
              重新加载远端版本
            </Button>
            <Button
              size="sm"
              variant="brand"
              loading={saveMutation.isPending}
              onClick={() => {
                if (!conflictState) return;
                saveMutation.mutate({ forceRemote: conflictState.remote });
              }}
            >
              <Save className="h-3.5 w-3.5" />
              以本地草稿覆盖提交
            </Button>
          </>
        }
      >
        <div className="space-y-2.5 text-xs">
          <p className="text-[var(--ink-secondary)]">
            远端更新时间：
            <span className="font-mono-data text-[var(--ink-primary)]">
              {conflictState?.remote.updatedAt || '未知'}
            </span>
          </p>
          {conflictState && conflictState.diffs.length > 0 ? (
            <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
              {conflictState.diffs.map((diff) => (
                <div
                  key={diff.field}
                  data-slot="conflict-diff-item"
                  className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/60 p-2.5 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--ink-primary)]">{diff.label}</span>
                    {diff.remoteChangedFromBase && <Badge tone="review">远端已修改</Badge>}
                  </div>
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    <div className="rounded bg-[var(--bg-surface)] px-2 py-1">
                      <div className="text-[10px] text-[var(--ink-muted)]">远端最新</div>
                      <div className="break-words text-[var(--ink-primary)]">{diff.remoteSummary}</div>
                    </div>
                    <div className="rounded bg-[var(--brand-tint)]/60 px-2 py-1">
                      <div className="text-[10px] text-[var(--brand-ink)]">本地草稿</div>
                      <div className="break-words text-[var(--ink-primary)]">{diff.localSummary}</div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/60 p-3 text-[var(--ink-secondary)]">
              远端版本时间已更新，建议先重新加载远端版本确认后再保存。
            </p>
          )}
        </div>
      </ModalDialog>
    </div>
  );
}

/** 智能合并 2..N 道连续题目弹窗（父组一键合题、多选批量合题、相邻合下题三合一复用） */
function PaperSmartMergeDialog({
  open,
  onOpenChange,
  paperId,
  targetQuestions,
  allQuestions,
  onMerged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  paperId: string;
  targetQuestions: readonly PaperQuestion[];
  allQuestions: readonly PaperQuestion[];
  onMerged: (merged: PaperQuestion, mergedIds: string[]) => void;
}) {
  const analysis = useMemo(
    () => analyzeQuestionsMerge(targetQuestions, allQuestions),
    [targetQuestions, allQuestions],
  );
  const mergeLock = useSubmitLock();
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  const sharedRadioRef = useRef<HTMLButtonElement>(null);
  const sumRadioRef = useRef<HTMLButtonElement>(null);
  const [mergeNo, setMergeNo] = useState(() => analysis.inferredTargetNo);
  const [mergeMaxScoreText, setMergeMaxScoreText] = useState(() => String(analysis.recommendedMaxScore));
  const [dedupSharedStem, setDedupSharedStem] = useState(true);
  const [mergeNoError, setMergeNoError] = useState<string>();
  const [mergeScoreError, setMergeScoreError] = useState<string>();
  const [mergeFormError, setMergeFormError] = useState<string>();

  const targetSig = analysis.picked.map((q) => `${q.id}:${q.no}:${q.maxScore}`).join('|');
  useEffect(() => {
    if (!open) return;
    setMergeNo(analysis.inferredTargetNo);
    setMergeMaxScoreText(String(analysis.recommendedMaxScore));
    setDedupSharedStem(true);
    setMergeNoError(undefined);
    setMergeScoreError(undefined);
    setMergeFormError(undefined);
  }, [open, targetSig, analysis.inferredTargetNo, analysis.recommendedMaxScore]);

  const mergeMutation = useMutation({
    mutationFn: (vars: { no: string; maxScore: number; dedupSharedStem: boolean }) =>
      api.mergePaperQuestions(paperId, {
        questionIds: analysis.picked.map((q) => q.id),
        no: vars.no,
        maxScore: vars.maxScore,
        dedupSharedStem: vars.dedupSharedStem,
      }),
    onSuccess: (merged) => {
      onMerged(
        merged,
        analysis.picked.map((q) => q.id),
      );
      onOpenChange(false);
    },
    onError: (err) => setMergeFormError((err as Error).message),
    onSettled: () => mergeLock.release(),
  });

  const busy = mergeMutation.isPending || mergeLock.locked;
  const parsedScore = Number(mergeMaxScoreText);
  const isSharedSelected =
    analysis.uniformScore !== null &&
    Number.isFinite(parsedScore) &&
    Math.abs(parsedScore - analysis.uniformScore) < 1e-6;
  const isSumSelected =
    analysis.uniformScore !== null &&
    Number.isFinite(parsedScore) &&
    Math.abs(parsedScore - analysis.sumScore) < 1e-6;
  const previewStem = dedupSharedStem ? analysis.dedupPreviewStem : analysis.rawConcatStem;

  const handleRadioKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (analysis.uniformScore === null) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (isSharedSelected) {
        setMergeMaxScoreText(String(analysis.sumScore));
        setMergeScoreError(undefined);
        sumRadioRef.current?.focus();
      } else {
        setMergeMaxScoreText(String(analysis.uniformScore));
        setMergeScoreError(undefined);
        sharedRadioRef.current?.focus();
      }
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className={cn(
          'max-w-xl',
          "[&>button[aria-label='关闭']]:max-sm:min-h-[40px] [&>button[aria-label='关闭']]:max-sm:min-w-[40px]",
          "[&>button[aria-label='关闭']]:focus-visible:ring-[var(--brand)] [&>button[aria-label='关闭']]:focus-visible:ring-offset-1 [&>button[aria-label='关闭']]:focus-visible:ring-offset-[var(--bg-surface)]",
        )}
        hideClose={busy}
        onOpenAutoFocus={(e) => {
          if (mergeNo.trim() && confirmButtonRef.current && !confirmButtonRef.current.disabled) {
            e.preventDefault();
            confirmButtonRef.current.focus();
          }
        }}
        onEscapeKeyDown={(e) => {
          if (busy) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (busy) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>{`智能合并题目（共 ${analysis.picked.length} 题）`}</DialogTitle>
          <DialogDescription>
            自动识别父题号、校验原卷共享分值并剥离重复公共大题干，合并后同步更新整卷 LaTeX。
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
          <form
            id="paper-smart-merge-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (mergeLock.lockedRef.current || !analysis.areContiguous) return;
              const trimmedNo = mergeNo.trim();
              const scoreVal = Number(mergeMaxScoreText);
              let hasErr = false;
              if (!trimmedNo) {
                setMergeNoError('请填写合并后题号');
                hasErr = true;
              } else {
                setMergeNoError(undefined);
              }
              if (
                mergeMaxScoreText.trim() === '' ||
                !Number.isFinite(scoreVal) ||
                scoreVal < 0 ||
                scoreVal > 1000
              ) {
                setMergeScoreError('满分须在 0–1000 分之间');
                hasErr = true;
              } else {
                setMergeScoreError(undefined);
              }
              setMergeFormError(undefined);
              if (hasErr) return;
              mergeLock.trigger(() =>
                mergeMutation.mutate({
                  no: trimmedNo,
                  maxScore: Math.round(scoreVal * 100) / 100,
                  dedupSharedStem,
                }),
              );
            }}
            className="space-y-3.5"
          >
            {/* 即将合并的 2..N 道题清单（平铺底线分隔，无双层外框） */}
            <div
              data-slot="merge-question-manifest"
              className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-default)] pb-2.5 text-xs"
            >
              {analysis.picked.map((q, idx) => (
                <span key={q.id} className="inline-flex items-center gap-1.5">
                  {idx > 0 && <span className="font-mono-data text-[var(--ink-muted)]">+</span>}
                  <span className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono-data font-medium text-[var(--ink-primary)]">
                    <span>{q.no}</span>
                    <span className="text-[10px] text-[var(--ink-muted)]">{formatScore(q.maxScore)}分</span>
                  </span>
                </span>
              ))}
              <span className="mx-0.5 font-mono-data font-semibold text-[var(--brand)]">→</span>
              <span className="inline-flex items-center rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-2 py-0.5 font-mono-data font-semibold text-[var(--brand-ink)]">
                第 {mergeNo.trim() || '?'} 题
              </span>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field id="paper-merge-no" label="合并后题号" required error={mergeNoError}>
                <Input
                  value={mergeNo}
                  onChange={(e) => {
                    setMergeNo(e.target.value);
                    if (mergeNoError) setMergeNoError(undefined);
                  }}
                  className={cn('sm:h-9 max-sm:min-h-[40px] font-mono-data max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
              <Field
                id="paper-merge-max-score"
                label="合并后满分（分）"
                required
                error={mergeScoreError}
              >
                <Input
                  type="number"
                  min="0"
                  max="1000"
                  step="0.01"
                  value={mergeMaxScoreText}
                  onChange={(e) => {
                    setMergeMaxScoreText(e.target.value);
                    if (mergeScoreError) setMergeScoreError(undefined);
                  }}
                  className={cn('sm:h-9 max-sm:min-h-[40px] font-mono-data max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
            </div>

            {/* 同分小问智能分值二选一卡片（6 分共享 vs 18 分累加，支持方向键切换与单选圆点指示） */}
            {analysis.uniformScore !== null && (
              <div className="space-y-1.5" role="radiogroup" aria-label="快捷分值计算方案">
                <p className="text-xs font-medium text-[var(--ink-secondary)]">
                  快捷分值方案（点击或方向键切换，也可在上方直接输入任意分值）
                </p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <button
                    ref={sharedRadioRef}
                    type="button"
                    role="radio"
                    aria-checked={isSharedSelected}
                    tabIndex={isSharedSelected || !isSumSelected ? 0 : -1}
                    onKeyDown={handleRadioKeyDown}
                    onClick={() => {
                      setMergeMaxScoreText(String(analysis.uniformScore));
                      setMergeScoreError(undefined);
                    }}
                    className={cn(
                      'flex flex-col items-start gap-1 rounded-[6px] border p-2.5 max-sm:min-h-[44px] text-left transition-colors cursor-pointer',
                      SOLID_FOCUS_RING,
                      isSharedSelected
                        ? 'border-[var(--brand)] bg-[var(--brand-tint)]/75 shadow-2xs'
                        : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]',
                    )}
                  >
                    <div className="flex w-full items-center justify-between gap-1.5">
                      <span className="inline-flex items-center gap-1.5 font-mono-data text-xs font-semibold text-[var(--ink-primary)]">
                        <span
                          aria-hidden="true"
                          className={cn(
                            'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border transition-colors',
                            isSharedSelected
                              ? 'border-[var(--brand)] bg-[var(--brand)]'
                              : 'border-[var(--ink-muted)] bg-[var(--bg-surface)]',
                          )}
                        >
                          {isSharedSelected && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
                        </span>
                        <span>按原卷大题共享总分：{formatScore(analysis.uniformScore)} 分</span>
                      </span>
                      {analysis.suspectedRepeatedScore && <Badge tone="review">推荐</Badge>}
                    </div>
                    <span className="pl-5 text-[11px] leading-snug text-[var(--ink-muted)]">
                      适用于原卷仅标大题总分、提取时重复赋给各小问
                    </span>
                  </button>

                  <button
                    ref={sumRadioRef}
                    type="button"
                    role="radio"
                    aria-checked={isSumSelected}
                    tabIndex={isSumSelected ? 0 : -1}
                    onKeyDown={handleRadioKeyDown}
                    onClick={() => {
                      setMergeMaxScoreText(String(analysis.sumScore));
                      setMergeScoreError(undefined);
                    }}
                    className={cn(
                      'flex flex-col items-start gap-1 rounded-[6px] border p-2.5 max-sm:min-h-[44px] text-left transition-colors cursor-pointer',
                      SOLID_FOCUS_RING,
                      isSumSelected
                        ? 'border-[var(--brand)] bg-[var(--brand-tint)]/75 shadow-2xs'
                        : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]',
                    )}
                  >
                    <span className="inline-flex items-center gap-1.5 font-mono-data text-xs font-semibold text-[var(--ink-primary)]">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border transition-colors',
                          isSumSelected
                            ? 'border-[var(--brand)] bg-[var(--brand)]'
                            : 'border-[var(--ink-muted)] bg-[var(--bg-surface)]',
                        )}
                      >
                        {isSumSelected && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
                      </span>
                      <span>按各小问累加：{formatScore(analysis.sumScore)} 分</span>
                    </span>
                    <span className="pl-5 font-mono-data text-[11px] leading-snug text-[var(--ink-muted)]">
                      {analysis.picked.map((q) => formatScore(q.maxScore)).join(' + ')} ={' '}
                      {formatScore(analysis.sumScore)} 分
                    </span>
                  </button>
                </div>
              </div>
            )}

            {/* 公共大题干自动去重开关 + 单层实时预览框（无框套框） */}
            <div className="space-y-2 border-t border-[var(--border-default)] pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex max-sm:min-h-[40px] items-center gap-2 text-xs font-medium text-[var(--ink-primary)] cursor-pointer select-none">
                  <Checkbox
                    checked={dedupSharedStem}
                    onCheckedChange={(v) => setDedupSharedStem(Boolean(v))}
                    className={cn('data-[state=unchecked]:border-[var(--ink-muted)]', SOLID_FOCUS_RING)}
                  />
                  <span>自动合并去重公共大题干</span>
                </label>
                {analysis.hasSharedStemDedup && dedupSharedStem && (
                  <Badge tone="correct">已剥离重复大题干</Badge>
                )}
              </div>
              <div
                data-slot="merge-stem-preview"
                className="max-h-40 overflow-y-auto rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/65 px-3 py-2 text-xs leading-relaxed text-[var(--ink-primary)] whitespace-pre-line"
              >
                <p className="mb-1 text-[10px] font-medium text-[var(--ink-muted)]">合并后题干预览</p>
                <MathText text={previewStem} emptyFallback="（暂无题干）" />
              </div>
            </div>
          </form>
        </div>
        <DialogFooter>
          <DialogActionBar error={mergeFormError}>
            <Button
              variant="secondary"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              ref={confirmButtonRef}
              type="submit"
              form="paper-smart-merge-form"
              variant="brand"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              disabled={!analysis.areContiguous}
              loading={busy}
            >
              确认合并
            </Button>
          </DialogActionBar>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function computeNextAvailableQuestionNo(existing: readonly PaperQuestion[], preferred?: string): string {
  const used = new Set(existing.map((q) => normalizeQuestionNo(q.no)));
  const trimmed = preferred?.trim();
  if (trimmed && !used.has(normalizeQuestionNo(trimmed))) {
    return trimmed;
  }
  let candidate = 1;
  while (used.has(normalizeQuestionNo(String(candidate)))) {
    candidate += 1;
  }
  return String(candidate);
}

function PaperPhotoCaptureDialog({
  open,
  onOpenChange,
  paperId,
  existingQuestions,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  paperId: string;
  existingQuestions: readonly PaperQuestion[];
  onAdded: (created: PaperQuestion) => void;
}) {
  const { push } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const saveLock = useSubmitLock();
  const [dragOver, setDragOver] = useState(false);
  const [sourcePreviewUrl, setSourcePreviewUrl] = useState<string | null>(null);
  const [recognized, setRecognized] = useState<RecognizeQuestionResponse | null>(null);
  const [no, setNo] = useState('');
  const [kind, setKind] = useState<PaperQuestion['kind']>('written');
  const [optionLayout, setOptionLayout] = useState<OptionLayout>('auto');
  const [maxScoreText, setMaxScoreText] = useState('5');
  const [stemLatex, setStemLatex] = useState('');
  const [optionsText, setOptionsText] = useState('');
  const [answerLatex, setAnswerLatex] = useState('');
  const [analysisLatex, setAnalysisLatex] = useState('');
  const [kpText, setKpText] = useState('');
  const [figureCaption, setFigureCaption] = useState('');
  const [keepCroppedFigure, setKeepCroppedFigure] = useState(true);
  const [formError, setFormError] = useState<string>();

  const resetState = () => {
    setSourcePreviewUrl((prev) => {
      if (prev && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(prev);
      return null;
    });
    setRecognized(null);
    setNo('');
    setKind('written');
    setOptionLayout('auto');
    setMaxScoreText('5');
    setStemLatex('');
    setOptionsText('');
    setAnswerLatex('');
    setAnalysisLatex('');
    setKpText('');
    setFigureCaption('');
    setKeepCroppedFigure(true);
    setFormError(undefined);
  };

  useEffect(() => {
    if (!open) resetState();
  }, [open]);

  const recognizeMutation = useMutation({
    mutationFn: async (file: File) => {
      const prepared = await prepareSingleQuestionPhoto(file);
      return api.recognizeQuestion({ image: prepared, checkDuplicates: true });
    },
    onSuccess: (res) => {
      setRecognized(res);
      setNo(computeNextAvailableQuestionNo(existingQuestions, res.question.no));
      setKind(res.question.kind);
      setOptionLayout(res.question.optionLayout ?? 'auto');
      setMaxScoreText(String(res.question.maxScore));
      setStemLatex(res.question.stemLatex);
      setOptionsText(res.question.optionsJson.join('\n'));
      setAnswerLatex(res.question.answerLatex);
      setAnalysisLatex(res.question.analysisLatex);
      setKpText(res.question.knowledgePoints.join(', '));
      setFigureCaption(res.question.figureCaption ?? '');
      setKeepCroppedFigure(Boolean(res.croppedFigure));
      setFormError(undefined);
    },
    onError: (err) => setFormError((err as Error).message),
  });

  const handleImageFile = (file: File | undefined) => {
    if (!file || recognizeMutation.isPending) return;
    const mime = resolveCorrectionImageMime(file);
    if (!mime) {
      setFormError('仅支持 JPEG、PNG 或 WebP 格式图片');
      return;
    }
    if (file.size === 0 || file.size > SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES) {
      setFormError('单题图片为空或超过 30 MB 上限，请适当裁剪后重试');
      return;
    }
    setFormError(undefined);
    setSourcePreviewUrl((prev) => {
      if (prev && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(prev);
      return typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null;
    });
    recognizeMutation.mutate(file);
  };

  const handleImageFileRef = useRef(handleImageFile);
  handleImageFileRef.current = handleImageFile;

  // 弹窗打开时支持 Ctrl/⌘+V 粘贴单题截图
  useEffect(() => {
    if (!open) return;
    const onPaste = (e: ClipboardEvent) => {
      const imgs = extractClipboardImageFiles(e.clipboardData);
      if (!imgs.length) return;
      e.preventDefault();
      handleImageFileRef.current(imgs[0]);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [open]);

  const saveMutation = useMutation({
    mutationFn: () => {
      const trimmedNo = no.trim();
      const trimmedStem = stemLatex.trim();
      const maxScore = Number(maxScoreText);
      if (!trimmedNo || !trimmedStem) throw new Error('题号与题干不能为空');
      if (!Number.isFinite(maxScore) || maxScore < 0) throw new Error('分值必须为非负数字');
      const effectiveOptionLayout = kind === 'choice' ? optionLayout : ('auto' as const);
      const isInStemGraphic = kind === 'choice' && effectiveOptionLayout === 'in_stem_figure';
      const optionsJson = isInStemGraphic
        ? []
        : optionsText
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean);
      const knowledgePoints = kpText
        .split(/[,，、\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const recQ = recognized?.question;
      let mergedStructuredOptions: StructuredOption[] | undefined;
      let syncedOptionsJson = optionsJson;
      if (kind !== 'choice') {
        mergedStructuredOptions = undefined;
      } else if (isInStemGraphic) {
        mergedStructuredOptions = [];
        syncedOptionsJson = [];
      } else if (recQ?.structuredOptions?.length) {
        const recByKey = new Map(
          recQ.structuredOptions.map((o) => [o.key.trim().toUpperCase(), o]),
        );
        if (optionsJson.length > 0) {
          mergedStructuredOptions = optionsJson.map((raw, idx) => {
            const parsed = parseOptionLinePrefix(raw, idx);
            const prev = recByKey.get(parsed.key);
            return {
              key: parsed.key,
              contentLatex: parsed.contentLatex,
              figureSvg: prev?.figureSvg ?? null,
              figureImageKey: null,
            };
          });
          syncedOptionsJson = mergedStructuredOptions.map((o) =>
            o.contentLatex ? `${o.key}. ${o.contentLatex}` : `${o.key}.`,
          );
        } else {
          mergedStructuredOptions = recQ.structuredOptions.map((o) => ({
            key: o.key.trim().toUpperCase(),
            contentLatex: (o.contentLatex ?? '').trim(),
            figureSvg: o.figureSvg ?? null,
            figureImageKey: null,
          }));
          syncedOptionsJson = mergedStructuredOptions.map((o) =>
            o.contentLatex ? `${o.key}. ${o.contentLatex}` : `${o.key}.`,
          );
        }
      }
      const shouldSendOptionFigureImages =
        kind === 'choice' &&
        !isInStemGraphic &&
        Boolean(recognized?.croppedOptionFigures?.length);
      return api.addPaperQuestion(paperId, {
        no: trimmedNo,
        kind,
        maxScore,
        stemLatex: trimmedStem,
        optionsJson: syncedOptionsJson,
        ...(mergedStructuredOptions !== undefined
          ? { structuredOptions: mergedStructuredOptions }
          : {}),
        optionLayout: effectiveOptionLayout,
        ...(recQ?.parts?.length ? { parts: recQ.parts } : {}),
        answerLatex: answerLatex.trim(),
        analysisLatex: analysisLatex.trim(),
        ...(recQ?.answerSource ? { answerSource: recQ.answerSource } : {}),
        ...(recQ?.figureKind ? { figureKind: recQ.figureKind } : {}),
        ...(recQ?.diagramSpec !== undefined ? { diagramSpec: recQ.diagramSpec } : {}),
        ...(recQ?.figureSvg !== undefined ? { figureSvg: recQ.figureSvg } : {}),
        ...(recQ?.figureTikz !== undefined ? { figureTikz: recQ.figureTikz } : {}),
        ...(recQ?.figureMode ? { figureMode: recQ.figureMode } : {}),
        figureCaption: figureCaption.trim() || null,
        knowledgePoints,
        figureImage:
          keepCroppedFigure && recognized?.croppedFigure ? recognized.croppedFigure : undefined,
        ...(shouldSendOptionFigureImages && recognized?.croppedOptionFigures
          ? { optionFigureImages: recognized.croppedOptionFigures }
          : {}),
      });
    },
    onSuccess: (created) => {
      onAdded(created);
      onOpenChange(false);
      push(`已将第 ${created.no} 题加入当前试卷`, 'success');
    },
    onError: (err) => setFormError((err as Error).message),
    onSettled: () => saveLock.release(),
  });

  const busy = recognizeMutation.isPending || saveMutation.isPending || saveLock.locked;
  const similarList = recognized?.similarPaperQuestions ?? [];

  return (
    <ModalDialog
      open={open}
      preventClose={busy}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
      title="单题拍照识别录题"
      description="支持点击拍照、拖入图片或 Ctrl/⌘+V 贴入单题截图；自动还原 LaTeX 公式、裁剪高清原图配图并提醒题库撞题。"
      widthClass="max-w-3xl"
      footer={
        <DialogActionBar error={formError}>
          <Button
            variant="secondary"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="paper-photo-capture-form"
            variant="primary"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            disabled={!recognized || recognizeMutation.isPending}
            loading={saveMutation.isPending || saveLock.locked}
          >
            加入当前试卷
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="paper-photo-capture-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!recognized || saveLock.lockedRef.current) return;
          setFormError(undefined);
          saveLock.trigger(() => saveMutation.mutate());
        }}
        className="space-y-3.5"
      >
        {/* 选图 / 拍照 / 贴图区 */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            handleImageFile(e.dataTransfer.files?.[0]);
          }}
          className={`rounded-[6px] border border-dashed p-3 transition-colors ${
            dragOver
              ? 'border-[var(--brand)] bg-[var(--brand-tint)]/45'
              : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-[var(--ink-primary)]">
              <Camera className="h-4 w-4 text-[var(--brand)]" />
              <span className="font-medium">
                {recognizeMutation.isPending
                  ? '正在识别题目公式与配图…'
                  : recognized
                    ? '识别完成，可核对微调后加入试卷'
                    : '选择单题照片、拖拽图片，或直接 Ctrl/⌘+V 粘贴截图'}
              </span>
            </div>
            <Button
              size="sm"
              variant="secondary"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="h-3.5 w-3.5" />
              {recognized ? '重新拍照 / 换图' : '拍照 / 选图'}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                handleImageFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </div>

          {recognizeMutation.isPending && (
            <div className="mt-2.5 flex items-center gap-2 rounded-md border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)]/55 px-3 py-2 text-xs text-[var(--verdict-info)]">
              <Spinner className="h-3.5 w-3.5" />
              <span>AI 正在识别题干公式、求解参考答案并定位配图区域…</span>
            </div>
          )}

          {sourcePreviewUrl && !recognized && !recognizeMutation.isPending && (
            <img
              src={sourcePreviewUrl}
              alt="待识别单题预览"
              className="mt-2.5 max-h-40 rounded-md border border-[var(--border-default)] object-contain"
            />
          )}
        </div>

        {/* 题库相似题防重提醒 */}
        {similarList.length > 0 && (
          <div
            role="status"
            data-slot="photo-duplicate-warning"
            className="rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] p-3 text-xs text-[var(--ink-primary)] space-y-2"
          >
            <div className="flex items-center gap-1.5 font-semibold text-[var(--verdict-review)]">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--verdict-review)]" />
              <span>题库中发现 {similarList.length} 道高度相似原题，请注意避免重复录入</span>
            </div>
            <ul className="divide-y divide-[var(--verdict-review-border)]/60 border-t border-[var(--verdict-review-border)]/60">
              {similarList.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-2 py-1.5 text-[11px]"
                >
                  <div className="min-w-0 flex-1 truncate">
                    <span className="font-semibold text-[var(--verdict-review)]">
                      {item.paperTitle} · 第 {item.no} 题
                    </span>
                    <span className="ml-2 text-[var(--ink-secondary)]">
                      {item.stemLatex.replace(/\s+/g, ' ').slice(0, 60)}
                    </span>
                  </div>
                  <Badge tone="review">相似度 {item.score}%</Badge>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* 识别结果核对与微调表单 */}
        {recognized && (
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-2.5">
              <Field label="题号" required>
                <Input
                  value={no}
                  onChange={(e) => setNo(e.target.value)}
                  className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
              <Field label="题型">
                <Select
                  aria-label="识别题型"
                  value={kind}
                  onChange={(e) => setKind(e.target.value as PaperQuestion['kind'])}
                  className={cn('sm:h-8 max-sm:min-h-[40px] sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                >
                  {(Object.entries(QUESTION_KIND_LABEL) as Array<[PaperQuestion['kind'], string]>).map(([k, lbl]) => (
                    <option key={k} value={k}>
                      {lbl}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="满分">
                <Input
                  value={maxScoreText}
                  onChange={(e) => setMaxScoreText(e.target.value)}
                  className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
            </div>

            <Field label="题干 LaTeX" required>
              <Textarea
                rows={3}
                value={stemLatex}
                onChange={(e) => setStemLatex(e.target.value)}
                className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
              />
            </Field>
            <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2 text-xs">
              <p className="mb-1 text-[10px] font-medium text-[var(--ink-muted)]">公式实时渲染预览</p>
              <MathText text={stemLatex} emptyFallback="题干预览…" />
            </div>

            {(kind === 'choice' || optionsText.trim().length > 0) && (
              <Field label="选项（每行一个）">
                <Textarea
                  rows={2}
                  value={optionsText}
                  onChange={(e) => setOptionsText(e.target.value)}
                  className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
            )}

            {recognized.croppedFigure && (
              <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex max-sm:min-h-[40px] items-center gap-2 text-xs font-medium text-[var(--ink-primary)] cursor-pointer select-none">
                    <Checkbox
                      checked={keepCroppedFigure}
                      onCheckedChange={(v) => setKeepCroppedFigure(Boolean(v))}
                      className={cn('data-[state=unchecked]:border-[var(--ink-muted)]', SOLID_FOCUS_RING)}
                    />
                    <span>保留自动裁剪原图配图</span>
                  </label>
                  <Badge tone="info">高清原图裁剪</Badge>
                </div>
                {keepCroppedFigure && (
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
                    <img
                      src={`data:${recognized.croppedFigure.mime};base64,${recognized.croppedFigure.data}`}
                      alt="自动裁剪题目配图"
                      className="max-h-36 rounded-[4px] border border-[var(--border-default)] bg-white object-contain"
                    />
                    <div className="flex-1">
                      <label htmlFor="photo-capture-fig-caption" className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
                        图注（可选）
                      </label>
                      <Input
                        id="photo-capture-fig-caption"
                        value={figureCaption}
                        onChange={(e) => setFigureCaption(e.target.value)}
                        placeholder="如：几何示意图"
                        className={cn('sm:h-8 max-sm:min-h-[40px] bg-white sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <Field label="参考答案">
                <Textarea
                  rows={2}
                  value={answerLatex}
                  onChange={(e) => setAnswerLatex(e.target.value)}
                  className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
              <Field label="解题解析">
                <Textarea
                  rows={2}
                  value={analysisLatex}
                  onChange={(e) => setAnalysisLatex(e.target.value)}
                  className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
            </div>

            <Field label="知识点标签（逗号分隔）">
              <Input
                value={kpText}
                onChange={(e) => setKpText(e.target.value)}
                placeholder="二次函数, 配方法"
                className={cn('sm:h-8 max-sm:min-h-[40px] sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
              />
            </Field>
          </div>
        )}
      </form>
    </ModalDialog>
  );
}

export function PaperEditorPage() {
  const { paperId } = useParams<{ paperId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const safeStorage =
    typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function'
      ? window.localStorage
      : undefined;
  const layout = usePaperLayout();
  const redraws = useBackgroundRedraw<PaperQuestion>(paperId);
  const editorLayout = useDefaultLayout({ id: 'hb-paper-editor-split', storage: safeStorage });

  const { connection } = usePaperEvents(paperId);
  const addQuestionLock = useSubmitLock();

  const [page, setPage] = useState(1);
  const [showSourceViewer, setShowSourceViewer] = useState(true);
  const [narrowPane, setNarrowPane] = useState<'editor' | 'viewer'>('editor');
  const [extractNarrowPane, setExtractNarrowPane] = useState<'progress' | 'viewer'>('progress');
  const [selectedQid, setSelectedQid] = useState<string | null>(searchParams.get('q'));
  const [focusPartRequest, setFocusPartRequest] = useState<{ partId: string; seq: number } | null>(null);
  const [recropRequest, setRecropRequest] = useState<{
    paperQuestionId: string;
    target: 'stem' | 'option' | 'part' | 'part_option';
    optionKey?: string;
    partId?: string;
    partNo?: string;
    seq: number;
  } | null>(null);
  const [exportingFormat, setExportingFormat] = useState<string | null>(null);
  const [preflightDialog, setPreflightDialog] = useState<{
    open: boolean;
    format: PaperExportFormat;
    formatLabel: string;
    showAnswers: boolean;
    preflight: PaperExportPreflightResponse | null;
    error?: string;
  }>({
    open: false,
    format: 'tex_zip',
    formatLabel: 'LaTeX',
    showAnswers: true,
    preflight: null,
  });
  const preflightAbortRef = useRef<AbortController | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const pendingJumpFocusRef = useRef<{ partId?: string } | null>(null);
  const [editorRevision, setEditorRevision] = useState(0);
  const [showFullLatex, setShowFullLatex] = useState(false);
  const [copiedTex, setCopiedTex] = useState(false);
  const [editingMeta, setEditingMeta] = useState(false);
  const [metaTitle, setMetaTitle] = useState('');
  const [metaSubject, setMetaSubject] = useState('');
  const [photoCaptureOpen, setPhotoCaptureOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [mobileOutlineOpen, setMobileOutlineOpen] = useState(true);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedQids, setSelectedQids] = useState<string[]>([]);
  const [selectionAnchorQid, setSelectionAnchorQid] = useState<string | null>(null);
  const [mergeTargets, setMergeTargets] = useState<PaperQuestion[]>([]);
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  type PendingPaperDirtyAction =
    | { kind: 'select_question'; qid: string; shiftKey: boolean; focusPartId?: string }
    | { kind: 'navigate'; to: string }
    | { kind: 'export'; exportKind: 'tex' | 'md' | 'json'; showAnswers: boolean }
    | { kind: 'add_question' }
    | { kind: 'open_photo_capture' }
    | { kind: 'reextract_paper' }
    | { kind: 'open_full_latex' };
  const [pendingDirtyAction, setPendingDirtyAction] = useState<PendingPaperDirtyAction | null>(null);
  const [savingBeforeAction, setSavingBeforeAction] = useState(false);
  const hasDataRouter = Boolean(useContext(UNSAFE_DataRouterContext));
  const bypassRouteBlockerRef = useRef(false);
  const lastAutoSortSigRef = useRef<string>('');
  const prevPaperIdRef = useRef(paperId);
  const activeEditorHandleRef = useRef<ActiveQuestionEditorHandle | null>(null);

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (activeEditorHandleRef.current?.isDirty()) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // 切换路由 /papers/:paperA -> :paperB 时彻底重置当卷 UI 局部状态，防跨卷串状态
  useEffect(() => {
    setPage(1);
    setCollapsedGroups({});
    setMultiSelectMode(false);
    setSelectedQids([]);
    setSelectionAnchorQid(null);
    setMergeDialogOpen(false);
    setMergeTargets([]);
    setEditingMeta(false);
    setFocusPartRequest(null);
    setRecropRequest(null);
    preflightAbortRef.current?.abort();
    preflightAbortRef.current = null;
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    pendingJumpFocusRef.current = null;
    setExportingFormat(null);
    setPreflightDialog((prev) => ({ ...prev, open: false, preflight: null, error: undefined }));
    lastAutoSortSigRef.current = '';
    if (prevPaperIdRef.current !== paperId) {
      prevPaperIdRef.current = paperId;
      setSelectedQid(
        typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('q') : null,
      );
    }
  }, [paperId]);

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const paperQuery = useQuery({
    queryKey: ['paper', paperId],
    queryFn: () => api.getPaper(paperId!),
    enabled: Boolean(paperId),
  });
  const extractTemplatesQuery = useQuery({
    queryKey: ['prompt-templates', 'extract_paper'],
    queryFn: () => api.listPromptTemplates('extract_paper'),
  });

  const paper = paperQuery.data;

  useEffect(() => {
    return () => {
      preflightAbortRef.current?.abort();
      preflightAbortRef.current = null;
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
    };
  }, []);

  const executePaperExport = async (
    targetPaper: { id: string; title: string },
    format: PaperExportFormat,
    showAnswers: boolean,
  ) => {
    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExportingFormat(format);
    try {
      await paperExportApi.downloadPaperExport(targetPaper.id, format, targetPaper.title, {
        showAnswers,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (format === 'tex_zip') {
        push(
          showAnswers
            ? '已打包导出 LaTeX 含图压缩包（含 figures/ 目录与卷末答案，解压可直接 XeLaTeX 编译）'
            : '已打包导出纯试题 LaTeX 含图压缩包（不含答案，含 figures/ 目录）',
          'success',
        );
      } else if (format === 'md_zip') {
        push(
          showAnswers
            ? '已打包导出 Markdown 含图压缩包（含 figures/ 目录与卷末答案）'
            : '已打包导出纯试题 Markdown 含图压缩包（不含答案，含 figures/ 目录）',
          'success',
        );
      }
      setPreflightDialog((prev) => ({ ...prev, open: false, error: undefined }));
    } catch (e) {
      if (
        controller.signal.aborted ||
        e instanceof StaleSessionError ||
        (e as { name?: string })?.name === 'AbortError'
      ) {
        return;
      }
      const msg = (e as Error).message || '导出失败';
      setPreflightDialog((prev) => (prev.open ? { ...prev, error: msg } : prev));
      push(msg, 'error');
    } finally {
      if (exportAbortRef.current === controller) {
        setExportingFormat(null);
      }
    }
  };

  const handleRequestPaperExport = async (
    kind: 'tex' | 'md',
    options?: { showAnswers?: boolean },
  ) => {
    if (!paper) return;
    const showAnswers = options?.showAnswers !== false;
    preflightAbortRef.current?.abort();
    const controller = new AbortController();
    preflightAbortRef.current = controller;
    setExportingFormat(kind);
    try {
      const preflight = await paperExportApi.preflightPaperExport(paper.id, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const resolvedFormat: PaperExportFormat =
        kind === 'tex' ? preflight.recommendedTexFormat : preflight.recommendedMdFormat;
      const formatLabel =
        resolvedFormat === 'tex_zip'
          ? 'LaTeX 含图压缩包 (.zip)'
          : resolvedFormat === 'md_zip'
            ? 'Markdown 含图压缩包 (.zip)'
            : resolvedFormat === 'tex'
              ? 'LaTeX 源码 (.tex)'
              : 'Markdown (.md)';

      if (preflight.missingCount > 0) {
        if (preflightAbortRef.current === controller) {
          setExportingFormat(null);
        }
        // 关闭底层「整卷 LaTeX 源码」弹窗，避免与预检弹窗叠压形成双重遮罩
        setShowFullLatex(false);
        setPreflightDialog({
          open: true,
          format: resolvedFormat,
          formatLabel: showAnswers ? formatLabel : `${formatLabel}（不含答案）`,
          showAnswers,
          preflight,
          error: undefined,
        });
        return;
      }

      await executePaperExport(paper, resolvedFormat, showAnswers);
    } catch (e) {
      if (
        controller.signal.aborted ||
        e instanceof StaleSessionError ||
        (e as { name?: string })?.name === 'AbortError'
      ) {
        return;
      }
      if (preflightAbortRef.current === controller) {
        setExportingFormat(null);
      }
      push((e as Error).message || '导出预检失败', 'error');
    }
  };
  const questions = paper?.questions ?? [];
  const extractTemplates = extractTemplatesQuery.data ?? [];
  const extractTemplatesLoadState = extractTemplatesQuery.isLoading
    ? 'loading'
    : extractTemplatesQuery.isError
      ? 'error'
      : 'ready';
  const usableExtractTemplates = useMemo(
    () => filterTemplatesForOwner(extractTemplates, paper?.ownerId),
    [extractTemplates, paper?.ownerId],
  );
  const effectiveDefaultExtractId = useMemo(
    () =>
      resolveEffectiveDefaultPromptId(
        'extract_paper',
        paper && meQuery.data && paper.ownerId === meQuery.data.id ? meQuery.data.prefs : undefined,
        usableExtractTemplates,
      ),
    [paper, meQuery.data, usableExtractTemplates],
  );
  const extractPromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        usableExtractTemplates,
        'extract_paper',
        effectiveDefaultExtractId,
        undefined,
        paper?.promptTemplateId,
        extractTemplatesLoadState,
      ),
    [usableExtractTemplates, effectiveDefaultExtractId, paper?.promptTemplateId, extractTemplatesLoadState],
  );
  const currentPaperTemplateId = paper?.promptTemplateId ?? DEFAULT_EXTRACT_PROMPT_ID;

  useEffect(() => {
    if (!questions.length) return;
    if (selectedQid && questions.some((q) => q.id === selectedQid)) return;
    setSelectedQid(questions[0].id);
  }, [questions, selectedQid]);

  // 剔除已被删除/合并掉的多选 ID 与悬空锚点，并在仅剩 <=1 题时自动退出多选模式
  useEffect(() => {
    const validSet = new Set(questions.map((q) => q.id));
    if (selectedQids.length) {
      setSelectedQids((prev) => {
        const next = prev.filter((id) => validSet.has(id));
        return next.length === prev.length ? prev : next;
      });
    }
    if (selectionAnchorQid && !validSet.has(selectionAnchorQid)) {
      setSelectionAnchorQid(null);
    }
    if (multiSelectMode && questions.length <= 1) {
      setMultiSelectMode(false);
      setSelectedQids([]);
    }
  }, [questions, selectedQids.length, selectionAnchorQid, multiSelectMode]);

  const outline = useMemo(() => buildQuestionOutline(questions), [questions]);

  const handleJumpToPreflightIssue = (issue: PaperExportPreflightIssue) => {
    setShowFullLatex(false);
    setPreflightDialog((prev) => ({ ...prev, open: false, error: undefined }));
    setSelectedQid(issue.paperQuestionId);
    setSelectionAnchorQid(issue.paperQuestionId);
    setNarrowPane('editor');
    setMobileOutlineOpen(false);

    // 展开所属折叠大纲组及小问列表，确保目标节点在 DOM 中可见并可滚动定位
    const parentGroup = outline.nodes.find(
      (n): n is OutlineGroupNode<PaperQuestion> =>
        n.kind === 'group' && n.children.some((c) => c.question.id === issue.paperQuestionId),
    );
    if (parentGroup || issue.partId) {
      setCollapsedGroups((prev) => {
        const next = { ...prev };
        if (parentGroup) next[parentGroup.key] = false;
        if (issue.partId) next[`parts:${issue.paperQuestionId}`] = false;
        return next;
      });
    }

    const willOpenRecrop =
      Boolean(paper && paper.pageCount > 0) &&
      (issue.target === 'stem' ||
        ((issue.target === 'option' || issue.target === 'part_option') && Boolean(issue.optionKey)));
    pendingJumpFocusRef.current = willOpenRecrop ? null : { partId: issue.partId };

    if (issue.partId) {
      setFocusPartRequest({ partId: issue.partId, seq: Date.now() });
    }
    setRecropRequest({
      paperQuestionId: issue.paperQuestionId,
      target: issue.target,
      optionKey: issue.optionKey,
      partId: issue.partId,
      partNo: issue.partNo,
      seq: Date.now(),
    });
    requestAnimationFrame(() => {
      const targetBtn = document.querySelector<HTMLElement>(
        `#paper-outline-tree-list button[aria-current="true"]`,
      );
      if (targetBtn && typeof targetBtn.scrollIntoView === 'function') {
        targetBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  };
  const selectedQidSet = useMemo(() => new Set(selectedQids), [selectedQids]);
  const pickedForBatch = useMemo(
    () => questions.filter((q) => selectedQidSet.has(q.id)),
    [questions, selectedQidSet],
  );
  const batchMergeAnalysis = useMemo(
    () => analyzeQuestionsMerge(pickedForBatch, questions),
    [pickedForBatch, questions],
  );
  const firstSuspectedGroup = useMemo(
    () =>
      outline.nodes.find(
        (n): n is OutlineGroupNode<PaperQuestion> => n.kind === 'group' && n.suspectedRepeatedScore,
      ) ?? null,
    [outline.nodes],
  );
  const allCompositeCollapsed = useMemo(() => {
    const groups = outline.nodes.filter(
      (n): n is OutlineGroupNode<PaperQuestion> => n.kind === 'group',
    );
    return groups.length > 0 && groups.every((g) => Boolean(collapsedGroups[g.key]));
  }, [outline.nodes, collapsedGroups]);

  // 静默自然题号顺序维护：当检测到历史题单存在自然序乱序时自动后台对齐，无需人工点击排序按钮
  useEffect(() => {
    if (!paperId || paper?.status !== 'done' || questions.length <= 1) return;
    const sig = questions.map((q) => `${q.id}:${q.no}`).join('|');
    if (lastAutoSortSigRef.current === sig) return;
    if (!isOutOfNaturalOrder(questions)) {
      lastAutoSortSigRef.current = sig;
      return;
    }
    lastAutoSortSigRef.current = sig;
    if (typeof api.sortPaperQuestions !== 'function') return;
    void Promise.resolve(api.sortPaperQuestions(paperId))
      .then((sorted) => {
        if (Array.isArray(sorted)) {
          void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
        }
      })
      .catch(() => {});
  }, [paperId, paper?.status, questions, queryClient]);

  const promoteDraftToLibraryMutation = useMutation({
    mutationFn: () => api.updatePaper(paperId!, { sourceKind: 'library' }),
    onSuccess: (updated) => {
      queryClient.setQueryData<PaperDetail | undefined>(['paper', paperId], (prev) =>
        prev ? { ...prev, ...updated, sourceKind: 'library' } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      push('已转为正式试卷，题目入库状态另行管理', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const updateMetaMutation = useMutation({
    mutationFn: () => api.updatePaper(paperId!, { title: metaTitle.trim(), subject: metaSubject.trim() }),
    onSuccess: () => {
      setEditingMeta(false);
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      void queryClient.invalidateQueries({ queryKey: ['question-references'] });
      push('试卷信息已更新', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const updateTemplateMutation = useMutation({
    mutationFn: (promptTemplateId: string) =>
      api.updatePaper(paperId!, { promptTemplateId: promptTemplateId || null }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      push('提取口径模板已保存，点击「重新提取」即可按新模板重新转录', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const addQuestionMutation = useMutation({
    mutationFn: () => {
      const used = new Set(questions.map((q) => normalizeQuestionNo(q.no)));
      let candidate = 1;
      while (used.has(normalizeQuestionNo(String(candidate)))) {
        candidate += 1;
      }
      const nextNo = String(candidate);
      return api.addPaperQuestion(paperId!, {
        no: nextNo,
        kind: 'written',
        maxScore: 5,
        stemLatex: `请编辑第 ${nextNo} 题题干（支持 LaTeX）`,
      });
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      refreshReferences(queryClient);
      setSelectedQid(created.id);
      setSelectionAnchorQid(created.id);
      push(`已新增第 ${created.no} 题`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => addQuestionLock.release(),
  });

  const indexMutation = useMutation({
    mutationFn: () => api.indexPaper(paperId!, true),
    onSuccess: () => push('已提交后台智能检索索引任务', 'success'),
    onError: (err) => push((err as Error).message, 'error'),
  });

  const retryMutation = useMutation({
    mutationFn: () => api.runPaper(paperId!),
    onSuccess: (updated) => {
      // 立即将缓存切入 queued 态，避免 GET 刷新或 SSE 延迟期间提取模板下拉框提前解锁
      queryClient.setQueryData<PaperDetail | undefined>(['paper', paperId], (prev) =>
        prev ? { ...prev, ...updated, status: updated?.status ?? 'queued' } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      push('已重新启动整卷 LaTeX 提取', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  if (paperQuery.isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[var(--ink-muted)]">
        <Spinner className="mr-2" />
        正在载入试卷校对台…
      </div>
    );
  }

  if (paperQuery.isError || !paper) {
    return (
      <div className="p-8">
        <EmptyState
          icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-wrong)]" />}
          title="无法加载试卷"
          description={(paperQuery.error as Error)?.message ?? '试卷不存在'}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                variant="primary"
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                onClick={() => void paperQuery.refetch()}
              >
                <RotateCw className="h-3.5 w-3.5" />
                重新加载
              </Button>
              <Button
                variant="secondary"
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                onClick={() => navigate('/papers?tab=papers')}
              >
                返回试卷
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  const meta = getPaperStatusMeta(paper.status);
  const activeQ = questions.find((q) => q.id === selectedQid) ?? questions[0] ?? null;
  const pageUrl = paper.pageCount > 0 ? api.paperPageUrl(paper.id, page, 'full') : null;
  const hasSourceFiles = (paper.sourceFiles?.length ?? 0) > 0;
  const isDocxOnly =
    hasSourceFiles &&
    paper.sourceFiles.every((f) => f.mime === DOCX_MIME) &&
    paper.pageCount === 0;
  const isSourceLessPaper =
    paper.status === 'done' && paper.pageCount === 0 && !hasSourceFiles;
  const hasVisualSourcePanel = !isDocxOnly && !isSourceLessPaper;
  const isSourceRenderFailed =
    hasVisualSourcePanel && paper.status === 'done' && paper.pageCount === 0;
  const effectiveShowSourceViewer = hasVisualSourcePanel && showSourceViewer;

  const performOutlineQuestionClick = (qid: string, shiftKey: boolean) => {
    setFocusPartRequest(null);
    if (shiftKey && questions.length > 1) {
      const validAnchorId =
        selectionAnchorQid && questions.some((q) => q.id === selectionAnchorQid)
          ? selectionAnchorQid
          : (activeQ?.id ?? qid);
      const anchorIdx = questions.findIndex((q) => q.id === validAnchorId);
      const targetIdx = questions.findIndex((q) => q.id === qid);
      if (anchorIdx >= 0 && targetIdx >= 0) {
        const start = Math.min(anchorIdx, targetIdx);
        const end = Math.max(anchorIdx, targetIdx);
        const rangeIds = questions.slice(start, end + 1).map((q) => q.id);
        setMultiSelectMode(true);
        setMobileOutlineOpen(true);
        setSelectedQids(rangeIds);
        setSelectedQid(qid);
        setSelectionAnchorQid(validAnchorId);
        return;
      }
    }
    if (multiSelectMode) {
      setSelectedQids((prev) =>
        prev.includes(qid) ? prev.filter((id) => id !== qid) : [...prev, qid],
      );
      setSelectionAnchorQid(qid);
      setSelectedQid(qid);
      return;
    }
    setSelectedQid(qid);
    setSelectionAnchorQid(qid);
  };

  const executePendingDirtyAction = (action: PendingPaperDirtyAction) => {
    if (action.kind === 'select_question') {
      performOutlineQuestionClick(action.qid, action.shiftKey);
      if (action.focusPartId) {
        const targetPartId = action.focusPartId;
        setFocusPartRequest((prev) => ({
          partId: targetPartId,
          seq: (prev?.seq ?? 0) + 1,
        }));
      }
      return;
    }
    if (action.kind === 'navigate') {
      bypassRouteBlockerRef.current = true;
      navigate(action.to);
      queueMicrotask(() => {
        bypassRouteBlockerRef.current = false;
      });
      return;
    }
    if (action.kind === 'add_question') {
      addQuestionLock.trigger(() => addQuestionMutation.mutate());
      return;
    }
    if (action.kind === 'open_photo_capture') {
      setPhotoCaptureOpen(true);
      return;
    }
    if (action.kind === 'reextract_paper') {
      retryMutation.mutate();
      return;
    }
    if (action.kind === 'open_full_latex') {
      setShowFullLatex(true);
      return;
    }
    if (action.exportKind === 'json') {
      void executePaperExport(paper, 'json', action.showAnswers);
    } else {
      void handleRequestPaperExport(action.exportKind, { showAnswers: action.showAnswers });
    }
  };

  const guardDirtyAction = (action: PendingPaperDirtyAction) => {
    if (activeEditorHandleRef.current?.isDirty()) {
      setPendingDirtyAction(action);
      return;
    }
    executePendingDirtyAction(action);
  };

  const openSmartMerge = (targets: PaperQuestion[]) => {
    if (targets.length < 2) return;
    const handle = activeEditorHandleRef.current;
    if (handle && targets.some((q) => q.id === handle.questionId) && handle.isDirty()) {
      void handle
        .saveBeforeMerge()
        .then((savedQuestion) => {
          const updatedTargets = targets.map((q) =>
            q.id === savedQuestion.id ? savedQuestion : q,
          );
          setMergeTargets(updatedTargets);
          setMergeDialogOpen(true);
        })
        .catch(() => {
          // saveMutation 已弹出具体错误提示，阻止打开合并弹窗以免静默丢失未保存改动
        });
      return;
    }
    setMergeTargets(targets);
    setMergeDialogOpen(true);
  };

  const clearMultiSelect = () => {
    setMultiSelectMode(false);
    setSelectedQids([]);
  };

  const handleOutlineQuestionClick = (qid: string, shiftKey: boolean) => {
    if (qid !== activeQ?.id && activeEditorHandleRef.current?.isDirty()) {
      setPendingDirtyAction({ kind: 'select_question', qid, shiftKey });
      return;
    }
    performOutlineQuestionClick(qid, shiftKey);
  };

  const toggleGroupSelection = (groupChildIds: string[]) => {
    setSelectedQids((prev) => {
      const prevSet = new Set(prev);
      const allSelected = groupChildIds.every((id) => prevSet.has(id));
      if (allSelected) {
        return prev.filter((id) => !groupChildIds.includes(id));
      }
      const merged = [...prev];
      for (const id of groupChildIds) {
        if (!prevSet.has(id)) merged.push(id);
      }
      return merged;
    });
    if (groupChildIds[0]) setSelectionAnchorQid(groupChildIds[0]);
  };

  const handleQuestionsMerged = (merged: PaperQuestion, mergedIds: string[]) => {
    const removedSet = new Set(mergedIds.filter((id) => id !== merged.id));
    queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) => {
      if (!prev) return prev;
      const nextQuestions = prev.questions
        .filter((q) => !removedSet.has(q.id))
        .map((q) => (q.id === merged.id ? merged : q))
        .map((q, orderIndex) => ({ ...q, orderIndex }));
      return { ...prev, questions: nextQuestions };
    });
    clearMultiSelect();
    setSelectedQid(merged.id);
    setSelectionAnchorQid(merged.id);
    setEditorRevision((v) => v + 1);
    void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
    void queryClient.invalidateQueries({ queryKey: ['papers'] });
    refreshReferences(queryClient);
    push(`已将 ${mergedIds.length} 道题合并为第 ${merged.no} 题（${formatScore(merged.maxScore)} 分）`, 'success');
  };

  const copyFullLatex = async () => {
    try {
      await navigator.clipboard.writeText(paper.fullLatex);
      setCopiedTex(true);
      push('已复制整卷 LaTeX 源码', 'success');
      setTimeout(() => setCopiedTex(false), 2000);
    } catch {
      push('复制失败，请手动全选复制', 'error');
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* 顶栏 */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-5 py-2.5">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            to="/papers?tab=papers"
            aria-label="返回试卷"
            onClick={(e) => {
              if (activeEditorHandleRef.current?.isDirty()) {
                e.preventDefault();
                setPendingDirtyAction({ kind: 'navigate', to: '/papers?tab=papers' });
              }
            }}
            className={cn(
              'inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded p-1.5 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]',
              SOLID_FOCUS_RING,
            )}
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          {editingMeta ? (
            <div className="flex flex-wrap items-center gap-2">
              <Input
                aria-label="试卷名称"
                value={metaTitle}
                onChange={(e) => setMetaTitle(e.target.value)}
                className={cn('sm:h-7 max-sm:min-h-[40px] w-56 max-sm:w-full sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
              />
              <Input
                aria-label="学科"
                value={metaSubject}
                onChange={(e) => setMetaSubject(e.target.value)}
                placeholder="学科"
                className={cn('sm:h-7 max-sm:min-h-[40px] w-24 max-sm:flex-1 sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
              />
              <Button
                size="sm"
                variant="primary"
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                loading={updateMetaMutation.isPending}
                onClick={() => updateMetaMutation.mutate()}
              >
                保存
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                onClick={() => setEditingMeta(false)}
              >
                取消
              </Button>
            </div>
          ) : (
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="min-w-0 truncate font-display text-base font-semibold text-[var(--ink-primary)]">
                  <button
                    type="button"
                    onClick={() => {
                      setMetaTitle(paper.title);
                      setMetaSubject(paper.subject);
                      setEditingMeta(true);
                    }}
                    title="点击编辑名称与学科"
                    className={cn(
                      'inline-flex max-sm:min-h-[40px] items-center max-w-full truncate rounded-[3px] text-left hover:text-[var(--brand)] cursor-pointer',
                      SOLID_FOCUS_RING,
                    )}
                  >
                    {paper.title}
                  </button>
                </h1>
                {paper.subject && <Badge tone="neutral">{paper.subject}</Badge>}
                <Badge tone={meta.tone} pulse={meta.pulse} className="bg-[var(--bg-subtle)]">
                  {meta.label}
                </Badge>
                {connection === 'reconnecting' && (
                  <div className="inline-flex items-center gap-1.5">
                    <Badge tone="review">
                      <WifiOff className="h-3 w-3" />
                      连接恢复中…
                    </Badge>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={paperQuery.isFetching}
                      onClick={() => void paperQuery.refetch()}
                      className={cn('sm:h-6 max-sm:min-h-[40px] px-2 text-[11px]', SOLID_FOCUS_RING)}
                    >
                      <RotateCw className="h-3 w-3" />
                      刷新状态
                    </Button>
                  </div>
                )}
              </div>
              <p className="text-[11px] text-[var(--ink-muted)]">
                {paper.status === 'done'
                  ? `共 ${outline.parentGroupCount} 大题 / ${questions.length} 小问 · 全卷总分 ${formatScore(outline.totalScore)} 分`
                  : paper.progressText || '正在后台提取试卷结构化 LaTeX…'}
              </p>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!isDocxOnly && (
            <div className="flex items-center gap-1.5">
              <BookOpenText className="hidden h-3.5 w-3.5 text-[var(--ink-muted)] sm:block" />
              <Select
                aria-label="试卷提取口径模板"
                size="sm"
                value={currentPaperTemplateId}
                options={extractPromptOptions}
                disabled={
                  updateTemplateMutation.isPending ||
                  retryMutation.isPending ||
                  ['queued', 'extracting'].includes(paper.status)
                }
                onValueChange={(val) => {
                  if (val === currentPaperTemplateId) return;
                  updateTemplateMutation.mutate(val);
                }}
                className={cn('w-44 xl:min-w-[224px] max-sm:min-h-[40px] max-sm:text-[16px]', SOLID_FOCUS_RING)}
              />
              {extractTemplatesQuery.isError && (
                <Button
                  size="sm"
                  variant="ghost"
                  className={cn('max-sm:min-h-[40px] text-[11px] text-[var(--verdict-wrong)]', SOLID_FOCUS_RING)}
                  onClick={() => void extractTemplatesQuery.refetch()}
                >
                  重试
                </Button>
              )}
            </div>
          )}
          {paper.status === 'done' && (
            <>
              {redraws.pending.length > 0 && (
                <Badge tone="neutral">配图重绘中… {redraws.pending.length}</Badge>
              )}
              {layout.switcher}
              <Button
                size="sm"
                variant="secondary"
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                onClick={() => guardDirtyAction({ kind: 'open_photo_capture' })}
              >
                <Camera className="h-3.5 w-3.5 text-[var(--brand)]" />
                拍照录题
              </Button>
              {hasVisualSourcePanel && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setShowSourceViewer((v) => !v)}
                  className={cn('hidden lg:inline-flex', SOLID_FOCUS_RING)}
                >
                  <PanelLeft className="h-3.5 w-3.5" />
                  {showSourceViewer ? '收起原卷' : '展开原卷'}
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                onClick={() => guardDirtyAction({ kind: 'open_full_latex' })}
              >
                <Code2 className="h-3.5 w-3.5" />
                整卷 LaTeX
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={Boolean(exportingFormat)}
                    className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                  >
                    <Download className="h-3.5 w-3.5" />
                    导出 / 更多
                    <ChevronDown className="h-3 w-3 opacity-70" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-64">
                  <DropdownMenuItem
                    disabled={Boolean(exportingFormat)}
                    onSelect={() => guardDirtyAction({ kind: 'export', exportKind: 'tex', showAnswers: true })}
                  >
                    导出 LaTeX（含图打包 / 卷末答案）
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={Boolean(exportingFormat)}
                    onSelect={() => guardDirtyAction({ kind: 'export', exportKind: 'md', showAnswers: true })}
                  >
                    导出 Markdown（含图打包 / 卷末答案）
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={Boolean(exportingFormat)}
                    onSelect={() => guardDirtyAction({ kind: 'export', exportKind: 'tex', showAnswers: false })}
                  >
                    导出纯试题 LaTeX（不含答案）
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={Boolean(exportingFormat)}
                    onSelect={() => guardDirtyAction({ kind: 'export', exportKind: 'json', showAnswers: true })}
                  >
                    导出结构化数据 (.json)
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={indexMutation.isPending}
                    onSelect={() => indexMutation.mutate()}
                    className="flex-col items-start gap-0.5 py-2"
                  >
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ink-primary)]">
                      <Sparkles className="h-3.5 w-3.5 text-[var(--verdict-info)]" />
                      {indexMutation.isPending ? '正在提交检索索引任务…' : '重建检索索引'}
                    </span>
                    <span className="text-[11px] font-normal leading-snug text-[var(--ink-muted)] whitespace-normal">
                      系统已自动建立检索索引，题库变更后可按需手动刷新
                    </span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => guardDirtyAction({ kind: 'navigate', to: `/batches?create=assignment&paperId=${encodeURIComponent(paper.id)}` })}
              >
                布置作业
              </Button>
              <Button
                size="sm"
                variant="secondary"
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                onClick={() => guardDirtyAction({ kind: 'navigate', to: `/batches?paperId=${paper.id}` })}
              >
                <ClipboardCheck className="h-3.5 w-3.5" />
                用此卷阅卷
              </Button>
            </>
          )}
          {!isDocxOnly && (paper.status === 'failed' || paper.status === 'done') && (
            <Button
              size="sm"
              variant="ghost"
              title="按当前提取模板重新提取整卷"
              aria-label="重新提取整卷"
              className={cn('max-sm:min-h-[40px] max-sm:min-w-[40px]', SOLID_FOCUS_RING)}
              disabled={updateTemplateMutation.isPending}
              loading={retryMutation.isPending}
              onClick={() => guardDirtyAction({ kind: 'reextract_paper' })}
            >
              <RotateCw className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </header>

      {isDocxOnly && paper.status === 'done' && (
        <div
          data-slot="docx-paper-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-subtle)]/75 px-5 py-1.5 text-xs text-[var(--ink-secondary)]"
        >
          <div className="flex items-center gap-2">
            <Badge tone="info">Word 原生直导</Badge>
            <span>Word 原生导入试卷，可直接编辑题目或拍照补录新题。</span>
          </div>
        </div>
      )}

      {paper.sourceKind === 'draft' && (
        <div
          data-slot="draft-paper-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/75 px-5 py-2 text-xs"
        >
          <div className="flex items-center gap-2 text-[var(--ink-primary)]">
            <Badge tone="review">草稿试卷</Badge>
            <span>核对后可转为正式试卷。待确认题目需在题库单独入库。</span>
          </div>
          <Button
            size="sm"
            variant="brand"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            loading={promoteDraftToLibraryMutation.isPending}
            onClick={() => promoteDraftToLibraryMutation.mutate()}
          >
            <Check className="h-3.5 w-3.5" />
            转为正式卷
          </Button>
        </div>
      )}

      {/* 主体：左原卷图 + 题号索引条 + 中 LaTeX 编辑 + 右 KaTeX/SVG 预览 */}
      {paper.status === 'failed' ? (
        <div className="flex flex-1 items-center justify-center overflow-y-auto p-6">
          <div className="mx-auto w-full max-w-2xl">
            <ErrorDiagnosticPanel
              variant="card"
              title="试卷提取未能完成"
              error={paper.error}
              submissionLabel={paper.title}
              actions={
                <>
                  <Button
                    variant="secondary"
                    className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                    onClick={() => navigate('/papers?tab=papers')}
                  >
                    返回试卷
                  </Button>
                  <Button
                    variant="primary"
                    className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                    disabled={updateTemplateMutation.isPending}
                    loading={retryMutation.isPending}
                    onClick={() => retryMutation.mutate()}
                  >
                    <RotateCw className="h-3.5 w-3.5" />
                    重新提取
                  </Button>
                </>
              }
            />
          </div>
        </div>
      ) : paper.status !== 'done' ? (
        paper.pageCount > 0 ? (
          <div
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
            data-slot="paper-extracting-split"
            data-narrow-pane={extractNarrowPane}
          >
            {/* 窄屏（<1024px）提供提取进度 / 原卷预览顶部切换条 */}
            <div
              data-slot="paper-extract-narrow-switcher"
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-canvas)] px-4 py-2 lg:hidden"
            >
              <SegmentedControl
                aria-label="窄屏提取进度与原卷切换"
                size="xs"
                value={extractNarrowPane}
                onValueChange={setExtractNarrowPane}
                className="max-sm:[&_button]:min-h-[40px] max-sm:[&_button]:px-3 [&_button]:focus-visible:ring-[var(--brand)] [&_button]:focus-visible:ring-offset-1 [&_button]:focus-visible:ring-offset-[var(--bg-surface)]"
                options={[
                  { value: 'progress', label: '提取进度' },
                  { value: 'viewer', label: `原卷预览（${paper.pageCount} 页）` },
                ]}
              />
              <span className="truncate font-mono-data text-[11px] text-[var(--ink-muted)]">
                第 {page} / {paper.pageCount} 页
              </span>
            </div>

            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div
                className={cn(
                  'min-h-0 min-w-0 flex-col border-r border-[var(--border-default)] lg:flex lg:w-[50%]',
                  extractNarrowPane === 'viewer' ? 'flex w-full' : 'hidden',
                )}
              >
                <PageViewer
                  documentKey={paper.id}
                  imageUrl={pageUrl}
                  page={page}
                  totalPages={paper.pageCount}
                  onPageChange={setPage}
                />
              </div>
              <div
                className={cn(
                  'min-h-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)] p-5 sm:p-8 lg:flex lg:items-center lg:justify-center',
                  extractNarrowPane === 'progress' ? 'flex items-start justify-center lg:items-center' : 'hidden',
                )}
              >
                <TaskProgressPanel
                  mode="extract"
                  status={paper.status}
                  progressText={paper.progressText}
                  pageCount={paper.pageCount}
                  startedAt={resolveTaskStartedAt(paper.createdAt, paper.updatedAt)}
                  backLabel="返回列表，后台继续处理"
                  onBack={() => navigate('/papers?tab=papers')}
                />
              </div>
            </div>
          </div>
        ) : (
          <div
            data-slot="paper-extracting-centered"
            className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto bg-[var(--bg-canvas)] p-6 sm:p-8"
          >
            <TaskProgressPanel
              mode="extract"
              status={paper.status}
              progressText={paper.progressText}
              pageCount={0}
              startedAt={resolveTaskStartedAt(paper.createdAt, paper.updatedAt)}
              backLabel="返回列表，后台继续处理"
              onBack={() => navigate('/papers?tab=papers')}
            />
          </div>
        )
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-narrow-pane={narrowPane}>
          {/* 半屏/窄屏（<1024px）提供清晰的原卷对照 / 题目编辑切换条；纯 Word 卷或无原卷题库组卷自动隐藏 */}
          {hasVisualSourcePanel && (
            <div
              data-slot="paper-narrow-switcher"
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-canvas)] px-4 py-2 lg:hidden"
            >
              <SegmentedControl
                aria-label="窄屏原卷与编辑切换"
                size="xs"
                value={narrowPane}
                onValueChange={setNarrowPane}
                className="max-sm:[&_button]:min-h-[40px] max-sm:[&_button]:px-3 [&_button]:focus-visible:ring-[var(--brand)] [&_button]:focus-visible:ring-offset-1 [&_button]:focus-visible:ring-offset-[var(--bg-surface)]"
                options={[
                  { value: 'editor', label: '题目编辑' },
                  {
                    value: 'viewer',
                    label:
                      paper.pageCount > 0
                        ? `原卷对照（${paper.pageCount} 页）`
                        : isSourceRenderFailed
                          ? '原卷对照（渲染失败）'
                          : '原卷对照（渲染中）',
                  },
                ]}
              />
              {activeQ && (
                <span className="truncate font-mono-data text-[11px] text-[var(--ink-muted)]">
                  当前：第 {activeQ.no} 题
                </span>
              )}
            </div>
          )}

          <Group
            data-slot="paper-split-group"
            orientation="horizontal"
            defaultLayout={effectiveShowSourceViewer ? editorLayout.defaultLayout : undefined}
            onLayoutChanged={effectiveShowSourceViewer ? editorLayout.onLayoutChanged : undefined}
            className={cn(
              'min-h-0 flex-1 overflow-hidden',
              // react-resizable-panels v4 会把 Panel 的 className 挂在内层 div 上，外层 [data-panel] 仍占 flex-grow；
              // 在 <1024px 下直接控制外层 #paper-viewer / #paper-editor 的显隐，彻底避免出现空白分栏占位。
              hasVisualSourcePanel && narrowPane === 'viewer'
                ? 'max-lg:[&>#paper-editor]:!hidden max-lg:[&>#paper-viewer]:!flex'
                : 'max-lg:[&>#paper-viewer]:!hidden max-lg:[&>#paper-editor]:!flex',
              !effectiveShowSourceViewer && narrowPane === 'viewer' && 'lg:[&>#paper-viewer]:!hidden',
            )}
          >
            {/* 左：原试卷高清阅读（宽屏可一键收起，窄屏可通过顶部分段条切至原卷对照；无原卷题库组卷不展示空白面板） */}
            {hasVisualSourcePanel && (effectiveShowSourceViewer || narrowPane === 'viewer') && (
              <>
                <Panel
                  id="paper-viewer"
                  defaultSize="34%"
                  minSize="20%"
                  className="flex h-full min-w-0 flex-col"
                >
                  <PageViewer
                    documentKey={paper.id}
                    imageUrl={pageUrl}
                    page={page}
                    totalPages={paper.pageCount}
                    onPageChange={setPage}
                    emptyState={isSourceRenderFailed ? 'failed' : 'waiting'}
                    emptyAction={
                      isSourceRenderFailed ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={updateTemplateMutation.isPending}
                          loading={retryMutation.isPending}
                          onClick={() => retryMutation.mutate()}
                        >
                          <RotateCw className="h-3.5 w-3.5" />
                          重新提取
                        </Button>
                      ) : undefined
                    }
                  />
                </Panel>
                {effectiveShowSourceViewer && (
                  <Separator className="hb-resize-handle hidden lg:block" aria-label="拖拽调节原卷与编辑区宽度" />
                )}
              </>
            )}

            {/* 题号树状大纲栏 + 编辑预览区 */}
            <Panel
              id="paper-editor"
              defaultSize={effectiveShowSourceViewer ? '66%' : '100%'}
              minSize="40%"
              className="flex min-w-0 flex-col sm:flex-row overflow-hidden"
            >
              {layout.focus && (
                <PaperEditorFocusRail questions={questions} activeId={activeQ?.id}
                  expanded={layout.expanded} onToggle={layout.toggleOutline} onSelect={handleOutlineQuestionClick} />
              )}
              <aside
                data-slot="paper-question-outline"
                aria-label="试卷题目树状大纲"
                className={cn('flex shrink-0 flex-col border-b border-[var(--border-default)] bg-[var(--bg-sidebar)]/60 sm:w-[216px] sm:border-b-0 sm:border-r lg:w-[248px] overflow-hidden', layout.focus && !layout.expanded && 'hidden')}
              >
                {/* 顶部常驻：整卷总分与题量看板 */}
                <div
                  data-slot="paper-outline-dashboard"
                  className="shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-surface)]/85 px-2.5 pt-2.5 pb-2 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span
                      data-slot="outline-total-score"
                      className="font-mono-data text-[13px] font-bold tabular-nums text-[var(--ink-primary)]"
                    >
                      全卷总分 {formatScore(outline.totalScore)} 分
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      {questions.length > 1 && (
                        <button
                          type="button"
                          aria-pressed={multiSelectMode}
                          title="多选批量合题（也可按住 Shift 点击题单连选）"
                          onClick={() => {
                            if (multiSelectMode) {
                              clearMultiSelect();
                            } else {
                              setMultiSelectMode(true);
                              setMobileOutlineOpen(true);
                              setSelectedQids(activeQ ? [activeQ.id] : []);
                              setSelectionAnchorQid(activeQ?.id ?? null);
                            }
                          }}
                          className={cn(
                            'inline-flex sm:h-6 max-sm:min-h-[40px] items-center rounded-[4px] border px-1.5 max-sm:px-3 text-[11px] max-sm:text-xs font-medium transition-colors cursor-pointer',
                            SOLID_FOCUS_RING,
                            multiSelectMode
                              ? 'border-[var(--brand)] bg-[var(--brand)] text-white'
                              : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
                          )}
                        >
                          多选
                        </button>
                      )}
                      <IconButton
                        aria-label="手动加题"
                        tooltip="新增一道题目"
                        disabled={addQuestionMutation.isPending || addQuestionLock.locked}
                        onClick={() => guardDirtyAction({ kind: 'add_question' })}
                        className={cn(
                          'sm:h-6 sm:w-6 max-sm:min-h-[40px] max-sm:min-w-[40px] text-[var(--verdict-info)]',
                          SOLID_FOCUS_RING,
                        )}
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </IconButton>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-1.5 text-[11px] text-[var(--ink-muted)]">
                    <span>
                      共 {outline.parentGroupCount} 大题 / {questions.length} 小问
                    </span>
                    <div className="flex items-center gap-2">
                      {outline.compositeGroupCount > 0 && (
                        <button
                          type="button"
                          aria-expanded={!allCompositeCollapsed}
                          aria-controls="paper-outline-tree-list"
                          onClick={() => {
                            if (allCompositeCollapsed) {
                              setCollapsedGroups({});
                            } else {
                              const next: Record<string, boolean> = {};
                              for (const node of outline.nodes) {
                                if (node.kind === 'group') next[node.key] = true;
                              }
                              setCollapsedGroups(next);
                            }
                          }}
                          className={cn(
                            'inline-flex max-sm:min-h-[40px] max-sm:px-1.5 items-center rounded-[3px] text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--brand)] cursor-pointer',
                            SOLID_FOCUS_RING,
                          )}
                        >
                          {allCompositeCollapsed ? '展开小问' : '折叠小问'}
                        </button>
                      )}
                      {questions.length > 0 && (
                        <button
                          type="button"
                          aria-expanded={mobileOutlineOpen}
                          aria-controls="paper-outline-tree-list"
                          onClick={() => setMobileOutlineOpen((v) => !v)}
                          className={cn(
                            'sm:hidden inline-flex min-h-[40px] px-1.5 items-center rounded-[3px] text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--brand)] cursor-pointer',
                            SOLID_FOCUS_RING,
                          )}
                        >
                          {mobileOutlineOpen ? '收起题单' : '展开题单'}
                        </button>
                      )}
                    </div>
                  </div>

                  {outline.suspectedGroupCount > 0 && (
                    <div
                      data-slot="outline-repeated-score-hint"
                      className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1 rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-2 py-1 text-[11px] leading-tight text-[var(--verdict-review)]"
                    >
                      <span
                        className="whitespace-nowrap leading-snug"
                        title={`检出 ${outline.suspectedGroupCount} 组小问疑似重复计入大题分，按共享分校准后约 ${formatScore(outline.calibratedTotalScore)} 分`}
                      >
                        疑似重复分 {outline.suspectedGroupCount} 组（校准 {formatScore(outline.calibratedTotalScore)} 分）
                      </span>
                      {firstSuspectedGroup && (
                        <button
                          type="button"
                          onClick={() =>
                            openSmartMerge(firstSuspectedGroup.children.map((c) => c.question))
                          }
                          className={cn(
                            'inline-flex max-sm:min-h-[40px] max-sm:px-2.5 items-center justify-center shrink-0 rounded-[3px] border border-[var(--verdict-review-border)] bg-white/85 px-1.5 py-0.5 text-[10px] font-semibold text-[var(--verdict-review)] hover:bg-white cursor-pointer',
                            SOLID_FOCUS_RING,
                          )}
                        >
                          合第{firstSuspectedGroup.parentNo}题
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Gradescope 式「父组 → 子问」缩进大纲树 */}
                <div
                  id="paper-outline-tree-list"
                tabIndex={-1}
                  className={cn(
                    'flex-1 overflow-y-auto p-1.5 space-y-0.5 max-sm:max-h-[232px]',
                    !mobileOutlineOpen && 'max-sm:hidden',
                  )}
                >
                  {outline.nodes.map((node) => {
                    if (node.kind === 'single') {
                      const q = node.question;
                      const active = q.id === activeQ?.id;
                      const checked = selectedQidSet.has(q.id);
                      const qParts = q.parts ?? [];
                      const hasInlineParts = qParts.length > 0;
                      const partsCollapsed = Boolean(collapsedGroups[`parts:${q.id}`]);
                      return (
                        <div key={q.id} data-slot={hasInlineParts ? 'outline-composite-single' : undefined}>
                          <motion.div
                            layout="position"
                            transition={{ duration: 0.18, ease: EASE_EDITORIAL }}
                            className={cn(
                              'flex w-full items-center rounded-[5px] border transition-colors',
                              multiSelectMode && checked
                                ? 'border-[var(--brand)] bg-[var(--brand-tint)] font-semibold text-[var(--brand-ink)]'
                                : active
                                  ? 'border-[var(--brand)] bg-[var(--bg-surface)] font-semibold text-[var(--brand)] shadow-2xs'
                                  : 'border-transparent text-[var(--ink-secondary)] hover:bg-black/[0.04]',
                            )}
                          >
                            {hasInlineParts && !multiSelectMode && (
                              <button
                                type="button"
                                aria-expanded={!partsCollapsed}
                                aria-label={partsCollapsed ? `展开第 ${node.displayNo} 题小问` : `收起第 ${node.displayNo} 题小问`}
                                onClick={() => {
                                  setCollapsedGroups((prev) => ({
                                    ...prev,
                                    [`parts:${q.id}`]: !prev[`parts:${q.id}`],
                                  }));
                                }}
                                className={cn(
                                  'inline-flex h-7 w-6 max-sm:min-h-[40px] max-sm:min-w-[36px] shrink-0 items-center justify-center rounded-l-[4px] text-[var(--ink-muted)] hover:bg-black/[0.06] cursor-pointer',
                                  SOLID_FOCUS_RING,
                                )}
                              >
                                {partsCollapsed ? (
                                  <ChevronRight className="h-3.5 w-3.5" />
                                ) : (
                                  <ChevronDown className="h-3.5 w-3.5" />
                                )}
                              </button>
                            )}
                            <button
                              type="button"
                              aria-current={active ? 'true' : undefined}
                              aria-pressed={multiSelectMode ? checked : undefined}
                              onClick={(e) => handleOutlineQuestionClick(q.id, e.shiftKey)}
                              className={cn(
                                'flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[4px] py-1.5 pr-2 max-sm:min-h-[40px] text-xs cursor-pointer',
                                hasInlineParts && !multiSelectMode ? 'pl-1' : 'pl-2',
                                SOLID_FOCUS_RING,
                              )}
                            >
                              <span className="flex min-w-0 items-center gap-1.5 truncate font-mono-data">
                                {multiSelectMode && (
                                  <span
                                    aria-hidden="true"
                                    className={cn(
                                      'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border',
                                      checked
                                        ? 'border-[var(--brand)] bg-[var(--brand)] text-white'
                                        : 'border-[var(--ink-muted)] bg-[var(--bg-surface)]',
                                    )}
                                  >
                                    {checked && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                                  </span>
                                )}
                                <span className="truncate">第 {node.displayNo} 题</span>
                                {hasInlineParts && (
                                  <span className="shrink-0 rounded-[3px] bg-[var(--brand-tint)] px-1 text-[10px] font-medium text-[var(--brand-ink)]">
                                    {qParts.length}问
                                  </span>
                                )}
                              </span>
                              <span className="font-mono-data text-[11px] tabular-nums text-[var(--ink-muted)]">
                                {formatScore(q.maxScore)}
                              </span>
                            </button>
                          </motion.div>
                          {hasInlineParts && !partsCollapsed && (
                            <div className="ml-3.5 mt-0.5 border-l border-[var(--border-default)] pl-2 space-y-0.5">
                              {qParts.map((part) => (
                                <button
                                  key={part.id}
                                  type="button"
                                  onClick={() => {
                                    if (q.id !== activeQ?.id && activeEditorHandleRef.current?.isDirty()) {
                                      setPendingDirtyAction({
                                        kind: 'select_question',
                                        qid: q.id,
                                        shiftKey: false,
                                        focusPartId: part.id,
                                      });
                                      return;
                                    }
                                    setSelectedQid(q.id);
                                    setSelectionAnchorQid(q.id);
                                    setFocusPartRequest((prev) => ({
                                      partId: part.id,
                                      seq: (prev?.seq ?? 0) + 1,
                                    }));
                                  }}
                                  className={cn(
                                    'flex w-full items-center justify-between gap-1.5 rounded-[4px] px-2 py-1 max-sm:min-h-[36px] text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-black/[0.04] hover:text-[var(--brand)] cursor-pointer',
                                    SOLID_FOCUS_RING,
                                  )}
                                >
                                  <span className="truncate font-mono-data">{part.partNo}</span>
                                  <span className="font-mono-data text-[10.5px] tabular-nums text-[var(--ink-muted)]">
                                    {formatScore(part.maxScore)}分
                                  </span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    }

                    const collapsed = Boolean(collapsedGroups[node.key]);
                    const groupChildIds = node.children.map((c) => c.question.id);
                    const selectedGroupCount = groupChildIds.reduce(
                      (cnt, id) => cnt + (selectedQidSet.has(id) ? 1 : 0),
                      0,
                    );
                    const allGroupSelected =
                      groupChildIds.length > 0 && selectedGroupCount === groupChildIds.length;
                    const someGroupSelected = selectedGroupCount > 0 && !allGroupSelected;
                    const hasActiveChild = groupChildIds.includes(activeQ?.id ?? '');
                    const groupChildrenDomId = `outline-group-children-${node.key}`;

                    return (
                      <div key={node.key} data-slot="outline-parent-group" data-parent-no={node.parentNo}>
                        <div
                          className={cn(
                            'flex items-center justify-between gap-1 rounded-[5px] px-1.5 py-1 max-sm:min-h-[40px] text-xs transition-colors',
                            collapsed && hasActiveChild
                              ? 'bg-[var(--brand-tint)]/75 text-[var(--brand-ink)]'
                              : 'text-[var(--ink-primary)] hover:bg-black/[0.035]',
                          )}
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-1">
                            {multiSelectMode && (
                              <span className="inline-flex shrink-0 items-center justify-center max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:-ml-1.5">
                                <Checkbox
                                  aria-label={`全选第 ${node.parentNo} 题所有小问`}
                                  checked={
                                    allGroupSelected
                                      ? true
                                      : someGroupSelected
                                        ? 'indeterminate'
                                        : false
                                  }
                                  onCheckedChange={() => toggleGroupSelection(groupChildIds)}
                                  className={cn(
                                    'relative h-3.5 w-3.5 max-sm:after:absolute max-sm:after:-inset-[13px] max-sm:after:content-[""]',
                                    'data-[state=unchecked]:border-[var(--ink-muted)]',
                                    'data-[state=indeterminate]:border-[var(--brand)] data-[state=indeterminate]:bg-[var(--brand)] [&[data-state=indeterminate]_svg]:hidden data-[state=indeterminate]:before:block data-[state=indeterminate]:before:h-[2px] data-[state=indeterminate]:before:w-2 data-[state=indeterminate]:before:rounded-full data-[state=indeterminate]:before:bg-white',
                                    SOLID_FOCUS_RING,
                                  )}
                                />
                              </span>
                            )}
                            <button
                              type="button"
                              aria-expanded={!collapsed}
                              aria-controls={groupChildrenDomId}
                              onClick={() =>
                                setCollapsedGroups((prev) => ({
                                  ...prev,
                                  [node.key]: !prev[node.key],
                                }))
                              }
                              className={cn(
                                'flex min-w-0 flex-1 max-sm:min-h-[40px] items-center gap-1 rounded-[3px] py-0.5 text-left font-mono-data text-xs font-semibold text-[var(--ink-primary)] cursor-pointer',
                                SOLID_FOCUS_RING,
                              )}
                            >
                              {collapsed ? (
                                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                              ) : (
                                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                              )}
                              <span className="truncate">第 {node.parentNo} 题</span>
                            </button>
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            {node.suspectedRepeatedScore ? (
                              <span
                                title={`各小问均为 ${formatScore(node.uniformScore!)} 分，疑似重复计入原卷大题总分`}
                                className="rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-1 py-0.5 leading-none font-mono-data text-[10px] font-semibold tabular-nums text-[var(--verdict-review)]"
                              >
                                {formatScore(node.subtotalScore)}分?
                              </span>
                            ) : (
                              <span className="font-mono-data text-[11px] tabular-nums text-[var(--ink-muted)]">
                                {formatScore(node.subtotalScore)}分
                              </span>
                            )}
                            <button
                              type="button"
                              title={`将 ${node.rangeLabel} 合并为第 ${node.parentNo} 题`}
                              aria-label={`将 ${node.rangeLabel} 合并为第 ${node.parentNo} 题 · 合题`}
                              onClick={(e) => {
                                e.stopPropagation();
                                openSmartMerge(node.children.map((c) => c.question));
                              }}
                              className={cn(
                                'inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:px-2.5 items-center justify-center rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 py-0.5 text-[10px] max-sm:text-[11px] font-semibold leading-tight text-[var(--brand-ink)] transition-colors hover:border-[var(--brand)] hover:bg-[var(--brand)] hover:text-white cursor-pointer',
                                SOLID_FOCUS_RING,
                              )}
                            >
                              合题
                            </button>
                          </div>
                        </div>

                        {!collapsed && (
                          <div
                            id={groupChildrenDomId}
                            role="group"
                            aria-label={`第 ${node.parentNo} 题小问`}
                            className="border-l border-[var(--ink-muted)]/45 ml-2.5 pl-2 space-y-0.5 py-0.5"
                          >
                            {node.children.map((child) => {
                              const q = child.question;
                              const active = q.id === activeQ?.id;
                              const checked = selectedQidSet.has(q.id);
                              return (
                                <motion.button
                                  layout="position"
                                  transition={{ duration: 0.18, ease: EASE_EDITORIAL }}
                                  key={q.id}
                                  type="button"
                                  aria-current={active ? 'true' : undefined}
                                  aria-pressed={multiSelectMode ? checked : undefined}
                                  title={`第 ${q.no} 题（${formatScore(q.maxScore)} 分）`}
                                  onClick={(e) => handleOutlineQuestionClick(q.id, e.shiftKey)}
                                  className={cn(
                                    'flex w-full items-center justify-between gap-2 rounded-[4px] border px-2 py-1 max-sm:min-h-[40px] text-xs transition-colors cursor-pointer',
                                    SOLID_FOCUS_RING,
                                    multiSelectMode && checked
                                      ? 'border-[var(--brand)] bg-[var(--brand-tint)] font-semibold text-[var(--brand-ink)]'
                                      : active
                                        ? 'border-[var(--brand)] bg-[var(--bg-surface)] font-semibold text-[var(--brand)] shadow-2xs'
                                        : 'border-transparent text-[var(--ink-secondary)] hover:bg-black/[0.04]',
                                  )}
                                >
                                  <span className="flex min-w-0 items-center gap-1.5 truncate font-mono-data">
                                    {multiSelectMode && (
                                      <span
                                        aria-hidden="true"
                                        className={cn(
                                          'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border',
                                          checked
                                            ? 'border-[var(--brand)] bg-[var(--brand)] text-white'
                                            : 'border-[var(--ink-muted)] bg-[var(--bg-surface)]',
                                        )}
                                      >
                                        {checked && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                                      </span>
                                    )}
                                    <span className="truncate">{child.subLabel}</span>
                                  </span>
                                  <span className="font-mono-data text-[11px] tabular-nums text-[var(--ink-muted)]">
                                    {formatScore(q.maxScore)}
                                  </span>
                                </motion.button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* 多选批量合题底部浮条 */}
                {(multiSelectMode || pickedForBatch.length >= 2) &&
                  (pickedForBatch.length >= 2 ? (
                    batchMergeAnalysis.areContiguous ? (
                      <div
                        data-slot="outline-batch-merge-bar"
                        className="shrink-0 border-t border-[var(--brand-border)] bg-[var(--brand-tint)] px-2.5 py-2 space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-[var(--brand-ink)]">
                          <span className="truncate font-mono-data">
                            {pickedForBatch[0].no}–{pickedForBatch[pickedForBatch.length - 1].no}
                          </span>
                          <button
                            type="button"
                            onClick={clearMultiSelect}
                            className={cn(
                              'inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:px-2 items-center justify-center rounded-[3px] shrink-0 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer',
                              SOLID_FOCUS_RING,
                            )}
                          >
                            取消
                          </button>
                        </div>
                        <Button
                          size="sm"
                          variant="brand"
                          className={cn('w-full max-sm:min-h-[40px] text-xs', SOLID_FOCUS_RING)}
                          onClick={() => openSmartMerge(pickedForBatch)}
                        >
                          <Merge className="h-3.5 w-3.5" />
                          已选 {pickedForBatch.length} 题 · 合并为 1 题
                        </Button>
                      </div>
                    ) : (
                      <div
                        data-slot="outline-batch-merge-bar"
                        className="shrink-0 border-t border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-2.5 py-2 text-[11px] text-[var(--verdict-review)] space-y-1"
                      >
                        <p className="font-medium leading-snug">
                          已选 {pickedForBatch.length} 题 · 请选择相邻连续的题目合并
                        </p>
                        <div className="flex items-center justify-between">
                          <button
                            type="button"
                            onClick={() => setSelectedQids(activeQ ? [activeQ.id] : [])}
                            className={cn(
                              'inline-flex max-sm:min-h-[40px] max-sm:px-2 items-center rounded-[3px] font-semibold underline underline-offset-2 cursor-pointer',
                              SOLID_FOCUS_RING,
                            )}
                          >
                            重新连选
                          </button>
                          <button
                            type="button"
                            onClick={clearMultiSelect}
                            className={cn(
                              'inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:px-2 items-center justify-center rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer',
                              SOLID_FOCUS_RING,
                            )}
                          >
                            退出
                          </button>
                        </div>
                      </div>
                    )
                  ) : (
                    <div
                      data-slot="outline-batch-merge-bar"
                      className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] text-[var(--ink-muted)]"
                    >
                      <span className="truncate">
                        勾选<span className="max-sm:hidden">或 Shift+点击连选</span>相邻题
                      </span>
                      <button
                        type="button"
                        onClick={clearMultiSelect}
                        className={cn(
                          'inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:px-2 items-center justify-center rounded-[3px] shrink-0 font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer',
                          SOLID_FOCUS_RING,
                        )}
                      >
                        退出
                      </button>
                    </div>
                  ))}
              </aside>

              {activeQ ? (
                <ContentSoftSwap
                  swapKey={activeQ.id}
                  className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                >
                <QuestionEditorPane
                  focusLayout={layout.focus}
                  redraws={redraws}
                  key={`${activeQ.id}:${editorRevision}`}
                  paperId={paper.id}
                  pageCount={paper.pageCount}
                  currentPage={page}
                  question={activeQ}
                  nextQuestion={questions[questions.findIndex((x) => x.id === activeQ.id) + 1] ?? null}
                  focusPartRequest={focusPartRequest}
                  recropRequest={recropRequest}
                  onConsumeRecropRequest={(seq) =>
                    setRecropRequest((prev) => (prev?.seq === seq ? null : prev))
                  }
                  editorHandleRef={activeEditorHandleRef}
                  onDeleted={(deletedId) => {
                    const index = questions.findIndex((item) => item.id === deletedId);
                    const next = questions[index + 1] ?? questions[index - 1];
                    setSelectedQid(next?.id ?? null);
                    setSelectionAnchorQid(null);
                    if (next) {
                      requestAnimationFrame(() => {
                        const nextFocus = document.querySelector<HTMLElement>('#paper-outline-tree-list button[aria-current="true"]')
                          ?? document.querySelector<HTMLElement>('#paper-outline-tree-list');
                        nextFocus?.focus({ preventScroll: true });
                      });
                    } else {
                      requestAnimationFrame(() => {
                        document.querySelector<HTMLElement>('[data-slot="paper-empty-actions"] button')?.focus({ preventScroll: true });
                      });
                    }
                  }}
                  onStaleReload={async () => {
                    await queryClient.refetchQueries({ queryKey: ['paper', paperId] });
                    setEditorRevision((v) => v + 1);
                  }}
                  onSelectQuestion={(qid, rebuild) => {
                    setSelectedQid(qid);
                    setSelectionAnchorQid(qid);
                    if (rebuild) setEditorRevision((v) => v + 1);
                  }}
                  onRequestMerge={openSmartMerge}
                />
                </ContentSoftSwap>
              ) : (
                <div className="flex flex-1 items-center justify-center p-6">
                  <EmptyState
                    icon={<FileCode2 className="h-6 w-6" />}
                    title="试卷中暂无题目"
                    action={
                      <div data-slot="paper-empty-actions" className="flex flex-wrap items-center justify-center gap-2">
                        <Button
                          variant="secondary"
                          className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                          onClick={() => setPhotoCaptureOpen(true)}
                        >
                          <Camera className="h-4 w-4 text-[var(--brand)]" />
                          拍照录题
                        </Button>
                        <Button
                          variant="primary"
                          className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                          loading={addQuestionMutation.isPending || addQuestionLock.locked}
                          disabled={addQuestionMutation.isPending || addQuestionLock.locked}
                          onClick={() => addQuestionLock.trigger(() => addQuestionMutation.mutate())}
                        >
                          <Plus className="h-4 w-4" />
                          添加第一道题
                        </Button>
                      </div>
                    }
                  />
                </div>
              )}
            </Panel>
          </Group>
        </div>
      )}

      <PaperPhotoCaptureDialog
        open={photoCaptureOpen}
        onOpenChange={setPhotoCaptureOpen}
        paperId={paper.id}
        existingQuestions={questions}
        onAdded={(created) => {
          void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
          void queryClient.invalidateQueries({ queryKey: ['papers'] });
          refreshReferences(queryClient);
          setSelectedQid(created.id);
          setSelectionAnchorQid(created.id);
        }}
      />

      {mergeTargets.length >= 2 && (
        <PaperSmartMergeDialog
          key={mergeTargets.map((q) => q.id).join(',')}
          open={mergeDialogOpen}
          onOpenChange={setMergeDialogOpen}
          paperId={paper.id}
          targetQuestions={mergeTargets}
          allQuestions={questions}
          onMerged={handleQuestionsMerged}
        />
      )}

      {/* 整卷 LaTeX 源码查看与复制弹窗 */}
      <ModalDialog
        open={showFullLatex}
        onOpenChange={setShowFullLatex}
        title={`${paper.title} · 整卷 LaTeX 源码`}
        widthClass="max-w-3xl"
        footer={
          <>
            <Button
              size="sm"
              variant="secondary"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              onClick={() => void copyFullLatex()}
            >
              {copiedTex ? <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedTex ? '已复制' : '复制全文'}
            </Button>
            <Button
              size="sm"
              variant="primary"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              loading={Boolean(exportingFormat)}
              onClick={() => {
                setShowFullLatex(false);
                guardDirtyAction({ kind: 'export', exportKind: 'tex', showAnswers: true });
              }}
            >
              <Download className="h-3.5 w-3.5" />
              导出 LaTeX
            </Button>
          </>
        }
      >
        <pre className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-4 font-mono-data text-xs leading-relaxed text-[var(--ink-primary)] whitespace-pre-wrap">
          {paper.fullLatex || '（暂无整卷源码）'}
        </pre>
      </ModalDialog>

      <PaperExportPreflightDialog
        open={preflightDialog.open}
        onOpenChange={(open) =>
          setPreflightDialog((prev) => ({ ...prev, open, error: open ? prev.error : undefined }))
        }
        onCloseAutoFocus={(event) => {
          const pending = pendingJumpFocusRef.current;
          pendingJumpFocusRef.current = null;
          if (!pending) return;
          const partTarget = pending.partId
            ? (document.querySelector<HTMLElement>(
                `#part-editor-${pending.partId} textarea, #part-editor-${pending.partId} input, #part-editor-${pending.partId} button`,
              ) ?? document.getElementById(`part-editor-${pending.partId}`))
            : null;
          const outlineTarget = document.querySelector<HTMLElement>(
            '#paper-outline-tree-list button[aria-current="true"]',
          );
          const focusEl = partTarget ?? outlineTarget;
          if (focusEl && focusEl.isConnected) {
            event.preventDefault();
            focusEl.focus({ preventScroll: false });
          }
        }}
        formatLabel={preflightDialog.formatLabel}
        preflight={preflightDialog.preflight}
        exporting={Boolean(exportingFormat)}
        canRecrop={paper.pageCount > 0}
        error={preflightDialog.error}
        onJumpToQuestion={handleJumpToPreflightIssue}
        onConfirmExport={() => {
          if (!paper) return;
          void executePaperExport(paper, preflightDialog.format, preflightDialog.showAnswers);
        }}
      />

      {/* 未保存草稿全路径保护弹窗（切题、返回列表、触发导出） */}
      <ModalDialog
        open={Boolean(pendingDirtyAction)}
        onOpenChange={(open) => {
          if (!open && !savingBeforeAction) setPendingDirtyAction(null);
        }}
        title="当前题目有未保存的修改"
        description={
          pendingDirtyAction?.kind === 'export' || pendingDirtyAction?.kind === 'open_full_latex'
            ? '当前题目尚未保存，直接查看或导出整卷将使用服务器旧版本。建议先保存并继续，或放弃当前修改。'
            : pendingDirtyAction?.kind === 'reextract_paper'
              ? '重新提取整卷将覆盖当前未保存修改。建议先保存当前题，或确认放弃修改后重新提取。'
              : '切换题目、新增题目或离开当前页面将丢失尚未保存的修改。请选择处理方式：'
        }
        widthClass="max-w-md"
        footer={
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={savingBeforeAction}
              onClick={() => setPendingDirtyAction(null)}
            >
              留在当前题
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={savingBeforeAction}
              onClick={() => {
                const action = pendingDirtyAction;
                setPendingDirtyAction(null);
                activeEditorHandleRef.current?.discardDraft();
                if (action) executePendingDirtyAction(action);
              }}
            >
              放弃修改
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={savingBeforeAction}
              onClick={() => {
                const action = pendingDirtyAction;
                const handle = activeEditorHandleRef.current;
                if (!action || !handle) {
                  setPendingDirtyAction(null);
                  return;
                }
                setSavingBeforeAction(true);
                void handle
                  .saveCurrent()
                  .then(() => {
                    setPendingDirtyAction(null);
                    executePendingDirtyAction(action);
                  })
                  .catch(() => {
                    // 保存失败或触发 412 并发冲突时关闭切题确认弹窗，保留本地草稿以便用户处理
                    setPendingDirtyAction(null);
                  })
                  .finally(() => setSavingBeforeAction(false));
              }}
            >
              <Save className="h-3.5 w-3.5" />
              保存并继续
            </Button>
          </>
        }
      >
        <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
          当前正在编辑第 {activeQ?.no ?? '?'} 题，检测到尚未提交的表单改动。
        </p>
      </ModalDialog>

      {hasDataRouter && (
        <PaperDirtyRouteBlocker
          shouldBlock={() =>
            !bypassRouteBlockerRef.current && Boolean(activeEditorHandleRef.current?.isDirty())
          }
          onSaveBeforeProceed={() =>
            activeEditorHandleRef.current?.saveCurrent() ?? Promise.resolve()
          }
          activeQuestionNo={activeQ?.no ?? '?'}
        />
      )}
    </div>
  );
}
