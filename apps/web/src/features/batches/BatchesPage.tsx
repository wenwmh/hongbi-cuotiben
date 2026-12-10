import { newRequestId } from '@/lib/requestId';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Plus,
  Search,
  ClipboardCheck,
  Users,
  Sparkles,
  ArrowRight,
  Clock,
  CheckCircle2,
  AlertCircle,
  FileCode2,
  Paperclip,
  Upload,
  X,
  SlidersHorizontal,
  BookOpenText,
  Sparkle,
} from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import {
  buildPromptSelectOptions,
  resolveEffectiveDefaultPromptId,
  resolvePromptTemplateName,
} from '@/lib/prompts';
import { formatDateTime } from '@/lib/format';
import {
  extractClipboardImageFiles,
  fileToBase64,
  isDocxFile,
  mergeReorderedItems,
  prepareUploadPayloads,
  validateUploadFile,
} from '@/lib/files';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { CollapseMotion, StaggerItem, StaggerList } from '@/components/ui/motion';
import {
  Badge,
  Button,
  buttonVariants,
  Card,
  EmptyState,
  Field,
  DialogActionBar,
  Input,
  ModalDialog,
  Select,
  Textarea,
} from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Checkbox, Skeleton } from '@/components/ui/controls';
import { IconButton } from '@/components/ui/icon-button';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { parseEnumParam, parseSearchParam, patchSearchParams } from '@/lib/urlState';
import { useToast } from '@/app/providers';

type ModeFilter = 'all' | 'class' | 'free';
type StatusFilter = 'all' | 'running' | 'review' | 'done' | 'failed';

const MODE_FILTERS: readonly ModeFilter[] = ['all', 'class', 'free'];
const STATUS_FILTERS: readonly StatusFilter[] = ['all', 'running', 'review', 'done', 'failed'];

export function BatchesPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { setupBannerDismissed, dismissSetupBanner } = useWorkbenchStore();
  const refFileInputRef = useRef<HTMLInputElement>(null);

  const search = parseSearchParam(searchParams.get('q'));
  const modeFilter = parseEnumParam(searchParams.get('mode'), MODE_FILTERS, 'all');
  const statusFilter = parseEnumParam(searchParams.get('status'), STATUS_FILTERS, 'all');
  const setSearch = (val: string) => {
    patchSearchParams(setSearchParams, { q: val.trim() ? val : null });
  };
  const setModeFilter = (next: ModeFilter) => {
    patchSearchParams(setSearchParams, { mode: next === 'all' ? null : next });
  };
  const setStatusFilter = (next: StatusFilter) => {
    patchSearchParams(setSearchParams, { status: next === 'all' ? null : next });
  };
  const [createOpen, setCreateOpen] = useState(false);
  const createBatchPendingRef = useRef(false);
  const [createTitleError, setCreateTitleError] = useState<string>();
  const [createFormError, setCreateFormError] = useState<string>();
  const [quickFormError, setQuickFormError] = useState<string>();

  // 1 步快速整卷直批状态
  const [quickDragOver, setQuickDragOver] = useState(false);
  const quickDragDepthRef = useRef(0);
  const [quickFiles, setQuickFiles] = useState<File[]>([]);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickTitle, setQuickTitle] = useState('');
  const [quickProviderId, setQuickProviderId] = useState('');
  const [quickInstructions, setQuickInstructions] = useState('');
  const [quickPromptOverride, setQuickPromptOverride] = useState<string | null>(null);
  const [quickHighResOverride, setQuickHighResOverride] = useState<boolean | null>(null);
  const [quickSolveOverride, setQuickSolveOverride] = useState<boolean | null>(null);
  const [quickRecheckOverride, setQuickRecheckOverride] = useState<'off' | 'smart' | null>(null);
  const [quickOptionsExpanded, setQuickOptionsExpanded] = useState(false);
  const quickUploadedFiles = useRef(new Map<string, File[]>());
  /** 若建批成功但第二步提交答卷失败，复用已创建的 batchId 防止重试反复生成空批次 */
  const [quickCreatedBatchId, setQuickCreatedBatchId] = useState<string | null>(null);
  const quickRequestIds = useRef({ batch: newRequestId(), submission: newRequestId() });
  // Preserve the original create payload after a lost response; recover the batch before applying edits.
  const quickCreatePayload = useRef<Parameters<typeof api.createBatch>[0] | null>(null);
  const quickGradePendingRef = useRef(false);
  const quickCreatedStrategyRef = useRef<{
    promptTemplateId: string | null | undefined;
    highRes: boolean;
    solveBeforeGrade: boolean;
    recheckMode: 'off' | 'smart';
    instructions: string;
  } | null>(null);

  // 新建任务表单
  const createRequestId = useRef(newRequestId());
  useEffect(() => {
    if (createOpen) createRequestId.current = newRequestId();
  }, [createOpen]);
  const [title, setTitle] = useState('');
  const [classId, setClassId] = useState('');
  const [paperId, setPaperId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [promptTemplateOverride, setPromptTemplateOverride] = useState<string | null>(null);
  const [highResOverride, setHighResOverride] = useState<boolean | null>(null);
  const [solveBeforeGradeOverride, setSolveBeforeGradeOverride] = useState<boolean | null>(null);
  const [recheckModeOverride, setRecheckModeOverride] = useState<'off' | 'smart' | null>(null);
  const [referenceText, setReferenceText] = useState('');
  const [instructions, setInstructions] = useState('');
  const [refFiles, setRefFiles] = useState<File[]>([]);

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const batchesQuery = useQuery({
    queryKey: ['batches'],
    queryFn: api.listBatches,
    refetchInterval: (query) =>
      query.state.data?.some((b) => b.counts.running > 0) ? 3000 : false,
  });
  const classesQuery = useQuery({ queryKey: ['classes'], queryFn: api.listClasses });
  const papersQuery = useQuery({ queryKey: ['papers'], queryFn: api.listPapers });
  const providersQuery = useQuery({ queryKey: ['providers'], queryFn: api.listProviders });
  const gradeTemplatesQuery = useQuery({
    queryKey: ['prompt-templates', 'grade'],
    queryFn: () => api.listPromptTemplates('grade'),
  });

  const me = meQuery.data;
  const showSetupBanner =
    Boolean(me) && !setupBannerDismissed && providersQuery.isSuccess && (providersQuery.data?.length ?? 0) === 0;
  const gradeTemplates = gradeTemplatesQuery.data ?? [];
  const gradeTemplatesLoadState = gradeTemplatesQuery.isLoading
    ? 'loading'
    : gradeTemplatesQuery.isError
      ? 'error'
      : 'ready';
  const effectiveDefaultGradeId = useMemo(
    () => resolveEffectiveDefaultPromptId('grade', me?.prefs, gradeTemplates),
    [me?.prefs, gradeTemplates],
  );
  const defaultHighRes = Boolean(me?.prefs.defaultHighRes);
  const defaultSolveBeforeGrade = Boolean(me?.prefs.defaultSolveBeforeGrade);
  const defaultRecheckMode: 'off' | 'smart' =
    me?.prefs.defaultRecheckMode === 'smart' ? 'smart' : 'off';
  const promptTemplateId = promptTemplateOverride ?? effectiveDefaultGradeId;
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
  const quickTemplateName = useMemo(
    () => resolvePromptTemplateName(gradeTemplates, quickPromptTemplateId, 'grade', gradeTemplatesLoadState),
    [gradeTemplates, quickPromptTemplateId, gradeTemplatesLoadState],
  );
  const usableClasses = useMemo(
    () => (classesQuery.data ?? []).filter((c) => !me || c.ownerId === me.id),
    [classesQuery.data, me],
  );
  const usablePapers = useMemo(
    () => (papersQuery.data ?? []).filter((p) => p.status === 'done' && (!me || p.ownerId === me.id)),
    [papersQuery.data, me],
  );
  const usableProviders = useMemo(
    () => (providersQuery.data ?? []).filter((p) => !me || p.ownerId === me.id || p.shared),
    [providersQuery.data, me],
  );

  // 支持从试卷详情页点击“用此卷发起阅卷”（/batches?paperId=xxx）直接弹出预填
  const urlPaperId = searchParams.get('paperId');
  useEffect(() => {
    if (!urlPaperId) return;
    const hit = usablePapers.find((p) => p.id === urlPaperId);
    setPaperId(urlPaperId);
    if (hit && !title) setTitle(`${hit.title} · 阅卷`);
    setCreateOpen(true);
    patchSearchParams(setSearchParams, { paperId: null });
  }, [urlPaperId, usablePapers, title, setSearchParams]);

  const classMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of classesQuery.data ?? []) map.set(c.id, c.name);
    return map;
  }, [classesQuery.data]);

  const paperMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of papersQuery.data ?? []) map.set(p.id, p.title);
    return map;
  }, [papersQuery.data]);

  const openQuickFiles = (raw: FileList | File[], append = false) => {
    const valid: File[] = [];
    const bad: string[] = [];
    for (const f of Array.from(raw)) {
      const check = validateUploadFile(f);
      if (check.ok) valid.push(f);
      else bad.push(check.error);
    }
    if (bad.length) push(`已忽略 ${bad.length} 个文件：${bad[0]}`, 'error');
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
    setQuickCreatedBatchId(null);
    quickRequestIds.current = { batch: newRequestId(), submission: newRequestId() };
    quickCreatePayload.current = null;
    quickCreatedStrategyRef.current = null;
    quickUploadedFiles.current.clear();
    setQuickFormError(undefined);
    setQuickOpen(true);
    return valid.length;
  };

  // 支持在阅卷台或快速直批弹窗中直接 Ctrl/⌘+V 粘贴截图作为试卷页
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
    mutationFn: async () => {
      const batchTitle = quickTitle.trim() || `整卷批改（${quickFiles.length}个文件）`;
      const desiredProviderId = quickProviderId || null;
      const trimmedInstructions = quickInstructions.trim();
      const omitQuickPromptTemplate = gradeTemplatesQuery.isError && quickPromptOverride === null;
      const desiredTemplateId = omitQuickPromptTemplate ? undefined : quickPromptTemplateId || null;
      // 先完成整组文件预算与 base64 校验，未通过绝不创建空批次
      const payloads = await prepareUploadPayloads(quickFiles);

      let batchId = quickCreatedBatchId;
      if (batchId) {
        // 仅 getBatch 本身确认 404 时才重建批次；其余错误及后续 runSubmission 错误均保留旧 batchId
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
                // Keep the confirmed files and the pending replacement until the next server read.
                const confirmedRevision = sub.sourceRevision ?? quickRequestIds.current.submission;
                quickUploadedFiles.current.clear();
                if (uploadedFiles) quickUploadedFiles.current.set(confirmedRevision, uploadedFiles);
                quickUploadedFiles.current.set(sourceRevision, quickFiles);
              }
              await api.runSubmission(sub.id, {
                ...(sourceRevision ? { files: payloads, sourceRevision } : {}),
                ...(labelChanged ? { label: batchTitle } : {}),
              });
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
          createdBatch = await api.createBatch(quickCreatePayload.current);
        } catch (err) {
          // Clear cached payload only on deterministic non-conflict client errors (e.g. overly long title)
          // so the user can edit fields and retry without re-sending the rejected payload.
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
      const sub = await api.createSubmission(batchId, {
        requestId: quickRequestIds.current.submission,
        label: batchTitle,
        studentId: null,
        files: payloads,
      });
      if (sub.status === 'failed') {
        await api.runSubmission(sub.id);
      }
      return { batchId, submissionId: sub.id };
    },
    onSuccess: ({ batchId, submissionId }) => {
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      setQuickOpen(false);
      setQuickFiles([]);
      setQuickInstructions('');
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
    onError: (err) => setQuickFormError((err as Error).message),
    onSettled: () => {
      quickGradePendingRef.current = false;
    },
  });

  const createMutation = useMutation({
    mutationFn: async () => {
      const uploadedRefs = refFiles.length > 0 ? await prepareUploadPayloads(refFiles) : [];
      const omitPromptTemplate = gradeTemplatesQuery.isError && promptTemplateOverride === null;
      return api.createBatch({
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
      });
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      setCreateOpen(false);
      setTitle('');
      setClassId('');
      setPaperId('');
      setPromptTemplateOverride(null);
      setHighResOverride(null);
      setSolveBeforeGradeOverride(null);
      setRecheckModeOverride(null);
      setReferenceText('');
      setInstructions('');
      setRefFiles([]);
      createRequestId.current = newRequestId();
      push(`已创建阅卷任务「${created.title}」`, 'success');
      navigate(`/batches/${created.id}`);
    },
    onError: (err) => setCreateFormError((err as Error).message),
    onSettled: () => {
      createBatchPendingRef.current = false;
    },
  });

  const resetCreateOverrides = () => {
    setPromptTemplateOverride(null);
    setHighResOverride(null);
    setSolveBeforeGradeOverride(null);
    setRecheckModeOverride(null);
  };
  const closeCreateDialog = () => {
    if (createBatchPendingRef.current) return;
    setCreateOpen(false);
    resetCreateOverrides();
    setCreateTitleError(undefined);
    setCreateFormError(undefined);
  };
  const closeQuickDialog = () => {
    if (quickGradePendingRef.current) return;
    setQuickOpen(false);
    setQuickFiles([]);
    setQuickInstructions('');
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

  const filtered = useMemo(() => {
    const list = batchesQuery.data ?? [];
    const q = search.trim().toLowerCase();
    return list
      .filter((b) => {
        if (modeFilter === 'class' && !b.classId) return false;
        if (modeFilter === 'free' && b.classId) return false;
        if (statusFilter === 'running' && b.counts.running === 0) return false;
        if (statusFilter === 'review' && b.counts.needsReview === 0) return false;
        if (statusFilter === 'failed' && b.counts.failed === 0) return false;
        if (statusFilter === 'done' && !(b.counts.total > 0 && b.counts.done === b.counts.total)) return false;
        if (q) {
          const clsName = b.classId ? (classMap.get(b.classId) ?? '') : '';
          const pName = b.paperId ? (paperMap.get(b.paperId) ?? '') : '';
          return (
            b.title.toLowerCase().includes(q) ||
            clsName.toLowerCase().includes(q) ||
            pName.toLowerCase().includes(q)
          );
        }
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [batchesQuery.data, modeFilter, statusFilter, search, classMap, paperMap]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-7 py-4">
        <div>
          <h1 className="font-display text-xl font-semibold text-[var(--ink-primary)]">阅卷台</h1>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            上传学生已作答的试卷或作业照片，直接开始批改与核对
          </p>
        </div>
        <Button variant="primary" onClick={() => setCreateOpen(true)}>
          <Plus className="h-4 w-4" />
          新建阅卷任务
        </Button>
      </header>

      {/* 筛选栏：模式 Segmented + 状态 Radix 下拉 + 弹性搜索框（1024px 工整不乱换行） */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-canvas)] px-7 py-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <SegmentedControl
            aria-label="任务模式筛选"
            value={modeFilter}
            onValueChange={setModeFilter}
            options={[
              { value: 'all', label: '全部任务' },
              { value: 'class', label: '班级任务' },
              { value: 'free', label: '自由批改' },
            ]}
          />

          <Select
            aria-label="任务状态筛选"
            size="sm"
            value={statusFilter}
            onValueChange={(v) => setStatusFilter(v as StatusFilter)}
            className="w-36"
            options={[
              { value: 'all', label: '全部状态' },
              { value: 'running', label: '批改中' },
              { value: 'review', label: '有待确认' },
              { value: 'done', label: '全部完成' },
              { value: 'failed', label: '有失败' },
            ]}
          />
        </div>

        <div className="relative min-w-[220px] flex-1 max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索任务、班级或关联试卷…"
            className="h-8 pl-8 pr-8 text-xs"
          />
          {search && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setSearch('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* 任务卡片网格 */}
      <div className="flex-1 overflow-y-auto px-7 py-6 space-y-5">
        {showSetupBanner && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-4 py-3 text-xs text-[var(--verdict-review)]">
            <div className="flex min-w-0 items-center gap-2.5">
              <Sparkles className="h-4 w-4 shrink-0" />
              <span>尚未配置 AI 引擎。选择服务商预设并填入 API Key，即可开始整卷直批。</span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button size="sm" variant="brand" onClick={() => navigate('/settings')}>
                去配置模型
              </Button>
              <IconButton
                aria-label="暂时关闭模型配置引导"
                tooltip="暂时关闭"
                onClick={dismissSetupBanner}
                className="text-[var(--verdict-review)] hover:bg-black/5"
              >
                <X className="h-3.5 w-3.5" />
              </IconButton>
            </div>
          </div>
        )}
        {/* 1 步快速整卷批改直达条（drag depth 计数防子元素闪烁） */}
        <div
          onDragEnter={(e) => {
            e.preventDefault();
            quickDragDepthRef.current += 1;
            setQuickDragOver(true);
          }}
          onDragOver={(e) => {
            e.preventDefault();
          }}
          onDragLeave={() => {
            quickDragDepthRef.current = Math.max(0, quickDragDepthRef.current - 1);
            if (quickDragDepthRef.current === 0) setQuickDragOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            quickDragDepthRef.current = 0;
            setQuickDragOver(false);
            openQuickFiles(e.dataTransfer.files);
          }}
          className={`flex flex-col gap-3 rounded-[6px] border-2 border-dashed px-5 py-4 transition-[border-color,background-color] duration-150 ${
            quickDragOver
              ? 'border-[var(--brand)] bg-[var(--brand-tint)]/75'
              : 'border-[var(--border-strong)] bg-[var(--bg-surface)]'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3.5">
              <div
                className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--brand-tint)] text-[var(--brand)] transition-transform duration-150 ${
                  quickDragOver ? '-translate-y-0.5' : ''
                }`}
              >
                <Upload className="h-5 w-5" />
              </div>
              <div>
                <p className="text-sm font-semibold text-[var(--ink-primary)]">
                  {quickDragOver
                    ? '松开以添加整卷文件'
                    : '快速整卷直批：拖入整套照片或 PDF，一次提交'}
                </p>
                <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                  支持 Ctrl/⌘+V 贴图、多页排序与智能排页；提交后直接进入批改台
                </p>
              </div>
            </div>
            <div className="relative inline-flex">
              {/* Native file input directly receives pointer/keyboard activation without label double-trigger on WebKit. */}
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
                  variant: 'brand',
                  size: 'sm',
                  className:
                    'peer-hover:bg-[var(--brand-hover)] peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--brand)]/40 peer-active:scale-[0.985]',
                })}
              >
                <Upload aria-hidden="true" className="h-3.5 w-3.5" />
                选择整套试卷文件
              </span>
            </div>
          </div>

          {/* 轻量口径与高清直批状态条（不打断拖放直批，可按需一键切换） */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)]/70 pt-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2 text-[var(--ink-secondary)]">
              <span className="inline-flex items-center gap-1">
                <BookOpenText className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                <span>当前口径：</span>
                <span className="font-medium text-[var(--ink-primary)]">{quickTemplateName}</span>
              </span>
              {gradeTemplatesQuery.isError && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-1.5 text-[11px] text-[var(--verdict-wrong)]"
                  onClick={() => void gradeTemplatesQuery.refetch()}
                >
                  重试加载模板
                </Button>
              )}
              {quickHighRes ? (
                <Badge tone="brand">
                  <Sparkle className="h-3 w-3" />
                  2400px 高清直批
                </Badge>
              ) : (
                <Badge tone="neutral">标准清晰度</Badge>
              )}
              {quickSolveBeforeGrade && <Badge tone="info">先解后批定锚</Badge>}
              {quickRecheckMode === 'smart' && <Badge tone="review">智能挑刺复核</Badge>}
            </div>
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={quickOptionsExpanded}
              onClick={() => setQuickOptionsExpanded((v) => !v)}
              className="h-6 px-2 text-[11px]"
            >
              <SlidersHorizontal className="h-3 w-3" />
              {quickOptionsExpanded ? '收起直批选项' : '调整口径 / 高清'}
            </Button>
          </div>

          <CollapseMotion open={quickOptionsExpanded}>
            <div className="grid grid-cols-1 items-center gap-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 md:grid-cols-2">
              <Field label="快速直批口径模板">
                <Select
                  aria-label="快速直批口径模板"
                  size="sm"
                  value={quickPromptTemplateId}
                  options={quickPromptOptions}
                  onValueChange={(val) => setQuickPromptOverride(val)}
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
              <label className="flex items-start gap-2 pt-3 text-xs text-[var(--ink-primary)] cursor-pointer select-none md:pt-4">
                <Checkbox
                  aria-labelledby="quick-panel-high-res-label"
                  checked={quickHighRes}
                  onCheckedChange={(v) => setQuickHighResOverride(Boolean(v))}
                  className="mt-0.5"
                />
                <span>
                  <span id="quick-panel-high-res-label" className="font-medium">高清读图（2400px）</span>
                  <span className="block text-[11px] text-[var(--ink-muted)]">
                    每窗读取 4 页，适合复杂笔迹、几何图、小指数与大考卷
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none md:col-span-2">
                <Checkbox
                  aria-labelledby="quick-panel-solve-label"
                  checked={quickSolveBeforeGrade}
                  onCheckedChange={(v) => setQuickSolveOverride(Boolean(v))}
                  className="mt-0.5"
                />
                <span>
                  <span id="quick-panel-solve-label" className="font-medium">先独立求解，再统一评分</span>
                  <span className="block text-[11px] text-[var(--ink-muted)]">
                    无参考答案时生成共享标准与采分点，减少学生错解误导
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none md:col-span-2">
                <Checkbox
                  aria-labelledby="quick-panel-recheck-label"
                  checked={quickRecheckMode === 'smart'}
                  onCheckedChange={(v) => setQuickRecheckOverride(v ? 'smart' : 'off')}
                  className="mt-0.5"
                />
                <span>
                  <span id="quick-panel-recheck-label" className="font-medium">高分题与存疑题自动复核</span>
                  <span className="block text-[11px] text-[var(--ink-muted)]">
                    独立复核解答题、≥6 分题与存疑题；有分歧时提示教师一键裁定
                  </span>
                </span>
              </label>
            </div>
          </CollapseMotion>

        </div>

        {batchesQuery.isLoading ? (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <Card key={i} className="p-5 space-y-3">
                <div className="flex justify-between gap-2">
                  <Skeleton className="h-5 w-44" />
                  <Skeleton className="h-5 w-16" />
                </div>
                <Skeleton className="h-3.5 w-32" />
                <div className="flex justify-between pt-3 border-t border-[var(--border-default)]">
                  <Skeleton className="h-4 w-24" />
                  <Skeleton className="h-4 w-20" />
                </div>
              </Card>
            ))}
          </div>
        ) : batchesQuery.isError ? (
          <EmptyState
            icon={<ClipboardCheck className="h-6 w-6 text-[var(--verdict-wrong)]" />}
            title="加载任务列表失败"
            description={(batchesQuery.error as Error).message}
            action={
              <Button variant="secondary" onClick={() => void batchesQuery.refetch()}>
                重试
              </Button>
            }
          />
        ) : filtered.length === 0 ? (
          search || modeFilter !== 'all' || statusFilter !== 'all' ? (
            <EmptyState
              icon={<Search className="h-6 w-6" />}
              title="没有匹配的阅卷任务"
              description="尝试调整筛选条件或清空搜索关键词。"
              action={
                <Button
                  variant="secondary"
                  onClick={() => {
                    setSearch('');
                    setModeFilter('all');
                    setStatusFilter('all');
                  }}
                >
                  清除全部筛选
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon={<ClipboardCheck className="h-6 w-6" />}
              title="还没有阅卷任务"
              description="可直接拖拽试卷至上方「快速整卷直批」，或点击右上角新建班级/标准试卷阅卷任务。"
              action={
                <Button variant="primary" onClick={() => setCreateOpen(true)}>
                  <Plus className="h-4 w-4" />
                  新建首个阅卷任务
                </Button>
              }
            />
          )
        ) : (
          <StaggerList className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
            {filtered.map((batch, index) => {
              const clsName = batch.classId ? classMap.get(batch.classId) : null;
              const pName = batch.paperId ? paperMap.get(batch.paperId) : null;
              const c = batch.counts;
              const runningPercent =
                c.running > 0
                  ? Math.min(95, Math.max(12, Math.round((c.done / Math.max(1, c.total)) * 100)))
                  : 100;
              return (
                <StaggerItem key={batch.id} index={index} className="flex">
                  <Card
                    className={`group relative flex w-full flex-col justify-between p-5 hover:border-[var(--border-strong)] hover:shadow-xs focus-within:border-[var(--brand)] focus-within:ring-2 focus-within:ring-[var(--brand)]/25 ${
                      c.running > 0 ? 'border-[var(--verdict-info-border)]/80' : ''
                    }`}
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <h2 className="line-clamp-2 font-display text-base font-semibold text-[var(--ink-primary)] group-hover:text-[var(--brand)]">
                          <Link
                            to={`/batches/${batch.id}`}
                            className="after:absolute after:inset-0 focus:outline-none"
                          >
                            {batch.title}
                          </Link>
                        </h2>
                        <Badge tone={batch.classId ? 'info' : 'neutral'} className="shrink-0">
                          {batch.classId ? (
                            <span className="inline-flex items-center gap-1">
                              <Users className="h-3 w-3" />
                              {clsName ?? '班级任务'}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1">
                              <Sparkles className="h-3 w-3" />
                              自由批改
                            </span>
                          )}
                        </Badge>
                      </div>

                      <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs">
                        {pName ? (
                          <Badge tone="info">
                            <FileCode2 className="h-3 w-3" />
                            试卷：{pName}
                          </Badge>
                        ) : batch.referenceFiles.length > 0 || batch.referenceText ? (
                          <Badge tone="neutral">已附参考答案</Badge>
                        ) : (
                          <Badge tone="neutral">AI 自主求解批改</Badge>
                        )}
                        {batch.highRes && <Badge tone="brand">2400px 高清</Badge>}
                        {batch.solveBeforeGrade &&
                          !batch.paperId &&
                          !batch.referenceText.trim() &&
                          batch.referenceFiles.length === 0 && <Badge tone="info">先解后批定锚</Badge>}
                        {batch.recheckMode === 'smart' && <Badge tone="review">智能挑刺复核</Badge>}
                        {batch.published && <Badge tone="correct">已发布成绩</Badge>}
                      </div>

                      <div className="mt-3 flex flex-wrap items-center gap-2.5 font-mono-data text-[11px]">
                        <span className="text-[var(--ink-secondary)]">共 {c.total} 份</span>
                        {c.running > 0 && <span className="text-[var(--verdict-info)]">批改中 {c.running}</span>}
                        {c.done > 0 && (
                          <span className="inline-flex items-center gap-0.5 text-[var(--verdict-correct)]">
                            <CheckCircle2 className="h-3 w-3" />
                            完成 {c.done}
                          </span>
                        )}
                        {c.needsReview > 0 && (
                          <span className="inline-flex items-center gap-0.5 text-[var(--verdict-review)]">
                            <AlertCircle className="h-3 w-3" />
                            待确认 {c.needsReview} 题
                          </span>
                        )}
                        {c.failed > 0 && <span className="text-[var(--verdict-wrong)]">失败 {c.failed}</span>}
                      </div>

                      {c.running > 0 && (
                        <div
                          data-slot="batch-running-progress"
                          className="mt-3 space-y-1.5 rounded-lg border border-[var(--verdict-info-border)]/70 bg-[var(--verdict-info-tint)]/35 px-3 py-2"
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="font-medium text-[var(--verdict-info)]">
                              后台批改进行中（已完成 {c.done}/{c.total} 份）
                            </span>
                            <span className="font-mono-data text-[10.5px] text-[var(--ink-muted)]">
                              {runningPercent}%
                            </span>
                          </div>
                          <div
                            role="progressbar"
                            aria-label={`${batch.title} 批改进度`}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={runningPercent}
                            className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--verdict-info-tint)] ring-1 ring-inset ring-[var(--verdict-info-border)]/70"
                          >
                            <div
                              className="hb-progress-shimmer h-full rounded-full bg-[var(--verdict-info)] transition-[width] duration-300 ease-[var(--ease-editorial)]"
                              style={{ width: `${runningPercent}%` }}
                            />
                          </div>
                        </div>
                      )}

                      {batch.instructions && (
                        <p className="mt-2 line-clamp-2 text-xs text-[var(--ink-muted)]">{batch.instructions}</p>
                      )}
                    </div>

                    <div className="mt-4 flex items-center justify-between border-t border-[var(--border-default)] pt-3 text-[11px] text-[var(--ink-muted)]">
                      <span className="inline-flex items-center gap-1 font-mono-data">
                        <Clock className="h-3 w-3" />
                        {formatDateTime(batch.createdAt)}
                      </span>
                      <span className="inline-flex items-center gap-1 font-medium text-[var(--ink-secondary)] group-hover:text-[var(--brand)]">
                        {c.running > 0 ? '查看进度' : '进入阅卷'}
                        <ArrowRight className="h-3.5 w-3.5" />
                      </span>
                    </div>
                  </Card>
                </StaggerItem>
              );
            })}
          </StaggerList>
        )}
      </div>

      {/* 新建任务弹窗：同时支持 关联结构化试卷 / 临时参考答案附件或文本 / 空白自由批改 */}
      <ModalDialog
        open={createOpen}
        preventClose={createMutation.isPending}
        onOpenChange={(open) => {
          if (open) setCreateOpen(true);
          else closeCreateDialog();
        }}
        title="新建阅卷任务"
        description="可关联试卷或参考答案；也可直接上传学生作业，由 AI 独立求解并批改。"
        widthClass="max-w-2xl"
        footer={
          <DialogActionBar error={createFormError}>
            <Button variant="secondary" disabled={createMutation.isPending} onClick={closeCreateDialog}>
              取消
            </Button>
            <Button
              type="submit"
              form="create-batch-form"
              variant="primary"
              loading={createMutation.isPending}
            >
              创建并进入阅卷
            </Button>
          </DialogActionBar>
        }
      >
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
            createMutation.mutate();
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

          <div className="grid grid-cols-2 gap-3">
            <Field label="归属班级（可选）">
              <Select aria-label="归属班级" value={classId} onChange={(e) => setClassId(e.target.value)}>
                <option value="">自由批改（不绑定班级）</option>
                {usableClasses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}（{c.code}）
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="关联结构化试卷（可选）">
              <Select aria-label="关联结构化试卷" value={paperId} onChange={(e) => setPaperId(e.target.value)}>
                <option value="">不关联（或事后一键回绑）</option>
                {usablePapers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                    {p.subject ? ` · ${p.subject}` : ''}
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <Field label="批改模型（可选）">
              <Select aria-label="批改模型" value={providerId} onChange={(e) => setProviderId(e.target.value)}>
                <option value="">沿用默认批改模型</option>
                {usableProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}（{p.model}）
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="批改口径模板">
              <Select
                aria-label="批改口径模板"
                value={promptTemplateId}
                options={createPromptOptions}
                onValueChange={(val) => setPromptTemplateOverride(val)}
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

          <label className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox
              aria-labelledby="create-high-res-label"
              checked={highRes}
              onCheckedChange={(v) => setHighResOverride(Boolean(v))}
              className="mt-0.5"
            />
            <span>
              <span id="create-high-res-label" className="font-medium">高清读图（2400px）</span>
              <span className="block text-[11px] text-[var(--ink-muted)]">
                每窗读取 4 页，适合复杂笔迹、几何图、小指数与大考卷
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox
              aria-labelledby="create-solve-label"
              checked={solveBeforeGrade}
              onCheckedChange={(v) => setSolveBeforeGradeOverride(Boolean(v))}
              className="mt-0.5"
            />
            <span>
              <span id="create-solve-label" className="font-medium">无参考答案时，先独立求解再统一评分</span>
              <span className="block text-[11px] text-[var(--ink-muted)]">
                首卷忽略学生笔迹生成共享标准与采分点，同批答卷复用同一评分尺度
              </span>
              {(Boolean(paperId) || Boolean(referenceText.trim()) || refFiles.length > 0) && (
                <span className="mt-0.5 block text-[11px] text-[var(--verdict-review)]">
                  当前已选择正式试卷或附加参考答案，此选项仅在无试卷且无参考答案时自动生效
                </span>
              )}
            </span>
          </label>

          <label className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox
              aria-labelledby="create-recheck-label"
              checked={recheckMode === 'smart'}
              onCheckedChange={(v) => setRecheckModeOverride(v ? 'smart' : 'off')}
              className="mt-0.5"
            />
            <span>
              <span id="create-recheck-label" className="font-medium">高分题与存疑题自动复核</span>
              <span className="block text-[11px] text-[var(--ink-muted)]">
                独立复核解答题、≥6 分题与存疑题；有分歧时提示教师裁定
              </span>
            </span>
          </label>

          <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[var(--ink-primary)]">
                临时参考答案材料（可选，PDF/图片或文本）
              </span>
              <Button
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
                  const mediaFiles: File[] = [];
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
                      mediaFiles.push(f);
                    }
                  }
                  if (mediaFiles.length) setRefFiles((prev) => [...prev, ...mediaFiles]);
                }}
              />
            </div>

            {refFiles.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {refFiles.map((f, idx) => (
                  <span
                    key={`${f.name}_${idx}`}
                    className="inline-flex items-center gap-1 rounded border border-[var(--border-default)] bg-white px-2 py-0.5 text-[11px]"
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
              rows={3}
              value={referenceText}
              onChange={(e) => setReferenceText(e.target.value)}
              placeholder="也可直接粘贴标准答案或采分要求（支持 LaTeX），留空则由模型按关联试卷或自主求解批改…"
              className="bg-white text-xs"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">附加阅卷口径（可选）</label>
            <Input
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="例如：第 19 题过程缺失但结果正确最多给一半分数"
            />
          </div>

        </form>
      </ModalDialog>

      {/* 1 步快速整卷直批确认弹窗（提交中禁止误关丢失草稿与报错） */}
      <ModalDialog
        open={quickOpen}
        preventClose={quickGradeMutation.isPending}
        onOpenChange={(open) => {
          if (open) setQuickOpen(true);
          else closeQuickDialog();
        }}
        title={`快速整卷批改（共 ${quickFiles.length} 个文件合并为 1 份整卷）`}
        description={
          quickHighRes
            ? '全部页面将作为一个整体送入 AI 批改引擎（2400px 高清原图直批 · 每窗 4 页）；可先预览并调整页序。'
            : '全部页面将作为一个整体送入 AI 批改引擎（标准模式 · ≤8 页单窗）；可先预览并调整页序。'
        }
        widthClass="max-w-3xl"
        footer={
          <DialogActionBar error={quickFormError}>
            <Button variant="secondary" disabled={quickGradeMutation.isPending} onClick={closeQuickDialog}>
              取消
            </Button>
            <Button
              type="submit"
              form="quick-grade-form"
              variant="brand"
              loading={quickGradeMutation.isPending}
              disabled={quickFiles.length === 0}
            >
              立即整卷批改（{quickFiles.length} 个文件）
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="quick-grade-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (quickGradePendingRef.current || !quickFiles.length) return;
            setQuickFormError(undefined);
            quickGradePendingRef.current = true;
            quickGradeMutation.mutate();
          }}
          className="space-y-4"
        >
          {quickFiles.length > 0 && (
            <FileThumbStrip
              files={quickFiles}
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
              onReorderFiles={(ordered) => {
                if (!quickGradePendingRef.current) setQuickFiles((prev) => mergeReorderedItems(prev, ordered));
              }}
              onRemove={(idx) => {
                if (!quickGradePendingRef.current) {
                  setQuickFiles((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));
                }
              }}
            />
          )}

          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">整卷名称</label>
              <Input
                value={quickTitle}
                disabled={quickGradeMutation.isPending}
                onChange={(e) => setQuickTitle(e.target.value)}
                placeholder="例如：八年级数学期中卷"
              />
            </div>
            <Field label="批改模型">
              <Select
                aria-label="批改模型"
                value={quickProviderId}
                disabled={quickGradeMutation.isPending}
                onChange={(e) => setQuickProviderId(e.target.value)}
              >
                <option value="">跟随个人默认模型</option>
                {usableProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}（{p.model}
                    {p.thinking && p.thinking !== 'off' ? ` · 推理:${p.thinking}` : ''}）
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="批改口径模板">
              <Select
                aria-label="弹窗批改口径模板"
                value={quickPromptTemplateId}
                disabled={quickGradeMutation.isPending}
                options={quickPromptOptions}
                onValueChange={(val) => setQuickPromptOverride(val)}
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

          <label className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox
              aria-labelledby="quick-high-res-label"
              disabled={quickGradeMutation.isPending}
              checked={quickHighRes}
              onCheckedChange={(v) => setQuickHighResOverride(Boolean(v))}
              className="mt-0.5"
            />
            <span>
              <span id="quick-high-res-label" className="font-medium">高清读图（2400px）</span>
              <span className="ml-1.5 text-[11px] text-[var(--ink-muted)]">
                每窗 4 页，复杂笔迹与几何图更清晰
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox
              aria-labelledby="quick-solve-label"
              disabled={quickGradeMutation.isPending}
              checked={quickSolveBeforeGrade}
              onCheckedChange={(v) => setQuickSolveOverride(Boolean(v))}
              className="mt-0.5"
            />
            <span>
              <span id="quick-solve-label" className="font-medium">先独立求解，再统一评分</span>
              <span className="ml-1.5 text-[11px] text-[var(--ink-muted)]">
                无参考答案时生成共享标准与采分点，减少学生错解误导
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox
              aria-labelledby="quick-recheck-label"
              disabled={quickGradeMutation.isPending}
              checked={quickRecheckMode === 'smart'}
              onCheckedChange={(v) => setQuickRecheckOverride(v ? 'smart' : 'off')}
              className="mt-0.5"
            />
            <span>
              <span id="quick-recheck-label" className="font-medium">高分题与存疑题自动复核</span>
              <span className="ml-1.5 text-[11px] text-[var(--ink-muted)]">
                独立找茬并标出分歧，供教师一键裁定
              </span>
            </span>
          </label>

          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">批改口径或补充要求（可选）</label>
            <Input
              value={quickInstructions}
              disabled={quickGradeMutation.isPending}
              onChange={(e) => setQuickInstructions(e.target.value)}
              placeholder="例如：请重点检查几何证明过程，步骤完整才给满分"
            />
          </div>

        </form>
      </ModalDialog>
    </div>
  );
}
