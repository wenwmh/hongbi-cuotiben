import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import type { BatchPatch } from '@hongbi/schema';
import { patchSearchParams } from '@/lib/urlState';
import { useAssessmentFields } from '../desk/AssessmentFields';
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
  const [params, setParams] = useSearchParams();
  const assessment = useAssessmentFields(batch?.title ?? '');
  const [classId, setClassId] = useState('');
  const classes = useQuery({
    queryKey: ['classes'], queryFn: api.listClasses, enabled: strategyOpen && detail.isUploadBatch,
  });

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

  useEffect(() => {
    if (!batch || params.get('settings') !== 'class') return;
    openStrategy();
    patchSearchParams(setParams, { settings: null });
  }, [params, batch, setParams]);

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
    mutationFn: ({ targetBatchId, ...patch }: BatchPatch & { targetBatchId: string }) =>
      api.updateBatch(targetBatchId, patch),
    onSuccess: (_saved, vars) => {
      if (strategyBatchIdRef.current === vars.targetBatchId) {
        strategyBatchIdRef.current = null;
        setStrategyOpen(false);
        setStrategyBatchId(null);
        setStrategyFormError(undefined);
      }
      void queryClient.invalidateQueries({ queryKey: ['batch', vars.targetBatchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push('批次设置已保存', 'success');
    },
    onError: (err) => setStrategyFormError((err as Error).message),
    onSettled: () => strategyLock.release(),
  });

  function openStrategy() {
    if (!batch) return;
    strategyBatchIdRef.current = batch.id;
    setStrategyBatchId(batch.id);
    assessment.reset(batch);
    setClassId(batch.classId ?? '');
    setStrategyTemplateId(batch.promptTemplateId ?? DEFAULT_GRADE_PROMPT_ID);
    setStrategyHighRes(Boolean(batch.highRes));
    setStrategySolveBeforeGrade(Boolean(batch.solveBeforeGrade));
    setStrategyRecheckMode(batch.recheckMode === 'off' ? 'off' : 'smart');
    setStrategyInstructions(batch.instructions ?? '');
    setStrategyFormError(undefined);
    setStrategyOpen(true);
  }

  return {
    assessment, classId, setClassId, classes,
    openStrategy, strategyOpen, setStrategyOpen, strategyBatchId, setStrategyBatchId, strategyBatchIdRef,
    strategyTemplateId, setStrategyTemplateId, strategyHighRes, setStrategyHighRes,
    strategySolveBeforeGrade, setStrategySolveBeforeGrade, strategyRecheckMode,
    setStrategyRecheckMode, strategyInstructions, setStrategyInstructions, strategyFormError,
    setStrategyFormError, strategyLock, gradeTemplatesQuery, gradePromptOptions,
    updateStrategyMutation,
  };
}
