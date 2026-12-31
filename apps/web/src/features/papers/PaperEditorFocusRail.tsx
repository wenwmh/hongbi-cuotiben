import { useEffect, useState, type ReactNode } from 'react';
import { ListTree } from 'lucide-react';
import type { PaperQuestion } from '@hongbi/schema';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { Button } from '@/components/ui/primitives';

function viewport() {
  return {
    desktop: window.matchMedia('(min-width: 1024px)').matches,
    compact: window.innerWidth <= 1440,
  };
}

export function usePaperLayout() {
  const [size, setSize] = useState(viewport);
  const [expanded, setExpanded] = useState(false);
  const preference = useWorkbenchStore((state) => state.paperLayout);
  const setLayout = useWorkbenchStore((state) => state.setPaperLayout);
  useEffect(() => {
    const resize = () => setSize(viewport());
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const focus = size.desktop && (preference ? preference === 'focus' : size.compact);
  return {
    focus, expanded,
    toggleOutline: () => setExpanded((value) => !value),
    switcher: size.desktop && (
      <Button size="sm" variant="secondary" onClick={() => {
        setExpanded(false);
        setLayout(focus ? 'full' : 'focus');
      }}>
        {focus ? '展开大纲/预览四栏' : '专注两列'}
      </Button>
    ),
  };
}

export function PaperEditorFocusRail({ questions, activeId, expanded, onToggle, onSelect }: {
  questions: PaperQuestion[];
  activeId?: string;
  expanded: boolean;
  onToggle: () => void;
  onSelect: (id: string, shift: boolean) => void;
}) {
  return (
    <nav aria-label="题号速览" className="flex w-[48px] shrink-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-canvas)]">
      <button type="button" aria-label={expanded ? '收起大纲' : '展开大纲'} aria-expanded={expanded}
        className="grid h-11 shrink-0 place-items-center border-b border-[var(--border-default)] bg-white" onClick={onToggle}>
        <ListTree className="h-4 w-4" />
      </button>
      <div className="min-h-0 overflow-y-auto">
        {questions.map((q) => {
          const invalid = !q.stemLatex.trim() || q.maxScore <= 0;
          const pending = q.answerSource === 'ai_generated' || q.answerSource === 'none' ||
            (!q.answerLatex.trim() && !q.parts?.length) || q.parts?.some((part) => !part.answerLatex.trim());
          const status = invalid ? '题干或分值异常' : pending ? '待核对' : '已有答案';
          return (
            <button key={q.id} type="button" aria-current={activeId === q.id ? 'true' : undefined}
              title={`第 ${q.no} 题 · ${status}`} aria-label={`第 ${q.no} 题 · ${status}`}
              onClick={(event) => onSelect(q.id, event.shiftKey)}
              className="relative block h-10 w-full truncate px-1 text-xs tabular-nums transition-colors duration-150 hover:bg-white aria-current:border-l-2 aria-current:border-[var(--ink-primary)] aria-current:bg-white aria-current:font-bold">
              {q.no}
              <span className={`absolute right-1 top-1 h-1 w-1 rounded-full ${invalid ? 'bg-[var(--verdict-wrong)]' : pending ? 'bg-[var(--ink-primary)]' : 'bg-[var(--border-active)]'}`} />
            </button>
          );
        })}
      </div>
    </nav>
  );
}

export function EditorPreview({ focus, children }: { focus: boolean; children: ReactNode }) {
  const preview = <div className="min-w-0 space-y-4 overflow-y-auto bg-[var(--bg-canvas)] p-4 sm:p-5">{children}</div>;
  if (!focus) return preview;
  return (
    <details className="group sticky top-0 z-10 order-first shrink-0 border-b border-[var(--brand-border)]/70 bg-[var(--brand-tint)]/30 [&>div]:max-h-[42vh]">
      <summary className="flex cursor-pointer items-center justify-between px-4 py-2.5 text-sm font-semibold text-[var(--brand-ink)] hover:bg-[var(--brand-tint)]/55 after:text-xs after:font-normal after:text-[var(--ink-secondary)] after:content-['点击展开公式排版与配图重绘_▾'] group-open:after:content-['收起预览_▴']">实时预览与配图重绘</summary>
      {preview}
    </details>
  );
}
