import { useMemo } from 'react';
import { scalePartScores } from '@hongbi/schema';

import { estimateTextareaRows, type PartDraft, analyzePartDrafts } from './questionFields';
import type { QuestionForm } from './useQuestionForm';
import type { useQuestionSave } from './useQuestionSave';

export function useQuestionFields(
  form: QuestionForm,
  questionSave: ReturnType<typeof useQuestionSave>,
) {
  const {
    maxScoreText, setMaxScoreText, stemLatex, answerLatex, partDrafts, setPartDrafts,
    setRubricDrafts, setRubricOpen, partsAnalysis,
  } = form;
  const { saveMutation } = questionSave;
  const addPartRow = () => {
    if (saveMutation.isPending) return;
    setPartDrafts((prev) => {
      if (prev.length >= 20) return prev;
      const usedIds = new Set(prev.map((p) => p.id));
      let seq = prev.length + 1;
      let pid = `p-${seq}`;
      while (usedIds.has(pid)) {
        seq += 1;
        pid = `p-${seq}`;
      }
      const nextPart: PartDraft = {
        id: pid,
        partNo: `(${prev.length + 1})`,
        kind: 'written',
        maxScoreText: '3',
        stemLatex: '',
        answerLatex: '',
        analysisLatex: '',
        rubric: [],
        structuredOptions: [],
        optionLayout: 'auto',
        figureSvg: null,
        figureImageKey: null,
      };
      const nextList = [...prev, nextPart];
      const nextSum = analyzePartDrafts(nextList).totalScore;
      setMaxScoreText(String(nextSum));
      return nextList;
    });
  };

  const scalePartsToParentTotal = () => {
    const target = Number(maxScoreText);
    if (!Number.isFinite(target) || target < 0 || partDrafts.length === 0) return;
    const scaled = scalePartScores(partsAnalysis.normalized, target);
    setPartDrafts((prev) =>
      prev.map((p) => ({
        ...p,
        maxScoreText: String(scaled[p.id] ?? p.maxScoreText),
      })),
    );
  };

  const stemRows = useMemo(() => estimateTextareaRows(stemLatex, 5, 8, 46), [stemLatex]);
  const answerRows = useMemo(() => estimateTextareaRows(answerLatex, 2, 6, 50), [answerLatex]);

  const addRubricRow = () => {
    if (saveMutation.isPending) return;
    setRubricOpen(true);
    setRubricDrafts((prev) => {
      if (prev.length >= 30) return prev;
      const used = new Set(prev.map((r) => r.id));
      let n = prev.length + 1;
      let candidate = `r-${n}`;
      while (used.has(candidate)) {
        n += 1;
        candidate = `r-${n}`;
      }
      return [...prev, { id: candidate, step: '', pointsText: '2', rule: '' }];
    });
  };

  return { addPartRow, scalePartsToParentTotal, stemRows, answerRows, addRubricRow };
}
