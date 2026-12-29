import { rubricList, type PartResult, type StepScoreItem } from '@hongbi/schema';
import type { api } from '@/lib/api';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';

export const filters = ['全部', '读数分歧', '过程分存疑', '复合多小问', '涂改与辅助线', '缺页待补拍', '暂挂'] as const;
export type Filter = typeof filters[number];
export type GradePatch = Parameters<typeof api.patchResult>[1];
type CandidateKey = 'primary' | 'alternate' | 'alternate_2' | 'alternate_3';
export type Decision = { choice: 'primary' | 'recheck' } | { patch: GradePatch }
  | { candidateKey: CandidateKey } | { action: 'defer' | 'request-retake' | 'resume' };
export type Candidate = { label: string; score: number; decision: Decision };

// Optional fields keep pre-R1 submissions readable during a rolling upgrade.
interface ReviewCandidate {
  key: CandidateKey;
  label: string;
  reading: string;
  earnedScore: number;
  rationale: string;
  outcome: Exclude<ReviewResult['verdict'], 'review'>;
}
const categories = {
  reading_diff: '读数分歧',
  step_score: '过程分存疑',
  composite_part: '复合多小问',
  stroke_annotation: '涂改与辅助线',
  missing_page: '缺页待补拍',
} as const;
export type ReviewResult = EnrichedSubmissionResult & {
  recheckReason?: string | null;
  reviewState?: 'pending' | 'resolved' | 'deferred' | 'retake_requested';
  reviewReasonCode?: keyof typeof categories;
  reviewPrompt?: string;
  primaryReading?: string;
  recheckReading?: string;
  reviewCandidates?: ReviewCandidate[];
};

export function pauseState(item: ReviewResult) {
  if (item.reviewState === 'retake_requested') return '待补拍';
  if (item.reviewState === 'deferred') return '暂挂';
}

export function reason(item: ReviewResult) {
  return item.recheck?.issues?.find(Boolean) || item.recheckReason || item.comment;
}

export function category(item: ReviewResult): Filter {
  if (item.reviewState === 'retake_requested') return '缺页待补拍';
  if (item.reviewReasonCode && categories[item.reviewReasonCode]) return categories[item.reviewReasonCode];
  const detail = [reason(item), item.recheck?.comment].join(' ');
  if (/missing|retake|缺页|漏页|补拍|未收到/.test(detail)) return '缺页待补拍';
  if (/mark|diagram|涂改|辅助线/.test(detail) ||
    item.answerRegions?.some((region) => region.kind === 'annotated_figure')) return '涂改与辅助线';
  if (/composite|多小问/.test(detail) || item.partResults?.length) return '复合多小问';
  if (/reading|读数|识别|笔迹|读作|正负号/.test(detail)) return '读数分歧';
  if (/process|step|过程|步骤|采分点/.test(detail) || item.stepScores?.length) return '过程分存疑';
  return '读数分歧';
}

function verdict(score: number, maximum: number): PartResult['verdict'] {
  if (score === maximum) return 'correct';
  return score === 0 ? 'wrong' : 'partial';
}

export function validScore(value: unknown, max: number): value is number {
  return typeof value === 'number' && value >= 0 && value <= max && Number.isFinite(value)
    && Math.abs(value * 100 - Math.round(value * 100)) < 1e-7;
}

const round = (value: number) => Math.round(value * 100) / 100;

export function candidates(item: ReviewResult): Candidate[] {
  const options: Candidate[] = [];
  if (Array.isArray(item.reviewCandidates)) {
    for (const option of item.reviewCandidates) {
      if (!option || !['alternate', 'alternate_2', 'alternate_3'].includes(option.key)
        || !validScore(option.earnedScore, item.maxScore)) continue;
      const label = [option.label, option.reading || option.rationale].filter(Boolean).join(' · ');
      options.push({ label, score: option.earnedScore, decision: { candidateKey: option.key } });
    }
    return options.slice(0, 3);
  }
  const recheck = item.recheck;
  if (recheck?.status === 'pending' && recheck.verdict !== 'review' && validScore(recheck.score, item.maxScore)) {
    options.push({ label: '采纳独立复核', score: recheck.score, decision: { choice: 'recheck' } });
  }
  if (item.maxScore > 0 && !item.partResults?.length) {
    for (const score of [item.maxScore, 0]) {
      if (score === item.score || options.some((option) => option.score === score)) continue;
      options.push({ label: score ? '答案与过程正确，给满分' : '未达到采分要求', score, decision: { patch: { score } } });
    }
  }
  return options.slice(0, 3);
}

export function primary(item: ReviewResult): Decision | null {
  if (!item.maxScore || !validScore(item.score, item.maxScore)) return null;
  if (item.partResults?.some((part) => part.score == null || part.verdict === 'review')) return null;
  if (Array.isArray(item.reviewCandidates) && item.recheck?.status === 'pending') {
    const initial = item.reviewCandidates.find((option) => option?.key === 'primary');
    return initial && initial.earnedScore === item.score && initial.outcome === item.verdict
      ? { candidateKey: 'primary' } : null;
  }
  if (item.recheck?.status === 'pending' && item.verdict !== 'review') return { choice: 'primary' };
  return { patch: { score: item.score, status: 'ok', verdict: item.verdict === 'blank' ? 'blank' : undefined } };
}

export type Point = { partId?: string; stepId?: string; label: string; max: number; score: number | null };
export function points(item: ReviewResult): Point[] {
  const stepPoint = (step: StepScoreItem, part?: PartResult) =>
    ({ partId: part?.partId, stepId: step.stepId, label: part ? part.partNo + ' · ' + step.step : step.step, score: step.score, max: step.maxScore });
  if (item.partResults?.length) return item.partResults.flatMap((part) =>
    part.stepScores?.length ? part.stepScores.map((step) => stepPoint(step, part))
      : [{ partId: part.partId, label: part.partNo, max: part.maxScore, score: part.score }]);
  if (item.stepScores?.length) return item.stepScores.map((step) => stepPoint(step));
  const source = item.paperQuestion ?? item.draftQuestion;
  if (!source?.rubric?.length || !(item.maxScore > 0)) return [];
  // 调分会按原顺序回写整套规则，不能只过滤掉异常行。
  const rubric = rubricList.safeParse(source.rubric);
  if (!rubric.success || rubric.data.some(rule => !validScore(rule.points, item.maxScore))) return [];
  const total = rubric.data.reduce((sum, rule) => sum + rule.points, 0);
  if (round(total) !== item.maxScore) return [];
  return rubric.data.map(rule => ({ stepId: rule.id, label: rule.step, max: rule.points, score: null }));
}

export function adjustedPatch(item: ReviewResult, values: string[], halfSteps = true): GradePatch | null {
  if (!item.maxScore) return null;
  const basis = points(item);
  if (!basis.length || values.length !== basis.length) return null;
  const scores = values.map(Number);
  if (basis.some((point, index) => !values[index].trim() || !validScore(scores[index], point.max)
    || (halfSteps && !Number.isInteger(scores[index] * 2)))) return null;
  const score = round(scores.reduce((sum, n) => sum + n, 0));
  if (!validScore(score, item.maxScore)) return null;
  let offset = 0;
  const update = (step: StepScoreItem) => ({ ...step, score: scores[offset++] });
  if (item.partResults?.length) {
    const partResults = item.partResults.map((part) => {
      const stepScores = (part.stepScores ?? []).map(update);
      const earned = stepScores.length ? round(stepScores.reduce((sum, step) => sum + step.score, 0)) : scores[offset++];
      return { ...part, stepScores, score: earned, verdict: verdict(earned, part.maxScore),
        errorTag: earned === part.maxScore ? null : part.errorTag };
    });
    if (partResults.some((part) => part.score > part.maxScore)) return null;
    return { score, partResults };
  }
  const source = item.paperQuestion ?? item.draftQuestion;
  const steps = item.stepScores?.length ? item.stepScores : (source?.rubric ?? []).map((rule) =>
    ({ stepId: rule.id, step: rule.step, maxScore: rule.points, note: rule.rule, score: 0 }));
  return { score, stepScores: steps.map(update) };
}
