import { useEffect, useMemo, useState } from 'react';
import { Crop, Maximize2 } from 'lucide-react';
import type {
  FigureKind,
  MistakeFigureMode,
  OptionLayout,
  QuestionPart,
  StructuredOption,
} from '@hongbi/schema';
import { formatScore } from '@/lib/format';
import { MathText } from './MathText';
import { QuestionFigure } from './QuestionFigure';
import { SafeImage } from './SafeImage';
import { ModalDialog, cn } from './ui/primitives';

export interface NormalizedChoiceOption {
  key: string;
  contentLatex: string;
  figureSvg?: string | null;
}

const OPTION_PREFIX_PUNCT_RE = /^\s*(?:\(?([A-H])\)?)\s*[.．、:：)\）]\s*(.*)$/s;
const OPTION_PREFIX_SPACE_RE = /^\s*([A-H])\s+(.+)$/s;
const BARE_OPTION_KEY_RE = /^\s*(?:\(?([A-H])\)?)\s*[.．、:：)\）]?\s*$/;

function normalizeOptionHalfWidth(input: string): string {
  return input
    .replace(/[\uFF21-\uFF28]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\uFF41-\uFF48]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0).toUpperCase())
    .replace(/（/g, '(')
    .replace(/）/g, ')');
}

function matchLeadingOptionPrefix(raw: string): [string, string] | null {
  // 旧数组元素可能从字面量换行开始，先让前缀匹配器看到选项编号。
  const normalized = normalizeOptionHalfWidth(raw).replace(/^(?:(?:\\r)?\\n\s*)+/, '');
  const punctMatch = normalized.match(OPTION_PREFIX_PUNCT_RE);
  if (punctMatch) {
    return [punctMatch[1].toUpperCase(), punctMatch[2].trim()];
  }
  const spaceMatch = normalized.match(OPTION_PREFIX_SPACE_RE);
  if (spaceMatch) {
    return [spaceMatch[1].toUpperCase(), spaceMatch[2].trim()];
  }
  return null;
}

function preventOrphanTrailingParens(text: string): string {
  if (!text) return text;
  return text.replace(
    /([^\s])\s*([（(])([\s\u3000\u00a0]*)([）)])(\s*)$/u,
    (_m, prev: string, open: string, inner: string, close: string, trail: string) =>
      `${prev}\u2060${open}${inner.replace(/ /g, '\u00a0')}${close}${trail}`,
  );
}

function stripLeadingOptionPrefix(raw: string, fallbackIdx: number): NormalizedChoiceOption {
  const trimmed = raw.trim();
  const normalizedForBare = normalizeOptionHalfWidth(trimmed);
  const bareMatch = normalizedForBare.match(BARE_OPTION_KEY_RE);
  if (bareMatch) {
    return { key: bareMatch[1].toUpperCase(), contentLatex: '' };
  }
  const matched = matchLeadingOptionPrefix(trimmed);
  if (matched) {
    const [key, firstBody] = matched;
    let body = firstBody;
    // 防止历史数据中出现 "A. A. xxx" / "A. Ａ．xxx" 双重前缀
    const nested = matchLeadingOptionPrefix(body);
    if (nested && nested[0] === key) {
      body = nested[1];
    }
    return { key, contentLatex: body };
  }
  const fallbackKey = String.fromCharCode(65 + Math.min(25, fallbackIdx));
  return { key: fallbackKey, contentLatex: trimmed };
}

export function normalizeDisplayChoiceOptions(params: {
  structuredOptions?: readonly StructuredOption[] | null;
  optionsJson?: readonly string[] | null;
  optionLayout?: OptionLayout | null;
  hasFigure?: boolean;
}): {
  options: NormalizedChoiceOption[];
  layout: 'none' | 'inline-4' | 'grid-2' | 'list';
} {
  const { structuredOptions, optionsJson, optionLayout, hasFigure = false } = params;
  if (optionLayout === 'in_stem_figure') {
    return { options: [], layout: 'none' };
  }

  let normalized: NormalizedChoiceOption[] = [];
  if (structuredOptions && structuredOptions.length > 0) {
    normalized = structuredOptions.map((opt, idx) => {
      const cleanedKey =
        normalizeOptionHalfWidth(opt.key.trim())
          .replace(/^[(\s]+/, '')
          .replace(/[.．、:：)\）]+$/, '')
          .toUpperCase() || String.fromCharCode(65 + idx);
      let body = (opt.contentLatex ?? '').trim();
      const dupMatch = matchLeadingOptionPrefix(body);
      if (dupMatch && dupMatch[0] === cleanedKey) {
        body = dupMatch[1];
      }
      return {
        key: cleanedKey,
        contentLatex: body,
        figureSvg: opt.figureSvg,
      };
    });
  } else if (optionsJson && optionsJson.length > 0) {
    normalized = optionsJson
      .map((raw) => raw.trim())
      .filter(Boolean)
      .map((raw, idx) => stripLeadingOptionPrefix(raw, idx));
  }

  if (normalized.length === 0) {
    return { options: [], layout: 'none' };
  }

  // 图内嵌选项防御：若存在配图且所有选项既无正文也无独立选项图（空壳 A/B/C/D），绝不渲染四行空壳
  const hasAnySubstance = normalized.some(
    (opt) => opt.contentLatex.trim().length > 0 || Boolean(opt.figureSvg?.trim()),
  );
  if (!hasAnySubstance && hasFigure) {
    return { options: [], layout: 'none' };
  }

  if (optionLayout === 'inline-4' || optionLayout === 'grid-2' || optionLayout === 'list') {
    return { options: normalized, layout: optionLayout };
  }

  const anyHasFigure = normalized.some((o) => Boolean(o.figureSvg?.trim()));
  if (anyHasFigure) {
    return { options: normalized, layout: 'grid-2' };
  }

  const maxLen = Math.max(
    ...normalized.map((o) => o.contentLatex.replace(/\\[a-zA-Z]+/g, 'x').replace(/[$\\{}]/g, '').length),
  );
  if (normalized.length <= 4 && maxLen <= 12) {
    return { options: normalized, layout: 'inline-4' };
  }
  if (normalized.length <= 6 && maxLen <= 28) {
    return { options: normalized, layout: 'grid-2' };
  }
  return { options: normalized, layout: 'list' };
}

export function ChoiceOptionsView({
  structuredOptions,
  optionsJson,
  optionLayout = 'auto',
  hasFigure = false,
  compact = false,
  contentClassName,
  className,
}: {
  structuredOptions?: readonly StructuredOption[] | null;
  optionsJson?: readonly string[] | null;
  optionLayout?: OptionLayout | null;
  hasFigure?: boolean;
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

  const gridClass =
    layout === 'inline-4'
      ? 'grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4'
      : layout === 'grid-2'
        ? 'grid grid-cols-1 gap-x-5 gap-y-2 sm:grid-cols-2'
        : 'space-y-1.5';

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
      {options.map((opt, idx) => (
        <li
          key={`${opt.key}-${idx}`}
          className="flex min-w-0 items-baseline gap-1.5 leading-relaxed"
        >
          <span className="shrink-0 font-mono-data text-xs font-semibold text-[var(--brand-ink)]">
            {opt.key}.
          </span>
          <div className="min-w-0 flex-1 space-y-1.5">
            {opt.contentLatex && <MathText text={opt.contentLatex} />}
            {opt.figureSvg && (
              <QuestionFigure
                svg={opt.figureSvg}
                mode="svg"
                compact
                className="border-0 bg-transparent p-0"
              />
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

export function QuestionPartsView({
  parts,
  showAnswers = false,
  showRubric = false,
  compact = false,
  contentClassName,
  className,
}: {
  parts?: readonly QuestionPart[] | null;
  showAnswers?: boolean;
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
        const hasPartFigure = Boolean(part.figureSvg?.trim());
        return (
          <li
            key={part.id}
            data-part-id={part.id}
            className="space-y-1.5"
          >
            <div className="flex items-start gap-2">
              <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 font-mono-data text-xs font-semibold text-[var(--brand-ink)]">
                <span>{part.partNo}</span>
                <span className="rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1 py-0 text-[10.5px] font-medium text-[var(--ink-secondary)]">
                  {formatScore(part.maxScore)}分
                </span>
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
                  mode="svg"
                  compact={compact}
                  className="border-0 bg-transparent p-0"
                />
              </div>
            )}

            <div className="pl-1">
              <ChoiceOptionsView
                structuredOptions={part.structuredOptions}
                optionLayout={part.optionLayout}
                hasFigure={hasPartFigure}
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
              <ul className="ml-1 divide-y divide-[var(--border-default)]/70 border-t border-[var(--border-default)]/70 pt-1 text-[11px] text-[var(--ink-secondary)]">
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
  parts?: readonly QuestionPart[] | null;
  showPartAnswers?: boolean;
  showPartRubric?: boolean;
  compact?: boolean;
  stemClassName?: string;
  contentClassName?: string;
  className?: string;
}

export function CompositeQuestionView({
  stemLatex,
  emptyStemFallback,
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
  showPartRubric = false,
  compact = false,
  stemClassName,
  contentClassName,
  className,
}: CompositeQuestionViewProps) {
  const hasFigure = Boolean(figureImageUrl || figureSvg?.trim());
  const effectiveContentClass = contentClassName ?? stemClassName;

  return (
    <div data-slot="composite-question-view" className={cn('space-y-2.5', className)}>
      <div
        className={cn(
          'leading-relaxed text-[var(--ink-primary)]',
          compact ? 'text-[13px]' : 'text-[14.5px]',
          contentClassName,
          stemClassName,
        )}
      >
        <MathText text={preventOrphanTrailingParens(stemLatex)} emptyFallback={emptyStemFallback} />
      </div>

      {(hasFigure || figureActions) && (
        <div className="space-y-2">
          {hasFigure && (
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
          )}
          {figureActions}
        </div>
      )}

      <ChoiceOptionsView
        structuredOptions={structuredOptions}
        optionsJson={optionsJson}
        optionLayout={optionLayout}
        hasFigure={hasFigure}
        compact={compact}
        contentClassName={effectiveContentClass}
      />

      <QuestionPartsView
        parts={parts}
        showAnswers={showPartAnswers}
        showRubric={showPartRubric}
        compact={compact}
        contentClassName={effectiveContentClass}
      />
    </div>
  );
}

/** 学生原卷作答笔迹 / 辅助线切片预览（点击灯箱放大，支持加载失败静默兜底与可选重框微调） */
export function AnswerSlicePreview({
  src,
  label = '原卷作答与辅助线切片',
  compact = false,
  silentOnError = true,
  onRecrop,
  className,
}: {
  src: string | null | undefined;
  label?: string;
  compact?: boolean;
  silentOnError?: boolean;
  onRecrop?: () => void;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (!src) return null;
  if (failed && silentOnError) {
    return onRecrop ? (
      <div
        data-slot="answer-slice-empty-action"
        className={cn('flex items-center justify-between gap-2 text-xs text-[var(--ink-muted)]', className)}
      >
        <span>暂未切出原卷手写切片</span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRecrop();
          }}
          className="inline-flex min-h-[32px] max-sm:min-h-[40px] items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--brand)] hover:border-[var(--brand)] hover:bg-[var(--brand-tint)] cursor-pointer"
        >
          <Crop className="h-3.5 w-3.5" />
          框选作答切片
        </button>
      </div>
    ) : null;
  }

  return (
    <>
      <div
        data-slot="answer-slice-preview"
        onClick={(e) => e.stopPropagation()}
        className={cn('space-y-1.5', className)}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] font-medium tracking-wide text-[var(--ink-muted)]">
            {label}
          </span>
          <div className="flex items-center gap-2">
            {onRecrop && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRecrop();
                }}
                className="inline-flex min-h-[28px] max-sm:min-h-[40px] items-center gap-1 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-2 text-[11px] font-medium text-[var(--brand-ink)] hover:bg-[var(--brand-tint)] cursor-pointer"
              >
                <Crop className="h-3 w-3" />
                重框切片
              </button>
            )}
            <button
              type="button"
              onClick={() => setExpanded(true)}
              aria-label={`放大查看${label}`}
              className="inline-flex min-h-[28px] max-sm:min-h-[40px] items-center gap-1 text-[11px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
            >
              <Maximize2 className="h-3 w-3" />
              放大细看
            </button>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setExpanded(true)}
          aria-label={`放大查看${label}`}
          className="group relative block max-w-full overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-white p-2 text-left transition-colors hover:border-[var(--brand)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-zoom-in"
        >
          {silentOnError ? (
            <img
              key={src}
              src={src}
              alt={label}
              loading="lazy"
              onLoad={(event) => event.currentTarget.setAttribute('data-loaded', 'true')}
              onError={() => setFailed(true)}
              className={cn(
                'mx-auto w-auto max-w-full rounded-[3px] object-contain motion-safe:data-[loaded=true]:animate-[hb-fade-in_var(--duration-fast)_var(--ease-editorial)]',
                compact ? 'max-h-36' : 'max-h-52',
              )}
            />
          ) : (
            <SafeImage
              src={src}
              alt={label}
              compact={compact}
              fallbackLabel="作答切片加载失败"
              className={cn(
                'mx-auto w-auto max-w-full rounded-[3px] object-contain',
                compact ? 'max-h-36' : 'max-h-52',
              )}
            />
          )}
        </button>
      </div>

      <ModalDialog
        open={expanded}
        onOpenChange={setExpanded}
        title={label}
        description="原卷手写笔迹与辅助线高清切片，便于核对作图痕迹与涂改过程。"
        widthClass="max-w-3xl"
      >
        <div className="flex justify-center rounded-[6px] border border-[var(--border-default)] bg-white p-4">
          <SafeImage
            src={src}
            alt={label}
            fallbackLabel="作答切片加载失败"
            className="max-h-[72dvh] w-auto max-w-full object-contain"
          />
        </div>
      </ModalDialog>
    </>
  );
}
