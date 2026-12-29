import { Crop, X } from 'lucide-react';
import { isMathVectorFigureKind } from '@/lib/format';
import { api } from '@/lib/api';
import { sanitizeSvgClient } from '@/components/SvgFigure';
import { cn } from '@/components/ui/utils';

import { SOLID_FOCUS_RING } from './editorFocus';
import type { PartDraft } from './questionFields';
import { OptionFigureThumbnail } from './OptionFigureThumbnail';
import type { QuestionEditor } from './useQuestionEditor';

export function PartFigures({ editor, part, idx }: { editor: QuestionEditor; part: PartDraft; idx: number }) {
  const {
    paperId, pageCount, question, setPartDrafts, setRecropOptionTarget, clearOptionFigureMutation,
    optionFigureActionBusy,
  } = editor;
  const savedPart = question.parts?.find((item, i) => (item.id || `p-${i + 1}`) === part.id);
  const vectorOnly = isMathVectorFigureKind(editor.figureKind) || isMathVectorFigureKind(question.figureKind)
    || isMathVectorFigureKind(savedPart?.figureKind);
  return (
    <>
      {(part.kind === 'choice' || part.structuredOptions.length > 0) &&
        ((!vectorOnly && pageCount > 0) ||
          part.structuredOptions.some(
            (o) => Boolean(o.figureImageKey?.trim() || o.figureSvg?.trim()),
          )) && (() => {
          const partOptRows =
            part.structuredOptions.length > 0
              ? part.structuredOptions.map((o) => ({
                  key: o.key.trim().toUpperCase(),
                  figureSvg: o.figureSvg ?? null,
                  figureImageKey: o.figureImageKey ?? null,
                }))
              : (['A', 'B', 'C', 'D'] as const).map((k) => ({
                  key: k,
                  figureSvg: null,
                  figureImageKey: null,
                }));
          const partHasAnyOptFig = partOptRows.some(
            (o) => Boolean(o.figureImageKey?.trim() || (o.figureSvg?.trim() && sanitizeSvgClient(o.figureSvg))),
          );
          return (
            <div
              data-slot="part-option-figures-editor"
              data-part-id={part.id}
              className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55 p-2.5 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[var(--ink-secondary)]">
                  小问 {part.partNo} 分选项独立配图
                </span>
                {partHasAnyOptFig && (
                  <div
                    role="group"
                    aria-label={`小问 ${part.partNo} 图文选项排列方式`}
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
                        aria-pressed={part.optionLayout === val}
                        onClick={() =>
                          setPartDrafts((prev) =>
                            prev.map((x, i) =>
                              i === idx ? { ...x, optionLayout: val } : x,
                            ),
                          )
                        }
                        className={cn(
                          'inline-flex items-center justify-center rounded-[3px] px-2 py-0.5 max-sm:min-h-[40px] max-sm:px-2.5 max-sm:text-xs font-medium transition-colors cursor-pointer',
                          part.optionLayout === val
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
              {vectorOnly && (
                <p className="text-xs text-[var(--ink-secondary)]">
                  小问选项请使用矢量图。「AI 矢量重绘」可在预览中重绘题干图。
                </p>
              )}
              <div className="space-y-1.5">
                {partOptRows.map((row) => {
                  const rowImageUrl = row.figureImageKey
                    ? api.paperQuestionOptionFigureUrl(
                        paperId,
                        question.id,
                        row.key,
                        row.figureImageKey,
                        part.id,
                      )
                    : null;
                  const rowHasSvg = Boolean(
                    row.figureSvg?.trim() && sanitizeSvgClient(row.figureSvg),
                  );
                  const rowHasFig = Boolean(rowImageUrl || rowHasSvg);
                  return (
                    <div
                      key={`${part.id}-${row.key}`}
                      data-slot="part-option-figure-row"
                      data-part-id={part.id}
                      data-option-key={row.key}
                      className="flex items-center gap-2.5 rounded-[5px] border border-[var(--border-default)] bg-white px-2.5 py-1.5"
                    >
                      <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] bg-[var(--brand-tint)] font-mono-data text-xs font-bold text-[var(--brand-ink)]">
                        {row.key}
                      </span>
                      <OptionFigureThumbnail
                        imageUrl={rowImageUrl}
                        figureSvg={row.figureSvg}
                        optionKey={row.key}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-medium text-[var(--ink-primary)]">
                          {part.partNo} 选项 {row.key}
                        </p>
                        <p className="truncate text-[10.5px] text-[var(--ink-muted)]">
                          {rowImageUrl ? '独立原图' : rowHasSvg ? '矢量配图' : '未配图'}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {!vectorOnly && pageCount > 0 && (
                          <button
                            type="button"
                            disabled={optionFigureActionBusy || editor.sourceUnavailable}
                            aria-label={`${rowHasFig ? '重框' : '框选'}小问 ${part.partNo} 选项 ${row.key} 配图`}
                            onClick={() =>
                              setRecropOptionTarget({
                                optionKey: row.key,
                                partId: part.id,
                                partNo: part.partNo,
                              })
                            }
                            className={cn(
                              'inline-flex sm:h-7 max-sm:min-h-[40px] shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-2.5 text-[11px] font-medium text-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer disabled:opacity-50',
                              SOLID_FOCUS_RING,
                            )}
                          >
                            <Crop className="h-3 w-3" />
                            {rowHasFig ? '重框' : '框选配图'}
                          </button>
                        )}
                        {rowHasFig && (
                          <button
                            type="button"
                            disabled={optionFigureActionBusy}
                            aria-label={`清除小问 ${part.partNo} 选项 ${row.key} 配图`}
                            onClick={() =>
                              clearOptionFigureMutation.mutate({
                                optionKey: row.key,
                                partId: part.id,
                                partNo: part.partNo,
                              })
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
          );
        })()}
    </>
  );
}
