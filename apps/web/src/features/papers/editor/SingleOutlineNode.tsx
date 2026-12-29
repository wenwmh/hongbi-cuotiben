import { motion } from 'framer-motion';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { formatScore } from '@/lib/format';
import { EASE_EDITORIAL } from '@/components/ui/motion';
import { cn } from '@/components/ui/utils';
import { SOLID_FOCUS_RING } from '../../paper-builder/editorFocus';
import type { PaperWorkspaceModel } from '../PaperEditorPage';

export function SingleOutlineNode({ model, node }: { node: Extract<PaperWorkspaceModel['outlineState']['outline']['nodes'][number], { kind: 'single' }>; model: PaperWorkspaceModel }) {
  const { activeQ, handleOutlineQuestionClick } = model;
  const {
    setSelectedQid, setFocusPartRequest, setCollapsedGroups, multiSelectMode, setSelectionAnchorQid,
    setPendingDirtyAction, activeEditorHandleRef,
  } = model.data;

  const { selectedQidSet } = model.outlineState;
  const { collapsedGroups } = model.data;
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
              <span className="shrink-0 rounded-[3px] bg-[var(--brand-tint)] px-1 text-[12px] font-medium text-[var(--brand-ink)]">
                {qParts.length}问
              </span>
            )}
          </span>
          <span className="font-mono-data text-[12px] tabular-nums text-[var(--ink-muted)]">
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
                'flex w-full items-center justify-between gap-1.5 rounded-[4px] px-2 py-1 max-sm:min-h-[36px] text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-black/[0.04] hover:text-[var(--brand)] cursor-pointer',
                SOLID_FOCUS_RING,
              )}
            >
              <span className="truncate font-mono-data">{part.partNo}</span>
              <span className="font-mono-data text-[12px] tabular-nums text-[var(--ink-muted)]">
                {formatScore(part.maxScore)}分
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
