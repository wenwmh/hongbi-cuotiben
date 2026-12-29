import { replaceEqualDeep } from '@tanstack/react-query';
import type { PaperQuestion, QuestionPart } from '@hongbi/schema';
import { analyzePartDrafts, analyzeRubricDrafts, toPartDrafts, toRubricDrafts } from './questionFields';
import type { PartDraft, RubricDraft } from './questionFields';

// 文本控件的分隔符也可能是原值的一部分。仅在教师改动该控件后才解析文本。
export function parseListField(text: string, saved: string[], joiner: string, separator: RegExp) {
  if (text === saved.join(joiner)) return saved;
  return text.split(separator).map((value) => value.trim()).filter(Boolean);
}

export function rubricField(rows: RubricDraft[], saved: PaperQuestion['rubric'] = []) {
  const initial = toRubricDrafts(saved);
  const edited = replaceEqualDeep(initial, rows) !== initial;
  const analysis = analyzeRubricDrafts(rows);
  return {
    analysis,
    value: edited ? analysis.normalized : saved,
    error: edited ? analysis.firstError : null,
  };
}

export function partsField(rows: PartDraft[], base: PaperQuestion) {
  const saved = base.parts ?? [];
  const initial = toPartDrafts(saved);
  const analysis = analyzePartDrafts(rows);
  const edited = replaceEqualDeep(initial, rows) !== initial;
  if (!edited) return { analysis, value: saved, total: base.maxScore, error: null };

  // parts 整组提交。按 ID 找到原小问，只覆盖确实改动的控件，保留选项、图类型和未编辑的原文。
  const originals = new Map(initial.map((part, index) => [part.id, { part, source: saved[index] }]));
  const value = rows.map((row, index): QuestionPart => {
    const original = originals.get(row.id);
    const normalized = analysis.normalized[index];
    if (!original) return normalized;
    const { part, source } = original;
    const next = { ...source };
    if (row.partNo !== part.partNo) next.partNo = normalized.partNo;
    if (row.kind !== part.kind) next.kind = normalized.kind;
    if (row.maxScoreText !== part.maxScoreText) next.maxScore = normalized.maxScore;
    if (row.stemLatex !== part.stemLatex) next.stemLatex = normalized.stemLatex;
    if (row.answerLatex !== part.answerLatex) next.answerLatex = normalized.answerLatex;
    if (row.analysisLatex !== part.analysisLatex) next.analysisLatex = normalized.analysisLatex;
    if (row.optionLayout !== part.optionLayout) next.optionLayout = normalized.optionLayout;
    if (row.structuredOptions !== part.structuredOptions) next.structuredOptions = normalized.structuredOptions;
    if (row.rubric !== part.rubric) next.rubric = normalized.rubric;
    return next;
  });
  const scoreChanged = rows.length !== saved.length || rows.some((row) =>
    originals.get(row.id)?.part.maxScoreText !== row.maxScoreText,
  );
  return {
    analysis,
    value,
    total: scoreChanged ? analysis.totalScore : base.maxScore,
    error: analysis.firstError,
  };
}
