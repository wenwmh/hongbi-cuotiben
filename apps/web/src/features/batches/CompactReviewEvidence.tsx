import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/primitives';
import { ChevronDown, ChevronRight, FileText } from 'lucide-react';
import { extractResultPositionWarning } from '@hongbi/schema';
import type { PaperQuestion, PartResult, QuestionResult, ResultPatch, StepScoreItem } from '@hongbi/schema';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { formatMathSummaryText, MathText } from '@/components/MathText';
import { CollapseMotion } from '@/components/ui/motion';
import { cn } from '@/components/ui/utils';
import { masteryLabels, partVerdict } from '../review/decision';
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

export function extractCompactTriageFocus(item: Pick<QuestionResult, 'comment' | 'recheck' | 'reviewPrompt'>): string {
  if (item.reviewPrompt) return item.reviewPrompt;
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
    const keySentence = sentences.find((s) => FOCUS_PRIORITY_RE.test(s)) ?? sentences[0];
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
      return { leadText: combined, fullText: combined, collapsible: false };
    }
    return {
      leadText: focus,
      fullText: sameAsComment ? focus : `${focus}\n主审评语：${full}`,
      collapsible: !sameAsComment,
    };
  }
  if (!full) {
    return { leadText: opts.triageFocusSummary ?? '', fullText: '', collapsible: false };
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

type ReviewItem = QuestionResult & { recheckPartResults?: PartResult[] | null };
export type ReviewChoice = 'primary' | 'recheck';
type ReviewPatch = ResultPatch & { partResults?: PartResult[] };

type Difference = {
  label: string;
  name: string;
  primary: StepScoreItem | PartResult;
  suggestion: StepScoreItem | PartResult;
};

function normalizedName(value: string) {
  return value.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
}

// 分歧只按同一个采分点比较。旧卷可能没有 ID，同名重复步骤按出现次序配对。
function stepDifferences(steps: StepScoreItem[], suggestions: StepScoreItem[], prefix = '') {
  const unmatched = new Set(suggestions);
  const differences: Difference[] = [];
  steps.forEach((step, index) => {
    const match = suggestions.find((other) => unmatched.has(other) && step.stepId && step.stepId === other.stepId)
      ?? suggestions.find((other) => unmatched.has(other) &&
        (!step.stepId || !other.stepId) && normalizedName(step.step) === normalizedName(other.step));
    if (!match) return;
    unmatched.delete(match);
    if (step.score !== match.score || step.maxScore !== match.maxScore) {
      differences.push({ label: `${prefix}第 ${index + 1} 步`, name: step.step, primary: step, suggestion: match });
    }
  });
  return { differences, unmatchedSteps: Array.from(unmatched, (step) => ({ prefix, step })) };
}

function compareReview(item: ReviewItem) {
  const review = item.recheck;
  if (review?.status === 'adopted_primary' || review?.status === 'adopted_recheck' ||
      (item.teacherOverridden && review?.status !== 'pending') ||
      (!review?.stepScores?.length && !item.recheckPartResults?.length)) {
    return { differences: [], unmatchedSteps: [] };
  }
  const { differences, unmatchedSteps } = stepDifferences(item.stepScores ?? [], review?.stepScores ?? []);
  for (const part of item.partResults ?? []) {
    const other = item.recheckPartResults?.find((p) => part.partId && p.partId === part.partId)
      ?? item.recheckPartResults?.find((p) => normalizedName(p.partNo) === normalizedName(part.partNo));
    if (!other) continue;
    const nested = stepDifferences(part.stepScores ?? [], other.stepScores ?? [], `${part.partNo} · `);
    unmatchedSteps.push(...nested.unmatchedSteps);
    if (nested.differences.length) differences.push(...nested.differences);
    else if (part.score !== other.score || part.verdict !== other.verdict || part.maxScore !== other.maxScore) {
      differences.push({ label: `小问 ${part.partNo}`, name: '', primary: part, suggestion: other });
    }
  }
  return { differences, unmatchedSteps };
}

export function requiresReview(item: ReviewItem): boolean {
  return item.status === 'needs_review' ||
    (item.status === 'ok' && (item.recheck?.status === 'pending' || compareReview(item).differences.length > 0));
}

// 服务端单步改分会结束整题复核。逐步裁定先在本地选择，最后一次写入完整结果。
function mixedReviewPatch(item: ReviewItem, differences: Difference[], choices: ReviewChoice[]): ReviewPatch {
  const selected = new Map<Difference['primary'], Difference['suggestion']>();
  differences.forEach(({ primary, suggestion }, index) => {
    if (choices[index] === 'recheck') selected.set(primary, suggestion);
  });
  function mergeSteps(steps: StepScoreItem[]) {
    return steps.map((step) => {
      const other = selected.get(step);
      return other && 'step' in other ? { ...step, score: other.score, note: other.note } : step;
    });
  }
  const patch: ReviewPatch = { expectedUpdatedAt: item.updatedAt };
  if (item.stepScores?.some((step) => selected.has(step))) patch.stepScores = mergeSteps(item.stepScores);
  if (item.partResults?.length) {
    patch.partResults = item.partResults.map((part) => {
      const other = selected.get(part);
      if (other && 'partNo' in other) return { ...other, partNo: part.partNo, partId: part.partId };
      if (!part.stepScores?.some((step) => selected.has(step))) return part;
      const stepScores = mergeSteps(part.stepScores);
      const score = Math.round(stepScores.reduce((sum, step) => sum + step.score, 0) * 100) / 100;
      const verdict = partVerdict(score, part.maxScore, part.verdict);
      return { ...part, stepScores, score, verdict, errorTag: verdict === 'correct' ? null : part.errorTag };
    });
  }
  return patch;
}

export function useReviewChoices(item: ReviewItem) {
  const { differences, unmatchedSteps } = useMemo(() => compareReview(item), [item]);
  const [draft, setDraft] = useState<{ version: string; choices: ReviewChoice[] } | null>(null);
  const choices = draft && draft.version === item.updatedAt ? draft.choices : [];
  const count = choices.filter(Boolean).length;
  const clear = useCallback(() => setDraft(null), []);
  const choose = (index: number, choice: ReviewChoice) => {
    const next = choices.slice();
    next[index] = choice;
    setDraft({ version: item.updatedAt, choices: next });
  };
  const decision = (whole?: ReviewChoice): ReviewChoice | ReviewPatch => {
    const unanimous = whole ?? (new Set(choices).size === 1 ? choices[0] : undefined);
    if (item.recheck?.status === 'pending' && unanimous) return unanimous;
    if (unanimous === 'primary' || !differences.length) {
      return item.verdict === 'review' && item.score !== null
        ? { score: item.score, expectedUpdatedAt: item.updatedAt }
        : { status: 'ok', expectedUpdatedAt: item.updatedAt };
    }
    return mixedReviewPatch(item, differences, whole ? differences.map(() => whole) : choices);
  };
  return { differences, unmatchedSteps, choices, count, choose, clear, decision, stale: !!draft && draft.version !== item.updatedAt };
}

type Choices = ReturnType<typeof useReviewChoices>;

function scoreLabel(result: StepScoreItem | Pick<PartResult, 'verdict' | 'score' | 'maxScore'>) {
  if (result.maxScore === 0) return 'verdict' in result ? masteryLabels[result.verdict] : '无分值';
  if (result.score === null) return '待核';
  const verdict = 'verdict' in result ? `${getVerdictMeta(result.verdict).label} · ` : '';
  return `${verdict}${formatScore(result.score)} / ${formatScore(result.maxScore)} 分`;
}

export function ReviewDisputes({ item, review, disabled, onResolve, focus }: {
  item: ReviewItem;
  review: Choices;
  disabled: boolean;
  onResolve: (choice: ReviewChoice) => void;
  focus: string | null;
}) {
  const pending = item.recheck?.status === 'pending' ? item.recheck : null;
  const { differences, choices, choose, count, clear } = review;
  if (!differences.length && (!pending || item.reviewCandidates?.length)) return null;
  const notes = [...(pending?.issues ?? []), pending?.comment].filter((text): text is string =>
    !!text && text.trim().replace(/[。！？]+$/, '') !== focus?.trim().replace(/[。！？]+$/, ''),
  );
  // 有分歧时只补充无法配对的步骤。没有可对照的分歧时仍可查阅整题复核过程。
  const reviewSteps = differences.length ? review.unmatchedSteps : [
    ...(pending?.stepScores ?? []).map((step) => ({ prefix: '', step })),
    ...review.unmatchedSteps.filter(({ prefix }) => prefix),
  ];
  const canMix = differences.length > 1 && !item.stepScoresOverridden && differences.every(({ primary, suggestion }) =>
    primary.maxScore === suggestion.maxScore && primary.score !== null && suggestion.score !== null);
  return (
    <section
      data-slot="review-disputes"
      className="space-y-1.5 border-l-2 border-[var(--verdict-review)] pl-3 text-xs"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2 font-medium text-[var(--ink-primary)]">
        <span>自动复核存在分歧</span>
        {pending && (
          <span className="tabular-nums text-[var(--verdict-review)]">
            建议 {pending.maxScore && pending.score === null ? getVerdictMeta(pending.verdict).label + ' · 待人工判分' : scoreLabel(pending)}
          </span>
        )}
      </div>
      {differences.map(({ label, name, primary, suggestion }, index) => (
        <div key={index} data-slot="review-difference" className="space-y-1 border-t border-[var(--border-default)] py-1.5">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-semibold text-[var(--ink-primary)]">{label}</span>
            {name && <MathText text={name} />}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
            {(['primary', 'recheck'] as const).map((choice) => {
              const original = choice === 'primary';
              const text = `${original ? '主审' : '复核'} ${scoreLabel(original ? primary : suggestion)}`;
              if (!canMix) return <span key={choice}>{text}</span>;
              return (
                <Button
                  key={choice}
                  size="sm"
                  disabled={disabled}
                  aria-pressed={choices[index] === choice}
                  className="aria-pressed:border-[var(--brand)] aria-pressed:bg-[var(--brand-tint)]"
                  onClick={() => choose(index, choice)}
                >
                  {original ? '保留' : '采纳'}{text}
                </Button>
              );
            })}
          </div>
          {'note' in suggestion && suggestion.note && ('note' in primary && suggestion.note !== primary.note) && (
            <MathText text={sanitizeGradingDisplayText(suggestion.note)} />
          )}
        </div>
      ))}
      {(notes.length > 0 || reviewSteps.length > 0) && (
        <details className="text-[var(--ink-secondary)]">
          <summary className="cursor-pointer">复核说明</summary>
          {reviewSteps.map(({ prefix, step }, index) => (
            <div className="flex justify-between gap-2 tabular-nums" key={index}>
              <MathText text={prefix + step.step} />
              <span>{scoreLabel(step)}</span>
            </div>
          ))}
          {notes.map((text, index) => <MathText key={index} text={sanitizeGradingDisplayText(text)} />)}
        </details>
      )}
      <div className="flex flex-wrap items-center justify-end gap-1.5 tabular-nums">
        {count > 0 ? (
          <>
            <span>已裁定 {count} / {differences.length}，确认本题后保存</span>
            <Button size="sm" disabled={disabled} onClick={clear}>重新选择</Button>
          </>
        ) : item.reviewCandidates?.length ? null : (
          <>
            {item.score !== null && item.verdict !== 'review' && (
              <Button size="sm" disabled={disabled} onClick={() => onResolve('primary')}>
                采纳主审（{item.maxScore === 0 ? masteryLabels[item.verdict] : formatScore(item.score) + ' 分'}）
              </Button>
            )}
            <Button size="sm" disabled={disabled} onClick={() => onResolve('recheck')}>
              采纳复核{pending ? `（${pending.maxScore === 0 ? masteryLabels[pending.verdict]
                : pending.score === null ? '转人工判分' : formatScore(pending.score) + ' 分'}）` : '建议'}
            </Button>
          </>
        )}
      </div>
    </section>
  );
}

export function ProcessScoreBar({ steps, maxScore, overridden, dirty, busy, open, onToggle, children }: {
  steps: readonly StepScoreItem[];
  maxScore: number;
  overridden: boolean;
  dirty: boolean;
  busy: boolean;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const sum = Math.round(steps.reduce((total, step) => total + step.score, 0) * 100) / 100;
  return (
    <div onClick={(event) => event.stopPropagation()} className="border-t border-[var(--border-default)]/65 pt-1 text-xs">
      <button
        ref={trigger}
        type="button"
        data-slot="process-score-toggle"
        aria-expanded={open}
        aria-keyshortcuts="R"
        onClick={onToggle}
        className="flex min-h-8 w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 py-1 text-left text-[var(--brand-ink)] hover:text-[var(--brand)] max-sm:min-h-10"
      >
        <ChevronRight className={cn('size-3.5 motion-safe:transition-transform', open && 'rotate-90')} />
        <span className="font-semibold">过程分</span>
        <span>{steps.length} 步</span>
        <span data-slot="score-segments" className="flex min-w-16 max-w-40 flex-1 gap-0.5">
          {steps.map((step, index) => {
            const color = step.score <= 0 ? '#A83A2A' : step.score >= step.maxScore ? '#236B46' : '#B4690E';
            const label = `第 ${index + 1} 步 ${scoreLabel(step)}`;
            return (
              <span
                key={index}
                role="img"
                aria-label={label}
                title={label}
                className="h-1.5 flex-1 rounded-[2px]"
                style={{ backgroundColor: color }}
              />
            );
          })}
        </span>
        {overridden && <span className="text-[var(--ink-muted)]">已由人工总分覆盖</span>}
        {dirty && <span className="text-[var(--verdict-review)]">{busy ? '保存中' : '未保存'}</span>}
        <span className="ml-auto font-mono-data tabular-nums text-[var(--ink-secondary)]">
          {maxScore === 0 ? '无分值' : `合计 ${formatScore(sum)} / ${formatScore(maxScore)} 分`}
        </span>
      </button>
      {/* 共享折叠组件负责焦点和卸载，外层网格单独控制审卷区可见过渡。 */}
      <div
        inert={!open}
        aria-hidden={!open}
        className={cn(
          'grid motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-[160ms] motion-safe:ease-[var(--ease-editorial)]',
          open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
        )}
      >
        <CollapseMotion open={open} triggerRef={trigger} className="min-h-0 !h-auto !opacity-100">
          {children}
        </CollapseMotion>
      </div>
    </div>
  );
}

export function ReviewActions({ host, title, summary, busy, disabled, editLabel, onEdit, onConfirm, advance }: {
  host: HTMLElement;
  title: string;
  summary: string;
  busy: boolean;
  disabled: boolean;
  editLabel: string;
  onEdit: () => void;
  onConfirm: () => void;
  advance: boolean;
}) {
  return createPortal(
    <div
      className="flex h-16 items-center gap-2 border-t border-[var(--border-default)] bg-[var(--bg-surface)] px-2 sm:px-4"
      onClick={(event) => event.stopPropagation()}
    >
      <span className="min-w-0 flex-1 truncate text-xs font-medium tabular-nums" title={summary}>
        {title} · {summary}
      </span>
      {editLabel && <Button variant="secondary" disabled={busy} onClick={onEdit} className="max-sm:min-h-10">{editLabel}</Button>}
      <Button
        variant="primary"
        className="shrink-0 whitespace-nowrap max-sm:min-h-10"
        disabled={disabled}
        onClick={onConfirm}
      >
        {advance ? '确认本题并下一待核' : '确认本题'}
      </Button>
    </div>,
    host,
  );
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
        data-slot="part-score-toggle"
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
                ? 'border-[var(--verdict-correct)]/35 bg-[var(--bg-subtle)] text-[var(--verdict-correct)]'
                : pMeta.tone === 'wrong'
                  ? 'border-[var(--verdict-wrong)]/35 bg-[var(--bg-subtle)] text-[var(--verdict-wrong)]'
                  : 'border-[var(--verdict-review-border)] bg-[var(--bg-subtle)] text-[var(--verdict-review)]';
            return (
              <span
                key={pr.partId ?? `${pr.partNo}-${idx}`}
                className={cn(
                  'inline-flex items-center gap-1 rounded-[3px] border px-1.5 py-0.5 font-mono-data text-[11.5px] font-medium leading-none tabular-nums',
                  toneClass,
                )}
              >
                <span>{pr.partNo}</span>
                {pr.maxScore === 0 ? masteryLabels[pr.verdict] : <>
                  <span>{formatScore(pr.score)}/{formatScore(pr.maxScore)}</span>
                  <span aria-hidden="true">{pMeta.symbol}</span>
                </>}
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
                      {pr.maxScore === 0 ? masteryLabels[pr.verdict] : pMeta.symbol + ' ' + pMeta.label}
                    </span>
                  </div>
                  {pr.maxScore > 0 && <span className="font-mono-data text-[12px] font-semibold tabular-nums text-[var(--ink-primary)]">
                    {formatScore(pr.score)} / {formatScore(pr.maxScore)} 分
                  </span>}
                </div>
                {pr.studentAnswerLatex && (
                  <div className="text-[12px] text-[var(--ink-secondary)]">
                    <span className="mr-1 text-[11px] text-[var(--ink-muted)]">作答：</span>
                    <MathText text={pr.studentAnswerLatex} />
                  </div>
                )}
                {pr.stepScores?.map((step, index) => (
                  <div key={step.stepId ?? index} className="flex items-baseline justify-between gap-2 tabular-nums">
                    <MathText text={step.step} />
                    <span className="shrink-0">{scoreLabel(step)}</span>
                  </div>
                ))}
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
