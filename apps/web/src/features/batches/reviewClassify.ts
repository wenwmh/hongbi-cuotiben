import { extractResultPositionWarning } from '@hongbi/schema';
import type { PaperQuestion, PartResult, QuestionResult } from '@hongbi/schema';
import { sanitizeGradingDisplayText } from '@/lib/format';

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
    studentAnswer.length > 0 && studentAnswer.length <= 36 && !studentAnswer.includes('\n');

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

  return { isChoice, isFill, isBoolean, isObjective: isChoice || isFill || isBoolean };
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
  if (extractResultPositionWarning(item)) return false;

  const studentAnswer = cleanAnswerText(item);
  if (!studentAnswer && item.verdict !== 'blank') return false;

  const combined = `${studentAnswer} ${item.comment}`;
  if (INK_DOUBT_SIGNAL_RE.test(combined) || AMBIGUOUS_CHOICE_RE.test(studentAnswer)) return false;
  if (!cls.isChoice && item.answerRegions?.some((r) => r.kind === 'annotated_figure')) return false;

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
  if (!isLong) return { leadText: full, fullText: full, collapsible: false };

  if (opts.needsReview && !opts.recheckPending) {
    const keyIdx = sentences.findIndex((s) => FOCUS_PRIORITY_RE.test(s));
    const lead = keyIdx >= 0 ? sentences[keyIdx] : sentences.slice(0, 2).join(' ');
    return { leadText: lead, fullText: full, collapsible: lead.length < full.length };
  }

  const lead = sentences.slice(0, 2).join(' ');
  return { leadText: lead, fullText: full, collapsible: lead.length < full.length };
}
