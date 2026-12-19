import { RuleChoice } from '@/features/settings/RuleChoice';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'framer-motion';
import {
  AlertCircle,
  ArrowRight,
  Camera,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  FileCode2,
  FileText,
  Layers,
  Plus,
  RotateCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { DOCX_MIME, type Paper, type PaperQuestionView, type PoolQuestionView } from '@hongbi/schema';
import { api } from '@/lib/api';
import {
  buildPromptSelectOptions,
  resolveEffectiveDefaultPromptId,
} from '@/lib/prompts';
import {
  extractClipboardImageFiles,
  fileToBase64,
  formatLimitMb,
  isDocxFile,
  MAX_SUBMISSION_BYTES,
  MAX_SUBMISSION_FILES,
  prepareSingleQuestionPhoto,
  stripExtension,
  UPLOAD_LIMIT_HINT,
  validateUploadFile,
} from '@/lib/files';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import type { UploadProgressStage } from '@/components/UploadProgressBanner';
import {
  formatDateTime,
  formatScore,
  getPaperStatusMeta,
  getQuestionKindLabel,
} from '@/lib/format';
import { matchTierBadgeClass } from '@/lib/mistakesApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { CompactTaskProgress, resolveTaskStartedAt } from '@/components/TaskProgressPanel';
import { ContentSoftSwap, StaggerItem, StaggerList, TRANSITION_SNAPPY } from '@/components/ui/motion';
import { QuestionPoolView } from './QuestionPoolWorkbench';
import { PaperActions, PaperDeleteDialog, usePaperDeletion } from './PaperDeletion';
import { BatchProgress } from './LibraryBatch';
import { refreshReferences } from './libraryCache';
import {
  WordImportDock,
  type WordImportJobPayload,
  type WordImportJobState,
} from './WordImportDock';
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
} from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Checkbox, Skeleton, Switch } from '@/components/ui/controls';
import { cn } from '@/components/ui/utils';
import { parseEnumParam, parseSearchParam, patchSearchParams } from '@/lib/urlState';
import { useToast } from '@/app/providers';

type PapersTab = 'papers' | 'pool' | 'search';
const PAPERS_TABS: readonly PapersTab[] = ['papers', 'pool', 'search'];

export function PapersPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const reducedMotion = useReducedMotion();

  const sourceInputRef = useRef<HTMLInputElement>(null);
  const answerInputRef = useRef<HTMLInputElement>(null);
  const docxInputRef = useRef<HTMLInputElement>(null);
  const answerDocxInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const photoSearchInputRef = useRef<HTMLInputElement>(null);
  const createPaperPendingRef = useRef(false);
  const paperUploadAbortRef = useRef<AbortController | null>(null);
  const [paperUploadStage, setPaperUploadStage] = useState<UploadProgressStage | null>(null);
  const prevPaperStatusesRef = useRef<Map<string, Paper['status']> | null>(null);
  const searchRequestSeqRef = useRef(0);
  const autoTriggeredInitialSearchRef = useRef(false);
  const wordImportAbortRef = useRef<AbortController | null>(null);
  const wordImportJobSeqRef = useRef(0);
  const [wordImportJob, setWordImportJob] = useState<WordImportJobState | null>(null);

  useEffect(() => () => {
    wordImportJobSeqRef.current += 1;
    wordImportAbortRef.current?.abort();
    wordImportAbortRef.current = null;
    paperUploadAbortRef.current?.abort();
    paperUploadAbortRef.current = null;
  }, []);

  const tab = parseEnumParam(searchParams.get('tab'), PAPERS_TABS, 'pool');
  const setTab = (next: PapersTab) => {
    setSelectedQuestionId(null);
    patchSearchParams(setSearchParams, { tab: next });
  };

  const [createOpen, setCreateOpen] = useState(false);
  const [basket, setBasket] = useState<Map<string, PoolQuestionView>>(() => new Map());
  const [createMode, setCreateMode] = useState<'visual' | 'docx'>('visual');
  const [createTitleError, setCreateTitleError] = useState<string>();
  const [createSourceError, setCreateSourceError] = useState<string>();
  const [createFormError, setCreateFormError] = useState<string>();
  const [title, setTitle] = useState('');
  const [subject, setSubject] = useState('');
  const [promptTemplateOverride, setPromptTemplateOverride] = useState<string | null>(null);
  const [waitingForOrder, setWaitingForOrder] = useState(false);
  const [orderFailed, setOrderFailed] = useState(false);
  const [sourceFiles, setSourceFiles] = useState<File[]>([]);
  const [answerFiles, setAnswerFiles] = useState<File[]>([]);
  const [docxFile, setDocxFile] = useState<File | null>(null);
  const [answerDocxFile, setAnswerDocxFile] = useState<File | null>(null);
  const [docxUseAi, setDocxUseAi] = useState(true);
  const [sourceDragOver, setSourceDragOver] = useState(false);
  const [docxDragOver, setDocxDragOver] = useState(false);
  const [sourceFilter, setSourceFilter] = useState<'all' | 'library' | 'draft'>('all');

  // 单一混合搜索状态（默认走 hybrid 混合检索，支持拍照搜题与重新搜索严格重置焦点）
  const searchInput = parseSearchParam(searchParams.get('q'));
  const setSearchInput = (val: string) => {
    patchSearchParams(setSearchParams, { q: val.trim() ? val : null });
  };
  const [searchRows, setSearchResults] = useState<PaperQuestionView[] | null>(null);
  const [deletedPaperIds, setDeletedPaperIds] = useState(new Set<string>());
  const [searchError, setSearchError] = useState<string | null>(null);
  const [photoSearchSummary, setPhotoSearchSummary] = useState<string | null>(null);
  const [selectedQuestionId, setSelectedQuestionId] = useState<string | null>(null);

  const handlePickDocxFile = (file: File | undefined) => {
    if (!file) return;
    if (!isDocxFile(file)) {
      setCreateSourceError('仅支持 .docx 格式的 Word 电子卷');
      return;
    }
    if (file.size === 0 || file.size > 15_000_000) {
      setCreateSourceError('Word (.docx) 文件为空或超过 15 MB 大小上限');
      return;
    }
    setDocxFile(file);
    setCreateSourceError(undefined);
    setCreateFormError(undefined);
    if (!title.trim()) {
      setTitle(stripExtension(file.name));
      setCreateTitleError(undefined);
    }
  };

  const validateIncomingPaperFiles = (
    list: File[],
    currentFiles: File[],
    otherFiles: File[],
  ): { valid: File[]; error?: string } => {
    const valid: File[] = [];
    let firstError: string | undefined;
    let totalBytes =
      currentFiles.reduce((s, f) => s + f.size, 0) + otherFiles.reduce((s, f) => s + f.size, 0);
    let totalCount = currentFiles.length + otherFiles.length;
    for (const file of list) {
      const check = validateUploadFile(file);
      if (!check.ok) {
        firstError ??= check.error;
        continue;
      }
      if (totalCount + 1 > MAX_SUBMISSION_FILES) {
        firstError ??= `单次上传最多包含 ${MAX_SUBMISSION_FILES} 个文件`;
        break;
      }
      if (totalBytes + file.size > MAX_SUBMISSION_BYTES) {
        firstError ??= `所选文件总大小超过 ${formatLimitMb(MAX_SUBMISSION_BYTES)} MB 限制，请压缩或拆分后上传`;
        continue;
      }
      totalBytes += file.size;
      totalCount += 1;
      valid.push(file);
    }
    return { valid, error: firstError };
  };

  const handleIncomingVisualFiles = (list: File[]) => {
    if (createPaperPendingRef.current) return;
    const docxHit = list.find((f) => isDocxFile(f));
    if (docxHit) {
      setWaitingForOrder(false);
      setCreateMode('docx');
      handlePickDocxFile(docxHit);
      push(`已检测到 Word 试卷「${docxHit.name}」，自动切换至 Word (.docx) 原生直导模式`, 'info');
      return;
    }
    if (!list.length) return;
    const { valid, error } = validateIncomingPaperFiles(list, sourceFiles, answerFiles);
    if (error) {
      setCreateSourceError(error);
    } else {
      setCreateSourceError(undefined);
    }
    if (valid.length) {
      setSourceFiles((prev) => [...prev, ...valid]);
      setCreateFormError(undefined);
    }
  };

  const handleIncomingAnswerFiles = (list: File[]) => {
    if (createPaperPendingRef.current || !list.length) return;
    const { valid, error } = validateIncomingPaperFiles(list, answerFiles, sourceFiles);
    if (error) {
      setCreateFormError(error);
    } else {
      setCreateFormError(undefined);
    }
    if (valid.length) {
      setAnswerFiles((prev) => [...prev, ...valid]);
    }
  };

  // 上传弹窗内支持 Ctrl/⌘+V 粘贴试卷截图
  useEffect(() => {
    if (!createOpen || createMode !== 'visual') return;
    const onPaste = (e: ClipboardEvent) => {
      if (createPaperPendingRef.current) return;
      const imgs = extractClipboardImageFiles(e.clipboardData);
      if (!imgs.length) return;
      e.preventDefault();
      setSourceFiles((prev) => [...prev, ...imgs]);
      setCreateSourceError(undefined);
      push(`已从剪贴板追加 ${imgs.length} 页试卷图`, 'success');
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [createOpen, createMode, push]);

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const papersQuery = useQuery({
    queryKey: ['papers'],
    queryFn: api.listPapers,
    refetchInterval: (query) =>
      query.state.data?.some((p) => p.status === 'queued' || p.status === 'extracting') ? 2500 : false,
  });
  const extractTemplatesQuery = useQuery({
    queryKey: ['prompt-templates', 'extract_paper'],
    queryFn: () => api.listPromptTemplates('extract_paper'),
    enabled: tab !== 'pool',
  });

  const extractTemplates = extractTemplatesQuery.data ?? [];
  const extractTemplatesLoadState = extractTemplatesQuery.isLoading
    ? 'loading'
    : extractTemplatesQuery.isError
      ? 'error'
      : 'ready';
  const effectiveDefaultExtractId = useMemo(
    () => resolveEffectiveDefaultPromptId('extract_paper', meQuery.data?.prefs, extractTemplates),
    [meQuery.data?.prefs, extractTemplates],
  );
  const promptTemplateId = promptTemplateOverride ?? effectiveDefaultExtractId;
  const extractPromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        extractTemplates,
        'extract_paper',
        effectiveDefaultExtractId,
        undefined,
        promptTemplateId,
        extractTemplatesLoadState,
      ),
    [extractTemplates, effectiveDefaultExtractId, promptTemplateId, extractTemplatesLoadState],
  );

  const createMutation = useMutation({
    mutationFn: async (sourceFiles: File[]) => {
      if (!sourceFiles.length) throw new Error('请上传至少 1 份空白试卷 PDF 或图片');
      paperUploadAbortRef.current?.abort();
      const controller = new AbortController();
      paperUploadAbortRef.current = controller;
      const combinedFiles = [...sourceFiles, ...answerFiles];
      setPaperUploadStage({ phase: 'preparing', done: 0, total: combinedFiles.length });
      const combinedPayloads = await prepareMultipartFiles(combinedFiles, {
        onProgress: (done, total) => setPaperUploadStage({ phase: 'preparing', done, total }),
      });
      if (controller.signal.aborted) {
        throw new Error('上传已取消');
      }
      const sources = combinedPayloads.slice(0, sourceFiles.length);
      const answers = combinedPayloads.slice(sourceFiles.length);
      const omitPromptTemplate = extractTemplatesQuery.isError && promptTemplateOverride === null;
      setPaperUploadStage({ phase: 'uploading', percent: 0 });
      return api.createPaper(
        {
          title: title.trim(),
          subject: subject.trim(),
          ...(omitPromptTemplate ? {} : { promptTemplateId: promptTemplateId || null }),
          sourceFiles: sources,
          answerFiles: answers,
        },
        {
          signal: controller.signal,
          onProgress: (percent) => setPaperUploadStage({ phase: 'uploading', percent }),
        },
      );
    },
    onSuccess: (created) => {
      queryClient.setQueryData<Paper[]>(['papers'], (prev) => {
        const list = prev ?? [];
        if (list.some((item) => item.id === created.id)) {
          return list.map((item) => (item.id === created.id ? created : item));
        }
        return [created, ...list];
      });
      if (prevPaperStatusesRef.current) {
        prevPaperStatusesRef.current.set(created.id, created.status);
      }
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      setCreateOpen(false);
      setTitle('');
      setSubject('');
      setPromptTemplateOverride(null);
      setSourceFiles([]);
      setAnswerFiles([]);
      push(`已上传试卷「${created.title}」，正在后台提取，可留在本页查看进度或继续上传`, 'success', {
        action: {
          label: '查看进度',
          onClick: () => navigate(`/papers/${created.id}`),
        },
      });
    },
    onError: (err) => setCreateFormError((err as Error).message),
    onSettled: () => {
      createPaperPendingRef.current = false;
      paperUploadAbortRef.current = null;
      setPaperUploadStage(null);
    },
  });

  const startWordImport = async (payload: WordImportJobPayload) => {
    const startedEpoch = getSessionEpoch();
    if (payload.docxFile.size === 0 || payload.docxFile.size > 15_000_000) {
      setCreateFormError('Word (.docx) 文件为空或超过 15 MB 限制');
      return;
    }
    if (payload.answerDocxFile && (payload.answerDocxFile.size === 0 || payload.answerDocxFile.size > 15_000_000)) {
      setCreateFormError('参考答案 Word (.docx) 文件为空或超过 15 MB 限制');
      return;
    }
    wordImportAbortRef.current?.abort();
    const controller = new AbortController();
    wordImportAbortRef.current = controller;
    const jobId = ++wordImportJobSeqRef.current;
    const isStaleOrAborted = () =>
      controller.signal.aborted ||
      wordImportJobSeqRef.current !== jobId ||
      getSessionEpoch() !== startedEpoch;

    // 非锁窗提交：立即收起弹窗让老师继续浏览题库/试卷，在页顶提供柔和进度条与取消/重试入口
    setCreateOpen(false);
    setCreateTitleError(undefined);
    setCreateSourceError(undefined);
    setCreateFormError(undefined);
    setWordImportJob({
      id: jobId,
      payload,
      status: 'running',
      startedAt: Date.now(),
    });

    try {
      const docxData = await fileToBase64(payload.docxFile);
      if (isStaleOrAborted()) return;
      const answerDocx = payload.answerDocxFile
        ? { name: payload.answerDocxFile.name, data: await fileToBase64(payload.answerDocxFile) }
        : null;
      if (isStaleOrAborted()) return;

      const res = await api.importDocxPaper({
        title: payload.title.trim() || undefined,
        subject: payload.subject.trim(),
        docx: { name: payload.docxFile.name, data: docxData },
        answerDocx,
        useAi: payload.useAi,
        ...(payload.useAi && !payload.omitPromptTemplate ? { promptTemplateId: payload.promptTemplateId || null } : {}),
        signal: controller.signal,
      });

      if (isStaleOrAborted()) return;
      wordImportAbortRef.current = null;
      queryClient.setQueryData<Paper[]>(['papers'], (prev) => {
        const list = prev ?? [];
        if (list.some((item) => item.id === res.paper.id)) {
          return list.map((item) => (item.id === res.paper.id ? res.paper : item));
        }
        return [res.paper, ...list];
      });
      if (prevPaperStatusesRef.current) {
        prevPaperStatusesRef.current.set(res.paper.id, res.paper.status);
      }
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      refreshReferences(queryClient);
      setTitle('');
      setSubject('');
      setPromptTemplateOverride(null);
      setDocxFile(null);
      setAnswerDocxFile(null);
      setWordImportJob((prev) =>
        prev && prev.id === jobId ? { ...prev, status: 'done', result: res } : prev,
      );
      const s = res.stats;
      const parts = [`共 ${s.questionCount} 题`];
      if (s.mathCount > 0 || s.imageCount > 0) {
        parts.push(`解析 ${s.mathCount} 处公式、${s.imageCount} 张原图`);
      }
      if (s.notice) parts.push(s.notice);
      push(`Word 导入完成：${parts.join('，')}`, 'success', {
        action: { label: '编辑试卷', onClick: () => navigate(`/papers/${res.paper.id}`) },
      });
    } catch (err) {
      if (
        err instanceof StaleSessionError ||
        getSessionEpoch() !== startedEpoch ||
        wordImportJobSeqRef.current !== jobId
      ) {
        if (wordImportAbortRef.current === controller) {
          wordImportAbortRef.current = null;
        }
        return;
      }
      wordImportAbortRef.current = null;
      if (controller.signal.aborted) {
        setWordImportJob((prev) =>
          prev && prev.id === jobId ? { ...prev, status: 'cancelled' } : prev,
        );
        return;
      }
      const message = (err as Error).message || 'Word 导入失败，请重试';
      setWordImportJob((prev) =>
        prev && prev.id === jobId ? { ...prev, status: 'error', error: message } : prev,
      );
      push(`Word 导入失败：${message}`, 'error');
    }
  };

  const cancelWordImport = () => {
    wordImportAbortRef.current?.abort();
    wordImportAbortRef.current = null;
    setWordImportJob((prev) => (prev && prev.status === 'running' ? { ...prev, status: 'cancelled' } : prev));
    push('已取消 Word 导入，原文件已保留可随时重试', 'info');
  };

  const retryWordImport = () => {
    if (!wordImportJob || wordImportJob.status === 'running') return;
    void startWordImport(wordImportJob.payload);
  };

  const reopenWordImportConfig = () => {
    if (!wordImportJob) return;
    const { payload } = wordImportJob;
    setCreateMode('docx');
    setTitle(payload.title);
    setSubject(payload.subject);
    setDocxFile(payload.docxFile);
    setAnswerDocxFile(payload.answerDocxFile);
    setDocxUseAi(payload.useAi);
    setPromptTemplateOverride(payload.promptTemplateId);
    setCreateTitleError(undefined);
    setCreateSourceError(undefined);
    setCreateFormError(undefined);
    setCreateOpen(true);
  };

  const isCreatePending = createMutation.isPending;
  const isWordImporting = wordImportJob?.status === 'running';

  const closeCreateDialog = () => {
    if (createPaperPendingRef.current || isCreatePending) return;
    setWaitingForOrder(false);
    setCreateOpen(false);
    setCreateTitleError(undefined);
    setCreateSourceError(undefined);
    setCreateFormError(undefined);
  };

  const retryMutation = useMutation({
    mutationFn: (id: string) => api.runPaper(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      push('已重新启动试卷结构化提取', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const promoteToLibraryMutation = useMutation({
    mutationFn: (id: string) => api.updatePaper(id, { sourceKind: 'library' }),
    onSuccess: (updated) => {
      queryClient.setQueryData<Paper[]>(['papers'], (prev) =>
        prev
          ? prev.map((item) => (item.id === updated.id ? { ...item, ...updated, sourceKind: 'library' } : item))
          : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      void queryClient.invalidateQueries({ queryKey: ['paper', updated.id] });
      push(`「${updated.title}」已转为正式试卷，题库入库状态另行管理`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const searchMutation = useMutation({
    mutationFn: async ({ query, seq }: { query: string; seq: number }) => {
      const items = await api.searchQuestions({
        q: query,
        mode: 'hybrid',
        limit: 30,
      });
      return { items, seq };
    },
    onMutate: () => {
      setSearchError(null);
      setSelectedQuestionId(null);
    },
    onSuccess: ({ items, seq }) => {
      if (seq !== searchRequestSeqRef.current) return;
      setSearchError(null);
      setSearchResults(items);
      setSelectedQuestionId(items[0]?.id ?? null);
    },
    onError: (err, variables) => {
      if (err instanceof StaleSessionError) return;
      if (variables.seq !== searchRequestSeqRef.current) return;
      const msg = (err as Error).message || '检索失败，请重试';
      setSearchResults(null);
      setSelectedQuestionId(null);
      setSearchError(msg);
      push(msg, 'error');
    },
  });

  const photoSearchMutation = useMutation({
    mutationFn: async ({ file, seq }: { file: File; seq: number }) => {
      const prepared = await prepareSingleQuestionPhoto(file);
      const recognized = await api.recognizeQuestion({ image: prepared, checkDuplicates: true });
      const queryText = [
        recognized.question.title,
        recognized.question.stemLatex,
        ...recognized.question.knowledgePoints,
      ]
        .filter(Boolean)
        .join(' ')
        .slice(0, 400);
      const items = await api.searchQuestions({
        q: queryText || recognized.question.stemLatex,
        mode: 'hybrid',
        limit: 30,
      });
      return {
        seq,
        summary: recognized.question.title || '拍照识别题目',
        queryText: recognized.question.title || queryText.slice(0, 80),
        items,
      };
    },
    onMutate: () => {
      setSearchError(null);
      setSelectedQuestionId(null);
    },
    onSuccess: (res) => {
      if (res.seq !== searchRequestSeqRef.current) return;
      setSearchError(null);
      setPhotoSearchSummary(res.summary);
      patchSearchParams(setSearchParams, { tab: 'search', q: res.queryText || null });
      setSearchResults(res.items);
      setSelectedQuestionId(res.items[0]?.id ?? null);
      push(
        res.items.length > 0
          ? `拍照识别完成，找到 ${res.items.length} 道相似题目`
          : '已识别题目，题库中暂无高度相似的原题',
        res.items.length > 0 ? 'success' : 'info',
      );
    },
    onError: (err, variables) => {
      if (err instanceof StaleSessionError) return;
      if (variables.seq !== searchRequestSeqRef.current) return;
      const msg = (err as Error).message || '拍照识别失败，请重试';
      setSearchResults(null);
      setSelectedQuestionId(null);
      setSearchError(msg);
      push(msg, 'error');
    },
  });

  const triggerTextSearch = (query: string) => {
    const seq = ++searchRequestSeqRef.current;
    autoTriggeredInitialSearchRef.current = true;
    setPhotoSearchSummary(null);
    setSearchError(null);
    setSelectedQuestionId(null);
    searchMutation.mutate({ query, seq });
  };

  // 页面挂载或刷新时若 URL 已携带 tab=search 与非空 q，自动触发一次混合检索避免空屏
  useEffect(() => {
    if (autoTriggeredInitialSearchRef.current) return;
    const trimmed = searchInput.trim();
    if (tab === 'search' && trimmed) {
      triggerTextSearch(trimmed);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, searchInput]);

  // 监听试卷提取状态迁移：仅对从 queued/extracting 转为终态的条目弹出通知，避免首屏加载误弹
  useEffect(() => {
    const list = papersQuery.data;
    if (!list) return;
    const prevMap = prevPaperStatusesRef.current;
    if (!prevMap) {
      prevPaperStatusesRef.current = new Map(list.map((p) => [p.id, p.status]));
      return;
    }
    for (const p of list) {
      const prev = prevMap.get(p.id);
      if (prev === 'queued' || prev === 'extracting') {
        if (p.status === 'done') {
          refreshReferences(queryClient);
          push(`试卷「${p.title}」提取完成，可立即进入校对`, 'success', {
            action: {
              label: '立即校对',
              onClick: () => navigate(`/papers/${p.id}`),
            },
          });
        } else if (p.status === 'failed') {
          push(`试卷「${p.title}」提取失败：${p.error || '请查看详情或重试'}`, 'error', {
            action: {
              label: '查看详情',
              onClick: () => navigate(`/papers/${p.id}`),
            },
          });
        }
      }
    }
    prevPaperStatusesRef.current = new Map(list.map((p) => [p.id, p.status]));
  }, [papersQuery.data, push, navigate, queryClient]);

  const papers = useMemo(
    () => [...(papersQuery.data ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [papersQuery.data],
  );
  const draftPapersCount = useMemo(
    () => papers.filter((p) => p.sourceKind === 'draft').length,
    [papers],
  );
  const visiblePapers = useMemo(() => {
    if (draftPapersCount === 0 || sourceFilter === 'all') return papers;
    return papers.filter((p) =>
      sourceFilter === 'draft' ? p.sourceKind === 'draft' : p.sourceKind !== 'draft',
    );
  }, [papers, draftPapersCount, sourceFilter]);
  const deletion = usePaperDeletion(visiblePapers, `${tab}-${sourceFilter}`, (id) => {
    setDeletedPaperIds((prev) => new Set(prev).add(id));
  });
  const searchResults = useMemo(
    () => searchRows?.filter((q) => !deletedPaperIds.has(q.paperId)) ?? null,
    [searchRows, deletedPaperIds],
  );
  const paperTitleMap = useMemo(() => new Map(papers.map((p) => [p.id, p.title])), [papers]);

  const activeQuestionId = useMemo(() => {
    if (!searchResults || searchResults.length === 0) return null;
    if (selectedQuestionId && searchResults.some((q) => q.id === selectedQuestionId)) {
      return selectedQuestionId;
    }
    return searchResults[0].id;
  }, [searchResults, selectedQuestionId]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = searchInput.trim();
    if (!trimmed) {
      searchInputRef.current?.focus();
      return;
    }
    patchSearchParams(setSearchParams, { tab: 'search', q: trimmed });
    triggerTextSearch(trimmed);
  };

  const handleClearSearch = () => {
    searchRequestSeqRef.current += 1;
    autoTriggeredInitialSearchRef.current = true;
    setPhotoSearchSummary(null);
    setSearchError(null);
    setSearchResults(null);
    setSelectedQuestionId(null);
    patchSearchParams(setSearchParams, { q: null });
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {tab !== 'pool' && (
        <header className="mx-auto w-full max-w-[1120px] shrink-0 px-4 pt-4 sm:px-6 sm:pt-6">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3">
              <h1 className="text-lg font-semibold text-[var(--ink-primary)]">{tab === 'search' ? '试卷查重' : '试卷'}</h1>

              <Button size="sm" variant="ghost" onClick={() => setTab(tab === 'search' ? 'papers' : 'search')}>
                {tab === 'search' ? '返回试卷' : '题干/图片查重'}
              </Button>

              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                <form onSubmit={handleSearchSubmit} className="flex w-full min-w-0 items-center gap-1.5 sm:w-88 sm:flex-initial">
                  <div className="relative min-w-0 flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
                    <Input
                      ref={searchInputRef}
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      placeholder="搜索题干、公式片段或考点…"
                      aria-label="搜索题库题目"
                      className="h-8 max-sm:min-h-[40px] pl-8 pr-9 sm:text-xs max-sm:text-[16px]"
                    />
                    {(searchInput || searchResults !== null || searchError) && (
                      <button
                        type="button"
                        aria-label="清空题库搜索"
                        onClick={handleClearSearch}
                        className="absolute right-1 top-1/2 inline-flex h-7 w-7 max-sm:min-h-[36px] max-sm:min-w-[36px] -translate-y-1/2 items-center justify-center rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  <input
                    ref={photoSearchInputRef}
                    type="file"
                    accept="image/*"
                    aria-label="上传拍照搜题图片"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file && !photoSearchMutation.isPending) {
                        const seq = ++searchRequestSeqRef.current;
                        autoTriggeredInitialSearchRef.current = true;
                        photoSearchMutation.mutate({ file, seq });
                      }
                      e.target.value = '';
                    }}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    aria-label="拍照搜题"
                    title="拍照识别在题库中查相似题"
                    loading={photoSearchMutation.isPending}
                    disabled={photoSearchMutation.isPending}
                    onClick={() => photoSearchInputRef.current?.click()}
                    className="h-8 max-sm:min-h-[40px] max-sm:min-w-[40px] px-2.5"
                  >
                    <Camera className="h-3.5 w-3.5 text-[var(--brand)]" />
                  </Button>
                  <Button
                    type="submit"
                    size="sm"
                    variant="secondary"
                    aria-label="检索题库"
                    loading={searchMutation.isPending}
                    className="h-8 max-sm:min-h-[40px] whitespace-nowrap"
                  >
                    <span className="sm:hidden">搜索</span>
                    <span className="hidden sm:inline">检索题库</span>
                  </Button>
                </form>

                <Button
                  variant="primary"
                  size="sm"
                  className="h-8 max-sm:min-h-[40px] max-sm:w-full whitespace-nowrap px-3"
                  onClick={() => setCreateOpen(true)}
                >
                  <Plus className="h-4 w-4" />
                  提取新试卷
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)]">
              <div className="flex min-h-9 items-center text-xs text-[var(--ink-secondary)]">
                {tab === 'search' ? '按题干或图片在题库中查重' : '管理试卷与筛选草稿、正式卷'}
              </div>

              {tab === 'papers' && draftPapersCount > 0 && (
                <div role="group" aria-label="试卷类型筛选" className="flex flex-wrap items-center gap-1 py-1">
                  {(
                    [
                      { value: 'all', label: `全部 (${papers.length})` },
                      { value: 'library', label: `正式试卷 (${papers.length - draftPapersCount})` },
                      { value: 'draft', label: `草稿卷 (${draftPapersCount})` },
                    ] as const
                  ).map((opt) => {
                    const active = sourceFilter === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          deletion.dialog.dismiss();
                          setSourceFilter(opt.value);
                        }}
                        className={cn(
                          'inline-flex min-h-7 max-sm:min-h-[40px] items-center rounded-[4px] border px-2.5 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                          active
                            ? 'border-[var(--brand-border)] bg-[var(--bg-surface)] text-[var(--brand-ink)]'
                            : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]',
                        )}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
        </header>
      )}

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1120px] px-4 pt-4 sm:px-6 sm:pt-5">
          <WordImportDock
            job={wordImportJob}
            onCancel={cancelWordImport}
            onRetry={retryWordImport}
            onReopenConfig={reopenWordImportConfig}
            onOpenPaper={(paperId) => navigate(`/papers/${paperId}`)}
            onDismiss={() => setWordImportJob(null)}
          />
        </div>
        <ContentSoftSwap swapKey={tab} className="mx-auto w-full max-w-[1120px] px-4 pb-4 sm:px-6 sm:pb-5">
        {tab === 'pool' ? (
          <QuestionPoolView
            papers={papers}
            initialQuery={searchInput}
            selectedMap={basket}
            setSelectedMap={setBasket}
          />
        ) : tab === 'papers' ? (
          papersQuery.isLoading ? (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
              {Array.from({ length: 6 }).map((_, i) => (
                <Card key={i} className="p-5 space-y-3">
                  <Skeleton className="h-5 w-44" />
                  <Skeleton className="h-3.5 w-28" />
                  <Skeleton className="h-8 w-full" />
                </Card>
              ))}
            </div>
          ) : papersQuery.isError ? (
            <EmptyState
              icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-wrong)]" />}
              title="加载试卷失败"
              description={(papersQuery.error as Error).message}
              action={
                <Button variant="secondary" onClick={() => void papersQuery.refetch()}>
                  重试
                </Button>
              }
            />
          ) : papers.length === 0 ? (
            <>
            <BatchProgress batch={deletion.batch} />
            <EmptyState
              icon={<FileCode2 className="h-7 w-7" />}
              title="还没有电子试卷"
              description="上传空白试卷（可选附参考答案），或直接导入 Word (.docx) 试卷，自动转为可编辑电子题库与清晰配图。"
              action={
                <Button variant="primary" onClick={() => setCreateOpen(true)}>
                  <Plus className="h-4 w-4" />
                  上传第一份试卷
                </Button>
              }
            />
            </>
          ) : (
            <>
            <PaperActions deletion={deletion} total={visiblePapers.length} />
            <StaggerList className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
              {visiblePapers.map((p, index) => {
                const meta = getPaperStatusMeta(p.status);
                const isRunning = p.status === 'queued' || p.status === 'extracting';
                const isDraft = p.sourceKind === 'draft';
                const deleting = deletion.batch.busy(p.id);
                const job = deletion.batch.byId.get(p.id);
                return (
                  <StaggerItem key={p.id} index={index} className="flex">
                    <Card
                      className={cn(
                        'group relative flex w-full flex-col justify-between p-5 hover:border-[var(--border-strong)] hover:shadow-2xs focus-within:border-[var(--brand)] focus-within:ring-2 focus-within:ring-[var(--brand)]',
                        isRunning && 'border-[var(--verdict-info-border)]',
                        !isRunning && isDraft && 'border-[var(--verdict-review-border)]',
                      )}
                    >
                      <div>
                        <div className="flex items-start justify-between gap-2">
                          <Checkbox className="relative z-10 mt-1 shrink-0 after:absolute after:-inset-2 max-sm:h-5 max-sm:w-5"
                            aria-label={`选择试卷 ${p.title}`} disabled={isRunning || deleting}
                            checked={!isRunning && deletion.ids.has(p.id)}
                            onCheckedChange={(value) => deletion.select(p.id, value === true)} />
                          <h2 className="min-w-0 flex-1 break-all font-serif text-base font-semibold text-[var(--ink-primary)]">
                            {deleting ? <span>{p.title} · {job?.state}</span> : <Link
                              to={`/papers/${p.id}`}
                              className="rounded-[3px] after:absolute after:inset-0 hover:text-[var(--brand)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                            >
                              {p.title}
                            </Link>}
                          </h2>
                          <div className="flex shrink-0 items-center gap-1">
                            {isDraft && <Badge tone="review">草稿卷</Badge>}
                            <Badge tone={meta.tone} pulse={meta.pulse}>
                              {meta.label}
                            </Badge>
                          </div>
                        </div>

                        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs">
                          {p.subject && <Badge tone="neutral">{p.subject}</Badge>}
                          {p.sourceFiles.length > 0 && p.sourceFiles.every((f) => f.mime === DOCX_MIME) ? (
                            <Badge tone="info">Word 直导</Badge>
                          ) : (
                            <Badge tone="neutral">{p.sourceFiles.length} 原卷文件</Badge>
                          )}
                          {p.pageCount > 0 && <Badge tone="neutral">{p.pageCount} 页</Badge>}
                          {p.answerFiles.length > 0 && <Badge tone="info">含参考答案</Badge>}
                        </div>

                        {job?.error && (
                          <div role="alert" className="relative z-10 mt-2 text-xs text-[var(--verdict-wrong)]">
                            {job.error}
                            {!isRunning && <Button variant="ghost" size="sm" onClick={(event) => deletion.prepare([p], event.currentTarget)}>重试删除</Button>}
                          </div>
                        )}
                        {isRunning && (
                          <CompactTaskProgress
                            mode="extract"
                            status={p.status}
                            progressText={p.progressText}
                            pageCount={p.pageCount}
                            startedAt={resolveTaskStartedAt(p.createdAt, p.updatedAt)}
                            className="mt-3 rounded-[4px] border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)] px-3 py-2"
                          />
                        )}
                        {(p.status === 'failed' || p.error) && (
                          <div className="relative z-10 mt-2.5" onClick={(e) => e.stopPropagation()}>
                            <ErrorDiagnosticPanel
                              error={p.error}
                              submissionLabel={p.title}
                              variant="inline"
                            />
                          </div>
                        )}
                      </div>

                      <div className="mt-4 flex flex-wrap items-center justify-between gap-y-2 border-t border-[var(--border-default)] pt-3 text-[11px] text-[var(--ink-muted)]">
                        <span className="inline-flex items-center gap-1 font-mono-data">
                          <Clock className="h-3 w-3" />
                          {formatDateTime(p.createdAt)}
                        </span>
                        {!deleting && <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                          {isDraft && p.status === 'done' && (
                            <Button
                              size="sm"
                              variant="secondary"
                              title="将草稿卷转为正式试卷，题目入库状态另行管理"
                              className="relative z-10 max-sm:min-h-[40px]"
                              loading={
                                promoteToLibraryMutation.isPending && promoteToLibraryMutation.variables === p.id
                              }
                              onClick={() => promoteToLibraryMutation.mutate(p.id)}
                            >
                              <CheckCircle2 className="h-3.5 w-3.5 text-[var(--brand)]" />
                              转为正式卷
                            </Button>
                          )}
                          {p.status === 'done' && (
                            <Button
                              size="sm"
                              variant="ghost"
                              title="用此试卷发起阅卷"
                              className="relative z-10 max-sm:min-h-[40px]"
                              onClick={() => navigate(`/batches?paperId=${p.id}`)}
                            >
                              <ClipboardCheck className="h-3.5 w-3.5" />
                              去阅卷
                            </Button>
                          )}
                          {p.status === 'failed' && (
                            <Button
                              size="sm"
                              variant="ghost"
                              loading={retryMutation.isPending}
                              className="relative z-10 max-sm:min-h-[40px]"
                              onClick={() => retryMutation.mutate(p.id)}
                            >
                              <RotateCw className="h-3.5 w-3.5" />
                              重试
                            </Button>
                          )}
                          {!isRunning && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="relative z-10 max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:ml-1 text-[var(--verdict-wrong)]"
                              aria-label={`删除试卷 ${p.title}`}
                              onClick={(event) => deletion.prepare([p], event.currentTarget)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          )}
                          <span
                            className={cn(
                              'inline-flex items-center gap-1 text-xs font-medium',
                              isRunning
                                ? 'text-[var(--verdict-info)] group-hover:text-[var(--brand)]'
                                : 'text-[var(--ink-secondary)] group-hover:text-[var(--brand)]',
                            )}
                          >
                            {isRunning ? '查看进度' : '校对'}
                            <ArrowRight className="h-3 w-3" />
                          </span>
                        </div>}
                      </div>
                    </Card>
                  </StaggerItem>
                );
              })}
            </StaggerList>
            </>
          )
        ) : (
          <div className="space-y-4">
            <p className="text-xs text-[var(--ink-muted)]">试卷类型筛选仅作用于试卷列表。此处的文字与图片查重搜索题库题目，可定位题目所属试卷。</p>
            {photoSearchSummary && (
              <div className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-4 py-2.5 text-xs text-[var(--ink-primary)]">
                <div>
                  <span className="font-semibold text-[var(--brand-ink)]">拍照识别：</span>
                  <span>「{photoSearchSummary}」</span>
                  {searchResults && (
                    <span className="ml-1.5 font-mono-data text-[var(--ink-secondary)]">
                      · 匹配 {searchResults.length} 道题目
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  aria-label="清除拍照搜题提示"
                  onClick={() => setPhotoSearchSummary(null)}
                  className="rounded-[4px] p-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {searchMutation.isPending || photoSearchMutation.isPending ? (
              <div className="space-y-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
                <Skeleton className="h-5 w-48" />
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
              </div>
            ) : searchError ? (
              <div
                role="alert"
                className="rounded-[6px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-6 py-8 text-center space-y-2"
              >
                <p className="text-sm font-medium text-[var(--verdict-wrong)]">题库检索失败</p>
                <p className="text-xs text-[var(--ink-secondary)]">{searchError}</p>
                {searchInput.trim() && (
                  <div className="pt-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => triggerTextSearch(searchInput.trim())}
                    >
                      重试检索
                    </Button>
                  </div>
                )}
              </div>
            ) : searchResults === null ? (
              <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-12 text-center">
                <p className="text-sm font-medium text-[var(--ink-primary)]">在上方搜索框输入题干、公式片段或考点</p>
                <p className="mt-1 text-xs text-[var(--ink-muted)]">
                  亦可点击右侧相机图标拍照搜题，快速在题库中查重与定位相似原题。
                </p>
              </div>
            ) : searchResults.length === 0 ? (
              <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-12 text-center text-xs text-[var(--ink-muted)]">
                未检索到匹配的题目，可尝试缩短关键词或拍照搜题。
              </div>
            ) : (
              <ul
                aria-label="题库检索结果"
                className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] divide-y divide-[var(--border-default)]"
              >
                {searchResults.map((q) => {
                  const focused = q.id === activeQuestionId;
                  const hasFigure = Boolean(q.figureImageKey || q.figureSvg);
                  return (
                    <li
                      key={q.id}
                      data-question-id={q.id}
                      data-focused={focused ? 'true' : undefined}
                      onClick={() => setSelectedQuestionId(q.id)}
                      className={cn(
                        'relative px-5 py-4 space-y-2.5 transition-colors',
                        focused ? 'bg-[var(--brand-tint)]' : 'hover:bg-[var(--bg-subtle)]',
                      )}
                    >
                      <button
                        type="button"
                        aria-current={focused ? 'true' : undefined}
                        aria-label={`选中第 ${q.no} 题`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedQuestionId(q.id);
                        }}
                        className="absolute inset-0 z-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)]"
                      />
                      {focused && (
                        <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 z-10 w-[3px] bg-[var(--brand)]" />
                      )}
                      <div className="relative z-10 pointer-events-none flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono-data font-bold text-[var(--ink-primary)]">第 {q.no} 题</span>
                          <Badge tone="neutral">{getQuestionKindLabel(q.kind)}</Badge>
                          <Badge tone="neutral">{formatScore(q.maxScore)} 分</Badge>
                          {paperTitleMap.get(q.paperId) && (
                            <Badge tone="info">{paperTitleMap.get(q.paperId)}</Badge>
                          )}
                          {q.matchMeta && (
                            <span
                              className={cn(
                                'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 font-mono-data text-[11px] font-medium leading-4',
                                matchTierBadgeClass(q.matchMeta.tier),
                              )}
                            >
                              {q.matchMeta.label} {q.matchMeta.score}%
                            </span>
                          )}
                        </div>
                        <Button
                          size="sm"
                          variant="secondary"
                          className="pointer-events-auto relative z-10 max-sm:min-h-[40px]"
                          onClick={(e) => {
                            e.stopPropagation();
                            navigate(`/papers/${q.paperId}?q=${q.id}`);
                          }}
                        >
                          打开原卷
                          <ArrowRight className="h-3 w-3" />
                        </Button>
                      </div>
                      <div className="relative z-10" onClick={(e) => e.stopPropagation()}>
                        <CompositeQuestionView
                          paperId={q.paperId}
                          paperQuestionId={q.id}
                          questionId={q.questionId}
                          stemLatex={q.stemLatex}
                          figureImageUrl={
                            hasFigure && q.figureImageKey
                              ? api.paperQuestionFigureUrl(q.paperId, q.id, q.figureImageKey)
                              : null
                          }
                          figureSvg={q.figureSvg}
                          figureMode={q.figureMode}
                          figureKind={q.figureKind}
                          figureCaption={q.figureCaption}
                          structuredOptions={q.structuredOptions}
                          optionsJson={q.optionsJson}
                          optionLayout={q.optionLayout}
                          parts={q.parts}
                        />
                      </div>
                      {q.knowledgePoints.length > 0 && (
                        <div className="relative z-10 pointer-events-none flex flex-wrap gap-1 pt-0.5">
                          {q.knowledgePoints.map((kp) => (
                            <span
                              key={kp}
                              className="rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--ink-secondary)]"
                            >
                              #{kp}
                            </span>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
        </ContentSoftSwap>
      </div>

      {/* 上传新试卷提取 / Word 原生直导弹窗 */}
      <ModalDialog
        open={createOpen}
        preventClose={isCreatePending}
        onOpenChange={(open) => {
          if (open) setCreateOpen(true);
          else closeCreateDialog();
        }}
        title={createMode === 'docx' ? 'Word (.docx) 原生直导试卷' : '上传试卷进行高保真 LaTeX 提取'}
        description={
          createMode === 'docx'
            ? '直接解析 Word 公式（OMML → LaTeX）与内嵌高清配图，无需转 PDF 或视觉识别；支持 AI 智能结构化或本地快速拆题。'
            : '支持空白试卷 PDF 或扫描图；可选一并上传参考答案。拖入或选择 .docx 文件将自动切换至 Word 直导模式。'
        }
        widthClass="max-w-3xl"
        footer={
          <div className="w-full space-y-2.5">
            <UploadProgressBanner
              stage={paperUploadStage}
              ariaLabel="试卷上传进度"
              slot="paper-upload-progress"
              onCancel={
                paperUploadStage
                  ? () => {
                      paperUploadAbortRef.current?.abort();
                    }
                  : undefined
              }
            />
            <DialogActionBar error={createFormError}>
              <Button variant="secondary" disabled={isCreatePending} onClick={closeCreateDialog}>
                取消
              </Button>
              <Button
                type="submit"
                form="create-paper-form"
                variant="primary"
                loading={isCreatePending || (waitingForOrder && !orderFailed)}
                disabled={waitingForOrder}
              >
                {waitingForOrder ? (orderFailed ? '排页失败，未提交' : '等待页序确认…') : createMode === 'docx' ? '一键解析并导入题库' : '上传并开始提取 LaTeX'}
              </Button>
            </DialogActionBar>
          </div>
        }
      >
        <form
          id="create-paper-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (createPaperPendingRef.current || waitingForOrder) return;
              if (createMode === 'docx') {
              const sourceError = docxFile ? undefined : '请选择一份 Word (.docx) 试卷文件';
              setCreateTitleError(undefined);
              setCreateSourceError(sourceError);
              setCreateFormError(undefined);
              if (sourceError || !docxFile) {
                window.setTimeout(() => document.getElementById('paper-docx-picker')?.focus(), 0);
                return;
              }
              if (isWordImporting) {
                setCreateFormError('当前已有 Word 导入任务正在后台进行，可先在顶部进度条取消后再发起新导入');
                return;
              }
              void startWordImport({
                title,
                subject,
                docxFile,
                answerDocxFile,
                useAi: docxUseAi,
                promptTemplateId: promptTemplateId || null,
                omitPromptTemplate: extractTemplatesQuery.isError && promptTemplateOverride === null,
              });
              return;
            }
            const titleError = title.trim() ? undefined : '请填写试卷名称';
            const sourceError = sourceFiles.length ? undefined : '请上传至少 1 份空白试卷 PDF 或图片';
            setCreateTitleError(titleError);
            setCreateSourceError(sourceError);
            setCreateFormError(undefined);
            if (titleError || sourceError) {
              window.setTimeout(() => {
                document.getElementById(titleError ? 'create-paper-title' : 'paper-source-picker')?.focus();
              }, 0);
              return;
            }
            setWaitingForOrder(true);
          }}
          className="space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] pb-3">
            <SegmentedControl
              aria-label="试卷导入方式"
              size="sm"
              value={createMode}
              onValueChange={(next) => {
                if (isCreatePending) return;
                setWaitingForOrder(false);
                setCreateMode(next as 'visual' | 'docx');
                setCreateSourceError(undefined);
                setCreateFormError(undefined);
              }}
              options={[
                { value: 'visual', label: 'PDF / 图片提取' },
                { value: 'docx', label: 'Word (.docx) 直导' },
              ]}
            />
            {createMode === 'docx' && (
              <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                OMML 公式 → LaTeX · 自动提取内嵌原图
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <Field
                id="create-paper-title"
                label={createMode === 'docx' ? '试卷名称（留空自动取文件名）' : '试卷名称'}
                required={createMode === 'visual'}
                error={createTitleError}
              >
                <Input
                  value={title}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    if (createTitleError) setCreateTitleError(undefined);
                  }}
                  placeholder="如：2026 春八年级下数学期中试卷"
                  autoFocus
                />
              </Field>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">学科（可选）</label>
              <Input
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="数学 / 物理"
              />
            </div>
          </div>

          {(createMode === 'visual' || docxUseAi) && (
            <div className="space-y-1">
              <Field label="试卷提取要求">
                <Select
                  aria-label="试卷提取要求"
                  value={promptTemplateId}
                  disabled={isCreatePending}
                  options={extractPromptOptions}
                  onValueChange={(val) => setPromptTemplateOverride(val)}
                />
                {extractTemplatesQuery.isError && (
                  <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[var(--verdict-wrong)]">
                    <span>自定义模板列表加载失败</span>
                    <Button size="sm" variant="ghost" onClick={() => void extractTemplatesQuery.refetch()}>
                      重试
                    </Button>
                  </div>
                )}
              </Field>

              <RuleChoice
                templates={extractTemplates}
                selectedId={promptTemplateId}
                defaultId={effectiveDefaultExtractId}
                onSelect={setPromptTemplateOverride}
                disabled={isCreatePending}
              />
            </div>
          )}

          {createMode === 'docx' ? (
            <>
              {/* Word 试卷文件选择与拖放区 */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDocxDragOver(true);
                }}
                onDragLeave={() => setDocxDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDocxDragOver(false);
                  const dropped = Array.from(e.dataTransfer.files ?? [])[0];
                  handlePickDocxFile(dropped);
                }}
                className={cn(
                  'rounded-[6px] border border-dashed p-3.5 space-y-2.5 transition-colors',
                  docxDragOver
                    ? 'border-[var(--brand)] bg-[var(--brand-tint)]'
                    : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]',
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--ink-primary)]">
                    Word 试卷文件 (.docx) *（支持拖放，单文件 ≤ 15 MB）
                  </span>
                  <Button
                    id="paper-docx-picker"
                    size="sm"
                    variant="secondary"
                    disabled={isCreatePending}
                    onClick={() => docxInputRef.current?.click()}
                  >
                    <Upload className="h-3.5 w-3.5" />
                    选择 Word 试卷
                  </Button>
                  <input
                    ref={docxInputRef}
                    type="file"
                    accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                    className="hidden"
                    onChange={(e) => {
                      handlePickDocxFile(e.target.files?.[0]);
                      e.target.value = '';
                    }}
                  />
                </div>
                {docxFile ? (
                  <div className="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-xs">
                    <div className="flex min-w-0 items-center gap-2">
                      <FileText className="h-4 w-4 shrink-0 text-[var(--brand)]" />
                      <span className="truncate font-medium text-[var(--ink-primary)]">{docxFile.name}</span>
                      <span className="shrink-0 font-mono-data text-[11px] text-[var(--ink-muted)]">
                        {(docxFile.size / 1024).toFixed(1)} KB
                      </span>
                    </div>
                    <button
                      type="button"
                      aria-label="移除 Word 试卷"
                      disabled={isCreatePending}
                      onClick={() => setDocxFile(null)}
                      className="rounded-[3px] p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--verdict-wrong)] cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <p className="text-[11px] text-[var(--ink-muted)]">
                    直接读取 Word 段落、MathType/OMML 数学公式及内嵌图片，自动绑定每题高清配图。
                  </p>
                )}
                {createSourceError && (
                  <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
                    {createSourceError}
                  </p>
                )}
              </div>

              {/* 可选配套答案 Word */}
              <div className="rounded-[6px] border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-[var(--ink-secondary)]">配套参考答案 / 解析 Word (.docx)（可选）</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={isCreatePending}
                    onClick={() => answerDocxInputRef.current?.click()}
                  >
                    <Upload className="h-3.5 w-3.5" />
                    选择答案 Word
                  </Button>
                  <input
                    ref={answerDocxInputRef}
                    type="file"
                    accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) {
                        if (!isDocxFile(f)) {
                          setCreateFormError('参考答案文件同样需为 .docx 格式');
                        } else if (f.size === 0 || f.size > 15_000_000) {
                          setCreateFormError('参考答案 Word 文件为空或超过 15 MB 限制');
                        } else {
                          setAnswerDocxFile(f);
                          setCreateFormError(undefined);
                        }
                      }
                      e.target.value = '';
                    }}
                  />
                </div>
                {answerDocxFile && (
                  <div className="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-xs">
                    <span className="truncate text-[var(--ink-primary)]">{answerDocxFile.name}</span>
                    <button
                      type="button"
                      aria-label="移除参考答案 Word"
                      disabled={isCreatePending}
                      onClick={() => setAnswerDocxFile(null)}
                      className="text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>

              {/* AI 智能结构化 / 本地快速拆题开关 */}
              <div className="flex items-center justify-between gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-[var(--ink-primary)]">
                    使用智能结构化拆题（自动识别层级题号、知识点与采分点）
                  </p>
                  <p className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                    {docxUseAi
                      ? '自动梳理小问层级、知识点标签与步骤采分点；未接入智能服务时自动回退本地规则。'
                      : '纯本地确定性规则秒级拆题，即时完成导入。'}
                  </p>
                </div>
                <Switch
                  aria-label="使用智能结构化拆题"
                  checked={docxUseAi}
                  disabled={isCreatePending}
                  onCheckedChange={setDocxUseAi}
                />
              </div>
            </>
          ) : (
            <>
              {/* 空白试卷文件（支持真正拖放 + Ctrl/⌘+V 贴图 + 拖入 .docx 自动切 Word 直导） */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setSourceDragOver(true);
                }}
                onDragLeave={() => setSourceDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setSourceDragOver(false);
                  const list = Array.from(e.dataTransfer.files ?? []);
                  handleIncomingVisualFiles(list);
                }}
                className={cn(
                  'rounded-[6px] border border-dashed p-3.5 space-y-2 transition-colors',
                  sourceDragOver
                    ? 'border-[var(--brand)] bg-[var(--brand-tint)]'
                    : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]',
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="block text-xs font-medium text-[var(--ink-primary)]">
                      原试卷 PDF / 图片 *（支持拖放、Ctrl/⌘+V 贴图，或直接拖入 .docx）
                    </span>
                    <span className="mt-0.5 block text-[11px] text-[var(--ink-muted)]">
                      {UPLOAD_LIMIT_HINT}
                    </span>
                  </div>
                  <Button
                    id="paper-source-picker"
                    className="shrink-0 max-sm:min-h-[40px]"
                    disabled={isCreatePending}
                    size="sm"
                    variant="secondary"
                    onClick={() => sourceInputRef.current?.click()}
                  >
                    <Upload className="h-3.5 w-3.5" />
                    选择原卷
                  </Button>
                  <input
                    ref={sourceInputRef}
                    type="file"
                    multiple
                    accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,.docx"
                    className="hidden"
                    onChange={(e) => {
                      const list = Array.from(e.target.files ?? []);
                      handleIncomingVisualFiles(list);
                      e.target.value = '';
                    }}
                  />
                </div>
                {createOpen && sourceFiles.length > 0 && (
                  <FileThumbStrip
                    files={sourceFiles}
                    disabled={isCreatePending}
                    onSubmitReady={waitingForOrder ? (ordered) => {
                      if (createPaperPendingRef.current) return;
                      setWaitingForOrder(false);
                      if (!title.trim()) {
                        setCreateTitleError('请填写试卷名称');
                        return;
                      }
                      createPaperPendingRef.current = true;
                      createMutation.mutate(ordered);
                    } : undefined}
                    onMove={(idx, delta) => {
                      const target = idx + delta;
                      if (target < 0 || target >= sourceFiles.length) return;
                      setSourceFiles((prev) => {
                        const next = [...prev];
                        [next[idx], next[target]] = [next[target], next[idx]];
                        return next;
                      });
                    }}
                    onSortFailedChange={setOrderFailed}
                    onUpdateFiles={setSourceFiles}
                    onRemove={(idx) => setSourceFiles((prev) => prev.filter((_, i) => i !== idx))}
                  />
                )}
                {createSourceError && (
                  <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
                    {createSourceError}
                  </p>
                )}
              </div>

              {/* 可选参考答案文件 */}
              <div className="rounded-[6px] border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-[var(--ink-secondary)]">配套参考答案 / 解析文件（可选，与原卷合计 ≤ 64 MB）</span>
                  <Button size="sm" variant="ghost" className="shrink-0 max-sm:min-h-[40px]" disabled={isCreatePending} onClick={() => answerInputRef.current?.click()}>
                    <Upload className="h-3.5 w-3.5" />
                    选择答案
                  </Button>
                  <input
                    ref={answerInputRef}
                    type="file"
                    multiple
                    accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
                    className="hidden"
                    onChange={(e) => {
                      const list = Array.from(e.target.files ?? []);
                      handleIncomingAnswerFiles(list);
                      e.target.value = '';
                    }}
                  />
                </div>
                {answerFiles.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {answerFiles.map((f, idx) => (
                      <span
                        key={`${f.name}_${idx}`}
                        className="inline-flex items-center gap-1 rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px]"
                      >
                        {f.name}
                        <button
                          type="button"
                          disabled={isCreatePending}
                          aria-label={`移除参考答案文件 ${f.name}`}
                          onClick={() => setAnswerFiles((prev) => prev.filter((_, i) => i !== idx))}
                          className="text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] rounded-[2px] cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </form>
      </ModalDialog>

      <PaperDeleteDialog deletion={deletion} />
    </div>
  );
}
