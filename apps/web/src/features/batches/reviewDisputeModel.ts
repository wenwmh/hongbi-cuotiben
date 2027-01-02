import { useCallback, useMemo, useState } from 'react';
import type { PartResult, QuestionResult, ResultPatch, StepScoreItem } from '@hongbi/schema';
import { formatScore, getVerdictMeta } from '@/lib/format';
import { masteryLabels, partVerdict } from '../review/decision';

export type ReviewItem = QuestionResult & { recheckPartResults?: PartResult[] | null };
export type ReviewChoice = 'primary' | 'recheck';
export type ReviewPatch = ResultPatch & { partResults?: PartResult[] };

export type Difference = {
  label: string;
  name: string;
  primary: StepScoreItem | PartResult;
  suggestion: StepScoreItem | PartResult;
};

function normalizedName(value: string) {
  return value.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
}

function stepDifferences(steps: StepScoreItem[], suggestions: StepScoreItem[], prefix = '') {
  const unmatched = new Set(suggestions);
  const differences: Difference[] = [];
  steps.forEach((step, index) => {
    const match =
      suggestions.find((other) => unmatched.has(other) && step.stepId && step.stepId === other.stepId) ??
      suggestions.find(
        (other) =>
          unmatched.has(other) &&
          (!step.stepId || !other.stepId) &&
          normalizedName(step.step) === normalizedName(other.step),
      );
    if (!match) return;
    unmatched.delete(match);
    if (step.score !== match.score || step.maxScore !== match.maxScore) {
      differences.push({ label: `${prefix}第 ${index + 1} 步`, name: step.step, primary: step, suggestion: match });
    }
  });
  return { differences, unmatchedSteps: Array.from(unmatched, (step) => ({ prefix, step })) };
}

export function compareReview(item: ReviewItem) {
  const review = item.recheck;
  if (
    review?.status === 'adopted_primary' ||
    review?.status === 'adopted_recheck' ||
    (item.teacherOverridden && review?.status !== 'pending') ||
    (!review?.stepScores?.length && !item.recheckPartResults?.length)
  ) {
    return { differences: [], unmatchedSteps: [] };
  }
  const { differences, unmatchedSteps } = stepDifferences(item.stepScores ?? [], review?.stepScores ?? []);
  for (const part of item.partResults ?? []) {
    const other =
      item.recheckPartResults?.find((p) => part.partId && p.partId === part.partId) ??
      item.recheckPartResults?.find((p) => normalizedName(p.partNo) === normalizedName(part.partNo));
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
  if (
    item.status === 'needs_review' ||
    item.verdict === 'review' ||
    (item.score === null && item.maxScore > 0) ||
    item.reviewState === 'deferred' ||
    item.reviewState === 'retake_requested'
  ) {
    return true;
  }
  return item.status === 'ok' && (item.recheck?.status === 'pending' || compareReview(item).differences.length > 0);
}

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

export function scoreLabel(result: StepScoreItem | Pick<PartResult, 'verdict' | 'score' | 'maxScore'>) {
  if (result.maxScore === 0) return 'verdict' in result ? masteryLabels[result.verdict] : '无分值';
  if (result.score === null) return '待核';
  const verdict = 'verdict' in result ? `${getVerdictMeta(result.verdict).label} · ` : '';
  return `${verdict}${formatScore(result.score)} / ${formatScore(result.maxScore)} 分`;
}
