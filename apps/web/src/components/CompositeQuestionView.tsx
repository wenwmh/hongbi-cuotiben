import type { FigureKind, MistakeFigureMode, OptionLayout, StructuredOption } from '@hongbi/schema';
import { type DisplayPart, type OptionFigureUrlResolver, resolvePartFigure } from './optionFigureUrl';
import { formatScore, isMathVectorFigureKind } from '@/lib/format';
import { MathText } from './MathText';
import { QuestionFigure } from './QuestionFigure';
import { cn } from './ui/primitives';
import { ChoiceOptionsView } from './ChoiceOptionsView';

export { ChoiceOptionsView };
export { AnswerSlicePreview } from './AnswerSlicePreview';
export { resolveOptionFigureUrl, type OptionFigureUrlResolver } from './optionFigureUrl';
export { normalizeDisplayChoiceOptions, parseOptionLinePrefix, type NormalizedChoiceOption } from './choiceOptions';

function preventOrphanTrailingParens(text: string): string {
  if (!text) return text;
  return text.replace(
    /([^\s])\s*([（(])([\s\u3000\u00a0]*)([）)])(\s*)$/u,
    (_m, prev: string, open: string, inner: string, close: string, trail: string) =>
      `${prev}\u2060${open}${inner.replace(/ /g, '\u00a0')}${close}${trail}`,
  );
}

export function QuestionPartsView({
  parts,
  questionId,
  paperId,
  paperQuestionId,
  figureImageUrl,
  figureKind,
  optionFigureUrlResolver,
  showAnswers = false,
  hideZeroScores = false,
  showRubric = false,
  compact = false,
  contentClassName,
  className,
}: {
  parts?: readonly DisplayPart[] | null;
  questionId?: string | null;
  paperId?: string | null;
  paperQuestionId?: string | null;
  figureImageUrl?: string | null;
  figureKind?: FigureKind;
  optionFigureUrlResolver?: OptionFigureUrlResolver;
  showAnswers?: boolean;
  hideZeroScores?: boolean;
  showRubric?: boolean;
  compact?: boolean;
  contentClassName?: string;
  className?: string;
}) {
  if (!parts || parts.length === 0) return null;

  return (
    <ol
      data-slot="composite-parts-list"
      className={cn(
        'border-l-2 border-[var(--brand-border)] pl-3.5 space-y-3',
        compact && 'space-y-2 pl-3',
        className,
      )}
    >
      {parts.map((part) => {
        const { partKind, imageUrl, hasPartFigure } = resolvePartFigure(part, figureKind, paperId, paperQuestionId);
        return (
          <li
            key={part.id}
            data-part-id={part.id}
            className="space-y-1.5"
          >
            <div className="flex items-start gap-2">
              <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 font-mono-data text-xs font-semibold text-[var(--brand-ink)]">
                <span>{part.partNo}</span>
                {(!hideZeroScores || part.maxScore !== 0) && (
                  <span className="rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1 py-0 text-[12px] font-medium text-[var(--ink-secondary)]">
                    {formatScore(part.maxScore)}分
                  </span>
                )}
              </span>
              <div
                className={cn(
                  'min-w-0 flex-1 leading-relaxed text-[var(--ink-primary)]',
                  compact ? 'text-[13px]' : 'text-[14.5px]',
                  contentClassName,
                )}
              >
                <MathText text={preventOrphanTrailingParens(part.stemLatex)} />
              </div>
            </div>

            {hasPartFigure && (
              <div className="pl-1">
                <QuestionFigure
                  svg={part.figureSvg}
                  imageUrl={imageUrl}
                  figureKind={partKind}
                  mode="svg"
                  compact={compact}
                  className="border-0 bg-transparent p-0"
                />
              </div>
            )}

            <div className="pl-1">
              <ChoiceOptionsView
                figureKind={partKind}
                structuredOptions={part.structuredOptions}
                optionLayout={part.optionLayout}
                hasFigure={hasPartFigure}
                questionId={questionId}
                paperId={paperId}
                paperQuestionId={paperQuestionId}
                partId={part.id}
                figureImageUrl={figureImageUrl}
                optionFigureUrlResolver={optionFigureUrlResolver}
                compact={compact}
                contentClassName={contentClassName}
              />
            </div>

            {showAnswers && (part.answerLatex.trim() || part.analysisLatex.trim()) && (
              <div className="ml-1 space-y-1 border-l-2 border-[var(--verdict-correct-border)] pl-2.5 text-xs">
                {part.answerLatex.trim() && (
                  <div className="text-[var(--ink-primary)]">
                    <span className="mr-1.5 font-semibold text-[var(--verdict-correct)]">答案：</span>
                    <MathText text={part.answerLatex} />
                  </div>
                )}
                {part.analysisLatex.trim() && (
                  <div className="text-[var(--ink-secondary)]">
                    <span className="mr-1.5 font-medium text-[var(--ink-muted)]">解析：</span>
                    <MathText text={part.analysisLatex} />
                  </div>
                )}
              </div>
            )}

            {showRubric && part.rubric && part.rubric.length > 0 && (
              <ul className="ml-1 divide-y divide-[var(--border-default)]/70 border-t border-[var(--border-default)]/70 pt-1 text-[12px] text-[var(--ink-secondary)]">
                {part.rubric.map((r, idx) => (
                  <li key={r.id || idx} className="flex items-baseline justify-between gap-2 py-1">
                    <div className="min-w-0 flex-1">
                      <MathText text={r.step} />
                      {r.rule && (
                        <span className="ml-1.5 text-[var(--ink-muted)]">（{r.rule}）</span>
                      )}
                    </div>
                    <span className="shrink-0 font-mono-data font-medium text-[var(--ink-primary)]">
                      {formatScore(r.points)} 分
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ol>
  );
}

export interface CompositeQuestionViewProps {
  stemLatex: string;
  emptyStemFallback?: string;
  questionId?: string | null;
  paperId?: string | null;
  paperQuestionId?: string | null;
  optionFigureUrlResolver?: OptionFigureUrlResolver;
  figureImageUrl?: string | null;
  figureSvg?: string | null;
  figureMode?: MistakeFigureMode;
  figureKind?: FigureKind;
  figureCaption?: string | null;
  onFigureModeChange?: (mode: 'image' | 'svg') => void;
  figureActions?: React.ReactNode;
  figureClassName?: string;
  structuredOptions?: readonly StructuredOption[] | null;
  optionsJson?: readonly string[] | null;
  optionLayout?: OptionLayout | null;
  parts?: readonly DisplayPart[] | null;
  showPartAnswers?: boolean;
  hideZeroPartScores?: boolean;
  showPartRubric?: boolean;
  compact?: boolean;
  sideFigure?: boolean;
  stemClassName?: string;
  contentClassName?: string;
  className?: string;
}

export function CompositeQuestionView({
  stemLatex,
  emptyStemFallback,
  questionId,
  paperId,
  paperQuestionId,
  optionFigureUrlResolver,
  figureImageUrl,
  figureSvg,
  figureMode = 'auto',
  figureKind,
  figureCaption,
  onFigureModeChange,
  figureActions,
  figureClassName,
  structuredOptions,
  optionsJson,
  optionLayout = 'auto',
  parts,
  showPartAnswers = false,
  hideZeroPartScores = false,
  showPartRubric = false,
  compact = false,
  sideFigure = false,
  stemClassName,
  contentClassName,
  className,
}: CompositeQuestionViewProps) {
  const hasFigure = Boolean(figureImageUrl || figureSvg?.trim()) ||
    (isMathVectorFigureKind(figureKind) && !structuredOptions?.length && !parts?.length);
  const effectiveContentClass = contentClassName ?? stemClassName;
  const hasOptionFigures = Boolean(structuredOptions?.some((opt) => opt.figureSvg?.trim() || opt.figureImageKey));
  const useSideFigure = sideFigure && hasFigure && !figureActions && !parts?.length && !hasOptionFigures;
  const stemNode = (
    <div className={cn('leading-relaxed text-[var(--ink-primary)]', compact ? 'text-[13px]' : 'text-[14.5px]', contentClassName, stemClassName)}>
      <MathText text={preventOrphanTrailingParens(stemLatex)} emptyFallback={emptyStemFallback} />
    </div>
  );
  const optionsNode = (
    <ChoiceOptionsView
      figureKind={figureKind}
      structuredOptions={structuredOptions}
      optionsJson={optionsJson}
      optionLayout={optionLayout}
      hasFigure={hasFigure}
      questionId={questionId}
      paperId={paperId}
      paperQuestionId={paperQuestionId}
      figureImageUrl={figureImageUrl}
      optionFigureUrlResolver={optionFigureUrlResolver}
      compact={compact}
      contentClassName={effectiveContentClass}
    />
  );
  const figureNode = hasFigure ? (
    <QuestionFigure
      imageUrl={figureImageUrl}
      svg={figureSvg}
      mode={figureMode}
      figureKind={figureKind}
      caption={figureCaption}
      onModeChange={onFigureModeChange}
      compact={compact}
      className={figureClassName}
    />
  ) : null;

  if (useSideFigure) {
    return (
      <div
        data-slot="composite-question-view"
        className={cn('flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6', className)}
      >
        <div className="min-w-0 flex-1 space-y-2.5">{stemNode}{optionsNode}</div>
        <div className="shrink-0 sm:pt-0.5">{figureNode}</div>
      </div>
    );
  }

  return (
    <div data-slot="composite-question-view" className={cn('space-y-2.5', className)}>
      {stemNode}
      {(hasFigure || figureActions) && <div className="space-y-2">{figureNode}{figureActions}</div>}
      {optionsNode}
      <QuestionPartsView
        figureKind={figureKind}
        parts={parts}
        questionId={questionId}
        paperId={paperId}
        paperQuestionId={paperQuestionId}
        figureImageUrl={figureImageUrl}
        optionFigureUrlResolver={optionFigureUrlResolver}
        showAnswers={showPartAnswers}
        hideZeroScores={hideZeroPartScores}
        showRubric={showPartRubric}
        compact={compact}
        contentClassName={effectiveContentClass}
      />
    </div>
  );
}
