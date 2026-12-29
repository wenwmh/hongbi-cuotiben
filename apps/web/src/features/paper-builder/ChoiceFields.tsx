import { Trash2, Crop, X } from 'lucide-react';
import { isMathVectorFigureKind } from '@/lib/format';
import { Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

import { SOLID_FOCUS_RING } from './editorFocus';
import { OptionFigureThumbnail } from './OptionFigureThumbnail';
import type { QuestionEditor } from './useQuestionEditor';

export function ChoiceFields({ editor }: { editor: QuestionEditor }) {
  const {
    pageCount, question, kind, optionLayout, setOptionLayout, optionsText, setOptionsText,
    answerLatex, setAnswerLatex, setRecropOpen, setRecropOptionTarget, isGraphicChoiceMode,
    clearOptionFigureMutation, clearStemFigureMutation, optionFigureActionBusy,
    editableOptionFigureRows, hasAnyEditableOptionFigure, hasStemFigure,
  } = editor;
  const vectorOnly = isMathVectorFigureKind(editor.figureKind) || isMathVectorFigureKind(question.figureKind);
  const canCrop = pageCount > 0 && !vectorOnly;
  return (
    <>
      {kind === 'choice' && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-[var(--ink-secondary)]">选项呈现方式</span>
            <div
              role="group"
              aria-label="选择题选项模式"
              className="inline-flex rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-0.5 text-[11px]"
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
              <p className="text-[11px] leading-snug text-[var(--brand-ink)]">
                图形选项已直接包含在配图中，右栏预览与导出不会在图下方重复显示空壳 A/B/C/D。
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium text-[var(--ink-secondary)]">快捷选定标准答案：</span>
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
                  <p className="text-[11px] text-[var(--ink-secondary)]">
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
                          'inline-flex sm:h-7 max-sm:min-h-[40px] items-center gap-1 rounded-[4px] border border-[var(--brand-border)] bg-white px-2.5 text-[11px] font-medium text-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer disabled:opacity-50',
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
                <label htmlFor={`q-${question.id}-options`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
                  选项（每行一个，支持 LaTeX）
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

              {(canCrop || hasAnyEditableOptionFigure) && (
                <div
                  data-slot="per-option-figures-editor"
                  className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55 p-2.5 space-y-2"
                >
                  {hasStemFigure && hasAnyEditableOptionFigure && (
                    <div
                      data-slot="stem-figure-cleanup-banner"
                      className="flex flex-col gap-2 rounded-[5px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/55 px-2.5 py-2 text-[11px] text-[var(--ink-primary)]"
                    >
                      <span className="leading-relaxed">
                        题干仍挂有旧整图，若已拆分为独立选项图可移除避免双图重复展示：
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {canCrop && (
                          <button
                            type="button"
                            disabled={optionFigureActionBusy || editor.sourceUnavailable}
                            onClick={() => setRecropOpen(true)}
                            className={cn(
                              'inline-flex sm:h-7 max-sm:min-h-[40px] items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--brand-border)] bg-white px-2 text-[11px] font-medium text-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer disabled:opacity-50',
                              SOLID_FOCUS_RING,
                            )}
                          >
                            <Crop className="h-3 w-3" />
                            重框题干图
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={optionFigureActionBusy}
                          onClick={() => clearStemFigureMutation.mutate()}
                          className={cn(
                            'inline-flex sm:h-7 max-sm:min-h-[40px] items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--verdict-wrong-border)] bg-white px-2 text-[11px] font-medium text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)] cursor-pointer disabled:opacity-50',
                            SOLID_FOCUS_RING,
                          )}
                        >
                          <Trash2 className="h-3 w-3" />
                          {clearStemFigureMutation.isPending ? '移除中…' : '移除旧题干整图'}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-[var(--ink-secondary)]">
                      {vectorOnly ? '分选项矢量配图' : '分选项独立配图（A/B/C/D 各自框图）'}
                    </span>
                    {hasAnyEditableOptionFigure && (
                      <div
                        role="group"
                        aria-label="图文选项排列方式"
                        className="inline-flex rounded-[4px] border border-[var(--border-default)] bg-white p-0.5 text-[10.5px]"
                      >
                        {(
                          [
                            ['inline-4', '4列', '宽屏、题库与学生端按 4 列并排展示；窄预览栏会自动折为 2×2'],
                            ['grid-2', '2×2', '以 2×2 网格展示各选项配图'],
                            ['auto', '自动', '按选项字数与配图情况自动排布'],
                          ] as const
                        ).map(([val, text, hint]) => (
                          <button
                            key={val}
                            type="button"
                            title={hint}
                            aria-pressed={optionLayout === val}
                            onClick={() => setOptionLayout(val)}
                            className={cn(
                              'inline-flex items-center justify-center rounded-[3px] px-2 py-0.5 max-sm:min-h-[40px] max-sm:px-2.5 max-sm:text-xs font-medium transition-colors cursor-pointer',
                              optionLayout === val
                                ? 'bg-[var(--brand-tint)] text-[var(--brand)]'
                                : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                            )}
                          >
                            {text}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    {editableOptionFigureRows.map((row) => {
                      const hasOptFig = Boolean(row.imageUrl || row.hasSvg);
                      return (
                        <div
                          key={row.key}
                          data-slot="option-figure-editor-row"
                          data-option-key={row.key}
                          className="flex items-center gap-2.5 rounded-[5px] border border-[var(--border-default)] bg-white px-2.5 py-1.5"
                        >
                          <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] bg-[var(--brand-tint)] font-mono-data text-xs font-bold text-[var(--brand-ink)]">
                            {row.key}
                          </span>
                          <OptionFigureThumbnail
                            imageUrl={row.imageUrl}
                            figureSvg={row.figureSvg}
                            optionKey={row.key}
                          />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-xs font-medium text-[var(--ink-primary)]">
                              选项 {row.key}
                            </p>
                            <p className="truncate text-[10.5px] text-[var(--ink-muted)]">
                              {row.imageUrl ? '独立原图' : row.hasSvg ? '矢量配图' : '未配图'}
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {canCrop && (
                              <button
                                type="button"
                                data-option-recrop-key={row.key}
                                disabled={optionFigureActionBusy || editor.sourceUnavailable}
                                aria-label={`${hasOptFig ? '重框' : '框选'}选项 ${row.key} 配图`}
                                onClick={() => setRecropOptionTarget({ optionKey: row.key })}
                                className={cn(
                                  'inline-flex sm:h-7 max-sm:min-h-[40px] shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-2.5 text-[11px] font-medium text-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer disabled:opacity-50',
                                  SOLID_FOCUS_RING,
                                )}
                              >
                                <Crop className="h-3 w-3" />
                                {hasOptFig ? '重框' : '框选配图'}
                              </button>
                            )}
                            {hasOptFig && (
                              <button
                                type="button"
                                disabled={optionFigureActionBusy}
                                aria-label={`清除选项 ${row.key} 配图`}
                                onClick={() =>
                                  clearOptionFigureMutation.mutate({ optionKey: row.key })
                                }
                                className={cn(
                                  'inline-flex sm:h-7 max-sm:min-h-[40px] shrink-0 items-center justify-center gap-0.5 whitespace-nowrap rounded-[4px] border border-[var(--border-default)] bg-white px-2.5 text-[11px] text-[var(--ink-secondary)] hover:border-[var(--verdict-wrong-border)] hover:text-[var(--verdict-wrong)] cursor-pointer disabled:opacity-50',
                                  SOLID_FOCUS_RING,
                                )}
                              >
                                <X className="h-3 w-3" />
                                <span>清除</span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

    </>
  );
}
