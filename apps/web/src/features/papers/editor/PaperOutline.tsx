import { BatchTaxonomy } from '../../bank/BatchTaxonomy';
import { Plus, Merge } from 'lucide-react';
import { formatScore } from '@/lib/format';
import { Button } from '@/components/ui/primitives';
import { IconButton } from '@/components/ui/icon-button';
import { cn } from '@/components/ui/utils';
import { SOLID_FOCUS_RING } from '../../paper-builder/editorFocus';
import { OutlineTree } from './OutlineTree';
import type { PaperWorkspaceModel } from '../PaperEditorPage';

export function PaperOutline({ model }: { model: PaperWorkspaceModel }) {
  const { activeQ, guardDirtyAction, openSmartMerge, clearMultiSelect } = model;
  const {
    layout, addQuestionLock, setCollapsedGroups, mobileOutlineOpen, setMobileOutlineOpen,
    multiSelectMode, setMultiSelectMode, setSelectedQids, setSelectionAnchorQid, questions,
  } = model.data;
  const { outline, partCount, pickedForBatch, batchMergeAnalysis, firstSuspectedGroup, allCompositeCollapsed } = model.outlineState;
  const { addQuestionMutation } = model.mutations;

  return (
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
                title="多选设置考点或合题（也可按住 Shift 点击题单连选）"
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
                  'inline-flex sm:h-6 max-sm:min-h-[40px] items-center rounded-[4px] border px-1.5 max-sm:px-3 text-[12px] max-sm:text-xs font-medium transition-colors cursor-pointer',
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

        <div className="flex items-center justify-between gap-1.5 text-[12px] text-[var(--ink-muted)]">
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
                  'inline-flex max-sm:min-h-[40px] max-sm:px-1.5 items-center rounded-[3px] text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--brand)] cursor-pointer',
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
                  'sm:hidden inline-flex min-h-[40px] px-1.5 items-center rounded-[3px] text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--brand)] cursor-pointer',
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
            className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1 rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-2 py-1 text-[12px] leading-tight text-[var(--verdict-review)]"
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
                  'inline-flex max-sm:min-h-[40px] max-sm:px-2.5 items-center justify-center shrink-0 rounded-[3px] border border-[var(--verdict-review-border)] bg-white/85 px-1.5 py-0.5 text-[12px] font-semibold text-[var(--verdict-review)] hover:bg-white cursor-pointer',
                  SOLID_FOCUS_RING,
                )}
              >
                合第{firstSuspectedGroup.parentNo}题
              </button>
            )}
          </div>
        )}
      </div>

      <OutlineTree model={model} />
      {pickedForBatch.length >= 2 && (
        <BatchTaxonomy questions={pickedForBatch.map(q => ({ id: q.questionId ?? null }))}
          beforeOpen={open => guardDirtyAction({ kind: 'batch_taxonomy', open })} done={clearMultiSelect} />
      )}
      {/* 多选批量合题底部浮条 */}
      {(multiSelectMode || pickedForBatch.length >= 2) &&
        (pickedForBatch.length >= 2 ? (
          batchMergeAnalysis.areContiguous ? (
            <div
              data-slot="outline-batch-merge-bar"
              className="shrink-0 border-t border-[var(--brand-border)] bg-[var(--brand-tint)] px-2.5 py-2 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-1 text-[12px] font-medium text-[var(--brand-ink)]">
                <span className="truncate font-mono-data">
                  {pickedForBatch[0].no}–{pickedForBatch[pickedForBatch.length - 1].no}
                </span>
                <button
                  type="button"
                  onClick={clearMultiSelect}
                  className={cn(
                    'inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:px-2 items-center justify-center rounded-[3px] shrink-0 text-[12px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer',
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
              className="shrink-0 border-t border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-2.5 py-2 text-[12px] text-[var(--verdict-review)] space-y-1"
            >
              <p className="font-medium leading-snug">
                已选 {pickedForBatch.length} 题，可设置考点。请选择相邻连续的题目合并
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
            className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--ink-muted)]"
          >
            <span className="truncate">
              勾选多题设考点，连选可合题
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
  );
}
