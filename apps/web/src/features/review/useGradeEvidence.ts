import { useMemo } from 'react';
import { extractResultPositionWarning } from '@hongbi/schema';
import { api } from '@/lib/api';
import {
  formatQuestionHeading,
  getErrorTagMeta,
  getResultStatusMeta,
  getVerdictMeta,
  sanitizeGradingDisplayText,
} from '@/lib/format';
import { resultPosition } from '../batches/resultPosition';
import {
  buildCompactJudgmentModel,
  classifyObjectiveQuestion,
  extractCompactTriageFocus,
  shouldDeferAnswerSlice,
} from '../batches/CompactReviewEvidence';
import type { GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';
import type { GradeWrites } from './useGradeWrites';

const EMPTY_STRINGS: string[] = [];

const STANDALONE_MATH_STEM_PROMPT_RE =
  /^(?:[\d（(一二三四五六七八九十]+[.)、）]\s*)?(?:计算|化简|先化简|解方程|解不等式|分解因式|求值|求证|证明|已知|如图|设|若|求下列|下列说法|下列)/;
const LATEX_MATH_EXPR_RE =
  /(?:\\(?:frac|dfrac|tfrac|sqrt|sum|int|lim|sin|cos|tan|log|ln)|\$[^$]+\$)/;
const GRADING_META_LEAK_RE =
  /(?:待复核|待确认|分值未知|未显示对应题号|暂填|留空|扣\s*\d|漏写|笔误|批改|评语)/;

function hasStandaloneMathStemStructure(stem: string): boolean {
  const trimmed = stem.trim();
  if (!trimmed || GRADING_META_LEAK_RE.test(trimmed)) return false;
  return STANDALONE_MATH_STEM_PROMPT_RE.test(trimmed) || LATEX_MATH_EXPR_RE.test(trimmed);
}

function normalizeForDedupe(text: string): string {
  return sanitizeGradingDisplayText(text)
    .replace(/\\[a-zA-Z]+/g, ' ')
    .replace(/[{}]/g, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s$，,。.;；:：!！?？、()（）[\]【】'"`~·\-—_]+/g, '');
}

/** 智能去重：识别原题与 AI 批改评语完全一致或高度重合时返回 true，避免同段长文重复贴两遍 */
export function isRedundantStemVsComment(stem: string, comment: string): boolean {
  const a = normalizeForDedupe(stem);
  const b = normalizeForDedupe(comment);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length < b.length * 0.55) return false;
  if (hasStandaloneMathStemStructure(stem)) return false;

  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length >= 12 && longer.includes(shorter) && shorter.length / longer.length >= 0.72) {
    return true;
  }
  if (shorter.length >= 20) {
    const bigramsA = new Set<string>();
    for (let i = 0; i < a.length - 1; i++) bigramsA.add(a.slice(i, i + 2));
    const bigramsB = new Set<string>();
    for (let i = 0; i < b.length - 1; i++) bigramsB.add(b.slice(i, i + 2));
    if (bigramsA.size === 0 || bigramsB.size === 0) return false;
    let intersection = 0;
    for (const bg of bigramsA) {
      if (bigramsB.has(bg)) intersection += 1;
    }
    const dice = (2 * intersection) / (bigramsA.size + bigramsB.size);
    if (dice >= 0.82) return true;
  }
  return false;
}

export function sameReading(a: string, b: string): boolean {
  const clean = (value: string) => value.trim().replace(/[。！？]+$/, '');
  return clean(a) === clean(b);
}

export function useGradeEvidence(card: GradeCardProps, draft: GradeDraft, writes: GradeWrites) {
  const {
    item, submissionDone, submissionPageCount = 0, deletingRegionIndex = null, onRequestRecropSlice,
    onRequestRecropReplaceAll, onDeleteRegion,
  } = card;
  const { commentInput, review, setInkOpen } = draft;
  const { busy } = writes;

  const distinctPages = useMemo(() => resultPosition(item, submissionPageCount).pages, [item, submissionPageCount]);
  const studentSteps = item.studentSteps ?? EMPTY_STRINGS;
  const vMeta = getVerdictMeta(item.verdict);
  const sMeta = getResultStatusMeta(item.status);
  const questionTitle = formatQuestionHeading(item.questionNo);
  const scoreMaxPending =
    item.maxScore === 0 && (item.score === null || item.status === 'needs_review');

  // 满分正确题隐藏错因编辑，与后端「verdict === 'correct' 强制清空 errorTag」保持严格一致
  const showErrorTagSelector = item.verdict !== 'correct';
  const activeErrorTag = item.errorTag && getErrorTagMeta(item.errorTag) ? item.errorTag : '';
  const refAnswerLatex =
    item.paperQuestion?.answerLatex?.trim() || item.draftQuestion?.answerLatex?.trim() || '';
  const refKeySteps = !item.paperQuestion ? (item.draftQuestion?.keySteps ?? EMPTY_STRINGS) : EMPTY_STRINGS;
  const hasRefSection = Boolean(refAnswerLatex) || refKeySteps.length > 0;
  const studentAnswer = item.studentAnswerLatex?.trim() || item.selectedOption?.trim() || '';
  const visibleAnswer = studentAnswer || studentSteps[0];
  const hasStudentSection = Boolean(visibleAnswer);
  const showTranscript = studentSteps.length > 1 ||
    (studentSteps.length === 1 && !sameReading(studentSteps[0], visibleAnswer));
  const objectiveCls = useMemo(() => classifyObjectiveQuestion(item), [item]);
  const isChoice = objectiveCls.isChoice;
  const isObjective = objectiveCls.isObjective;
  const needsReview = item.status === 'needs_review' || item.verdict === 'review' ||
    item.recheck?.status === 'pending' || review.differences.length > 0;
  const positionWarning = useMemo(() => extractResultPositionWarning(item), [item]);
  const hasInk = Boolean(item.answerSliceKey || item.answerRegions?.length);
  const deferInk = !needsReview && shouldDeferAnswerSlice(item, objectiveCls);
  const regionActionsDisabled = busy || !submissionDone || item.status === 'regrading';
  const recropDisabled = regionActionsDisabled || deletingRegionIndex !== null;
  const recrop = submissionPageCount > 0 && onRequestRecropSlice
    ? () => {
        if (recropDisabled) return;
        setInkOpen(true);
        onRequestRecropSlice(item);
      }
    : undefined;
  const recropReplaceAll = submissionPageCount > 0 && onRequestRecropReplaceAll
    ? () => {
        if (recropDisabled) return;
        setInkOpen(true);
        onRequestRecropReplaceAll(item);
      }
    : undefined;
  const handleCardDeleteRegion = onDeleteRegion
    ? (idx: number) => {
        setInkOpen(true);
        onDeleteRegion(item, idx);
      }
    : undefined;
  const rawRecognizedStem = !item.paperQuestion
    ? item.wrongExcerptLatex?.trim() || item.draftQuestion?.stemLatex?.trim() || ''
    : '';
  const sanitizedCommentDisplay = useMemo(
    () => sanitizeGradingDisplayText(commentInput),
    [commentInput],
  );
  const recognizedStemLatex = useMemo(() => {
    if (!rawRecognizedStem) return '';
    if (isRedundantStemVsComment(rawRecognizedStem, item.comment)) return '';
    return sanitizeGradingDisplayText(rawRecognizedStem);
  }, [rawRecognizedStem, item.comment]);
  const triageFocusSummary = useMemo(
    () => (needsReview ? extractCompactTriageFocus(item) : null),
    [item, needsReview],
  );
  const judgment = useMemo(
    () =>
      buildCompactJudgmentModel({
        needsReview,
        triageFocusSummary,
        sanitizedComment: sanitizedCommentDisplay,
        recheckPending: item.recheck?.status === 'pending',
        teacherOverridden: item.teacherOverridden,
      }),
    [needsReview, triageFocusSummary, sanitizedCommentDisplay, item.recheck?.status, item.teacherOverridden],
  );
  const hasStemBlock = Boolean(item.paperQuestion || recognizedStemLatex);
  const paperFigureImageUrl = item.paperQuestion?.figureImageKey
    ? item.paperQuestion.fromPool
      ? api.poolQuestionFigureUrl(item.paperQuestion.id, item.paperQuestion.figureImageKey)
      : api.paperQuestionFigureUrl(
          item.paperQuestion.paperId,
          item.paperQuestion.id,
          item.paperQuestion.figureImageKey,
        )
    : null;

  return {
    distinctPages, studentSteps, vMeta, sMeta, questionTitle, scoreMaxPending, showErrorTagSelector,
    activeErrorTag, refAnswerLatex, refKeySteps, hasRefSection, visibleAnswer, hasStudentSection,
    showTranscript, isChoice, isObjective, needsReview, positionWarning, hasInk, deferInk,
    regionActionsDisabled, recropDisabled, recrop, recropReplaceAll, handleCardDeleteRegion,
    sanitizedCommentDisplay, recognizedStemLatex, triageFocusSummary, judgment, hasStemBlock,
    paperFigureImageUrl,
  };
}

export type GradeEvidence = ReturnType<typeof useGradeEvidence>;
