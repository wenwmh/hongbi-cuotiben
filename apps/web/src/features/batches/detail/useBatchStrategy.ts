import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { DEFAULT_GRADE_PROMPT_ID, buildPromptSelectOptions, filterTemplatesForOwner, resolveEffectiveDefaultPromptId } from '@/lib/prompts';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import type { useBatchDetail } from './useBatchDetail';

export function useBatchStrategy({ detail }: {
  detail: ReturnType<typeof useBatchDetail>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { batchId, meQuery, batch } = detail;
  // 批改策略（模板 / 高清 / 补充口径）轻量编辑弹窗（显式绑定打开时锁定的 strategyBatchId）
  const [strategyOpen, setStrategyOpen] = useState(false);
  const [strategyBatchId, setStrategyBatchId] = useState<string | null>(null);
  const strategyBatchIdRef = useRef<string | null>(null);
  const [strategyTemplateId, setStrategyTemplateId] = useState('');
  const [strategyHighRes, setStrategyHighRes] = useState(false);
  const [strategySolveBeforeGrade, setStrategySolveBeforeGrade] = useState(false);
  const [strategyRecheckMode, setStrategyRecheckMode] = useState<'off' | 'smart'>('smart');
  const [strategyInstructions, setStrategyInstructions] = useState('');
  const [strategyFormError, setStrategyFormError] = useState<string>();
  const strategyLock = useSubmitLock();

  useEffect(() => {
    strategyBatchIdRef.current = null;
    setStrategyOpen(false);
    setStrategyBatchId(null);
    setStrategyTemplateId('');
    setStrategyHighRes(false);
    setStrategySolveBeforeGrade(false);
    setStrategyRecheckMode('smart');
    setStrategyInstructions('');
    setStrategyFormError(undefined);
  }, [batchId]);

  const gradeTemplatesQuery = useQuery({
    queryKey: ['prompt-templates', 'grade'],
    queryFn: () => api.listPromptTemplates('grade'),
  });

  const gradeTemplates = gradeTemplatesQuery.data ?? [];
  const gradeTemplatesLoadState = gradeTemplatesQuery.isLoading
    ? 'loading'
    : gradeTemplatesQuery.isError
      ? 'error'
      : 'ready';
  const usableGradeTemplates = useMemo(
    () => filterTemplatesForOwner(gradeTemplates, batch?.ownerId),
    [gradeTemplates, batch?.ownerId],
  );
  const effectiveDefaultGradeId = useMemo(
    () =>
      resolveEffectiveDefaultPromptId(
        'grade',
        batch && meQuery.data && batch.ownerId === meQuery.data.id ? meQuery.data.prefs : undefined,
        usableGradeTemplates,
      ),
    [batch, meQuery.data, usableGradeTemplates],
  );
  const gradePromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        usableGradeTemplates,
        'grade',
        effectiveDefaultGradeId,
        undefined,
        batch?.promptTemplateId,
        gradeTemplatesLoadState,
      ),
    [usableGradeTemplates, effectiveDefaultGradeId, batch?.promptTemplateId, gradeTemplatesLoadState],
  );

  const updateStrategyMutation = useMutation({
    mutationFn: (payload: {
      targetBatchId: string;
      promptTemplateId: string | null;
      highRes: boolean;
      solveBeforeGrade?: boolean;
      recheckMode?: 'off' | 'smart';
      instructions: string;
    }) =>
      api.updateBatch(payload.targetBatchId, {
        promptTemplateId: payload.promptTemplateId,
        highRes: payload.highRes,
        ...(payload.solveBeforeGrade !== undefined
          ? { solveBeforeGrade: payload.solveBeforeGrade }
          : {}),
        ...(payload.recheckMode !== undefined ? { recheckMode: payload.recheckMode } : {}),
        instructions: payload.instructions,
      }),
    onSuccess: (_saved, vars) => {
      if (strategyBatchIdRef.current === vars.targetBatchId) {
        strategyBatchIdRef.current = null;
        setStrategyOpen(false);
        setStrategyBatchId(null);
        setStrategyFormError(undefined);
      }
      void queryClient.invalidateQueries({ queryKey: ['batch', vars.targetBatchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      push('批改策略已保存，重新批改或单题重批将立即采用新策略', 'success');
    },
    onError: (err) => setStrategyFormError((err as Error).message),
    onSettled: () => strategyLock.release(),
  });

  function openStrategy() {
    if (!batch) return;
    strategyBatchIdRef.current = batch.id;
    setStrategyBatchId(batch.id);
    setStrategyTemplateId(batch.promptTemplateId ?? DEFAULT_GRADE_PROMPT_ID);
    setStrategyHighRes(Boolean(batch.highRes));
    setStrategySolveBeforeGrade(Boolean(batch.solveBeforeGrade));
    setStrategyRecheckMode(batch.recheckMode === 'off' ? 'off' : 'smart');
    setStrategyInstructions(batch.instructions ?? '');
    setStrategyFormError(undefined);
    setStrategyOpen(true);
  }

  return {
    openStrategy, strategyOpen, setStrategyOpen, strategyBatchId, setStrategyBatchId, strategyBatchIdRef,
    strategyTemplateId, setStrategyTemplateId, strategyHighRes, setStrategyHighRes,
    strategySolveBeforeGrade, setStrategySolveBeforeGrade, strategyRecheckMode,
    setStrategyRecheckMode, strategyInstructions, setStrategyInstructions, strategyFormError,
    setStrategyFormError, strategyLock, gradeTemplatesQuery, gradePromptOptions,
    updateStrategyMutation,
  };
}
