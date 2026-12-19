import { RuleChoice } from '@/features/settings/RuleChoice';
import { newRequestId } from '@/lib/requestId';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BatchFeedSummary } from '@/lib/api';
import {
  ArrowRight,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Paperclip,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import {
  assignmentsApi,
  type AssignmentDetailView,
  type AssignmentSummaryView,
  type CreateAssignmentInput,
} from '@/lib/assignmentsApi';
import {
  buildPromptSelectOptions,
  filterTemplatesForOwner,
  resolveEffectiveDefaultPromptId,
} from '@/lib/prompts';
import { formatDateTime } from '@/lib/format';
import {
  extractClipboardImageFiles,
  fileToBase64,
  isDocxFile,
  mergeReorderedItems,
  UPLOAD_LIMIT_HINT,
  validateIncomingFiles,
} from '@/lib/files';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { StaleSessionError } from '@/lib/sessionChanges';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import type { UploadProgressStage } from '@/components/UploadProgressBanner';
import { localDateTimeInputToIso } from '@/features/classes/AssignmentFormModal';
import { ListSyncError } from '@/components/ListSyncError';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import {
  Button,
  buttonVariants,
  DialogActionBar,
  EmptyState,
  Field,
  Input,
  ModalDialog,
  Select,
  Textarea,
} from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Checkbox, Skeleton, Switch } from '@/components/ui/controls';
import { IconButton } from '@/components/ui/icon-button';
import { cn } from '@/components/ui/utils';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { parseEnumParam, parseIdParam, parseSearchParam, patchSearchParams } from '@/lib/urlState';
import { useToast } from '@/app/providers';
import { BatchBulkBar, BatchDeleteDialog } from './BatchBulkBar';
import { useBatchManagement, type BatchManageRow } from './useBatchManagement';

type ModeFilter = 'all' | 'assignment' | 'upload' | 'free';
type StatusFilter = 'all' | 'running' | 'review' | 'done' | 'failed';
type CreateMode = 'upload' | 'assignment';

const MODE_FILTERS: readonly ModeFilter[] = ['all', 'assignment', 'upload', 'free'];
const STATUS_FILTERS: readonly StatusFilter[] = ['all', 'running', 'review', 'done', 'failed'];
const MAX_ASSIGNMENT_ATTACHMENTS = 20;

interface UnifiedAssessmentRow {
  batchId: string;
  title: string;
  classId: string | null;
  paperId: string | null;
  createdAt: string;
  batch: BatchFeedSummary | null;
  assignment: AssignmentSummaryView | null;
}

/** 兜底清洗历史异常空标题或纯标点标题（如孤立逗号 `,`），避免列表裸露残缺字符 */
export function formatAssessmentDisplayTitle(rawTitle: string | null | undefined, createdAt: string): string {
  const trimmed = (rawTitle ?? '').trim();
  const meaningful = trimmed.replace(/[\s,，.。、;:；：!！?？\-—_~·•]+/g, '');
  if (!meaningful) {
    return `未命名批改 · ${formatDateTime(createdAt)}`;
  }
  return trimmed;
}

interface RowAttentionMeta {
  needsAttention: boolean;
  tone: 'danger' | 'brand' | 'none';
  actionLabel: string | null;
  reviewTopics: number;
  reviewPapers: number;
  runningCount: number;
  failedCount: number;
  ungradedCount: number;
  returnableCount: number;
}

function resolveRowAttention(row: UnifiedAssessmentRow): RowAttentionMeta {
  const bc = row.batch?.counts;
  const ac = row.assignment?.counts;
  const runningCount = Math.max(bc?.running ?? 0, ac?.gradingCount ?? 0);
  const reviewTopics = bc?.needsReview ?? 0;
  const reviewPapers = ac?.needsReviewCount ?? 0;
  const failedCount = bc?.failed ?? 0;
  const ungradedCount = ac
    ? Math.max(0, ac.submittedCount - ac.gradedCount - ac.gradingCount)
    : 0;
  const returnableCount =
    ac && reviewTopics === 0 && reviewPapers === 0 && runningCount === 0
      ? Math.max(0, ac.gradedCount - ac.returnedCount)
      : 0;

  if (reviewTopics > 0) {
    return {
      needsAttention: true,
      tone: 'danger',
      actionLabel: `${reviewTopics} 题待裁定`,
      reviewTopics,
      reviewPapers,
      runningCount,
      failedCount,
      ungradedCount,
      returnableCount,
    };
  }
  if (reviewPapers > 0) {
    return {
      needsAttention: true,
      tone: 'danger',
      actionLabel: `${reviewPapers} 份待裁定`,
      reviewTopics,
      reviewPapers,
      runningCount,
      failedCount,
      ungradedCount,
      returnableCount,
    };
  }
  if (failedCount > 0) {
    return {
      needsAttention: true,
      tone: 'danger',
      actionLabel: `失败 ${failedCount}`,
      reviewTopics,
      reviewPapers,
      runningCount,
      failedCount,
      ungradedCount,
      returnableCount,
    };
  }
  if (runningCount > 0) {
    return {
      needsAttention: true,
      tone: 'brand',
      actionLabel: `批改中 ${runningCount}`,
      reviewTopics,
      reviewPapers,
      runningCount,
      failedCount,
      ungradedCount,
      returnableCount,
    };
  }
  if (ungradedCount > 0) {
    return {
      needsAttention: true,
      tone: 'brand',
      actionLabel: `${ungradedCount} 份待送批`,
      reviewTopics,
      reviewPapers,
      runningCount,
      failedCount,
      ungradedCount,
      returnableCount,
    };
  }
  if (returnableCount > 0) {
    return {
      needsAttention: true,
      tone: 'brand',
      actionLabel: '去发还',
      reviewTopics,
      reviewPapers,
      runningCount,
      failedCount,
      ungradedCount,
      returnableCount,
    };
  }
  return {
    needsAttention: false,
    tone: 'none',
    actionLabel: null,
    reviewTopics,
    reviewPapers,
    runningCount,
    failedCount,
    ungradedCount,
    returnableCount,
  };
}

export function BatchesPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { setupBannerDismissed, dismissSetupBanner } = useWorkbenchStore();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const focusedLink = useRef<HTMLAnchorElement | null>(null);
  const refFileInputRef = useRef<HTMLInputElement>(null);
  const asgnFileInputRef = useRef<HTMLInputElement>(null);

  const search = parseSearchParam(searchParams.get('q'));
  const filterClassId = parseIdParam(searchParams.get('classId')) ?? '';
  const modeFilter = parseEnumParam(searchParams.get('mode'), MODE_FILTERS, 'all');
  const statusFilter = parseEnumParam(searchParams.get('status'), STATUS_FILTERS, 'all');

  const setSearch = (val: string) => {
    patchSearchParams(setSearchParams, { q: val.trim() ? val : null });
  };
  const setFilterClassId = (next: string) => {
    patchSearchParams(setSearchParams, { classId: next || null });
  };
  const setModeFilter = (next: ModeFilter) => {
    patchSearchParams(setSearchParams, { mode: next === 'all' ? null : next });
  };
  const setStatusFilter = (next: StatusFilter) => {
    patchSearchParams(setSearchParams, { status: next === 'all' ? null : next });
  };

  // 新建弹窗双模式（方式 A：教师传卷批改 | 方式 B：发布班级在线作业）
  const [createOpen, setCreateOpen] = useState(false);
  const [createMode, setCreateMode] = useState<CreateMode>('upload');
  const [createAdvancedOpen, setCreateAdvancedOpen] = useState(false);

  // 方式 A：教师传卷表单状态
  const createBatchPendingRef = useRef(false);
  const quickUploadAbortRef = useRef<AbortController | null>(null);
  const createUploadAbortRef = useRef<AbortController | null>(null);
  const [quickUploadStage, setQuickUploadStage] = useState<UploadProgressStage | null>(null);
  const [createUploadStage, setCreateUploadStage] = useState<UploadProgressStage | null>(null);

  useEffect(() => () => {
    quickUploadAbortRef.current?.abort();
    quickUploadAbortRef.current = null;
    createUploadAbortRef.current?.abort();
    createUploadAbortRef.current = null;
  }, []);
  const createRequestId = useRef(newRequestId());
  const [createTitleError, setCreateTitleError] = useState<string>();
  const [createFormError, setCreateFormError] = useState<string>();
  const [title, setTitle] = useState('');
  const [classId, setClassId] = useState('');
  const [paperId, setPaperId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [promptTemplateOverride, setPromptTemplateOverride] = useState<string | null>(null);
  const [asgnPromptTemplateOverride, setAsgnPromptTemplateOverride] = useState<string | undefined>(undefined);
  const [highResOverride, setHighResOverride] = useState<boolean | null>(null);
  const [solveBeforeGradeOverride, setSolveBeforeGradeOverride] = useState<boolean | null>(null);
  const [recheckModeOverride, setRecheckModeOverride] = useState<'off' | 'smart' | null>(null);
  const [referenceText, setReferenceText] = useState('');
  const [instructions, setInstructions] = useState('');
  const [refFiles, setRefFiles] = useState<File[]>([]);

  // 方式 B：班级在线作业表单状态
  const asgnSubmitLock = useSubmitLock();
  const [asgnClassId, setAsgnClassId] = useState('');
  const [asgnTitle, setAsgnTitle] = useState('');
  const [asgnDescription, setAsgnDescription] = useState('');
  const [asgnDueAtLocal, setAsgnDueAtLocal] = useState('');
  const [asgnPaperId, setAsgnPaperId] = useState('');
  const [asgnAttachments, setAsgnAttachments] = useState<File[]>([]);
  const [asgnAllowResubmit, setAsgnAllowResubmit] = useState(true);
  const [asgnShowAnswers, setAsgnShowAnswers] = useState(false);
  const [asgnClassError, setAsgnClassError] = useState<string>();
  const [asgnTitleError, setAsgnTitleError] = useState<string>();
  const [asgnDueAtError, setAsgnDueAtError] = useState<string>();
  const [asgnAttachmentError, setAsgnAttachmentError] = useState<string>();
  const [asgnFormError, setAsgnFormError] = useState<string>();

  // 1 步快速整卷直批状态
  const [quickDragOver, setQuickDragOver] = useState(false);
  const quickDragDepthRef = useRef(0);
  const [quickFiles, setQuickFiles] = useState<File[]>([]);
  const [waitingForOrder, setWaitingForOrder] = useState(false);
  const [orderFailed, setOrderFailed] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickAdvancedOpen, setQuickAdvancedOpen] = useState(false);
  const [quickTitle, setQuickTitle] = useState('');
  const [quickProviderId, setQuickProviderId] = useState('');
  const [quickInstructions, setQuickInstructions] = useState('');
  const [quickPromptOverride, setQuickPromptOverride] = useState<string | null>(null);
  const [quickHighResOverride, setQuickHighResOverride] = useState<boolean | null>(null);
  const [quickSolveOverride, setQuickSolveOverride] = useState<boolean | null>(null);
  const [quickRecheckOverride, setQuickRecheckOverride] = useState<'off' | 'smart' | null>(null);
  const [quickFormError, setQuickFormError] = useState<string>();
  const quickUploadedFiles = useRef(new Map<string, File[]>());
  const [quickCreatedBatchId, setQuickCreatedBatchId] = useState<string | null>(null);
  const quickRequestIds = useRef({ batch: newRequestId(), submission: newRequestId() });
  const quickCreatePayload = useRef<Parameters<typeof api.createBatch>[0] | null>(null);
  const quickGradePendingRef = useRef(false);
  const quickCreatedStrategyRef = useRef<{
    promptTemplateId: string | null | undefined;
    highRes: boolean;
    solveBeforeGrade: boolean;
    recheckMode: 'off' | 'smart';
    instructions: string;
  } | null>(null);

  useEffect(() => {
    if (createOpen) createRequestId.current = newRequestId();
  }, [createOpen]);

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const me = meQuery.data;
  const viewer = { userId: me?.id, role: me?.role };
  const batchesQuery = useQuery({
    queryKey: ['batches', 'summary', viewer],
    queryFn: api.listBatchSummaries,
    enabled: Boolean(me),
    refetchInterval: (query) =>
      Array.isArray(query.state.data) && query.state.data.some((b) => b.counts.running > 0)
        ? 3000
        : false,
  });
  const assignmentsQuery = useQuery({
    queryKey: ['assignments', viewer],
    queryFn: () => assignmentsApi.listAssignments(),
    enabled: Boolean(me),
    refetchInterval: (query) =>
      Array.isArray(query.state.data) && query.state.data.some((a) => a.counts.gradingCount > 0)
        ? 3000
        : false,
  });
  const classesQuery = useQuery({ queryKey: ['classes', viewer], queryFn: api.listClasses, enabled: Boolean(me) });
  const papersQuery = useQuery({ queryKey: ['papers', 'summary', viewer], queryFn: () => api.listPaperSummaries(), enabled: Boolean(me) });
  const createConfigEnabled = Boolean(me) && (createOpen || quickOpen);
  const providersQuery = useQuery({
    queryKey: ['providers', viewer],
    queryFn: api.listProviders,
    enabled: createConfigEnabled,
  });
  const gradeTemplatesQuery = useQuery({
    queryKey: ['prompt-templates', 'grade', viewer],
    queryFn: () => api.listPromptTemplates('grade'),
    enabled: createConfigEnabled,
  });

  const allClasses = useMemo(
    () => (Array.isArray(classesQuery.data) ? classesQuery.data : []),
    [classesQuery.data],
  );
  const uploadClasses = useMemo(
    () => allClasses.filter((c) => !me || c.ownerId === me.id),
    [allClasses, me],
  );
  const assignmentClasses = useMemo(
    () => (me?.role === 'admin' ? allClasses : uploadClasses),
    [allClasses, uploadClasses, me?.role],
  );
  const selectedAsgnClass = useMemo(
    () => assignmentClasses.find((c) => c.id === asgnClassId) ?? null,
    [assignmentClasses, asgnClassId],
  );
  const asgnTargetOwnerId = selectedAsgnClass?.ownerId ?? me?.id;
  const previousAsgnTargetOwnerId = useRef(asgnTargetOwnerId);
  useEffect(() => {
    if (previousAsgnTargetOwnerId.current !== asgnTargetOwnerId) {
      previousAsgnTargetOwnerId.current = asgnTargetOwnerId;
      setAsgnPromptTemplateOverride(undefined);
    }
  }, [asgnTargetOwnerId]);

  const usablePapers = useMemo(
    () =>
      (Array.isArray(papersQuery.data) ? papersQuery.data : []).filter(
        (p) => p.status === 'done' && (!me || p.ownerId === me.id),
      ),
    [papersQuery.data, me],
  );
  const asgnPapers = useMemo(
    () =>
      (Array.isArray(papersQuery.data) ? papersQuery.data : []).filter(
        (p) => p.status === 'done' && (!asgnTargetOwnerId || p.ownerId === asgnTargetOwnerId),
      ),
    [papersQuery.data, asgnTargetOwnerId],
  );
  const usableProviders = useMemo(
    () =>
      (Array.isArray(providersQuery.data) ? providersQuery.data : []).filter(
        (p) => !me || p.ownerId === me.id || p.shared,
      ),
    [providersQuery.data, me],
  );
  const asgnProviders = useMemo(
    () =>
      (Array.isArray(providersQuery.data) ? providersQuery.data : []).filter(
        (p) => !asgnTargetOwnerId || p.ownerId === asgnTargetOwnerId || p.shared,
      ),
    [providersQuery.data, asgnTargetOwnerId],
  );
  const showSetupBanner =
    Boolean(me) && !setupBannerDismissed && providersQuery.isSuccess && usableProviders.length === 0;

  const rawGradeTemplates = Array.isArray(gradeTemplatesQuery.data) ? gradeTemplatesQuery.data : [];
  const gradeTemplates = useMemo(
    () => filterTemplatesForOwner(rawGradeTemplates, me?.id),
    [rawGradeTemplates, me?.id],
  );
  const asgnGradeTemplates = useMemo(
    () => filterTemplatesForOwner(rawGradeTemplates, asgnTargetOwnerId),
    [rawGradeTemplates, asgnTargetOwnerId],
  );
  const gradeTemplatesLoadState = gradeTemplatesQuery.isLoading
    ? 'loading'
    : gradeTemplatesQuery.isError
      ? 'error'
      : 'ready';
  const effectiveDefaultGradeId = useMemo(
    () => resolveEffectiveDefaultPromptId('grade', me?.prefs, gradeTemplates),
    [me?.prefs, gradeTemplates],
  );
  const asgnEffectiveDefaultGradeId = useMemo(
    () =>
      resolveEffectiveDefaultPromptId(
        'grade',
        !asgnTargetOwnerId || asgnTargetOwnerId === me?.id ? me?.prefs : undefined,
        asgnGradeTemplates,
      ),
    [asgnTargetOwnerId, me?.id, me?.prefs, asgnGradeTemplates],
  );
  const defaultHighRes = Boolean(me?.prefs.defaultHighRes);
  const defaultSolveBeforeGrade = Boolean(me?.prefs.defaultSolveBeforeGrade);
  const defaultRecheckMode: 'off' | 'smart' =
    me?.prefs.defaultRecheckMode === 'smart' ? 'smart' : 'off';

  const promptTemplateId = promptTemplateOverride ?? effectiveDefaultGradeId;
  const assigningForAnotherTeacher = Boolean(asgnTargetOwnerId && asgnTargetOwnerId !== me?.id);
  const asgnPromptTemplateId = assigningForAnotherTeacher
    ? asgnPromptTemplateOverride ?? undefined
    : promptTemplateOverride ?? asgnEffectiveDefaultGradeId;
  const highRes = highResOverride ?? defaultHighRes;
  const solveBeforeGrade = solveBeforeGradeOverride ?? defaultSolveBeforeGrade;
  const recheckMode = recheckModeOverride ?? defaultRecheckMode;

  const quickPromptTemplateId = quickPromptOverride ?? effectiveDefaultGradeId;
  const quickHighRes = quickHighResOverride ?? defaultHighRes;
  const quickSolveBeforeGrade = quickSolveOverride ?? defaultSolveBeforeGrade;
  const quickRecheckMode = quickRecheckOverride ?? defaultRecheckMode;

  const createPromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        gradeTemplates,
        'grade',
        effectiveDefaultGradeId,
        undefined,
        promptTemplateId,
        gradeTemplatesLoadState,
      ),
    [gradeTemplates, effectiveDefaultGradeId, promptTemplateId, gradeTemplatesLoadState],
  );
  const asgnPromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        asgnGradeTemplates,
        'grade',
        assigningForAnotherTeacher ? undefined : asgnEffectiveDefaultGradeId,
        assigningForAnotherTeacher ? '沿用任课教师的批改要求' : undefined,
        asgnPromptTemplateId,
        gradeTemplatesLoadState,
      ),
    [asgnGradeTemplates, asgnEffectiveDefaultGradeId, asgnPromptTemplateId, gradeTemplatesLoadState, assigningForAnotherTeacher],
  );
  const quickPromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        gradeTemplates,
        'grade',
        effectiveDefaultGradeId,
        undefined,
        quickPromptTemplateId,
        gradeTemplatesLoadState,
      ),
    [gradeTemplates, effectiveDefaultGradeId, quickPromptTemplateId, gradeTemplatesLoadState],
  );

  // 打开新建弹窗辅助函数
  const openCreateModal = (initialMode?: CreateMode, presetClassId?: string) => {
    const resolvedMode = initialMode ?? (modeFilter === 'assignment' ? 'assignment' : 'upload');
    const defaultCls = presetClassId ?? filterClassId ?? '';
    setCreateMode(resolvedMode);
    setCreateAdvancedOpen(false);
    setCreateTitleError(undefined);
    setCreateFormError(undefined);
    setAsgnClassError(undefined);
    setAsgnTitleError(undefined);
    setAsgnDueAtError(undefined);
    setAsgnAttachmentError(undefined);
    setAsgnFormError(undefined);
    setClassId(defaultCls);
    if (defaultCls) {
      setAsgnClassId(defaultCls);
    } else if (!asgnClassId && assignmentClasses[0]?.id) {
      setAsgnClassId(assignmentClasses[0].id);
    }
    setCreateOpen(true);
  };

  // 支持从班级页点击「+ 给本班布置作业」（/batches?create=assignment&classId=xxx）直达
  const urlCreateParam = searchParams.get('create');
  useEffect(() => {
    if (!urlCreateParam) return;
    const requestedMode: CreateMode = urlCreateParam === 'assignment' ? 'assignment' : 'upload';
    const targetCls = parseIdParam(searchParams.get('classId')) ?? '';
    setCreateMode(requestedMode);
    setCreateAdvancedOpen(false);
    setClassId(targetCls);
    if (targetCls) {
      setAsgnClassId(targetCls);
    } else if (assignmentClasses[0]?.id) {
      setAsgnClassId(assignmentClasses[0].id);
    }
    setCreateOpen(true);
    patchSearchParams(setSearchParams, { create: null });
  }, [urlCreateParam, searchParams, assignmentClasses, setSearchParams]);

  // 班级列表异步到达后，若在线作业班级尚未预填则自动选中首个班级
  useEffect(() => {
    if (!asgnClassId && (filterClassId || assignmentClasses[0]?.id)) {
      setAsgnClassId(filterClassId || assignmentClasses[0]?.id || '');
    }
  }, [asgnClassId, filterClassId, assignmentClasses]);

  // 切换在线作业目标班级后，若原先选中的试卷或私有模型/模板不属于该班级任课教师则自动重置
  useEffect(() => {
    if (!selectedAsgnClass) return;
    if (asgnPaperId && papersQuery.isSuccess && !asgnPapers.some((p) => p.id === asgnPaperId)) {
      setAsgnPaperId('');
    }
    if (providerId && providersQuery.isSuccess && createMode === 'assignment' && !asgnProviders.some((p) => p.id === providerId)) {
      setProviderId('');
    }
    const assignmentOverride = assigningForAnotherTeacher ? asgnPromptTemplateOverride : promptTemplateOverride;
    if (
      assignmentOverride &&
      gradeTemplatesQuery.isSuccess &&
      createMode === 'assignment' &&
      !asgnGradeTemplates.some((t) => t.id === assignmentOverride)
    ) {
      if (assigningForAnotherTeacher) setAsgnPromptTemplateOverride(undefined);
      else setPromptTemplateOverride(null);
    }
  }, [
    selectedAsgnClass,
    asgnPaperId,
    papersQuery.isSuccess,
    asgnPapers,
    providerId,
    providersQuery.isSuccess,
    createMode,
    asgnProviders,
    promptTemplateOverride,
    gradeTemplatesQuery.isSuccess,
    asgnGradeTemplates,
    assigningForAnotherTeacher,
    asgnPromptTemplateOverride,
  ]);

  // 支持从试卷详情页点击“用此卷发起阅卷”（/batches?paperId=xxx）直接弹出预填
  const urlPaperId = searchParams.get('paperId');
  useEffect(() => {
    if (!urlPaperId || !papersQuery.isSuccess) return;
    const hit = usablePapers.find((p) => p.id === urlPaperId);
    setPaperId(urlPaperId);
    setAsgnPaperId(urlPaperId);
    if (hit && !title) setTitle(`${hit.title} · 阅卷`);
    setCreateMode('upload');
    setCreateOpen(true);
    patchSearchParams(setSearchParams, { paperId: null });
  }, [urlPaperId, papersQuery.isSuccess, usablePapers, title, setSearchParams]);

  const classMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of classesQuery.data ?? []) map.set(c.id, c.name);
    return map;
  }, [classesQuery.data]);

  const paperMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const batch of batchesQuery.data ?? []) {
      if (batch.paperId && batch.paperTitle) map.set(batch.paperId, batch.paperTitle);
    }
    for (const p of papersQuery.data ?? []) map.set(p.id, p.title);
    return map;
  }, [batchesQuery.data, papersQuery.data]);

  const openQuickFiles = (raw: FileList | File[], append = quickOpen) => {
    if (quickGradePendingRef.current) return 0;
    const { valid, error } = validateIncomingFiles(Array.from(raw), append ? quickFiles : []);
    if (error) push(error, 'error');
    if (!valid.length) return 0;
    if (append) {
      setQuickFiles((prev) => [...prev, ...valid]);
      return valid.length;
    }
    const now = new Date();
    const stamp = `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    setQuickFiles(valid);
    setQuickTitle(`整卷批改 · ${stamp}`);
    setQuickInstructions('');
    setQuickAdvancedOpen(false);
    setQuickCreatedBatchId(null);
    quickRequestIds.current = { batch: newRequestId(), submission: newRequestId() };
    quickCreatePayload.current = null;
    quickCreatedStrategyRef.current = null;
    quickUploadedFiles.current.clear();
    setQuickFormError(undefined);
    setQuickOpen(true);
    return valid.length;
  };

  // 支持直接 Ctrl/⌘+V 粘贴截图作为整卷直批试卷页
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (createOpen || quickGradePendingRef.current) return;
      const imgs = extractClipboardImageFiles(e.clipboardData);
      if (!imgs.length) return;
      e.preventDefault();
      const accepted = openQuickFiles(imgs, quickOpen);
      if (accepted) push(`已从剪贴板${quickOpen ? '追加' : '读取'} ${accepted} 页截图`, 'success');
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createOpen, quickOpen]);

  const quickGradeMutation = useMutation({
    mutationFn: async (quickFiles: File[]) => {
      const batchTitle = quickTitle.trim() || `整卷批改（${quickFiles.length}个文件）`;
      const desiredProviderId = quickProviderId || null;
      const trimmedInstructions = quickInstructions.trim();
      const omitQuickPromptTemplate = gradeTemplatesQuery.isError && quickPromptOverride === null;
      const desiredTemplateId = omitQuickPromptTemplate ? undefined : quickPromptTemplateId || null;
      quickUploadAbortRef.current?.abort();
      const controller = new AbortController();
      quickUploadAbortRef.current = controller;
      setQuickUploadStage({ phase: 'preparing', done: 0, total: quickFiles.length });
      const payloads = await prepareMultipartFiles(quickFiles, {
        signal: controller.signal,
        onProgress: (done, total) => setQuickUploadStage({ phase: 'preparing', done, total }),
      });
      if (controller.signal.aborted) throw new Error('上传已取消');

      let batchId = quickCreatedBatchId;
      if (batchId) {
        let existing: Awaited<ReturnType<typeof api.getBatch>> | null = null;
        try {
          existing = await api.getBatch(batchId);
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) {
            batchId = null;
            setQuickCreatedBatchId(null);
            quickRequestIds.current = { batch: newRequestId(), submission: newRequestId() };
            quickCreatePayload.current = null;
            quickCreatedStrategyRef.current = null;
          } else {
            throw err;
          }
        }
        if (existing) {
          const sub = existing.submissions.find((item) => item.requestId === quickRequestIds.current.submission);
          const prev = quickCreatedStrategyRef.current;
          const prevTemplateId =
            existing.promptTemplateId !== undefined ? existing.promptTemplateId : prev?.promptTemplateId;
          const prevHighRes =
            existing.highRes !== undefined ? Boolean(existing.highRes) : Boolean(prev?.highRes);
          const prevSolve =
            existing.solveBeforeGrade !== undefined
              ? Boolean(existing.solveBeforeGrade)
              : Boolean(prev?.solveBeforeGrade);
          const prevRecheck: 'off' | 'smart' =
            existing.recheckMode ?? prev?.recheckMode ?? 'off';
          const prevInstructions =
            existing.instructions !== undefined ? existing.instructions : (prev?.instructions ?? '');
          const templateChanged =
            desiredTemplateId !== undefined && desiredTemplateId !== (prevTemplateId ?? null);
          const highResChanged = quickHighRes !== prevHighRes;
          const solveChanged = quickSolveBeforeGrade !== prevSolve;
          const recheckChanged = quickRecheckMode !== prevRecheck;
          const instructionsChanged = trimmedInstructions !== prevInstructions;
          const titleChanged = batchTitle !== existing.title;
          const providerChanged = desiredProviderId !== existing.providerId;
          const settingsChanged =
            titleChanged ||
            providerChanged ||
            templateChanged ||
            highResChanged ||
            solveChanged ||
            recheckChanged ||
            instructionsChanged;
          const uploadedFiles = quickUploadedFiles.current.get(
            sub?.sourceRevision ?? quickRequestIds.current.submission,
          );
          const filesChanged =
            !uploadedFiles ||
            uploadedFiles.length !== quickFiles.length ||
            quickFiles.some((file, index) => file !== uploadedFiles[index]);
          const labelChanged = Boolean(sub && sub.label !== batchTitle);
          if (sub && sub.status !== 'failed') {
            if (filesChanged || settingsChanged || labelChanged) {
              throw new Error('原答卷已进入批改，请另建任务以使用修改后的整卷');
            }
            return { batchId: existing.id, submissionId: sub.id };
          }
          if (sub && filesChanged && sub.pageCount > 0) {
            throw new Error('原答卷已生成批改数据，请另建任务以使用调整后的文件');
          }
          if (settingsChanged) {
            await api.updateBatch(existing.id, {
              ...(titleChanged ? { title: batchTitle } : {}),
              ...(providerChanged ? { providerId: desiredProviderId } : {}),
              ...(desiredTemplateId !== undefined ? { promptTemplateId: desiredTemplateId } : {}),
              highRes: quickHighRes,
              ...(solveChanged ? { solveBeforeGrade: quickSolveBeforeGrade } : {}),
              ...(recheckChanged ? { recheckMode: quickRecheckMode } : {}),
              instructions: trimmedInstructions,
            });
            quickCreatedStrategyRef.current = {
              promptTemplateId: desiredTemplateId !== undefined ? desiredTemplateId : prevTemplateId,
              highRes: quickHighRes,
              solveBeforeGrade: quickSolveBeforeGrade,
              recheckMode: quickRecheckMode,
              instructions: trimmedInstructions,
            };
          }
          if (sub) {
            if (filesChanged || labelChanged) {
              const sourceRevision = filesChanged ? newRequestId() : undefined;
              if (sourceRevision) {
                const confirmedRevision = sub.sourceRevision ?? quickRequestIds.current.submission;
                quickUploadedFiles.current.clear();
                if (uploadedFiles) quickUploadedFiles.current.set(confirmedRevision, uploadedFiles);
                quickUploadedFiles.current.set(sourceRevision, quickFiles);
              }
              setQuickUploadStage({ phase: 'uploading', percent: 0 });
              await api.runSubmission(
                sub.id,
                {
                  ...(sourceRevision ? { files: payloads, sourceRevision } : {}),
                  ...(labelChanged ? { label: batchTitle } : {}),
                },
                sourceRevision
                  ? {
                      signal: controller.signal,
                      onProgress: (percent) => setQuickUploadStage({ phase: 'uploading', percent }),
                    }
                  : undefined,
              );
            } else {
              await api.runSubmission(sub.id);
            }
            return { batchId: existing.id, submissionId: sub.id };
          }
        }
      }

      if (!batchId) {
        quickCreatePayload.current ??= {
          requestId: quickRequestIds.current.batch,
          title: batchTitle,
          classId: null,
          paperId: null,
          providerId: desiredProviderId,
          ...(desiredTemplateId !== undefined ? { promptTemplateId: desiredTemplateId } : {}),
          highRes: quickHighRes,
          solveBeforeGrade: quickSolveBeforeGrade,
          recheckMode: quickRecheckMode,
          referenceText: '',
          instructions: trimmedInstructions,
          referenceFiles: [],
        };
        let createdBatch: Awaited<ReturnType<typeof api.createBatch>>;
        try {
          createdBatch = await api.createBatch(quickCreatePayload.current, {
            signal: controller.signal,
          });
        } catch (err) {
          if (err instanceof ApiError && [400, 403, 404, 422].includes(err.status)) {
            quickCreatePayload.current = null;
          }
          throw err;
        }
        batchId = createdBatch.id;
        setQuickCreatedBatchId(batchId);
        if (
          quickCreatePayload.current.title !== batchTitle ||
          quickCreatePayload.current.providerId !== desiredProviderId ||
          quickCreatePayload.current.instructions !== trimmedInstructions ||
          quickCreatePayload.current.highRes !== quickHighRes ||
          quickCreatePayload.current.solveBeforeGrade !== quickSolveBeforeGrade ||
          quickCreatePayload.current.recheckMode !== quickRecheckMode ||
          quickCreatePayload.current.promptTemplateId !== desiredTemplateId
        ) {
          throw new Error('已找回此前创建的任务，请再次提交以应用当前设置');
        }
        quickCreatedStrategyRef.current = {
          promptTemplateId:
            createdBatch.promptTemplateId !== undefined ? createdBatch.promptTemplateId : desiredTemplateId,
          highRes: createdBatch.highRes !== undefined ? Boolean(createdBatch.highRes) : quickHighRes,
          solveBeforeGrade:
            createdBatch.solveBeforeGrade !== undefined
              ? Boolean(createdBatch.solveBeforeGrade)
              : quickSolveBeforeGrade,
          recheckMode: createdBatch.recheckMode ?? quickRecheckMode,
          instructions:
            createdBatch.instructions !== undefined ? createdBatch.instructions : trimmedInstructions,
        };
      }

      quickUploadedFiles.current.set(quickRequestIds.current.submission, quickFiles);
      setQuickUploadStage({ phase: 'uploading', percent: 0 });
      const sub = await api.createSubmission(
        batchId,
        {
          requestId: quickRequestIds.current.submission,
          label: batchTitle,
          studentId: null,
          files: payloads,
        },
        {
          signal: controller.signal,
          onProgress: (percent) => setQuickUploadStage({ phase: 'uploading', percent }),
        },
      );
      if (sub.status === 'failed') {
        if (controller.signal.aborted) throw new ApiError(0, '上传已取消');
        await api.runSubmission(sub.id);
      }
      return { batchId, submissionId: sub.id };
    },
    onSuccess: ({ batchId, submissionId }) => {
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      setQuickOpen(false);
      setQuickFiles([]);
      setQuickInstructions('');
      setQuickAdvancedOpen(false);
      setQuickSolveOverride(null);
      setQuickRecheckOverride(null);
      setQuickHighResOverride(null);
      setQuickPromptOverride(null);
      setQuickCreatedBatchId(null);
      quickRequestIds.current = { batch: newRequestId(), submission: newRequestId() };
      quickCreatePayload.current = null;
      quickCreatedStrategyRef.current = null;
      quickUploadedFiles.current.clear();
      setQuickFormError(undefined);
      push('整卷已提交，AI 正在后台一次性整卷批改', 'success');
      navigate(`/batches/${batchId}/submissions/${submissionId}`);
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setQuickFormError((err as Error).message);
    },
    onSettled: () => {
      quickUploadAbortRef.current = null;
      setQuickUploadStage(null);
      quickGradePendingRef.current = false;
    },
  });

  const createBatchMutation = useMutation({
    mutationFn: async () => {
      const omitPromptTemplate = gradeTemplatesQuery.isError && promptTemplateOverride === null;
      let uploadedRefs: Awaited<ReturnType<typeof prepareMultipartFiles>> = [];
      let uploadOptions:
        | { signal: AbortSignal; onProgress: (percent: number) => void }
        | undefined;
      if (refFiles.length > 0) {
        createUploadAbortRef.current?.abort();
        const controller = new AbortController();
        createUploadAbortRef.current = controller;
        setCreateUploadStage({ phase: 'preparing', done: 0, total: refFiles.length });
        uploadedRefs = await prepareMultipartFiles(refFiles, {
          signal: controller.signal,
          onProgress: (done, total) => setCreateUploadStage({ phase: 'preparing', done, total }),
        });
        if (controller.signal.aborted) throw new Error('上传已取消');
        setCreateUploadStage({ phase: 'uploading', percent: 0 });
        uploadOptions = {
          signal: controller.signal,
          onProgress: (percent) => setCreateUploadStage({ phase: 'uploading', percent }),
        };
      }
      const batchPayload = {
        requestId: createRequestId.current,
        title: title.trim(),
        classId: classId || null,
        paperId: paperId || null,
        providerId: providerId || null,
        ...(omitPromptTemplate ? {} : { promptTemplateId: promptTemplateId || null }),
        highRes,
        solveBeforeGrade,
        recheckMode,
        referenceText: referenceText.trim(),
        instructions: instructions.trim(),
        referenceFiles: uploadedRefs,
      };
      return uploadOptions ? api.createBatch(batchPayload, uploadOptions) : api.createBatch(batchPayload);
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      setCreateOpen(false);
      setTitle('');
      setClassId('');
      setPaperId('');
      setProviderId('');
      setPromptTemplateOverride(null);
      setAsgnPromptTemplateOverride(undefined);
      setHighResOverride(null);
      setSolveBeforeGradeOverride(null);
      setRecheckModeOverride(null);
      setReferenceText('');
      setInstructions('');
      setRefFiles([]);
      setCreateAdvancedOpen(false);
      createRequestId.current = newRequestId();
      push(`已创建阅卷任务「${created.title}」`, 'success');
      navigate(`/batches/${created.id}`);
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setCreateFormError((err as Error).message);
    },
    onSettled: () => {
      createUploadAbortRef.current = null;
      setCreateUploadStage(null);
      createBatchPendingRef.current = false;
    },
  });

  const createAssignmentMutation = useMutation({
    mutationFn: async (payload: {
      base: Omit<CreateAssignmentInput, 'attachments'>;
      files: File[];
    }): Promise<AssignmentDetailView> => {
      if (payload.files.length > 0) {
        createUploadAbortRef.current?.abort();
        const controller = new AbortController();
        createUploadAbortRef.current = controller;
        setCreateUploadStage({ phase: 'preparing', done: 0, total: payload.files.length });
        const attachments = await prepareMultipartFiles(payload.files, {
          maxFiles: MAX_ASSIGNMENT_ATTACHMENTS,
          signal: controller.signal,
          onProgress: (done, total) => setCreateUploadStage({ phase: 'preparing', done, total }),
        });
        if (controller.signal.aborted) throw new Error('上传已取消');
        setCreateUploadStage({ phase: 'uploading', percent: 0 });
        return assignmentsApi.createAssignment(
          {
            ...payload.base,
            attachments,
          },
          {
            signal: controller.signal,
            onProgress: (percent) => setCreateUploadStage({ phase: 'uploading', percent }),
          },
        );
      }
      return assignmentsApi.createAssignment({
        ...payload.base,
        attachments: [],
      });
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      queryClient.setQueryData(['assignment', created.id], created);
      setCreateOpen(false);
      setAsgnTitle('');
      setAsgnDescription('');
      setAsgnDueAtLocal('');
      setAsgnPaperId('');
      setAsgnAttachments([]);
      setAsgnAllowResubmit(true);
      setAsgnShowAnswers(false);
      setProviderId('');
      setPromptTemplateOverride(null);
      setHighResOverride(null);
      setSolveBeforeGradeOverride(null);
      setRecheckModeOverride(null);
      setReferenceText('');
      setInstructions('');
      setCreateAdvancedOpen(false);
      push(`已发布班级作业「${created.title}」`, 'success');
      navigate(`/batches/${created.batchId}`);
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setAsgnFormError((err as Error).message);
    },
    onSettled: () => {
      createUploadAbortRef.current = null;
      setCreateUploadStage(null);
      asgnSubmitLock.release();
    },
  });

  const isCreateSubmitting =
    createBatchMutation.isPending ||
    createAssignmentMutation.isPending ||
    asgnSubmitLock.locked;

  const resetCreateOverrides = () => {
    setPromptTemplateOverride(null);
    setAsgnPromptTemplateOverride(undefined);
    setHighResOverride(null);
    setSolveBeforeGradeOverride(null);
    setRecheckModeOverride(null);
  };

  const closeCreateDialog = () => {
    if (createBatchPendingRef.current || asgnSubmitLock.lockedRef.current || isCreateSubmitting) return;
    setCreateOpen(false);
    setCreateAdvancedOpen(false);
    resetCreateOverrides();
    setCreateTitleError(undefined);
    setCreateFormError(undefined);
    setAsgnClassError(undefined);
    setAsgnTitleError(undefined);
    setAsgnDueAtError(undefined);
    setAsgnAttachmentError(undefined);
    setAsgnFormError(undefined);
  };

  const closeQuickDialog = () => {
    if (quickGradePendingRef.current) return;
    setWaitingForOrder(false);
    setQuickOpen(false);
    setQuickFiles([]);
    setQuickInstructions('');
    setQuickAdvancedOpen(false);
    setQuickSolveOverride(null);
    setQuickRecheckOverride(null);
    setQuickHighResOverride(null);
    setQuickPromptOverride(null);
    setQuickCreatedBatchId(null);
    setQuickFormError(undefined);
    quickRequestIds.current = { batch: newRequestId(), submission: newRequestId() };
    quickCreatePayload.current = null;
    quickCreatedStrategyRef.current = null;
    quickUploadedFiles.current.clear();
  };

  const handlePickAsgnAttachments = (rawList: FileList | null) => {
    if (!rawList || rawList.length === 0) return;
    const { valid, error } = validateIncomingFiles(Array.from(rawList), asgnAttachments, {
      maxFiles: MAX_ASSIGNMENT_ATTACHMENTS,
    });
    setAsgnAttachmentError(error);
    if (valid.length > 0) {
      setAsgnAttachments((prev) => [...prev, ...valid]);
    }
    if (asgnFileInputRef.current) asgnFileInputRef.current.value = '';
  };

  const handleSubmitAssignment = (e: React.FormEvent) => {
    e.preventDefault();
    if (asgnSubmitLock.lockedRef.current || !classesQuery.isSuccess) return;

    if (!selectedAsgnClass) {
      setAsgnClassError('请选择要发布作业的目标班级');
      setAsgnFormError(undefined);
      window.setTimeout(() => document.getElementById('assignment-class')?.focus(), 0);
      return;
    }

    const trimmedTitle = asgnTitle.trim();
    if (!trimmedTitle) {
      setAsgnTitleError('请填写作业标题');
      setAsgnFormError(undefined);
      window.setTimeout(() => document.getElementById('assignment-title')?.focus(), 0);
      return;
    }

    const dueAtIso = localDateTimeInputToIso(asgnDueAtLocal);
    if (dueAtIso === 'invalid') {
      setAsgnDueAtError('截止时间格式无效，请重新选择');
      setAsgnFormError(undefined);
      window.setTimeout(() => document.getElementById('assignment-due-at')?.focus(), 0);
      return;
    }

    setAsgnClassError(undefined);
    setAsgnTitleError(undefined);
    setAsgnDueAtError(undefined);
    setAsgnAttachmentError(undefined);
    setAsgnFormError(undefined);

    const omitPromptTemplate = assigningForAnotherTeacher
      ? asgnPromptTemplateOverride == null
      : gradeTemplatesQuery.isError && promptTemplateOverride === null;
    const base: Omit<CreateAssignmentInput, 'attachments'> = {
      classId: asgnClassId,
      title: trimmedTitle,
      description: asgnDescription.trim(),
      dueAt: dueAtIso,
      allowResubmit: asgnAllowResubmit,
      showAnswers: asgnShowAnswers,
      paperId: asgnPaperId || null,
      providerId: providerId || null,
      ...(omitPromptTemplate ? {} : { promptTemplateId: asgnPromptTemplateId || null }),
      highRes,
      solveBeforeGrade,
      recheckMode,
      referenceText: referenceText.trim(),
      instructions: instructions.trim(),
    };
    asgnSubmitLock.trigger(() =>
      createAssignmentMutation.mutate({ base, files: asgnAttachments }),
    );
  };

  // 合流去重：按 batch.id === assignment.batchId 合并为唯一的作业/阅卷流
  const unifiedRows = useMemo<UnifiedAssessmentRow[]>(() => {
    const batches = Array.isArray(batchesQuery.data) ? batchesQuery.data : [];
    const assignments = Array.isArray(assignmentsQuery.data) ? assignmentsQuery.data : [];
    const assignmentByBatchId = new Map<string, AssignmentSummaryView>();
    for (const a of assignments) {
      assignmentByBatchId.set(a.batchId, a);
    }

    const rows: UnifiedAssessmentRow[] = [];
    const seenBatchIds = new Set<string>();

    for (const b of batches) {
      if (seenBatchIds.has(b.id)) continue;
      seenBatchIds.add(b.id);
      const asgn = assignmentByBatchId.get(b.id) ?? null;
      rows.push({
        batchId: b.id,
        title: asgn?.title ?? b.title,
        classId: asgn?.classId ?? b.classId,
        paperId: asgn?.paperId ?? b.paperId,
        createdAt: asgn?.createdAt ?? b.createdAt,
        batch: b,
        assignment: asgn,
      });
    }

    for (const a of assignments) {
      if (seenBatchIds.has(a.batchId)) continue;
      seenBatchIds.add(a.batchId);
      rows.push({
        batchId: a.batchId,
        title: a.title,
        classId: a.classId,
        paperId: a.paperId,
        createdAt: a.createdAt,
        batch: null,
        assignment: a,
      });
    }

    return rows.sort((x, y) => y.createdAt.localeCompare(x.createdAt));
  }, [batchesQuery.data, assignmentsQuery.data]);

  const listSourcesComplete = batchesQuery.isSuccess && assignmentsQuery.isSuccess;
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return unifiedRows.filter((row) => {
      if (filterClassId && row.classId !== filterClassId) return false;
      if (modeFilter === 'assignment' && !row.assignment) return false;
      if ((modeFilter === 'upload' || modeFilter === 'free') && !assignmentsQuery.isSuccess) return false;
      if (modeFilter === 'upload' && row.assignment) return false;
      if (modeFilter === 'free' && (row.assignment || row.classId)) return false;

      const bc = row.batch?.counts;
      const ac = row.assignment?.counts;
      const runningCount = Math.max(bc?.running ?? 0, ac?.gradingCount ?? 0);
      const reviewCount = Math.max(bc?.needsReview ?? 0, ac?.needsReviewCount ?? 0);
      const failedCount = bc?.failed ?? 0;
      const isDone =
        row.assignment && ac
          ? ac.submittedCount > 0 &&
            ac.gradingCount === 0 &&
            ac.gradedCount >= ac.submittedCount &&
            reviewCount === 0 &&
            failedCount === 0 &&
            (!bc || bc.done === bc.total)
          : Boolean(bc && bc.total > 0 && bc.done === bc.total && failedCount === 0);

      if (statusFilter === 'running' && runningCount === 0) return false;
      if (statusFilter === 'review' && reviewCount === 0) return false;
      if (statusFilter === 'failed' && failedCount === 0) return false;
      if (statusFilter === 'done' && (!listSourcesComplete || !isDone)) return false;

      if (q) {
        const displayTitle = formatAssessmentDisplayTitle(row.title, row.createdAt);
        const clsName =
          (row.classId ? classMap.get(row.classId) : null) ?? row.assignment?.className ?? '';
        const pName = row.paperId ? (paperMap.get(row.paperId) ?? '') : '';
        const desc = row.assignment?.description ?? '';
        return (
          row.title.toLowerCase().includes(q) ||
          displayTitle.toLowerCase().includes(q) ||
          clsName.toLowerCase().includes(q) ||
          pName.toLowerCase().includes(q) ||
          desc.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [unifiedRows, assignmentsQuery.isSuccess, listSourcesComplete, filterClassId, modeFilter, statusFilter, search, classMap, paperMap]);

  const classFilterOptions = useMemo(() => {
    const base = [{ value: '', label: '全部班级' }];
    const seen = new Set<string>();
    for (const c of assignmentClasses) {
      seen.add(c.id);
      base.push({ value: c.id, label: c.name });
    }
    if (filterClassId && !seen.has(filterClassId)) {
      base.push({ value: filterClassId, label: classMap.get(filterClassId) ?? '当前班级' });
    }
    return base;
  }, [assignmentClasses, filterClassId, classMap]);

  const hasActiveFilter =
    Boolean(search) || Boolean(filterClassId) || modeFilter !== 'all' || statusFilter !== 'all';
  const searchMetadataPending = Boolean(search) && (classesQuery.isPending || papersQuery.isPending);
  const searchMetadataFailed = Boolean(search) && (classesQuery.isError || papersQuery.isError);
  const resultsComplete = listSourcesComplete && !searchMetadataPending && !searchMetadataFailed;

  const { attentionRows, recentRows } = useMemo(() => {
    const attention: Array<{ row: UnifiedAssessmentRow; meta: RowAttentionMeta }> = [];
    const recent: Array<{ row: UnifiedAssessmentRow; meta: RowAttentionMeta }> = [];
    for (const row of filtered) {
      const meta = resolveRowAttention(row);
      if (meta.needsAttention) attention.push({ row, meta });
      else recent.push({ row, meta });
    }
    return { attentionRows: attention, recentRows: recent };
  }, [filtered]);

  const manageRows = useMemo<BatchManageRow[]>(() => {
    return filtered.map((row) => {
      const meta = resolveRowAttention(row);
      const bc = row.batch?.counts;
      const ac = row.assignment?.counts;
      return {
        batchId: row.batchId,
        displayTitle: formatAssessmentDisplayTitle(row.title, row.createdAt),
        createdAt: row.createdAt,
        className:
          (row.classId ? classMap.get(row.classId) : null) ?? row.assignment?.className ?? null,
        paperName: row.paperId ? (paperMap.get(row.paperId) ?? null) : null,
        isOnlineAssignment: Boolean(row.assignment),
        isOpenAssignment: row.assignment?.status === 'open',
        runningCount: meta.runningCount,
        failedCount: meta.failedCount,
        doneCount: bc?.done ?? ac?.gradedCount ?? 0,
        totalCount: bc?.total ?? ac?.submittedCount ?? 0,
        submittedCount: ac?.submittedCount ?? 0,
        returnedCount: ac?.returnedCount ?? 0,
      };
    });
  }, [filtered, classMap, paperMap]);

  const manageRowById = useMemo(
    () => new Map(manageRows.map((item) => [item.batchId, item])),
    [manageRows],
  );

  const batchManagement = useBatchManagement(
    manageRows,
    `${modeFilter}|${filterClassId}|${statusFilter}|${search.trim()}`,
  );

  // 迟到的收卷信息可能使同一批次跨组移动，React 会重新挂载它的链接。
  useLayoutEffect(() => {
    const previous = focusedLink.current;
    if (!previous || previous.isConnected || document.activeElement !== document.body) return;
    focusedLink.current = null;
    document.getElementById(previous.id)?.focus();
  }, [attentionRows, recentRows]);

  const renderLedgerRow = (row: UnifiedAssessmentRow, meta: RowAttentionMeta) => {
    const displayTitle = formatAssessmentDisplayTitle(row.title, row.createdAt);
    const clsName =
      (row.classId ? classMap.get(row.classId) : null) ?? row.assignment?.className ?? null;
    const pName = row.paperId ? paperMap.get(row.paperId) : null;
    const bc = row.batch?.counts;
    const ac = row.assignment?.counts;
    const { runningCount, reviewTopics, reviewPapers, failedCount, returnableCount, ungradedCount } = meta;

    const totalForProgress = bc ? Math.max(1, bc.total) : Math.max(1, ac?.submittedCount ?? 1);
    const doneForProgress = bc ? bc.done : (ac?.gradedCount ?? 0);
    const runningPercent =
      runningCount > 0
        ? Math.min(95, Math.max(12, Math.round((doneForProgress / totalForProgress) * 100)))
        : 100;

    const isDuePast =
      Boolean(row.assignment?.dueAt) &&
      !Number.isNaN(Date.parse(row.assignment!.dueAt!)) &&
      Date.parse(row.assignment!.dueAt!) < Date.now();
    const isChecked = batchManagement.selectedIds.has(row.batchId);
    const isDeleting = batchManagement.busy(row.batchId);
    const manageRow = manageRowById.get(row.batchId);

    return (
      <article
        key={row.batchId}
        data-slot="assessment-ledger-row"
        data-attention={meta.needsAttention ? 'true' : 'false'}
        className={cn(
          'group relative px-4 py-4 sm:px-5 transition-colors hover:bg-[var(--bg-subtle)]/80 focus-within:bg-[var(--bg-subtle)]/80 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-[var(--brand)]',
          meta.tone === 'danger' && 'shadow-[inset_3px_0_0_var(--verdict-wrong)]',
          meta.tone === 'brand' && 'shadow-[inset_3px_0_0_var(--brand)]',
          isChecked && 'bg-[var(--brand-tint)]/45',
          isDeleting && 'opacity-60',
        )}
      >
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          {/* 左侧：复选框 + 三级内容主角标题与五级元数据 */}
          <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center sm:gap-3">
            <label
              className="relative z-10 flex shrink-0 cursor-pointer items-center max-sm:-ml-1.5 max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:justify-center sm:py-1"
              onClick={(event) => event.stopPropagation()}
            >
              <Checkbox
                aria-label={`选择任务 ${displayTitle}`}
                checked={isChecked}
                disabled={isDeleting}
                onCheckedChange={(checked) => batchManagement.select(row.batchId, Boolean(checked))}
              />
            </label>
            <div className="min-w-0 flex-1">
              <h2 className="truncate font-serif text-[15.5px] sm:text-[16px] font-semibold leading-snug text-[var(--ink-primary)] transition-colors group-hover:text-[var(--brand)]">
                <Link
                  id={`batch-link-${row.batchId}`}
                  to={`/batches/${row.batchId}`}
                  onFocus={(event) => { focusedLink.current = event.currentTarget; }}
                  onBlur={({ currentTarget }) => {
                    queueMicrotask(() => {
                      if (focusedLink.current === currentTarget) focusedLink.current = null;
                    });
                  }}
                  className="after:absolute after:inset-0 focus:outline-none"
                >
                  {displayTitle}
                </Link>
              </h2>

              <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] text-[var(--ink-muted)] max-sm:min-h-[42px]">
              {row.assignment ? (
                <>
                  <span className="font-medium text-[var(--brand-ink)]">
                    {clsName ? `${clsName} · ` : ''}班级在线收卷
                  </span>
                  <span aria-hidden="true" className="hidden sm:inline text-[var(--border-strong)]">
                    ·
                  </span>
                  <span
                    className={
                      row.assignment.status === 'open'
                        ? 'font-medium text-[var(--verdict-correct)]'
                        : 'text-[var(--ink-muted)]'
                    }
                  >
                    {row.assignment.status === 'open' ? '收交中' : '已截止'}
                  </span>
                  {row.assignment.dueAt && (
                    <>
                      <span aria-hidden="true" className="hidden sm:inline text-[var(--border-strong)]">
                        ·
                      </span>
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 font-mono-data text-[12px]',
                          isDuePast && row.assignment.status === 'open'
                            ? 'font-medium text-[var(--verdict-review)]'
                            : 'text-[var(--ink-muted)]',
                        )}
                      >
                        <CalendarClock className="h-3 w-3" />
                        截止 {formatDateTime(row.assignment.dueAt)}
                      </span>
                    </>
                  )}
                </>
              ) : !assignmentsQuery.isSuccess ? (
                <span className="text-[var(--ink-muted)]">{assignmentsQuery.isError ? '作业类型待确认' : '作业类型同步中'}</span>
              ) : row.classId ? (
                <span className="font-medium text-[var(--ink-secondary)]">
                  {clsName ? `${clsName} · ` : ''}教师传卷
                </span>
              ) : (
                <span className="text-[var(--ink-muted)]">教师传卷 · 自由直批</span>
              )}

              {pName && (
                <>
                  <span aria-hidden="true" className="hidden sm:inline text-[var(--border-strong)]">
                    ·
                  </span>
                  <span className="max-w-[220px] truncate text-[var(--ink-muted)]">
                    试卷：{pName}
                  </span>
                </>
              )}

              <span aria-hidden="true" className="hidden sm:inline text-[var(--border-strong)]">
                ·
              </span>
              <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                {formatDateTime(row.createdAt)}
              </span>
            </div>
            </div>
          </div>

          {/* 右侧：核心行动标签 + 等宽数字锚点 + 单条删除入口 */}
          <div className="flex min-h-[24px] shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 sm:justify-end">
            {reviewTopics > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2 py-0.5 font-mono-data text-[13px] font-semibold tabular-nums text-[var(--verdict-wrong)]">
                {reviewTopics} 题待裁定 →
              </span>
            ) : reviewPapers > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2 py-0.5 font-mono-data text-[13px] font-semibold tabular-nums text-[var(--verdict-wrong)]">
                {reviewPapers} 份待裁定 →
              </span>
            ) : null}

            {failedCount > 0 && (
              <span className="inline-flex items-center rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2 py-0.5 font-mono-data text-[13px] font-semibold tabular-nums text-[var(--verdict-wrong)]">
                失败 {failedCount}
              </span>
            )}

            {runningCount > 0 && (
              <span className="inline-flex items-center rounded-[3px] border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)] px-2 py-0.5 font-mono-data text-[13px] font-semibold tabular-nums text-[var(--verdict-info)]">
                批改中 {runningCount}
              </span>
            )}

            {reviewTopics === 0 && reviewPapers === 0 && failedCount === 0 && runningCount === 0 && ungradedCount > 0 && (
              <span className="inline-flex items-center rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-2 py-0.5 font-mono-data text-[13px] font-semibold tabular-nums text-[var(--brand-ink)]">
                {ungradedCount} 份待送批
              </span>
            )}

            {batchesQuery.isSuccess && returnableCount > 0 && (
              <span className="inline-flex items-center rounded-[3px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] px-2 py-0.5 text-[13px] font-semibold text-[var(--verdict-correct)]">
                去发还
              </span>
            )}

            {row.assignment && ac ? (
              <div className="inline-flex items-baseline gap-2">
                <span className="font-mono-data text-[15px] font-semibold tabular-nums text-[var(--ink-primary)]">
                  <span className="mr-1 font-sans text-[12px] font-normal text-[var(--ink-muted)]">
                    已交{' '}
                  </span>
                  {ac.submittedCount}/{ac.studentCount}
                </span>
                {ac.returnedCount > 0 && (
                  <span className="text-[12px] font-medium text-[var(--verdict-correct)]">
                    {ac.submittedCount > 0 && ac.returnedCount >= ac.submittedCount
                      ? '已发还'
                      : `已发还 ${ac.returnedCount}`}
                  </span>
                )}
              </div>
            ) : bc && !assignmentsQuery.isSuccess ? (
              <span className="text-xs tabular-nums text-[var(--ink-secondary)]">
                已批改 {bc.done} 份
              </span>
            ) : bc ? (
              <div className="inline-flex items-baseline gap-2">
                <span className="font-mono-data text-[15px] font-semibold tabular-nums text-[var(--ink-primary)]">
                  <span className="mr-1 font-sans text-[12px] font-normal text-[var(--ink-muted)]">
                    已完成{' '}
                  </span>
                  {bc.done}/{bc.total}
                  <span className="ml-0.5 font-sans text-[12px] font-normal text-[var(--ink-muted)]">
                    {' '}份
                  </span>
                </span>
                {row.batch?.published && (
                  <span className="text-[12px] font-medium text-[var(--verdict-correct)]">已发布</span>
                )}
              </div>
            ) : null}

            {manageRow && (
              <div
                className="relative z-10 inline-flex"
                onClick={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  aria-label={`删除任务 ${displayTitle}`}
                  title={`删除「${displayTitle}」`}
                  disabled={isDeleting}
                  onClick={(event) => {
                    event.stopPropagation();
                    batchManagement.prepare([manageRow], event.currentTarget);
                  }}
                  className="inline-flex h-8 w-8 max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded-[4px] text-[var(--ink-muted)] transition-colors hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            )}

            <ArrowRight className="h-4 w-4 text-[var(--ink-muted)] transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--brand)]" />
          </div>
        </div>

        {runningCount > 0 && (
          <div data-slot="batch-running-progress" className="mt-2.5 flex items-center gap-3">
            <div
              role="progressbar"
              aria-label={`${displayTitle} 批改进度`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={runningPercent}
              className="h-[2px] flex-1 overflow-hidden bg-[var(--border-default)]"
            >
              <div
                className="hb-progress-shimmer h-full bg-[var(--brand)] transition-[width] duration-300 ease-[var(--ease-editorial)]"
                style={{ width: `${runningPercent}%` }}
              />
            </div>
            <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
              {runningPercent}%
            </span>
          </div>
        )}
      </article>
    );
  };

  const createTemplates = createMode === 'assignment' ? asgnGradeTemplates : gradeTemplates;
  const createTemplateId = createMode === 'assignment' ? asgnPromptTemplateId : promptTemplateId;
  const setCreateTemplateOverride = (id: string | null) => {
    if (createMode === 'assignment' && assigningForAnotherTeacher) {
      setAsgnPromptTemplateOverride(id ?? undefined);
    } else {
      setPromptTemplateOverride(id);
    }
  };
  const renderAdvancedGradingSection = (formPrefix: string) => (
    <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55">
      <button
        type="button"
        aria-expanded={createAdvancedOpen}
        onClick={() => setCreateAdvancedOpen((v) => !v)}
        className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
          <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
          <span>本次批改 · {gradeTemplatesQuery.isError ? '要求加载失败，请展开重试' : createTemplates.find((t) => t.id === createTemplateId)?.name ?? (createMode === 'assignment' && assigningForAnotherTeacher ? '沿用任课教师的批改要求' : '沿用教学偏好')}</span>
        </span>
        {createAdvancedOpen ? (
          <ChevronDown className="h-4 w-4 text-[var(--ink-muted)]" />
        ) : (
          <ChevronRight className="h-4 w-4 text-[var(--ink-muted)]" />
        )}
      </button>

      {createAdvancedOpen && (
        <div className="space-y-3 border-t border-[var(--border-default)] px-3.5 py-3.5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="批改模型（可选）">
              <Select
                aria-label="批改模型"
                value={providerId}
                onValueChange={setProviderId}
                options={[
                  { value: '', label: '沿用默认批改模型' },
                  ...(createMode === 'assignment' ? asgnProviders : usableProviders).map((p) => ({
                    value: p.id,
                    label: `${p.name}（${p.model}）`,
                  })),
                ]}
              />
            </Field>

            <Field label="批改要求">
              <Select
                aria-label="批改要求"
                value={createTemplateId ?? ''}
                options={createMode === 'assignment' ? asgnPromptOptions : createPromptOptions}
                onValueChange={(val) => setCreateTemplateOverride(val || null)}
              />
              {gradeTemplatesQuery.isError && (
                <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[var(--verdict-wrong)]">
                  <span>自定义模板列表加载失败</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void gradeTemplatesQuery.refetch()}
                  >
                    重试
                  </Button>
                </div>
              )}
            </Field>
          </div>

          <RuleChoice
            templates={createTemplates}
            selectedId={createTemplateId}
            defaultId={createMode === 'assignment' && assigningForAnotherTeacher ? '' : createMode === 'assignment' ? asgnEffectiveDefaultGradeId : effectiveDefaultGradeId}
            defaultLabel={createMode === 'assignment' && assigningForAnotherTeacher ? '沿用任课教师的批改要求' : '沿用默认要求'}
            onSelect={setCreateTemplateOverride}
            disabled={isCreateSubmitting}
          />

          <div className="divide-y divide-[var(--border-default)]/70 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3">
            <label className="flex cursor-pointer select-none items-start gap-2.5 py-2.5 text-xs text-[var(--ink-primary)]">
              <Checkbox
                aria-labelledby={`${formPrefix}-high-res-label`}
                checked={highRes}
                onCheckedChange={(v) => setHighResOverride(Boolean(v))}
                className="mt-0.5"
              />
              <span>
                <span id={`${formPrefix}-high-res-label`} className="font-medium">
                  高清原卷识别
                </span>
                <span className="block text-[11px] text-[var(--ink-muted)]">
                  看清复杂连笔手写、几何辅助线与小字角标
                </span>
              </span>
            </label>

            <label className="flex cursor-pointer select-none items-start gap-2.5 py-2.5 text-xs text-[var(--ink-primary)]">
              <Checkbox
                aria-labelledby={`${formPrefix}-solve-label`}
                checked={solveBeforeGrade}
                onCheckedChange={(v) => setSolveBeforeGradeOverride(Boolean(v))}
                className="mt-0.5"
              />
              <span>
                <span id={`${formPrefix}-solve-label`} className="font-medium">
                  先独立求解，再统一评分
                </span>
                <span className="block text-[11px] text-[var(--ink-muted)]">
                  无参考答案时先建立批次共享评分标准，避免不同答卷尺度漂移
                </span>
              </span>
            </label>

            <label className="flex cursor-pointer select-none items-start gap-2.5 py-2.5 text-xs text-[var(--ink-primary)]">
              <Checkbox
                aria-labelledby={`${formPrefix}-recheck-label`}
                checked={recheckMode === 'smart'}
                onCheckedChange={(v) => setRecheckModeOverride(v ? 'smart' : 'off')}
                className="mt-0.5"
              />
              <span>
                <span id={`${formPrefix}-recheck-label`} className="font-medium">
                  高分题与存疑题自动复核
                </span>
                <span className="block text-[11px] text-[var(--ink-muted)]">
                  对解答题、高分题与存疑题二次独立核验，有分歧时交由教师裁定
                </span>
              </span>
            </label>
          </div>

          {createMode === 'assignment' && (
            <>
              <Field id="assignment-instructions" label="补充批改要求（可选）">
                <Textarea
                  rows={2}
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                  placeholder="例如：未写单位扣 1 分；方程题须验根。"
                  className="bg-[var(--bg-surface)] sm:text-xs max-sm:text-[16px]"
                />
              </Field>
              <Field id="assignment-reference-text" label="参考答案文本（可选）">
                <Textarea
                  rows={2}
                  value={referenceText}
                  onChange={(e) => setReferenceText(e.target.value)}
                  placeholder="未关联题库试卷时，可直接粘贴简明参考答案或评分细则。"
                  className="bg-[var(--bg-surface)] sm:text-xs max-sm:text-[16px]"
                />
              </Field>
            </>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div
      className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]"
      onDragEnter={(e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
        quickDragDepthRef.current += 1;
        setQuickDragOver(true);
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        quickDragDepthRef.current = Math.max(0, quickDragDepthRef.current - 1);
        if (quickDragDepthRef.current === 0) setQuickDragOver(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer?.files?.length) return;
        e.preventDefault();
        quickDragDepthRef.current = 0;
        setQuickDragOver(false);
        openQuickFiles(e.dataTransfer.files);
      }}
    >
      {/* 统一 max-w-[1120px] 居中案头轴线：页头 + 筛选搜索 + 紧凑快批槽 + 分组任务流刀切对齐 */}
      <div className="flex-1 overflow-y-auto">
        <div
          data-slot="batches-centered-desk"
          className="mx-auto w-full max-w-[1120px] space-y-5 px-4 py-6 sm:px-6 sm:py-8"
        >
          {/* 1. 一级页面主标与主行动 */}
          <header className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h1 className="font-serif text-[22px] sm:text-[24px] font-semibold tracking-tight text-[var(--ink-primary)]">
                作业与阅卷
              </h1>
              <p className="mt-1 text-[13.5px] sm:text-[14px] text-[var(--ink-secondary)]">
                拖入答卷即刻整卷直批，或发布班级在线作业统一收卷、裁定与发还
              </p>
            </div>
            <Button variant="primary" className="max-sm:min-h-[40px]" onClick={() => openCreateModal()}>
              <Plus className="h-4 w-4" />
              新建作业 / 阅卷
            </Button>
          </header>

          {/* 2. 筛选与搜索栏（与下方列表完全同宽对齐） */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] pb-4">
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                aria-label="收卷方式筛选"
                value={modeFilter}
                onValueChange={setModeFilter}
                className="max-sm:min-h-[40px] max-sm:[&_button]:min-h-[36px]"
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'assignment', label: '在线作业' },
                  { value: 'upload', label: '教师传卷' },
                  { value: 'free', label: '自由直批' },
                ]}
              />

              {(classesQuery.isPending || assignmentClasses.length > 0 || Boolean(filterClassId)) && (
                <Select
                  aria-label="按班级筛选"
                  size="sm"
                  value={filterClassId}
                  onValueChange={setFilterClassId}
                  className="w-36 max-sm:min-h-[40px]"
                  options={classFilterOptions}
                />
              )}

              <Select
                aria-label="任务状态筛选"
                size="sm"
                value={statusFilter}
                onValueChange={(v) => setStatusFilter(v as StatusFilter)}
                className="w-32 max-sm:min-h-[40px]"
                options={[
                  { value: 'all', label: '全部状态' },
                  { value: 'running', label: '批改中' },
                  { value: 'review', label: '待裁定' },
                  { value: 'done', label: '已完成' },
                  { value: 'failed', label: '有失败' },
                ]}
              />
            </div>

            <div className="relative w-full sm:min-w-[220px] sm:max-w-xs sm:flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
              <Input
                ref={searchInputRef}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索作业、阅卷任务、班级或试卷…"
                className="h-8 max-sm:min-h-[40px] pl-8 pr-8 sm:text-[13px] max-sm:text-[16px]"
              />
              {search && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => {
                    setSearch('');
                    searchInputRef.current?.focus();
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:right-0 items-center justify-center rounded p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {showSetupBanner && (
            <div
              data-slot="empty-engine-banner"
              className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-4 py-3 text-[13px] text-[var(--verdict-review)]"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <Sparkles className="h-4 w-4 shrink-0" />
                <span>
                  {me?.role === 'admin'
                    ? '当前尚未接入全校 AI 阅卷引擎。前往管理后台配置共享引擎后，全校教师即可开始整卷批改。'
                    : '当前尚未接入全校 AI 阅卷引擎，请联系学校管理员在管理后台配置'}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {me?.role === 'admin' && (
                  <Button
                    size="sm"
                    variant="brand"
                    className="max-sm:min-h-[40px]"
                    onClick={() => navigate('/admin/engines')}
                  >
                    前往管理后台接入 AI 引擎 →
                  </Button>
                )}
                <IconButton
                  aria-label="暂时关闭引擎提示"
                  tooltip="暂时关闭"
                  onClick={dismissSetupBanner}
                  className="max-sm:min-h-[40px] max-sm:min-w-[40px] text-[var(--verdict-review)] hover:bg-black/5"
                >
                  <X className="h-3.5 w-3.5" />
                </IconButton>
              </div>
            </div>
          )}

          {/* 3. 紧凑利落的一行式内嵌快批投递槽（与列表同宽，拖入全页响应高亮） */}
          <div
            data-slot="quick-grade-dropbar"
            className={cn(
              'flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-dashed px-4 py-2.5 transition-colors duration-150',
              quickDragOver
                ? 'border-[var(--brand)] bg-[var(--brand-tint)] ring-2 ring-[var(--brand)]/20'
                : 'border-[var(--border-strong)] bg-[var(--bg-surface)]',
            )}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] bg-[var(--brand-tint)] text-[var(--brand)]">
                <Upload className="h-3.5 w-3.5" />
              </div>
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                <span className="text-[13.5px] font-medium text-[var(--ink-primary)]">
                  {quickDragOver
                    ? '松开以添加整卷文件'
                    : '快速整卷直批 · 拖入答卷图片 / PDF 即刻整卷直批'}
                </span>
                <span className="text-[12px] text-[var(--ink-muted)]">
                  支持 Ctrl/⌘+V 贴图，多页自动理顺页序
                </span>
              </div>
            </div>

            <div className="relative inline-flex shrink-0">
              <input
                type="file"
                multiple
                aria-label="选择整套试卷文件"
                accept="application/pdf,image/jpeg,image/png,image/webp,image/heic,image/heif,.pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
                className="peer absolute inset-0 z-10 size-full cursor-pointer opacity-0"
                onChange={(e) => {
                  if (e.currentTarget.files?.length) openQuickFiles(e.currentTarget.files);
                  e.currentTarget.value = '';
                }}
              />
              <span
                aria-hidden="true"
                className={buttonVariants({
                  variant: 'secondary',
                  size: 'sm',
                  className:
                    'max-sm:min-h-[40px] peer-hover:border-[var(--border-strong)] peer-hover:bg-[var(--bg-subtle)] peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--brand)]/75',
                })}
              >
                <Upload aria-hidden="true" className="h-3.5 w-3.5" />
                选择整套试卷文件
              </span>
            </div>
          </div>

          {/* 4. 批量管理与进度栏 + 主次分明分组任务流 */}
          {(filtered.length > 0 || batchManagement.jobs.length > 0) && (
            <BatchBulkBar management={batchManagement} totalVisible={filtered.length} />
          )}

          {batchesQuery.isPending && assignmentsQuery.isPending ? (
            <div className="divide-y divide-[var(--border-default)] rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="flex items-center justify-between gap-4 px-5 py-4">
                  <div className="space-y-2">
                    <Skeleton className="h-4 w-56" />
                    <Skeleton className="h-3 w-40" />
                  </div>
                  <Skeleton className="h-4 w-28" />
                </div>
              ))}
            </div>
          ) : filtered.length === 0 ? (
            batchesQuery.isPending || assignmentsQuery.isPending ? (
              <div className="flex items-center gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 text-sm text-[var(--ink-secondary)]" role="status">
                <Skeleton className="h-3 w-3 rounded-full" />
                正在同步其余列表，完整结果随后显示。
              </div>
            ) : searchMetadataPending ? (
              <div className="flex items-center gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 text-sm text-[var(--ink-secondary)]" role="status">
                正在同步班名和卷名，暂不判断没有匹配结果。
              </div>
            ) : !resultsComplete ? null : hasActiveFilter ? (
              <EmptyState
                icon={<Search className="h-6 w-6" />}
                title="没有匹配的作业或阅卷任务"
                description="尝试调整筛选条件或清空搜索关键词。"
                action={
                  <Button
                    variant="secondary"
                    onClick={() => {
                      searchInputRef.current?.focus();
                      patchSearchParams(setSearchParams, {
                        q: null,
                        classId: null,
                        mode: null,
                        status: null,
                      });
                    }}
                  >
                    清除全部筛选
                  </Button>
                }
              />
            ) : (
              <EmptyState
                icon={<ClipboardCheck className="h-6 w-6" />}
                title="还没有作业或阅卷记录"
                description="可直接拖入答卷至上方整卷直批，或点击右上角新建教师传卷批改 / 班级在线作业。"
                action={
                  <Button variant="primary" onClick={() => openCreateModal()}>
                    <Plus className="h-4 w-4" />
                    新建作业 / 阅卷
                  </Button>
                }
              />
            )
          ) : (
            <div
              aria-label="作业与阅卷列表"
              data-slot="assessment-ledger"
              className="space-y-5"
            >
              {attentionRows.length > 0 && (
                <section data-slot="assessment-attention-group" className="space-y-2">
                  <div className="flex items-center justify-between px-0.5">
                    <h2 className="text-[12px] font-semibold tracking-wide text-[var(--ink-secondary)]">
                      待处理{resultsComplete ? `（${attentionRows.length}）` : ''}
                    </h2>
                    <span className="text-[12px] text-[var(--ink-muted)]">
                      优先展示待裁定、批改中、待送批与可发还任务
                    </span>
                  </div>
                  <div className="divide-y divide-[var(--border-default)] overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
                    {attentionRows.map(({ row, meta }) => renderLedgerRow(row, meta))}
                  </div>
                </section>
              )}

              {recentRows.length > 0 && (
                <section data-slot="assessment-recent-group" className="space-y-2">
                  {attentionRows.length > 0 && (
                    <div className="px-0.5">
                      <h2 className="text-[12px] font-semibold tracking-wide text-[var(--ink-muted)]">
                        近期记录{resultsComplete ? `（${recentRows.length}）` : ''}
                      </h2>
                    </div>
                  )}
                  <div className="divide-y divide-[var(--border-default)] overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
                    {recentRows.map(({ row, meta }) => renderLedgerRow(row, meta))}
                  </div>
                </section>
              )}
              {(batchesQuery.isPending || assignmentsQuery.isPending) && (
                <div className="flex items-center gap-2 px-1 py-2 text-xs text-[var(--ink-muted)]" role="status">
                  <Skeleton className="h-3 w-3 rounded-full" />
                  {batchesQuery.isPending ? '正在同步阅卷批次…' : '正在同步在线作业…'}
                </div>
              )}
              {searchMetadataPending && (
                <div className="px-1 py-2 text-xs text-[var(--ink-muted)]" role="status">
                  正在同步班名和卷名，当前匹配结果可能不完整。
                </div>
              )}
            </div>
          )}
          <ListSyncError query={assignmentsQuery} label="在线作业" slot="assignments-error-banner" />
          <ListSyncError query={batchesQuery} label="阅卷批次" slot="batches-error-banner" />
          <ListSyncError query={classesQuery} label="班级信息" />
          <ListSyncError query={papersQuery} label="试卷信息" />
        </div>
      </div>

      {/* 统一新建弹窗：分段切换「教师传卷批改」与「发布班级在线作业」 */}
      <ModalDialog
        open={createOpen}
        preventClose={isCreateSubmitting}
        onOpenChange={(open) => {
          if (open) setCreateOpen(true);
          else closeCreateDialog();
        }}
        title="新建作业 / 阅卷"
        description={
          createMode === 'upload'
            ? '由老师上传整叠扫描件或答卷照片，AI 自动完成逐题批改与全班学情诊断。'
            : '向班级学生发布在线收卷任务，学生拍照或传 PDF 交卷后统一送批、核清发还。'
        }
        widthClass="max-w-2xl"
        footer={
          <div className="w-full space-y-2.5">
            <UploadProgressBanner
              stage={createUploadStage}
              ariaLabel={createMode === 'upload' ? '参考卷上传进度' : '作业附件上传进度'}
              slot={
                createMode === 'upload'
                  ? 'batch-create-upload-progress'
                  : 'batch-assignment-upload-progress'
              }
              onCancel={createUploadStage ? () => createUploadAbortRef.current?.abort() : undefined}
            />
            <DialogActionBar error={createMode === 'upload' ? createFormError : asgnFormError}>
              {!createUploadStage && (
                <Button variant="secondary" disabled={isCreateSubmitting} onClick={closeCreateDialog}>
                  取消
                </Button>
              )}
              {createMode === 'upload' ? (
                <Button
                  type="submit"
                  form="create-batch-form"
                  variant="primary"
                  loading={createBatchMutation.isPending}
                >
                  创建并进入阅卷
                </Button>
              ) : (
                <Button
                  type="submit"
                  form="create-assignment-form"
                  variant="brand"
                  disabled={!classesQuery.isSuccess}
                  loading={createAssignmentMutation.isPending || asgnSubmitLock.locked}
                >
                  发布班级作业
                </Button>
              )}
            </DialogActionBar>
          </div>
        }
      >
        <div className="space-y-4">
          <SegmentedControl<CreateMode>
            aria-label="选择收卷方式"
            value={createMode}
            onValueChange={(next) => {
              if (isCreateSubmitting) return;
              setCreateMode(next);
              setCreateFormError(undefined);
              setAsgnFormError(undefined);
            }}
            size="md"
            fullWidth
            options={[
              { value: 'upload', label: '教师传卷批改' },
              { value: 'assignment', label: '发布班级在线作业' },
            ]}
          />

          <ListSyncError query={providersQuery} label="批改模型" />
          <ListSyncError query={papersQuery} label="试卷信息" />
          {createMode === 'upload' && <ListSyncError query={classesQuery} label="班级信息" />}
          {createMode === 'upload' ? (
            <form
              id="create-batch-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (createBatchPendingRef.current) return;
                if (!title.trim()) {
                  setCreateTitleError('请填写任务标题');
                  setCreateFormError(undefined);
                  window.setTimeout(() => document.getElementById('create-batch-title')?.focus(), 0);
                  return;
                }
                setCreateTitleError(undefined);
                setCreateFormError(undefined);
                createBatchPendingRef.current = true;
                createBatchMutation.mutate();
              }}
              className="space-y-4"
            >
              <Field id="create-batch-title" label="任务标题" required error={createTitleError}>
                <Input
                  value={title}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    if (createTitleError) setCreateTitleError(undefined);
                  }}
                  placeholder="例如：八年级 3 班数学期中测验"
                  autoFocus
                />
              </Field>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="归属班级（可选）">
                  <Select
                    aria-label="归属班级"
                    value={classId}
                    onValueChange={setClassId}
                    options={[
                      { value: '', label: '自由批改（不绑定班级）' },
                      ...uploadClasses.map((c) => ({
                        value: c.id,
                        label: `${c.name}（${c.code}）`,
                      })),
                    ]}
                  />
                </Field>

                <Field label="关联题库试卷（可选）">
                  <Select
                    aria-label="关联结构化试卷"
                    value={paperId}
                    onValueChange={setPaperId}
                    options={[
                      { value: '', label: '不关联（或事后按题号回绑）' },
                      ...usablePapers.map((p) => ({
                        value: p.id,
                        label: p.subject ? `${p.title} · ${p.subject}` : p.title,
                      })),
                    ]}
                  />
                </Field>
              </div>

              <div className="space-y-2.5 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/60 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--ink-primary)]">
                    参考答案材料（可选，PDF / 图片 / Word 或文本）
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => refFileInputRef.current?.click()}
                  >
                    <Paperclip className="h-3.5 w-3.5" />
                    附加答案文件
                  </Button>
                  <input
                    ref={refFileInputRef}
                    type="file"
                    multiple
                    accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,.docx"
                    className="hidden"
                    onChange={async (e) => {
                      const picked = Array.from(e.target.files ?? []);
                      e.target.value = '';
                      const rawMediaFiles: File[] = [];
                      for (const f of picked) {
                        if (isDocxFile(f)) {
                          if (f.size === 0 || f.size > 15_000_000) {
                            push(`Word 参考文档「${f.name}」为空或超过 15 MB 大小上限`, 'error');
                            continue;
                          }
                          try {
                            const res = await api.parseDocx(await fileToBase64(f));
                            if (res.text.trim()) {
                              const MAX_REF_TEXT_LEN = 100_000;
                              let truncated = false;
                              setReferenceText((prev) => {
                                const merged = prev.trim() ? `${prev}\n\n${res.text}` : res.text;
                                if (merged.length > MAX_REF_TEXT_LEN) {
                                  truncated = true;
                                  return merged.slice(0, MAX_REF_TEXT_LEN);
                                }
                                return merged;
                              });
                              if (truncated) {
                                push(
                                  `已从 Word 文档「${f.name}」导入参考文本，总字数超过 100,000 字上限，已自动保留前 100,000 字`,
                                  'info',
                                );
                              } else {
                                push(`已从 Word 文档「${f.name}」导入 ${res.paragraphs} 段参考文本`, 'success');
                              }
                            }
                          } catch (err) {
                            push((err as Error).message, 'error');
                          }
                        } else {
                          rawMediaFiles.push(f);
                        }
                      }
                      if (rawMediaFiles.length) {
                        const { valid, error } = validateIncomingFiles(rawMediaFiles, refFiles);
                        if (error) push(error, 'error');
                        if (valid.length) setRefFiles((prev) => [...prev, ...valid]);
                      }
                    }}
                  />
                </div>
                <p className="text-[11px] text-[var(--ink-muted)]">{UPLOAD_LIMIT_HINT}</p>

                {refFiles.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {refFiles.map((f, idx) => (
                      <span
                        key={`${f.name}_${idx}`}
                        className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px]"
                      >
                        {f.name}
                        <button
                          type="button"
                          onClick={() => setRefFiles((prev) => prev.filter((_, i) => i !== idx))}
                          className="text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <Textarea
                  rows={2}
                  value={referenceText}
                  onChange={(e) => setReferenceText(e.target.value)}
                  placeholder="也可直接粘贴标准答案或采分要求（支持 LaTeX），留空则按关联试卷或自主求解批改…"
                  className="bg-[var(--bg-surface)] sm:text-xs max-sm:text-[16px]"
                />
              </div>

              <Field label="本次补充要求（可选）">
                <Input
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                  placeholder="例如：第 19 题过程缺失但结果正确最多给一半分数"
                />
              </Field>

              {renderAdvancedGradingSection('create-batch')}
            </form>
          ) : (
            <form id="create-assignment-form" onSubmit={handleSubmitAssignment} className="space-y-4">
              {classesQuery.isError ? (
                <ListSyncError query={classesQuery} label="班级信息" />
              ) : classesQuery.isPending ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Skeleton className="h-9 w-full" />
                  <Skeleton className="h-9 w-full" />
                </div>
              ) : assignmentClasses.length === 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-3.5 py-2.5 text-xs text-[var(--ink-primary)]">
                  <span>你还没有创建班级，请先新建班级后再发布在线作业。</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setCreateOpen(false);
                      navigate('/classes');
                    }}
                  >
                    前往新建班级 →
                  </Button>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field id="assignment-class" label="目标班级" required error={asgnClassError}>
                    <Select
                      aria-label="目标班级"
                      value={asgnClassId}
                      onValueChange={(val) => {
                        setAsgnClassId(val);
                        if (asgnClassError) setAsgnClassError(undefined);
                      }}
                      options={[
                        { value: '', label: '请选择班级…' },
                        ...assignmentClasses.map((c) => ({
                          value: c.id,
                          label: `${c.name}（${c.code}）`,
                        })),
                      ]}
                    />
                  </Field>

                  <Field id="assignment-paper" label="关联题库试卷（可选）">
                    <Select
                      aria-label="关联题库试卷"
                      value={asgnPaperId}
                      onValueChange={setAsgnPaperId}
                      options={[
                        { value: '', label: '不关联试卷（AI 自动识题批改）' },
                        ...asgnPapers.map((p) => ({
                          value: p.id,
                          label: p.subject ? `${p.title}（${p.subject}）` : p.title,
                        })),
                      ]}
                    />
                  </Field>
                </div>
              )}

              <Field id="assignment-title" label="作业标题" required error={asgnTitleError}>
                <Input
                  value={asgnTitle}
                  maxLength={200}
                  onChange={(e) => {
                    setAsgnTitle(e.target.value);
                    if (asgnTitleError) setAsgnTitleError(undefined);
                  }}
                  placeholder="例如：八年级数学 · 二次函数周末练习"
                  autoFocus
                />
              </Field>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field id="assignment-description" label="作业要求与说明">
                  <Textarea
                    rows={2}
                    maxLength={4000}
                    value={asgnDescription}
                    onChange={(e) => setAsgnDescription(e.target.value)}
                    placeholder="例如：完成讲义第 1–10 题，解答题须写出完整步骤。"
                    className="sm:text-xs max-sm:text-[16px]"
                  />
                </Field>

                <Field
                  id="assignment-due-at"
                  label="截止时间（可选）"
                  hint="留空表示不限截止时间，可随时手动停止收交。"
                  error={asgnDueAtError}
                >
                  <div className="flex items-center gap-1.5">
                    <Input
                      type="datetime-local"
                      value={asgnDueAtLocal}
                      onChange={(e) => {
                        setAsgnDueAtLocal(e.target.value);
                        if (asgnDueAtError) setAsgnDueAtError(undefined);
                      }}
                      className="font-mono-data sm:text-xs max-sm:text-[16px]"
                    />
                    {asgnDueAtLocal && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setAsgnDueAtLocal('');
                          setAsgnDueAtError(undefined);
                        }}
                      >
                        清空
                      </Button>
                    )}
                  </div>
                </Field>
              </div>

              {/* 作业题目附件 */}
              <div className="space-y-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/60 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-primary)]">
                    <Paperclip className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                    <span>作业题目附件（可选）</span>
                    {asgnAttachments.length > 0 && (
                      <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                        {asgnAttachments.length} / {MAX_ASSIGNMENT_ATTACHMENTS}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {asgnAttachments.length > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={isCreateSubmitting}
                        onClick={() => {
                          setAsgnAttachments([]);
                          setAsgnAttachmentError(undefined);
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        清空附件
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={isCreateSubmitting || asgnAttachments.length >= MAX_ASSIGNMENT_ATTACHMENTS}
                      onClick={() => asgnFileInputRef.current?.click()}
                    >
                      <Upload className="h-3.5 w-3.5" />
                      添加题目照片 / PDF
                    </Button>
                  </div>
                </div>
                <input
                  ref={asgnFileInputRef}
                  type="file"
                  accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,application/pdf,image/jpeg,image/png,image/webp,image/heic,image/heif"
                  multiple
                  className="hidden"
                  onChange={(e) => handlePickAsgnAttachments(e.target.files)}
                />
                {asgnAttachmentError && (
                  <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
                    {asgnAttachmentError}
                  </p>
                )}
                <p className="text-[11px] text-[var(--ink-muted)]">{UPLOAD_LIMIT_HINT}</p>
                {asgnAttachments.length > 0 && (
                  <FileThumbStrip
                    files={asgnAttachments}
                    disabled={isCreateSubmitting}
                    onMove={(idx, delta) => {
                      setAsgnAttachments((prev) => {
                        const target = idx + delta;
                        if (target < 0 || target >= prev.length) return prev;
                        const copy = [...prev];
                        const [item] = copy.splice(idx, 1);
                        copy.splice(target, 0, item);
                        return copy;
                      });
                    }}
                    onReorderFiles={(ordered) =>
                      setAsgnAttachments((curr) => mergeReorderedItems(curr, ordered))
                    }
                    onReplaceFiles={(nextFiles) => setAsgnAttachments(nextFiles)}
                    onRemove={(idx) => {
                      setAsgnAttachments((prev) => prev.filter((_, i) => i !== idx));
                      setAsgnAttachmentError(undefined);
                    }}
                    enableAiSort={false}
                  />
                )}
              </div>

              {/* 核心业务开关 */}
              <div className="divide-y divide-[var(--border-default)] rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5">
                <div className="flex items-center justify-between gap-4 py-3">
                  <div className="min-w-0">
                    <label
                      htmlFor="assignment-allow-resubmit"
                      className="block cursor-pointer text-xs font-medium text-[var(--ink-primary)]"
                    >
                      允许送批前改交
                    </label>
                    <p className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                      学生在老师送批前可重新拍照覆盖原卷。
                    </p>
                  </div>
                  <Switch
                    id="assignment-allow-resubmit"
                    checked={asgnAllowResubmit}
                    onCheckedChange={setAsgnAllowResubmit}
                    disabled={isCreateSubmitting}
                  />
                </div>
                <div className="flex items-center justify-between gap-4 py-3">
                  <div className="min-w-0">
                    <label
                      htmlFor="assignment-show-answers"
                      className="block cursor-pointer text-xs font-medium text-[var(--ink-primary)]"
                    >
                      发还时向学生公开参考答案与解析
                    </label>
                    <p className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                      关闭时发还后仅展示得分、批注与错题，不直接公开参考答案。
                    </p>
                  </div>
                  <Switch
                    id="assignment-show-answers"
                    checked={asgnShowAnswers}
                    onCheckedChange={setAsgnShowAnswers}
                    disabled={isCreateSubmitting}
                  />
                </div>
              </div>

              {renderAdvancedGradingSection('create-asgn')}
            </form>
          )}
        </div>
      </ModalDialog>

      {/* 1 步快速整卷直批确认弹窗 */}
      <ModalDialog
        open={quickOpen}
        preventClose={quickGradeMutation.isPending}
        onOpenChange={(open) => {
          if (open) setQuickOpen(true);
          else closeQuickDialog();
        }}
        title={`快速整卷直批（共 ${quickFiles.length} 个文件合并为 1 份整卷）`}
        description="确认或调整页面顺序后提交，默认沿用教学偏好，可单独调整本次要求。"
        widthClass="max-w-3xl"
        footer={
          <div className="w-full space-y-2.5">
            <UploadProgressBanner
              stage={quickUploadStage}
              ariaLabel="整卷上传进度"
              slot="quick-grade-upload-progress"
              onCancel={quickUploadStage ? () => quickUploadAbortRef.current?.abort() : undefined}
            />
            <DialogActionBar error={quickFormError}>
              {!quickUploadStage && (
                <Button variant="secondary" disabled={quickGradeMutation.isPending} onClick={closeQuickDialog}>
                  取消
                </Button>
              )}
              <Button
                type="submit"
                form="quick-grade-form"
                variant="brand"
                loading={quickGradeMutation.isPending || (waitingForOrder && !orderFailed)}
                disabled={quickFiles.length === 0 || waitingForOrder}
              >
                {waitingForOrder ? (orderFailed ? '排页失败，未提交' : '等待页序确认…') : `立即整卷批改（${quickFiles.length} 个文件）`}
              </Button>
            </DialogActionBar>
          </div>
        }
      >
        <form
          id="quick-grade-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (quickGradePendingRef.current || waitingForOrder || !quickFiles.length) return;
            setQuickFormError(undefined);
            setWaitingForOrder(true);
          }}
          className="space-y-4"
        >
          <ListSyncError query={providersQuery} label="批改模型" />
          {quickOpen && quickFiles.length > 0 && (
            <FileThumbStrip
              files={quickFiles}
              disabled={quickGradeMutation.isPending}
              onSubmitReady={waitingForOrder ? (ordered) => {
                if (quickGradePendingRef.current) return;
                quickGradePendingRef.current = true;
                setWaitingForOrder(false);
                quickGradeMutation.mutate(ordered);
              } : undefined}
              onMove={(idx, delta) => {
                if (quickGradePendingRef.current) return;
                const target = idx + delta;
                if (target < 0 || target >= quickFiles.length) return;
                setQuickFiles((prev) => {
                  const next = [...prev];
                  [next[idx], next[target]] = [next[target], next[idx]];
                  return next;
                });
              }}
              onSortFailedChange={setOrderFailed}
              onUpdateFiles={(update) => {
                if (!quickGradePendingRef.current) setQuickFiles(update);
              }}
              onRemove={(idx) => {
                if (!quickGradePendingRef.current) {
                  setQuickFiles((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));
                }
              }}
            />
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="整卷名称">
              <Input
                value={quickTitle}
                disabled={quickGradeMutation.isPending}
                onChange={(e) => setQuickTitle(e.target.value)}
                placeholder="例如：八年级数学期中卷"
              />
            </Field>
            <Field label="本次补充要求（可选）">
              <Input
                value={quickInstructions}
                disabled={quickGradeMutation.isPending}
                onChange={(e) => setQuickInstructions(e.target.value)}
                placeholder="例如：请重点检查几何证明过程，步骤完整才给满分"
              />
            </Field>
          </div>

          <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55">
            <button
              type="button"
              aria-expanded={quickAdvancedOpen}
              onClick={() => setQuickAdvancedOpen((v) => !v)}
              className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
                <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                <span>本次批改 · {gradeTemplatesQuery.isError ? '要求加载失败，请展开重试' : gradeTemplates.find((t) => t.id === quickPromptTemplateId)?.name ?? '沿用教学偏好'}</span>
              </span>
              {quickAdvancedOpen ? (
                <ChevronDown className="h-4 w-4 text-[var(--ink-muted)]" />
              ) : (
                <ChevronRight className="h-4 w-4 text-[var(--ink-muted)]" />
              )}
            </button>

            {quickAdvancedOpen && (
              <div className="space-y-3 border-t border-[var(--border-default)] px-3.5 py-3.5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="批改模型">
                    <Select
                      aria-label="批改模型"
                      value={quickProviderId}
                      disabled={quickGradeMutation.isPending}
                      onValueChange={setQuickProviderId}
                      options={[
                        { value: '', label: '跟随个人默认模型' },
                        ...usableProviders.map((p) => ({
                          value: p.id,
                          label: `${p.name}（${p.model}）`,
                        })),
                      ]}
                    />
                  </Field>
                  <Field label="批改要求">
                    <Select
                      aria-label="弹窗批改要求"
                      value={quickPromptTemplateId}
                      disabled={quickGradeMutation.isPending}
                      options={quickPromptOptions}
                      onValueChange={(val) => setQuickPromptOverride(val)}
                    />
                    {gradeTemplatesQuery.isError && (
                      <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[var(--verdict-wrong)]">
                        <span>自定义模板列表加载失败</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => void gradeTemplatesQuery.refetch()}
                        >
                          重试
                        </Button>
                      </div>
                    )}
                  </Field>
                </div>

                <RuleChoice
                  templates={gradeTemplates}
                  selectedId={quickPromptTemplateId}
                  defaultId={effectiveDefaultGradeId}
                  onSelect={setQuickPromptOverride}
                  disabled={quickGradeMutation.isPending}
                />

                <div className="divide-y divide-[var(--border-default)]/70 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3">
                  <label className="flex cursor-pointer select-none items-start gap-2.5 py-2.5 text-xs text-[var(--ink-primary)]">
                    <Checkbox
                      aria-labelledby="quick-high-res-label"
                      disabled={quickGradeMutation.isPending}
                      checked={quickHighRes}
                      onCheckedChange={(v) => setQuickHighResOverride(Boolean(v))}
                      className="mt-0.5"
                    />
                    <span>
                      <span id="quick-high-res-label" className="font-medium">
                        高清原卷识别
                      </span>
                      <span className="ml-1.5 text-[11px] text-[var(--ink-muted)]">
                        看清复杂连笔手写与几何图形
                      </span>
                    </span>
                  </label>

                  <label className="flex cursor-pointer select-none items-start gap-2.5 py-2.5 text-xs text-[var(--ink-primary)]">
                    <Checkbox
                      aria-labelledby="quick-solve-label"
                      disabled={quickGradeMutation.isPending}
                      checked={quickSolveBeforeGrade}
                      onCheckedChange={(v) => setQuickSolveOverride(Boolean(v))}
                      className="mt-0.5"
                    />
                    <span>
                      <span id="quick-solve-label" className="font-medium">
                        先独立求解，再统一评分
                      </span>
                      <span className="ml-1.5 text-[11px] text-[var(--ink-muted)]">
                        无参考答案时生成共享标准与采分点
                      </span>
                    </span>
                  </label>

                  <label className="flex cursor-pointer select-none items-start gap-2.5 py-2.5 text-xs text-[var(--ink-primary)]">
                    <Checkbox
                      aria-labelledby="quick-recheck-label"
                      disabled={quickGradeMutation.isPending}
                      checked={quickRecheckMode === 'smart'}
                      onCheckedChange={(v) => setQuickRecheckOverride(v ? 'smart' : 'off')}
                      className="mt-0.5"
                    />
                    <span>
                      <span id="quick-recheck-label" className="font-medium">
                        高分题与存疑题自动复核
                      </span>
                      <span className="ml-1.5 text-[11px] text-[var(--ink-muted)]">
                        二次独立核验并标出分歧供教师裁定
                      </span>
                    </span>
                  </label>
                </div>
              </div>
            )}
          </div>
        </form>
      </ModalDialog>

      <BatchDeleteDialog management={batchManagement} />
    </div>
  );
}
