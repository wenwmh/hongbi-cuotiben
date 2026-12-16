import { useEffect, useMemo, useState } from 'react';
import * as AlertDialogPrimitive from '@radix-ui/react-alert-dialog';
import { AlertTriangle, CheckCircle2, ChevronDown, Info, ShieldAlert } from 'lucide-react';
import type { PoolQuestionView } from '@hongbi/schema';
import { formatMathSummaryText } from '@/components/MathText';
import { Checkbox } from '@/components/ui/controls';
import { Button, Spinner } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import {
  questionDeleteApi,
  type QuestionDeletePreviewItem,
  type QuestionDeletePreviewResponse,
} from '@/lib/questionDeleteApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';

const EXTRA_LATEX_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\\odot\b/g, '⊙'],
  [/\\bigtriangleup\b/g, '△'],
  [/\\triangle\b/g, '△'],
  [/\\measuredangle\b/g, '∠'],
  [/\\angle\b/g, '∠'],
  [/\\perp\b/g, '⊥'],
  [/\\parallel\b/g, '∥'],
  [/\\cong\b/g, '≌'],
  [/\\sim\b/g, '∽'],
  [/\\degree\b/g, '°'],
  [/\^\s*\{\s*\\circ\s*\}|\^\s*\\circ\b/g, '°'],
  [/\\(?:d|t|c)?frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, '$1/$2'],
  [/\\(?:d|t|c)?frac\s*\{([^{}]+)\}\s*([0-9a-zA-Z])/g, '$1/$2'],
  [/\\(?:d|t|c)?frac\s*([0-9a-zA-Z])\s*\{([^{}]+)\}/g, '$1/$2'],
  [/\\(?:d|t|c)?frac\s*([0-9a-zA-Z])\s*([0-9a-zA-Z])/g, '$1/$2'],
  [/\\sqrt\s*([0-9a-zA-Z])/g, '√$1'],
  [/\\(?:left|right)\s*\./g, ''],
  [/\\(?:left|right|big|Big|bigg|Bigg)\b/g, ''],
  [/\\(?:text|textrm|textbf|textit|mathrm|mathbf|mathit)\s*\{([^{}]*)\}/g, '$1'],
  [/\\cdot\b/g, '·'],
  [/\\times\b/g, '×'],
  [/\\div\b/g, '÷'],
  [/\\pm\b/g, '±'],
  [/\\leq?\b/g, '≤'],
  [/\\geq?\b/g, '≥'],
  [/\\neq?\b/g, '≠'],
  [/\\approx\b/g, '≈'],
  [/\\pi\b/g, 'π'],
  [/\\alpha\b/g, 'α'],
  [/\\beta\b/g, 'β'],
  [/\\theta\b/g, 'θ'],
  [/\\quad\b|\\qquad\b|\\,|\\;|\\:|\\!/g, ' '],
];

/** 将题干中的 LaTeX 符号（含 \odot、\frac32 等简写）彻底净化为可读纯文本，并按指定字数单行截断 */
export function cleanQuestionPreviewText(raw: string | null | undefined, maxChars = 36): string {
  if (!raw?.trim()) return '题干待补全';
  let text = raw;
  for (const [pattern, replacement] of EXTRA_LATEX_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }
  let summary = formatMathSummaryText(text);
  // 兜底清除残留的裸 LaTeX 命令与定界符
  summary = summary
    .replace(/\\(?:odot|bigtriangleup|triangle|angle|frac|dfrac|tfrac|sqrt)/g, '')
    .replace(/\\[a-zA-Z]+/g, '')
    .replace(/[$]+/g, '')
    .replace(/[{}]/g, '')
    .replace(/([⊙△∠])\s+([A-Z])/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
  if (!summary) return '题干待补全';
  if (summary.length <= maxChars) return summary;
  return `${summary.slice(0, maxChars).trimEnd()}…`;
}

export interface DeleteConfirmSelection {
  targets: PoolQuestionView[];
  detachIds: Set<string>;
}

function buildFallbackPreview(rows: readonly PoolQuestionView[]): QuestionDeletePreviewResponse {
  const items: QuestionDeletePreviewItem[] = rows.map((q) =>
    q.usageCount === 0
      ? { id: q.id, category: 'direct', usageCount: 0, reason: null, papers: [] }
      : {
          id: q.id,
          category: 'blocked',
          usageCount: q.usageCount,
          reason: `试卷引用 ${q.usageCount} 次`,
          papers: [],
        },
  );
  const direct = items.filter((i) => i.category === 'direct').length;
  const blocked = items.length - direct;
  return {
    items,
    summary: { total: items.length, direct, detachable: 0, blocked },
  };
}

export function QuestionDeleteDialog({
  open,
  rows,
  allPageItems,
  busySkipped,
  inBasketIds,
  onCloseAutoFocus,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  rows: readonly PoolQuestionView[];
  allPageItems: readonly PoolQuestionView[];
  busySkipped: readonly PoolQuestionView[];
  inBasketIds: ReadonlySet<string>;
  onCloseAutoFocus?: (event: Event) => void;
  onCancel: () => void;
  onConfirm: (selection: DeleteConfirmSelection) => void;
}) {
  const rowIdsKey = useMemo(() => rows.map((q) => `${q.id}:${q.usageCount}`).join(','), [rows]);
  const needsServerPreview = useMemo(() => rows.some((q) => q.usageCount > 0), [rows]);

  const [previewState, setPreviewState] = useState<{
    key: string;
    data: QuestionDeletePreviewResponse;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [detachIdlePapers, setDetachIdlePapers] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);

  useEffect(() => {
    setDetachIdlePapers(false);
    setDetailsOpen(false);
    setPreviewError(null);
    if (!open || rows.length === 0) {
      setPreviewState(null);
      setLoading(false);
      return;
    }
    if (!needsServerPreview) {
      setPreviewState({ key: rowIdsKey, data: buildFallbackPreview(rows) });
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    const startedEpoch = getSessionEpoch();
    const isStale = () => controller.signal.aborted || getSessionEpoch() !== startedEpoch;

    setLoading(true);
    setPreviewState(null);

    void questionDeleteApi
      .previewDelete(
        rows.map((q) => q.id),
        { signal: controller.signal },
      )
      .then((res) => {
        if (isStale()) return;
        if (!res || !Array.isArray(res.items)) {
          setPreviewState({ key: rowIdsKey, data: buildFallbackPreview(rows) });
          return;
        }
        setPreviewState({ key: rowIdsKey, data: res });
      })
      .catch((err) => {
        if (isStale() || err instanceof StaleSessionError) return;
        setPreviewState({ key: rowIdsKey, data: buildFallbackPreview(rows) });
        setPreviewError('引用状态检查暂时不可用，已按保守策略跳过被试卷引用的题目。');
      })
      .finally(() => {
        if (!isStale()) setLoading(false);
      });

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, rowIdsKey, needsServerPreview]);

  const activePreview = useMemo(() => {
    if (!open || rows.length === 0) return null;
    if (!needsServerPreview) return buildFallbackPreview(rows);
    return previewState?.key === rowIdsKey ? previewState.data : null;
  }, [open, rows, needsServerPreview, previewState, rowIdsKey]);

  const effectiveLoading = open && needsServerPreview && (loading || !activePreview);

  const previewById = useMemo(
    () => new Map((activePreview?.items ?? []).map((item) => [item.id, item])),
    [activePreview],
  );

  const buckets = useMemo(() => {
    const direct: PoolQuestionView[] = [];
    const detachable: Array<{ q: PoolQuestionView; info: QuestionDeletePreviewItem }> = [];
    const blocked: Array<{ q: PoolQuestionView; info: QuestionDeletePreviewItem }> = [];
    for (const q of rows) {
      const info = previewById.get(q.id);
      if (!info) {
        blocked.push({
          q,
          info: {
            id: q.id,
            category: 'blocked',
            usageCount: q.usageCount,
            reason: q.usageCount > 0 ? `试卷引用 ${q.usageCount} 次` : '状态未确认，已跳过保护',
            papers: [],
          },
        });
      } else if (info.category === 'direct') {
        direct.push(q);
      } else if (info.category === 'detachable') {
        detachable.push({ q, info });
      } else {
        blocked.push({ q, info });
      }
    }
    return { direct, detachable, blocked };
  }, [rows, previewById]);

  const idlePaperTitles = useMemo(() => {
    const titles = new Set<string>();
    for (const entry of buckets.detachable) {
      for (const ref of entry.info.papers) {
        if (ref.title) titles.add(ref.title);
      }
    }
    return [...titles];
  }, [buckets.detachable]);

  const blockedReasonSummary = useMemo(() => {
    const reasons = new Set<string>();
    for (const entry of buckets.blocked) {
      if (entry.info.reason) reasons.add(entry.info.reason);
    }
    return [...reasons].slice(0, 3);
  }, [buckets.blocked]);

  const finalTargets = useMemo(() => {
    if (!detachIdlePapers) return buckets.direct;
    return [...buckets.direct, ...buckets.detachable.map((d) => d.q)];
  }, [buckets.direct, buckets.detachable, detachIdlePapers]);

  const detachableIds = useMemo(
    () => new Set(buckets.detachable.map((d) => d.q.id)),
    [buckets.detachable],
  );

  const finalInBasket = useMemo(
    () => finalTargets.filter((q) => inBasketIds.has(q.id)).length,
    [finalTargets, inBasketIds],
  );

  const isAllHardBlocked =
    !effectiveLoading &&
    buckets.direct.length === 0 &&
    buckets.detachable.length === 0 &&
    buckets.blocked.length > 0;

  const isSingleSimpleDirect =
    !effectiveLoading &&
    rows.length === 1 &&
    busySkipped.length === 0 &&
    buckets.direct.length === 1 &&
    buckets.detachable.length === 0 &&
    buckets.blocked.length === 0;

  const singleIdx =
    isSingleSimpleDirect && rows[0]
      ? allPageItems.findIndex((item) => item.id === rows[0].id)
      : -1;

  const title = effectiveLoading
    ? `正在检查 ${rows.length} 道题的引用状态…`
    : isAllHardBlocked
      ? '暂无法直接删除所选题目'
      : finalTargets.length > 0
        ? `从题库永久删除 ${finalTargets.length} 道题？`
        : `已选 ${rows.length} 道题均被闲置试卷引用`;

  const description = effectiveLoading
    ? '正在核对关联试卷、批改记录与作业状态，保护历史数据不被破坏。'
    : isAllHardBlocked
      ? '所选题目均关联历史批改记录、错题或在用作业，系统已自动锁定保护。'
      : finalTargets.length > 0
        ? detachIdlePapers && buckets.detachable.length > 0
          ? '将永久删除所选题库母题，并同步从闲置试卷移出对应题位，删除后无法恢复。'
          : '删除后无法恢复，仅删除本次确认的题库原题。'
        : '勾选下方「同时从闲置试卷移出并删除」即可一并清理，不会影响任何历史答卷。';

  return (
    <AlertDialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <AlertDialogPrimitive.Portal>
        <AlertDialogPrimitive.Overlay className="no-print hb-overlay-in fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px]" />
        <AlertDialogPrimitive.Content
          onCloseAutoFocus={onCloseAutoFocus}
          className="no-print hb-dialog-in fixed left-1/2 top-1/2 z-50 flex max-h-[88dvh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-dialog)] focus:outline-none"
        >
          <div
            data-slot="confirm-dialog-header"
            className="shrink-0 space-y-1 border-b border-[var(--border-default)] px-5 py-4"
          >
            <AlertDialogPrimitive.Title className="font-display text-base font-semibold text-[var(--ink-primary)]">
              {title}
            </AlertDialogPrimitive.Title>
            <AlertDialogPrimitive.Description className="text-xs leading-relaxed text-[var(--ink-muted)]">
              {description}
            </AlertDialogPrimitive.Description>
          </div>

          <div
            data-slot="confirm-dialog-body"
            className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-5 py-4 text-xs text-[var(--ink-secondary)]"
          >
            {effectiveLoading ? (
              <div className="flex items-center gap-2.5 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/60 px-3.5 py-3 text-xs text-[var(--ink-secondary)]">
                <Spinner className="h-4 w-4 text-[var(--brand)]" />
                <span>正在分析 {rows.length} 道题的试卷与历史批改引用…</span>
              </div>
            ) : isSingleSimpleDirect ? (
              <div className="space-y-2">
                <p className="rounded-[5px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55 px-3 py-2 text-[12.5px] text-[var(--ink-primary)] break-words">
                  {singleIdx >= 0 ? `本页第 ${singleIdx + 1} 题 · ` : ''}
                  {cleanQuestionPreviewText(rows[0].stemLatex, 42)}
                </p>
                {finalInBasket > 0 && (
                  <p className="text-[11.5px] text-[var(--ink-muted)]">
                    该题也会同步从组卷篮移除。
                  </p>
                )}
              </div>
            ) : (
              <>
                {/* 精简分桶统计卡片 */}
                <div
                  data-slot="delete-bucket-summary"
                  className="space-y-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/45 p-3"
                >
                  <div className="flex items-center justify-between text-[11.5px] font-medium text-[var(--ink-muted)]">
                    <span>共选 {rows.length + busySkipped.length} 题</span>
                    {finalTargets.length > 0 && (
                      <span className="font-mono-data text-[var(--verdict-wrong)]">
                        本次将删 {finalTargets.length} 题
                      </span>
                    )}
                  </div>

                  {buckets.direct.length > 0 && (
                    <div className="flex items-start gap-2 rounded-[4px] bg-[var(--bg-surface)] px-2.5 py-2 border border-[var(--border-default)]/70">
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--verdict-correct)]" />
                      <div className="min-w-0 flex-1">
                        <span className="font-medium text-[var(--ink-primary)]">
                          可直接删除 {buckets.direct.length} 题
                        </span>
                        <span className="ml-1.5 text-[11px] text-[var(--ink-muted)]">
                          未被试卷或历史记录引用
                        </span>
                      </div>
                    </div>
                  )}

                  {buckets.detachable.length > 0 && (
                    <div className="space-y-2 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/55 px-2.5 py-2">
                      <div className="flex items-start gap-2">
                        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--brand)]" />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-[var(--brand-ink)]">
                            仅被闲置试卷引用 {buckets.detachable.length} 题
                          </div>
                          {idlePaperTitles.length > 0 && (
                            <p className="mt-0.5 break-words text-[11px] text-[var(--ink-secondary)]">
                              涉及未开考/无批改记录试卷：《{idlePaperTitles.slice(0, 2).join('》、《')}》
                              {idlePaperTitles.length > 2 ? ` 等 ${idlePaperTitles.length} 份` : ''}
                            </p>
                          )}
                        </div>
                      </div>
                      <label className="flex cursor-pointer items-center gap-2 rounded-[4px] bg-[var(--bg-surface)]/85 px-2.5 py-1.5 max-sm:min-h-[40px] text-[12px] font-medium text-[var(--ink-primary)]">
                        <Checkbox
                          checked={detachIdlePapers}
                          onCheckedChange={(checked) => setDetachIdlePapers(checked === true)}
                        />
                        <span className="min-w-0 break-words">同时从闲置试卷移出并删除（+{buckets.detachable.length} 题）</span>
                      </label>
                    </div>
                  )}

                  {buckets.blocked.length > 0 && (
                    <div className="flex items-start gap-2 rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/65 px-2.5 py-2">
                      <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--verdict-review)]" />
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-[var(--ink-primary)]">
                          关联历史答卷/在用作业 {buckets.blocked.length} 题（自动跳过保护）
                        </div>
                        {blockedReasonSummary.length > 0 && (
                          <p className="mt-0.5 break-words text-[11px] text-[var(--ink-secondary)]">
                            原因：{blockedReasonSummary.join('；')}
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                  {busySkipped.length > 0 && (
                    <div className="flex items-center gap-2 text-[11px] text-[var(--ink-muted)]">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>另有 {busySkipped.length} 题正在处理中，已自动跳过</span>
                    </div>
                  )}
                </div>

                {previewError && (
                  <p role="status" className="text-[11.5px] text-[var(--verdict-review)]">
                    {previewError}
                  </p>
                )}

                {finalInBasket > 0 && (
                  <p className="text-[11.5px] text-[var(--ink-muted)]">
                    其中 {finalInBasket} 道也会同步从组卷篮移除。
                  </p>
                )}

                {/* 紧凑可折叠题目明细（纯文本清洗，杜绝裸 LaTeX 墙） */}
                <div className="rounded-[5px] border border-[var(--border-default)]/80 bg-[var(--bg-surface)]">
                  <button
                    type="button"
                    aria-expanded={detailsOpen}
                    onClick={() => setDetailsOpen((v) => !v)}
                    className="flex w-full cursor-pointer items-center justify-between px-3 py-2 max-sm:min-h-[40px] text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                  >
                    <span>查看题目明细（{rows.length} 题）</span>
                    <ChevronDown
                      className={cn(
                        'h-3.5 w-3.5 text-[var(--ink-muted)] transition-transform duration-150',
                        detailsOpen && 'rotate-180',
                      )}
                    />
                  </button>
                  {detailsOpen && (
                    <ul
                      data-slot="delete-detail-list"
                      className="max-h-48 divide-y divide-[var(--border-default)]/60 overflow-y-auto border-t border-[var(--border-default)]/70 px-3 py-1"
                    >
                      {rows.map((q) => {
                        const info = previewById.get(q.id);
                        const pageIdx = allPageItems.findIndex((item) => item.id === q.id);
                        const category = info?.category ?? 'blocked';
                        const badgeText =
                          category === 'direct'
                            ? '直接删除'
                            : category === 'detachable'
                              ? detachIdlePapers
                                ? '移出闲置卷'
                                : '闲置卷引用'
                              : info?.reason ||
                                (q.usageCount > 0 ? `试卷引用 ${q.usageCount} 次` : '状态未确认，已跳过保护');
                        const badgeClass =
                          category === 'direct'
                            ? 'text-[var(--verdict-correct)]'
                            : category === 'detachable'
                              ? 'text-[var(--brand)]'
                              : 'text-[var(--verdict-review)]';
                        return (
                          <li
                            key={q.id}
                            className="flex items-start justify-between gap-2 py-1.5 text-[11.5px] max-sm:flex-col max-sm:items-stretch max-sm:gap-0.5"
                          >
                            <span className="min-w-0 flex-1 truncate max-sm:whitespace-normal max-sm:break-words text-[var(--ink-primary)]">
                              {pageIdx >= 0 ? `第 ${pageIdx + 1} 题 · ` : ''}
                              {cleanQuestionPreviewText(q.stemLatex, 34)}
                            </span>
                            <span
                              title={badgeText}
                              className={cn(
                                'min-w-0 shrink-0 font-medium sm:max-w-[48%] sm:truncate max-sm:whitespace-normal max-sm:break-words',
                                badgeClass,
                              )}
                            >
                              {badgeText}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </>
            )}
          </div>

          <div
            data-slot="confirm-dialog-footer"
            className="flex shrink-0 flex-wrap items-center justify-end gap-2 rounded-b-[8px] border-t border-[var(--border-default)] bg-[var(--bg-subtle)] px-5 py-3"
          >
            {isAllHardBlocked ? (
              <AlertDialogPrimitive.Cancel asChild>
                <Button variant="secondary" autoFocus className="max-sm:min-h-[40px]">
                  知道了
                </Button>
              </AlertDialogPrimitive.Cancel>
            ) : (
              <>
                <AlertDialogPrimitive.Cancel asChild>
                  <Button variant="secondary" autoFocus className="max-sm:min-h-[40px]">
                    取消
                  </Button>
                </AlertDialogPrimitive.Cancel>
                {!effectiveLoading && finalTargets.length > 0 && (
                  <Button
                    variant="danger"
                    className="max-sm:min-h-[40px]"
                    onClick={() =>
                      onConfirm({
                        targets: finalTargets,
                        detachIds: detachIdlePapers ? detachableIds : new Set<string>(),
                      })
                    }
                  >
                    确认删除 {finalTargets.length} 道题
                  </Button>
                )}
              </>
            )}
          </div>
        </AlertDialogPrimitive.Content>
      </AlertDialogPrimitive.Portal>
    </AlertDialogPrimitive.Root>
  );
}
