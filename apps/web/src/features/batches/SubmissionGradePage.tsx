import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, useReducedMotion } from 'framer-motion';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import type { SubmissionDetail } from '@hongbi/schema';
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
  Scissors,
  Merge,
  Plus,
  Trash2,
  Eye,
  Sparkles,
  CheckCircle2,
  FileCode2,
  Radio,
  Keyboard,
  SlidersHorizontal,
} from 'lucide-react';
import { api, type RegradeInput } from '@/lib/api';
import {
  buildPromptSelectOptions,
  DEFAULT_GRADE_PROMPT_ID,
  filterTemplatesForOwner,
  resolvePromptTemplateName,
} from '@/lib/prompts';
import {
  formatDuration,
  formatScore,
  formatUsd,
  RESULT_STATUS_META,
  SUBMISSION_STATUS_META,
  VERDICT_META,
} from '@/lib/format';
import { useBatchStream } from './BatchLayout';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { PageViewer } from '@/components/PageViewer';
import { MathText } from '@/components/MathText';
import { SvgFigure } from '@/components/SvgFigure';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  ModalDialog,
  Select,
  Spinner,
  Textarea,
} from '@/components/ui/primitives';
import { Checkbox, Skeleton, Switch } from '@/components/ui/controls';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { IconButton } from '@/components/ui/icon-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import { AnimatedLayoutItem, ClearCelebration } from '@/components/ui/motion';
import { useToast } from '@/app/providers';

type ResultItem = SubmissionDetail['results'][number];
type ResultFilter = 'all' | 'needs_review' | 'wrong';

const REGRADE_SYSTEM_DEFAULT_VALUE = '__system_default__';

interface SplitPartDraft {
  questionNo: string;
  maxScore: string;
  score: string;
  comment: string;
}

function defaultSplitParts(item: ResultItem): SplitPartDraft[] {
  const half1 = Math.floor((item.maxScore / 2) * 2) / 2;
  const half2 = Math.max(0, Number((item.maxScore - half1).toFixed(2)));
  const base = item.questionNo.replace(/[（(]\d+[)）]$/, '');
  return [
    { questionNo: `${base}(1)`, maxScore: String(half1 || 1), score: '', comment: '' },
    { questionNo: `${base}(2)`, maxScore: String(half2 || 1), score: '', comment: '' },
  ];
}

/** 题卡：1 键秒改（带 3 秒 Undo）+ 原地拆小问 / 与下题合并 / 删题 / 独立 AI 重批 */
function QuestionResultCard({
  item,
  nextItem,
  selected,
  regradingPending,
  submissionDone,
  onSelect,
  onAfterReview,
  onQuickRegrade,
  onOpenCustomRegrade,
  onRequestSplit,
  onRequestMergeWithNext,
  onRequestDelete,
}: {
  item: ResultItem;
  nextItem: ResultItem | null;
  selected: boolean;
  regradingPending: boolean;
  submissionDone: boolean;
  onSelect: () => void;
  onAfterReview: (itemId: string) => void;
  onQuickRegrade: (item: ResultItem) => void;
  onOpenCustomRegrade: (item: ResultItem) => void;
  onRequestSplit: (item: ResultItem) => void;
  onRequestMergeWithNext: (first: ResultItem, second: ResultItem) => void;
  onRequestDelete: (item: ResultItem) => void;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();

  const [scoreInput, setScoreInput] = useState(item.score !== null ? String(item.score) : '');
  const [scoreDirty, setScoreDirty] = useState(false);
  const [commentInput, setCommentInput] = useState(item.comment);
  const [commentDirty, setCommentDirty] = useState(false);
  const [metaOpen, setMetaOpen] = useState(false);

  // 后台刷新只同步非编辑中字段，绝不打断或覆盖教师正在输入的分数与评语
  useEffect(() => {
    if (!scoreDirty) setScoreInput(item.score !== null ? String(item.score) : '');
    if (!commentDirty) setCommentInput(item.comment);
  }, [item.score, item.comment, item.updatedAt, scoreDirty, commentDirty]);

  const patchMutation = useMutation({
    mutationFn: async ({
      body,
    }: {
      body: Parameters<typeof api.patchResult>[1];
      allowUndo?: boolean;
      wasNeedsReview?: boolean;
      label?: string;
    }) => {
      const updated = await api.patchResult(item.id, body);
      const undoToken = api.getLastUndoToken(item.id);
      return { updated, undoToken };
    },
    onSuccess: ({ updated, undoToken }, vars) => {
      setScoreDirty(false);
      setCommentDirty(false);
      setScoreInput(updated.score !== null ? String(updated.score) : '');
      setCommentInput(updated.comment);
      void queryClient.invalidateQueries({ queryKey: ['submission', item.submissionId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      if (vars.allowUndo && undoToken) {
        push(vars.label || `第 ${item.questionNo} 题已保存`, 'success', {
          action: {
            label: '撤销',
            onClick: () => {
              void api
                .undoResult(item.id, undoToken)
                .then(() => {
                  void queryClient.invalidateQueries({ queryKey: ['submission', item.submissionId] });
                  void queryClient.invalidateQueries({ queryKey: ['batches'] });
                  void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
                  push(`已精确撤销第 ${item.questionNo} 题改判并恢复原状态`, 'info');
                })
                .catch((e) => push((e as Error).message, 'error'));
            },
          },
        });
      } else if (vars.label) {
        push(vars.label, 'success');
      }
      if (vars.wasNeedsReview && updated.status === 'ok') {
        onAfterReview(item.id);
      }
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const isRegrading = item.status === 'regrading' || regradingPending;
  const busy = patchMutation.isPending || isRegrading || !submissionDone;
  const vMeta = VERDICT_META[item.verdict];
  const sMeta = RESULT_STATUS_META[item.status];

  const quickGrade = (verdict: 'correct' | 'wrong' | 'blank', score: number, label: string) => {
    patchMutation.mutate({
      body: { verdict, score },
      allowUndo: true,
      wasNeedsReview: item.status === 'needs_review',
      label: `第 ${item.questionNo} 题已标为${label}`,
    });
  };

  const commitScore = () => {
    if (!scoreDirty || patchMutation.isPending) return;
    const raw = scoreInput.trim();
    if (!raw) {
      setScoreDirty(false);
      setScoreInput(item.score !== null ? String(item.score) : '');
      return;
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0 || num > item.maxScore) {
      push(`得分必须在 0 到 ${item.maxScore} 之间`, 'error');
      return;
    }
    if (num === item.score && item.status === 'ok') {
      setScoreDirty(false);
      return;
    }
    // 绝不在请求发起前清除 scoreDirty：pending 期间不回跳旧值，失败保留用户输入以便直接重试，仅 onSuccess 清除
    patchMutation.mutate({
      body: { score: num },
      allowUndo: true,
      wasNeedsReview: item.status === 'needs_review',
      label: `第 ${item.questionNo} 题得分已改为 ${formatScore(num)} 分`,
    });
  };

  const commitComment = () => {
    if (!commentDirty) return;
    patchMutation.mutate({ body: { comment: commentInput } });
  };

  return (
    <Card
      onClick={onSelect}
      className={`relative overflow-hidden p-3.5 transition-[border-color,background-color,box-shadow] duration-150 space-y-2.5 cursor-pointer ${
        selected
          ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xs before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-[var(--brand)]'
          : item.status === 'needs_review'
            ? 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/35 hover:border-[var(--verdict-review)]'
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
        <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            disabled={busy}
            title={`标为满分（${formatScore(item.maxScore)} 分，快捷键 C）`}
            onClick={() => quickGrade('correct', item.maxScore, `满分（${formatScore(item.maxScore)}分）`)}
            className="inline-flex h-7 items-center gap-0.5 rounded border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] px-2 text-xs font-medium text-[var(--verdict-correct)] transition hover:brightness-95 disabled:opacity-40 cursor-pointer"
          >
            <Check className="h-3.5 w-3.5" />
            满分
          </button>
          <button
            type="button"
            disabled={busy}
            title="标为错误（0 分，快捷键 W）"
            onClick={() => quickGrade('wrong', 0, '0 分')}
            className="inline-flex h-7 items-center gap-0.5 rounded border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2 text-xs font-medium text-[var(--verdict-wrong)] transition hover:brightness-95 disabled:opacity-40 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
            0分
          </button>
          <button
            type="button"
            disabled={busy}
            title="标为未作答（0 分）"
            onClick={() => quickGrade('blank', 0, '未作答')}
            className="inline-flex h-7 items-center gap-0.5 rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 text-xs text-[var(--ink-secondary)] transition hover:bg-black/5 disabled:opacity-40 cursor-pointer"
          >
            <Minus className="h-3 w-3" />
            空
          </button>
          <div className="ml-1 flex items-center gap-1">
            <Input
              value={scoreInput}
              disabled={busy}
              onChange={(e) => {
                setScoreInput(e.target.value);
                setScoreDirty(true);
              }}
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

      {/* 关联原题展开 */}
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

      {/* 自由批改下的错题摘录 */}
      {!item.paperQuestion && item.wrongExcerptLatex && (
        <div className="rounded bg-[var(--brand-tint)]/55 px-2.5 py-1.5 text-xs">
          <span className="mr-1.5 text-[11px] font-medium text-[var(--brand)]">错题摘录：</span>
          <MathText text={item.wrongExcerptLatex} />
        </div>
      )}

      {/* 评语编辑框 */}
      <div onClick={(e) => e.stopPropagation()} className="space-y-1.5">
        <Textarea
          rows={2}
          disabled={busy}
          value={commentInput}
          onChange={(e) => {
            setCommentInput(e.target.value);
            setCommentDirty(true);
          }}
          onBlur={commitComment}
          placeholder="批改评语（输入后失焦自动保存，支持 $LaTeX$ 公式）"
          className="text-xs"
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {commentDirty && (
              <span className="text-[11px] font-medium text-[var(--verdict-review)]">评语有未保存更改</span>
            )}
            {item.aiMeta ? (
              <button
                type="button"
                aria-expanded={metaOpen}
                onClick={() => setMetaOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <Cpu className="h-3 w-3" />
                <span>{item.aiMeta.model}</span>
                <span>· {formatDuration(item.aiMeta.durationMs)}</span>
                <ChevronRight
                  className={`h-3 w-3 transition-transform duration-150 ${metaOpen ? 'rotate-90' : ''}`}
                />
              </button>
            ) : !commentDirty ? (
              <span className="text-[11px] text-[var(--ink-muted)]">改分后自动同步总分与错题本</span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1">
            {commentDirty && (
              <Button size="sm" variant="primary" loading={patchMutation.isPending} onClick={commitComment}>
                保存评语
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              title="将本题原地拆分为多个小问（如 19 → 19(1), 19(2)）"
              onClick={() => onRequestSplit(item)}
            >
              <Scissors className="h-3.5 w-3.5" />
              拆小问
            </Button>
            {nextItem && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || nextItem.status === 'regrading'}
                title={`将第 ${item.questionNo} 题与第 ${nextItem.questionNo} 题合并`}
                onClick={() => onRequestMergeWithNext(item, nextItem)}
              >
                <Merge className="h-3.5 w-3.5" />
                合下题
              </Button>
            )}
            <div className="inline-flex items-center">
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                title="一键以 2400px 高清原图和本批模板立即重批此题（不锁整卷）"
                onClick={() => onQuickRegrade(item)}
              >
                <RotateCw className={`h-3.5 w-3.5 ${isRegrading ? 'animate-spin' : ''}`} />
                {isRegrading ? '重批中' : 'AI 重批此题'}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={`第 ${item.questionNo} 题更多重批选项`}
                    title="带补充口径或临时切换模板重批"
                    className="px-1"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => onOpenCustomRegrade(item)}>
                    <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                    带补充口径 / 换模板重批…
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              title="删除此误识别题"
              aria-label={`删除第 ${item.questionNo} 题`}
              onClick={() => onRequestDelete(item)}
              className="text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)]"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        {metaOpen && item.aiMeta && (
          <div className="rounded bg-[var(--bg-subtle)] p-2 font-mono-data text-[11px] text-[var(--ink-secondary)] space-y-1">
            <p>
              Tokens: {item.aiMeta.inputTokens} in / {item.aiMeta.outputTokens} out · 成本{' '}
              {formatUsd(item.aiMeta.costUsd)}
            </p>
            {item.aiMeta.toolCalls && item.aiMeta.toolCalls.length > 0 && (
              <ul className="space-y-0.5 text-[10px]">
                {item.aiMeta.toolCalls.map((t, i) => (
                  <li key={i}>
                    [{t.tool}] {t.summary} ({formatDuration(t.durationMs)})
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}

export function SubmissionGradePage() {
  const { batchId, submissionId } = useParams<{ batchId: string; submissionId: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { autoAdvanceOnReview, setAutoAdvanceOnReview, setShortcutsHelpOpen } = useWorkbenchStore();
  const prefersReducedMotion = useReducedMotion();
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  // 复用父级 BatchLayout 共享的单一 SSE 连接，不重复建立 EventSource
  const { connection } = useBatchStream();
  const safeStorage =
    typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function'
      ? window.localStorage
      : undefined;
  const splitLayout = useDefaultLayout({ id: 'tiji-grade-split-v1', storage: safeStorage });

  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState<ResultFilter>('all');
  const [selectedResultId, setSelectedResultId] = useState<string | null>(null);
  const [regradeTarget, setRegradeTarget] = useState<{
    resultId: string;
    questionNo: string;
    submissionLabel: string;
  } | null>(null);
  const [regradeInstructions, setRegradeInstructions] = useState('');
  const [regradeTemplateId, setRegradeTemplateId] = useState('');
  const [pendingRegradeIds, setPendingRegradeIds] = useState<Record<string, boolean>>({});

  // 原地拆题、合题、补漏题、删题、固化标准卷与 PDF 预览抽屉状态
  const [splitTarget, setSplitTarget] = useState<ResultItem | null>(null);
  const [splitParts, setSplitParts] = useState<SplitPartDraft[]>([]);
  const [splitAutoRegrade, setSplitAutoRegrade] = useState(true);

  const [mergeTarget, setMergeTarget] = useState<{
    first: ResultItem;
    second: ResultItem;
    questionNo: string;
    maxScore: string;
  } | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [addNo, setAddNo] = useState('');
  const [addMaxScore, setAddMaxScore] = useState('5');
  const [addPage, setAddPage] = useState('1');
  const [addAutoRegrade, setAddAutoRegrade] = useState(true);

  const [deleteTarget, setDeleteTarget] = useState<ResultItem | null>(null);

  const [promoteOpen, setPromoteOpen] = useState(false);
  const [promoteTitle, setPromoteTitle] = useState('');
  const [promoteSubject, setPromoteSubject] = useState('数学');

  const [pdfPreviewOpen, setPdfPreviewOpen] = useState(false);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const pdfUrlRef = useRef<string | null>(null);
  const pdfAbortRef = useRef<AbortController | null>(null);
  const pdfReqIdRef = useRef(0);
  const mountedRef = useRef(true);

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
  const gradeTemplatesQuery = useQuery({
    queryKey: ['prompt-templates', 'grade'],
    queryFn: () => api.listPromptTemplates('grade'),
  });

  const batch = batchQuery.data;
  const submission = subQuery.data;
  const results = submission?.results ?? [];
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
  const batchTemplateName = useMemo(
    () => resolvePromptTemplateName(usableGradeTemplates, batch?.promptTemplateId, 'grade', gradeTemplatesLoadState),
    [usableGradeTemplates, batch?.promptTemplateId, gradeTemplatesLoadState],
  );
  const regradeTemplateOptions = useMemo(() => {
    const base = buildPromptSelectOptions(
      usableGradeTemplates,
      'grade',
      batch?.promptTemplateId ?? undefined,
      `沿用本批模板（${batchTemplateName}）`,
      undefined,
      gradeTemplatesLoadState,
    );
    const systemDefaultName = resolvePromptTemplateName(usableGradeTemplates, DEFAULT_GRADE_PROMPT_ID, 'grade');
    return [
      base[0],
      {
        value: REGRADE_SYSTEM_DEFAULT_VALUE,
        label: `恢复系统默认（${systemDefaultName}）`,
      },
      ...base.slice(1),
    ];
  }, [usableGradeTemplates, batch?.promptTemplateId, batchTemplateName, gradeTemplatesLoadState]);

  const batchMismatch = Boolean(submission && batchId && submission.batchId !== batchId);

  const filteredResults = useMemo(() => {
    if (filter === 'needs_review') return results.filter((r) => r.status === 'needs_review');
    if (filter === 'wrong') return results.filter((r) => ['wrong', 'partial', 'blank'].includes(r.verdict));
    return results;
  }, [results, filter]);

  // 整卷 AI 成本/Token/耗时聚合：按 callId（含重叠窗口 extraCalls）严格去重，串行多窗口耗时累加
  const aiSummaryMeta = useMemo(() => {
    let tokens = 0;
    let durationMs = 0;
    let costUsd = 0;
    const seen = new Set<string>();
    for (const r of results) {
      if (!r.aiMeta) continue;
      const calls = [
        {
          key: r.aiMeta.callId
            ? `id:${r.aiMeta.callId}`
            : `legacy:${r.aiMeta.model}:${r.aiMeta.durationMs}:${r.aiMeta.inputTokens}:${r.aiMeta.outputTokens}`,
          tokens: r.aiMeta.inputTokens + r.aiMeta.outputTokens,
          durationMs: r.aiMeta.durationMs,
          costUsd: r.aiMeta.costUsd ?? 0,
        },
        ...(r.aiMeta.extraCalls ?? []).map((ex) => ({
          key: `id:${ex.callId}`,
          tokens: ex.inputTokens + ex.outputTokens,
          durationMs: ex.durationMs,
          costUsd: ex.costUsd ?? 0,
        })),
      ];
      for (const c of calls) {
        if (seen.has(c.key)) continue;
        seen.add(c.key);
        tokens += c.tokens;
        durationMs += c.durationMs;
        costUsd += c.costUsd;
      }
    }
    return seen.size > 0 ? { tokens, durationMs, costUsd } : null;
  }, [results]);

  // 同批次内上一份/下一份答卷切换 & 下一份待核答卷
  const siblingSubs = batch?.submissions ?? [];
  const subIdx = siblingSubs.findIndex((s) => s.id === submissionId);
  const nextReviewSub = useMemo(
    () => siblingSubs.find((s) => s.id !== submissionId && s.status === 'done' && s.needsReviewCount > 0) ?? null,
    [siblingSubs, submissionId],
  );

  // 切换答卷或切换筛选条件时，保证当前选题始终在当前可见列表内，绝不隐藏误改
  useEffect(() => {
    if (!filteredResults.length) {
      if (selectedResultId !== null) setSelectedResultId(null);
      return;
    }
    if (selectedResultId && filteredResults.some((r) => r.id === selectedResultId)) return;
    const firstReview = filteredResults.find((r) => r.status === 'needs_review');
    const initial = firstReview ?? filteredResults[0];
    setSelectedResultId(initial.id);
    setPage(initial.page || 1);
  }, [filteredResults, selectedResultId]);

  // 键盘切题或改判自动跳题时，确保当前选题平滑滚入可见区域，不改屏外题
  useEffect(() => {
    if (!selectedResultId) return;
    const el = cardRefs.current.get(selectedResultId);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({
        block: 'nearest',
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
      });
    }
  }, [selectedResultId, prefersReducedMotion]);

  const closePdfPreview = useCallback(() => {
    pdfReqIdRef.current += 1;
    pdfAbortRef.current?.abort();
    pdfAbortRef.current = null;
    if (pdfUrlRef.current) {
      URL.revokeObjectURL(pdfUrlRef.current);
      pdfUrlRef.current = null;
    }
    setPdfPreviewUrl(null);
    setPdfLoading(false);
    setPdfPreviewOpen(false);
  }, []);

  // 卸载时中止未完成请求并释放 PDF Blob URL
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pdfReqIdRef.current += 1;
      pdfAbortRef.current?.abort();
      pdfAbortRef.current = null;
      if (pdfUrlRef.current) {
        URL.revokeObjectURL(pdfUrlRef.current);
        pdfUrlRef.current = null;
      }
    };
  }, []);

  const openPdfPreview = async () => {
    if (!submission) return;
    pdfAbortRef.current?.abort();
    const controller = new AbortController();
    pdfAbortRef.current = controller;
    const reqId = ++pdfReqIdRef.current;
    setPdfPreviewOpen(true);
    setPdfLoading(true);
    try {
      const blob = await api.fetchSubmissionPdfBlob(submission.id, controller.signal);
      // 响应返回时若已卸载、关闭或被更新请求取代，直接丢弃，绝不泄漏 Blob URL
      if (!mountedRef.current || pdfReqIdRef.current !== reqId) return;
      if (pdfUrlRef.current) URL.revokeObjectURL(pdfUrlRef.current);
      const url = URL.createObjectURL(blob);
      pdfUrlRef.current = url;
      setPdfPreviewUrl(url);
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current || pdfReqIdRef.current !== reqId) return;
      push((err as Error).message, 'error');
      setPdfPreviewOpen(false);
    } finally {
      if (mountedRef.current && pdfReqIdRef.current === reqId) setPdfLoading(false);
    }
  };

  const advanceToNextReview = useCallback(
    (justReviewedId: string) => {
      if (!autoAdvanceOnReview) return;
      const curIdx = results.findIndex((r) => r.id === justReviewedId);
      const remaining = [
        ...results.slice(curIdx + 1),
        ...results.slice(0, Math.max(0, curIdx)),
      ].find((r) => r.id !== justReviewedId && r.status === 'needs_review');
      if (remaining) {
        setSelectedResultId(remaining.id);
        setPage(remaining.page || 1);
      }
    },
    [autoAdvanceOnReview, results],
  );

  const quickShortcutPatchMutation = useMutation({
    mutationFn: async ({
      resultId,
      body,
    }: {
      resultId: string;
      body: Parameters<typeof api.patchResult>[1];
      questionNo: string;
      label: string;
      wasNeedsReview: boolean;
    }) => {
      const updated = await api.patchResult(resultId, body);
      const undoToken = api.getLastUndoToken(resultId);
      return { updated, undoToken };
    },
    onSuccess: ({ updated, undoToken }, vars) => {
      void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push(`第 ${vars.questionNo} 题已标为${vars.label}`, 'success', {
        action: undoToken
          ? {
              label: '撤销',
              onClick: () => {
                void api
                  .undoResult(vars.resultId, undoToken)
                  .then(() => {
                    void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
                    void queryClient.invalidateQueries({ queryKey: ['batches'] });
                    void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
                    push(`已精确撤销第 ${vars.questionNo} 题改判`, 'info');
                  })
                  .catch((e) => push((e as Error).message, 'error'));
              },
            }
          : undefined,
      });
      if (vars.wasNeedsReview && updated.status === 'ok') advanceToNextReview(vars.resultId);
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  // 阅卷键盘流：Alt+↑/↓ 切题、C 满分、W 0分、[ / ] 切上下份卷
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // 跨批次不匹配或加载失败渲染错误页时彻底禁用全局快捷键，绝不可改判不可见答卷
      if (batchMismatch || subQuery.isError || !submission) return;
      if (
        e.defaultPrevented ||
        e.repeat ||
        e.isComposing ||
        regradeTarget ||
        splitTarget ||
        mergeTarget ||
        addOpen ||
        deleteTarget ||
        promoteOpen ||
        document.querySelector('[role="dialog"]')
      ) {
        return;
      }
      const inInput =
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement;

      if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && filteredResults.length) {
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
        return;
      }

      if (inInput || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '[' && subIdx > 0) {
        e.preventDefault();
        navigate(`/batches/${batchId}/submissions/${siblingSubs[subIdx - 1].id}`);
        return;
      }
      if (e.key === ']' && subIdx >= 0 && subIdx < siblingSubs.length - 1) {
        e.preventDefault();
        navigate(`/batches/${batchId}/submissions/${siblingSubs[subIdx + 1].id}`);
        return;
      }

      // 严禁改判被筛选隐藏的题目：始终只从当前可见的 filteredResults 查找目标题
      const selected = filteredResults.find((r) => r.id === selectedResultId);
      if (!selected || submission?.status !== 'done' || selected.status === 'regrading') return;
      const lower = e.key.toLowerCase();
      if (lower === 'c' || lower === 'w') {
        e.preventDefault();
        quickShortcutPatchMutation.mutate({
          resultId: selected.id,
          body: lower === 'c' ? { verdict: 'correct', score: selected.maxScore } : { verdict: 'wrong', score: 0 },
          questionNo: selected.questionNo,
          label: lower === 'c' ? '满分' : '0 分',
          wasNeedsReview: selected.status === 'needs_review',
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    filteredResults,
    selectedResultId,
    regradeTarget,
    splitTarget,
    mergeTarget,
    addOpen,
    deleteTarget,
    promoteOpen,
    subIdx,
    siblingSubs,
    batchId,
    navigate,
    results,
    batchMismatch,
    subQuery.isError,
    submission,
    quickShortcutPatchMutation,
  ]);

  const rerunSubMutation = useMutation({
    mutationFn: () => api.runSubmission(submission!.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      push('已重新提交本卷 AI 批改', 'info');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const regradeMutation = useMutation({
    mutationFn: ({ resultId, input }: { resultId: string; input?: RegradeInput }) =>
      input ? api.regradeResult(resultId, input) : api.regradeResult(resultId),
    onMutate: ({ resultId }) => {
      setPendingRegradeIds((prev) => ({ ...prev, [resultId]: true }));
    },
    onSuccess: (_res, vars) => {
      if (regradeTarget?.resultId === vars.resultId) {
        setRegradeTarget(null);
        setRegradeInstructions('');
        setRegradeTemplateId('');
      }
      void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
      push('已提交单题 2400px 高清 AI 重批，其余题目可继续正常改分', 'info');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: (_data, _err, vars) => {
      setPendingRegradeIds((prev) => {
        if (!prev[vars.resultId]) return prev;
        const next = { ...prev };
        delete next[vars.resultId];
        return next;
      });
    },
  });

  const splitMutation = useMutation({
    mutationFn: () => {
      if (!splitTarget) throw new Error('未选择拆题目标');
      const parts = splitParts.map((p) => {
        const maxScore = Number(p.maxScore);
        const scoreNum = p.score.trim() ? Number(p.score) : undefined;
        if (!p.questionNo.trim()) throw new Error('每道小问题号不能为空');
        if (!Number.isFinite(maxScore) || maxScore <= 0) throw new Error(`「${p.questionNo}」满分须大于 0`);
        if (scoreNum !== undefined && (!Number.isFinite(scoreNum) || scoreNum < 0 || scoreNum > maxScore)) {
          throw new Error(`「${p.questionNo}」得分须在 0 到 ${maxScore} 之间`);
        }
        return {
          questionNo: p.questionNo.trim(),
          maxScore,
          ...(scoreNum !== undefined ? { score: scoreNum } : {}),
          ...(p.comment.trim() ? { comment: p.comment.trim() } : {}),
        };
      });
      return api.splitResult(splitTarget.id, { parts, autoRegrade: splitAutoRegrade });
    },
    onSuccess: (created) => {
      setSplitTarget(null);
      if (created[0]) setSelectedResultId(created[0].id);
      void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push(
        splitAutoRegrade
          ? `已拆分为 ${created.length} 道小问并提交 AI 定向重批`
          : `已拆分为 ${created.length} 道小问`,
        'success',
      );
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const mergeMutation = useMutation({
    mutationFn: () => {
      if (!mergeTarget || !submission) throw new Error('未选择合并目标');
      const maxScore = Number(mergeTarget.maxScore);
      if (!Number.isFinite(maxScore) || maxScore <= 0) throw new Error('合并后满分须大于 0');
      return api.mergeResults(submission.id, {
        resultIds: [mergeTarget.first.id, mergeTarget.second.id],
        questionNo: mergeTarget.questionNo.trim() || mergeTarget.first.questionNo,
        maxScore,
      });
    },
    onSuccess: (merged) => {
      setMergeTarget(null);
      setSelectedResultId(merged.id);
      void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push(`已合并为第 ${merged.questionNo} 题`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const addResultMutation = useMutation({
    mutationFn: () => {
      if (!submission) throw new Error('答卷不存在');
      const maxScore = Number(addMaxScore);
      const pg = Number(addPage) || 1;
      if (!addNo.trim()) throw new Error('请填写题号');
      if (!Number.isFinite(maxScore) || maxScore <= 0) throw new Error('满分须大于 0');
      return api.createQuestionResult(submission.id, {
        questionNo: addNo.trim(),
        page: pg,
        maxScore,
        autoRegrade: addAutoRegrade,
      });
    },
    onSuccess: (created) => {
      setAddOpen(false);
      setAddNo('');
      setSelectedResultId(created.id);
      setPage(created.page);
      void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      push(
        addAutoRegrade ? `已补录第 ${created.questionNo} 题并启动 AI 批改` : `已补录第 ${created.questionNo} 题`,
        'success',
      );
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const deleteResultMutation = useMutation({
    mutationFn: (id: string) => api.deleteResult(id),
    onSuccess: () => {
      setDeleteTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push('已删除该题并重算总分', 'info');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const promotePaperMutation = useMutation({
    mutationFn: () => {
      if (!batch || !submission) throw new Error('缺少批次信息');
      return api.promoteBatchPaper(batch.id, {
        submissionId: submission.id,
        title: promoteTitle.trim() || `${batch.title} · 标准试卷`,
        subject: promoteSubject.trim(),
      });
    },
    onSuccess: (res) => {
      setPromoteOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      push(`已固化为标准试卷（共 ${res.questionCount} 题）并关联本批答卷`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  if (subQuery.isLoading || batchQuery.isLoading) {
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <div className="flex h-14 items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-5">
          <Skeleton className="h-5 w-52" />
          <Skeleton className="h-7 w-36" />
        </div>
        <div className="flex flex-1 gap-4 p-5">
          <Skeleton className="h-full flex-[3] rounded-lg" />
          <div className="flex flex-[2] flex-col gap-3">
            <Skeleton className="h-28 w-full rounded-lg" />
            <Skeleton className="h-28 w-full rounded-lg" />
            <Skeleton className="h-28 w-full rounded-lg" />
          </div>
        </div>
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

  const isLiveGrading = submission.status === 'queued' || submission.status === 'grading';
  const regradingCount = results.filter((r) => r.status === 'regrading').length;
  // 必须同时排除仍在单题重批（regrading）的题目，避免拆题自动重批尚未出分就提前显示“本卷已核清”
  const isVerifiedClear =
    submission.status === 'done' &&
    results.length > 0 &&
    submission.needsReviewCount === 0 &&
    regradingCount === 0;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* 顶栏 */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-5 py-2.5">
        <div className="flex min-w-0 items-center gap-3">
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
              {regradingCount > 0 && (
                <Badge tone="info" pulse>
                  {regradingCount} 题重批中
                </Badge>
              )}
              {isVerifiedClear && (
                <ClearCelebration>
                  <Badge tone="correct">
                    <CheckCircle2 className="h-3 w-3" />
                    本卷已核清
                  </Badge>
                </ClearCelebration>
              )}
              {aiSummaryMeta && (
                <span
                  className="hidden rounded border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono-data text-[10px] text-[var(--ink-muted)] lg:inline-flex items-center gap-1"
                  title="本卷 AI 批改累计资源消耗"
                >
                  <Cpu className="h-3 w-3" />
                  {aiSummaryMeta.tokens.toLocaleString()} tok · {formatDuration(aiSummaryMeta.durationMs)}
                  {aiSummaryMeta.costUsd > 0 ? ` · ${formatUsd(aiSummaryMeta.costUsd)}` : ''}
                </span>
              )}
            </div>
            <p className="text-[11px] text-[var(--ink-muted)]">
              {batch?.title} · 点「满分 / 0分 / 输分」即刻保存（3 秒可撤销），支持 Alt+↑/↓ 切题、C 满分、W 0分
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isLiveGrading && connection === 'connected' && (
            <Badge tone="info" pulse>
              <Radio className="h-3 w-3" />
              实时同步中
            </Badge>
          )}

          {isVerifiedClear && nextReviewSub && (
            <Button
              size="sm"
              variant="brand"
              onClick={() => navigate(`/batches/${batchId}/submissions/${nextReviewSub.id}`)}
            >
              下一份待核卷（{nextReviewSub.label}）
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          )}

          {siblingSubs.length > 1 && subIdx >= 0 && (
            <div className="flex items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)]">
              <button
                type="button"
                disabled={subIdx <= 0}
                onClick={() => navigate(`/batches/${batchId}/submissions/${siblingSubs[subIdx - 1].id}`)}
                className="px-2 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-35 cursor-pointer"
                aria-label="上一份答卷"
                title="上一份答卷 ([)"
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
                title="下一份答卷 (])"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}

          {submission.status === 'done' && !batch?.paperId && results.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setPromoteTitle(`${batch?.title ?? '阅卷任务'} · 标准卷`);
                setPromoteOpen(true);
              }}
            >
              <FileCode2 className="h-3.5 w-3.5" />
              固化为标准卷
            </Button>
          )}

          {submission.status === 'done' && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="secondary">
                  <Download className="h-3.5 w-3.5" />
                  批注 PDF
                  <ChevronDown className="h-3 w-3 opacity-70" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => void openPdfPreview()}>
                  <Eye className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  在线预览红笔批注 PDF
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() =>
                    void api
                      .downloadSubmissionPdf(submission.id, submission.label)
                      .catch((e) => push((e as Error).message, 'error'))
                  }
                >
                  <Download className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  下载批注 PDF 到本地
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          <IconButton
            aria-label="快捷键速查"
            tooltip="阅卷快捷键速查"
            shortcut="?"
            onClick={() => setShortcutsHelpOpen(true)}
            className="border border-[var(--border-default)]"
          >
            <Keyboard className="h-3.5 w-3.5" />
          </IconButton>
        </div>
      </header>

      {/* 双栏主舞台（百分比布局并持久化至 localStorage）：左原生高清阅读器 + 右 5 态工作栏 */}
      <Group
        orientation="horizontal"
        defaultLayout={splitLayout.defaultLayout}
        onLayoutChanged={splitLayout.onLayoutChanged}
        className="min-h-0 flex-1 overflow-hidden"
      >
        <Panel id="viewer" defaultSize="58%" minSize="32%" className="min-w-0">
          <PageViewer
            documentKey={submission.id}
            imageUrl={imageUrl}
            page={page}
            totalPages={Math.max(1, submission.pageCount)}
            onPageChange={setPage}
            anchor={anchor}
          />
        </Panel>

        <Separator className="tiji-resize-handle" aria-label="拖拽调节左右分栏宽度" />

        <Panel id="cards" defaultSize="42%" minSize="28%" className="flex min-w-[340px] flex-col bg-[var(--bg-canvas)]">
          {/* 顶部筛选条：明确两行防窄栏杂乱换行，筛选用统一 SegmentedControl 滑块 */}
          <div className="shrink-0 space-y-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <SegmentedControl
                aria-label="题目筛选"
                size="xs"
                value={filter}
                onValueChange={setFilter}
                options={[
                  { value: 'all', label: `全部（${results.length}）` },
                  {
                    value: 'needs_review',
                    label: `存疑（${results.filter((r) => r.status === 'needs_review').length}）`,
                  },
                  {
                    value: 'wrong',
                    label: `失分（${results.filter((r) => ['wrong', 'partial', 'blank'].includes(r.verdict)).length}）`,
                  },
                ]}
              />
              {submission.status === 'done' && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setAddPage(String(page));
                    setAddOpen(true);
                  }}
                >
                  <Plus className="h-3.5 w-3.5" />
                  补漏题
                </Button>
              )}
            </div>
            <div className="flex items-center justify-between text-[11px] text-[var(--ink-muted)]">
              <label className="inline-flex items-center gap-1.5 text-[var(--ink-secondary)] cursor-pointer select-none">
                <Switch checked={autoAdvanceOnReview} onCheckedChange={setAutoAdvanceOnReview} />
                <span>改判后自动跳下一道存疑题</span>
              </label>
              <span className="font-mono-data">Alt+↑/↓ 切题 · C 满分 · W 0分</span>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
            {/* 状态 2：LIVE_GRADING 实时直播进度态 */}
            {isLiveGrading ? (
              <Card className="border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)]/45 p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--verdict-info)]">
                    <Sparkles className="h-4 w-4 animate-pulse" />
                    <span>{submission.status === 'queued' ? '答卷已入队，等待后台引擎启动…' : 'AI 正在整卷直批中'}</span>
                  </div>
                  <Badge tone="info" pulse>
                    {subMeta.label}
                  </Badge>
                </div>
                <div className="rounded-md border border-[var(--verdict-info-border)]/70 bg-[var(--bg-surface)] px-3 py-2.5 text-xs text-[var(--ink-primary)]">
                  <p className="font-medium">
                    当前步骤：{submission.progressText || '正在准备整卷多模态上下文…'}
                  </p>
                  <p className="mt-1 text-[11px] text-[var(--ink-muted)]">
                    {submission.pageCount > 0
                      ? `已渲染 ${submission.pageCount} 页原卷，可先在左侧翻阅原图；批改完成后本栏将自动刷出全部得分卡。`
                      : '渲染完成后左侧将立即出现高清原卷。'}
                  </p>
                </div>
                <div className="space-y-2 pt-1">
                  <Skeleton className="h-16 w-full rounded-lg" />
                  <Skeleton className="h-16 w-full rounded-lg" />
                </div>
              </Card>
            ) : submission.status === 'failed' ? (
              /* 状态 2b：FAILED 明确归因与一键重试 */
              <Card className="border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/40 p-5 space-y-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--verdict-wrong)]">
                  <AlertCircle className="h-4 w-4" />
                  <span>本卷批改未能完成</span>
                </div>
                <p className="text-xs text-[var(--ink-primary)] leading-relaxed">
                  {submission.error || '上游模型接口异常或输出超限，请检查模型配置后重试。'}
                </p>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="brand"
                    loading={rerunSubMutation.isPending}
                    onClick={() => rerunSubMutation.mutate()}
                  >
                    <RotateCw className="h-3.5 w-3.5" />
                    一键重新批改本卷
                  </Button>
                </div>
              </Card>
            ) : filteredResults.length === 0 ? (
              <div className="py-12 text-center text-xs text-[var(--ink-muted)]">
                {results.length === 0
                  ? '本卷未识别出题目结果，可点击上方「+ 补漏题」手动添加或重新批改。'
                  : '当前筛选条件下没有题目'}
              </div>
            ) : (
              <AnimatePresence initial={false}>
                {filteredResults.map((item) => {
                  // 始终基于完整有序题单判断紧邻下一题（仅当紧邻题存在且在当前视图可见时允许合并，严禁隔题合并）
                  const fullIdx = results.findIndex((r) => r.id === item.id);
                  const adjacentNext = fullIdx >= 0 ? (results[fullIdx + 1] ?? null) : null;
                  const canMergeNext =
                    adjacentNext && (filter === 'all' || filteredResults.some((r) => r.id === adjacentNext.id))
                      ? adjacentNext
                      : null;
                  return (
                  <AnimatedLayoutItem
                    key={item.id}
                    ref={(node) => {
                      if (node) cardRefs.current.set(item.id, node);
                      else cardRefs.current.delete(item.id);
                    }}
                  >
                    <QuestionResultCard
                      item={item}
                      nextItem={canMergeNext}
                      selected={item.id === selectedResultId}
                      regradingPending={Boolean(pendingRegradeIds[item.id])}
                      submissionDone={submission.status === 'done'}
                      onSelect={() => {
                        setSelectedResultId(item.id);
                        setPage(item.page || 1);
                      }}
                      onAfterReview={advanceToNextReview}
                      onQuickRegrade={(target) => {
                        regradeMutation.mutate({ resultId: target.id });
                      }}
                      onOpenCustomRegrade={(target) => {
                        setRegradeInstructions('');
                        setRegradeTemplateId('');
                        setRegradeTarget({
                          resultId: target.id,
                          questionNo: target.questionNo,
                          submissionLabel: submission.label,
                        });
                      }}
                      onRequestSplit={(target) => {
                        setSplitTarget(target);
                        setSplitParts(defaultSplitParts(target));
                        setSplitAutoRegrade(true);
                      }}
                      onRequestMergeWithNext={(first, second) =>
                        setMergeTarget({
                          first,
                          second,
                          questionNo: first.questionNo,
                          maxScore: String(Number((first.maxScore + second.maxScore).toFixed(2))),
                        })
                      }
                      onRequestDelete={(target) => setDeleteTarget(target)}
                    />
                  </AnimatedLayoutItem>
                  );
                })}
              </AnimatePresence>
            )}
          </div>
        </Panel>
      </Group>

      {/* 单题带补充口径 / 换模板重批弹窗 */}
      <ModalDialog
        open={Boolean(regradeTarget)}
        preventClose={regradeMutation.isPending}
        onClose={() => {
          if (regradeMutation.isPending) return;
          setRegradeTarget(null);
          setRegradeInstructions('');
          setRegradeTemplateId('');
        }}
        title={`带补充口径 / 换模板重批「${regradeTarget?.submissionLabel ?? ''}」第 ${regradeTarget?.questionNo ?? ''} 题`}
        description="单题重批默认使用 2400px 高清原图并仅锁定这一题（不锁整卷），其余题目仍可正常改分。"
        widthClass="max-w-lg"
        footer={
          <>
            <Button
              variant="secondary"
              disabled={regradeMutation.isPending}
              onClick={() => {
                setRegradeTarget(null);
                setRegradeInstructions('');
                setRegradeTemplateId('');
              }}
            >
              取消
            </Button>
            <Button
              variant="brand"
              loading={regradeMutation.isPending}
              onClick={() => {
                if (!regradeTarget) return;
                const trimmed = regradeInstructions.trim();
                const isSystemDefault = regradeTemplateId === REGRADE_SYSTEM_DEFAULT_VALUE;
                const hasTemplateOverride = isSystemDefault || Boolean(regradeTemplateId);
                const hasOverride = Boolean(trimmed || hasTemplateOverride);
                regradeMutation.mutate({
                  resultId: regradeTarget.resultId,
                  input: hasOverride
                    ? {
                        ...(trimmed ? { instructions: trimmed } : {}),
                        ...(isSystemDefault
                          ? { promptTemplateId: null }
                          : regradeTemplateId
                            ? { promptTemplateId: regradeTemplateId }
                            : {}),
                      }
                    : undefined,
                });
              }}
            >
              确认重批此题
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
            将以 <strong>2400px 高清原图</strong> 重新审阅{' '}
            <strong>{regradeTarget?.submissionLabel}</strong> 的第{' '}
            <strong>{regradeTarget?.questionNo}</strong> 题并覆盖该题当前得分与评语（当前本批口径：
            <strong>{batchTemplateName}</strong>）。
          </p>

          <div className="space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3">
            <Field
              label="本次单题临时补充口径（可选）"
              hint="仅对本次单题重批生效，不会修改批次设置。"
            >
              <Textarea
                rows={3}
                value={regradeInstructions}
                onChange={(e) => setRegradeInstructions(e.target.value)}
                placeholder="例如：本题重点核查第二步移项符号，若符号有误扣 2 分"
                className="bg-[var(--bg-surface)] text-xs"
                autoFocus
              />
            </Field>
            <Field label="临时切换批改口径模板（可选）">
              <Select
                aria-label="单题重批口径模板"
                value={regradeTemplateId}
                options={regradeTemplateOptions}
                onValueChange={setRegradeTemplateId}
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
        </div>
      </ModalDialog>

      {/* 原地拆题弹窗 */}
      <ModalDialog
        open={Boolean(splitTarget)}
        onClose={() => setSplitTarget(null)}
        title={`原地拆题 · 第 ${splitTarget?.questionNo ?? ''} 题`}
        description="把合并的大题拆成多个小问（如 19 → 19(1), 19(2)），可选择拆完立即对各小问触发 AI 定向重批。"
        maxWidth="max-w-xl"
        footer={
          <>
            <Button variant="secondary" onClick={() => setSplitTarget(null)}>
              取消
            </Button>
            <Button variant="brand" loading={splitMutation.isPending} onClick={() => splitMutation.mutate()}>
              确认拆分（{splitParts.length} 题）
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {splitTarget && (
            <div className="flex items-center justify-between rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-1.5 text-xs">
              <span className="text-[var(--ink-secondary)]">小问满分合计核对</span>
              <span
                className={`font-mono-data font-semibold ${
                  Math.abs(
                    splitParts.reduce((sum, p) => sum + (Number(p.maxScore) || 0), 0) - splitTarget.maxScore,
                  ) < 0.001
                    ? 'text-[var(--verdict-correct)]'
                    : 'text-[var(--verdict-review)]'
                }`}
              >
                {formatScore(splitParts.reduce((sum, p) => sum + (Number(p.maxScore) || 0), 0))} / 原题{' '}
                {formatScore(splitTarget.maxScore)} 分
              </span>
            </div>
          )}
          {splitParts.map((part, idx) => (
            <div
              key={idx}
              className="grid grid-cols-12 items-end gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 p-2.5"
            >
              <div className="col-span-4">
                <Field label={`小问 ${idx + 1} 题号`} required>
                  <Input
                    value={part.questionNo}
                    onChange={(e) =>
                      setSplitParts((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, questionNo: e.target.value } : x)),
                      )
                    }
                  />
                </Field>
              </div>
              <div className="col-span-3">
                <Field label="满分" required>
                  <Input
                    type="number"
                    min="0.5"
                    step="0.5"
                    value={part.maxScore}
                    onChange={(e) =>
                      setSplitParts((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, maxScore: e.target.value } : x)),
                      )
                    }
                  />
                </Field>
              </div>
              <div className="col-span-4">
                <Field label={splitAutoRegrade ? '初始得分（由 AI 判）' : '当前得分（可留空）'}>
                  <Input
                    type="number"
                    min="0"
                    step="0.5"
                    disabled={splitAutoRegrade}
                    value={part.score}
                    onChange={(e) =>
                      setSplitParts((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, score: e.target.value } : x)),
                      )
                    }
                    placeholder={splitAutoRegrade ? '自动批改' : '留空标存疑'}
                  />
                </Field>
              </div>
              <div className="col-span-1 flex justify-end pb-1">
                {splitParts.length > 2 && (
                  <button
                    type="button"
                    onClick={() => setSplitParts((prev) => prev.filter((_, i) => i !== idx))}
                    className="rounded p-1 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
                    aria-label="移除该小问"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
            </div>
          ))}
          <div className="flex items-center justify-between pt-1">
            <Button
              size="sm"
              variant="secondary"
              disabled={splitParts.length >= 10}
              onClick={() => {
                const base = (splitTarget?.questionNo ?? '').replace(/[（(]\d+[)）]$/, '');
                setSplitParts((prev) => [
                  ...prev,
                  { questionNo: `${base}(${prev.length + 1})`, maxScore: '2', score: '', comment: '' },
                ]);
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              再加 1 道小问
            </Button>

            <label className="inline-flex items-center gap-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
              <Checkbox
                checked={splitAutoRegrade}
                onCheckedChange={(v) => setSplitAutoRegrade(Boolean(v))}
              />
              <span>拆完后立即对各小问启动 AI 定向重批</span>
            </label>
          </div>
        </div>
      </ModalDialog>

      {/* 原地合并相邻题弹窗 */}
      <ModalDialog
        open={Boolean(mergeTarget)}
        onClose={() => setMergeTarget(null)}
        title="合并两道误拆题"
        description="将两道被 AI 误拆开的题目合并为一道完整题目，得分、满分、作答与评语自动合并。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setMergeTarget(null)}>
              取消
            </Button>
            <Button variant="brand" loading={mergeMutation.isPending} onClick={() => mergeMutation.mutate()}>
              确认合并
            </Button>
          </>
        }
      >
        {mergeTarget && (
          <div className="space-y-3">
            <p className="text-xs text-[var(--ink-secondary)]">
              即将合并 <strong>第 {mergeTarget.first.questionNo} 题</strong> 与{' '}
              <strong>第 {mergeTarget.second.questionNo} 题</strong>：
            </p>
            <div className="grid grid-cols-2 gap-3">
              <Field label="合并后题号" required>
                <Input
                  value={mergeTarget.questionNo}
                  onChange={(e) =>
                    setMergeTarget((prev) => (prev ? { ...prev, questionNo: e.target.value } : null))
                  }
                />
              </Field>
              <Field label="合并后满分" required>
                <Input
                  type="number"
                  min="0.5"
                  step="0.5"
                  value={mergeTarget.maxScore}
                  onChange={(e) =>
                    setMergeTarget((prev) => (prev ? { ...prev, maxScore: e.target.value } : null))
                  }
                />
              </Field>
            </div>
          </div>
        )}
      </ModalDialog>

      {/* 原地补录漏题弹窗 */}
      <ModalDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="原地补录漏题"
        description="AI 漏看某道题时无需整卷重跑，原地补录题号与所在页码即可单题补批或人工给分。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setAddOpen(false)}>
              取消
            </Button>
            <Button variant="brand" loading={addResultMutation.isPending} onClick={() => addResultMutation.mutate()}>
              {addAutoRegrade ? '补录并启动 AI 批改' : '补录题目'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-3">
            <Field label="题号" required>
              <Input value={addNo} onChange={(e) => setAddNo(e.target.value)} placeholder="如 21 或 19(2)" />
            </Field>
            <Field label="满分" required>
              <Input type="number" min="0.5" step="0.5" value={addMaxScore} onChange={(e) => setAddMaxScore(e.target.value)} />
            </Field>
            <Field label="所在页码" required>
              <Input
                type="number"
                min="1"
                max={Math.max(1, submission.pageCount)}
                value={addPage}
                onChange={(e) => setAddPage(e.target.value)}
              />
            </Field>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-[var(--ink-primary)] cursor-pointer select-none">
            <Checkbox checked={addAutoRegrade} onCheckedChange={(v) => setAddAutoRegrade(Boolean(v))} />
            <span>补录后立即触发单题 AI 定向批改（不锁整卷）</span>
          </label>
        </div>
      </ModalDialog>

      {/* 删除幽灵题确认（Radix AlertDialog，默认焦点在取消） */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(v) => !v && setDeleteTarget(null)}
        title={`删除第 ${deleteTarget?.questionNo ?? ''} 题`}
        description="删除多余或误识别题目后，将自动重算本卷总分并清理对应自动错题，此操作不可撤销。"
        confirmLabel="确认删除"
        loading={deleteResultMutation.isPending}
        onConfirm={() => deleteTarget && deleteResultMutation.mutate(deleteTarget.id)}
      />

      {/* 自由批改一键固化为标准试卷 */}
      <ModalDialog
        open={promoteOpen}
        onClose={() => setPromoteOpen(false)}
        title="固化为本批标准试卷"
        description="无需跳去试卷库重传：直接将当前答卷整理好的题号与满分沉淀为结构化试卷并关联本批次全部答卷。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setPromoteOpen(false)}>
              取消
            </Button>
            <Button
              variant="brand"
              loading={promotePaperMutation.isPending}
              onClick={() => promotePaperMutation.mutate()}
            >
              确认固化并关联
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="标准试卷名称" required>
            <Input value={promoteTitle} onChange={(e) => setPromoteTitle(e.target.value)} />
          </Field>
          <Field label="学科">
            <Input value={promoteSubject} onChange={(e) => setPromoteSubject(e.target.value)} placeholder="如：数学" />
          </Field>
          <p className="text-xs text-[var(--ink-muted)]">
            固化后将生成包含当前 {results.length} 道题的试卷记录，后续可随时进入「试卷与题库」补全题干与标准答案。
          </p>
        </div>
      </ModalDialog>

      {/* 红笔批注 PDF 在线预览侧抽屉 */}
      <Sheet
        open={pdfPreviewOpen}
        onOpenChange={(open) => {
          if (!open) closePdfPreview();
          else setPdfPreviewOpen(true);
        }}
      >
        <SheetContent
          title={`红笔批注 PDF 预览 · ${submission.label}`}
          description="实时核查页边得分标注与中文评语排版，确认无误可直接下载归档"
          widthClass="max-w-4xl"
          headerRight={
            <Button
              size="sm"
              variant="brand"
              onClick={() =>
                void api
                  .downloadSubmissionPdf(submission.id, submission.label)
                  .catch((e) => push((e as Error).message, 'error'))
              }
            >
              <Download className="h-3.5 w-3.5" />
              下载 PDF
            </Button>
          }
        >
          {pdfLoading ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--ink-muted)]">
              <Spinner />
              正在生成并加载红笔批注 PDF…
            </div>
          ) : pdfPreviewUrl ? (
            <iframe
              src={pdfPreviewUrl}
              title="红笔批注 PDF 预览"
              className="h-full w-full border-0 bg-[var(--bg-stage)]"
            />
          ) : (
            <div className="p-8 text-center text-xs text-[var(--ink-muted)]">暂无可预览内容</div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
