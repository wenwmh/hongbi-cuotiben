import type { ReviewCandidate } from '@hongbi/schema';
import { formatMathSummaryText } from '@/components/MathText';
import { masteryLabels } from './decision';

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

function chipTone(verdict?: string, score?: number | null, maxScore?: number): 'correct' | 'partial' | 'wrong' {
  if (verdict === 'correct' || (maxScore && maxScore > 0 && score === maxScore)) return 'correct';
  if (verdict === 'partial' || (score && score > 0)) return 'partial';
  return 'wrong';
}

function findVaryingPartIndices(all?: readonly ReviewCandidate[]): number[] | null {
  if (!all || all.length < 2) return null;
  const firstParts = all[0]?.partScores;
  if (!firstParts || firstParts.length < 2) return null;
  if (!all.every((c) => c.partScores?.length === firstParts.length)) return null;
  const varying: number[] = [];
  for (let i = 0; i < firstParts.length; i++) {
    const base = firstParts[i];
    if (all.some((c) => {
      const p = c.partScores?.[i];
      return p?.verdict !== base.verdict || p?.score !== base.score;
    })) {
      varying.push(i);
    }
  }
  return varying;
}

const BOILERPLATE_RATIONALE_RE =
  /其余已定小问保持原判[。.]?$|^(核心推导依据未满足采分要求，不给分|推导与结论均满足采分要求，按满分给分|认可现有推导过程与正确结论，按满分给分|关键思路或主要结论部分成立，按折中给部分分|核心思路或最终结论成立，中间推导存在跳步或瑕疵，按半对计|核心推导依据与最终结论均成立，判为正确|关键推导依据不成立，判为错误)[。.]?$/;

const PROSE_COMMENTARY_READING_RE =
  /(?:最后结果为|最终保留结果为|最后一行为|意在使用|但相似|却写|有误|未写明|难以可靠辨认|经涂改)/;

export function isCompactFormulaReading(reading?: string): boolean {
  const t = (reading ?? '').trim();
  if (!t || t.length > 48) return false;
  if (/[\n\r。；;∵∴]|\\therefore|\\because/.test(t)) return false;
  return !PROSE_COMMENTARY_READING_RE.test(t);
}

export function isBoilerplateRationale(rationale?: string, title?: string): boolean {
  const clean = rationale?.trim();
  if (!clean) return true;
  if (title && clean === title.trim()) return true;
  return BOILERPLATE_RATIONALE_RE.test(clean);
}

export function buildCandidateChips(
  option: ReviewCandidate,
  baseline?: ReviewCandidate,
  all?: readonly ReviewCandidate[],
  hasVisibleRationale = false,
): CandidateChip[] {
  if (option.partScores?.length) {
    const varying = findVaryingPartIndices(all);
    if (varying && varying.length <= 1) return [];
    const indices = varying && varying.length > 0
      ? varying
      : option.partScores.map((_, i) => i);
    return indices.map((idx) => {
      const p = option.partScores![idx];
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
    if (hasVisibleRationale) return [];
    const allFull = option.stepScores.every((s) => s.score === s.maxScore);
    const allZero = option.stepScores.every((s) => s.score === 0);
    if (allFull || allZero) return [];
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
  const compact = list.map((c) => (c.reading ?? '').trim()).filter(isCompactFormulaReading);
  if (compact.length < 2) return false;
  const norm = (s: string) => s.replace(/\s+/g, '');
  return new Set(compact.map(norm)).size > 1;
}

export function buildCandidateCardModel(
  option: ReviewCandidate,
  index: number,
  maxScore: number,
  all?: readonly ReviewCandidate[],
): CandidateCardModel {
  const mastery = maxScore === 0;
  const showReading = hasDistinctCandidateReadings(all) && isCompactFormulaReading(option.reading);
  const baseline = index > 0 ? all?.[0] : undefined;
  const title = option.label || (index === 0 ? '采纳初审' : '备选判法');
  const cleanRationale = option.rationale?.trim();
  const rationale = !isBoilerplateRationale(cleanRationale, title) ? cleanRationale : undefined;
  const varying = findVaryingPartIndices(all);
  const singlePart = varying?.length === 1 ? option.partScores?.[varying[0]] : undefined;
  const scoreText = mastery
    ? singlePart
      ? `${singlePart.partNo} ${masteryLabels[singlePart.verdict]}`
      : masteryLabels[option.outcome]
    : `${option.earnedScore} / ${maxScore} 分`;
  const tone = mastery && singlePart
    ? chipTone(singlePart.verdict, singlePart.score, singlePart.maxScore)
    : chipTone(option.outcome, option.earnedScore, maxScore);
  return {
    badge: `方案 ${'ABCD'[index] ?? index + 1}`,
    title,
    scoreText,
    tone,
    reading: showReading ? option.reading : undefined,
    rationale,
    chips: buildCandidateChips(option, baseline, all, Boolean(rationale)),
    recommended: index === 0,
  };
}
