import type { FigureKind, MistakeFigureMode, OptionLayout, StructuredOption } from '@hongbi/schema';
import type { DisplayPart, OptionFigureUrlResolver } from './optionFigureUrl';
import { isMathVectorFigureKind } from '@/lib/format';
import { MathText } from './MathText';
import { QuestionFigure } from './QuestionFigure';
import { ChoiceOptionsView } from './ChoiceOptionsView';
import { QuestionPartsView, preventOrphanTrailingParens } from './QuestionPartsView';
import { cn } from './ui/primitives';

export { ChoiceOptionsView, QuestionPartsView };
export { AnswerSlicePreview } from './AnswerSlicePreview';
export { resolveOptionFigureUrl, type OptionFigureUrlResolver } from './optionFigureUrl';
export { normalizeDisplayChoiceOptions, parseOptionLinePrefix, type NormalizedChoiceOption } from './choiceOptions';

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
  const hasStemMedia = Boolean(figureImageUrl || figureSvg?.trim());
  const childHasMedia = Boolean(
    parts?.some((p) => p.figureSvg?.trim() || p.figureImageKey || p.figureImageUrl) ||
      structuredOptions?.some((opt) => opt.figureSvg?.trim() || opt.figureImageKey),
  );
  const safeStem = stemLatex ?? '';
  const expectsStemFigure =
    isMathVectorFigureKind(figureKind) ||
    (/^\s*如图/.test(safeStem.trim()) && figureKind !== 'none' && figureKind != null);
  const isStemFigureMissing = !hasStemMedia && expectsStemFigure && !childHasMedia;
  const hasFigure = hasStemMedia || isStemFigureMissing;
  const effectiveContentClass = contentClassName ?? stemClassName;
  const hasOptionFigures = Boolean(structuredOptions?.some((opt) => opt.figureSvg?.trim() || opt.figureImageKey));
  const useSideFigure =
    sideFigure && hasFigure && !isStemFigureMissing && !figureActions && !parts?.length && !hasOptionFigures;

  const stemNode = (
    <div className={cn('leading-relaxed text-[var(--ink-primary)]', compact ? 'text-[13px]' : 'text-[14.5px]', contentClassName, stemClassName)}>
      <MathText text={preventOrphanTrailingParens(safeStem)} emptyFallback={emptyStemFallback} />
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
  const figureNode = isStemFigureMissing ? (
    <div
      role="status"
      data-slot="missing-figure-notice"
      className="flex w-full min-w-0 items-start gap-2 rounded-[4px] border border-dashed border-[var(--verdict-review-border)] bg-[var(--verdict-review-bg)] px-3 py-2 text-[12px] leading-relaxed text-[var(--verdict-review)] whitespace-normal break-words"
    >
      <span>原题配图缺失 · 请进行 AI 矢量重绘或回原卷框选配图</span>
    </div>
  ) : hasFigure ? (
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
