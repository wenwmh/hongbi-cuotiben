import { useEffect, useMemo } from 'react';
import type { PaperQuestion } from '@hongbi/schema';
import { api } from '@/lib/api';
import { analyzeQuestionsMerge, buildQuestionOutline, isOutOfNaturalOrder, type OutlineGroupNode } from '@/lib/questionOutline';
import {
  buildPromptSelectOptions, DEFAULT_EXTRACT_PROMPT_ID, filterTemplatesForOwner,
  resolveEffectiveDefaultPromptId,
} from '@/lib/prompts';
import type { usePaperSession } from './usePaperSession';

export function usePaperOutline(data: ReturnType<typeof usePaperSession>) {
  const {
    paperId, queryClient, selectedQid, setSelectedQid, collapsedGroups, multiSelectMode,
    setMultiSelectMode, selectedQids, setSelectedQids, selectionAnchorQid, setSelectionAnchorQid,
    lastAutoSortSigRef, meQuery, extractTemplatesQuery, paper, questions,
  } = data;

  const extractTemplates = extractTemplatesQuery.data ?? [];
  const extractTemplatesLoadState = extractTemplatesQuery.isLoading
    ? 'loading'
    : extractTemplatesQuery.isError
      ? 'error'
      : 'ready';
  const usableExtractTemplates = useMemo(
    () => filterTemplatesForOwner(extractTemplates, paper?.ownerId),
    [extractTemplates, paper?.ownerId],
  );
  const effectiveDefaultExtractId = useMemo(
    () =>
      resolveEffectiveDefaultPromptId(
        'extract_paper',
        paper && meQuery.data && paper.ownerId === meQuery.data.id ? meQuery.data.prefs : undefined,
        usableExtractTemplates,
      ),
    [paper, meQuery.data, usableExtractTemplates],
  );
  const extractPromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        usableExtractTemplates,
        'extract_paper',
        effectiveDefaultExtractId,
        undefined,
        paper?.promptTemplateId,
        extractTemplatesLoadState,
      ),
    [usableExtractTemplates, effectiveDefaultExtractId, paper?.promptTemplateId, extractTemplatesLoadState],
  );
  const currentPaperTemplateId = paper?.promptTemplateId ?? DEFAULT_EXTRACT_PROMPT_ID;

  useEffect(() => {
    if (!questions.length) return;
    if (selectedQid && questions.some((q) => q.id === selectedQid)) return;
    setSelectedQid(questions[0].id);
  }, [questions, selectedQid]);

  // 剔除已被删除/合并掉的多选 ID 与悬空锚点，并在仅剩 <=1 题时自动退出多选模式
  useEffect(() => {
    const validSet = new Set(questions.map((q) => q.id));
    if (selectedQids.length) {
      setSelectedQids((prev) => {
        const next = prev.filter((id) => validSet.has(id));
        return next.length === prev.length ? prev : next;
      });
    }
    if (selectionAnchorQid && !validSet.has(selectionAnchorQid)) {
      setSelectionAnchorQid(null);
    }
    if (multiSelectMode && questions.length <= 1) {
      setMultiSelectMode(false);
      setSelectedQids([]);
    }
  }, [questions, selectedQids.length, selectionAnchorQid, multiSelectMode]);

  const outline = useMemo(() => buildQuestionOutline(questions), [questions]);
  const partCount = questions.reduce((sum, q) => sum + (q.parts?.length || 1), 0);
  const selectedQidSet = useMemo(() => new Set(selectedQids), [selectedQids]);
  const pickedForBatch = useMemo(
    () => questions.filter((q) => selectedQidSet.has(q.id)),
    [questions, selectedQidSet],
  );
  const batchMergeAnalysis = useMemo(
    () => analyzeQuestionsMerge(pickedForBatch, questions),
    [pickedForBatch, questions],
  );
  const firstSuspectedGroup = useMemo(
    () =>
      outline.nodes.find(
        (n): n is OutlineGroupNode<PaperQuestion> => n.kind === 'group' && n.suspectedRepeatedScore,
      ) ?? null,
    [outline.nodes],
  );
  const allCompositeCollapsed = useMemo(() => {
    const groups = outline.nodes.filter(
      (n): n is OutlineGroupNode<PaperQuestion> => n.kind === 'group',
    );
    return groups.length > 0 && groups.every((g) => Boolean(collapsedGroups[g.key]));
  }, [outline.nodes, collapsedGroups]);

  // 静默自然题号顺序维护：当检测到历史题单存在自然序乱序时自动后台对齐，无需人工点击排序按钮
  useEffect(() => {
    if (!paperId || paper?.status !== 'done' || questions.length <= 1) return;
    const sig = questions.map((q) => `${q.id}:${q.no}`).join('|');
    if (lastAutoSortSigRef.current === sig) return;
    if (!isOutOfNaturalOrder(questions)) {
      lastAutoSortSigRef.current = sig;
      return;
    }
    lastAutoSortSigRef.current = sig;
    if (typeof api.sortPaperQuestions !== 'function') return;
    void Promise.resolve(api.sortPaperQuestions(paperId))
      .then((sorted) => {
        if (Array.isArray(sorted)) {
          void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
        }
      })
      .catch(() => {});
  }, [paperId, paper?.status, questions, queryClient]);

  return {
    extractPromptOptions, currentPaperTemplateId, outline, partCount, selectedQidSet, pickedForBatch,
    batchMergeAnalysis, firstSuspectedGroup, allCompositeCollapsed,
  };
}
