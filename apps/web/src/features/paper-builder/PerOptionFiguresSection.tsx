import { Trash2, Crop, X } from 'lucide-react';
import { cn } from '@/components/ui/utils';
import { SOLID_FOCUS_RING } from './editorFocus';
import { OptionFigureThumbnail } from './OptionFigureThumbnail';
import type { QuestionEditor } from './useQuestionEditor';

export function PerOptionFiguresSection({
  editor,
  vectorOnly,
  canCrop,
}: {
  editor: QuestionEditor;
  vectorOnly: boolean;
  canCrop: boolean;
}) {
  const {
    optionLayout,
    setOptionLayout,
    setRecropOpen,
    setRecropOptionTarget,
    clearOptionFigureMutation,
    clearStemFigureMutation,
    optionFigureActionBusy,
    editableOptionFigureRows,
    hasAnyEditableOptionFigure,
    hasStemFigure,
  } = editor;

  if (!canCrop && !hasAnyEditableOptionFigure) return null;

  return (
    <div
      data-slot="per-option-figures-editor"
      className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55 p-2.5 space-y-2"
    >
      {hasStemFigure && hasAnyEditableOptionFigure && (
        <div
          data-slot="stem-figure-cleanup-banner"
          className="flex flex-col gap-2 rounded-[5px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/55 px-2.5 py-2 text-[12px] text-[var(--ink-primary)]"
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
                  'inline-flex sm:h-7 max-sm:min-h-[40px] items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--brand-border)] bg-white px-2 text-[12px] font-medium text-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer disabled:opacity-50',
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
                'inline-flex sm:h-7 max-sm:min-h-[40px] items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--verdict-wrong-border)] bg-white px-2 text-[12px] font-medium text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)] cursor-pointer disabled:opacity-50',
                SOLID_FOCUS_RING,
              )}
            >
              <Trash2 className="h-3 w-3" />
              {clearStemFigureMutation.isPending ? '移除中…' : '移除旧题干整图'}
            </button>
          </div>
        </div>
      )}

      {!hasAnyEditableOptionFigure && canCrop ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
            分选项独立配图（纯文字选项无需设置）
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {editableOptionFigureRows.map((row) => (
              <button
                key={row.key}
                type="button"
                data-option-recrop-key={row.key}
                disabled={optionFigureActionBusy || editor.sourceUnavailable}
                aria-label={`框选选项 ${row.key} 配图`}
                onClick={() => setRecropOptionTarget({ optionKey: row.key })}
                className={cn(
                  'inline-flex sm:h-7 max-sm:min-h-[40px] shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--brand-border)] bg-white px-2 text-[12px] font-medium text-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer disabled:opacity-50',
                  SOLID_FOCUS_RING,
                )}
              >
                <Crop className="h-3 w-3" />
                框选 {row.key}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
              {vectorOnly ? '分选项矢量配图' : '分选项独立配图（A/B/C/D 各自框图）'}
            </span>
            {hasAnyEditableOptionFigure && (
              <div
                role="group"
                aria-label="图文选项排列方式"
                className="inline-flex rounded-[4px] border border-[var(--border-default)] bg-white p-0.5 text-[12px]"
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
                    <p className="truncate text-[12px] text-[var(--ink-muted)]">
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
                          'inline-flex sm:h-7 max-sm:min-h-[40px] shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-2.5 text-[12px] font-medium text-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer disabled:opacity-50',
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
                          'inline-flex sm:h-7 max-sm:min-h-[40px] shrink-0 items-center justify-center gap-0.5 whitespace-nowrap rounded-[4px] border border-[var(--border-default)] bg-white px-2.5 text-[12px] text-[var(--ink-secondary)] hover:border-[var(--verdict-wrong-border)] hover:text-[var(--verdict-wrong)] cursor-pointer disabled:opacity-50',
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
        </>
      )}
    </div>
  );
}
