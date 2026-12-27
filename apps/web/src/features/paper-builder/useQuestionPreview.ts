import { useMemo } from 'react';
import { api } from '@/lib/api';
import { parseOptionLinePrefix } from '@/components/CompositeQuestionView';
import { sanitizeSvgClient } from '@/components/SvgFigure';

import { analyzeRubricDrafts } from './questionFields';
import type { QuestionForm } from './useQuestionForm';

export function useQuestionPreview(
  form: QuestionForm,
) {
  const {
    paperId, question, kind, maxScoreText, optionsText, figureSvg, rubricDrafts, partsAnalysis,
    hasParts, isGraphicChoiceMode,
  } = form;
  const previewOptions = useMemo(
    () =>
      optionsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
    [optionsText],
  );

  const previewStructuredOptions = useMemo(() => {
    if (kind !== 'choice' || isGraphicChoiceMode) return [];
    const origStructured = question.structuredOptions ?? [];
    const hasOptionFigure = origStructured.some(
      (o) => Boolean(o.figureSvg?.trim()) || Boolean(o.figureImageKey?.trim()),
    );
    if (!hasOptionFigure) {
      return undefined;
    }
    if (previewOptions.length === 0) {
      return origStructured;
    }
    const figByKey = new Map(
      origStructured.map((o) => [o.key.trim().toUpperCase(), o]),
    );
    return previewOptions.map((raw, idx) => {
      const parsed = parseOptionLinePrefix(raw, idx);
      const prev = figByKey.get(parsed.key);
      return {
        key: parsed.key,
        contentLatex: parsed.contentLatex,
        figureSvg: prev?.figureSvg ?? null,
        figureImageKey: prev?.figureImageKey ?? null,
      };
    });
  }, [kind, isGraphicChoiceMode, question.structuredOptions, previewOptions]);

  const editableOptionFigureRows = useMemo(() => {
    if (kind !== 'choice') return [];
    const byKey = new Map<
      string,
      { key: string; label: string; figureSvg: string | null; figureImageKey: string | null }
    >();
    const order: string[] = [];
    const upsert = (
      rawKey: string,
      patch: Partial<{ label: string; figureSvg: string | null; figureImageKey: string | null }>,
    ) => {
      const k = rawKey.trim().toUpperCase();
      if (!k) return;
      const existing = byKey.get(k);
      if (!existing) {
        order.push(k);
        byKey.set(k, {
          key: k,
          label: patch.label ?? '',
          figureSvg: patch.figureSvg ?? null,
          figureImageKey: patch.figureImageKey ?? null,
        });
      } else {
        byKey.set(k, {
          ...existing,
          ...(patch.label !== undefined ? { label: patch.label } : {}),
          ...(patch.figureSvg !== undefined ? { figureSvg: patch.figureSvg } : {}),
          ...(patch.figureImageKey !== undefined ? { figureImageKey: patch.figureImageKey } : {}),
        });
      }
    };
    for (const o of question.structuredOptions ?? []) {
      upsert(o.key, {
        label: o.contentLatex.trim(),
        figureSvg: o.figureSvg ?? null,
        figureImageKey: o.figureImageKey ?? null,
      });
    }
    previewOptions.forEach((raw, idx) => {
      const parsed = parseOptionLinePrefix(raw, idx);
      upsert(parsed.key, { label: parsed.contentLatex });
    });
    if (order.length === 0) {
      for (const k of ['A', 'B', 'C', 'D']) {
        upsert(k, {});
      }
    }
    return order.map((k) => {
      const item = byKey.get(k)!;
      return {
        ...item,
        imageUrl: item.figureImageKey
          ? api.paperQuestionOptionFigureUrl(paperId, question.id, item.key, item.figureImageKey)
          : null,
        hasSvg: Boolean(item.figureSvg?.trim() && sanitizeSvgClient(item.figureSvg)),
      };
    });
  }, [kind, question.structuredOptions, previewOptions, paperId, question.id]);

  const hasAnyEditableOptionFigure = editableOptionFigureRows.some(
    (row) => Boolean(row.imageUrl || row.hasSvg),
  );
  const hasStemFigure = Boolean(question.figureImageKey || figureSvg.trim());

  const parsedMaxScore = hasParts ? partsAnalysis.totalScore : Number(maxScoreText);
  const rubricAnalysis = useMemo(() => analyzeRubricDrafts(rubricDrafts), [rubricDrafts]);
  const rubricSum = rubricAnalysis.sum;
  const previewRubric = rubricAnalysis.normalized;
  const rubricSumMismatch =
    rubricAnalysis.normalized.length > 0 &&
    Number.isFinite(parsedMaxScore) &&
    Math.abs(rubricSum - parsedMaxScore) > 0.01;

  return {
    previewOptions, previewStructuredOptions, editableOptionFigureRows, hasAnyEditableOptionFigure,
    hasStemFigure, parsedMaxScore, rubricAnalysis, rubricSum, previewRubric, rubricSumMismatch,
  };
}
