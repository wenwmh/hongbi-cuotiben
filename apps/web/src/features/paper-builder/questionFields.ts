import type { OptionLayout, PaperQuestion, QuestionPart, RubricItem } from '@hongbi/schema';
import { normalizeQuestionNo, sumPartsMaxScore } from '@hongbi/schema';

export function estimateTextareaRows(
  text: string,
  minRows: number,
  maxRows: number,
  colsPerLine = 64,
): number {
  if (!text) return minRows;
  const lines = text.split('\n');
  let totalRows = 0;
  for (const line of lines) {
    let cols = 0;
    for (const ch of line) {
      cols += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
    }
    totalRows += Math.max(1, Math.ceil(cols / colsPerLine));
  }
  return Math.min(maxRows, Math.max(minRows, totalRows));
}

export interface PaperSplitDraft {
  no: string;
  maxScore: string;
  stemLatex: string;
  answerLatex: string;
}

export interface RubricDraft {
  id: string;
  step: string;
  pointsText: string;
  rule: string;
}

export interface PartDraft {
  id: string;
  partNo: string;
  kind: QuestionPart['kind'];
  maxScoreText: string;
  stemLatex: string;
  answerLatex: string;
  analysisLatex: string;
  rubric: RubricItem[];
  structuredOptions: QuestionPart['structuredOptions'];
  optionLayout: OptionLayout;
  figureSvg: string | null;
  figureImageKey: string | null;
}

export const savePartAnswersNotice = '请先保存小问修改后再审定';

export function hasSolutionText(
  answerLatex: string | undefined,
  analysisLatex: string | undefined,
  parts?: readonly Pick<PartDraft, 'answerLatex' | 'analysisLatex'>[],
): boolean {
  return Boolean(
    answerLatex?.trim() ||
    analysisLatex?.trim() ||
    parts?.some((p) => p.answerLatex?.trim() || p.analysisLatex?.trim()),
  );
}

type PartAnswer = Pick<PartDraft, 'id' | 'partNo' | 'answerLatex' | 'analysisLatex' | 'rubric'>;

function samePartRubric(draft: readonly RubricItem[], saved: readonly RubricItem[]) {
  if (draft.length !== saved.length) return false;
  const byId = new Map(saved.map((item) => [item.id, item]));
  for (const item of draft) {
    const original = byId.get(item.id);
    if (!original || item.step.trim() !== original.step.trim() || item.points !== original.points) return false;
    if ((item.rule ?? '').trim() !== (original.rule ?? '').trim()) return false;
    byId.delete(item.id);
  }
  return true;
}

export function hasUnsavedPartAnswers(drafts: readonly PartAnswer[], saved: readonly PartAnswer[] | undefined) {
  const parts = saved ?? [];
  if (drafts.length !== parts.length) return true;
  const byId = new Map(parts.map((part) => [part.id, part]));
  for (const draft of drafts) {
    const part = byId.get(draft.id);
    if (!part || draft.partNo.trim() !== part.partNo.trim()) return true;
    if (draft.answerLatex.trim() !== (part.answerLatex ?? '').trim()) return true;
    if ((draft.analysisLatex ?? '').trim() !== (part.analysisLatex ?? '').trim()) return true;
    if (!samePartRubric(draft.rubric ?? [], part.rubric ?? [])) return true;
    byId.delete(draft.id);
  }
  return false;
}

export function toRubricDrafts(items: readonly RubricItem[] = []): RubricDraft[] {
  return items.map((item, idx) => ({
    id: item.id || `r-${idx + 1}`,
    step: item.step,
    pointsText: String(item.points),
    rule: item.rule ?? '',
  }));
}

export function toPartDrafts(parts: readonly QuestionPart[] | undefined): PartDraft[] {
  return (parts ?? []).map((p, idx) => ({
    id: p.id || `p-${idx + 1}`,
    partNo: p.partNo || `(${idx + 1})`,
    kind: p.kind ?? 'written',
    maxScoreText: String(p.maxScore),
    stemLatex: p.stemLatex,
    answerLatex: p.answerLatex ?? '',
    analysisLatex: p.analysisLatex ?? '',
    rubric: p.rubric ?? [],
    structuredOptions: p.structuredOptions ?? [],
    optionLayout: p.optionLayout ?? 'auto',
    figureSvg: p.figureSvg ?? null,
    figureImageKey: p.figureImageKey ?? null,
  }));
}

export function analyzePartDrafts(drafts: readonly PartDraft[]): {
  normalized: QuestionPart[];
  firstError: string | null;
  totalScore: number;
} {
  const normalized: QuestionPart[] = [];
  const seenNos = new Set<string>();
  let firstError: string | null = null;
  drafts.forEach((d, idx) => {
    const partNo = d.partNo.trim();
    const stem = d.stemLatex.trim();
    const score = Number(d.maxScoreText);
    if (!partNo) {
      firstError ??= `第 ${idx + 1} 个小问的编号不能为空`;
    } else {
      const norm = normalizeQuestionNo(partNo);
      if (seenNos.has(norm)) {
        firstError ??= `小问编号「${partNo}」重复`;
      }
      seenNos.add(norm);
    }
    if (!stem) {
      firstError ??= `小问 ${partNo || `(${idx + 1})`} 的题干不能为空`;
    }
    if (d.maxScoreText.trim() === '' || !Number.isFinite(score) || score < 0) {
      firstError ??= `小问 ${partNo || `(${idx + 1})`} 的分值必须为非负数字`;
    }
    normalized.push({
      id: /^[a-zA-Z0-9_-]{1,128}$/.test(d.id) ? d.id : `p-${idx + 1}`,
      partNo: partNo || `(${idx + 1})`,
      kind: d.kind,
      maxScore: Number.isFinite(score) && score >= 0 ? Math.round(score * 100) / 100 : 0,
      stemLatex: stem || '请补充小问题干',
      structuredOptions: d.structuredOptions ?? [],
      optionLayout: d.optionLayout ?? 'auto',
      answerLatex: d.answerLatex.trim(),
      analysisLatex: d.analysisLatex.trim(),
      rubric: d.rubric ?? [],
      figureSvg: d.figureSvg ?? null,
      figureImageKey: d.figureImageKey ?? null,
    });
  });
  return {
    normalized,
    firstError,
    totalScore: sumPartsMaxScore(normalized),
  };
}

export interface RubricAnalysis {
  normalized: RubricItem[];
  invalidRowIndices: Set<number>;
  firstError: string | null;
  sum: number;
  activeCount: number;
}

/** 预览、合计与提交共用同一规范化结果：空行不计入合计，严格区分空分值与显式 0 分，统一按项保留两位小数 */
export function analyzeRubricDrafts(drafts: readonly RubricDraft[]): RubricAnalysis {
  const usedIds = new Set<string>();
  const normalized: RubricItem[] = [];
  const invalidRowIndices = new Set<number>();
  let firstError: string | null = null;
  let activeCount = 0;

  drafts.forEach((row, idx) => {
    const step = row.step.trim();
    const rule = row.rule.trim();
    const rawPts = row.pointsText.trim();
    if (!step && !rule) return;
    activeCount += 1;
    if (!step) {
      invalidRowIndices.add(idx);
      firstError ??= `第 ${idx + 1} 条采分点的步骤描述不能为空`;
      return;
    }
    if (rawPts === '') {
      invalidRowIndices.add(idx);
      firstError ??= `采分点「${step}」的分值不能为空（不计分请明确填 0）`;
      return;
    }
    const pts = Number(rawPts);
    if (!Number.isFinite(pts) || pts < 0) {
      invalidRowIndices.add(idx);
      firstError ??= `采分点「${step}」的分值必须为非负数字`;
      return;
    }
    let rid = /^[a-zA-Z0-9_-]{1,128}$/.test(row.id) ? row.id : `r-${normalized.length + 1}`;
    let suffix = normalized.length + 1;
    while (usedIds.has(rid)) {
      rid = `r-${suffix++}`;
    }
    usedIds.add(rid);
    normalized.push({
      id: rid,
      step,
      points: Math.round(pts * 100) / 100,
      rule,
    });
  });

  const sum = Math.round(normalized.reduce((acc, item) => acc + item.points, 0) * 100) / 100;
  return { normalized, invalidRowIndices, firstError, sum, activeCount };
}

export function defaultPaperSplitDrafts(q: PaperQuestion): PaperSplitDraft[] {
  const base = q.no.replace(/[（(]\d+[)）]$/, '');
  const half1 = Math.floor((q.maxScore / 2) * 2) / 2 || 1;
  const half2 = Math.max(0.5, Number((q.maxScore - half1).toFixed(2)));
  // 尝试自动按 (2) 或 （2） 切分题干
  const splitMatch = q.stemLatex.search(/(?:\n|\s)(?:\(2\)|（2）|②)/);
  const stem1 = splitMatch > 0 ? q.stemLatex.slice(0, splitMatch).trim() : q.stemLatex.trim();
  const stem2 = splitMatch > 0 ? q.stemLatex.slice(splitMatch).trim() : '';
  return [
    { no: `${base}(1)`, maxScore: String(half1), stemLatex: stem1 || '第 (1) 问', answerLatex: q.answerLatex },
    { no: `${base}(2)`, maxScore: String(half2), stemLatex: stem2, answerLatex: '' },
  ];
}
