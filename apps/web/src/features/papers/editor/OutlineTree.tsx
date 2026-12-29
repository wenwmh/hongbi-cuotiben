import { motion } from 'framer-motion';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { formatScore } from '@/lib/format';
import { Checkbox } from '@/components/ui/controls';
import { EASE_EDITORIAL } from '@/components/ui/motion';
import { cn } from '@/components/ui/utils';
import { SOLID_FOCUS_RING } from '../../paper-builder/editorFocus';
import { SingleOutlineNode } from './SingleOutlineNode';
import type { PaperWorkspaceModel } from '../PaperEditorPage';

export function OutlineTree({ model }: { model: PaperWorkspaceModel }) {
  const { activeQ, openSmartMerge, handleOutlineQuestionClick, toggleGroupSelection } = model;
  const { collapsedGroups, setCollapsedGroups, mobileOutlineOpen, multiSelectMode } = model.data;
  const { outline, selectedQidSet } = model.outlineState;

  return (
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
          return <SingleOutlineNode key={node.question.id} node={node} model={model} />;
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
                    className="rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-1 py-0.5 leading-none font-mono-data text-[12px] font-semibold tabular-nums text-[var(--verdict-review)]"
                  >
                    {formatScore(node.subtotalScore)}分?
                  </span>
                ) : (
                  <span className="font-mono-data text-[12px] tabular-nums text-[var(--ink-muted)]">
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
                    'inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:px-2.5 items-center justify-center rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 py-0.5 text-[12px] max-sm:text-[12px] font-semibold leading-tight text-[var(--brand-ink)] transition-colors hover:border-[var(--brand)] hover:bg-[var(--brand)] hover:text-white cursor-pointer',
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
                      <span className="font-mono-data text-[12px] tabular-nums text-[var(--ink-muted)]">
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
  );
}
