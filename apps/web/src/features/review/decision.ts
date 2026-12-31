import { rubricList, type PartResult, type ReviewCandidate, type StepScoreItem } from '@hongbi/schema';
import { formatMathSummaryText } from '@/components/MathText';
import type { api } from '@/lib/api';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';

export const filters = ['全部', '读数分歧', '过程分存疑', '复合多小问', '涂改与辅助线', '缺页待补拍', '暂挂'] as const;
export type Filter = typeof filters[number];
export type GradePatch = Parameters<typeof api.patchResult>[1];
type CandidateKey = ReviewCandidate['key'];
export type Decision = { choice: 'primary' | 'recheck' } | { patch: GradePatch }
  | { candidateKey: CandidateKey } | { action: 'defer' | 'request-retake' | 'resume' };
export type Candidate = {
  label: string;
  title?: string;
  rationale?: string;
  reading?: string;
  chips?: CandidateChip[];
  score: number;
  outcome?: ReviewResult['verdict'];
  decision: Decision;
};

export interface CandidateChip {
  id: string;
  text: string;
  changed: boolean;
  tone: 'correct' | 'partial' | 'wrong';
}

export interface CandidateCardModel {
  badge: string;
  title: string;
  scoreText: string;
  tone: 'correct' | 'partial' | 'wrong' | 'neutral';
  reading?: string;
  rationale?: string;
  chips: CandidateChip[];
  recommended?: boolean;
}

const categories = {
  reading_diff: '读数分歧',
  step_score: '过程分存疑',
  composite_part: '复合多小问',
  stroke_annotation: '涂改与辅助线',
  missing_page: '缺页待补拍',
} as const;
export type ReviewResult = EnrichedSubmissionResult;

const explanations: Record<string, string> = {
  recheck_mode_off: '本批次未开启独立复核',
  budget_exceeded: '已达到单卷自动复核上限，本题尚未复核',
  timeout: '独立复核超时',
  rate_limited: '独立复核请求过多，请稍后重试',
  canceled: '独立复核中断',
  provider_unavailable: '复核模型暂不可用',
  validation_error: '复核结果未通过分数或格式校验',
  upstream_error: '复核服务暂时异常',
  single_regrade: '本题上次单题重批后未做独立复核',
  pages_unavailable: '原卷图像暂不可用，请核对上传的页面',
  incomplete_pages: '作答页不完整，请补拍',
  missing_page: '缺少作答页，请补拍',
  unlocated_missed: '未定位到本题作答，请对照原卷核实',
  standard_changed: '评分标准已更新，请重新批阅',
  not_evaluated: '本题尚未完成独立复核',
  teacher_overridden: '教师已手动判分',
  local_verified_choice: '选择题已按标准答案核验',
  local_verified_fill: '填空题已按标准答案核验',
  local_verified_blank: '已核验为空白作答',
  reading_mismatch: '两次批阅的作答读数未能相互印证',
  score_or_verdict_mismatch: '两次批阅的得分或判定不同',
  rubric_step_mismatch: '两次批阅的采分点明细不同',
  composite_part_mismatch: '两次批阅的小问明细不同',
  recheck_issues_flagged: '独立复核仍有疑点',
  failed: '独立复核失败',
  skipped: '尚未完成独立复核',
  not_requested: '未发起独立复核',
};

export function technicalReason(code?: string | null) {
  if (!code) return '';
  return Object.hasOwn(explanations, code) ? explanations[code] : '复核未能确认，请核对原卷';
}

export function pauseState(item: ReviewResult) {
  if (item.reviewState === 'retake_requested') return '待补拍';
  if (item.reviewState === 'deferred') return '暂挂';
}

export function reason(item: ReviewResult) {
  return [technicalReason(item.recheckReason), ...(item.recheck?.issues ?? [])].filter(Boolean).join('；');
}

export function category(item: ReviewResult): Filter {
  if (item.reviewState === 'retake_requested') return '缺页待补拍';
  if (item.reviewReasonCode && categories[item.reviewReasonCode]) return categories[item.reviewReasonCode];
  const detail = [reason(item), item.comment, item.recheck?.comment].join(' ');
  if (/missing|retake|缺页|漏页|补拍|未收到/.test(detail)) return '缺页待补拍';
  if (/mark|diagram|涂改|辅助线/.test(detail) ||
    item.answerRegions?.some((region) => region.kind === 'annotated_figure')) return '涂改与辅助线';
  if (/composite|多小问/.test(detail) || item.partResults?.length) return '复合多小问';
  if (/reading|读数|识别|笔迹|读作|正负号/.test(detail)) return '读数分歧';
  if (/process|step|过程|步骤|采分点/.test(detail) || item.stepScores?.length) return '过程分存疑';
  return '读数分歧';
}

export const masteryLabels = {
  correct: '✓ 正确', partial: '△ 半对', wrong: '✕ 错误', blank: '未作答', review: '待定',
};
export const masteryChoices = ['correct', 'partial', 'wrong'] as const;
export type Mastery = typeof masteryChoices[number] | 'blank';

export function masteryPart(part: PartResult, verdict: Mastery): PartResult {
  return { ...part, score: 0, verdict, errorTag: verdict === 'correct' ? null : part.errorTag };
}

export function partVerdict(score: number, maximum: number, prior: PartResult['verdict']): PartResult['verdict'] {
  if (maximum === 0) return prior;
  if (score === maximum) return 'correct';
  return score === 0 ? 'wrong' : 'partial';
}

export function validScore(value: unknown, max: number): value is number {
  return typeof value === 'number' && value >= 0 && value <= max && Number.isFinite(value)
    && Math.abs(value * 100 - Math.round(value * 100)) < 1e-7;
}

const round = (value: number) => Math.round(value * 100) / 100;

function chipTone(verdict?: string, score?: number | null, maxScore?: number): 'correct' | 'partial' | 'wrong' {
  if (verdict === 'correct' || (maxScore && maxScore > 0 && score === maxScore)) return 'correct';
  if (verdict === 'partial' || (score && score > 0)) return 'partial';
  return 'wrong';
}

export function buildCandidateChips(option: ReviewCandidate, baseline?: ReviewCandidate): CandidateChip[] {
  if (option.partScores?.length) {
    return option.partScores.map((p, idx) => {
      const base = baseline?.partScores?.[idx];
      const val = p.maxScore ? `${p.score ?? '—'}/${p.maxScore}` : masteryLabels[p.verdict];
      const changed = Boolean(base && (base.verdict !== p.verdict || base.score !== p.score));
      return {
        id: p.partId || p.partNo || String(idx),
        text: `${p.partNo} ${val}`,
        changed,
        tone: chipTone(p.verdict, p.score, p.maxScore),
      };
    });
  }
  if (option.stepScores?.length) {
    return option.stepScores.map((s, idx) => {
      const base = baseline?.stepScores?.[idx];
      const plain = formatMathSummaryText(s.step) || s.step;
      const shortStep = plain.length > 14 ? plain.slice(0, 14) + '…' : plain;
      const changed = Boolean(base && base.score !== s.score);
      return {
        id: s.stepId || String(idx),
        text: `${shortStep} ${s.score}/${s.maxScore}`,
        changed,
        tone: chipTone(undefined, s.score, s.maxScore),
      };
    });
  }
  return [];
}

export function hasDistinctCandidateReadings(list?: readonly ReviewCandidate[]): boolean {
  if (!list || list.length < 2) return false;
  const norm = (s?: string) => (s ?? '').replace(/\s+/g, '').trim();
  const nonEmpty = list.map((c) => norm(c.reading)).filter(Boolean);
  return new Set(nonEmpty).size > 1;
}

export function buildCandidateCardModel(
  option: ReviewCandidate,
  index: number,
  maxScore: number,
  all?: readonly ReviewCandidate[],
): CandidateCardModel {
  const mastery = maxScore === 0;
  const showReading = hasDistinctCandidateReadings(all) && Boolean(option.reading?.trim());
  const baseline = index > 0 ? all?.[0] : undefined;
  const cleanRationale = option.rationale?.trim();
  return {
    badge: `方案 ${'ABCD'[index] ?? index + 1}`,
    title: option.label || (index === 0 ? '采纳初审' : '备选判法'),
    scoreText: mastery ? masteryLabels[option.outcome] : `${option.earnedScore} / ${maxScore} 分`,
    tone: chipTone(option.outcome, option.earnedScore, maxScore),
    reading: showReading ? option.reading : undefined,
    rationale: cleanRationale && cleanRationale !== option.label ? cleanRationale : undefined,
    chips: buildCandidateChips(option, baseline),
    recommended: index === 0,
  };
}

export function candidateText(option: ReviewCandidate) {
  const steps = (option.stepScores ?? []).map((s) => s.step + ' ' + s.score + '/' + s.maxScore);
  const parts = (option.partScores ?? []).flatMap((p) => [
    p.partNo + ' ' + (p.maxScore ? p.score + '/' + p.maxScore : masteryLabels[p.verdict]), p.studentAnswerLatex, p.comment,
    ...(p.stepScores ?? []).map((s) => s.step + ' ' + s.score + '/' + s.maxScore),
  ]);
  return [option.label, option.reading, option.rationale, ...steps, ...parts].filter(Boolean).join(' · ');
}

export function candidates(item: ReviewResult): Candidate[] {
  const options: Candidate[] = [];
  if (Array.isArray(item.reviewCandidates) && item.reviewCandidates.length > 0) {
    const showReading = hasDistinctCandidateReadings(item.reviewCandidates);
    const base = item.reviewCandidates[0];
    for (const option of item.reviewCandidates.slice(1)) {
      if (!option || !['alternate', 'alternate_2', 'alternate_3'].includes(option.key)
        || !validScore(option.earnedScore, item.maxScore)) continue;
      options.push({
        label: candidateText(option),
        title: option.label,
        rationale: option.rationale?.trim() || undefined,
        reading: showReading ? option.reading : undefined,
        chips: buildCandidateChips(option, base),
        score: option.earnedScore,
        outcome: option.outcome,
        decision: { candidateKey: option.key },
      });
    }
    return options.slice(0, 3);
  }
  const recheck = item.recheck;
  if (recheck?.status === 'pending' && recheck.verdict !== 'review' && validScore(recheck.score, item.maxScore)) {
    options.push({
      label: '采纳独立复核',
      title: '采纳独立复核',
      rationale: recheck.comment?.trim() || undefined,
      score: recheck.score,
      outcome: recheck.verdict,
      decision: { choice: 'recheck' },
    });
  }
  if (!item.reviewCandidates?.length && item.maxScore > 0 && !item.partResults?.length) {
    for (const score of [item.maxScore, 0]) {
      if (score === item.score || options.some((option) => option.score === score)) continue;
      const title = score ? '答案与过程正确，给满分' : '未达到采分要求';
      options.push({ label: title, title, score, outcome: score ? 'correct' : 'wrong', decision: { patch: { score } } });
    }
  }
  return options.slice(0, 3);
}

export function primary(item: ReviewResult): Decision | null {
  const first = item.reviewCandidates?.[0];
  if (first && validScore(first.earnedScore, item.maxScore)) return { candidateKey: first.key };
  if (!validScore(item.score, item.maxScore)) return null;
  if (item.maxScore === 0 && item.verdict === 'review') return null;
  if (item.partResults?.some((part) => part.score == null || part.verdict === 'review')) return null;
  if (item.recheck?.status === 'pending' && item.verdict !== 'review') return { choice: 'primary' };
  return { patch: { score: item.score, status: 'ok', verdict: item.maxScore === 0 || item.verdict === 'blank' ? item.verdict : undefined } };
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
      const outcome = partVerdict(earned, part.maxScore, part.verdict);
      return { ...part, stepScores, score: earned, verdict: outcome, errorTag: outcome === 'correct' ? null : part.errorTag };
    });
    if (partResults.some((part) => part.score > part.maxScore || part.verdict === 'review')) return null;
    return { score, partResults };
  }
  const source = item.paperQuestion ?? item.draftQuestion;
  const steps = item.stepScores?.length ? item.stepScores : (source?.rubric ?? []).map((rule) =>
    ({ stepId: rule.id, step: rule.step, maxScore: rule.points, note: rule.rule, score: 0 }));
  return { score, stepScores: steps.map(update) };
}
