import { useBackgroundRedraw } from './useBackgroundRedraw';
import { PaperEditorFocusRail, usePaperLayout } from './PaperEditorFocusRail';
import { refreshReferences } from './libraryCache';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Link, UNSAFE_DataRouterContext, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import type { PaperDetail, PaperQuestion } from '@hongbi/schema';
import { DOCX_MIME, normalizeQuestionNo } from '@hongbi/schema';
import {
  ArrowLeft,
  Save,
  Plus,
  Download,
  PenLine,
  RotateCw,
  ClipboardCheck,
  Code2,
  Copy,
  Check,
  AlertCircle,
  Camera,
  FileCode2,
  Merge,
  ChevronDown,
  ChevronRight,
  BookOpenText,
  WifiOff,
} from 'lucide-react';
import { api } from '@/lib/api';
import { parseIdParam } from '@/lib/urlState';
import { paperTabPath } from '../bank/usePaperList';
import { StaleSessionError } from '@/lib/sessionChanges';
import {
  analyzeQuestionsMerge,
  buildQuestionOutline,
  isOutOfNaturalOrder,
  type OutlineGroupNode,
} from '@/lib/questionOutline';
import {
  paperExportApi,
  type PaperExportFormat,
  type PaperExportPreflightIssue,
  type PaperExportPreflightResponse,
} from '@/lib/paperExportApi';
import { PaperExportPreflightDialog } from './PaperExportPreflightDialog';
import {
  buildPromptSelectOptions,
  DEFAULT_EXTRACT_PROMPT_ID,
  filterTemplatesForOwner,
  resolveEffectiveDefaultPromptId,
} from '@/lib/prompts';
import { usePaperEvents } from '@/lib/sse';
import { formatScore, getPaperStatusMeta } from '@/lib/format';
import { PageViewer } from '@/components/PageViewer';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { TaskProgressPanel, resolveTaskStartedAt } from '@/components/TaskProgressPanel';
import { ContentSoftSwap } from '@/components/ui/motion';
import { Badge, Button, EmptyState, Input, ModalDialog, Select, Spinner } from '@/components/ui/primitives';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Checkbox } from '@/components/ui/controls';
import { EASE_EDITORIAL } from '@/components/ui/motion';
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

import { SOLID_FOCUS_RING } from '../paper-builder/editorFocus';
import { usePaperSourceViewer } from '../paper-builder/usePaperSourceViewer';
import { QuestionEditorPane } from '../paper-builder/QuestionEditorPane';
import { PaperDirtyRouteBlocker, type ActiveQuestionEditorHandle } from '../paper-builder/PaperDirtyRouteBlocker';
import { PaperSmartMergeDialog } from '../paper-builder/PaperSmartMergeDialog';
import { PaperPhotoCaptureDialog } from '../paper-builder/PaperPhotoCaptureDialog';
export function PaperEditorPage() {
  const { paperId } = useParams<{ paperId: string }>();
  const [searchParams] = useSearchParams();
  const papersPath = paperTabPath('papers', parseIdParam(searchParams.get('classId')));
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
    | { kind: 'split_question'; open: () => void }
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
  const source = usePaperSourceViewer(paperId, paper?.pageCount);
  const { page, setPage, showSourceViewer, narrowPane, setNarrowPane } = source;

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
  const partCount = questions.reduce((sum, q) => sum + (q.parts?.length || 1), 0);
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
      Boolean(paper && paper.pageCount > 0 && !source.unavailable) &&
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
                onClick={() => navigate(papersPath)}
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
    if (action.kind === 'split_question') return action.open();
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
            to={papersPath}
            aria-label="返回试卷"
            onClick={(e) => {
              if (activeEditorHandleRef.current?.isDirty()) {
                e.preventDefault();
                setPendingDirtyAction({ kind: 'navigate', to: papersPath });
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
                  ? `共 ${outline.parentGroupCount} 大题 / ${partCount} 小问 · 全卷总分 ${formatScore(outline.totalScore)} 分`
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
              {hasVisualSourcePanel && source.toggle}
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
                      <PenLine className="h-3.5 w-3.5 text-[var(--verdict-info)]" />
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
                    onClick={() => navigate(papersPath)}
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
                  onBack={() => navigate(papersPath)}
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
              onBack={() => navigate(papersPath)}
            />
          </div>
        )
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-narrow-pane={narrowPane}>
          {source.notice}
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
                    onImageAvailability={source.onImageAvailability}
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
                      共 {outline.parentGroupCount} 大题 / {partCount} 小问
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
                                  ? 'border-[var(--brand)] bg-[var(--bg-surface)] font-semibold text-[var(--brand)]'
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
                                        ? 'border-[var(--brand)] bg-[var(--bg-surface)] font-semibold text-[var(--brand)]'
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
                  focusLayout={layout.focus && !source.unavailable}
                  sourceUnavailable={source.unavailable}
                  onRequestSplit={(open) => guardDirtyAction({ kind: 'split_question', open })}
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
        canRecrop={paper.pageCount > 0 && !source.unavailable}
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
              : '拆分、切换、新增题目或离开当前页面前，请选择如何处理未保存的修改。'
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
