import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { PaperQuestion } from '@hongbi/schema';
import { api } from '@/lib/api';
import { analyzeQuestionsMerge } from '@/lib/questionOutline';
import { useSubmitLock } from '@/lib/useSubmitLock';

/** 智能合并 2..N 道连续题目弹窗（父组一键合题、多选批量合题、相邻合下题三合一复用） */
export function usePaperMerge({
  open,
  onOpenChange,
  paperId,
  targetQuestions,
  allQuestions,
  onMerged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  paperId: string;
  targetQuestions: readonly PaperQuestion[];
  allQuestions: readonly PaperQuestion[];
  onMerged: (merged: PaperQuestion, mergedIds: string[]) => void;
}) {
  const analysis = useMemo(
    () => analyzeQuestionsMerge(targetQuestions, allQuestions),
    [targetQuestions, allQuestions],
  );
  const mergeLock = useSubmitLock();
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  const sharedRadioRef = useRef<HTMLButtonElement>(null);
  const sumRadioRef = useRef<HTMLButtonElement>(null);
  const [mergeNo, setMergeNo] = useState(() => analysis.inferredTargetNo);
  const [mergeMaxScoreText, setMergeMaxScoreText] = useState(() => String(analysis.recommendedMaxScore));
  const [dedupSharedStem, setDedupSharedStem] = useState(true);
  const [mergeNoError, setMergeNoError] = useState<string>();
  const [mergeScoreError, setMergeScoreError] = useState<string>();
  const [mergeFormError, setMergeFormError] = useState<string>();

  const targetSig = analysis.picked.map((q) => `${q.id}:${q.no}:${q.maxScore}`).join('|');
  useEffect(() => {
    if (!open) return;
    setMergeNo(analysis.inferredTargetNo);
    setMergeMaxScoreText(String(analysis.recommendedMaxScore));
    setDedupSharedStem(true);
    setMergeNoError(undefined);
    setMergeScoreError(undefined);
    setMergeFormError(undefined);
  }, [open, targetSig, analysis.inferredTargetNo, analysis.recommendedMaxScore]);

  const mergeMutation = useMutation({
    mutationFn: (vars: { no: string; maxScore: number; dedupSharedStem: boolean }) =>
      api.mergePaperQuestions(paperId, {
        questionIds: analysis.picked.map((q) => q.id),
        no: vars.no,
        maxScore: vars.maxScore,
        dedupSharedStem: vars.dedupSharedStem,
      }),
    onSuccess: (merged) => {
      onMerged(
        merged,
        analysis.picked.map((q) => q.id),
      );
      onOpenChange(false);
    },
    onError: (err) => setMergeFormError((err as Error).message),
    onSettled: () => mergeLock.release(),
  });

  const busy = mergeMutation.isPending || mergeLock.locked;
  const parsedScore = Number(mergeMaxScoreText);
  const isSharedSelected =
    analysis.uniformScore !== null &&
    Number.isFinite(parsedScore) &&
    Math.abs(parsedScore - analysis.uniformScore) < 1e-6;
  const isSumSelected =
    analysis.uniformScore !== null &&
    Number.isFinite(parsedScore) &&
    Math.abs(parsedScore - analysis.sumScore) < 1e-6;
  const previewStem = dedupSharedStem ? analysis.dedupPreviewStem : analysis.rawConcatStem;

  const handleRadioKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (analysis.uniformScore === null) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (isSharedSelected) {
        setMergeMaxScoreText(String(analysis.sumScore));
        setMergeScoreError(undefined);
        sumRadioRef.current?.focus();
      } else {
        setMergeMaxScoreText(String(analysis.uniformScore));
        setMergeScoreError(undefined);
        sharedRadioRef.current?.focus();
      }
    }
  };

  return {
    open, onOpenChange, analysis, mergeLock, confirmButtonRef, sharedRadioRef, sumRadioRef,
    mergeNo, setMergeNo, mergeMaxScoreText, setMergeMaxScoreText, dedupSharedStem,
    setDedupSharedStem, mergeNoError, setMergeNoError, mergeScoreError, setMergeScoreError,
    mergeFormError, setMergeFormError, mergeMutation, busy, isSharedSelected, isSumSelected,
    previewStem, handleRadioKeyDown,
  };
}
