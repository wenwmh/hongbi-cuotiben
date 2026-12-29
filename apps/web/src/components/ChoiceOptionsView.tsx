import { useMemo } from 'react';
import type { FigureKind, OptionLayout, StructuredOption } from '@hongbi/schema';
import { type OptionFigureUrlResolver, resolveOptionFigureUrl } from './optionFigureUrl';
import { MathText } from './MathText';
import { QuestionFigure } from './QuestionFigure';
import { cn } from './ui/primitives';
import { normalizeDisplayChoiceOptions } from './choiceOptions';

export function ChoiceOptionsView({
  structuredOptions,
  optionsJson,
  optionLayout = 'auto',
  hasFigure = false,
  questionId,
  paperId,
  paperQuestionId,
  partId,
  figureImageUrl,
  figureKind,
  optionFigureUrlResolver,
  compact = false,
  contentClassName,
  className,
}: {
  structuredOptions?: readonly StructuredOption[] | null;
  optionsJson?: readonly string[] | null;
  optionLayout?: OptionLayout | null;
  hasFigure?: boolean;
  questionId?: string | null;
  paperId?: string | null;
  paperQuestionId?: string | null;
  partId?: string;
  figureImageUrl?: string | null;
  figureKind?: FigureKind;
  optionFigureUrlResolver?: OptionFigureUrlResolver;
  compact?: boolean;
  contentClassName?: string;
  className?: string;
}) {
  const { options, layout } = useMemo(
    () =>
      normalizeDisplayChoiceOptions({
        structuredOptions,
        optionsJson,
        optionLayout,
        hasFigure,
      }),
    [structuredOptions, optionsJson, optionLayout, hasFigure],
  );

  if (layout === 'none' || options.length === 0) {
    return null;
  }

  const resolvedOptions = options.map((opt) => {
    const optImageUrl = resolveOptionFigureUrl({
      optionKey: opt.key,
      figureImageKey: opt.figureImageKey,
      partId,
      questionId,
      paperId,
      paperQuestionId,
      figureImageUrl,
      optionFigureUrlResolver,
    });
    return {
      ...opt,
      optImageUrl,
      hasOptFigure: Boolean(opt.figureSvg?.trim() || optImageUrl),
    };
  });
  const anyHasOptionFigure = resolvedOptions.some((o) => o.hasOptFigure);

  const gridClass = anyHasOptionFigure
    ? layout === 'inline-4'
      ? 'grid grid-cols-2 gap-2.5 @[440px]:grid-cols-4'
      : layout === 'grid-2'
        ? 'grid grid-cols-2 gap-2.5'
        : 'space-y-2'
    : layout === 'inline-4'
      ? 'grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4'
      : layout === 'grid-2'
        ? 'grid grid-cols-1 gap-x-5 gap-y-2 sm:grid-cols-2'
        : 'space-y-1.5';

  if (anyHasOptionFigure) {
    return (
      <div className="@container w-full min-w-0">
        <ul
          data-slot="choice-options-list"
          data-option-layout={layout}
          data-has-option-figures="true"
          className={cn(
            gridClass,
            'text-[var(--ink-primary)]',
            compact ? 'text-[12.5px]' : 'text-[13.5px]',
            contentClassName,
            className,
          )}
        >
          {resolvedOptions.map((opt, idx) => (
            <li
              key={`${opt.key}-${idx}`}
              data-slot="choice-option-card"
              data-option-key={opt.key}
              className="flex min-w-0 flex-col items-center gap-1.5 rounded-[6px] border border-[var(--border-default)] bg-white p-2.5"
            >
              <span className="self-start font-mono-data text-xs font-semibold text-[var(--brand-ink)]">
                {opt.key}.
              </span>
              {opt.hasOptFigure && (
                <div className="flex w-full flex-1 items-center justify-center">
                  <QuestionFigure
                    imageUrl={opt.optImageUrl}
                    svg={opt.figureSvg}
                    figureKind={figureKind}
                    mode={opt.figureSvg?.trim() ? 'svg' : 'image'}
                    caption={
                      opt.contentLatex ? `${opt.key}. ${opt.contentLatex}` : `选项 ${opt.key} 配图`
                    }
                    compact
                    className="w-full border-0 bg-transparent p-0"
                  />
                </div>
              )}
              {opt.contentLatex && (
                <div className="w-full break-words text-center leading-snug text-[var(--ink-primary)]">
                  <MathText text={opt.contentLatex} />
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <ul
      data-slot="choice-options-list"
      data-option-layout={layout}
      className={cn(
        gridClass,
        'text-[var(--ink-primary)]',
        compact ? 'text-[13px]' : 'text-[14.5px]',
        contentClassName,
        className,
      )}
    >
      {resolvedOptions.map((opt, idx) => (
        <li
          key={`${opt.key}-${idx}`}
          className="flex min-w-0 items-baseline gap-1.5 leading-relaxed"
        >
          <span className="shrink-0 font-mono-data text-xs font-semibold text-[var(--brand-ink)]">
            {opt.key}.
          </span>
          <div className="min-w-0 flex-1 space-y-1.5">
            {opt.contentLatex && <MathText text={opt.contentLatex} />}
          </div>
        </li>
      ))}
    </ul>
  );
}
