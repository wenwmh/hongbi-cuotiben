import { useState } from 'react';
import { Input, Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { SOLID_FOCUS_RING } from './editorFocus';
import type { QuestionEditor } from './useQuestionEditor';

export function AdvancedSourceDrawer({ editor }: { editor: QuestionEditor }) {
  const [open, setOpen] = useState(false);
  const {
    question, editedFigure, figureSvg, setFigureSvg, figureTikz, setFigureTikz,
    figureCaption, setFigureCaption,
  } = editor;

  return (
    <details
      data-arch-scope="advanced-drawer"
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="border-t border-[var(--border-default)] py-3 text-[12px]"
    >
      <summary
        className={cn(
          'cursor-pointer rounded-[3px] font-medium text-[var(--ink-primary)] max-sm:py-2',
          SOLID_FOCUS_RING,
        )}
      >
        高级公式源码与配图参数
      </summary>
      <div className="mt-2.5 space-y-2">
        {open && (
          <label className="block space-y-1">
            <span>题干 LaTeX 源码</span>
            <Textarea
              rows={5}
              spellCheck={false}
              value={editor.stemLatex}
              onChange={(event) => editor.setStemLatex(event.target.value)}
              className={cn('font-mono-data text-[14px]', SOLID_FOCUS_RING)}
            />
          </label>
        )}
        <div>
          <label htmlFor={`q-${question.id}-fig-caption`} className="mb-1 block text-[12px] text-[var(--ink-secondary)]">
            图注（可选）
          </label>
          <Input
            id={`q-${question.id}-fig-caption`}
            value={figureCaption}
            onChange={(e) => {
              editedFigure.current.add('figureCaption');
              setFigureCaption(e.target.value);
            }}
            className={cn('sm:h-7 max-sm:min-h-[40px] bg-white sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
          />
        </div>
        <div>
          <label htmlFor={`q-${question.id}-fig-svg`} className="mb-1 block text-[12px] text-[var(--ink-secondary)]">
            SVG 矢量源码（网页渲染）
          </label>
          <Textarea
            id={`q-${question.id}-fig-svg`}
            rows={4}
            value={figureSvg}
            onChange={(e) => {
              editedFigure.current.add('figureSvg');
              setFigureSvg(e.target.value);
            }}
            placeholder="<svg viewBox='0 0 240 160' ...>...</svg>"
            className={cn('bg-white font-mono-data sm:text-[12px] max-sm:text-[16px]', SOLID_FOCUS_RING)}
          />
        </div>
        <div>
          <label htmlFor={`q-${question.id}-fig-tikz`} className="mb-1 block text-[12px] text-[var(--ink-secondary)]">
            TikZ 源码（导出 .tex 使用）
          </label>
          <Textarea
            id={`q-${question.id}-fig-tikz`}
            rows={3}
            value={figureTikz}
            onChange={(e) => {
              editedFigure.current.add('figureTikz');
              setFigureTikz(e.target.value);
            }}
            placeholder="\begin{tikzpicture}...\end{tikzpicture}"
            className={cn('bg-white font-mono-data sm:text-[12px] max-sm:text-[16px]', SOLID_FOCUS_RING)}
          />
        </div>
      </div>
    </details>
  );
}
