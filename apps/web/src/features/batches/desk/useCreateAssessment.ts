import { newRequestId } from '@/lib/requestId';
import { useMutation } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { assignmentsApi, type AssignmentDetailView, type CreateAssignmentInput } from '@/lib/assignmentsApi';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { StaleSessionError } from '@/lib/sessionChanges';
import { MAX_ASSIGNMENT_ATTACHMENTS } from './createMode';
import type { useDeskContext } from './useDeskContext';
import type { useCreationDraft } from './useCreationDraft';
import type { useGradingOptions } from './useGradingOptions';

export function useCreateAssessment(
  route: ReturnType<typeof useDeskContext>,
  form: ReturnType<typeof useCreationDraft>,
  options: ReturnType<typeof useGradingOptions>,
) {
  const { navigate, queryClient, push } = route;
  const {
    setCreateOpen, setCreateAdvancedOpen, createBatchPendingRef, createUploadAbortRef,
    setCreateUploadStage, createRequestId, setCreateFormError, title, setTitle, classId, setClassId,
    paperId, setPaperId, providerId, setProviderId, promptTemplateOverride, setPromptTemplateOverride,
    setAsgnPromptTemplateOverride, setHighResOverride, setSolveBeforeGradeOverride,
    setRecheckModeOverride, referenceText, setReferenceText, instructions, setInstructions, refFiles,
    setRefFiles, asgnSubmitLock, setAsgnTitle, setAsgnDescription, setAsgnDueAtLocal, setAsgnPaperId,
    setAsgnAttachments, setAsgnAllowResubmit, setAsgnShowAnswers, setAsgnFormError, setClassUpload,
    quickFiles,
  } = form;
  const { gradeTemplatesQuery, promptTemplateId, highRes, solveBeforeGrade, recheckMode } = options;

  const createBatchMutation = useMutation({
    mutationFn: async () => {
      const omitPromptTemplate = gradeTemplatesQuery.isError && promptTemplateOverride === null;
      let uploadedRefs: Awaited<ReturnType<typeof prepareMultipartFiles>> = [];
      let uploadOptions:
        | { signal: AbortSignal; onProgress: (percent: number) => void }
        | undefined;
      if (refFiles.length > 0) {
        createUploadAbortRef.current?.abort();
        const controller = new AbortController();
        createUploadAbortRef.current = controller;
        setCreateUploadStage({ phase: 'preparing', done: 0, total: refFiles.length });
        uploadedRefs = await prepareMultipartFiles(refFiles, {
          signal: controller.signal,
          onProgress: (done, total) => setCreateUploadStage({ phase: 'preparing', done, total }),
        });
        if (controller.signal.aborted) throw new Error('上传已取消');
        setCreateUploadStage({ phase: 'uploading', percent: 0 });
        uploadOptions = {
          signal: controller.signal,
          onProgress: (percent) => setCreateUploadStage({ phase: 'uploading', percent }),
        };
      }
      const batchPayload = {
        requestId: createRequestId.current,
        title: title.trim(),
        ...form.assessment.values,
        classId: classId || null,
        paperId: paperId || null,
        providerId: providerId || null,
        ...(omitPromptTemplate ? {} : { promptTemplateId: promptTemplateId || null }),
        ...(form.highResOverride == null ? {} : { highRes }),
        ...(form.solveBeforeGradeOverride == null ? {} : { solveBeforeGrade }),
        ...(form.recheckModeOverride == null ? {} : { recheckMode }),
        referenceText: referenceText.trim(),
        instructions: instructions.trim(),
        referenceFiles: uploadedRefs,
      };
      return uploadOptions ? api.createBatch(batchPayload, uploadOptions) : api.createBatch(batchPayload);
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      setCreateOpen(false);
      setTitle('');
      setClassId('');
      setPaperId('');
      setProviderId('');
      setPromptTemplateOverride(null);
      setAsgnPromptTemplateOverride(undefined);
      setHighResOverride(null);
      setSolveBeforeGradeOverride(null);
      setRecheckModeOverride(null);
      setReferenceText('');
      setInstructions('');
      setRefFiles([]);
      setCreateAdvancedOpen(false);
      createRequestId.current = newRequestId();
      push(`已创建阅卷任务「${created.title}」`, 'success');
      if (quickFiles.length > 0) {
        setClassUpload({ batchId: created.id, classId: created.classId ?? classId });
      } else {
        navigate(`/batches/${created.id}`);
      }
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setCreateFormError((err as Error).message);
    },
    onSettled: () => {
      createUploadAbortRef.current = null;
      setCreateUploadStage(null);
      createBatchPendingRef.current = false;
    },
  });

  const createAssignmentMutation = useMutation({
    mutationFn: async (payload: {
      base: Omit<CreateAssignmentInput, 'attachments'>;
      files: File[];
    }): Promise<AssignmentDetailView> => {
      if (payload.files.length > 0) {
        createUploadAbortRef.current?.abort();
        const controller = new AbortController();
        createUploadAbortRef.current = controller;
        setCreateUploadStage({ phase: 'preparing', done: 0, total: payload.files.length });
        const attachments = await prepareMultipartFiles(payload.files, {
          maxFiles: MAX_ASSIGNMENT_ATTACHMENTS,
          signal: controller.signal,
          onProgress: (done, total) => setCreateUploadStage({ phase: 'preparing', done, total }),
        });
        if (controller.signal.aborted) throw new Error('上传已取消');
        setCreateUploadStage({ phase: 'uploading', percent: 0 });
        return assignmentsApi.createAssignment(
          {
            ...payload.base,
            attachments,
          },
          {
            signal: controller.signal,
            onProgress: (percent) => setCreateUploadStage({ phase: 'uploading', percent }),
          },
        );
      }
      return assignmentsApi.createAssignment({
        ...payload.base,
        attachments: [],
      });
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      queryClient.setQueryData(['assignment', created.id], created);
      setCreateOpen(false);
      setAsgnTitle('');
      setAsgnDescription('');
      setAsgnDueAtLocal('');
      setAsgnPaperId('');
      setAsgnAttachments([]);
      setAsgnAllowResubmit(true);
      setAsgnShowAnswers(false);
      setProviderId('');
      setPromptTemplateOverride(null);
      setHighResOverride(null);
      setSolveBeforeGradeOverride(null);
      setRecheckModeOverride(null);
      setReferenceText('');
      setInstructions('');
      setCreateAdvancedOpen(false);
      push(`已发布班级作业「${created.title}」`, 'success');
      navigate(`/batches/${created.batchId}`);
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setAsgnFormError((err as Error).message);
    },
    onSettled: () => {
      createUploadAbortRef.current = null;
      setCreateUploadStage(null);
      asgnSubmitLock.release();
    },
  });

  const isCreateSubmitting =
    createBatchMutation.isPending ||
    createAssignmentMutation.isPending ||
    asgnSubmitLock.locked;

  return { createBatchMutation, createAssignmentMutation, isCreateSubmitting };
}
