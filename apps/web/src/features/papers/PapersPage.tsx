import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Plus,
  FileCode2,
  Search,
  Sparkles,
  Upload,
  X,
  ArrowRight,
  Clock,
  RotateCw,
  Trash2,
  ClipboardCheck,
  AlertCircle,
  CheckCircle2,
  FileText,
} from 'lucide-react';
import { DOCX_MIME, type Paper } from '@hongbi/schema';
import { api, type SearchMode } from '@/lib/api';
import {
  buildPromptSelectOptions,
  resolveEffectiveDefaultPromptId,
} from '@/lib/prompts';
import {
  extractClipboardImageFiles,
  fileToBase64,
  isDocxFile,
  mergeReorderedItems,
  prepareUploadPayloads,
  stripExtension,
} from '@/lib/files';
import {
  formatDateTime,
  formatScore,
  getPaperStatusMeta,
  getQuestionKindLabel,
} from '@/lib/format';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { MathText } from '@/components/MathText';
import { QuestionFigure } from '@/components/QuestionFigure';
import { CompactTaskProgress, resolveTaskStartedAt } from '@/components/TaskProgressPanel';
import { StaggerItem, StaggerList } from '@/components/ui/motion';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  DialogActionBar,
  Input,
  ModalDialog,
  Select,
} from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Skeleton, Switch } from '@/components/ui/controls';
import { parseEnumParam, parseSearchParam, patchSearchParams } from '@/lib/urlState';
import { useToast } from '@/app/providers';

type PapersTab = 'papers' | 'search';
const PAPERS_TABS: readonly PapersTab[] = ['papers', 'search'];

export function PapersPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { push } = useToast();

  const sourceInputRef = useRef<HTMLInputElement>(null);
  const answerInputRef = useRef<HTMLInputElement>(null);
  const docxInputRef = useRef<HTMLInputElement>(null);
  const answerDocxInputRef = useRef<HTMLInputElement>(null);
  const createPaperPendingRef = useRef(false);
  const prevPaperStatusesRef = useRef<Map<string, Paper['status']> | null>(null);

  const tab = parseEnumParam(searchParams.get('tab'), PAPERS_TABS, 'papers');
  const setTab = (next: PapersTab) => {
    patchSearchParams(setSearchParams, { tab: next === 'papers' ? null : next });
  };
  const [createOpen, setCreateOpen] = useState(false);
  const [createMode, setCreateMode] = useState<'visual' | 'docx'>('visual');
  const [createTitleError, setCreateTitleError] = useState<string>();
  const [createSourceError, setCreateSourceError] = useState<string>();
  const [createFormError, setCreateFormError] = useState<string>();
  const [title, setTitle] = useState('');
  const [subject, setSubject] = useState('');
  const [promptTemplateOverride, setPromptTemplateOverride] = useState<string | null>(null);
  const [sourceFiles, setSourceFiles] = useState<File[]>([]);
  const [answerFiles, setAnswerFiles] = useState<File[]>([]);
  const [docxFile, setDocxFile] = useState<File | null>(null);
  const [answerDocxFile, setAnswerDocxFile] = useState<File | null>(null);
  const [docxUseAi, setDocxUseAi] = useState(true);
  const [sourceDragOver, setSourceDragOver] = useState(false);
  const [docxDragOver, setDocxDragOver] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null);
  const [sourceFilter, setSourceFilter] = useState<'all' | 'library' | 'draft'>('all');

  // 题库检索状态（支持零配置智能语义 / 聊天模型 AI 精排 / 中文模糊关键词）
  const [searchMode, setSearchMode] = useState<SearchMode>('hybrid');
  const searchInput = parseSearchParam(searchParams.get('q'));
  const setSearchInput = (val: string) => {
    patchSearchParams(setSearchParams, { q: val.trim() ? val : null });
  };
  const [searchResults, setSearchResults] = useState<Awaited<ReturnType<typeof api.searchQuestions>> | null>(
    null,
  );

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

  const handleIncomingVisualFiles = (list: File[]) => {
    const docxHit = list.find((f) => isDocxFile(f));
    if (docxHit) {
      setCreateMode('docx');
      handlePickDocxFile(docxHit);
      push(`已检测到 Word 试卷「${docxHit.name}」，自动切换至 Word (.docx) 原生直导模式`, 'info');
      return;
    }
    if (list.length) {
      setSourceFiles((prev) => [...prev, ...list]);
      setCreateSourceError(undefined);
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
    mutationFn: async () => {
      if (!sourceFiles.length) throw new Error('请上传至少 1 份空白试卷 PDF 或图片');
      const combinedFiles = [...sourceFiles, ...answerFiles];
      const combinedPayloads = await prepareUploadPayloads(combinedFiles);
      const sources = combinedPayloads.slice(0, sourceFiles.length);
      const answers = combinedPayloads.slice(sourceFiles.length);
      const omitPromptTemplate = extractTemplatesQuery.isError && promptTemplateOverride === null;
      return api.createPaper({
        title: title.trim(),
        subject: subject.trim(),
        ...(omitPromptTemplate ? {} : { promptTemplateId: promptTemplateId || null }),
        sourceFiles: sources,
        answerFiles: answers,
      });
    },
    onSuccess: (created) => {
      // 乐观置顶新创建的试卷卡片，停留在列表页实时追踪进度，不再强制切入详情空白等待页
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
    },
  });

  const importDocxMutation = useMutation({
    mutationFn: async () => {
      if (!docxFile) throw new Error('请选择一份 Word (.docx) 试卷文件');
      if (docxFile.size === 0 || docxFile.size > 15_000_000) {
        throw new Error('Word (.docx) 文件为空或超过 15 MB 限制');
      }
      if (answerDocxFile && (answerDocxFile.size === 0 || answerDocxFile.size > 15_000_000)) {
        throw new Error('参考答案 Word (.docx) 文件为空或超过 15 MB 限制');
      }
      const docxData = await fileToBase64(docxFile);
      const answerDocx = answerDocxFile
        ? { name: answerDocxFile.name, data: await fileToBase64(answerDocxFile) }
        : null;
      const omitPromptTemplate = extractTemplatesQuery.isError && promptTemplateOverride === null;
      return api.importDocxPaper({
        title: title.trim() || undefined,
        subject: subject.trim(),
        docx: { name: docxFile.name, data: docxData },
        answerDocx,
        useAi: docxUseAi,
        ...(docxUseAi && !omitPromptTemplate ? { promptTemplateId: promptTemplateId || null } : {}),
      });
    },
    onSuccess: (res) => {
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
      setCreateOpen(false);
      setTitle('');
      setSubject('');
      setPromptTemplateOverride(null);
      setDocxFile(null);
      setAnswerDocxFile(null);
      setCreateTitleError(undefined);
      setCreateSourceError(undefined);
      setCreateFormError(undefined);
      const s = res.stats;
      const parts = [`共 ${s.questionCount} 题`];
      if (s.mathCount > 0 || s.imageCount > 0) {
        parts.push(`解析 ${s.mathCount} 处公式、${s.imageCount} 张原图`);
      }
      if (s.notice) parts.push(s.notice);
      push(`Word 导入完成：${parts.join('，')}`, 'success');
      navigate(`/papers/${res.paper.id}`);
    },
    onError: (err) => setCreateFormError((err as Error).message),
    onSettled: () => {
      createPaperPendingRef.current = false;
    },
  });

  const isCreatePending = createMutation.isPending || importDocxMutation.isPending;

  const closeCreateDialog = () => {
    if (createPaperPendingRef.current || isCreatePending) return;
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

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deletePaper(id),
    onSuccess: () => {
      setDeleteTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      push('试卷已删除', 'info');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const promoteToLibraryMutation = useMutation({
    mutationFn: (id: string) => api.updatePaper(id, { sourceKind: 'library' }),
    onSuccess: (updated) => {
      queryClient.setQueryData<Paper[]>(['papers'], (prev) =>
        prev ? prev.map((item) => (item.id === updated.id ? { ...item, ...updated, sourceKind: 'library' } : item)) : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      push(`「${updated.title}」已转正入正式题库`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const searchMutation = useMutation({
    mutationFn: () =>
      api.searchQuestions({
        q: searchInput.trim(),
        mode: searchMode,
        limit: 30,
      }),
    onSuccess: (res) => setSearchResults(res),
    onError: (err) => push((err as Error).message, 'error'),
  });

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
  }, [papersQuery.data, push, navigate]);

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
    return papers.filter((p) => (sourceFilter === 'draft' ? p.sourceKind === 'draft' : p.sourceKind !== 'draft'));
  }, [papers, draftPapersCount, sourceFilter]);
  const paperTitleMap = useMemo(() => new Map(papers.map((p) => [p.id, p.title])), [papers]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-7 py-4">
        <div>
          <h1 className="font-display text-xl font-semibold text-[var(--ink-primary)]">试卷与题库</h1>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            上传空白试卷（可选附参考答案），自动转为可编辑电子题库，供全班反复阅卷与检索
          </p>
        </div>
        <Button variant="primary" onClick={() => setCreateOpen(true)}>
          <Plus className="h-4 w-4" />
          提取新试卷
        </Button>
      </header>

      {/* 顶部模式切换：统一 SegmentedControl 滑块 */}
      <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-canvas)] px-7 py-2.5 text-xs">
        <SegmentedControl
          aria-label="试卷库视图"
          size="md"
          value={tab}
          onValueChange={setTab}
          options={[
            {
              value: 'papers',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <FileCode2 className="h-3.5 w-3.5" />
                  已录入试卷（{papers.length}）
                </span>
              ),
            },
            {
              value: 'search',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5" />
                  题库混合语义检索 / 查重
                </span>
              ),
            },
          ]}
        />
      </div>

      <div className="flex-1 overflow-y-auto px-7 py-6">
        {tab === 'papers' ? (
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
              title="加载试卷库失败"
              description={(papersQuery.error as Error).message}
              action={
                <Button variant="secondary" onClick={() => void papersQuery.refetch()}>
                  重试
                </Button>
              }
            />
          ) : papers.length === 0 ? (
            <EmptyState
              icon={<FileCode2 className="h-7 w-7" />}
              title="还没有电子试卷"
              description="上传空白试卷（可选附参考答案），自动转为可编辑电子题库与清晰矢量配图，供全班反复阅卷与检索。"
              action={
                <Button variant="primary" onClick={() => setCreateOpen(true)}>
                  <Plus className="h-4 w-4" />
                  上传第一份试卷
                </Button>
              }
            />
          ) : (
            <div className="space-y-4">
              {draftPapersCount > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SegmentedControl
                    aria-label="试卷类型筛选"
                    size="xs"
                    value={sourceFilter}
                    onValueChange={(v) => setSourceFilter(v as 'all' | 'library' | 'draft')}
                    options={[
                      { value: 'all', label: `全部 (${papers.length})` },
                      { value: 'library', label: `正式题库 (${papers.length - draftPapersCount})` },
                      { value: 'draft', label: `待入库草稿 (${draftPapersCount})` },
                    ]}
                  />
                </div>
              )}
              <StaggerList className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
              {visiblePapers.map((p, index) => {
                const meta = getPaperStatusMeta(p.status);
                const isRunning = p.status === 'queued' || p.status === 'extracting';
                const isDraft = p.sourceKind === 'draft';
                return (
                  <StaggerItem key={p.id} index={index} className="flex">
                    <Card
                      className={`group relative flex w-full flex-col justify-between p-5 hover:border-[var(--border-strong)] hover:shadow-xs focus-within:border-[var(--brand)] focus-within:ring-2 focus-within:ring-[var(--brand)]/25 ${
                        isRunning
                          ? 'border-[var(--verdict-info-border)]/80'
                          : isDraft
                            ? 'border-[var(--verdict-review-border)]/80'
                            : ''
                      }`}
                    >
                      <div>
                        <div className="flex items-start justify-between gap-2">
                          <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                            <Link
                              to={`/papers/${p.id}`}
                              className="after:absolute after:inset-0 hover:text-[var(--brand)] focus-visible:outline-none"
                            >
                              {p.title}
                            </Link>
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

                        {isRunning && (
                          <CompactTaskProgress
                            mode="extract"
                            status={p.status}
                            progressText={p.progressText}
                            pageCount={p.pageCount}
                            startedAt={resolveTaskStartedAt(p.createdAt, p.updatedAt)}
                            className="mt-3 rounded-lg border border-[var(--verdict-info-border)]/70 bg-[var(--verdict-info-tint)]/35 px-3 py-2"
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

                      <div className="mt-4 flex items-center justify-between border-t border-[var(--border-default)] pt-3 text-[11px] text-[var(--ink-muted)]">
                        <span className="inline-flex items-center gap-1 font-mono-data">
                          <Clock className="h-3 w-3" />
                          {formatDateTime(p.createdAt)}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {isDraft && p.status === 'done' && (
                            <Button
                              size="sm"
                              variant="secondary"
                              title="将草稿卷转正纳入正式题库"
                              className="relative z-10"
                              loading={promoteToLibraryMutation.isPending && promoteToLibraryMutation.variables === p.id}
                              onClick={() => promoteToLibraryMutation.mutate(p.id)}
                            >
                              <CheckCircle2 className="h-3.5 w-3.5 text-[var(--brand)]" />
                              转正入库
                            </Button>
                          )}
                          {p.status === 'done' && (
                            <Button
                              size="sm"
                              variant="ghost"
                              title="用此试卷发起阅卷"
                              className="relative z-10"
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
                              className="relative z-10"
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
                              className="relative z-10 text-[var(--verdict-wrong)]"
                              aria-label={`删除试卷 ${p.title}`}
                              onClick={() => setDeleteTarget({ id: p.id, title: p.title })}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          )}
                          <span
                            className={`inline-flex items-center gap-1 text-xs font-medium ${
                              isRunning
                                ? 'text-[var(--verdict-info)] group-hover:text-[var(--brand)]'
                                : 'text-[var(--ink-secondary)] group-hover:text-[var(--brand)]'
                            }`}
                          >
                            {isRunning ? '查看进度' : '校对'}
                            <ArrowRight className="h-3 w-3" />
                          </span>
                        </div>
                      </div>
                    </Card>
                  </StaggerItem>
                );
              })}
              </StaggerList>
            </div>
          )
        ) : (
          <div className="mx-auto max-w-4xl space-y-4">
            <Card className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-[var(--ink-primary)]">
                  以题搜题 / 知识点查重（智能语义 + 关键词融合检索）
                </p>
                <SegmentedControl
                  aria-label="题库检索模式"
                  size="xs"
                  value={searchMode}
                  onValueChange={(m) => {
                    setSearchMode(m);
                    setSearchResults(null);
                  }}
                  options={[
                    { value: 'hybrid', label: '智能语义（免配置）' },
                    { value: 'rerank', label: 'AI 语义精排' },
                    { value: 'keyword', label: '中文关键词' },
                  ]}
                />
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!searchInput.trim()) return;
                  searchMutation.mutate();
                }}
                className="flex gap-2"
              >
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                  <Input
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder="输入题干片段、LaTeX 公式或知识点，如：二次根式化简 \\sqrt{x^2}..."
                    className="pl-9"
                  />
                </div>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={!searchInput.trim()}
                  loading={searchMutation.isPending}
                >
                  检索题库
                </Button>
              </form>
            </Card>

            {searchResults === null ? (
              <p className="py-12 text-center text-xs text-[var(--ink-muted)]">
                输入题目文本、公式片段或知识点并点击「检索题库」开始查重与相似题搜索（智能语义默认使用本地免配置向量 + 中文模糊检索；无需单独配置外接向量引擎）。
              </p>
            ) : searchResults.length === 0 ? (
              <p className="py-12 text-center text-xs text-[var(--ink-muted)]">未检索到匹配的题目。</p>
            ) : (
              <div className="space-y-3">
                {searchResults.map((q) => (
                  <Card key={q.id} className="p-4 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono-data font-bold">第 {q.no} 题</span>
                        <Badge tone="neutral">{getQuestionKindLabel(q.kind)}</Badge>
                        <Badge tone="neutral">{formatScore(q.maxScore)} 分</Badge>
                        {paperTitleMap.get(q.paperId) && (
                          <Badge tone="info">{paperTitleMap.get(q.paperId)}</Badge>
                        )}
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => navigate(`/papers/${q.paperId}?q=${q.id}`)}
                      >
                        打开原卷
                        <ArrowRight className="h-3 w-3" />
                      </Button>
                    </div>
                    <div className="text-sm text-[var(--ink-primary)]">
                      <MathText text={q.stemLatex} />
                    </div>
                    <QuestionFigure
                      imageUrl={q.figureImageKey ? api.paperQuestionFigureUrl(q.paperId, q.id) : null}
                      svg={q.figureSvg}
                      mode={q.figureMode}
                      caption={q.figureCaption}
                    />
                    {q.knowledgePoints.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-1">
                        {q.knowledgePoints.map((kp) => (
                          <span
                            key={kp}
                            className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] text-[var(--ink-secondary)]"
                          >
                            #{kp}
                          </span>
                        ))}
                      </div>
                    )}
                  </Card>
                ))}
              </div>
            )}
          </div>
        )}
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
            ? '直接解析 Word 公式（OMML → LaTeX）与内嵌高清配图，无需转 PDF 或视觉识别；支持 AI 纯文本智能结构化或本地零消耗拆题。'
            : '支持空白试卷 PDF 或扫描图；可选一并上传参考答案。拖入或选择 .docx 文件将自动切换至 Word 直导模式。'
        }
        widthClass="max-w-3xl"
        footer={
          <DialogActionBar error={createFormError}>
            <Button variant="secondary" disabled={isCreatePending} onClick={closeCreateDialog}>
              取消
            </Button>
            <Button
              type="submit"
              form="create-paper-form"
              variant="primary"
              loading={isCreatePending}
            >
              {createMode === 'docx' ? '一键解析并导入题库' : '上传并开始提取 LaTeX'}
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="create-paper-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (createPaperPendingRef.current) return;
            if (createMode === 'docx') {
              const sourceError = docxFile ? undefined : '请选择一份 Word (.docx) 试卷文件';
              setCreateTitleError(undefined);
              setCreateSourceError(sourceError);
              setCreateFormError(undefined);
              if (sourceError) {
                window.setTimeout(() => document.getElementById('paper-docx-picker')?.focus(), 0);
                return;
              }
              createPaperPendingRef.current = true;
              importDocxMutation.mutate();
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
            // 同步锁定：同一帧内的第二次 requestSubmit / paste 也不能穿透。
            createPaperPendingRef.current = true;
            createMutation.mutate();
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
                className={`rounded-lg border border-dashed p-3.5 space-y-2.5 transition-colors ${
                  docxDragOver
                    ? 'border-[var(--brand)] bg-[var(--brand-tint)]/45'
                    : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]'
                }`}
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
                  <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-xs">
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
                      className="rounded p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--verdict-wrong)] cursor-pointer"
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
              <div className="rounded-lg border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5 space-y-2">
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
                  <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-xs">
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

              {/* AI 纯文本结构化 / 本地零消耗双轨开关 */}
              <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 px-3.5 py-2.5">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-[var(--ink-primary)]">
                    使用 AI 智能结构化（纯文本极低消耗，未配引擎自动切本地拆题）
                  </p>
                  <p className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                    {docxUseAi
                      ? '仅发送 Word 纯文本，零视觉图像消耗，自动识别层级题号、知识点与采分点。'
                      : '纯本地确定性规则秒级拆题，完全不调用任何 AI 模型（零 Token）。'}
                  </p>
                </div>
                <Switch
                  aria-label="使用 AI 智能结构化"
                  checked={docxUseAi}
                  disabled={isCreatePending}
                  onCheckedChange={setDocxUseAi}
                />
              </div>
            </>
          ) : (
            <>
              <Field label="试卷提取口径模板">
                <Select
                  aria-label="试卷提取口径模板"
                  value={promptTemplateId}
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
                className={`rounded-lg border border-dashed p-3.5 space-y-2 transition-colors ${
                  sourceDragOver
                    ? 'border-[var(--brand)] bg-[var(--brand-tint)]/45'
                    : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-[var(--ink-primary)]">
                    原试卷 PDF / 图片 *（支持拖放、Ctrl/⌘+V 贴图，或直接拖入 .docx）
                  </span>
                  <Button id="paper-source-picker" size="sm" variant="secondary" onClick={() => sourceInputRef.current?.click()}>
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
                {sourceFiles.length > 0 && (
                  <FileThumbStrip
                    files={sourceFiles}
                    onMove={(idx, delta) => {
                      const target = idx + delta;
                      if (target < 0 || target >= sourceFiles.length) return;
                      setSourceFiles((prev) => {
                        const next = [...prev];
                        [next[idx], next[target]] = [next[target], next[idx]];
                        return next;
                      });
                    }}
                    onReorderFiles={(ordered) => setSourceFiles((prev) => mergeReorderedItems(prev, ordered))}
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
              <div className="rounded-lg border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-[var(--ink-secondary)]">配套参考答案 / 解析文件（可选）</span>
                  <Button size="sm" variant="ghost" onClick={() => answerInputRef.current?.click()}>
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
                      if (list.length) setAnswerFiles((prev) => [...prev, ...list]);
                      e.target.value = '';
                    }}
                  />
                </div>
                {answerFiles.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {answerFiles.map((f, idx) => (
                      <span
                        key={`${f.name}_${idx}`}
                        className="inline-flex items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px]"
                      >
                        {f.name}
                        <button
                          type="button"
                          onClick={() => setAnswerFiles((prev) => prev.filter((_, i) => i !== idx))}
                          className="text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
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

      {/* 删除试卷二次确认（Radix AlertDialog，默认焦点在取消） */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(v) => !v && setDeleteTarget(null)}
        title={`确认删除试卷「${deleteTarget?.title ?? ''}」？`}
        description="将移除该试卷及下属全部结构化题目与向量索引（已批改的答卷结果和错题内容会保留本地快照）。"
        confirmLabel="确认永久删除"
        loading={deleteMutation.isPending}
        onConfirm={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
      />
    </div>
  );
}
