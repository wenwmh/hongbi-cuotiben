import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QuestionResult, SubmissionDetail } from '@hongbi/schema';
import {
  ArrowLeft,
  Download,
  RotateCw,
  Check,
  X,
  Minus,
  AlertCircle,
  Cpu,
  ChevronDown,
  ChevronRight,
  ChevronLeft,
} from 'lucide-react';
import { api } from '@/lib/api';
import {
  formatDuration,
  formatScore,
  formatUsd,
  RESULT_STATUS_META,
  SUBMISSION_STATUS_META,
  VERDICT_META,
} from '@/lib/format';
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
  Spinner,
  Textarea,
} from '@/components/ui/primitives';
import { useToast } from '@/app/providers';

type ResultItem = SubmissionDetail['results'][number];
type ResultFilter = 'all' | 'needs_review' | 'wrong';

/** 按 result.id 独立维护草稿，1 次点击即刻秒改，彻底脱离旧版 BlindReadLock / evidence 表单负担 */
function QuestionResultCard({
  item,
  selected,
  submissionDone,
  onSelect,
  onRequestRegrade,
}: {
  item: ResultItem;
  selected: boolean;
  submissionDone: boolean;
  onSelect: () => void;
  onRequestRegrade: (item: ResultItem) => void;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();

  const [scoreInput, setScoreInput] = useState(item.score !== null ? String(item.score) : '');
  const [commentInput, setCommentInput] = useState(item.comment);
  const [commentDirty, setCommentDirty] = useState(false);
  const [metaOpen, setMetaOpen] = useState(false);

  // 服务端更新（如单题重批完成后）同步未编辑状态
  useEffect(() => {
    setScoreInput(item.score !== null ? String(item.score) : '');
    if (!commentDirty) setCommentInput(item.comment);
  }, [item.score, item.comment, item.updatedAt, commentDirty]);

  const patchMutation = useMutation({
    mutationFn: (body: Parameters<typeof api.patchResult>[1]) => api.patchResult(item.id, body),
    onSuccess: (updated) => {
      setCommentDirty(false);
      setScoreInput(updated.score !== null ? String(updated.score) : '');
      setCommentInput(updated.comment);
      void queryClient.invalidateQueries({ queryKey: ['submission', item.submissionId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const busy = patchMutation.isPending || item.status === 'regrading' || !submissionDone;
  const vMeta = VERDICT_META[item.verdict];
  const sMeta = RESULT_STATUS_META[item.status];

  const commitScore = () => {
    const raw = scoreInput.trim();
    if (!raw) return;
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0 || num > item.maxScore) {
      push(`得分必须在 0 到 ${item.maxScore} 之间`, 'error');
      return;
    }
    if (num === item.score && item.status === 'ok') return;
    patchMutation.mutate({ score: num });
  };

  const commitComment = () => {
    if (!commentDirty) return;
    patchMutation.mutate({ comment: commentInput });
  };

  return (
    <Card
      onClick={onSelect}
      className={`p-3.5 transition-colors space-y-2.5 cursor-pointer ${
        selected
          ? 'border-[var(--brand)] ring-1 ring-[var(--brand)]/25 bg-[var(--bg-surface)]'
          : item.status === 'needs_review'
            ? 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/35'
            : 'hover:border-[var(--border-strong)]'
      }`}
    >
      {/* 头部：题号、页码、判定徽标与 1 键改分条 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono-data text-sm font-bold text-[var(--ink-primary)]">
            第 {item.questionNo} 题
          </span>
          <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">P{item.page}</span>
          <Badge tone={vMeta.tone}>
            {vMeta.symbol} {vMeta.label}
          </Badge>
          {item.status !== 'ok' && (
            <Badge tone={sMeta.tone} pulse={sMeta.pulse}>
              {sMeta.label}
            </Badge>
          )}
          {item.teacherOverridden && <Badge tone="neutral">已人工改判</Badge>}
        </div>

        {/* 1 键秒改按钮组 */}
        <div
          className="flex items-center gap-1"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            disabled={busy}
            title={`标为满分（${formatScore(item.maxScore)} 分）`}
            onClick={() => patchMutation.mutate({ verdict: 'correct', score: item.maxScore })}
            className="inline-flex h-7 items-center gap-0.5 rounded border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] px-2 text-xs font-medium text-[var(--verdict-correct)] hover:brightness-95 disabled:opacity-40 cursor-pointer"
          >
            <Check className="h-3.5 w-3.5" />
            满分
          </button>
          <button
            type="button"
            disabled={busy}
            title="标为错误（0 分）"
            onClick={() => patchMutation.mutate({ verdict: 'wrong', score: 0 })}
            className="inline-flex h-7 items-center gap-0.5 rounded border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2 text-xs font-medium text-[var(--verdict-wrong)] hover:brightness-95 disabled:opacity-40 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
            0分
          </button>
          <button
            type="button"
            disabled={busy}
            title="标为未作答（0 分）"
            onClick={() => patchMutation.mutate({ verdict: 'blank', score: 0 })}
            className="inline-flex h-7 items-center gap-0.5 rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 text-xs text-[var(--ink-secondary)] hover:bg-black/5 disabled:opacity-40 cursor-pointer"
          >
            <Minus className="h-3 w-3" />
            空
          </button>
          <div className="ml-1 flex items-center gap-1">
            <Input
              value={scoreInput}
              disabled={busy}
              onChange={(e) => setScoreInput(e.target.value)}
              onBlur={commitScore}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitScore();
                }
              }}
              aria-label={`第 ${item.questionNo} 题得分`}
              className="h-7 w-16 text-right font-mono-data text-xs font-semibold"
            />
            <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
              /{formatScore(item.maxScore)}
            </span>
          </div>
        </div>
      </div>

      {/* 学生作答识别摘要 */}
      {item.studentAnswerLatex && (
        <div className="rounded bg-[var(--bg-subtle)] px-2.5 py-1.5 text-xs">
          <span className="mr-1.5 text-[11px] font-medium text-[var(--ink-muted)]">学生作答：</span>
          <MathText text={item.studentAnswerLatex} />
        </div>
      )}

      {/* 若关联了题库原题，选中时展开原题与重绘矢量图、参考答案 */}
      {selected && item.paperQuestion && (
        <div className="rounded-md border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)]/45 p-2.5 text-xs space-y-1.5">
          <p className="text-[11px] font-semibold text-[var(--verdict-info)]">关联试卷原题</p>
          <MathText text={item.paperQuestion.stemLatex} />
          <SvgFigure svg={item.paperQuestion.figureSvg} caption={item.paperQuestion.figureCaption} />
          {item.paperQuestion.answerLatex && (
            <div className="border-t border-[var(--verdict-info-border)] pt-1.5">
              <span className="mr-1 text-[11px] font-medium text-[var(--ink-muted)]">参考答案：</span>
              <MathText text={item.paperQuestion.answerLatex} />
            </div>
          )}
        </div>
      )}

      {/* 评语编辑（可选，失焦或点保存即存） */}
      <div onClick={(e) => e.stopPropagation()} className="space-y-1.5">
        <div className="flex items-start gap-2">
          <Textarea
            rows={selected ? 2 : 1}
            disabled={busy}
            value={commentInput}
            onChange={(e) => {
              setCommentDirty(true);
              setCommentInput(e.target.value);
            }}
            onBlur={commitComment}
            placeholder="AI 评语 / 教师补充点评（可选）…"
            className="min-h-[34px] text-xs py-1.5"
          />
          {commentDirty && (
            <Button size="sm" variant="primary" loading={patchMutation.isPending} onClick={commitComment}>
              存
            </Button>
          )}
        </div>
      </div>

      {/* 底部：轻量 AI 元信息 + 单题独立重批 */}
      <div
        className="flex items-center justify-between pt-0.5 text-[11px] text-[var(--ink-muted)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2">
          {item.aiMeta && (
            <button
              type="button"
              onClick={() => setMetaOpen((v) => !v)}
              className="inline-flex items-center gap-1 hover:text-[var(--ink-primary)] cursor-pointer"
            >
              {metaOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
              <Cpu className="h-3 w-3" />
              {item.aiMeta.model} · {formatDuration(item.aiMeta.durationMs)}
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {item.status === 'needs_review' && item.score !== null && item.verdict !== 'review' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => patchMutation.mutate({ status: 'ok' })}
              className="font-medium text-[var(--verdict-correct)] hover:underline disabled:opacity-40 cursor-pointer"
            >
              确认无误
            </button>
          )}
          {item.status === 'needs_review' && (item.score === null || item.verdict === 'review') && (
            <span className="text-[var(--verdict-review)]">请先点满分/0分或输入得分定分</span>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => onRequestRegrade(item)}
            className="inline-flex items-center gap-1 text-[var(--verdict-info)] hover:underline disabled:opacity-40 cursor-pointer"
          >
            <RotateCw className={`h-3 w-3 ${item.status === 'regrading' ? 'animate-spin' : ''}`} />
            {item.status === 'regrading' ? '重批中…' : 'AI 重批此题'}
          </button>
        </div>
      </div>

      {metaOpen && item.aiMeta && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="rounded border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2 font-mono-data text-[11px] text-[var(--ink-secondary)] space-y-1"
        >
          <p>
            Token：{item.aiMeta.inputTokens} 入 / {item.aiMeta.outputTokens} 出
            {item.aiMeta.costUsd !== undefined ? ` · ${formatUsd(item.aiMeta.costUsd)}` : ''}
          </p>
          {item.aiMeta.toolCalls && item.aiMeta.toolCalls.length > 0 && (
            <ul className="list-disc pl-4 space-y-0.5">
              {item.aiMeta.toolCalls.map((tc, idx) => (
                <li key={idx}>
                  {tc.tool}（{formatDuration(tc.durationMs)}）：{tc.summary}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}

export function SubmissionGradePage() {
  const { batchId, submissionId } = useParams<{ batchId: string; submissionId: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();

  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState<ResultFilter>('all');
  const [selectedResultId, setSelectedResultId] = useState<string | null>(null);
  const [regradeTarget, setRegradeTarget] = useState<{
    resultId: string;
    questionNo: string;
    submissionLabel: string;
  } | null>(null);

  const batchQuery = useQuery({
    queryKey: ['batch', batchId],
    queryFn: () => api.getBatch(batchId!),
    enabled: Boolean(batchId),
  });

  const subQuery = useQuery({
    queryKey: ['submission', submissionId],
    queryFn: () => api.getSubmission(submissionId!),
    enabled: Boolean(submissionId),
  });

  const batch = batchQuery.data;
  const submission = subQuery.data;
  const results = submission?.results ?? [];

  // 严格身份校验：防止跨批次错拼 URL 导致数据归属混淆
  const batchMismatch = Boolean(submission && batchId && submission.batchId !== batchId);

  const filteredResults = useMemo(() => {
    if (filter === 'needs_review') return results.filter((r) => r.status === 'needs_review');
    if (filter === 'wrong') return results.filter((r) => ['wrong', 'partial', 'blank'].includes(r.verdict));
    return results;
  }, [results, filter]);

  // 切换答卷时默认选中第一道待确认题或第一题
  useEffect(() => {
    if (!results.length) return;
    if (selectedResultId && results.some((r) => r.id === selectedResultId)) return;
    const firstReview = results.find((r) => r.status === 'needs_review');
    const initial = firstReview ?? results[0];
    setSelectedResultId(initial.id);
    setPage(initial.page || 1);
  }, [results, selectedResultId]);

  // 快捷键 Alt+↑ / Alt+↓ 快速切题
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing || regradeTarget || document.querySelector('[role="dialog"]')) {
        return;
      }
      if (!e.altKey || !filteredResults.length) return;
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const idx = filteredResults.findIndex((r) => r.id === selectedResultId);
      const nextIdx =
        e.key === 'ArrowDown'
          ? Math.min(filteredResults.length - 1, Math.max(0, idx + 1))
          : Math.max(0, idx - 1);
      const next = filteredResults[nextIdx];
      if (next) {
        setSelectedResultId(next.id);
        setPage(next.page || 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [filteredResults, selectedResultId, regradeTarget]);

  const regradeMutation = useMutation({
    mutationFn: (resultId: string) => api.regradeResult(resultId),
    onSuccess: () => {
      setRegradeTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
      push('已提交单题 AI 重批，其余题目可继续正常改分', 'info');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  // 同批次内上一份/下一份答卷切换
  const siblingSubs = batch?.submissions ?? [];
  const subIdx = siblingSubs.findIndex((s) => s.id === submissionId);

  if (subQuery.isLoading || batchQuery.isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[var(--ink-muted)]">
        <Spinner className="mr-2" />
        正在载入答卷核对台…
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
            <Button variant="secondary" onClick={() => navigate(`/batches/${batchId ?? ''}`)}>
              返回任务详情
            </Button>
          }
        />
      </div>
    );
  }

  const selectedResult = results.find((r) => r.id === selectedResultId) ?? null;
  const imageUrl =
    submission.pageCount > 0 ? api.submissionPageUrl(submission.id, page, 'full') : null;
  const subMeta = SUBMISSION_STATUS_META[submission.status];
  const anchor =
    selectedResult && selectedResult.page === page && selectedResult.anchorY !== null
      ? { y: selectedResult.anchorY, label: `第 ${selectedResult.questionNo} 题` }
      : null;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* 顶栏 */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-5 py-2.5">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            to={`/batches/${batchId}`}
            className="rounded p-1.5 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate font-display text-base font-semibold text-[var(--ink-primary)]">
                {submission.label}
              </h1>
              <Badge tone={subMeta.tone} pulse={subMeta.pulse}>
                {subMeta.label}
              </Badge>
              <span className="font-mono-data text-sm font-bold text-[var(--brand)]">
                {formatScore(submission.totalScore)} / {formatScore(submission.maxScore)} 分
              </span>
              {submission.needsReviewCount > 0 && (
                <Badge tone="review">{submission.needsReviewCount} 题待确认</Badge>
              )}
            </div>
            <p className="text-[11px] text-[var(--ink-muted)]">
              {batch?.title} · 点「满分 / 0分 / 输分」即刻保存，Alt+↑/↓ 快捷切题
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {siblingSubs.length > 1 && subIdx >= 0 && (
            <div className="flex items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)]">
              <button
                type="button"
                disabled={subIdx <= 0}
                onClick={() => navigate(`/batches/${batchId}/submissions/${siblingSubs[subIdx - 1].id}`)}
                className="px-2 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-35 cursor-pointer"
                aria-label="上一份答卷"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="px-2 font-mono-data text-xs">
                {subIdx + 1}/{siblingSubs.length} 卷
              </span>
              <button
                type="button"
                disabled={subIdx >= siblingSubs.length - 1}
                onClick={() => navigate(`/batches/${batchId}/submissions/${siblingSubs[subIdx + 1].id}`)}
                className="px-2 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-35 cursor-pointer"
                aria-label="下一份答卷"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}

          {submission.status === 'done' && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                void api
                  .downloadSubmissionPdf(submission.id, submission.label)
                  .catch((e) => push((e as Error).message, 'error'))
              }
            >
              <Download className="h-3.5 w-3.5" />
              导出批注 PDF
            </Button>
          )}
        </div>
      </header>

      {/* 双栏主舞台：左高清原卷阅读器 + 右平铺秒改得分卡 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="min-w-0 flex-[3]">
          <PageViewer
            documentKey={submission.id}
            imageUrl={imageUrl}
            page={page}
            totalPages={Math.max(1, submission.pageCount)}
            onPageChange={setPage}
            anchor={anchor}
          />
        </div>

        <aside className="flex min-w-[380px] max-w-[580px] flex-[2] flex-col border-l border-[var(--border-default)] bg-[var(--bg-canvas)]">
          {/* 顶部筛选条 */}
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs">
            <div className="flex items-center gap-1">
              {(
                [
                  { id: 'all', label: `全部（${results.length}）` },
                  {
                    id: 'needs_review',
                    label: `存疑（${results.filter((r) => r.status === 'needs_review').length}）`,
                  },
                  {
                    id: 'wrong',
                    label: `失分（${results.filter((r) => ['wrong', 'partial', 'blank'].includes(r.verdict)).length}）`,
                  },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setFilter(t.id)}
                  className={`rounded-md px-2.5 py-1 font-medium cursor-pointer ${
                    filter === t.id
                      ? 'bg-[var(--brand)] text-white'
                      : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)]'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
            {filteredResults.length === 0 ? (
              <div className="py-12 text-center text-xs text-[var(--ink-muted)]">
                {results.length === 0
                  ? submission.status === 'done'
                    ? '本卷未识别出题目结果'
                    : `后台正在处理（${submission.progressText || subMeta.label}）…`
                  : '当前筛选条件下没有题目'}
              </div>
            ) : (
              filteredResults.map((item) => (
                <QuestionResultCard
                  key={item.id}
                  item={item}
                  selected={item.id === selectedResultId}
                  submissionDone={submission.status === 'done'}
                  onSelect={() => {
                    setSelectedResultId(item.id);
                    if (item.page) setPage(item.page);
                  }}
                  onRequestRegrade={(target) =>
                    setRegradeTarget({
                      resultId: target.id,
                      questionNo: target.questionNo,
                      submissionLabel: submission.label,
                    })
                  }
                />
              ))
            )}
          </div>
        </aside>
      </div>

      {/* 单题 AI 重批确认（冻结目标 resultId，不受后台刷新换题影响） */}
      <ModalDialog
        open={Boolean(regradeTarget)}
        onOpenChange={(v) => !v && setRegradeTarget(null)}
        title={`重批「${regradeTarget?.submissionLabel ?? ''}」第 ${regradeTarget?.questionNo ?? ''} 题？`}
        description="仅重新批改这一道题，不会锁住整份答卷，您可以继续修改其他题目。"
      >
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setRegradeTarget(null)}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={regradeMutation.isPending}
            onClick={() => regradeTarget && regradeMutation.mutate(regradeTarget.resultId)}
          >
            确认重批此题
          </Button>
        </div>
      </ModalDialog>
    </div>
  );
}
