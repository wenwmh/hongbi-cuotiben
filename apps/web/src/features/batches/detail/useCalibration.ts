import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type BatchQuestionStat } from '@/lib/api';
import { formatQuestionHeading } from '@/lib/format';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import type { useBatchDetail } from './useBatchDetail';

export function useCalibration({ detail }: {
  detail: ReturnType<typeof useBatchDetail>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { batchId, activeBatchIdRef } = detail;
  const [calibrateTarget, setCalibrateTarget] = useState<BatchQuestionStat | null>(null);
  const [calibrateExampleIds, setCalibrateExampleIds] = useState<string[]>([]);

  const [calibrateInstructions, setCalibrateInstructions] = useState('');
  const [calibrateIncludeOverridden, setCalibrateIncludeOverridden] = useState(false);
  const [calibrateFieldError, setCalibrateFieldError] = useState<string>();
  const [calibrateFormError, setCalibrateFormError] = useState<string>();
  const calibrateLock = useSubmitLock();

  useEffect(() => {
    setCalibrateTarget(null);
    setCalibrateExampleIds([]);
    setCalibrateInstructions('');
    setCalibrateIncludeOverridden(false);
    setCalibrateFieldError(undefined);
    setCalibrateFormError(undefined);
  }, [batchId]);

  const calibrateMutation = useMutation({
    mutationFn: (vars: {
      targetBatchId: string;
      questionNo: string;
      exampleResultIds: string[];
      instructions?: string;
      includeAlreadyOverridden: boolean;
    }) =>
      api.calibrateBatchQuestion(vars.targetBatchId, {
        questionNo: vars.questionNo,
        exampleResultIds: vars.exampleResultIds,
        ...(vars.instructions ? { instructions: vars.instructions } : {}),
        includeAlreadyOverridden: vars.includeAlreadyOverridden,
      }),
    onSuccess: (res, vars) => {
      if (activeBatchIdRef.current === vars.targetBatchId) {
        setCalibrateTarget(null);
        setCalibrateExampleIds([]);
        setCalibrateInstructions('');
        setCalibrateIncludeOverridden(false);
        setCalibrateFieldError(undefined);
        setCalibrateFormError(undefined);
      }
      void queryClient.invalidateQueries({ queryKey: ['batch', vars.targetBatchId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', vars.targetBatchId, 'stats'] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      if (res.queued === 0) {
        push(`${formatQuestionHeading(vars.questionNo)}其余答卷均已人工确认或正在重批中，无需重复校准`, 'info');
      } else {
        push(
          `已用 ${res.exampleCount} 条教师判例对全班其余 ${res.queued} 份${formatQuestionHeading(vars.questionNo)}发起尺度校准`,
          'success',
        );
      }
    },
    onError: (err) => setCalibrateFormError((err as Error).message),
    onSettled: () => calibrateLock.release(),
  });

  const openCalibrateModal = (row: BatchQuestionStat) => {
    const eligibleIds = (row.samples ?? [])
      .filter((s) => Boolean(s.resultId) && s.teacherOverridden && s.status === 'ok' && s.score !== null)
      .slice(0, 3)
      .map((s) => s.resultId!);
    setCalibrateTarget(row);
    setCalibrateExampleIds(eligibleIds);
    setCalibrateInstructions('');
    setCalibrateIncludeOverridden(false);
    setCalibrateFieldError(undefined);
    setCalibrateFormError(undefined);
  };

  return {
    calibrateTarget, setCalibrateTarget, calibrateExampleIds, setCalibrateExampleIds,
    calibrateInstructions, setCalibrateInstructions, calibrateIncludeOverridden,
    setCalibrateIncludeOverridden, calibrateFieldError, setCalibrateFieldError,
    calibrateFormError, setCalibrateFormError, calibrateLock, calibrateMutation,
    openCalibrateModal,
  };
}
