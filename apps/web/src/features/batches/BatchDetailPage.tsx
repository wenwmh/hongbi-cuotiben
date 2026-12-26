import { newRequestId } from '@/lib/requestId';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Upload,
  RotateCw,
  FileSpreadsheet,
  FolderArchive,
  FolderOpen,
  Download,
  Link2,
  Trash2,
  Wifi,
  WifiOff,
  CheckCircle2,
  AlertCircle,
  BarChart3,
  Eye,
  EyeOff,
  X,
  Layers,
  Sparkles,
  Copy,
  ChevronDown,
  ChevronRight,
  Merge,
  SlidersHorizontal,
  Plus,
  Pencil,
  FileCode2,
  Scale,
  Presentation,
  BookMarked,
  Grid3X3,
} from 'lucide-react';
import { allocateUniqueIds, normalizeQuestionNo } from '@hongbi/schema';
import type { DraftStandardQuestion, ErrorTag, PaperQuestion } from '@hongbi/schema';
import { api, ApiError, type BatchQuestionStat, type ExportPdfMode } from '@/lib/api';
import { useBatchAssignment } from './useBatchAssignment';
import { batchReviewApi, type EnrichedBatchQuestionStat } from '@/lib/batchReviewApi';
import {
  buildPromptSelectOptions,
  DEFAULT_GRADE_PROMPT_ID,
  filterTemplatesForOwner,
  resolveEffectiveDefaultPromptId,
} from '@/lib/prompts';
import {
  extractClipboardImageFiles,
  isScannableRasterImage,
  mergeReorderedItems,
  resolveAllowedMime,
  stripExtension,
  UPLOAD_LIMIT_HINT,
  validateFileGroup,
  validateIncomingFiles,
  validateUploadFile,
} from '@/lib/files';
import {
  analyzeClassAnswerImport,
  getClassAnswerImportPath,
  matchRosterStudent,
  readClassAnswerDataTransfer,
  readClassAnswerSources,
  type ClassAnswerImportSummary,
  type ClassAnswerSourceRead,
} from '@/lib/classAnswerImport';
import { prepareMultipartFiles, type PreparedMultipartFile } from '@/lib/multipartUpload';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import type { UploadProgressStage } from '@/components/UploadProgressBanner';
import {
  ERROR_TAG_META,
  formatDateTime,
  formatPercent,
  formatQuestionHeading,
  formatScore,
  getSubmissionStatusMeta,
  QUESTION_KIND_LABEL,
  sanitizeGradingDisplayText,
  VERDICT_META,
} from '@/lib/format';
import { ContentSoftSwap } from '@/components/ui/motion';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { MathText } from '@/components/MathText';
import { CompactTaskProgress, resolveTaskStartedAt } from '@/components/TaskProgressPanel';
import { hasBlockingShortcutOverlay, isTextEntryShortcutTarget } from '@/lib/shortcuts';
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
import { parseEnumParam, patchSearchParams } from '@/lib/urlState';
import { Checkbox } from '@/components/ui/controls';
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
import { useToast } from '@/app/providers';
import {
  runClassAnswerUploadQueue,
  UploadQueueController,
} from './classAnswerUploadQueue';
import { formatAssessmentDisplayTitle } from './BatchesPage';
import { useBatchStream } from './BatchLayout';
import { QuestionLectureDrawer } from './QuestionLectureDrawer';
import { BatchRemediationModal } from './BatchRemediationModal';
import { PromotePaperModal } from './PromotePaperModal';
import {
  BatchDiagnosticOverview,
  BatchTriageCallout,
  CompositePartBreakdownStrip,
  OptionDistributionStrip,
  StudentQuestionMatrix,
  computeOptionDistribution,
  computePartBreakdown,
} from './BatchDiagnosticCanvas';
import {
  BatchOnlineAssignmentBar,
  BatchOnlineAssignmentRoster,
  computeAssignmentRosterStats,
  useOnlineAssignmentActions,
} from './BatchOnlineAssignmentSection';

interface DraftFileEntry {
  sourceId: string;
  file: File;
}

interface PendingSubmissionDraft {
  localId: string;
  /** 每个文件携带独立稳定的 sourceId，随调序、合并、拆分、删页一起流转，确保失败重试精确剔除 */
  entries: DraftFileEntry[];
  label: string;
  studentId: string;
  /** 班级模式下：未匹配/多候选行必须由老师显式选择学生或明确勾选“不绑定学生” */
  confirmedUnbound: boolean;
  matchNote: string;
  needsDecision: boolean;
  matchKind?: 'unique' | 'confirm' | 'none';
  matchCandidates?: string[];
  blockedReason?: string;
  frozen?: boolean;
  fileRevision?: number;
}

type GroupStudentMatch<T extends { id: string; username: string }> =
  | { kind: 'unique'; student: T }
  | { kind: 'conflict'; names: string[] }
  | { kind: 'partial_unmatched'; matchedName: string }
  | { kind: 'ambiguous'; candidates: T[] }
  | { kind: 'none' };

/** 逐一校验整组所有文件：仅当组内全部文件均唯一匹配到同一位学生时才允许自动绑定 */
function resolveGroupStudentMatch<T extends { id: string; username: string }>(
  files: File[],
  students: T[],
  sourceName?: string,
): GroupStudentMatch<T> {
  if (!files.length) return { kind: 'none' };
  if (sourceName) {
    const match = matchRosterStudent(sourceName, students);
    if (match.kind === 'unique') return { kind: 'unique', student: match.student };
    if (match.kind === 'confirm') return { kind: 'ambiguous', candidates: match.candidates };
    return { kind: 'none' };
  }
  const matches = files.map((file) => matchRosterStudent(file.name, students));
  const uniqueMap = new Map<string, T>();
  let anyNone = false;
  let firstAmbiguous: T[] | null = null;
  for (const m of matches) {
    if (m.kind === 'unique') uniqueMap.set(m.student.id, m.student);
    else if (m.kind === 'confirm') firstAmbiguous ??= m.candidates;
    else anyNone = true;
  }
  if (uniqueMap.size > 1) {
    return { kind: 'conflict', names: [...uniqueMap.values()].map((s) => s.username) };
  }
  if (firstAmbiguous) {
    return { kind: 'ambiguous', candidates: firstAmbiguous };
  }
  if (uniqueMap.size === 1) {
    const student = [...uniqueMap.values()][0];
    if (anyNone) return { kind: 'partial_unmatched', matchedName: student.username };
    return { kind: 'unique', student };
  }
  return { kind: 'none' };
}

interface UploadReportItem {
  label: string;
  ok: boolean;
  message: string;
}

let draftSeq = 1;

/** 识别类似微信/相册导出的纯随机哈希文件名（如 6BCC3B8D...），合并为整卷时改用更易读的默认名称 */
function looksLikeHashName(stem: string): boolean {
  return /^[0-9a-f]{16,}$/i.test(stem.replace(/[-_]/g, '')) || /^img[_-]?\d{6,}$/i.test(stem);
}

function defaultMergedLabel(files: File[]): string {
  const firstStem = stripExtension(files[0].name);
  if (files.length === 1) return firstStem;
  if (looksLikeHashName(firstStem)) return `整卷答卷（${files.length}个文件）`;
  return `${firstStem}（共${files.length}个文件）`;
}

function getGroupBlockedReason(files: File[]): string | undefined {
  const validation = validateFileGroup(files);
  return validation.ok ? undefined : validation.error;
}

type BatchDetailTab = 'submissions' | 'matrix' | 'stats';
const BATCH_DETAIL_TABS: readonly BatchDetailTab[] = ['submissions', 'matrix', 'stats'];

function useBatchRemediation(batchId: string | undefined, stats?: BatchQuestionStat[]) {
  const [open, setOpen] = useState(false);
  const [topN, setTopN] = useState(5);
  const [manualKeys, setManualKeys] = useState<string[] | null>(null);
  useEffect(() => {
    setOpen(false);
    setTopN(5);
    setManualKeys(null);
  }, [batchId]);

  const ranked = useMemo(() => {
    const rows = (stats ?? []) as EnrichedBatchQuestionStat[];
    // 历史批次可能有同号的不同原题，单独区分，避免勾选一题却收进两题。
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (!row.paperQuestionId) counts.set(row.questionNo, (counts.get(row.questionNo) ?? 0) + 1);
    }
    return rows
      .map((row, index) => {
        let key = row.paperQuestionId || row.questionNo;
        if (!row.paperQuestionId && (counts.get(row.questionNo) ?? 0) > 1) {
          key = `${row.questionNo}:${row.samples?.[0]?.resultId || index}`;
        }
        return { ...row, key };
      })
      .sort((a, b) =>
        b.errorRate - a.errorRate ||
        (b.wrongCount ?? 0) - (a.wrongCount ?? 0) ||
        a.questionNo.localeCompare(b.questionNo, 'zh-CN', { numeric: true }),
      );
  }, [stats]);
  const missed = ranked.filter((row) =>
    row.errorRate > 0 && (row.wrongCount ?? Math.round(row.errorRate * row.count)) > 0,
  );
  const byKey = new Map(missed.map((row) => [row.key, row]));
  const defaultCount = Math.min(topN, missed.length);
  const defaults = missed.slice(0, defaultCount).map((row) => row.key);
  const keys = manualKeys?.filter((key) => byKey.has(key)) ?? defaults;

  return {
    ranked, missed, keys, defaultCount, open, setOpen,
    customized: manualKeys !== null,
    selected: keys.map((key) => byKey.get(key)!),
    setKeys: setManualKeys,
    selectTop(count: number) {
      setTopN(count);
      setManualKeys(missed.slice(0, count).map((row) => row.key));
    },
    toggle(key: string) {
      setManualKeys(keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key]);
    },
    confirm() {
      // 预览期间保持教师确认的顺序，避免新增答卷改变题单。
      setManualKeys(keys.length ? keys : defaults);
      setOpen(true);
    },
  };
}

export type BatchRemediation = ReturnType<typeof useBatchRemediation>;

export function BatchDetailPage() {
  const { batchId } = useParams<{ batchId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const singleFileInputRef = useRef<HTMLInputElement>(null);
  const multiFileInputRef = useRef<HTMLInputElement>(null);
  const zipFileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const uploadDropzoneRef = useRef<HTMLDivElement>(null);
  const uploadingRef = useRef(false);

  const { connection } = useBatchStream();
  const activeTab = parseEnumParam(searchParams.get('tab'), BATCH_DETAIL_TABS, 'submissions');
  const setActiveTab = (next: BatchDetailTab) => {
    patchSearchParams(setSearchParams, { tab: next === 'submissions' ? null : next });
  };
  const [dragOver, setDragOver] = useState(false);

  // 上传确认清单（支持「每文件一份卷」或「多张照片合并为一份卷」）
  const [pendingDrafts, setPendingDrafts] = useState<PendingSubmissionDraft[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [importSummary, setImportSummary] = useState<ClassAnswerImportSummary | null>(null);
  const uploadRequests = useRef(new Map<string, string>());
  const uploadPayloads = useRef(new Map<string, {
    requestId: string;
    signature: string;
    label: string;
    studentId: string | null;
    files: PreparedMultipartFile[];
  }>());
  const uploadAbortRef = useRef<AbortController | null>(null);
  const uploadQueueRef = useRef<UploadQueueController | null>(null);
  const mountedRef = useRef(true);
  const [uploading, setUploading] = useState(false);
  const [uploadPaused, setUploadPaused] = useState(false);
  const [uploadStage, setUploadStage] = useState<UploadProgressStage | null>(null);
  const [uploadStatusText, setUploadStatusText] = useState<string | null>(null);
  const [lastReport, setLastReport] = useState<UploadReportItem[] | null>(null);
  const [failedDrafts, setFailedDrafts] = useState<PendingSubmissionDraft[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
    };
  }, []);

  // 事后回绑结构化试卷弹窗
  const [expandedStatKey, setExpandedStatKey] = useState<string | null>(null);
  const [linkPaperOpen, setLinkPaperOpen] = useState(false);
  const [promoteModalOpen, setPromoteModalOpen] = useState(false);
  const [linkPaperId, setLinkPaperId] = useState('');
  const [linkPaperFieldError, setLinkPaperFieldError] = useState<string>();
  const [linkPaperFormError, setLinkPaperFormError] = useState<string>();
  const linkPaperLock = useSubmitLock();
  const uploadLock = useSubmitLock();

  // 批改策略（模板 / 高清 / 补充口径）轻量编辑弹窗（显式绑定打开时锁定的 strategyBatchId）
  const [strategyOpen, setStrategyOpen] = useState(false);
  const [strategyBatchId, setStrategyBatchId] = useState<string | null>(null);
  const strategyBatchIdRef = useRef<string | null>(null);
  const [strategyTemplateId, setStrategyTemplateId] = useState('');
  const [strategyHighRes, setStrategyHighRes] = useState(false);
  const [strategySolveBeforeGrade, setStrategySolveBeforeGrade] = useState(false);
  const [strategyRecheckMode, setStrategyRecheckMode] = useState<'off' | 'smart'>('off');
  const [strategyInstructions, setStrategyInstructions] = useState('');
  const [strategyFormError, setStrategyFormError] = useState<string>();
  const strategyLock = useSubmitLock();

  // PR #3C: 批次共享草稿标准编辑器（Solve-Before-Grade）与同题少样本尺度校准弹窗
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
  const [draftEditorOpen, setDraftEditorOpen] = useState(false);
  const [draftEditorBaseUpdatedAt, setDraftEditorBaseUpdatedAt] = useState<string | null>(null);
  const [draftQuestions, setDraftQuestions] = useState<DraftQuestionRow[]>([]);
  const [draftFieldErrors, setDraftFieldErrors] = useState<Record<string, string>>({});
  const [draftEditorFormError, setDraftEditorFormError] = useState<string>();
  const draftSaveLock = useSubmitLock();
  const [calibrateTarget, setCalibrateTarget] = useState<BatchQuestionStat | null>(null);
  const [calibrateExampleIds, setCalibrateExampleIds] = useState<string[]>([]);
  const [calibrateInstructions, setCalibrateInstructions] = useState('');
  const [calibrateIncludeOverridden, setCalibrateIncludeOverridden] = useState(false);
  const [calibrateFieldError, setCalibrateFieldError] = useState<string>();
  const [calibrateFormError, setCalibrateFormError] = useState<string>();
  const calibrateLock = useSubmitLock();
  const [lectureOpen, setLectureOpen] = useState(false);
  const [lectureInitialKey, setLectureInitialKey] = useState<string | null>(null);
  const activeBatchIdRef = useRef<string | undefined>(batchId);
  activeBatchIdRef.current = batchId;

  // 路由切换批次时自动关闭弹窗并清空草稿，杜绝跨批次误写
  useEffect(() => {
    strategyBatchIdRef.current = null;
    setStrategyOpen(false);
    setStrategyBatchId(null);
    setStrategyTemplateId('');
    setStrategyHighRes(false);
    setStrategySolveBeforeGrade(false);
    setStrategyRecheckMode('off');
    setStrategyInstructions('');
    setStrategyFormError(undefined);
    setLinkPaperOpen(false);
    setLinkPaperFieldError(undefined);
    setLinkPaperFormError(undefined);
    setDraftEditorOpen(false);
    setDraftEditorBaseUpdatedAt(null);
    setDraftQuestions([]);
    setDraftFieldErrors({});
    setDraftEditorFormError(undefined);
    setCalibrateTarget(null);
    setCalibrateExampleIds([]);
    setCalibrateInstructions('');
    setCalibrateIncludeOverridden(false);
    setCalibrateFieldError(undefined);
    setCalibrateFormError(undefined);
    setLectureOpen(false);
    setLectureInitialKey(null);
  }, [batchId]);

  // 删除确认弹窗
  const [deleteSubTarget, setDeleteSubTarget] = useState<{ id: string; label: string } | null>(null);
  const [deleteSubError, setDeleteSubError] = useState<string>();
  const deleteSubLock = useSubmitLock();
  const [deleteBatchOpen, setDeleteBatchOpen] = useState(false);
  const [deleteBatchError, setDeleteBatchError] = useState<string>();
  const deleteBatchLock = useSubmitLock();
  const retryFailedLock = useSubmitLock();
  const retrySubLock = useSubmitLock();
  const solveAnchorLock = useSubmitLock();
  const summaryLock = useSubmitLock();
  const promoteDraftLock = useSubmitLock();
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const [reportDismissed, setReportDismissed] = useState(false);
  const [manualUploadExpanded, setManualUploadExpanded] = useState(false);

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const batchQuery = useQuery({
    queryKey: ['batch', batchId],
    queryFn: () => api.getBatch(batchId!),
    enabled: Boolean(batchId),
  });
  const statsQuery = useQuery({
    queryKey: ['batch', batchId, 'stats'],
    queryFn: () => api.getBatchStats(batchId!),
    enabled: Boolean(batchId),
  });
  const remediation = useBatchRemediation(batchId, statsQuery.data);
  const association = useBatchAssignment(batchId, meQuery.data, batchQuery.data?.classId);
  const { assignmentDetail, isUploadBatch, errorQuery } = association;
  const assignmentReady = isUploadBatch || Boolean(assignmentDetail);
  const assignmentActions = useOnlineAssignmentActions({ detail: assignmentDetail });

  const papersQuery = useQuery({
    queryKey: ['papers'],
    queryFn: api.listPapers,
    enabled: linkPaperOpen || assignmentActions.editOpen,
  });
  const gradeTemplatesQuery = useQuery({
    queryKey: ['prompt-templates', 'grade'],
    queryFn: () => api.listPromptTemplates('grade'),
  });

  const batch = batchQuery.data;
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
  const effectiveDefaultGradeId = useMemo(
    () =>
      resolveEffectiveDefaultPromptId(
        'grade',
        batch && meQuery.data && batch.ownerId === meQuery.data.id ? meQuery.data.prefs : undefined,
        usableGradeTemplates,
      ),
    [batch, meQuery.data, usableGradeTemplates],
  );
  const gradePromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        usableGradeTemplates,
        'grade',
        effectiveDefaultGradeId,
        undefined,
        batch?.promptTemplateId,
        gradeTemplatesLoadState,
      ),
    [usableGradeTemplates, effectiveDefaultGradeId, batch?.promptTemplateId, gradeTemplatesLoadState],
  );

  const rosterQuery = useQuery({
    queryKey: ['class', batch?.classId, 'students'],
    queryFn: () => api.listClassStudents(batch!.classId!),
    enabled: Boolean(batch?.classId),
  });

  const submissions = batch?.submissions ?? [];

  const summary = useMemo(() => {
    const total = submissions.length;
    const running = submissions.filter((s) => s.status === 'queued' || s.status === 'grading').length;
    const done = submissions.filter((s) => s.status === 'done').length;
    const failed = submissions.filter((s) => s.status === 'failed').length;
    const needsReview = submissions.reduce((sum, s) => sum + s.needsReviewCount, 0);
    return { total, running, done, failed, needsReview };
  }, [submissions]);

  const existingSubmissionsByStudent = useMemo(() => {
    const map = new Map<string, (typeof submissions)[number][]>();
    for (const s of submissions) {
      if (!s.studentId) continue;
      const list = map.get(s.studentId) ?? [];
      list.push(s);
      map.set(s.studentId, list);
    }
    return map;
  }, [submissions]);

  const onlineSubmittedStudentIds = useMemo(
    () =>
      new Set(
        (assignmentDetail?.roster ?? [])
          .filter((r) => r.state !== 'not_submitted')
          .map((r) => r.studentId),
      ),
    [assignmentDetail?.roster],
  );

  const existingStudentIds = useMemo(
    () => new Set([...existingSubmissionsByStudent.keys(), ...onlineSubmittedStudentIds]),
    [existingSubmissionsByStudent, onlineSubmittedStudentIds],
  );

  const isExistingStudentConflict = (studentId: string, draftLocalId?: string) => {
    if (!studentId) return false;
    const existing = existingSubmissionsByStudent.get(studentId);
    const reqId = draftLocalId ? uploadRequests.current.get(draftLocalId) : undefined;
    if (onlineSubmittedStudentIds.has(studentId)) {
      if (reqId && existing?.length && existing.every((s) => s.requestId === reqId)) {
        return false;
      }
      return true;
    }
    if (!existing?.length) return false;
    if (!reqId) return true;
    return existing.some((s) => s.requestId !== reqId);
  };

  // 构建草稿列表：每个文件携带稳定的 sourceId，班级模式严格校验组内全部文件指向同一学生
  const buildDraftsFromEntries = (
    entries: DraftFileEntry[],
    mode: 'auto' | 'single' | 'per_file',
  ): PendingSubmissionDraft[] => {
    const students = rosterQuery.data ?? [];
    const rosterReady = !batch?.classId || (rosterQuery.isSuccess && !rosterQuery.isFetching);
    const pdfCount = entries.filter((e) => resolveAllowedMime(e.file) === 'application/pdf').length;
    const allImages = pdfCount === 0;

    let groups: DraftFileEntry[][] = [];

    if (mode === 'single') {
      groups = [entries];
    } else if (mode === 'per_file') {
      groups = entries.map((e) => [e]);
    } else if (!batch?.classId) {
      // 自由批改：一次上传多张纯图片（或单文件）默认合并为 1 份多页整卷，直接全部交给 AI 整卷批改；
      // 只有一次选择多份 PDF 时才默认拆为多份独立答卷
      groups = allImages || entries.length === 1 ? [entries] : entries.map((e) => [e]);
    } else if (rosterReady) {
      // 班级模式：同名学生多张照片自动合并为同一份多页答卷；若全为图片且无任何匹配，也默认合并为 1 份整卷减少重复选择
      const byStudent = new Map<string, DraftFileEntry[]>();
      const unmatched: DraftFileEntry[] = [];
      for (const entry of entries) {
        const m = matchRosterStudent(entry.file.name, students);
        if (m.kind === 'unique') {
          const list = byStudent.get(m.student.id) ?? [];
          list.push(entry);
          byStudent.set(m.student.id, list);
        } else {
          unmatched.push(entry);
        }
      }
      if (byStudent.size === 0 && allImages && unmatched.length > 1) {
        groups = [unmatched];
      } else {
        for (const list of byStudent.values()) groups.push(list);
        for (const entry of unmatched) groups.push([entry]);
      }
    } else {
      groups = allImages && entries.length > 1 ? [entries] : entries.map((e) => [e]);
    }

    return groups.map((group) => {
      const groupFiles = group.map((e) => e.file);
      const id = `d_${draftSeq++}`;

      if (!batch?.classId) {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: true,
          matchNote: group.length > 1 ? `整卷合并（共 ${group.length} 个文件一次交由 AI）` : '整卷直批（上传即开始）',
          needsDecision: false,
        };
      }
      if (!rosterReady) {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: false,
          matchNote: '班级名册尚未加载完成，请手动指定学生或勾选不绑定',
          needsDecision: true,
        };
      }

      const match = resolveGroupStudentMatch(groupFiles, students);
      if (match.kind === 'unique') {
        const alreadyExists = existingStudentIds.has(match.student.id);
        const isOnlineSubmitted = onlineSubmittedStudentIds.has(match.student.id);
        return {
          localId: id,
          entries: group,
          label: match.student.username,
          studentId: alreadyExists ? '' : match.student.id,
          confirmedUnbound: false,
          matchNote: alreadyExists
            ? isOnlineSubmitted
              ? `该学生（${match.student.username}）已交在线作业，请直接在名册送批或改选其他学生`
              : `该学生（${match.student.username}）已有答卷，请改选其他学生或勾选不绑定`
            : group.length > 1
              ? `已自动归并同一学生的 ${group.length} 个文件：${match.student.username}`
              : `已精确匹配：${match.student.username}`,
          needsDecision: alreadyExists,
          matchKind: 'unique',
        };
      }
      if (match.kind === 'conflict') {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: false,
          matchNote: `包含不同学生的文件（${match.names.join('、')}），请拆分为多份答卷或手动确认归属`,
          needsDecision: true,
          matchKind: 'confirm',
        };
      }
      if (match.kind === 'partial_unmatched') {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: false,
          matchNote: `仅部分文件匹配到 ${match.matchedName}，其余页未识别归属，请手动确认`,
          needsDecision: true,
          matchKind: 'none',
        };
      }
      if (match.kind === 'ambiguous') {
        return {
          localId: id,
          entries: group,
          label: defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: false,
          matchNote: `匹配到多名候选学生（${match.candidates.map((c) => c.username).join('、')}），请手动确认`,
          needsDecision: true,
          matchKind: 'confirm',
          matchCandidates: match.candidates.map((candidate) => candidate.username),
        };
      }
      return {
        localId: id,
        entries: group,
        label: defaultMergedLabel(groupFiles),
        studentId: '',
        confirmedUnbound: false,
        matchNote: '未匹配到班级学生，请手动选择或勾选不绑定',
        needsDecision: true,
        matchKind: 'none',
      };
    });
  };

  // 准备批量上传清单（保留严格边界匹配 + 未决行必须确认）
  const prepareFiles = (rawFiles: FileList | File[], mode: 'auto' | 'single' | 'per_file' = 'auto'): number => {
    if (uploading || uploadingRef.current) {
      push('正在上传上一批文件，请稍候', 'info');
      return 0;
    }
    const files = Array.from(rawFiles);
    if (!files.length) return 0;

    const validEntries: DraftFileEntry[] = [];
    const rejected: string[] = [];
    for (const f of files) {
      if (!resolveAllowedMime(f)) {
        const check = validateUploadFile(f);
        rejected.push(
          check.ok ? `不支持的文件格式「${f.name || '未命名文件'}」` : check.error,
        );
        continue;
      }
      validEntries.push({ sourceId: `f_${draftSeq++}`, file: f });
    }
    if (rejected.length) {
      push(`已忽略 ${rejected.length} 个不支持的文件：${rejected[0]}`, 'error');
    }
    if (!validEntries.length) return 0;

    const drafts = buildDraftsFromEntries(validEntries, mode);
    let groupError: string | undefined;
    const checkedDrafts: PendingSubmissionDraft[] = drafts.map((draft) => {
      const result = validateFileGroup(draft.entries.map((e) => e.file));
      if (result.ok) return draft;
      groupError ??= result.error;
      return { ...draft, blockedReason: result.error };
    });
    if (groupError) push(groupError, 'error');
    if (!checkedDrafts.length) return 0;

    setImportSummary(null);
    setPendingDrafts(checkedDrafts);
    setConfirmOpen(true);
    return checkedDrafts.reduce((sum, d) => sum + d.entries.length, 0);
  };

  const moveDraftFile = (localId: string, index: number, delta: -1 | 1) => {
    setPendingDrafts((prev) =>
      prev.map((d) => {
        if (d.localId !== localId || d.frozen) return d;
        const target = index + delta;
        if (target < 0 || target >= d.entries.length) return d;
        const nextEntries = [...d.entries];
        [nextEntries[index], nextEntries[target]] = [nextEntries[target], nextEntries[index]];
        return { ...d, entries: nextEntries };
      }),
    );
  };

  const removeDraftFile = (localId: string, index: number) => {
    setPendingDrafts((prev) =>
      prev.map((d) => {
        if (d.localId !== localId || d.entries.length <= 1 || d.frozen) return d;
        const nextEntries = d.entries.filter((_, i) => i !== index);
        const { error } = validateIncomingFiles(nextEntries.map((entry) => entry.file), []);
        return {
          ...d,
          entries: nextEntries,
          blockedReason: error,
          matchNote:
            !batch?.classId && nextEntries.length > 1
              ? `整卷合并（共 ${nextEntries.length} 个文件一次交由 AI）`
              : d.matchNote,
        };
      }),
    );
  };

  const reorderDraftFilesByRef = (localId: string, orderedFiles: File[]) => {
    setPendingDrafts((prev) =>
      prev.map((d) => {
        if (d.localId !== localId || d.frozen) return d;
        const entryByFile = new Map(d.entries.map((e) => [e.file, e]));
        const orderedEntries = orderedFiles
          .map((f) => entryByFile.get(f))
          .filter((e): e is DraftFileEntry => Boolean(e));
        return {
          ...d,
          entries: mergeReorderedItems(d.entries, orderedEntries, (e) => e.sourceId),
        };
      }),
    );
  };

  const replaceDraftFiles = (localId: string, nextFiles: File[]) => {
    setPendingDrafts((prev) =>
      prev.map((d) => {
        if (d.localId !== localId || d.frozen) return d;
        if (nextFiles.length !== d.entries.length) return d;
        return {
          ...d,
          entries: d.entries.map((e, idx) => ({ ...e, file: nextFiles[idx] ?? e.file })),
          blockedReason: getGroupBlockedReason(nextFiles),
          fileRevision: (d.fileRevision ?? 0) + 1,
        };
      }),
    );
  };

  const detachDraftFile = (localId: string, index: number) => {
    setPendingDrafts((prev) => {
      const target = prev.find((d) => d.localId === localId);
      if (!target || target.entries.length <= 1 || target.frozen) return prev;
      const detached = target.entries[index];
      if (!detached) return prev;
      const remaining = target.entries.filter((_, i) => i !== index);
      const remainingBlockedReason = getGroupBlockedReason(remaining.map((entry) => entry.file));
      const detachedDraft = buildDraftsFromEntries([detached], 'per_file')[0];
      return prev.flatMap((d) =>
        d.localId === localId
          ? [
              {
                ...d,
                entries: remaining,
                blockedReason: remainingBlockedReason,
                matchNote:
                  !batch?.classId && remaining.length > 1
                    ? `整卷合并（共 ${remaining.length} 个文件一次交由 AI）`
                    : d.matchNote,
              },
              detachedDraft,
            ]
          : [d],
      );
    });
    push('已将该页拆出为独立答卷', 'info');
  };

  const acceptImportedSources = (read: ClassAnswerSourceRead): number => {
    if (read.errors.length) push(read.errors[0], 'error');
    if (read.warnings.length) push(read.warnings[0], 'info');
    const rosterLoaded = !batch?.classId || (rosterQuery.isSuccess && !rosterQuery.isFetching);
    if (!rosterLoaded) {
      push('班级名册尚未加载完成，请稍后重试 ZIP / 文件夹导入', 'info');
      return 0;
    }
    const students = rosterQuery.data ?? [];
    const analysis = analyzeClassAnswerImport(read.files, students, {
      skippedFiles: read.skippedFiles,
    });
    setImportSummary(analysis.summary);
    if (!analysis.groups.length) {
      if (!read.errors.length) {
        push(
          read.skippedFiles > 0
            ? `未发现可导入答卷，已跳过 ${read.skippedFiles} 个文件`
            : '未发现可导入的 JPG、PNG 或 PDF 答卷',
          'error',
        );
      }
      return 0;
    }

    const drafts: PendingSubmissionDraft[] = analysis.groups.map((group) => {
      const groupFiles = group.files.map((entry) => entry.file);
      const entries: DraftFileEntry[] = group.files.map((entry) => ({
        sourceId: `f_${draftSeq++}`,
        file: entry.file,
      }));
      const localId = `d_${draftSeq++}`;
      const blockedReason = group.blockedReasons.join('；') || undefined;
      if (!batch?.classId) {
        return {
          localId,
          entries,
          label: group.sourceKind === 'directory' ? group.sourceName : defaultMergedLabel(groupFiles),
          studentId: '',
          confirmedUnbound: true,
          matchNote: groupFiles.length > 1
            ? `已按目录聚合为 ${groupFiles.length} 页整卷`
            : '整卷直批（上传即开始）',
          needsDecision: false,
          matchKind: 'unique',
          blockedReason,
        };
      }
      if (group.match.kind === 'unique') {
        const student = group.match.student;
        const alreadyExists = existingStudentIds.has(student.id);
        const isOnlineSubmitted = onlineSubmittedStudentIds.has(student.id);
        return {
          localId,
          entries,
          label: group.sourceName || student.username,
          studentId: alreadyExists ? '' : student.id,
          confirmedUnbound: false,
          matchNote: alreadyExists
            ? isOnlineSubmitted
              ? `该学生（${student.username}）已交在线作业，请改选其他学生或勾选不绑定`
              : `该学生（${student.username}）已有答卷，请改选其他学生或勾选不绑定`
            : `${group.match.basis === 'exact' ? '已精确匹配' : '去空白/前缀清洗后匹配'}：${student.username}${groupFiles.length > 1 ? `（${groupFiles.length} 页已聚合）` : ''}`,
          needsDecision: alreadyExists,
          matchKind: 'unique',
          blockedReason,
        };
      }
      if (group.match.kind === 'confirm') {
        const names = group.match.candidates.map((candidate) => candidate.username);
        return {
          localId,
          entries,
          label: group.sourceName,
          studentId: '',
          confirmedUnbound: false,
          matchNote: `${
            group.match.reason === 'fuzzy'
              ? `同音近形候选：${names.join('、')}`
              : `存在歧义候选：${names.join('、')}`
          }，请老师手动确认`,
          needsDecision: true,
          matchKind: 'confirm',
          matchCandidates: names,
          blockedReason,
        };
      }
      return {
        localId,
        entries,
        label: group.sourceName,
        studentId: '',
        confirmedUnbound: false,
        matchNote: group.sourceKind === 'directory'
          ? `目录「${group.sourceName}」未匹配到班级学生，请手动选择或确认不绑定`
          : '未匹配到班级学生，请手动选择或勾选不绑定',
        needsDecision: true,
        matchKind: 'none',
        blockedReason,
      };
    });
    setPendingDrafts(drafts);
    setConfirmOpen(true);
    return drafts.reduce((sum, draft) => sum + draft.entries.length, 0);
  };

  const prepareZipFile = async (file: File) => {
    const read = await readClassAnswerSources([file]);
    acceptImportedSources(read);
  };

  const prepareDroppedSources = async (transfer: DataTransfer) => {
    const entries = Array.from(transfer.items ?? []).map((item) =>
      (item as DataTransferItem & {
        webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
      }).webkitGetAsEntry?.(),
    );
    const hasDirectoryOrZip =
      entries.some((entry) => Boolean(entry?.isDirectory)) ||
      Array.from(transfer.files).some((file) => file.name.toLowerCase().endsWith('.zip'));
    if (!hasDirectoryOrZip) {
      prepareFiles(transfer.files, 'auto');
      return;
    }
    const read = await readClassAnswerDataTransfer(transfer);
    acceptImportedSources(read);
  };

  const mergeDraftInto = (fromLocalId: string, targetLocalId: string) => {
    if (fromLocalId === targetLocalId) return;
    setPendingDrafts((prev) => {
      const src = prev.find((d) => d.localId === fromLocalId);
      const dst = prev.find((d) => d.localId === targetLocalId);
      if (!src || !dst || src.frozen || dst.frozen) return prev;
      const mergedEntries = [...dst.entries, ...src.entries];
      const mergedBlockedReason = getGroupBlockedReason(mergedEntries.map((entry) => entry.file));
      const sameStudent = Boolean(src.studentId && dst.studentId && src.studentId === dst.studentId);
      const needsDecision = Boolean(batch?.classId && !sameStudent && (!dst.studentId || Boolean(src.studentId)));
      return prev
        .filter((d) => d.localId !== fromLocalId)
        .map((d) =>
          d.localId === targetLocalId
            ? {
                ...d,
                entries: mergedEntries,
              blockedReason: mergedBlockedReason,
                studentId: sameStudent ? dst.studentId : batch?.classId ? (src.studentId ? '' : dst.studentId) : '',
                needsDecision,
                matchNote: !batch?.classId
                  ? `整卷合并（共 ${mergedEntries.length} 个文件一次交由 AI）`
                  : sameStudent
                    ? `已合并同一学生的 ${mergedEntries.length} 个文件`
                    : '合并后请确认学生归属或勾选不绑定',
              }
            : d,
        );
    });
  };

  // 用 ref 始终持有最新 batch/roster/草稿状态，杜绝冷启动首屏闭包陈旧导致班级批改被误判为自由批改
  const pasteHandlerRef = useRef<(e: ClipboardEvent) => void>(() => {});
  pasteHandlerRef.current = (e: ClipboardEvent) => {
    if (e.defaultPrevented || !assignmentReady) return;
    // 任意弹窗/抽屉/菜单打开或处于上传提交流程中时，直接忽略全局粘贴，防止误触或篡改上传核对清单
    if (
      uploading ||
      uploadingRef.current ||
      confirmOpen ||
      strategyOpen ||
      draftEditorOpen ||
      linkPaperOpen ||
      promoteModalOpen ||
      Boolean(calibrateTarget) ||
      deleteBatchOpen ||
      Boolean(deleteSubTarget) ||
      exportMenuOpen ||
      lectureOpen ||
      remediation.open ||
      assignmentActions.editOpen ||
      assignmentActions.deleteOpen ||
      assignmentActions.returnModalOpen ||
      hasBlockingShortcutOverlay()
    ) {
      return;
    }

    const inUploadDropzone =
      e.target instanceof Node && Boolean(uploadDropzoneRef.current?.contains(e.target));
    if (
      !inUploadDropzone &&
      (isTextEntryShortcutTarget(e.target) || isTextEntryShortcutTarget(document.activeElement))
    ) {
      return;
    }

    const imgs = extractClipboardImageFiles(e.clipboardData);
    if (!imgs.length) return;
    e.preventDefault();
    if (batchQuery.isLoading || !batch || (batch.classId && rosterQuery.isLoading)) {
      push('正在加载批次与班级名册，请稍后再粘贴', 'info');
      return;
    }
    const accepted = prepareFiles(imgs, 'auto');
    if (accepted > 0) {
      push(`已从剪贴板读取 ${accepted} 页截图`, 'success');
    }
  };

  useEffect(() => {
    const listener = (e: ClipboardEvent) => pasteHandlerRef.current(e);
    window.addEventListener('paste', listener);
    return () => window.removeEventListener('paste', listener);
  }, []);

  // 将当前单份多页整卷一键拆为每文件 1 份独立答卷（保留每个文件自己的稳定 sourceId）
  const splitAllPendingPerFile = () => {
    if (pendingDrafts.some((draft) => draft.frozen)) return;
    const allEntries = pendingDrafts.flatMap((d) => d.entries);
    if (allEntries.length <= 1) return;
    setPendingDrafts(buildDraftsFromEntries(allEntries, 'per_file'));
  };

  // 将当前清单中所有行合并为同一份多页答卷：仅当所有行都明确指向同一学生才保留绑定
  const mergeAllPendingIntoOne = () => {
    if (pendingDrafts.length <= 1 || pendingDrafts.some((draft) => draft.frozen)) return;
    const allEntries = pendingDrafts.flatMap((d) => d.entries);
    const allFiles = allEntries.map((e) => e.file);
    const { valid, error } = validateIncomingFiles(allFiles, []);
    if (error || valid.length !== allFiles.length) {
      push(error ?? '合并后超出单份答卷大小或文件数量上限', 'error');
      return;
    }
    const first = pendingDrafts[0];
    const distinctIds = new Set(pendingDrafts.map((d) => d.studentId).filter(Boolean));
    const allMatchedSameStudent =
      Boolean(batch?.classId) &&
      distinctIds.size === 1 &&
      pendingDrafts.every((d) => d.studentId && !d.needsDecision);

    if (!batch?.classId) {
      setPendingDrafts([
        {
          localId: first.localId,
          entries: allEntries,
          label: defaultMergedLabel(allFiles),
          studentId: '',
          confirmedUnbound: true,
          matchNote: `整卷合并（共 ${allFiles.length} 个文件一次交由 AI）`,
          needsDecision: false,
        },
      ]);
      return;
    }

    if (allMatchedSameStudent) {
      const sid = [...distinctIds][0];
      setPendingDrafts([
        {
          localId: first.localId,
          entries: allEntries,
          label: first.label,
          studentId: sid,
          confirmedUnbound: false,
          matchNote: `已合并同一学生的 ${allFiles.length} 个文件`,
          needsDecision: false,
        },
      ]);
      return;
    }

    setPendingDrafts([
      {
        localId: first.localId,
        entries: allEntries,
        label: defaultMergedLabel(allFiles),
        studentId: '',
        confirmedUnbound: false,
        matchNote: '合并前包含不同或未决学生，请重新指定归属学生或勾选不绑定',
        needsDecision: true,
      },
    ]);
  };

  const singleMergedFiles = useMemo(
    () => (pendingDrafts.length === 1 ? pendingDrafts[0].entries.map((e) => e.file) : []),
    [pendingDrafts],
  );

  const duplicatePendingStudentIds = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of pendingDrafts) {
      if (d.studentId) counts.set(d.studentId, (counts.get(d.studentId) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [sid, n] of counts) if (n > 1) dups.add(sid);
    return dups;
  }, [pendingDrafts]);

  const hasUnresolvedRow = useMemo(
    () =>
      pendingDrafts.some(
        (d) =>
          Boolean(d.blockedReason) ||
          (batch?.classId && !d.studentId && !d.confirmedUnbound) ||
          (d.studentId &&
            (duplicatePendingStudentIds.has(d.studentId) || isExistingStudentConflict(d.studentId, d.localId))),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pendingDrafts, batch?.classId, duplicatePendingStudentIds, existingSubmissionsByStudent, onlineSubmittedStudentIds],
  );

  const importOverview = useMemo(() => {
    if (!importSummary) return null;
    const blockedFileCount = pendingDrafts.reduce(
      (total, draft) => total + (draft.blockedReason ? draft.entries.length : 0),
      0,
    );
    const matchedCount = new Set(
      pendingDrafts.map((draft) => draft.studentId).filter(Boolean),
    ).size;
    const needsConfirmationCount = pendingDrafts.filter(
      (draft) => !draft.studentId && !draft.confirmedUnbound,
    ).length;
    return {
      ...importSummary,
      pageCount: pendingDrafts.reduce((total, draft) => total + draft.entries.length, 0),
      groupCount: pendingDrafts.length,
      matchedCount,
      needsConfirmationCount,
      blockedFileCount,
    };
  }, [importSummary, pendingDrafts]);

  // 一步创建答卷并自动入队开始批改；按每个文件的稳定 sourceId 精确更新失败池，绝不误清或漏清
  const executeUploads = async () => {
    if (!assignmentReady || !batchId || uploading || uploadingRef.current || !pendingDrafts.length || hasUnresolvedRow) return;
    if (!uploadLock.acquire()) return;
    uploadingRef.current = true;
    const startedEpoch = getSessionEpoch();
    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    const queueController = new UploadQueueController();
    uploadQueueRef.current = queueController;
    const queue = [...pendingDrafts];
    // 全班/压缩包/文件夹导入启用受控并发；旧版自由模式手动批量上传保持逐份，兼容中途取消边界。
    const maxConcurrency = batch?.classId || importSummary ? 3 : 1;
    const submittedSourceIds = new Set<string>();
    const reportByIndex = new Map<number, UploadReportItem>();
    const failureByLocalId = new Map<string, unknown>();
    const submissionCreatedByLocalId = new Set<string>();
    setConfirmOpen(false);
    setUploading(true);
    setUploadPaused(false);
    setUploadStage({ phase: 'preparing', done: 0, total: queue.length });
    setUploadStatusText(
      maxConcurrency > 1
        ? `正在上传并自动启动批改（${queue.length} 份 · 最多并发 ${maxConcurrency} 份）`
        : `正在上传并自动启动批改（${queue.length} 份）`,
    );
    setLastReport(null);
    setReportDismissed(false);
    const failedThisRun: PendingSubmissionDraft[] = [];
    let terminatedByCancel = false;
    let terminatedBySessionOrUnmount = false;

    try {
      const result = await runClassAnswerUploadQueue(
        queue,
        async (row, i, signal) => {
          if (!mountedRef.current || getSessionEpoch() !== startedEpoch) {
            terminatedBySessionOrUnmount = true;
            controller.abort();
            throw new StaleSessionError();
          }
          const rowFiles = row.entries.map((entry) => entry.file);
          const rowLabel = `第 ${i + 1}/${queue.length} 份 · ${row.label}`;
          const label = row.label.trim() || stripExtension(rowFiles[0].name);
          const signature = [
            label,
            row.studentId || '',
            String(row.fileRevision ?? 0),
            ...row.entries.map((entry) => `${entry.sourceId}:${entry.file.name}:${entry.file.size}`),
          ].join('\u0000');
          let frozen = uploadPayloads.current.get(row.localId);
          if (frozen && frozen.signature !== signature) {
            // 教师明确改了归属、名称或页序：作为新载荷发起，使用新 requestId。
            uploadPayloads.current.delete(row.localId);
            uploadRequests.current.delete(row.localId);
            frozen = undefined;
          }
          if (!frozen) {
            setUploadStage({ phase: 'preparing', done: 0, total: rowFiles.length });
            setUploadStatusText(`正在预处理答卷（${row.label}）`);
            const payloads = await prepareMultipartFiles(rowFiles, {
              signal,
              onProgress: (done, total) => {
                if (!mountedRef.current || getSessionEpoch() !== startedEpoch) return;
                setUploadStage({ phase: 'preparing', done, total });
              },
            });
            if (!mountedRef.current || getSessionEpoch() !== startedEpoch) {
              terminatedBySessionOrUnmount = true;
              controller.abort();
              throw new StaleSessionError();
            }
            // 首次真正发送前冻结整组载荷与 requestId；失败重试只复用这份快照。
            const requestId = uploadRequests.current.get(row.localId) ?? newRequestId();
            uploadRequests.current.set(row.localId, requestId);
            frozen = {
              requestId,
              signature,
              label,
              studentId: row.studentId || null,
              files: payloads,
            };
            uploadPayloads.current.set(row.localId, frozen);
          }
          setUploadStage({ phase: 'uploading', percent: 0, label: rowLabel });
          setUploadStatusText(`正在上传答卷：${row.label}`);
          const created = await api.createSubmission(
            batchId,
            frozen,
            {
              signal,
              onProgress: (percent) => {
                if (!mountedRef.current || getSessionEpoch() !== startedEpoch) return;
                setUploadStage({ phase: 'uploading', percent, label: rowLabel });
                setUploadStatusText(`正在上传答卷（${percent}%）：${row.label}`);
              },
            },
          );
          if (!mountedRef.current || getSessionEpoch() !== startedEpoch) {
            terminatedBySessionOrUnmount = true;
            controller.abort();
            throw new StaleSessionError();
          }
          if (!created?.id) {
            throw new ApiError(0, '未收到答卷编号，请再次确认上传。');
          }
          submissionCreatedByLocalId.add(row.localId);
          if (created.status === 'failed') {
            await api.runSubmission(created.id, undefined, { signal });
          }
          reportByIndex.set(i, { label: row.label, ok: true, message: '已入队自动批改' });
        },
        {
          concurrency: maxConcurrency,
          signal: controller.signal,
          controller: queueController,
          retry429: { maxRetries: 3, baseDelayMs: 700, maxDelayMs: 5_000 },
          onRetry: (row, _index, retry, delayMs) => {
            if (!mountedRef.current || getSessionEpoch() !== startedEpoch) return;
            setUploadStatusText(`HTTP 429 限流，${row.label} 将在 ${delayMs} ms 后自动重试（第 ${retry} 次）`);
            setUploadStage({ phase: 'uploading', percent: 0, label: `${row.label} · 退避重试 ${retry}/3` });
          },
          onFailure: (row, i, error) => {
            failureByLocalId.set(row.localId, error);
            reportByIndex.set(i, { label: row.label, ok: false, message: (error as Error).message });
            if (error instanceof StaleSessionError || !mountedRef.current || getSessionEpoch() !== startedEpoch) {
              terminatedBySessionOrUnmount = true;
              controller.abort();
            }
          },
        },
      );

      for (let index = 0; index < queue.length; index++) {
        const row = queue[index];
        if (result.succeeded.includes(row)) {
          for (const entry of row.entries) submittedSourceIds.add(entry.sourceId);
          uploadPayloads.current.delete(row.localId);
          uploadRequests.current.delete(row.localId);
          continue;
        }
        const frozen = uploadPayloads.current.get(row.localId);
        const error = failureByLocalId.get(row.localId);
        const hasStatusCode = Boolean(
          error && typeof error === 'object' && 'status' in error
        );
        const errorStatus = hasStatusCode
          ? Number((error as { status?: unknown }).status)
          : 0;
        const explicitRejection =
          errorStatus === 400 ||
          errorStatus === 403 ||
          errorStatus === 413 ||
          errorStatus === 415 ||
          errorStatus === 422;
        const shouldFreeze =
          Boolean(frozen) &&
          (Boolean(row.frozen) ||
            submissionCreatedByLocalId.has(row.localId) ||
            (hasStatusCode && !explicitRejection));
        failedThisRun.push(
          frozen && shouldFreeze
            ? {
                ...row,
                label: frozen.label,
                studentId: frozen.studentId ?? '',
                confirmedUnbound: frozen.studentId === null,
                needsDecision: false,
                matchNote:
                  row.frozen
                    ? row.matchNote
                    : submissionCreatedByLocalId.has(row.localId)
                      ? '答卷已创建但启动批改未确认，已锁定归属、载荷与 requestId 供安全重放'
                      : '结果未知，已锁定归属、载荷与 requestId 供安全重放',
                frozen: true,
              }
            : row,
        );
        if (!reportByIndex.has(index)) {
          reportByIndex.set(index, {
            label: row.label,
            ok: false,
            message: error instanceof Error ? error.message : controller.signal.aborted ? '已暂停或取消，待继续重试' : '上传未完成',
          });
        }
      }
      terminatedByCancel = controller.signal.aborted && !terminatedBySessionOrUnmount;
      const report = queue.map((row, index) =>
        reportByIndex.get(index) ?? { label: row.label, ok: false, message: '上传未完成' },
      );

      uploadingRef.current = false;
      uploadLock.release();
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      if (uploadQueueRef.current === queueController) uploadQueueRef.current = null;
      if (terminatedBySessionOrUnmount || !mountedRef.current || getSessionEpoch() !== startedEpoch) {
        return;
      }
      setUploading(false);
      setUploadPaused(false);
      setUploadStage(null);
      setUploadStatusText(null);
      setPendingDrafts([]);
      setImportSummary(null);
      const queueLocalIds = new Set(queue.map((row) => row.localId));
      setFailedDrafts((prev) => {
        const remainingOld: PendingSubmissionDraft[] = [];
        for (const draft of prev) {
          if (queueLocalIds.has(draft.localId)) continue;
          const left = draft.entries.filter((entry) => !submittedSourceIds.has(entry.sourceId));
          if (left.length === draft.entries.length) {
            remainingOld.push(draft);
          } else if (left.length > 0) {
            remainingOld.push({
              ...draft,
              entries: left,
              label: defaultMergedLabel(left.map((entry) => entry.file)),
            });
          }
        }
        return [...remainingOld, ...failedThisRun];
      });
      setLastReport(report);
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId, 'stats'] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      const okCount = report.filter((r) => r.ok).length;
      const failCount = report.length - okCount;
      if (terminatedByCancel) {
        push(
          okCount > 0
            ? `已取消剩余上传：已成功 ${okCount} 份，未完成答卷已保留在失败清单`
            : '已取消上传，答卷已保留在失败清单供重试',
          'info',
        );
      } else if (failCount === 0) {
        push(`已上传 ${okCount} 份答卷，后台已自动开始整卷批改`, 'success');
      } else {
        push(`上传完成：成功 ${okCount} 份，失败 ${failCount} 份（已保留失败清单供重试）`, 'error');
      }
    } finally {
      uploadingRef.current = false;
      uploadLock.release();
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      if (uploadQueueRef.current === queueController) uploadQueueRef.current = null;
    }
  };

  const retryFailedBatchMutation = useMutation({
    mutationFn: () => api.runBatchFailed(batchId!),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push(`已将 ${res.queued} 份失败答卷重新加入批改队列`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => retryFailedLock.release(),
  });

  const retrySubMutation = useMutation({
    mutationFn: (subId: string) => api.runSubmission(subId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push('已重新启动该答卷的整卷批改', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => retrySubLock.release(),
  });

  const deleteSubMutation = useMutation({
    mutationFn: (subId: string) => api.deleteSubmission(subId),
    onSuccess: () => {
      setDeleteSubTarget(null);
      setDeleteSubError(undefined);
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId, 'stats'] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push('答卷已删除', 'info');
    },
    onError: (err) => setDeleteSubError((err as Error).message),
    onSettled: () => deleteSubLock.release(),
  });

  const deleteBatchMutation = useMutation({
    mutationFn: () => api.deleteBatch(batchId!),
    onSuccess: () => {
      setDeleteBatchError(undefined);
      queryClient.removeQueries({ queryKey: ['assignment'] });
      if (batchId) queryClient.removeQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push('阅卷任务已删除', 'info');
      navigate('/batches', { replace: true });
    },
    onError: (err) => setDeleteBatchError((err as Error).message),
    onSettled: () => deleteBatchLock.release(),
  });

  const publishMutation = useMutation({
    mutationFn: (patch: { published?: boolean; showAnswers?: boolean }) => api.publishBatch(batchId!, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push('发布设置已更新', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const generateSummaryMutation = useMutation({
    mutationFn: () => api.generateBatchSummary(batchId!),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      push('AI 全班讲评总结已生成', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => summaryLock.release(),
  });

  const copySummaryMarkdown = async () => {
    const s = batch?.aiSummary;
    if (!s || !batch) return;
    const lines = [
      `# ${batch.title} · 全班讲评总结`,
      '',
      s.overview,
      '',
      ...(s.weakQuestions.length
        ? [
            '## 高频失分题与讲评切入点',
            ...s.weakQuestions.map(
              (q) =>
                `- **${formatQuestionHeading(q.questionNo)}**${q.errorRate !== undefined ? `（失分率 ${Math.round(q.errorRate * 100)}%）` : ''}：${q.issue} → 建议：${q.advice}`,
            ),
            '',
          ]
        : []),
      ...(s.attentionStudents.length
        ? [
            '## 重点关注学生',
            ...s.attentionStudents.map((st) => `- **${st.label}**：${st.reason}`),
            '',
          ]
        : []),
      ...(s.teachingAdvice.length
        ? ['## 课堂讲评与巩固建议', ...s.teachingAdvice.map((a, i) => `${i + 1}. ${a}`)]
        : []),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      push('讲评总结 Markdown 已复制到剪贴板', 'success');
    } catch {
      push('复制失败，请手动选中复制', 'error');
    }
  };

  const linkPaperMutation = useMutation({
    mutationFn: () => api.linkBatchPaper(batchId!, linkPaperId),
    onSuccess: (res) => {
      setLinkPaperOpen(false);
      setLinkPaperFieldError(undefined);
      setLinkPaperFormError(undefined);
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId, 'stats'] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      void queryClient.invalidateQueries({ queryKey: ['submission'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push(`已按题号回绑试卷，成功关联 ${res.matched} 条题次结果与对应错题`, 'success');
    },
    onError: (err) => setLinkPaperFormError((err as Error).message),
    onSettled: () => linkPaperLock.release(),
  });

  const updateStrategyMutation = useMutation({
    mutationFn: (payload: {
      targetBatchId: string;
      promptTemplateId: string | null;
      highRes: boolean;
      solveBeforeGrade?: boolean;
      recheckMode?: 'off' | 'smart';
      instructions: string;
    }) =>
      api.updateBatch(payload.targetBatchId, {
        promptTemplateId: payload.promptTemplateId,
        highRes: payload.highRes,
        ...(payload.solveBeforeGrade !== undefined
          ? { solveBeforeGrade: payload.solveBeforeGrade }
          : {}),
        ...(payload.recheckMode !== undefined ? { recheckMode: payload.recheckMode } : {}),
        instructions: payload.instructions,
      }),
    onSuccess: (_saved, vars) => {
      if (strategyBatchIdRef.current === vars.targetBatchId) {
        strategyBatchIdRef.current = null;
        setStrategyOpen(false);
        setStrategyBatchId(null);
        setStrategyFormError(undefined);
      }
      void queryClient.invalidateQueries({ queryKey: ['batch', vars.targetBatchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      push('批改策略已保存，重新批改或单题重批将立即采用新策略', 'success');
    },
    onError: (err) => setStrategyFormError((err as Error).message),
    onSettled: () => strategyLock.release(),
  });

  const solveAnchorMutation = useMutation({
    mutationFn: (targetBatchId: string) => api.solveBatchAnchor(targetBatchId),
    onSuccess: (_saved, targetBatchId) => {
      void queryClient.invalidateQueries({ queryKey: ['batch', targetBatchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      push('已启动批次独立求解定锚，完成后将自动同步标准答案与采分点', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => solveAnchorLock.release(),
  });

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

  const promoteDraftPaperMutation = useMutation({
    mutationFn: (vars: { targetBatchId: string; title: string }) =>
      api.promoteBatchPaper(vars.targetBatchId, {
        fromDraft: true,
        title: vars.title,
      }),
    onSuccess: (res, vars) => {
      void queryClient.invalidateQueries({ queryKey: ['batch', vars.targetBatchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      push(`已从草稿标准固化为正式试卷（共 ${res.questionCount} 题）并回绑 ${res.matched} 条题次结果`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => promoteDraftLock.release(),
  });

  const calibrateMutation = useMutation({
    mutationFn: (vars: {
      targetBatchId: string;
      questionNo: string;
      exampleResultIds: string[];
      instructions?: string;
      includeAlreadyOverridden: boolean;
    }) =>
      api.calibrateBatchQuestion(vars.targetBatchId, {
        questionNo: vars.questionNo,
        exampleResultIds: vars.exampleResultIds,
        ...(vars.instructions ? { instructions: vars.instructions } : {}),
        includeAlreadyOverridden: vars.includeAlreadyOverridden,
      }),
    onSuccess: (res, vars) => {
      if (activeBatchIdRef.current === vars.targetBatchId) {
        setCalibrateTarget(null);
        setCalibrateExampleIds([]);
        setCalibrateInstructions('');
        setCalibrateIncludeOverridden(false);
        setCalibrateFieldError(undefined);
        setCalibrateFormError(undefined);
      }
      void queryClient.invalidateQueries({ queryKey: ['batch', vars.targetBatchId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', vars.targetBatchId, 'stats'] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      if (res.queued === 0) {
        push(`${formatQuestionHeading(vars.questionNo)}其余答卷均已人工确认或正在重批中，无需重复校准`, 'info');
      } else {
        push(
          `已用 ${res.exampleCount} 条教师判例对全班其余 ${res.queued} 份${formatQuestionHeading(vars.questionNo)}发起尺度校准`,
          'success',
        );
      }
    },
    onError: (err) => setCalibrateFormError((err as Error).message),
    onSettled: () => calibrateLock.release(),
  });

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

  const openCalibrateModal = (row: BatchQuestionStat) => {
    const eligibleIds = (row.samples ?? [])
      .filter((s) => Boolean(s.resultId) && s.teacherOverridden && s.status === 'ok' && s.score !== null)
      .slice(0, 3)
      .map((s) => s.resultId!);
    setCalibrateTarget(row);
    setCalibrateExampleIds(eligibleIds);
    setCalibrateInstructions('');
    setCalibrateIncludeOverridden(false);
    setCalibrateFieldError(undefined);
    setCalibrateFormError(undefined);
  };

  const handleExportMistakeWorksheets = async () => {
    if (!batch) return;
    setExporting('mistakes-zip');
    try {
      await batchReviewApi.downloadMistakeWorksheetsZip(batch.id, batch.title);
      push('已开始下载个人错题巩固卷 ZIP', 'success');
    } catch (err) {
      push((err as Error).message, 'error');
    } finally {
      setExporting(null);
    }
  };

  const handleExport = async (kind: 'csv' | 'zip', mode: ExportPdfMode = 'compact') => {
    if (!batch) return;
    const key = kind === 'csv' ? 'csv' : mode === 'detailed' ? 'zip-detailed' : 'zip';
    setExporting(key);
    try {
      await api.downloadBatchExport(batch.id, kind, batch.title, mode);
      push(
        kind === 'csv'
          ? '已开始下载成绩 CSV'
          : mode === 'detailed'
            ? '已开始下载讲评批注卷 ZIP'
            : '已开始下载全班批注 ZIP',
        'success',
      );
    } catch (err) {
      push((err as Error).message, 'error');
    } finally {
      setExporting(null);
    }
  };

  if (batchQuery.isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[var(--ink-muted)]">
        <Spinner className="mr-2" />
        正在加载阅卷任务…
      </div>
    );
  }

  if (batchQuery.isError || !batch) {
    return (
      <div className="p-8">
        <EmptyState
          icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-wrong)]" />}
          title="无法加载阅卷任务"
          description={(batchQuery.error as Error)?.message ?? '任务不存在或无访问权限'}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button variant="primary" onClick={() => void batchQuery.refetch()}>
                <RotateCw className="h-3.5 w-3.5" />
                重新加载
              </Button>
              <Button variant="secondary" onClick={() => navigate('/batches')}>
                返回阅卷台
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  const linkablePapers = (papersQuery.data ?? []).filter(
    (p) => p.status === 'done' && p.ownerId === batch.ownerId,
  );
  const studentNameById = new Map((rosterQuery.data ?? []).map((u) => [u.id, u.username]));
  const assignmentRosterStats = assignmentDetail
    ? computeAssignmentRosterStats(assignmentDetail.roster)
    : null;
  const rosterSubmissionIdSet = new Set(
    (assignmentDetail?.roster ?? [])
      .map((r) => r.submissionId)
      .filter((id): id is string => Boolean(id)),
  );
  const displayedSubmissions = assignmentDetail
    ? submissions.filter((s) => !rosterSubmissionIdSet.has(s.id))
    : submissions;
  const showUploadDropzone = isUploadBatch || manualUploadExpanded || uploading;

  return (
    <div className="teacher-assessment flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* 顶部任务栏（与下方 max-w-[1120px] 内容体严格同轴对齐） */}
      <header className="shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-surface)]">
        <div className="mx-auto flex w-full max-w-[1120px] flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <Link
            to="/batches"
            className="inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded-[4px] p-1.5 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
            aria-label="返回作业与阅卷"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate font-serif text-[20px] sm:text-[22px] font-semibold tracking-tight text-[var(--ink-primary)]">
                {formatAssessmentDisplayTitle(assignmentDetail?.title ?? batch.title, batch.createdAt)}
              </h1>
              {connection === 'connected' && summary.running > 0 && (
                <Badge tone="info" pulse>
                  <Wifi className="h-3 w-3" />
                  实时批改同步
                </Badge>
              )}
              {connection === 'reconnecting' && (
                <div className="inline-flex items-center gap-1.5">
                  <Badge tone="review">
                    <WifiOff className="h-3 w-3" />
                    重连中…
                  </Badge>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={batchQuery.isFetching}
                    onClick={() => {
                      void batchQuery.refetch();
                      void statsQuery.refetch();
                      association.refresh();
                    }}
                    className="h-6 px-2 text-[11px]"
                  >
                    <RotateCw className="h-3 w-3" />
                    刷新状态
                  </Button>
                </div>
              )}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-[var(--ink-muted)]">
              <span>{association.description}</span>
              <span aria-hidden="true" className="hidden sm:inline text-[var(--border-strong)]">
                ·
              </span>
              {batch.paper ? (
                <span>
                  已关联试卷：
                  <Link
                    to={`/papers/${batch.paper.id}`}
                    className="text-[var(--brand)] hover:underline"
                  >
                    {batch.paper.title}
                  </Link>
                </span>
              ) : (
                <span>未绑定题库试卷（可随时关联试卷或将本批题目沉淀进题库）</span>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {summary.failed > 0 && (
            <Button
              size="sm"
              variant="secondary"
              className="max-sm:min-h-[40px]"
              disabled={retryFailedBatchMutation.isPending || retryFailedLock.locked}
              loading={retryFailedBatchMutation.isPending || retryFailedLock.locked}
              onClick={() => retryFailedLock.trigger(() => retryFailedBatchMutation.mutate())}
            >
              <RotateCw className="h-3.5 w-3.5" />
              重试失败卷（{summary.failed}）
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            onClick={() => {
              strategyBatchIdRef.current = batch.id;
              setStrategyBatchId(batch.id);
              setStrategyTemplateId(batch.promptTemplateId ?? DEFAULT_GRADE_PROMPT_ID);
              setStrategyHighRes(Boolean(batch.highRes));
              setStrategySolveBeforeGrade(Boolean(batch.solveBeforeGrade));
              setStrategyRecheckMode(batch.recheckMode === 'smart' ? 'smart' : 'off');
              setStrategyInstructions(batch.instructions ?? '');
              setStrategyFormError(undefined);
              setStrategyOpen(true);
            }}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            批改策略
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            onClick={() => {
              setLinkPaperId(batch.paperId ?? '');
              setLinkPaperFieldError(undefined);
              setLinkPaperFormError(undefined);
              setLinkPaperOpen(true);
            }}
          >
            <Link2 className="h-3.5 w-3.5" />
            {batch.paper ? '切换关联试卷' : '关联结构化试卷'}
          </Button>
          {!batch.paperId && summary.done > 0 && (
            <Button
              size="sm"
              variant="secondary"
              className="max-sm:min-h-[40px]"
              onClick={() => setPromoteModalOpen(true)}
            >
              <FileCode2 className="h-3.5 w-3.5" />
              沉淀进题库
            </Button>
          )}
          <DropdownMenu open={exportMenuOpen} onOpenChange={setExportMenuOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
                disabled={Boolean(exporting) || summary.done === 0}
                loading={Boolean(exporting)}
              >
                <Download className="h-3.5 w-3.5" />
                {exporting
                  ? exporting === 'csv'
                    ? '导出 CSV…'
                    : exporting === 'zip-detailed'
                      ? '打包讲评 ZIP…'
                      : exporting === 'mistakes-zip'
                        ? '打包错题巩固卷…'
                        : '打包 ZIP…'
                  : '导出成绩与批注'}
                <ChevronDown className="h-3 w-3 opacity-70" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[260px]">
              <DropdownMenuLabel>全班成绩与红笔卷导出</DropdownMenuLabel>
              <DropdownMenuItem asChild>
                <a
                  href={api.batchExportUrl(batch.id, 'csv')}
                  onClick={(e) => {
                    e.preventDefault();
                    setExportMenuOpen(false);
                    void handleExport('csv');
                  }}
                >
                  <FileSpreadsheet className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  导出成绩表 (.csv)
                </a>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                <a
                  href={api.batchExportUrl(batch.id, 'zip', 'compact')}
                  onClick={(e) => {
                    e.preventDefault();
                    setExportMenuOpen(false);
                    void handleExport('zip', 'compact');
                  }}
                >
                  <FolderArchive className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  打包全部红笔批注卷 (.zip)
                </a>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                <a
                  href={api.batchExportUrl(batch.id, 'zip', 'detailed')}
                  onClick={(e) => {
                    e.preventDefault();
                    setExportMenuOpen(false);
                    void handleExport('zip', 'detailed');
                  }}
                >
                  <FolderArchive className="h-3.5 w-3.5 text-[var(--brand)]" />
                  导出讲评批注卷 ZIP（附扣分理由）
                </a>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild>
                <a
                  href={batchReviewApi.mistakeWorksheetsZipUrl(batch.id)}
                  onClick={(e) => {
                    e.preventDefault();
                    setExportMenuOpen(false);
                    void handleExportMistakeWorksheets();
                  }}
                >
                  <BookMarked className="h-3.5 w-3.5 text-[var(--brand)]" />
                  批量导出个人错题巩固卷 (.zip)
                </a>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <IconButton
            aria-label="删除整个阅卷任务"
            tooltip="删除整个阅卷任务"
            tone="danger"
            disabled={!assignmentReady || summary.running > 0}
            className="max-sm:min-h-[40px] max-sm:min-w-[40px]"
            onClick={() => setDeleteBatchOpen(true)}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </IconButton>
        </div>
        </div>
      </header>

      {/* 主体 */}
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1120px] space-y-5 px-4 py-5 sm:px-6">
        {errorQuery ? (
          <div
            role="status"
            data-slot="assignment-detail-error-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-4 py-2.5 text-xs text-[var(--verdict-review)]"
          >
            <span>
              在线作业收发状态同步失败：
              {errorQuery.error.message}
            </span>
            <Button
              size="sm"
              variant="secondary"
              className="max-sm:min-h-[40px]"
              disabled={errorQuery.isFetching}
              onClick={() => void errorQuery.refetch()}
            >
              重试同步
            </Button>
          </div>
        ) : !assignmentReady && (
          <p role="status" className="text-xs text-[var(--ink-muted)]">正在同步在线作业收发状态…</p>
        )}
        {!batch.paperId &&
          (() => {
            const warnedSubs = batch.submissions.filter((s) => Boolean(s.answerSheetWarning));
            if (warnedSubs.length === 0) return null;
            return (
              <div
                role="alert"
                data-slot="batch-answer-sheet-warning-banner"
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/80 px-4 py-3 text-xs"
              >
                <div className="flex min-w-0 items-start gap-2 text-[var(--ink-primary)]">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--verdict-review)]" />
                  <div className="space-y-0.5">
                    <p className="font-semibold text-[var(--verdict-review)]">
                      检测到 {warnedSubs.length} 份答卷疑似为纯答题卡（缺少原题题干与配图）
                    </p>
                    <p className="text-[var(--ink-secondary)]">{warnedSubs[0].answerSheetWarning}</p>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="brand"
                  onClick={() => {
                    setLinkPaperId(batch.paperId ?? '');
                    setLinkPaperFieldError(undefined);
                    setLinkPaperFormError(undefined);
                    setLinkPaperOpen(true);
                  }}
                >
                  <Link2 className="h-3.5 w-3.5" />
                  关联题库试卷
                </Button>
              </div>
            );
          })()}

        {/* 第一行动焦点：待裁定分诊横幅 / 核清一键发还 */}
        <BatchTriageCallout
          batchId={batch.id}
          submissions={submissions}
          totalNeedsReview={summary.needsReview}
          isOnlineAssignment={Boolean(assignmentDetail)}
          returnableCount={assignmentRosterStats?.counts.ready_to_return ?? 0}
          runningCount={Math.max(summary.running, assignmentRosterStats?.counts.grading ?? 0)}
          onRequestBatchReturn={
            assignmentDetail
              ? () => {
                  assignmentActions.setReturnModalError(undefined);
                  assignmentActions.setReturnOpen(true);
                }
              : undefined
          }
        />

        {/* 在线作业生命周期闭环条（当本批关联班级在线作业时自动呈现） */}
        {assignmentDetail && (
          <BatchOnlineAssignmentBar
            detail={assignmentDetail}
            papers={papersQuery.data ?? []}
            actions={assignmentActions}
          />
        )}

        {/* 主画布：Opus 04 学情诊断台（已出分时展示一人一点分数分布点阵 + 最该讲的高频错题；未出分时展示极简状态行） */}
        {summary.done > 0 ? (
          <BatchDiagnosticOverview
            batchId={batch.id}
            remediation={remediation}
            submissions={submissions}
            stats={statsQuery.data ?? []}
            hasClassId={Boolean(batch.classId) && isUploadBatch}
            isOnlineAssignment={Boolean(assignmentDetail)}
            published={batch.published}
            showAnswers={batch.showAnswers}
            publishPending={publishMutation.isPending}
            onTogglePublish={() => publishMutation.mutate({ published: !batch.published })}
            onToggleShowAnswers={() => publishMutation.mutate({ showAnswers: !batch.showAnswers })}
            onOpenLecture={(questionKey) => {
              setLectureInitialKey(questionKey);
              setLectureOpen(true);
            }}
          />
        ) : (
          isUploadBatch && (
            <div
              data-slot="batch-compact-status-bar"
              className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-5 py-3 text-xs"
            >
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1 font-mono-data tabular-nums text-[var(--ink-secondary)]">
                <span>
                  答卷总数 <b className="font-semibold text-[var(--ink-primary)]">{summary.total}</b>
                </span>
                <span>
                  批改中{' '}
                  <b className={summary.running > 0 ? 'font-semibold text-[var(--verdict-info)]' : 'font-normal'}>
                    {summary.running}
                  </b>
                </span>
                <span>
                  已完成 <b className="font-normal">{summary.done}</b>
                </span>
                {summary.failed > 0 && (
                  <span className="text-[var(--verdict-wrong)]">
                    失败 <b>{summary.failed}</b>
                  </span>
                )}
              </div>

              {batch.classId && (
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant={batch.published ? 'primary' : 'secondary'}
                    loading={publishMutation.isPending}
                    onClick={() => publishMutation.mutate({ published: !batch.published })}
                  >
                    {batch.published ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
                    {batch.published ? '已发布' : '未发布'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={publishMutation.isPending}
                    onClick={() => publishMutation.mutate({ showAnswers: !batch.showAnswers })}
                    title="是否向学生公开参考解析"
                  >
                    {batch.showAnswers ? '含答案' : '隐答案'}
                  </Button>
                </div>
              )}
            </div>
          )
        )}

        {/* 本批共享参考答案与评分标准 */}
        {!batch.paper &&
          (Boolean(batch.draftStandard) ||
            (batch.solveBeforeGrade &&
              !batch.referenceText.trim() &&
              batch.referenceFiles.length === 0)) && (
          <Card className="space-y-2.5 border-[var(--border-default)] bg-[var(--bg-surface)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-[var(--ink-primary)]">
                  本批共享参考答案与评分标准
                </span>
                {batch.draftStandard?.status === 'solving' ? (
                  <Badge tone="info" pulse>
                    正在独立求解定锚…
                  </Badge>
                ) : batch.draftStandard?.status === 'ready' ? (
                  <Badge tone="correct">
                    已定锚 · {batch.draftStandard.questions.length} 题 · 共{' '}
                    {formatScore(
                      batch.draftStandard.questions.reduce((acc, q) => acc + q.maxScore, 0),
                    )}{' '}
                    分
                  </Badge>
                ) : batch.draftStandard?.status === 'failed' ? (
                  <Badge tone="wrong">定锚失败</Badge>
                ) : !batch.classId && summary.done > 0 ? (
                  <Badge tone="neutral">未启用定锚标准</Badge>
                ) : (
                  <Badge tone="neutral">待首卷自动定锚</Badge>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="secondary"
                  className="max-sm:min-h-[40px]"
                  disabled={
                    batch.draftStandard?.status === 'solving' ||
                    batch.submissions.length === 0 ||
                    solveAnchorMutation.isPending ||
                    solveAnchorLock.locked
                  }
                  loading={solveAnchorMutation.isPending || solveAnchorLock.locked}
                  onClick={() => solveAnchorLock.trigger(() => solveAnchorMutation.mutate(batch.id))}
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  {batch.draftStandard?.status === 'ready' ? '重新定锚求解' : '立即独立求解定锚'}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  className="max-sm:min-h-[40px]"
                  disabled={batch.draftStandard?.status === 'solving'}
                  onClick={openDraftEditor}
                >
                  <Pencil className="h-3.5 w-3.5" />
                  查看 / 编辑草稿标准
                </Button>
                {batch.draftStandard?.status === 'ready' &&
                  batch.draftStandard.questions.length > 0 &&
                  summary.done > 0 && (
                    <Button
                      size="sm"
                      variant="primary"
                      className="max-sm:min-h-[40px]"
                      disabled={promoteDraftPaperMutation.isPending || promoteDraftLock.locked}
                      loading={promoteDraftPaperMutation.isPending || promoteDraftLock.locked}
                      onClick={() =>
                        promoteDraftLock.trigger(() =>
                          promoteDraftPaperMutation.mutate({
                            targetBatchId: batch.id,
                            title: `${batch.title} · 标准试卷`,
                          }),
                        )
                      }
                    >
                      <FileCode2 className="h-3.5 w-3.5" />
                      一键固化为标准试卷
                    </Button>
                  )}
              </div>
            </div>
            {batch.draftStandard?.status === 'failed' && batch.draftStandard.error ? (
              <ErrorDiagnosticPanel
                error={batch.draftStandard.error}
                submissionLabel={`${batch.title} · 共享标准`}
                variant="inline"
              />
            ) : (
              <p className="text-[11px] text-[var(--ink-secondary)]">
                {batch.draftStandard?.status === 'ready'
                  ? '全班后续答卷与单题重批均将复用这份共享答案与采分点；你可随时微调或一键固化进试卷库。'
                  : !batch.classId && summary.done > 0
                    ? '本批已直接完成批改，未启用共享定锚标准；如需统一后续答卷口径，可点击「立即独立求解定锚」或手动编辑草稿标准。'
                    : '上传首份答卷时将自动忽略学生笔迹独立求解建立共享标准，避免不同学生答卷尺度漂移。'}
              </p>
            )}
          </Card>
        )}

        {/* 教师传卷 / 补传答卷投递区（在线作业默认折叠为单行，需要代传纸质卷时一键展开） */}
        {assignmentReady && (assignmentDetail && !showUploadDropzone ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs text-[var(--ink-secondary)]">
            <span className="inline-flex items-center gap-2">
              <Upload className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
              <span>如有未用手机交卷的纸质答卷，可由老师直接代传并绑定学生</span>
            </span>
            <Button size="sm" variant="secondary" onClick={() => setManualUploadExpanded(true)}>
              <Upload className="h-3.5 w-3.5" />
              教师代传 / 补传答卷
            </Button>
          </div>
        ) : (
          <div
            ref={uploadDropzoneRef}
            onDragOver={(e) => {
              e.preventDefault();
              if (!uploading) setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              void prepareDroppedSources(e.dataTransfer)
                .catch((error) => push((error as Error).message, 'error'));
            }}
            className={`flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-dashed px-5 py-3.5 transition-colors ${
              dragOver
                ? 'border-[var(--brand)] bg-[var(--brand-tint)]/75'
                : 'border-[var(--border-strong)] bg-[var(--bg-surface)]'
            }`}
          >
            <div className="flex min-w-0 items-center gap-3">
              <Upload className="h-4 w-4 shrink-0 text-[var(--brand)]" />
              <div className="min-w-0">
                <p className="text-xs font-medium text-[var(--ink-primary)] sm:text-[13px]">
                  {uploadStatusText ?? '拖入 ZIP、文件夹或答卷照片补传批改'}
                </p>
                <p className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                  全班 ZIP / 文件夹按学生父目录自动聚合多页；本地展开带 GB18030 与体积安全保护（{UPLOAD_LIMIT_HINT}）
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="brand"
                className="max-sm:min-h-[40px]"
                disabled={uploading}
                onClick={() => zipFileInputRef.current?.click()}
              >
                <FolderArchive className="h-3.5 w-3.5" />
                导入全班 ZIP
              </Button>
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
                disabled={uploading}
                onClick={() => folderInputRef.current?.click()}
              >
                <FolderOpen className="h-3.5 w-3.5" />
                选择文件夹
              </Button>
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
                disabled={uploading}
                onClick={() => singleFileInputRef.current?.click()}
              >
                <Layers className="h-3.5 w-3.5" />
                上传 1 份多页整卷
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="max-sm:min-h-[40px]"
                disabled={uploading}
                onClick={() => multiFileInputRef.current?.click()}
              >
                批量上传多份独立答卷
              </Button>
              {assignmentDetail && !uploading && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="max-sm:min-h-[40px]"
                  onClick={() => setManualUploadExpanded(false)}
                >
                  收起
                </Button>
              )}
            </div>
            {uploadStage && (
              <UploadProgressBanner
                stage={uploadStage}
                ariaLabel="答卷上传进度"
                slot="batch-detail-upload-progress"
                onCancel={() => uploadAbortRef.current?.abort()}
                className="w-full"
              />
            )}
            {uploading && uploadQueueRef.current && (
              <div className="flex w-full flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-2 text-[11px] text-[var(--ink-muted)]">
                <span>{uploadPaused ? '已暂停派发新组，已发送请求会先完成' : '其余失败组互不影响；可暂停派发新组'}</span>
                <Button
                  size="sm"
                  variant="secondary"
                  className="max-sm:min-h-[40px]"
                  onClick={() => {
                    const queue = uploadQueueRef.current;
                    if (!queue) return;
                    if (queue.isPaused) {
                      queue.resume();
                      setUploadPaused(false);
                    } else {
                      queue.pause();
                      setUploadPaused(true);
                    }
                  }}
                >
                  {uploadPaused ? '继续队列' : '暂停队列'}
                </Button>
              </div>
            )}
            <input
              ref={singleFileInputRef}
              type="file"
              multiple
              accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) prepareFiles(e.target.files, 'single');
                e.target.value = '';
              }}
            />
            <input
              ref={multiFileInputRef}
              type="file"
              multiple
              accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) prepareFiles(e.target.files, 'per_file');
                e.target.value = '';
              }}
            />
            <input
              ref={zipFileInputRef}
              type="file"
              accept=".zip,application/zip"
              aria-label="选择全班 ZIP 压缩包"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void prepareZipFile(file).catch((error) => push((error as Error).message, 'error'));
              }}
            />
            <input
              ref={(node) => {
                folderInputRef.current = node;
                node?.setAttribute('webkitdirectory', '');
                node?.setAttribute('directory', '');
              }}
              type="file"
              multiple
              aria-label="选择全班答卷文件夹"
              className="hidden"
              onChange={(e) => {
                const files = e.target.files;
                if (files?.length) {
                  void readClassAnswerSources(files)
                    .then((read) => {
                      acceptImportedSources(read);
                    })
                    .catch((error) => push((error as Error).message, 'error'));
                }
                e.target.value = '';
              }}
            />
          </div>
        ))}

        {((lastReport && lastReport.some((r) => !r.ok) && !reportDismissed) || failedDrafts.length > 0) && (
          <Card className="border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/50 p-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[var(--verdict-wrong)]">
                有 {failedDrafts.length} 份答卷尚未上传成功（已保留原文件与学生绑定）
              </span>
              <div className="flex items-center gap-2">
                {failedDrafts.length > 0 && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={uploading}
                    onClick={() => {
                      setPendingDrafts(failedDrafts);
                      setConfirmOpen(true);
                    }}
                  >
                    <RotateCw className="h-3 w-3" />
                    重试失败项（{failedDrafts.length}）
                  </Button>
                )}
                {lastReport && !reportDismissed && (
                  <IconButton
                    aria-label="收起失败详情"
                    tooltip="仅收起提示详情（保留失败项供重试）"
                    onClick={() => setReportDismissed(true)}
                  >
                    <X className="h-3.5 w-3.5" />
                  </IconButton>
                )}
              </div>
            </div>
            {lastReport && !reportDismissed && lastReport.some((r) => !r.ok) && (
              <ul className="mt-1.5 space-y-1">
                {lastReport.map((r, i) => (
                  <li key={i} className="flex justify-between gap-3">
                    <span>{r.label}</span>
                    <span className={r.ok ? 'text-[var(--verdict-correct)]' : 'text-[var(--verdict-wrong)]'}>
                      {r.message}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}

        {/* 视图切换：答卷名册 / 全班作答矩阵 / 逐题平均分与共性错题 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="max-w-full overflow-x-auto">
            <SegmentedControl<BatchDetailTab>
              aria-label="批次视图切换"
              size="sm"
              value={activeTab}
              onValueChange={setActiveTab}
              className="max-sm:min-h-[40px] max-sm:[&_button]:min-h-[36px]"
              options={[
                {
                  value: 'submissions',
                  label: assignmentReady
                    ? `答卷与成绩（${assignmentDetail?.roster.length ?? submissions.length}）`
                    : '答卷与成绩',
                },
                {
                  value: 'matrix',
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <Grid3X3 className="h-3.5 w-3.5 hidden sm:inline" />
                      全班作答矩阵
                    </span>
                  ),
                },
                {
                  value: 'stats',
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <BarChart3 className="h-3.5 w-3.5 hidden sm:inline" />
                      逐题平均分与共性错题
                    </span>
                  ),
                },
              ]}
            />
          </div>
        </div>

        <ContentSoftSwap swapKey={activeTab}>
        {activeTab === 'matrix' ? (
          <StudentQuestionMatrix
            batchId={batch.id}
            submissions={submissions}
            stats={statsQuery.data ?? []}
          />
        ) : activeTab === 'submissions' ? (
          <div className="space-y-4">
            {assignmentDetail && (
              <BatchOnlineAssignmentRoster
                detail={assignmentDetail}
                actions={assignmentActions}
              />
            )}

            {(isUploadBatch || displayedSubmissions.length > 0) && (
              <Card className="overflow-hidden">
                {assignmentDetail && displayedSubmissions.length > 0 && (
                  <div className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-4 py-2.5 text-xs font-medium text-[var(--ink-secondary)]">
                    教师额外补传答卷（{displayedSubmissions.length}）
                  </div>
                )}
                {displayedSubmissions.length === 0 ? (
                  <div className="py-12 text-center text-xs text-[var(--ink-muted)]">
                    暂无答卷。把学生试卷拖到上方虚线框内即可自动开始批改。
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[11px] font-medium text-[var(--ink-secondary)]">
                        <tr>
                          <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">学生 / 答卷</th>
                          <th className="hidden whitespace-nowrap px-3 py-2.5 sm:table-cell sm:px-4">文件 / 页数</th>
                          <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">批改状态</th>
                          <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">得分</th>
                          <th className="whitespace-nowrap px-3 py-2.5 text-right sm:px-4">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-default)]">
                        {displayedSubmissions.map((sub) => {
                          const meta = getSubmissionStatusMeta(sub.status);
                          const boundName = sub.studentId ? studentNameById.get(sub.studentId) : null;
                          return (
                            <tr key={sub.id} className="hover:bg-[var(--bg-subtle)]/50">
                              <td className="min-w-[140px] px-3 py-3.5 sm:px-4">
                                <p className="text-[15px] font-semibold text-[var(--ink-primary)]">{sub.label}</p>
                                <p className="mt-0.5 text-[12px] text-[var(--ink-muted)]">
                                  {sub.studentId
                                    ? `关联学生：${boundName ?? sub.studentId.slice(0, 8)}`
                                    : '未绑定学生账号'}
                                  <span className="font-mono-data sm:hidden">
                                    {' '}· {sub.sourceFiles.length} 文件 / {sub.pageCount || '—'} 页
                                  </span>
                                </p>
                              </td>
                              <td className="hidden whitespace-nowrap px-3 py-3.5 font-mono-data text-[12.5px] text-[var(--ink-secondary)] sm:table-cell sm:px-4">
                                {sub.sourceFiles.length} 文件 / {sub.pageCount || '—'} 页
                              </td>
                              <td className="whitespace-nowrap px-3 py-3 sm:px-4">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge tone={meta.tone} pulse={meta.pulse}>
                                    {meta.label}
                                  </Badge>
                                  {sub.needsReviewCount > 0 && sub.status === 'done' && (
                                    <Badge tone="wrong">{sub.needsReviewCount} 题待裁定</Badge>
                                  )}
                                </div>
                                {(sub.status === 'queued' || sub.status === 'grading') && (
                                  <CompactTaskProgress
                                    mode="grade"
                                    status={sub.status}
                                    progressText={sub.progressText}
                                    pageCount={sub.pageCount}
                                    startedAt={resolveTaskStartedAt(sub.createdAt, sub.updatedAt)}
                                    className="mt-2 max-w-xs"
                                  />
                                )}
                                {(sub.status === 'failed' || sub.error) && (
                                  <ErrorDiagnosticPanel
                                    error={sub.error}
                                    submissionLabel={sub.label}
                                    variant="inline"
                                  />
                                )}
                              </td>
                              <td className="whitespace-nowrap px-3 py-3.5 font-mono-data text-[16px] font-bold tabular-nums text-[var(--ink-primary)] sm:px-4">
                                {sub.totalScore !== null ? (
                                  <>
                                    {formatScore(sub.totalScore)}
                                    {sub.maxScore !== null && (
                                      <span className="text-[12.5px] font-normal text-[var(--ink-muted)]">
                                        {' '}
                                        / {formatScore(sub.maxScore)}
                                      </span>
                                    )}
                                  </>
                                ) : (
                                  <span className="text-[var(--ink-muted)]">—</span>
                                )}
                              </td>
                              <td className="whitespace-nowrap px-3 py-3 sm:px-4">
                                <div className="flex items-center justify-end gap-1.5">
                                  {(sub.status === 'queued' || sub.status === 'grading') && (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      className="max-sm:min-h-[40px]"
                                      onClick={() =>
                                        navigate(`/batches/${batch.id}/submissions/${sub.id}`)
                                      }
                                    >
                                      查看进度
                                    </Button>
                                  )}
                                  {sub.status === 'done' && (
                                    <>
                                      <Button
                                        size="sm"
                                        variant={sub.needsReviewCount > 0 ? 'brand' : 'secondary'}
                                        className="max-sm:min-h-[40px]"
                                        onClick={() =>
                                          navigate(
                                            `/batches/${batch.id}/submissions/${sub.id}${
                                              sub.needsReviewCount > 0 ? '?filter=review' : ''
                                            }`,
                                          )
                                        }
                                      >
                                        {sub.needsReviewCount > 0 ? '去确认改分' : '查看/改分'}
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        title="导出红笔批注 PDF"
                                        className="max-sm:min-h-[40px] max-sm:min-w-[40px]"
                                        onClick={() =>
                                          void api
                                            .downloadSubmissionPdf(sub.id, sub.label)
                                            .catch((e) => push((e as Error).message, 'error'))
                                        }
                                      >
                                        <Download className="h-3.5 w-3.5" />
                                      </Button>
                                    </>
                                  )}
                                  {sub.status === 'failed' && (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      className="max-sm:min-h-[40px]"
                                      onClick={() =>
                                        navigate(`/batches/${batch.id}/submissions/${sub.id}`)
                                      }
                                    >
                                      查看详情
                                    </Button>
                                  )}
                                  {assignmentReady && (sub.status === 'failed' || sub.status === 'done') && (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      title="整卷重新批改"
                                      className="max-sm:min-h-[40px] max-sm:min-w-[40px]"
                                      disabled={retrySubMutation.isPending || retrySubLock.locked}
                                      onClick={() =>
                                        retrySubLock.trigger(() => retrySubMutation.mutate(sub.id))
                                      }
                                    >
                                      <RotateCw className="h-3.5 w-3.5" />
                                      {sub.status === 'failed' ? '重试' : ''}
                                    </Button>
                                  )}
                                  {assignmentReady && sub.status !== 'grading' && (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      title="删除答卷"
                                      className="max-sm:min-h-[40px] max-sm:min-w-[40px] text-[var(--verdict-wrong)]"
                                      onClick={() =>
                                        setDeleteSubTarget({ id: sub.id, label: sub.label })
                                      }
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </Button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <Card className="space-y-3 p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="font-display text-sm font-semibold text-[var(--ink-primary)]">
                    AI 全班讲评总结
                  </h3>
                  <p className="text-[11px] text-[var(--ink-muted)]">
                    {batch.aiSummary
                      ? `生成于 ${formatDateTime(batch.aiSummary.generatedAt)}`
                      : '基于全班高频错题与典型错因自动生成讲评提纲'}
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  {batch.aiSummary && (
                    <Button size="sm" variant="secondary" onClick={() => void copySummaryMarkdown()}>
                        <Copy className="h-3.5 w-3.5" />
                        复制讲评稿
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="brand"
                      disabled={
                        summary.done === 0 ||
                        generateSummaryMutation.isPending ||
                        summaryLock.locked
                      }
                      loading={generateSummaryMutation.isPending || summaryLock.locked}
                      onClick={() => summaryLock.trigger(() => generateSummaryMutation.mutate())}
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      {batch.aiSummary ? '重新生成总结' : 'AI 总结全班'}
                    </Button>
                  </div>
                </div>

                {batch.aiSummary ? (
                  <div className="space-y-3 text-xs">
                    <p className="rounded-md bg-[var(--bg-subtle)] p-3 leading-relaxed text-[var(--ink-primary)]">
                      {batch.aiSummary.overview}
                    </p>
                    {batch.aiSummary.weakQuestions.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[11px] font-semibold text-[var(--ink-secondary)]">重点讲评题目</p>
                        <div className="space-y-1.5">
                          {batch.aiSummary.weakQuestions.map((w, i) => (
                            <div
                              key={`${w.questionNo}-${i}`}
                              className="rounded border border-[var(--border-default)] px-2.5 py-2"
                            >
                              <div className="flex items-center gap-2">
                                <span className="font-mono-data font-semibold text-[var(--brand)]">
                                  {formatQuestionHeading(w.questionNo)}
                                </span>
                                {w.errorRate !== undefined && (
                                  <Badge tone="wrong">失分率 {formatPercent(w.errorRate)}</Badge>
                                )}
                              </div>
                              <p className="mt-1 text-[var(--ink-primary)]">错因：{w.issue}</p>
                              <p className="mt-0.5 text-[var(--ink-muted)]">讲评切入：{w.advice}</p>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {batch.aiSummary.attentionStudents.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[11px] font-semibold text-[var(--ink-secondary)]">重点关注学生</p>
                        <ul className="divide-y divide-[var(--border-default)] rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)]">
                          {batch.aiSummary.attentionStudents.map((st, i) => (
                            <li key={i} className="flex items-start justify-between gap-3 px-3 py-1.5 text-xs">
                              <span className="shrink-0 font-medium text-[var(--ink-primary)]">{st.label}</span>
                              <span className="text-right text-[var(--ink-secondary)]">{st.reason}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {batch.aiSummary.teachingAdvice.length > 0 && (
                      <ul className="list-disc space-y-1 pl-4 text-[var(--ink-secondary)]">
                        {batch.aiSummary.teachingAdvice.map((tip, i) => (
                          <li key={i}>{tip}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                ) : (
                  <p className="py-6 text-center text-xs text-[var(--ink-muted)]">
                    {summary.done > 0
                      ? '点击右上角「AI 总结全班」，提炼全班高频失分题、典型错因与课堂讲评建议。'
                      : '等待至少 1 份答卷批改完成后即可生成全班讲评总结。'}
                  </p>
                )}
            </Card>

            <Card className="overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3">
                <div>
                  <h3 className="font-display text-sm font-semibold text-[var(--ink-primary)]">
                    班级逐题错率与讲评清单
                  </h3>
                  <p className="text-[11px] text-[var(--ink-muted)]">
                    按失分率从高到低排序，点击任意题号展开对比，或直接进入大屏课堂讲评
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="brand"
                  disabled={!(statsQuery.data?.length)}
                  onClick={() => {
                    setLectureInitialKey(null);
                    setLectureOpen(true);
                  }}
                >
                  <Presentation className="h-3.5 w-3.5" />
                  进入课堂讲评模式
                </Button>
              </div>
              {statsQuery.isLoading ? (
                <div className="flex items-center justify-center py-12 text-xs text-[var(--ink-muted)]">
                  <Spinner className="mr-2" />
                  正在汇总逐题数据…
                </div>
              ) : statsQuery.isError ? (
                <div className="flex flex-col items-center justify-center gap-2.5 p-6 text-center text-xs text-[var(--verdict-wrong)]">
                  <p>加载统计失败：{(statsQuery.error as Error).message}</p>
                  <Button size="sm" variant="secondary" onClick={() => void statsQuery.refetch()}>
                    <RotateCw className="h-3.5 w-3.5" />
                    重新加载
                  </Button>
                </div>
              ) : !(statsQuery.data?.length) ? (
                <div className="py-12 text-center text-xs text-[var(--ink-muted)]">
                  尚无已完成批改的答卷统计数据。
                </div>
              ) : (
                <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[11px] font-medium text-[var(--ink-secondary)]">
                    <tr>
                      <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">题号（点击展开全班对比）</th>
                      <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">关联题库</th>
                      <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">已批人数</th>
                      <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">平均得分</th>
                      <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">失分率</th>
                      <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">高频错因分布</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right sm:px-4">课堂讲评与校准</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-default)]">
                    {remediation.ranked.map((row) => {
                        const rowKey = row.key;
                        const rowHeading = formatQuestionHeading(row.questionNo);
                        const expanded = expandedStatKey === rowKey;
                        const sortedErrorTags = (
                          Object.entries(row.errorTagCounts ?? {}) as Array<[ErrorTag, number]>
                        )
                          .filter(([tag, cnt]) => Boolean(ERROR_TAG_META[tag]) && typeof cnt === 'number' && cnt > 0)
                          .sort((a, b) => b[1] - a[1]);
                        const sortedStepStats = [...(row.stepStats ?? [])].sort(
                          (a, b) => b.lossRate - a.lossRate,
                        );
                        const optionDistribution = computeOptionDistribution(row);
                        const partBreakdown = computePartBreakdown(row);
                        return (
                          <Fragment key={rowKey}>
                            <tr className="transition-colors hover:bg-[var(--bg-subtle)]/70">
                              <td className="whitespace-nowrap px-3 py-2.5 font-mono-data font-semibold sm:px-4">
                                <button
                                  type="button"
                                  aria-expanded={expanded}
                                  onClick={() => setExpandedStatKey(expanded ? null : rowKey)}
                                  className="inline-flex max-sm:min-h-[40px] items-center gap-1.5 text-left hover:text-[var(--brand)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/75 rounded cursor-pointer"
                                >
                                  <ChevronRight
                                    className={`h-3.5 w-3.5 transition-transform duration-150 ${
                                      expanded ? 'rotate-90 text-[var(--brand)]' : 'text-[var(--ink-muted)]'
                                    }`}
                                  />
                                  {rowHeading}
                                </button>
                              </td>
                              <td className="whitespace-nowrap px-3 py-2.5 sm:px-4">
                                {row.paperQuestionId ? (
                                  <Badge tone="info">已关联原题</Badge>
                                ) : (
                                  <Badge tone="neutral">按题号聚合</Badge>
                                )}
                              </td>
                              <td className="whitespace-nowrap px-3 py-2.5 font-mono-data sm:px-4">{row.count}</td>
                              <td className="whitespace-nowrap px-3 py-2.5 font-mono-data sm:px-4">
                                {formatScore(row.averageScore)}
                                {row.maxScore != null && (
                                  <span className="text-[var(--ink-muted)]"> / {formatScore(row.maxScore)}</span>
                                )}
                              </td>
                              <td className="whitespace-nowrap px-3 py-2.5 sm:px-4">
                                <div className="flex items-center gap-2">
                                  <div className="h-2 w-24 overflow-hidden rounded-[3px] bg-[var(--bg-subtle)]">
                                    <div
                                      className="h-full rounded-[3px] bg-[var(--verdict-wrong)]"
                                      style={{ width: `${Math.round(row.errorRate * 100)}%` }}
                                    />
                                  </div>
                                  <span className="font-mono-data font-medium text-[var(--verdict-wrong)]">
                                    {formatPercent(row.errorRate)}
                                  </span>
                                </div>
                              </td>
                              <td className="whitespace-nowrap px-3 py-2.5 sm:px-4">
                                {sortedErrorTags.length > 0 ? (
                                  <div className="flex flex-wrap items-center gap-1">
                                    {sortedErrorTags.map(([tag, cnt]) => {
                                      const tm = ERROR_TAG_META[tag];
                                      return (
                                        <Badge key={tag} tone={tm.tone}>
                                          {tm.label} ×{cnt}
                                        </Badge>
                                      );
                                    })}
                                  </div>
                                ) : (
                                  <span className="text-[var(--ink-muted)]">—</span>
                                )}
                              </td>
                              <td className="whitespace-nowrap px-3 py-2.5 text-right sm:px-4">
                                <div className="inline-flex items-center justify-end gap-1.5">
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    aria-label={`讲评${rowHeading}`}
                                    onClick={() => {
                                      setLectureInitialKey(rowKey);
                                      setLectureOpen(true);
                                    }}
                                    className="h-7 max-sm:min-h-[40px] px-2 text-[11px]"
                                  >
                                    <Presentation className="h-3 w-3 text-[var(--brand)]" />
                                    讲评此题
                                  </Button>
                                  {(row.overriddenCount ?? 0) > 0 ? (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      aria-label={`${rowHeading}尺度校准`}
                                      onClick={() => openCalibrateModal(row)}
                                      className="h-7 max-sm:min-h-[40px] px-2 text-[11px]"
                                    >
                                      <Scale className="h-3 w-3" />
                                      尺度校准（{Math.min(3, row.overriddenCount ?? 0)} 判例）
                                    </Button>
                                  ) : (
                                    <span className="text-[11px] text-[var(--ink-muted)]">先人工改判 1 份</span>
                                  )}
                                </div>
                              </td>
                            </tr>
                            {optionDistribution.length > 0 && (
                              <tr className="bg-[var(--bg-subtle)]/35">
                                <td colSpan={7} className="px-5 py-2.5">
                                  <div className="space-y-1.5">
                                    <p className="text-[11px] font-semibold text-[var(--ink-secondary)]">
                                      {rowHeading}全班选项选率分布
                                    </p>
                                    <OptionDistributionStrip
                                      entries={optionDistribution}
                                      correctOption={row.referenceAnswerLatex}
                                    />
                                  </div>
                                </td>
                              </tr>
                            )}
                            {partBreakdown.length > 0 && (
                              <tr className="bg-[var(--bg-subtle)]/40">
                                <td colSpan={7} className="px-5 py-2.5">
                                  <div className="space-y-1.5">
                                    <p className="text-[11px] font-semibold text-[var(--ink-secondary)]">
                                      {rowHeading}复合大题分小问失分拆解
                                    </p>
                                    <CompositePartBreakdownStrip parts={partBreakdown} />
                                  </div>
                                </td>
                              </tr>
                            )}
                            {sortedStepStats.length > 0 && (
                              <tr className="bg-[var(--bg-subtle)]/45">
                                <td colSpan={7} className="px-5 py-2.5">
                                  <div className="space-y-1.5">
                                    <p className="text-[11px] font-semibold text-[var(--ink-secondary)]">
                                      {rowHeading}高频失分采分点
                                    </p>
                                    <div className="grid grid-cols-1 gap-1.5 md:grid-cols-2">
                                      {sortedStepStats.map((st, idx) => (
                                        <div
                                          key={`${rowKey}-step-${idx}-${st.step}`}
                                          className="flex items-center justify-between gap-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5"
                                        >
                                          <div className="min-w-0 flex-1 text-[11px] text-[var(--ink-primary)]">
                                            <MathText text={st.step} />
                                          </div>
                                          <div className="flex shrink-0 items-center gap-2 font-mono-data text-[11px]">
                                            <span className="text-[var(--ink-secondary)]">
                                              均分 {formatScore(st.avgScore)}/{formatScore(st.maxScore)}
                                            </span>
                                            <div className="h-1.5 w-14 overflow-hidden rounded-[3px] bg-[var(--bg-subtle)]">
                                              <div
                                                className="h-full rounded-[3px] bg-[var(--verdict-wrong)]"
                                                style={{
                                                  width: `${Math.min(100, Math.max(0, Math.round(st.lossRate * 100)))}%`,
                                                }}
                                              />
                                            </div>
                                            <span className="w-16 text-right font-medium text-[var(--verdict-wrong)]">
                                              失分 {formatPercent(st.lossRate)}
                                            </span>
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                </td>
                              </tr>
                            )}
                            {expanded && row.samples && row.samples.length > 0 && (
                              <tr className="bg-[var(--bg-canvas)]/70">
                                <td colSpan={7} className="px-5 py-3">
                                  <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                                    {row.samples.map((sp) => {
                                      const vm =
                                        VERDICT_META[sp.verdict as keyof typeof VERDICT_META] ?? VERDICT_META.review;
                                      return (
                                        <div
                                          key={`${rowKey}-${sp.submissionId}`}
                                          className="flex flex-col gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-2.5"
                                        >
                                          <div className="flex items-center justify-between gap-2">
                                            <Link
                                              to={`/batches/${batch.id}/submissions/${sp.submissionId}`}
                                              className="font-medium text-[var(--ink-primary)] hover:text-[var(--brand)] hover:underline"
                                            >
                                              {sp.label}
                                            </Link>
                                            <Badge tone={vm.tone}>
                                              {vm.symbol} {formatScore(sp.score)}/{formatScore(sp.maxScore)}
                                            </Badge>
                                          </div>
                                          {sp.studentAnswerLatex && (
                                            <div className="text-[11px] text-[var(--ink-secondary)]">
                                              作答：<MathText text={sp.studentAnswerLatex} />
                                            </div>
                                          )}
                                          {sp.comment && (
                                            <p className="text-[11px] text-[var(--ink-muted)]">
                                              {sanitizeGradingDisplayText(sp.comment)}
                                            </p>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                  </tbody>
                </table>
                </div>
              )}
            </Card>
          </div>
        )}
        </ContentSoftSwap>
        </div>
      </div>

      {/* 批量上传前「文件 → 学生」严格核对弹窗 */}
      <ModalDialog
        open={confirmOpen}
        preventClose={uploading || uploadLock.locked}
        onOpenChange={(open) => {
          if (!open && (uploading || uploadLock.locked)) return;
          if (!open) {
            setPendingDrafts([]);
            setImportSummary(null);
          }
          setConfirmOpen(open);
        }}
        title={`确认上传并自动批改（${pendingDrafts.length} 份答卷）`}
        description={
          batch.classId
            ? '按学生目录聚合的多页答卷默认整组提交；同音近形或歧义只标候选，必须由老师手动确认，超限组会阻断提交且绝不截断。'
            : '确认答卷名称后将直接上传并自动启动整卷批改。'
        }
        widthClass="max-w-4xl"
        footer={
          <DialogActionBar>
            <Button
              variant="secondary"
              disabled={uploading || uploadLock.locked}
              onClick={() => {
                setPendingDrafts([]);
                setConfirmOpen(false);
              }}
            >
              取消
            </Button>
            <Button
              variant="brand"
              loading={uploading || uploadLock.locked}
              disabled={!assignmentReady || !pendingDrafts.length || hasUnresolvedRow}
              onClick={() => void executeUploads()}
            >
              确认上传并自动批改（{pendingDrafts.length} 份）
            </Button>
          </DialogActionBar>
        }
      >
        <div className="space-y-3">
          {importOverview && (
            <section
              data-slot="class-answer-import-summary"
              aria-label="班级答卷导入摘要"
              className="grid grid-cols-2 gap-x-5 gap-y-2.5 border-y border-[var(--border-default)] bg-[var(--bg-subtle)]/70 px-1 py-3 sm:grid-cols-5"
            >
              {[
                ['总输入页数', importOverview.inputFiles],
                ['已聚合份数', importOverview.groupCount],
                ['已匹配人数', importOverview.matchedCount],
                ['待确认归属', importOverview.needsConfirmationCount],
                ['超限 / 跳过文件', importOverview.blockedFileCount + importOverview.skippedFileCount],
              ].map(([label, value]) => (
                <div key={label} className="min-w-0">
                  <dt className="text-[11px] text-[var(--ink-muted)]">{label}</dt>
                  <dd className="mt-0.5 font-mono-data text-lg font-semibold tabular-nums text-[var(--ink-primary)]">
                    {value}
                  </dd>
                </div>
              ))}
            </section>
          )}

          {pendingDrafts.reduce((sum, d) => sum + d.entries.length, 0) > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] px-1 py-1.5 text-xs">
              <span className="text-[var(--ink-secondary)]">
                {pendingDrafts.length === 1
                  ? `已合并为 1 份多页整卷（共 ${pendingDrafts[0].entries.length} 个文件），将一次性交给 AI 整卷批改：`
                  : `当前拆分为 ${pendingDrafts.length} 份独立答卷（共 ${pendingDrafts.reduce((s, d) => s + d.entries.length, 0)} 个文件）：`}
              </span>
              <div className="flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-0.5">
                <button
                  type="button"
                  disabled={pendingDrafts.some((draft) => draft.frozen)}
                  onClick={mergeAllPendingIntoOne}
                  className={`rounded px-2.5 py-1 text-xs font-medium cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${
                    pendingDrafts.length === 1
                      ? 'bg-[var(--brand)] text-white'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  合并为 1 份整卷
                </button>
                <button
                  type="button"
                  disabled={pendingDrafts.some((draft) => draft.frozen)}
                  onClick={splitAllPendingPerFile}
                  className={`rounded px-2.5 py-1 text-xs font-medium cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${
                    pendingDrafts.length > 1
                      ? 'bg-[var(--brand)] text-white'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  逐文件拆分
                </button>
              </div>
            </div>
          )}

          {duplicatePendingStudentIds.size > 0 && (
            <div className="rounded-lg border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2 text-xs text-[var(--verdict-wrong)]">
              存在多个行绑定了同一位学生，请改选或将其合并为同一份多页答卷。
            </div>
          )}

          {pendingDrafts.length === 1 &&
            (singleMergedFiles.length > 1 ||
              (singleMergedFiles.length === 1 && isScannableRasterImage(singleMergedFiles[0]))) && (
            <div className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-3">
              <div className="flex items-center justify-between text-xs text-[var(--ink-secondary)]">
                <span>
                  {singleMergedFiles.length > 1
                    ? '页面预览与顺序（可点击左右箭头调整页序，或一键扫描去阴影白底）'
                    : '拍照答卷预览（支持一键去阴影白底或四角切边拉平）'}
                </span>
                <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                  共 {singleMergedFiles.length} 个文件（PDF 页数批改后显示）
                </span>
              </div>
              <FileThumbStrip
                files={singleMergedFiles}
                disabled={Boolean(pendingDrafts[0].frozen)}
                onMove={(idx, delta) => moveDraftFile(pendingDrafts[0].localId, idx, delta)}
                onReorderFiles={(ordered) => reorderDraftFilesByRef(pendingDrafts[0].localId, ordered)}
                onReplaceFiles={(nextFiles) => replaceDraftFiles(pendingDrafts[0].localId, nextFiles)}
                onRemove={(idx) => removeDraftFile(pendingDrafts[0].localId, idx)}
                onDetachPage={(idx) => detachDraftFile(pendingDrafts[0].localId, idx)}
              />
            </div>
          )}

          <div className="rounded-lg border border-[var(--border-default)]">
            <div
              className={`hidden border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-[11px] text-[var(--ink-secondary)] sm:grid sm:gap-3 ${
                batch.classId
                  ? 'sm:grid-cols-[minmax(0,1.35fr)_minmax(120px,0.9fr)_minmax(150px,1fr)_minmax(220px,1.4fr)_auto]'
                  : 'sm:grid-cols-[minmax(0,1.5fr)_minmax(140px,1fr)_minmax(240px,1.6fr)_auto]'
              }`}
            >
              <span>文件</span>
              <span>答卷显示名</span>
              {batch.classId && <span>绑定学生</span>}
              <span>状态 / 确认</span>
              <span />
            </div>
            <div className="divide-y divide-[var(--border-default)]">
              {pendingDrafts.map((row) => {
                const isDup = Boolean(
                  row.studentId &&
                    (duplicatePendingStudentIds.has(row.studentId) ||
                      isExistingStudentConflict(row.studentId, row.localId)),
                );
                return (
                  <div
                    key={row.localId}
                    className={`grid gap-3 px-3 py-3 text-xs sm:items-start ${
                      batch.classId
                        ? 'sm:grid-cols-[minmax(0,1.35fr)_minmax(120px,0.9fr)_minmax(150px,1fr)_minmax(220px,1.4fr)_auto]'
                        : 'sm:grid-cols-[minmax(0,1.5fr)_minmax(140px,1fr)_minmax(240px,1.6fr)_auto]'
                    } ${row.matchKind === 'confirm' ? 'bg-[var(--verdict-review-tint)]/45' : ''}`}
                  >
                    <div
                      className="min-w-0 font-mono-data text-[11px]"
                      title={row.entries.map((e) => e.file.name).join(', ')}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate">
                          {row.entries[0].file.name}
                        </span>
                        {row.entries.length > 1 && (
                          <span className="shrink-0 rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono-data text-[10px] text-[var(--ink-secondary)]">
                            {row.entries.length} 页
                          </span>
                        )}
                      </div>
                      {row.entries.length > 1 && (
                        <details className="mt-1.5 text-[11px]">
                          <summary className="cursor-pointer text-[var(--ink-secondary)]">展开页序 / 删页</summary>
                          <ol className="mt-1.5 space-y-1">
                            {row.entries.map((entry, pageIndex) => (
                              <li key={entry.sourceId} className="flex flex-wrap items-center gap-1">
                                <span className="w-4 shrink-0 text-right font-mono-data text-[10px] text-[var(--ink-muted)]">
                                  {pageIndex + 1}
                                </span>
                                <span className="min-w-0 flex-1 basis-16 truncate" title={entry.file.name}>
                                  {entry.file.name}
                                </span>
                                <span className="flex shrink-0 items-center gap-0.5">
                                  <button
                                    type="button"
                                    aria-label={`第 ${row.label} 卷第 ${pageIndex + 1} 页上移`}
                                    disabled={row.frozen || pageIndex === 0}
                                    className="rounded-[3px] px-0.5 py-0.5 text-[10px] text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40"
                                    onClick={() => moveDraftFile(row.localId, pageIndex, -1)}
                                  >
                                    上移
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={`第 ${row.label} 卷第 ${pageIndex + 1} 页下移`}
                                    disabled={row.frozen || pageIndex === row.entries.length - 1}
                                    className="rounded-[3px] px-0.5 py-0.5 text-[10px] text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40"
                                    onClick={() => moveDraftFile(row.localId, pageIndex, 1)}
                                  >
                                    下移
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={`删除第 ${row.label} 卷第 ${pageIndex + 1} 页`}
                                    disabled={row.frozen || row.entries.length <= 1}
                                    className="rounded-[3px] px-0.5 py-0.5 text-[10px] text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)] disabled:opacity-40"
                                    onClick={() => removeDraftFile(row.localId, pageIndex)}
                                  >
                                    删页
                                  </button>
                                </span>
                              </li>
                            ))}
                          </ol>
                        </details>
                      )}
                    </div>
                    <div className="min-w-0">
                      <span className="mb-1 block text-[10px] text-[var(--ink-muted)] sm:hidden">答卷显示名</span>
                      <Input
                        value={row.label}
                        disabled={row.frozen}
                        onChange={(e) =>
                          setPendingDrafts((prev) =>
                            prev.map((d) => (d.localId === row.localId ? { ...d, label: e.target.value } : d)),
                          )
                        }
                        className="h-7 w-full max-sm:h-9 sm:text-xs max-sm:text-[16px]"
                      />
                    </div>
                    {batch.classId && (
                      <div className="min-w-0">
                        <span className="mb-1 block text-[10px] text-[var(--ink-muted)] sm:hidden">绑定学生</span>
                        <Select
                          aria-label={`答卷 ${row.label} 绑定学生`}
                          value={row.studentId}
                          disabled={row.frozen}
                          onChange={(e) => {
                            const nextId = e.target.value;
                            const stu = (rosterQuery.data ?? []).find((s) => s.id === nextId);
                            setPendingDrafts((prev) =>
                              prev.map((d) =>
                                d.localId === row.localId
                                  ? {
                                      ...d,
                                      studentId: nextId,
                                      label: stu ? stu.username : d.label,
                                      confirmedUnbound: false,
                                      needsDecision: !nextId,
                                      matchNote: stu ? `已指定：${stu.username}` : '请选择学生或勾选不绑定',
                                      matchKind: stu ? 'unique' : 'none',
                                      matchCandidates: undefined,
                                    }
                                  : d,
                              ),
                            );
                          }}
                          className={`h-7 w-full text-xs max-sm:h-9 max-sm:text-[16px] ${
                            isDup
                              ? 'border-[var(--verdict-wrong)]'
                              : row.matchKind === 'confirm'
                                ? 'border-[var(--verdict-review)] bg-[var(--verdict-review-tint)]/40'
                                : ''
                          }`}
                        >
                          <option value="">— 选择班级学生 —</option>
                          {(rosterQuery.data ?? []).map((s) => {
                            const conflict = isExistingStudentConflict(s.id, row.localId);
                            const onlineConflict = conflict && onlineSubmittedStudentIds.has(s.id);
                            return (
                              <option key={s.id} value={s.id} disabled={conflict}>
                                {s.username}
                                {conflict ? (onlineConflict ? '（已交在线作业）' : '（已有答卷）') : ''}
                              </option>
                            );
                          })}
                        </Select>
                      </div>
                    )}
                    <div className="min-w-0 text-[11px]">
                      <span className="mb-1 block text-[10px] text-[var(--ink-muted)] sm:hidden">状态 / 确认</span>
                      {row.blockedReason ? (
                        <div className="mb-1.5 border-l-2 border-[var(--verdict-wrong)] bg-[var(--verdict-wrong-tint)]/60 px-2 py-1 leading-relaxed text-[var(--verdict-wrong)]">
                          <AlertCircle className="mr-1 inline h-3 w-3" />
                          {row.blockedReason}
                        </div>
                      ) : null}
                      {isDup ? (
                        <span className="text-[var(--verdict-wrong)]">
                          {onlineSubmittedStudentIds.has(row.studentId)
                            ? '该学生已交在线作业'
                            : '该学生重复或已有答卷'}
                        </span>
                      ) : row.frozen ? (
                        <span className="text-[var(--brand)]">{row.matchNote}</span>
                      ) : batch.classId && !row.studentId ? (
                        <div className="space-y-1.5">
                          {row.matchKind === 'confirm' && (
                            <p className="font-semibold text-[var(--verdict-review)]">
                              歧义高亮 · 待老师手动确认
                            </p>
                          )}
                          <p className="text-[var(--verdict-review)]">{row.matchNote}</p>
                          <label className="inline-flex items-center gap-2 text-[var(--ink-primary)] cursor-pointer select-none">
                            <Checkbox
                              checked={row.confirmedUnbound}
                              onCheckedChange={(v) =>
                                setPendingDrafts((prev) =>
                                  prev.map((d) =>
                                    d.localId === row.localId
                                      ? { ...d, confirmedUnbound: Boolean(v) }
                                      : d,
                                  ),
                                )
                              }
                            />
                            <span>确认不绑定学生账号</span>
                          </label>
                        </div>
                      ) : (
                        <span className="text-[var(--verdict-correct)]">
                          <CheckCircle2 className="mr-1 inline h-3 w-3" />
                          {row.matchNote}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center justify-end gap-1">
                      {!row.frozen && pendingDrafts.length > 1 && (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label="并入其他答卷"
                              className="h-7 whitespace-nowrap px-2 text-[11px]"
                            >
                              <Merge className="h-3.5 w-3.5" />
                              并入
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="min-w-[220px]">
                            <DropdownMenuLabel>将此行页面并入哪份答卷？</DropdownMenuLabel>
                            <DropdownMenuSeparator />
                            {pendingDrafts
                              .filter((other) => other.localId !== row.localId)
                              .map((other) => (
                                <DropdownMenuItem
                                  key={other.localId}
                                  disabled={Boolean(other.blockedReason || other.frozen)}
                                  onSelect={() => mergeDraftInto(row.localId, other.localId)}
                                >
                                  <span className="min-w-0 flex-1 truncate">{other.label}</span>
                                  <span className="shrink-0 font-mono-data text-[10px] text-[var(--ink-muted)]">
                                    {other.entries.length} 个文件
                                  </span>
                                </DropdownMenuItem>
                              ))}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                      {!row.frozen && <IconButton
                        aria-label="移除"
                        tooltip="移除该待上传行"
                        tone="danger"
                        onClick={() =>
                          setPendingDrafts((prev) => prev.filter((d) => d.localId !== row.localId))
                        }
                      >
                        <X className="h-3.5 w-3.5" />
                      </IconButton>}
                      {row.frozen && (
                        <span className="whitespace-nowrap text-[11px] text-[var(--ink-muted)]">
                          已锁定重试
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </ModalDialog>

      {/* 批改策略轻量编辑弹窗 */}
      <ModalDialog
        open={strategyOpen}
        preventClose={updateStrategyMutation.isPending || strategyLock.locked}
        onOpenChange={(open) => {
          if (!open && (updateStrategyMutation.isPending || strategyLock.locked)) return;
          setStrategyOpen(open);
          if (!open) {
            strategyBatchIdRef.current = null;
            setStrategyBatchId(null);
            setStrategyFormError(undefined);
          }
        }}
        title="调整本批批改策略"
        description="修改本批次的批改口径模板、高清原卷识别与附加阅卷口径；保存后对后续新卷、整卷重批与单题重批生效。"
        widthClass="max-w-xl"
        footer={
          <DialogActionBar error={strategyFormError}>
            <Button
              variant="secondary"
              disabled={updateStrategyMutation.isPending || strategyLock.locked}
              onClick={() => {
                strategyBatchIdRef.current = null;
                setStrategyOpen(false);
                setStrategyBatchId(null);
                setStrategyFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="batch-strategy-form"
              variant="primary"
              disabled={!strategyBatchId}
              loading={updateStrategyMutation.isPending || strategyLock.locked}
            >
              保存批改策略
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="batch-strategy-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!strategyBatchId || strategyLock.lockedRef.current) return;
            setStrategyFormError(undefined);
            const solveChanged = strategySolveBeforeGrade !== Boolean(batch.solveBeforeGrade);
            const recheckChanged = strategyRecheckMode !== (batch.recheckMode ?? 'off');
            strategyLock.trigger(() => {
              updateStrategyMutation.mutate({
                targetBatchId: strategyBatchId,
                promptTemplateId: strategyTemplateId || null,
                highRes: strategyHighRes,
                ...(solveChanged ? { solveBeforeGrade: strategySolveBeforeGrade } : {}),
                ...(recheckChanged ? { recheckMode: strategyRecheckMode } : {}),
                instructions: strategyInstructions.trim(),
              });
            });
          }}
          className="space-y-4"
        >
          <Field label="批改口径模板">
            <Select
              aria-label="批改口径模板"
              value={strategyTemplateId}
              options={gradePromptOptions}
              onValueChange={setStrategyTemplateId}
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

          <label className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox
              aria-labelledby="strategy-high-res-label"
              checked={strategyHighRes}
              onCheckedChange={(v) => setStrategyHighRes(Boolean(v))}
              className="mt-0.5"
            />
            <span>
              <span id="strategy-high-res-label" className="font-medium">高清原卷识别</span>
              <span className="block text-[11px] text-[var(--ink-muted)]">
                看清连笔笔迹、几何辅助线与小字角标
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox
              aria-labelledby="strategy-solve-label"
              checked={strategySolveBeforeGrade}
              onCheckedChange={(v) => setStrategySolveBeforeGrade(Boolean(v))}
              className="mt-0.5"
            />
            <span>
              <span id="strategy-solve-label" className="font-medium">先独立求解，再统一评分</span>
              <span className="block text-[11px] text-[var(--ink-muted)]">
                无参考答案时，首卷忽略学生笔迹生成共享标准与采分点，同批答卷复用同一评分尺度
              </span>
              {(Boolean(batch.paper) ||
                Boolean(batch.referenceText.trim()) ||
                batch.referenceFiles.length > 0) && (
                <span className="mt-0.5 block text-[11px] text-[var(--verdict-review)]">
                  当前批次已关联正式试卷或附带参考答案，本开关仅在无卷无参考答案时自动触发
                </span>
              )}
            </span>
          </label>

          <label className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox
              aria-labelledby="strategy-recheck-label"
              checked={strategyRecheckMode === 'smart'}
              onCheckedChange={(v) => setStrategyRecheckMode(v ? 'smart' : 'off')}
              className="mt-0.5"
            />
            <span>
              <span id="strategy-recheck-label" className="font-medium">高分题与存疑题自动复核</span>
              <span className="block text-[11px] text-[var(--ink-muted)]">
                独立复核解答题、≥6 分题与存疑题；有分歧时提示教师一键裁定
              </span>
            </span>
          </label>

          <Field
            label="批次附加阅卷口径（可选）"
            hint="将作为【本次补充要求】追加在所选模板正文之后，例如对特定题号的特殊给分说明。"
          >
            <Textarea
              rows={3}
              value={strategyInstructions}
              onChange={(e) => setStrategyInstructions(e.target.value)}
              placeholder="例如：第 19 题过程缺失但结果正确最多给一半分数"
              className="sm:text-xs max-sm:text-[16px]"
            />
          </Field>
        </form>
      </ModalDialog>

      {/* 沉淀进题库（高保真结构化提取入库 / 快速存为待入库草稿卷） */}
      <PromotePaperModal
        open={promoteModalOpen}
        onOpenChange={setPromoteModalOpen}
        batchId={batch.id}
        batchTitle={batch.title}
        hasDraftStandard={Boolean(
          batch.draftStandard?.status === 'ready' && batch.draftStandard.questions.length > 0,
        )}
        onPromoted={(res) => {
          if (res.mode === 'extract') {
            push(`已启动「${res.paper.title}」高保真结构化提取，完成后将自动回绑升级全批错题`, 'success', {
              action: {
                label: '查看提取进度',
                onClick: () => navigate(`/papers/${res.paper.id}`),
              },
            });
          } else {
            push(`已存为待入库草稿卷（共 ${res.questionCount} 题）并回绑 ${res.matched} 条题次结果`, 'success', {
              action: {
                label: '去校对转正',
                onClick: () => navigate(`/papers/${res.paper.id}`),
              },
            });
          }
        }}
      />

      {/* 事后一键回绑结构化试卷 */}
      <ModalDialog
        open={linkPaperOpen}
        preventClose={linkPaperMutation.isPending || linkPaperLock.locked}
        onOpenChange={(open) => {
          if (!open && (linkPaperMutation.isPending || linkPaperLock.locked)) return;
          setLinkPaperOpen(open);
          if (!open) {
            setLinkPaperFieldError(undefined);
            setLinkPaperFormError(undefined);
          }
        }}
        title="关联 / 回绑结构化试卷"
        description="选择一份已完成 LaTeX 提取的试卷，系统将按题号自动为本批次所有答卷结果与错题绑定高保真原题和矢量配图。"
        footer={
          <DialogActionBar error={linkPaperFormError}>
            <Button
              variant="secondary"
              disabled={linkPaperMutation.isPending || linkPaperLock.locked}
              onClick={() => {
                setLinkPaperOpen(false);
                setLinkPaperFieldError(undefined);
                setLinkPaperFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="batch-link-paper-form"
              variant="primary"
              disabled={papersQuery.isLoading || linkablePapers.length === 0}
              loading={linkPaperMutation.isPending || linkPaperLock.locked}
            >
              一键按题号回绑
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="batch-link-paper-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (linkPaperLock.lockedRef.current) return;
            if (!linkPaperId) {
              setLinkPaperFieldError('请选择要绑定的结构化试卷');
              setLinkPaperFormError(undefined);
              window.setTimeout(() => document.getElementById('batch-link-paper-select')?.focus(), 0);
              return;
            }
            setLinkPaperFieldError(undefined);
            setLinkPaperFormError(undefined);
            linkPaperLock.trigger(() => linkPaperMutation.mutate());
          }}
          className="space-y-4"
        >
          {papersQuery.isLoading ? (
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
            <Field id="batch-link-paper-select" label="选择要绑定的结构化试卷" required error={linkPaperFieldError}>
              <Select
                aria-label="选择要绑定的结构化试卷"
                value={linkPaperId}
                onChange={(e) => {
                  setLinkPaperId(e.target.value);
                  if (linkPaperFieldError) setLinkPaperFieldError(undefined);
                }}
              >
                <option value="">请选择要绑定的试卷…</option>
                {linkablePapers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                    {p.subject ? ` · ${p.subject}` : ''}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {meQuery.data?.role === 'admin' && batch.ownerId !== meQuery.data.id && (
            <p className="text-[11px] text-[var(--ink-muted)]">仅显示与该批次归属同一教师的试卷。</p>
          )}
        </form>
      </ModalDialog>

      {/* PR #3C：批次共享草稿标准编辑弹窗 */}
      <ModalDialog
        open={draftEditorOpen}
        preventClose={saveDraftStandardMutation.isPending || draftSaveLock.locked}
        onOpenChange={(open) => {
          if (!open && (saveDraftStandardMutation.isPending || draftSaveLock.locked)) return;
          setDraftEditorOpen(open);
          if (!open) {
            setDraftEditorBaseUpdatedAt(null);
            setDraftFieldErrors({});
            setDraftEditorFormError(undefined);
          }
        }}
        title="查看与编辑批次共享草稿标准"
        description="修改后的标准答案、满分与采分点将立即用于本批后续批改与单题重批，也可随时一键固化为正式试卷。"
        widthClass="max-w-3xl"
        footer={
          <DialogActionBar error={draftEditorFormError}>
            <Button
              variant="secondary"
              disabled={saveDraftStandardMutation.isPending || draftSaveLock.locked}
              onClick={() => {
                setDraftEditorOpen(false);
                setDraftEditorBaseUpdatedAt(null);
                setDraftFieldErrors({});
                setDraftEditorFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="batch-draft-standard-form"
              variant="primary"
              loading={saveDraftStandardMutation.isPending || draftSaveLock.locked}
            >
              保存草稿标准
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="batch-draft-standard-form"
          onSubmit={(e) => {
            e.preventDefault();
            handleSaveDraftStandard();
          }}
          className="space-y-3"
        >
          {draftQuestions.map((q, qIdx) => {
            const noKey = `${q.localKey}:no`;
            const maxKey = `${q.localKey}:maxScore`;
            const noErr = draftFieldErrors[noKey];
            const maxErr = draftFieldErrors[maxKey];
            const rubricRowErrors = q.rubric
              .map((_, rIdx) => [
                draftFieldErrors[`${q.localKey}:rubric:${rIdx}:step`],
                draftFieldErrors[`${q.localKey}:rubric:${rIdx}:points`],
              ])
              .flat()
              .filter((m): m is string => Boolean(m));
            return (
              <div
                key={q.localKey}
                className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)]/60 p-3 space-y-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    id={`draft-q-${q.localKey}-no`}
                    aria-label={`草稿题 ${qIdx + 1} 题号`}
                    aria-invalid={Boolean(noErr) || undefined}
                    value={q.no}
                    onChange={(e) => {
                      setDraftQuestions((prev) =>
                        prev.map((item, i) => (i === qIdx ? { ...item, no: e.target.value } : item)),
                      );
                      clearDraftFieldError(noKey);
                    }}
                    placeholder="题号"
                    className="h-7 max-sm:h-9 w-24 font-mono-data sm:text-xs max-sm:text-[16px]"
                  />
                  <div className="w-28">
                    <Select
                      aria-label={`草稿题 ${qIdx + 1} 题型`}
                      size="sm"
                      value={q.kind}
                      onChange={(e) =>
                        setDraftQuestions((prev) =>
                          prev.map((item, i) =>
                            i === qIdx ? { ...item, kind: e.target.value as PaperQuestion['kind'] } : item,
                          ),
                        )
                      }
                    >
                      {(Object.entries(QUESTION_KIND_LABEL) as Array<[PaperQuestion['kind'], string]>).map(
                        ([k, lbl]) => (
                          <option key={k} value={k}>
                            {lbl}
                          </option>
                        ),
                      )}
                    </Select>
                  </div>
                  <div className="flex items-center gap-1">
                    <Input
                      id={`draft-q-${q.localKey}-maxScore`}
                      aria-label={`草稿题 ${qIdx + 1} 满分`}
                      aria-invalid={Boolean(maxErr) || undefined}
                      type="number"
                      min="0"
                      step="0.5"
                      value={q.maxScoreText}
                      onChange={(e) => {
                        setDraftQuestions((prev) =>
                          prev.map((item, i) =>
                            i === qIdx ? { ...item, maxScoreText: e.target.value } : item,
                          ),
                        );
                        clearDraftFieldError(maxKey);
                      }}
                      className="h-7 max-sm:h-9 w-20 text-right font-mono-data sm:text-xs max-sm:text-[16px]"
                    />
                    <span className="text-[11px] text-[var(--ink-muted)]">分</span>
                  </div>
                  <div className="ml-auto flex items-center gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-[11px]"
                      onClick={() =>
                        setDraftQuestions((prev) =>
                          prev.map((item, i) => {
                            if (i !== qIdx) return item;
                            const used = new Set(item.rubric.map((rr) => rr.id));
                            let seq = item.rubric.length + 1;
                            let nextId = `r-${seq}`;
                            while (used.has(nextId)) {
                              seq += 1;
                              nextId = `r-${seq}`;
                            }
                            return {
                              ...item,
                              rubric: [
                                ...item.rubric,
                                {
                                  id: nextId,
                                  step: '',
                                  pointsText: '2',
                                  rule: '',
                                },
                              ],
                            };
                          }),
                        )
                      }
                    >
                      <Plus className="h-3 w-3" />
                      采分点
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`删除草稿题 ${qIdx + 1}`}
                      disabled={draftQuestions.length <= 1}
                      onClick={() =>
                        setDraftQuestions((prev) => prev.filter((_, i) => i !== qIdx))
                      }
                      className="h-7 px-1.5 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
                {(noErr || maxErr) && (
                  <div className="space-y-0.5">
                    {noErr && (
                      <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
                        {noErr}
                      </p>
                    )}
                    {maxErr && (
                      <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
                        {maxErr}
                      </p>
                    )}
                  </div>
                )}
                <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                  <Textarea
                    aria-label={`草稿题 ${qIdx + 1} 题干`}
                    rows={2}
                    value={q.stemLatex}
                    onChange={(e) =>
                      setDraftQuestions((prev) =>
                        prev.map((item, i) =>
                          i === qIdx ? { ...item, stemLatex: e.target.value } : item,
                        ),
                      )
                    }
                    placeholder="题干 LaTeX（可选）"
                    className="bg-white sm:text-xs max-sm:text-[16px]"
                  />
                  <Textarea
                    aria-label={`草稿题 ${qIdx + 1} 标准答案`}
                    rows={2}
                    value={q.answerLatex}
                    onChange={(e) =>
                      setDraftQuestions((prev) =>
                        prev.map((item, i) =>
                          i === qIdx ? { ...item, answerLatex: e.target.value } : item,
                        ),
                      )
                    }
                    placeholder="标准答案 LaTeX"
                    className="bg-white sm:text-xs max-sm:text-[16px]"
                  />
                </div>
                <Textarea
                  aria-label={`草稿题 ${qIdx + 1} 解析`}
                  rows={2}
                  value={q.analysisLatex}
                  onChange={(e) =>
                    setDraftQuestions((prev) =>
                      prev.map((item, i) =>
                        i === qIdx ? { ...item, analysisLatex: e.target.value } : item,
                      ),
                    )
                  }
                  placeholder="标准解析（可选）"
                  className="bg-white text-xs"
                />
                {q.rubric.length > 0 && (
                  <div className="space-y-1.5 border-t border-[var(--border-default)] pt-2">
                    {q.rubric.map((r, rIdx) => {
                      const stepKey = `${q.localKey}:rubric:${rIdx}:step`;
                      const ptsKey = `${q.localKey}:rubric:${rIdx}:points`;
                      return (
                        <div key={`${q.localKey}-r-${rIdx}`} className="flex items-center gap-1.5">
                          <Input
                            id={`draft-q-${q.localKey}-r-${rIdx}-step`}
                            aria-label={`草稿题 ${qIdx + 1} 采分点 ${rIdx + 1} 描述`}
                            aria-invalid={Boolean(draftFieldErrors[stepKey]) || undefined}
                            value={r.step}
                            onChange={(e) => {
                              setDraftQuestions((prev) =>
                                prev.map((item, i) =>
                                  i === qIdx
                                    ? {
                                        ...item,
                                        rubric: item.rubric.map((rr, j) =>
                                          j === rIdx ? { ...rr, step: e.target.value } : rr,
                                        ),
                                      }
                                    : item,
                                ),
                              );
                              clearDraftFieldError(stepKey);
                            }}
                            placeholder="采分点步骤"
                            className="h-7 max-sm:h-9 flex-1 bg-white sm:text-xs max-sm:text-[16px]"
                          />
                          <Input
                            id={`draft-q-${q.localKey}-r-${rIdx}-points`}
                            aria-label={`草稿题 ${qIdx + 1} 采分点 ${rIdx + 1} 分值`}
                            aria-invalid={Boolean(draftFieldErrors[ptsKey]) || undefined}
                            type="number"
                            min="0"
                            step="0.5"
                            value={r.pointsText}
                            onChange={(e) => {
                              setDraftQuestions((prev) =>
                                prev.map((item, i) =>
                                  i === qIdx
                                    ? {
                                        ...item,
                                        rubric: item.rubric.map((rr, j) =>
                                          j === rIdx ? { ...rr, pointsText: e.target.value } : rr,
                                        ),
                                      }
                                    : item,
                                ),
                              );
                              clearDraftFieldError(ptsKey);
                            }}
                            className="h-7 max-sm:h-9 w-16 bg-white text-right font-mono-data sm:text-xs max-sm:text-[16px]"
                          />
                          <button
                            type="button"
                            aria-label={`删除草稿题 ${qIdx + 1} 采分点 ${rIdx + 1}`}
                            onClick={() =>
                              setDraftQuestions((prev) =>
                                prev.map((item, i) =>
                                  i === qIdx
                                    ? { ...item, rubric: item.rubric.filter((_, j) => j !== rIdx) }
                                    : item,
                                ),
                              )
                            }
                            className="rounded p-1 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      );
                    })}
                    {rubricRowErrors.map((msg, errIdx) => (
                      <p key={errIdx} role="alert" className="text-xs text-[var(--verdict-wrong)]">
                        {msg}
                      </p>
                    ))}
                    {(() => {
                      const maxVal = Number(q.maxScoreText.trim());
                      const activePoints = q.rubric
                        .filter((r) => r.step.trim() || r.rule.trim() || r.pointsText.trim() !== '')
                        .map((r) => Number(r.pointsText.trim()));
                      if (
                        !Number.isFinite(maxVal) ||
                        activePoints.length === 0 ||
                        activePoints.some((v) => !Number.isFinite(v))
                      ) {
                        return null;
                      }
                      const sum = Math.round(activePoints.reduce((acc, v) => acc + v, 0) * 100) / 100;
                      if (Math.abs(sum - maxVal) <= 0.01) return null;
                      return (
                        <p className="text-[11px] text-[var(--verdict-review)]">
                          提醒：当前采分点分值合计 {formatScore(sum)} 分，与本题满分 {formatScore(maxVal)} 分不一致
                        </p>
                      );
                    })()}
                  </div>
                )}
              </div>
            );
          })}
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              setDraftQuestions((prev) => [
                ...prev,
                {
                  localKey: `dq-new-${Date.now()}-${prev.length}`,
                  no: String(prev.length + 1),
                  kind: 'written',
                  maxScoreText: '5',
                  stemLatex: '',
                  answerLatex: '',
                  analysisLatex: '',
                  rubric: [],
                },
              ])
            }
          >
            <Plus className="h-3.5 w-3.5" />
            添加一道题
          </Button>
        </form>
      </ModalDialog>

      {/* PR #3C：同题教师少样本尺度校准弹窗 */}
      <ModalDialog
        open={Boolean(calibrateTarget)}
        preventClose={calibrateMutation.isPending || calibrateLock.locked}
        onOpenChange={(open) => {
          if (!open && (calibrateMutation.isPending || calibrateLock.locked)) return;
          if (!open) {
            setCalibrateTarget(null);
            setCalibrateFieldError(undefined);
            setCalibrateFormError(undefined);
          }
        }}
        title={`${formatQuestionHeading(calibrateTarget?.questionNo)} · 教师判例尺度校准`}
        description="选择 1–3 份你已人工确认的判例作为松紧标尺，AI 将严格对齐你的扣分口径重新批改本批其余同题答卷。"
        footer={
          <DialogActionBar error={calibrateFormError}>
            <Button
              variant="secondary"
              disabled={calibrateMutation.isPending || calibrateLock.locked}
              onClick={() => {
                setCalibrateTarget(null);
                setCalibrateFieldError(undefined);
                setCalibrateFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="batch-calibrate-form"
              variant="brand"
              loading={calibrateMutation.isPending || calibrateLock.locked}
            >
              启动全班本题校准
            </Button>
          </DialogActionBar>
        }
      >
        {calibrateTarget && (
          <form
            id="batch-calibrate-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!batch || !calibrateTarget || calibrateLock.lockedRef.current) return;
              if (calibrateExampleIds.length === 0) {
                setCalibrateFieldError('请至少选择 1 份教师判例作为校准标尺');
                setCalibrateFormError(undefined);
                window.setTimeout(
                  () => document.getElementById('batch-calibrate-first-example')?.focus(),
                  0,
                );
                return;
              }
              setCalibrateFieldError(undefined);
              setCalibrateFormError(undefined);
              calibrateLock.trigger(() => {
                calibrateMutation.mutate({
                  targetBatchId: batch.id,
                  questionNo: calibrateTarget.questionNo,
                  exampleResultIds: calibrateExampleIds.slice(0, 3),
                  instructions: calibrateInstructions.trim() || undefined,
                  includeAlreadyOverridden: calibrateIncludeOverridden,
                });
              });
            }}
            className="space-y-3.5"
          >
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-[var(--ink-primary)]">
                选择作为标尺的教师判例（已选 {calibrateExampleIds.length} / 3）
              </p>
              <div className="space-y-1.5">
                {(calibrateTarget.samples ?? [])
                  .filter(
                    (sp) =>
                      Boolean(sp.resultId) &&
                      sp.teacherOverridden &&
                      sp.status === 'ok' &&
                      sp.score !== null,
                  )
                  .map((sp, spIdx) => {
                    const rid = sp.resultId!;
                    const checked = calibrateExampleIds.includes(rid);
                    const disabled = !checked && calibrateExampleIds.length >= 3;
                    return (
                      <label
                        key={rid}
                        className="flex items-start gap-2.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 p-2.5 text-xs cursor-pointer select-none"
                      >
                        <Checkbox
                          id={spIdx === 0 ? 'batch-calibrate-first-example' : undefined}
                          aria-label={`选用判例 ${sp.label}`}
                          aria-invalid={Boolean(calibrateFieldError) || undefined}
                          checked={checked}
                          disabled={disabled}
                          onCheckedChange={(v) => {
                            if (calibrateFieldError) setCalibrateFieldError(undefined);
                            setCalibrateExampleIds((prev) =>
                              v
                                ? prev.length < 3
                                  ? [...prev, rid]
                                  : prev
                                : prev.filter((id) => id !== rid),
                            );
                          }}
                          className="mt-0.5"
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-[var(--ink-primary)]">{sp.label}</span>
                            <span className="font-mono-data font-semibold text-[var(--brand)]">
                              {formatScore(sp.score)} / {formatScore(sp.maxScore)} 分
                            </span>
                          </div>
                          {sp.comment && (
                            <p className="line-clamp-2 text-[11px] text-[var(--ink-secondary)]">
                              {sp.comment}
                            </p>
                          )}
                        </div>
                      </label>
                    );
                  })}
              </div>
              {calibrateFieldError && (
                <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
                  {calibrateFieldError}
                </p>
              )}
            </div>

            {(() => {
              const targetNorm = normalizeQuestionNo(calibrateTarget.questionNo);
              const matchedRows = (statsQuery.data ?? []).filter(
                (r) => normalizeQuestionNo(r.questionNo) === targetNorm,
              );
              const sourceRows = matchedRows.length > 0 ? matchedRows : [calibrateTarget];
              const nonOverridden = sourceRows.reduce((acc, r) => acc + (r.calibratableCount ?? 0), 0);
              const overriddenTargets = sourceRows.reduce(
                (acc, r) => acc + (r.overriddenTargetCount ?? r.overriddenCount ?? 0),
                0,
              );
              const otherOverridden = Math.max(0, overriddenTargets - calibrateExampleIds.length);
              const totalTargets = calibrateIncludeOverridden
                ? nonOverridden + otherOverridden
                : nonOverridden;
              return (
                <p className="text-[11px] text-[var(--ink-muted)]">
                  当前预计重批其余答卷：约 <strong className="text-[var(--ink-primary)]">{totalTargets}</strong> 份
                  {calibrateIncludeOverridden && otherOverridden > 0
                    ? `（含 ${otherOverridden} 份其他已人工改判成绩将被重批覆盖；所选 ${calibrateExampleIds.length} 条判例本身不会被覆盖）`
                    : calibrateIncludeOverridden
                      ? `（所选 ${calibrateExampleIds.length} 条判例本身不会被覆盖）`
                      : '（已选判例及其他人工改判答卷不会被覆盖）'}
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
              <span>同时重批除所选判例外的其他已人工改判答卷</span>
            </label>

            <Field label="补充校准说明（可选）">
              <Textarea
                rows={2}
                value={calibrateInstructions}
                onChange={(e) => setCalibrateInstructions(e.target.value)}
                placeholder="例如：只扣漏写定义域 1 分，其余步骤等价给满分"
                className="sm:text-xs max-sm:text-[16px]"
              />
            </Field>
          </form>
        )}
      </ModalDialog>

      {/* 删除答卷确认（Radix AlertDialog，默认焦点在取消） */}
      <ConfirmDialog
        open={Boolean(deleteSubTarget)}
        onOpenChange={(v) => {
          if (!v && (deleteSubMutation.isPending || deleteSubLock.locked)) return;
          if (!v) {
            setDeleteSubTarget(null);
            setDeleteSubError(undefined);
          }
        }}
        title={`确认删除答卷「${deleteSubTarget?.label ?? ''}」？`}
        description="删除后该答卷的原卷文件与批改记录将被永久清除。"
        confirmLabel="确认删除"
        loading={deleteSubMutation.isPending || deleteSubLock.locked}
        error={deleteSubError}
        onConfirm={() => {
          if (!deleteSubTarget) return;
          setDeleteSubError(undefined);
          deleteSubLock.trigger(() => deleteSubMutation.mutate(deleteSubTarget.id));
        }}
      />

      {/* 删除整个批次确认 */}
      <ConfirmDialog
        open={deleteBatchOpen}
        onOpenChange={(v) => {
          if (!v && (deleteBatchMutation.isPending || deleteBatchLock.locked)) return;
          setDeleteBatchOpen(v);
          if (!v) setDeleteBatchError(undefined);
        }}
        title={`确认删除整个阅卷任务「${batch.title}」？`}
        description="将一并删除任务下的全部答卷文件与批改结果，无法恢复。"
        confirmLabel="确认永久删除"
        loading={deleteBatchMutation.isPending || deleteBatchLock.locked}
        error={deleteBatchError}
        onConfirm={() => {
          setDeleteBatchError(undefined);
          deleteBatchLock.trigger(() => deleteBatchMutation.mutate());
        }}
      />
      {/* 课堂讲评模式抽屉 */}
      <QuestionLectureDrawer
        open={lectureOpen}
        onOpenChange={setLectureOpen}
        batchId={batch.id}
        batchTitle={batch.title}
        remediation={remediation}
        initialQuestionKey={lectureInitialKey}
      />
      {remediation.open && (
        <BatchRemediationModal
          key={batch.id}
          batch={batch}
          remediation={remediation}
          className={assignmentDetail?.className}
        />
      )}
    </div>
  );
}
