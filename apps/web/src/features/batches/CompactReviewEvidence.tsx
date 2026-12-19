import { useRef, useState } from 'react';
import { ChevronDown, ChevronRight, FileText } from 'lucide-react';
import { extractResultPositionWarning } from '@hongbi/schema';
import type { PaperQuestion, PartResult, QuestionResult } from '@hongbi/schema';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { formatMathSummaryText, MathText } from '@/components/MathText';
import { CollapseMotion } from '@/components/ui/motion';
import { cn } from '@/components/ui/utils';
import { formatScore, getVerdictMeta, sanitizeGradingDisplayText } from '@/lib/format';

export interface CompactReviewItemInput {
  status: QuestionResult['status'];
  verdict: QuestionResult['verdict'];
  maxScore: number;
  studentAnswerLatex: string;
  selectedOption?: string | null;
  studentSteps?: readonly string[];
  partResults?: readonly PartResult[];
  answerRegions?: QuestionResult['answerRegions'];
  aiMeta?: QuestionResult['aiMeta'];
  positionWarning?: string | null;
  comment: string;
  wrongExcerptLatex?: string | null;
  recheck?: QuestionResult['recheck'];
  paperQuestion?: (Pick<
    PaperQuestion,
    'kind' | 'stemLatex' | 'optionsJson' | 'structuredOptions' | 'answerLatex' | 'figureKind'
  >) | null;
  draftQuestion?: {
    stemLatex?: string | null;
    answerLatex?: string | null;
  } | null;
}

export interface ObjectiveQuestionClassification {
  isChoice: boolean;
  isFill: boolean;
  isBoolean: boolean;
  isObjective: boolean;
}

const CHOICE_OPTION_A_RE = /(?:^|[\n\r\s])[AＡ][.、．]\s*\S/;
const CHOICE_OPTION_B_RE = /(?:^|[\n\r\s])[BＢ][.、．]\s*\S/;
const SINGLE_CHOICE_ANSWER_RE = /^\(?[A-H]\)?$/i;
const CHOICE_COMMENT_HINT_RE = /(?:应选|正确选项|答案[为是]?|选)\s*[A-H](?:[^A-Za-z]|$)/i;
const FILL_BLANK_STEM_RE = /(?:_{2,}|（\s{0,6}）|\(\s{0,6}\)|\\underline\{\s*\})/;
const WRITTEN_PROOF_HINT_RE = /(?:求证|证明|作图|尺规|画图|辅助线|解答过程|列方程解|分情况讨论)/;
const INK_DOUBT_SIGNAL_RE =
  /(?:涂改|模糊|不清|歧义|难辨|无法辨|无法确认|存疑|字迹|潦草|复核|漏画|作图|辅助线|痕迹|[?？])/;
const AMBIGUOUS_CHOICE_RE = /[A-H]\s*(?:或|\/|、)\s*[A-H]/i;

const FOCUS_PRIORITY_RE =
  /(?:未看清|复核|核对|待复核|待确认|存疑|涂改|模糊|不清|分歧|截断|跳步|分值未知|未显示|漏写|漏画|痕迹|无法)/;

function cleanAnswerText(item: CompactReviewItemInput): string {
  return (item.studentAnswerLatex?.trim() || item.selectedOption?.trim() || '').replace(/^\$+|\$+$/g, '').trim();
}

export function classifyObjectiveQuestion(item: CompactReviewItemInput): ObjectiveQuestionClassification {
  const kind = item.paperQuestion?.kind;
  const studentAnswer = cleanAnswerText(item);
  const refAnswer = (
    item.paperQuestion?.answerLatex?.trim() ||
    item.draftQuestion?.answerLatex?.trim() ||
    ''
  )
    .replace(/^\$+|\$+$/g, '')
    .trim();
  const stem =
    item.paperQuestion?.stemLatex?.trim() ||
    item.wrongExcerptLatex?.trim() ||
    item.draftQuestion?.stemLatex?.trim() ||
    '';
  const hasParts = (item.partResults?.length ?? 0) > 0;
  const stepCount = item.studentSteps?.length ?? 0;
  const hasStructuredOptions =
    (item.paperQuestion?.structuredOptions?.length ?? 0) >= 2 ||
    (item.paperQuestion?.optionsJson?.length ?? 0) >= 2;
  const hasInlineStemOptions = CHOICE_OPTION_A_RE.test(stem) && CHOICE_OPTION_B_RE.test(stem);

  const isChoice =
    kind === 'choice' ||
    Boolean(item.selectedOption?.trim()) ||
    hasStructuredOptions ||
    hasInlineStemOptions ||
    (kind !== 'written' &&
      !hasParts &&
      stepCount <= 1 &&
      SINGLE_CHOICE_ANSWER_RE.test(studentAnswer) &&
      (SINGLE_CHOICE_ANSWER_RE.test(refAnswer) ||
        CHOICE_COMMENT_HINT_RE.test(item.comment) ||
        (!item.paperQuestion && item.maxScore <= 5)));

  const isBoolean = kind === 'boolean';

  const isShortSingleValueAnswer =
    studentAnswer.length > 0 &&
    studentAnswer.length <= 36 &&
    !studentAnswer.includes('\n');

  const isFill =
    !isChoice &&
    !isBoolean &&
    !hasParts &&
    (kind === 'fill' ||
      (kind !== 'written' &&
        stepCount === 0 &&
        !WRITTEN_PROOF_HINT_RE.test(`${stem} ${item.comment}`) &&
        ((FILL_BLANK_STEM_RE.test(stem) && (isShortSingleValueAnswer || item.verdict === 'blank')) ||
          (!item.paperQuestion &&
            isShortSingleValueAnswer &&
            studentAnswer.length <= 24 &&
            item.maxScore <= 5))));

  return {
    isChoice,
    isFill,
    isBoolean,
    isObjective: isChoice || isFill || isBoolean,
  };
}

export function shouldDeferAnswerSlice(
  item: CompactReviewItemInput,
  cls: ObjectiveQuestionClassification,
): boolean {
  const needsReview =
    item.status === 'needs_review' ||
    item.verdict === 'review' ||
    item.recheck?.status === 'pending';
  if (needsReview || !cls.isObjective) return false;

  // 定位异常/待确认（重叠、同栏逆序、页码跳变或仅由纵坐标估算）绝不静默折叠隐藏切片
  if (extractResultPositionWarning(item)) return false;

  const studentAnswer = cleanAnswerText(item);
  if (!studentAnswer && item.verdict !== 'blank') return false;

  const combined = `${studentAnswer} ${item.comment}`;
  if (INK_DOUBT_SIGNAL_RE.test(combined) || AMBIGUOUS_CHOICE_RE.test(studentAnswer)) {
    return false;
  }

  // 非选择题如带几何作图/辅助线标注切片，保留直观展示
  if (!cls.isChoice && item.answerRegions?.some((r) => r.kind === 'annotated_figure')) {
    return false;
  }

  return true;
}

export function splitReviewSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？!?])\s*|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function extractCompactTriageFocus(item: Pick<QuestionResult, 'comment' | 'recheck'>): string {
  if (item.recheck?.status === 'pending') {
    return (
      item.recheck.issues.find((issue) => issue.trim()) ||
      item.recheck.comment.trim() ||
      '自动复核与主审存在分歧，请核对下方复核建议'
    );
  }
  const cleanComment = sanitizeGradingDisplayText(item.comment).trim();
  if (cleanComment) {
    const sentences = splitReviewSentences(cleanComment);
    const keySentence =
      sentences.find((s) => FOCUS_PRIORITY_RE.test(s)) ??
      sentences[0];
    if (keySentence) {
      return keySentence.length > 76 ? `${keySentence.slice(0, 76)}…` : keySentence;
    }
  }
  return '请对照原卷确认作答并赋分';
}

export interface CompactJudgmentModel {
  leadText: string;
  fullText: string;
  collapsible: boolean;
}

const COMPACT_COMMENT_COLLAPSE_CHARS = 115;

export function buildCompactJudgmentModel(opts: {
  needsReview: boolean;
  triageFocusSummary: string | null;
  sanitizedComment: string;
  recheckPending: boolean;
  teacherOverridden?: boolean;
}): CompactJudgmentModel {
  const full = opts.sanitizedComment.trim();
  if (opts.recheckPending && opts.triageFocusSummary) {
    const focus = opts.triageFocusSummary.trim();
    const sameAsComment = !full || full.replace(/[。！？]+$/, '') === focus.replace(/[。！？]+$/, '');
    if (opts.teacherOverridden && !sameAsComment) {
      const combined = `${focus}\n教师评语：${full}`;
      return {
        leadText: combined,
        fullText: combined,
        collapsible: false,
      };
    }
    return {
      leadText: focus,
      fullText: sameAsComment ? focus : `${focus}\n主审评语：${full}`,
      collapsible: !sameAsComment,
    };
  }
  if (!full) {
    return {
      leadText: opts.triageFocusSummary ?? '',
      fullText: '',
      collapsible: false,
    };
  }

  const sentences = splitReviewSentences(full);
  const isLong = sentences.length > 2 && full.length > COMPACT_COMMENT_COLLAPSE_CHARS;

  if (!isLong) {
    return {
      leadText: full,
      fullText: full,
      collapsible: false,
    };
  }

  if (opts.needsReview && !opts.recheckPending) {
    const keyIdx = sentences.findIndex((s) => FOCUS_PRIORITY_RE.test(s));
    const lead = keyIdx >= 0 ? sentences[keyIdx] : sentences.slice(0, 2).join(' ');
    return {
      leadText: lead,
      fullText: full,
      collapsible: lead.length < full.length,
    };
  }

  const lead = sentences.slice(0, 2).join(' ');
  return {
    leadText: lead,
    fullText: full,
    collapsible: lead.length < full.length,
  };
}

export function CompactPartResultsBar({
  partResults,
}: {
  partResults: readonly PartResult[];
}) {
  const [expanded, setExpanded] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  if (partResults.length === 0) return null;

  return (
    <div
      data-slot="part-results-breakdown"
      onClick={(e) => e.stopPropagation()}
      className="border-t border-[var(--border-default)]/55 pt-1.5 text-xs"
    >
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={expanded}
        aria-label={`分小问判分明细（共 ${partResults.length} 问）`}
        onClick={() => setExpanded((v) => !v)}
        className="flex min-h-7 w-full cursor-pointer flex-wrap items-center gap-1.5 py-0.5 text-left transition-colors hover:text-[var(--brand)] max-sm:min-h-10"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {partResults.map((pr, idx) => {
            const pMeta = getVerdictMeta(pr.verdict);
            const toneClass =
              pMeta.tone === 'correct'
                ? 'border-[var(--verdict-correct)]/35 bg-[var(--verdict-correct-tint)]/75 text-[var(--verdict-correct)]'
                : pMeta.tone === 'wrong'
                  ? 'border-[var(--verdict-wrong)]/35 bg-[var(--verdict-wrong-tint)]/75 text-[var(--verdict-wrong)]'
                  : 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/85 text-[var(--verdict-review)]';
            return (
              <span
                key={pr.partId ?? `${pr.partNo}-${idx}`}
                className={cn(
                  'inline-flex items-center gap-1 rounded-[3px] border px-1.5 py-0.5 font-mono-data text-[11.5px] font-medium leading-none tabular-nums',
                  toneClass,
                )}
              >
                <span>{pr.partNo}</span>
                <span>
                  {formatScore(pr.score)}/{formatScore(pr.maxScore)}
                </span>
                <span aria-hidden="true">{pMeta.symbol}</span>
              </span>
            );
          })}
        </div>
        <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-[11.5px] font-medium text-[var(--ink-muted)]">
          明细
          <ChevronDown
            className={cn(
              'h-3.5 w-3.5 transition-transform duration-150',
              expanded && 'rotate-180',
            )}
          />
        </span>
      </button>

      <CollapseMotion open={expanded} triggerRef={triggerRef}>
        <ul className="mt-1 divide-y divide-[var(--border-default)]/50 rounded-[4px] border border-[var(--border-default)]/65 bg-[var(--bg-subtle)]/45 px-2.5 py-1">
          {partResults.map((pr, idx) => {
            const pMeta = getVerdictMeta(pr.verdict);
            return (
              <li key={pr.partId ?? `${pr.partNo}-${idx}`} className="space-y-0.5 py-1.5 first:pt-1 last:pb-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono-data text-[12px] font-semibold text-[var(--brand-ink)]">
                      {pr.partNo}
                    </span>
                    <span
                      className={cn(
                        'text-[11.5px] font-medium',
                        pMeta.tone === 'correct'
                          ? 'text-[var(--verdict-correct)]'
                          : pMeta.tone === 'wrong'
                            ? 'text-[var(--verdict-wrong)]'
                            : 'text-[var(--verdict-review)]',
                      )}
                    >
                      {pMeta.symbol} {pMeta.label}
                    </span>
                  </div>
                  <span className="font-mono-data text-[12px] font-semibold tabular-nums text-[var(--ink-primary)]">
                    {formatScore(pr.score)} / {formatScore(pr.maxScore)} 分
                  </span>
                </div>
                {pr.studentAnswerLatex && (
                  <div className="text-[12px] text-[var(--ink-secondary)]">
                    <span className="mr-1 text-[11px] text-[var(--ink-muted)]">作答：</span>
                    <MathText text={pr.studentAnswerLatex} />
                  </div>
                )}
                {pr.comment && (
                  <div className="text-[11.5px] leading-snug text-[var(--ink-muted)]">
                    <MathText text={sanitizeGradingDisplayText(pr.comment)} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </CollapseMotion>
    </div>
  );
}

export function CompactStemSection({
  isObjective,
  paperQuestion,
  recognizedStemLatex,
  figureImageUrl,
  expanded,
  onToggle,
}: {
  isObjective: boolean;
  paperQuestion: PaperQuestion | null;
  recognizedStemLatex: string;
  figureImageUrl: string | null;
  expanded: boolean;
  onToggle: () => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);

  if (!paperQuestion && !recognizedStemLatex) return null;

  const rawStem = paperQuestion ? paperQuestion.stemLatex : recognizedStemLatex;
  const label = paperQuestion ? '原题' : '识别原题';
  const summaryLine = formatMathSummaryText(rawStem) || '查看完整原题';

  // 选择/填空题默认完全收起原题内容，由父级辅助行展示「查看原题 ▸」，展开后再渲染此处内容
  if (isObjective) {
    if (!expanded) return null;
    return (
      <div
        data-slot={paperQuestion ? 'paper-stem-block' : 'recognized-stem-block'}
        onClick={(e) => e.stopPropagation()}
        className="rounded-[4px] border border-[var(--border-default)]/70 bg-[var(--bg-subtle)]/40 px-2.5 py-2 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]"
      >
        {paperQuestion ? (
          <CompositeQuestionView
            paperId={paperQuestion.paperId}
            paperQuestionId={paperQuestion.id}
            questionId={paperQuestion.questionId}
            stemLatex={paperQuestion.stemLatex}
            stemClassName="text-[12.5px] text-[var(--ink-secondary)]"
            figureImageUrl={figureImageUrl}
            figureSvg={paperQuestion.figureSvg}
            figureMode={paperQuestion.figureMode}
            figureKind={paperQuestion.figureKind}
            figureCaption={paperQuestion.figureCaption}
            figureClassName="w-full border-0 bg-transparent p-0"
            structuredOptions={paperQuestion.structuredOptions}
            optionsJson={paperQuestion.optionsJson}
            optionLayout={paperQuestion.optionLayout}
            parts={paperQuestion.parts}
            compact
          />
        ) : (
          <MathText text={recognizedStemLatex} />
        )}
      </div>
    );
  }

  // 解答题/大题默认收起为单行摘要，点击平滑展开全文
  return (
    <div
      data-slot={paperQuestion ? 'paper-stem-block' : 'recognized-stem-block'}
      onClick={(e) => e.stopPropagation()}
      className="border-t border-[var(--border-default)]/55 pt-1.5"
    >
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex min-h-7 w-full cursor-pointer items-center gap-1.5 text-left text-[12px] text-[var(--ink-secondary)] hover:text-[var(--brand)] max-sm:min-h-10"
      >
        <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        <span className="shrink-0 font-medium text-[var(--ink-muted)]">{label}</span>
        {!expanded && (
          <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--ink-secondary)]">
            {summaryLine}
          </span>
        )}
        <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-[11.5px] text-[var(--brand)]">
          {expanded ? '收起' : '展开'}
          <ChevronRight
            className={cn(
              'h-3.5 w-3.5 transition-transform duration-150',
              expanded && 'rotate-90',
            )}
          />
        </span>
      </button>
      <CollapseMotion open={expanded} triggerRef={triggerRef}>
        <div className="mt-1.5 rounded-[4px] border border-[var(--border-default)]/65 bg-[var(--bg-subtle)]/35 px-2.5 py-2 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
          {paperQuestion ? (
            <CompositeQuestionView
              paperId={paperQuestion.paperId}
              paperQuestionId={paperQuestion.id}
              questionId={paperQuestion.questionId}
              stemLatex={paperQuestion.stemLatex}
              stemClassName="text-[12.5px] text-[var(--ink-secondary)]"
              figureImageUrl={figureImageUrl}
              figureSvg={paperQuestion.figureSvg}
              figureMode={paperQuestion.figureMode}
              figureKind={paperQuestion.figureKind}
              figureCaption={paperQuestion.figureCaption}
              figureClassName="w-full border-0 bg-transparent p-0"
              structuredOptions={paperQuestion.structuredOptions}
              optionsJson={paperQuestion.optionsJson}
              optionLayout={paperQuestion.optionLayout}
              parts={paperQuestion.parts}
              compact
            />
          ) : (
            <MathText text={recognizedStemLatex} />
          )}
        </div>
      </CollapseMotion>
    </div>
  );
}
