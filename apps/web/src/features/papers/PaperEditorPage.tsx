import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PaperQuestion } from '@hongbi/schema';
import { normalizeQuestionNo } from '@hongbi/schema';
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
  FileCode2,
} from 'lucide-react';
import { api } from '@/lib/api';
import { usePaperEvents } from '@/lib/sse';
import { formatScore, PAPER_STATUS_META, QUESTION_KIND_LABEL } from '@/lib/format';
import { PageViewer } from '@/components/PageViewer';
import { MathText } from '@/components/MathText';
import { SvgFigure } from '@/components/SvgFigure';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  ModalDialog,
  Select,
  Spinner,
  Textarea,
} from '@/components/ui/primitives';
import { useToast } from '@/app/providers';

/** 按 question.id 强隔离的单题 LaTeX & 矢量配图编辑器 */
function QuestionEditorPane({
  paperId,
  question,
  onDeleted,
}: {
  paperId: string;
  question: PaperQuestion;
  onDeleted: () => void;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();

  const [no, setNo] = useState(question.no);
  const [kind, setKind] = useState<PaperQuestion['kind']>(question.kind);
  const [maxScoreText, setMaxScoreText] = useState(String(question.maxScore));
  const [stemLatex, setStemLatex] = useState(question.stemLatex);
  const [optionsText, setOptionsText] = useState(question.optionsJson.join('\n'));
  const [answerLatex, setAnswerLatex] = useState(question.answerLatex);
  const [analysisLatex, setAnalysisLatex] = useState(question.analysisLatex);
  const [figureSvg, setFigureSvg] = useState(question.figureSvg ?? '');
  const [figureTikz, setFigureTikz] = useState(question.figureTikz ?? '');
  const [figureCaption, setFigureCaption] = useState(question.figureCaption ?? '');
  const [kpText, setKpText] = useState(question.knowledgePoints.join(', '));
  const [deleteOpen, setDeleteOpen] = useState(false);

  const saveMutation = useMutation({
    mutationFn: () => {
      const maxScore = Number(maxScoreText);
      if (!Number.isFinite(maxScore) || maxScore < 0) {
        throw new Error('分值必须为非负数字');
      }
      if (!no.trim() || !stemLatex.trim()) {
        throw new Error('题号与题干 LaTeX 不能为空');
      }
      const optionsJson = optionsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const knowledgePoints = kpText
        .split(/[,，、\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      return api.updatePaperQuestion(question.id, {
        no: no.trim(),
        kind,
        maxScore,
        stemLatex: stemLatex.trim(),
        optionsJson,
        answerLatex: answerLatex.trim(),
        analysisLatex: analysisLatex.trim(),
        figureSvg: figureSvg.trim() || null,
        figureTikz: figureTikz.trim() || null,
        figureCaption: figureCaption.trim() || null,
        knowledgePoints,
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      push(`第 ${no.trim()} 题已保存并同步整卷 LaTeX`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const deleteMutation = useMutation({
    mutationFn: () => api.deletePaperQuestion(question.id),
    onSuccess: () => {
      setDeleteOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      push('题目已删除', 'info');
      onDeleted();
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const previewOptions = useMemo(
    () =>
      optionsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
    [optionsText],
  );

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden xl:grid-cols-2">
      {/* 中栏：LaTeX / SVG 源码编辑 */}
      <div className="overflow-y-auto border-r border-[var(--border-default)] bg-[var(--bg-surface)] p-4 space-y-3">
        <div className="flex items-center justify-between border-b border-[var(--border-default)] pb-2.5">
          <div className="flex items-center gap-2">
            <span className="font-mono-data text-sm font-bold">第 {no || '?'} 题</span>
            <Badge tone={question.embedding ? 'correct' : 'neutral'}>
              {question.embedding ? '已建向量索引' : '未建向量'}
            </Badge>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              className="text-[var(--verdict-wrong)]"
              onClick={() => setDeleteOpen(true)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
            <Button size="sm" variant="primary" loading={saveMutation.isPending} onClick={() => saveMutation.mutate()}>
              <Save className="h-3.5 w-3.5" />
              保存本题
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2">
          <div>
            <label className="mb-1 block text-[11px] text-[var(--ink-secondary)]">题号</label>
            <Input value={no} onChange={(e) => setNo(e.target.value)} className="h-8 font-mono-data text-xs" />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-[var(--ink-secondary)]">题型</label>
            <Select
              value={kind}
              onChange={(e) => setKind(e.target.value as PaperQuestion['kind'])}
              className="h-8 text-xs"
            >
              {(Object.entries(QUESTION_KIND_LABEL) as Array<[PaperQuestion['kind'], string]>).map(([k, lbl]) => (
                <option key={k} value={k}>
                  {lbl}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-[var(--ink-secondary)]">满分</label>
            <Input
              value={maxScoreText}
              onChange={(e) => setMaxScoreText(e.target.value)}
              className="h-8 font-mono-data text-xs"
            />
          </div>
        </div>

        <div>
          <label className="mb-1 block text-[11px] font-medium text-[var(--ink-secondary)]">
            题干 LaTeX 源码 *
          </label>
          <Textarea
            rows={5}
            value={stemLatex}
            onChange={(e) => setStemLatex(e.target.value)}
            className="font-mono-data text-xs"
          />
        </div>

        {kind === 'choice' && (
          <div>
            <label className="mb-1 block text-[11px] text-[var(--ink-secondary)]">选项（每行一个，支持 LaTeX）</label>
            <Textarea
              rows={3}
              value={optionsText}
              onChange={(e) => setOptionsText(e.target.value)}
              placeholder={'A. $x = 1$\nB. $x = 2$'}
              className="font-mono-data text-xs"
            />
          </div>
        )}

        <div>
          <label className="mb-1 block text-[11px] text-[var(--ink-secondary)]">参考答案 LaTeX</label>
          <Textarea
            rows={2}
            value={answerLatex}
            onChange={(e) => setAnswerLatex(e.target.value)}
            className="font-mono-data text-xs"
          />
        </div>

        <div>
          <label className="mb-1 block text-[11px] text-[var(--ink-secondary)]">解析 LaTeX</label>
          <Textarea
            rows={3}
            value={analysisLatex}
            onChange={(e) => setAnalysisLatex(e.target.value)}
            className="font-mono-data text-xs"
          />
        </div>

        <div>
          <label className="mb-1 block text-[11px] text-[var(--ink-secondary)]">知识点标签（逗号分隔）</label>
          <Input
            value={kpText}
            onChange={(e) => setKpText(e.target.value)}
            placeholder="二次根式, 因式分解, 勾股定理"
            className="h-8 text-xs"
          />
        </div>

        <details className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2.5 text-xs">
          <summary className="cursor-pointer font-medium text-[var(--ink-primary)]">
            重绘矢量配图源码（SVG / TikZ，不抠脏图）
          </summary>
          <div className="mt-2.5 space-y-2">
            <div>
              <label className="mb-1 block text-[11px] text-[var(--ink-secondary)]">图注（可选）</label>
              <Input
                value={figureCaption}
                onChange={(e) => setFigureCaption(e.target.value)}
                className="h-7 bg-white text-xs"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--ink-secondary)]">SVG 矢量源码（网页渲染）</label>
              <Textarea
                rows={4}
                value={figureSvg}
                onChange={(e) => setFigureSvg(e.target.value)}
                placeholder="<svg viewBox='0 0 240 160' ...>...</svg>"
                className="bg-white font-mono-data text-[11px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--ink-secondary)]">TikZ 源码（导出 .tex 使用）</label>
              <Textarea
                rows={3}
                value={figureTikz}
                onChange={(e) => setFigureTikz(e.target.value)}
                placeholder="\begin{tikzpicture}...\end{tikzpicture}"
                className="bg-white font-mono-data text-[11px]"
              />
            </div>
          </div>
        </details>
      </div>

      {/* 右栏：KaTeX + 重绘矢量图实时预览 */}
      <div className="overflow-y-auto bg-[var(--bg-canvas)] p-5 space-y-4">
        <Card className="p-5 space-y-3">
          <div className="flex items-center justify-between border-b border-[var(--border-default)] pb-2.5">
            <span className="font-mono-data text-sm font-bold text-[var(--ink-primary)]">
              第 {no || '?'} 题（{formatScore(Number(maxScoreText))} 分）
            </span>
            <Badge tone="neutral">{QUESTION_KIND_LABEL[kind]}</Badge>
          </div>

          <div className="text-sm leading-relaxed text-[var(--ink-primary)]">
            <MathText text={stemLatex} emptyFallback="在左侧输入题干 LaTeX 即时渲染…" />
          </div>

          <SvgFigure svg={figureSvg} caption={figureCaption} />

          {previewOptions.length > 0 && (
            <ul className="space-y-1.5 pl-1 text-sm">
              {previewOptions.map((opt, idx) => (
                <li key={idx} className="rounded bg-[var(--bg-subtle)] px-2.5 py-1.5">
                  <MathText text={opt} />
                </li>
              ))}
            </ul>
          )}

          {answerLatex && (
            <div className="rounded-md border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/55 p-3 text-xs space-y-1">
              <p className="font-semibold text-[var(--verdict-correct)]">参考答案</p>
              <MathText text={answerLatex} />
            </div>
          )}

          {analysisLatex && (
            <div className="rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 text-xs space-y-1">
              <p className="font-semibold text-[var(--ink-secondary)]">解析</p>
              <MathText text={analysisLatex} />
            </div>
          )}
        </Card>
      </div>

      <ModalDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`确认删除第 ${no} 题？`}
        description="删除后将从试卷中移除该题并更新整卷 LaTeX。"
      >
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setDeleteOpen(false)}>
            取消
          </Button>
          <Button variant="danger" loading={deleteMutation.isPending} onClick={() => deleteMutation.mutate()}>
            确认删除
          </Button>
        </div>
      </ModalDialog>
    </div>
  );
}

export function PaperEditorPage() {
  const { paperId } = useParams<{ paperId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();

  usePaperEvents(paperId);

  const [page, setPage] = useState(1);
  const [selectedQid, setSelectedQid] = useState<string | null>(searchParams.get('q'));
  const [showFullLatex, setShowFullLatex] = useState(false);
  const [copiedTex, setCopiedTex] = useState(false);
  const [editingMeta, setEditingMeta] = useState(false);
  const [metaTitle, setMetaTitle] = useState('');
  const [metaSubject, setMetaSubject] = useState('');

  const paperQuery = useQuery({
    queryKey: ['paper', paperId],
    queryFn: () => api.getPaper(paperId!),
    enabled: Boolean(paperId),
  });

  const paper = paperQuery.data;
  const questions = paper?.questions ?? [];

  useEffect(() => {
    if (!questions.length) return;
    if (selectedQid && questions.some((q) => q.id === selectedQid)) return;
    setSelectedQid(questions[0].id);
  }, [questions, selectedQid]);

  const updateMetaMutation = useMutation({
    mutationFn: () => api.updatePaper(paperId!, { title: metaTitle.trim(), subject: metaSubject.trim() }),
    onSuccess: () => {
      setEditingMeta(false);
      void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      push('试卷信息已更新', 'success');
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
      setSelectedQid(created.id);
      push(`已新增第 ${created.no} 题`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const indexMutation = useMutation({
    mutationFn: () => api.indexPaper(paperId!, true),
    onSuccess: () => push('已提交后台向量化索引任务（pgvector）', 'success'),
    onError: (err) => push((err as Error).message, 'error'),
  });

  const retryMutation = useMutation({
    mutationFn: () => api.runPaper(paperId!),
    onSuccess: () => {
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
            <Button variant="secondary" onClick={() => navigate('/papers')}>
              返回试卷与题库
            </Button>
          }
        />
      </div>
    );
  }

  const meta = PAPER_STATUS_META[paper.status];
  const activeQ = questions.find((q) => q.id === selectedQid) ?? questions[0] ?? null;
  const pageUrl = paper.pageCount > 0 ? api.paperPageUrl(paper.id, page, 'full') : null;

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
            to="/papers"
            className="rounded p-1.5 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          {editingMeta ? (
            <div className="flex items-center gap-2">
              <Input
                value={metaTitle}
                onChange={(e) => setMetaTitle(e.target.value)}
                className="h-7 w-56 text-xs"
              />
              <Input
                value={metaSubject}
                onChange={(e) => setMetaSubject(e.target.value)}
                placeholder="学科"
                className="h-7 w-24 text-xs"
              />
              <Button size="sm" variant="primary" loading={updateMetaMutation.isPending} onClick={() => updateMetaMutation.mutate()}>
                保存
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEditingMeta(false)}>
                取消
              </Button>
            </div>
          ) : (
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1
                  onClick={() => {
                    setMetaTitle(paper.title);
                    setMetaSubject(paper.subject);
                    setEditingMeta(true);
                  }}
                  title="点击编辑名称与学科"
                  className="cursor-pointer truncate font-display text-base font-semibold text-[var(--ink-primary)] hover:text-[var(--brand)]"
                >
                  {paper.title}
                </h1>
                {paper.subject && <Badge tone="neutral">{paper.subject}</Badge>}
                <Badge tone={meta.tone} pulse={meta.pulse}>
                  {meta.label}
                </Badge>
              </div>
              <p className="text-[11px] text-[var(--ink-muted)]">
                {paper.status === 'done'
                  ? `共 ${questions.length} 题 · 总分 ${formatScore(questions.reduce((s, q) => s + q.maxScore, 0))} 分`
                  : paper.progressText || '正在后台提取试卷结构化 LaTeX…'}
              </p>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {paper.status === 'done' && (
            <>
              <Button size="sm" variant="secondary" onClick={() => setShowFullLatex(true)}>
                <Code2 className="h-3.5 w-3.5" />
                整卷 LaTeX
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  void api.downloadPaperExport(paper.id, 'tex', paper.title).catch((e) => push((e as Error).message, 'error'))
                }
              >
                <Download className="h-3.5 w-3.5" />
                .tex
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  void api.downloadPaperExport(paper.id, 'md', paper.title).catch((e) => push((e as Error).message, 'error'))
                }
              >
                .md
              </Button>
              <Button
                size="sm"
                variant="secondary"
                loading={indexMutation.isPending}
                onClick={() => indexMutation.mutate()}
              >
                <Sparkles className="h-3.5 w-3.5 text-[var(--verdict-info)]" />
                建立向量索引
              </Button>
              <Button
                size="sm"
                variant="brand"
                onClick={() => navigate(`/batches?paperId=${paper.id}`)}
              >
                <ClipboardCheck className="h-3.5 w-3.5" />
                用此卷阅卷
              </Button>
            </>
          )}
          {(paper.status === 'failed' || paper.status === 'done') && (
            <Button
              size="sm"
              variant="ghost"
              title="重新提取整卷"
              loading={retryMutation.isPending}
              onClick={() => retryMutation.mutate()}
            >
              <RotateCw className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </header>

      {/* 主体：左原卷图 + 题号索引条 + 中 LaTeX 编辑 + 右 KaTeX/SVG 预览 */}
      {paper.status !== 'done' ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          {paper.status === 'failed' ? (
            <>
              <AlertCircle className="h-8 w-8 text-[var(--verdict-wrong)]" />
              <p className="text-sm font-semibold text-[var(--ink-primary)]">试卷提取失败</p>
              <p className="max-w-md text-xs text-[var(--verdict-wrong)]">{paper.error || '未知错误'}</p>
              <Button variant="primary" loading={retryMutation.isPending} onClick={() => retryMutation.mutate()}>
                <RotateCw className="h-3.5 w-3.5" />
                重新提取
              </Button>
            </>
          ) : (
            <>
              <Spinner className="h-6 w-6 text-[var(--verdict-info)]" />
              <p className="text-sm font-medium text-[var(--ink-primary)]">
                正在高保真提取整套试卷的 LaTeX 与矢量配图…
              </p>
              <p className="text-xs text-[var(--ink-muted)]">{paper.progressText || '排队处理中，完成后自动展示'}</p>
            </>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* 左：原试卷高清阅读 */}
          <div className="hidden lg:block lg:w-[34%] min-w-[320px] shrink-0">
            <PageViewer
              documentKey={paper.id}
              imageUrl={pageUrl}
              page={page}
              totalPages={Math.max(1, paper.pageCount)}
              onPageChange={setPage}
            />
          </div>

          {/* 题号目录条 */}
          <div className="w-36 shrink-0 overflow-y-auto border-x border-[var(--border-default)] bg-[var(--bg-sidebar)]/55 p-2 space-y-1">
            <div className="flex items-center justify-between px-1 pb-1">
              <span className="text-[11px] font-semibold text-[var(--ink-muted)]">
                题单（{questions.length}）
              </span>
              <button
                type="button"
                disabled={addQuestionMutation.isPending}
                onClick={() => addQuestionMutation.mutate()}
                title="手动加题"
                className="rounded p-0.5 text-[var(--verdict-info)] hover:bg-black/5 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
            {questions.map((q) => {
              const active = q.id === activeQ?.id;
              return (
                <button
                  key={q.id}
                  type="button"
                  onClick={() => setSelectedQid(q.id)}
                  className={`flex w-full items-center justify-between rounded-md border px-2 py-1.5 text-xs cursor-pointer ${
                    active
                      ? 'border-[var(--brand)] bg-[var(--bg-surface)] font-semibold text-[var(--brand)]'
                      : 'border-transparent text-[var(--ink-secondary)] hover:bg-black/5'
                  }`}
                >
                  <span className="truncate font-mono-data">第 {q.no} 题</span>
                  <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                    {formatScore(q.maxScore)}
                  </span>
                </button>
              );
            })}
          </div>

          {/* 中+右：按 activeQ.id 强隔离的编辑与预览区 */}
          {activeQ ? (
            <QuestionEditorPane
              key={activeQ.id}
              paperId={paper.id}
              question={activeQ}
              onDeleted={() => setSelectedQid(null)}
            />
          ) : (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyState
                icon={<FileCode2 className="h-6 w-6" />}
                title="试卷中暂无题目"
                action={
                  <Button variant="primary" onClick={() => addQuestionMutation.mutate()}>
                    <Plus className="h-4 w-4" />
                    添加第一道题
                  </Button>
                }
              />
            </div>
          )}
        </div>
      )}

      {/* 整卷 LaTeX 源码查看与复制弹窗 */}
      <ModalDialog
        open={showFullLatex}
        onOpenChange={setShowFullLatex}
        title={`${paper.title} · 整卷 LaTeX 源码`}
        widthClass="max-w-3xl"
      >
        <div className="space-y-3">
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" onClick={() => void copyFullLatex()}>
              {copiedTex ? <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedTex ? '已复制' : '复制全文'}
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() =>
                void api.downloadPaperExport(paper.id, 'tex', paper.title).catch((e) => push((e as Error).message, 'error'))
              }
            >
              <Download className="h-3.5 w-3.5" />
              下载 .tex 文件
            </Button>
          </div>
          <pre className="max-h-[60vh] overflow-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-4 font-mono-data text-xs leading-relaxed text-[var(--ink-primary)] whitespace-pre-wrap">
            {paper.fullLatex || '（暂无整卷源码）'}
          </pre>
        </div>
      </ModalDialog>
    </div>
  );
}
