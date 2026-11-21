import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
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
} from 'lucide-react';
import { api, type SearchMode } from '@/lib/api';
import { extractClipboardImageFiles, mergeReorderedItems, prepareUploadPayloads } from '@/lib/files';
import { formatDateTime, formatScore, PAPER_STATUS_META, QUESTION_KIND_LABEL } from '@/lib/format';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { MathText } from '@/components/MathText';
import { SvgFigure } from '@/components/SvgFigure';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  ModalDialog,
  Spinner,
} from '@/components/ui/primitives';
import { useToast } from '@/app/providers';

export function PapersPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();

  const sourceInputRef = useRef<HTMLInputElement>(null);
  const answerInputRef = useRef<HTMLInputElement>(null);

  const [tab, setTab] = useState<'papers' | 'search'>('papers');
  const [createOpen, setCreateOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [subject, setSubject] = useState('');
  const [sourceFiles, setSourceFiles] = useState<File[]>([]);
  const [answerFiles, setAnswerFiles] = useState<File[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null);

  // 题库检索状态（支持零配置智能语义 / 聊天模型 AI 精排 / 中文模糊关键词）
  const [searchMode, setSearchMode] = useState<SearchMode>('hybrid');
  const [searchInput, setSearchInput] = useState('');
  const [searchResults, setSearchResults] = useState<Awaited<ReturnType<typeof api.searchQuestions>> | null>(
    null,
  );

  // 上传弹窗内支持 Ctrl/⌘+V 粘贴试卷截图
  useEffect(() => {
    if (!createOpen) return;
    const onPaste = (e: ClipboardEvent) => {
      const imgs = extractClipboardImageFiles(e.clipboardData);
      if (!imgs.length) return;
      e.preventDefault();
      setSourceFiles((prev) => [...prev, ...imgs]);
      push(`已从剪贴板追加 ${imgs.length} 页试卷图`, 'success');
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [createOpen, push]);

  const papersQuery = useQuery({ queryKey: ['papers'], queryFn: api.listPapers });

  const createMutation = useMutation({
    mutationFn: async () => {
      if (!sourceFiles.length) throw new Error('请上传至少 1 份空白试卷 PDF 或图片');
      const sources = await prepareUploadPayloads(sourceFiles);
      const answers = answerFiles.length ? await prepareUploadPayloads(answerFiles) : [];
      return api.createPaper({
        title: title.trim(),
        subject: subject.trim(),
        sourceFiles: sources,
        answerFiles: answers,
      });
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      setCreateOpen(false);
      setTitle('');
      setSubject('');
      setSourceFiles([]);
      setAnswerFiles([]);
      push(`已上传试卷「${created.title}」，正在后台提取高保真 LaTeX…`, 'success');
      navigate(`/papers/${created.id}`);
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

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

  const papers = useMemo(
    () => [...(papersQuery.data ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [papersQuery.data],
  );
  const paperTitleMap = useMemo(() => new Map(papers.map((p) => [p.id, p.title])), [papers]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-7 py-4">
        <div>
          <h1 className="font-display text-xl font-semibold text-[var(--ink-primary)]">试卷与题库</h1>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            独立提取整套试卷为高保真 LaTeX 与矢量重绘配图，支持 pgvector 混合语义查重与一键发起阅卷
          </p>
        </div>
        <Button variant="primary" onClick={() => setCreateOpen(true)}>
          <Plus className="h-4 w-4" />
          提取新试卷
        </Button>
      </header>

      {/* 顶部模式切换：我的试卷库 / 题库相似题检索 */}
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-default)] bg-[var(--bg-canvas)] px-7 py-2.5 text-xs">
        <button
          type="button"
          onClick={() => setTab('papers')}
          className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium cursor-pointer ${
            tab === 'papers'
              ? 'bg-[var(--bg-surface)] text-[var(--brand)] shadow-2xs ring-1 ring-[var(--border-default)]'
              : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
          }`}
        >
          <FileCode2 className="h-3.5 w-3.5" />
          已录入试卷（{papers.length}）
        </button>
        <button
          type="button"
          onClick={() => setTab('search')}
          className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium cursor-pointer ${
            tab === 'search'
              ? 'bg-[var(--bg-surface)] text-[var(--verdict-info)] shadow-2xs ring-1 ring-[var(--border-default)]'
              : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          题库混合语义检索 / 查重
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-7 py-6">
        {tab === 'papers' ? (
          papersQuery.isLoading ? (
            <div className="flex items-center justify-center py-20 text-sm text-[var(--ink-muted)]">
              <Spinner className="mr-2" />
              正在加载试卷库…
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
              title="还没有结构化试卷"
              description="上传一份空白试卷（可选附带参考答案），自动提取全部题目的高保真 LaTeX 与矢量配图，并建立向量检索索引。"
              action={
                <Button variant="primary" onClick={() => setCreateOpen(true)}>
                  <Plus className="h-4 w-4" />
                  上传第一份试卷
                </Button>
              }
            />
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
              {papers.map((p) => {
                const meta = PAPER_STATUS_META[p.status];
                return (
                  <Card
                    key={p.id}
                    onClick={() => navigate(`/papers/${p.id}`)}
                    className="group flex cursor-pointer flex-col justify-between p-5 transition-all hover:border-[var(--border-strong)] hover:shadow-xs"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <h2 className="font-display text-base font-semibold text-[var(--ink-primary)] group-hover:text-[var(--brand)]">
                          {p.title}
                        </h2>
                        <Badge tone={meta.tone} pulse={meta.pulse}>
                          {meta.label}
                        </Badge>
                      </div>

                      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs">
                        {p.subject && <Badge tone="neutral">{p.subject}</Badge>}
                        <Badge tone="neutral">{p.sourceFiles.length} 原卷文件</Badge>
                        {p.pageCount > 0 && <Badge tone="neutral">{p.pageCount} 页</Badge>}
                        {p.answerFiles.length > 0 && <Badge tone="info">含参考答案</Badge>}
                      </div>

                      {p.progressText && p.status !== 'done' && (
                        <p className="mt-2 text-xs text-[var(--verdict-info)]">{p.progressText}</p>
                      )}
                      {p.error && (
                        <p className="mt-2 line-clamp-2 text-xs text-[var(--verdict-wrong)]">{p.error}</p>
                      )}
                    </div>

                    <div
                      className="mt-4 flex items-center justify-between border-t border-[var(--border-default)] pt-3 text-[11px] text-[var(--ink-muted)]"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span className="inline-flex items-center gap-1 font-mono-data">
                        <Clock className="h-3 w-3" />
                        {formatDateTime(p.createdAt)}
                      </span>
                      <div className="flex items-center gap-1.5">
                        {p.status === 'done' && (
                          <Button
                            size="sm"
                            variant="ghost"
                            title="用此试卷发起阅卷"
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
                            onClick={() => retryMutation.mutate(p.id)}
                          >
                            <RotateCw className="h-3.5 w-3.5" />
                            重试
                          </Button>
                        )}
                        {!['queued', 'extracting'].includes(p.status) && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-[var(--verdict-wrong)]"
                            onClick={() => setDeleteTarget({ id: p.id, title: p.title })}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                        <Button size="sm" variant="secondary" onClick={() => navigate(`/papers/${p.id}`)}>
                          校对
                          <ArrowRight className="h-3 w-3" />
                        </Button>
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )
        ) : (
          <div className="mx-auto max-w-4xl space-y-4">
            <Card className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-[var(--ink-primary)]">
                  以题搜题 / 知识点查重（pgvector 余弦相似度 + 关键词 RRF 融合）
                </p>
                <div className="flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setSearchMode('hybrid')}
                    className={`rounded px-2.5 py-1 font-medium cursor-pointer ${
                      searchMode === 'hybrid'
                        ? 'bg-[var(--bg-surface)] text-[var(--verdict-info)] shadow-2xs'
                        : 'text-[var(--ink-muted)]'
                    }`}
                  >
                    智能语义（免配置）
                  </button>
                  <button
                    type="button"
                    onClick={() => setSearchMode('rerank')}
                    className={`rounded px-2.5 py-1 font-medium cursor-pointer ${
                      searchMode === 'rerank'
                        ? 'bg-[var(--bg-surface)] text-[var(--brand)] shadow-2xs'
                        : 'text-[var(--ink-muted)]'
                    }`}
                  >
                    AI 语义精排
                  </button>
                  <button
                    type="button"
                    onClick={() => setSearchMode('keyword')}
                    className={`rounded px-2.5 py-1 font-medium cursor-pointer ${
                      searchMode === 'keyword'
                        ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-2xs'
                        : 'text-[var(--ink-muted)]'
                    }`}
                  >
                    中文关键词
                  </button>
                </div>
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
                输入题目文本、公式片段或知识点并点击「检索题库」开始查重与相似题搜索（智能语义默认使用本地免配置向量 + 中文模糊检索；无需单独配置 Embedding 接口）。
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
                        <Badge tone="neutral">{QUESTION_KIND_LABEL[q.kind]}</Badge>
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
                    <SvgFigure svg={q.figureSvg} caption={q.figureCaption} />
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

      {/* 上传新试卷提取弹窗 */}
      <ModalDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        title="上传试卷进行高保真 LaTeX 提取"
        description="支持空白试卷 PDF 或扫描图；可选一并上传参考答案。遇到几何/函数配图时，将生成完整干净的矢量图（SVG/TikZ）而非抠取扫描脏图。"
        widthClass="max-w-3xl"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!title.trim()) {
              push('请填写试卷名称', 'error');
              return;
            }
            if (!sourceFiles.length) {
              push('请上传空白试卷原文件', 'error');
              return;
            }
            createMutation.mutate();
          }}
          className="space-y-4"
        >
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">试卷名称 *</label>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="如：2026 春八年级下数学期中试卷"
                autoFocus
              />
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

          {/* 空白试卷文件 */}
          <div className="rounded-lg border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] p-3.5 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[var(--ink-primary)]">原试卷 PDF / 图片 *</span>
              <Button size="sm" variant="secondary" onClick={() => sourceInputRef.current?.click()}>
                <Upload className="h-3.5 w-3.5" />
                选择原卷
              </Button>
              <input
                ref={sourceInputRef}
                type="file"
                multiple
                accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
                className="hidden"
                onChange={(e) => {
                  const list = Array.from(e.target.files ?? []);
                  if (list.length) setSourceFiles((prev) => [...prev, ...list]);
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

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button type="submit" variant="primary" loading={createMutation.isPending}>
              上传并开始提取 LaTeX
            </Button>
          </div>
        </form>
      </ModalDialog>

      {/* 删除试卷二次确认 */}
      <ModalDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(v) => !v && setDeleteTarget(null)}
        title={`确认删除试卷「${deleteTarget?.title ?? ''}」？`}
        description="将移除该试卷及下属全部结构化题目与向量索引（已批改的答卷结果和错题内容会保留本地快照）。"
      >
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setDeleteTarget(null)}>
            取消
          </Button>
          <Button
            variant="danger"
            loading={deleteMutation.isPending}
            onClick={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
          >
            确认永久删除
          </Button>
        </div>
      </ModalDialog>
    </div>
  );
}
