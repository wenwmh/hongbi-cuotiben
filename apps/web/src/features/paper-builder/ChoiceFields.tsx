import { Crop } from 'lucide-react';
import { isMathVectorFigureKind } from '@/lib/format';
import { Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

import { SOLID_FOCUS_RING } from './editorFocus';
import { PerOptionFiguresSection } from './PerOptionFiguresSection';
import type { QuestionEditor } from './useQuestionEditor';

export function ChoiceFields({ editor }: { editor: QuestionEditor }) {
  const {
    pageCount, question, kind, setOptionLayout, optionsText, setOptionsText,
    answerLatex, setAnswerLatex, setRecropOptionTarget, isGraphicChoiceMode,
    optionFigureActionBusy,
  } = editor;
  const vectorOnly = isMathVectorFigureKind(editor.figureKind) || isMathVectorFigureKind(question.figureKind);
  const canCrop = pageCount > 0 && !vectorOnly;
  return (
    <>
      {kind === 'choice' && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-[var(--ink-secondary)]">选项呈现方式</span>
            <div
              role="group"
              aria-label="选择题选项模式"
              className="inline-flex rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-0.5 text-[12px]"
            >
              <button
                type="button"
                aria-pressed={!isGraphicChoiceMode}
                onClick={() => setOptionLayout('auto')}
                className={cn(
                  'rounded-[3px] px-2 py-0.5 max-sm:min-h-[36px] font-medium transition-colors cursor-pointer',
                  !isGraphicChoiceMode
                    ? 'bg-[var(--brand-tint)] text-[var(--brand)] ring-1 ring-inset ring-[var(--brand-border)]'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                )}
              >
                文字/公式选项
              </button>
              <button
                type="button"
                aria-pressed={isGraphicChoiceMode}
                onClick={() => setOptionLayout('in_stem_figure')}
                className={cn(
                  'rounded-[3px] px-2 py-0.5 max-sm:min-h-[36px] font-medium transition-colors cursor-pointer',
                  isGraphicChoiceMode
                    ? 'bg-[var(--brand-tint)] text-[var(--brand)] ring-1 ring-inset ring-[var(--brand-border)]'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                )}
              >
                选项已在配图中
              </button>
            </div>
          </div>

          {vectorOnly && (
            <p className="text-xs text-[var(--ink-secondary)]">
              数理配图请在预览中使用「AI 矢量重绘」重绘题干图，独立选项图需使用矢量图。
            </p>
          )}
          {isGraphicChoiceMode ? (
            <div
              data-slot="in-stem-figure-answer-picker"
              className="space-y-2 rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-3 py-2.5 text-xs"
            >
              <p className="text-[12px] leading-snug text-[var(--brand-ink)]">
                图形选项已直接包含在配图中，右栏预览与导出不会在图下方重复显示空壳 A/B/C/D。
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[12px] font-medium text-[var(--ink-secondary)]">快捷选定标准答案：</span>
                {(['A', 'B', 'C', 'D'] as const).map((key) => {
                  const active = answerLatex.trim().toUpperCase() === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setAnswerLatex(key)}
                      className={cn(
                        'inline-flex h-7 w-9 max-sm:min-h-[40px] max-sm:w-11 items-center justify-center rounded-[4px] border font-mono-data text-xs font-bold transition-colors cursor-pointer',
                        SOLID_FOCUS_RING,
                        active
                          ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand)]'
                          : 'border-[var(--border-default)] bg-white text-[var(--ink-primary)] hover:border-[var(--brand)]',
                      )}
                    >
                      {key}
                    </button>
                  );
                })}
              </div>
              {canCrop && (
                <div className="border-t border-[var(--brand-border)]/70 pt-2 space-y-1.5">
                  <p className="text-[12px] text-[var(--ink-secondary)]">
                    若是四幅独立图标/图形选项，可直接逐项从原卷框选为独立选项图：
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(['A', 'B', 'C', 'D'] as const).map((optKey) => (
                      <button
                        key={optKey}
                        type="button"
                        disabled={optionFigureActionBusy || editor.sourceUnavailable}
                        onClick={() => setRecropOptionTarget({ optionKey: optKey })}
                        className={cn(
                          'inline-flex sm:h-7 max-sm:min-h-[40px] items-center gap-1 rounded-[4px] border border-[var(--brand-border)] bg-white px-2.5 text-[12px] font-medium text-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer disabled:opacity-50',
                          SOLID_FOCUS_RING,
                        )}
                      >
                        <Crop className="h-3 w-3" />
                        框选 {optKey}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              <div>
                <label htmlFor={`q-${question.id}-options`} className="mb-1 block text-[12px] text-[var(--ink-secondary)]">
                  选项（每行一个，支持公式）
                </label>
                <Textarea
                  id={`q-${question.id}-options`}
                  rows={4}
                  value={optionsText}
                  onChange={(e) => setOptionsText(e.target.value)}
                  placeholder={'A. $x = 1$\nB. $x = 2$'}
                  className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </div>

              <PerOptionFiguresSection editor={editor} vectorOnly={vectorOnly} canCrop={canCrop} />
            </div>
          )}
        </div>
      )}
    </>
  );
}
