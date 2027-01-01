import { newRequestId } from '@/lib/requestId';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { StaleSessionError } from '@/lib/sessionChanges';
import type { useDeskContext } from './useDeskContext';
import type { useCreationDraft } from './useCreationDraft';
import type { useGradingOptions } from './useGradingOptions';

export function useQuickGrading(
  route: ReturnType<typeof useDeskContext>,
  form: ReturnType<typeof useCreationDraft>,
  options: ReturnType<typeof useGradingOptions>,
) {
  const { navigate, queryClient, push } = route;
  const {
    quickUploadAbortRef, setQuickUploadStage, setQuickFiles, setQuickOpen, setQuickAdvancedOpen,
    quickTitle, quickProviderId, quickInstructions, setQuickInstructions, quickPromptOverride,
    setQuickPromptOverride, setQuickHighResOverride, setQuickSolveOverride, setQuickRecheckOverride,
    setQuickFormError, quickUploadedFiles, quickCreatedBatchId, setQuickCreatedBatchId, quickRequestIds,
    quickCreatePayload, quickGradePendingRef, quickCreatedStrategyRef,
  } = form;
  const { gradeTemplatesQuery, quickPromptTemplateId, quickHighRes, quickSolveBeforeGrade, quickRecheckMode } = options;

  const quickGradeMutation = useMutation({
    mutationFn: async (quickFiles: File[]) => {
      const batchTitle = quickTitle.trim() || `整卷批改（${quickFiles.length}个文件）`;
      const assessment = form.quickAssessment.values;
      const desiredProviderId = quickProviderId || null;
      const trimmedInstructions = quickInstructions.trim();
      const omitQuickPromptTemplate = gradeTemplatesQuery.isError && quickPromptOverride === null;
      const desiredTemplateId = omitQuickPromptTemplate ? undefined : quickPromptTemplateId || null;
      quickUploadAbortRef.current?.abort();
      const controller = new AbortController();
      quickUploadAbortRef.current = controller;
      setQuickUploadStage({ phase: 'preparing', done: 0, total: quickFiles.length });
      const payloads = await prepareMultipartFiles(quickFiles, {
        signal: controller.signal,
        onProgress: (done, total) => setQuickUploadStage({ phase: 'preparing', done, total }),
      });
      if (controller.signal.aborted) throw new Error('上传已取消');

      let batchId = quickCreatedBatchId;
      if (batchId) {
        let existing: Awaited<ReturnType<typeof api.getBatch>> | null = null;
        try {
          existing = await api.getBatch(batchId);
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) {
            batchId = null;
            setQuickCreatedBatchId(null);
            quickRequestIds.current = { batch: newRequestId(), submission: newRequestId() };
            quickCreatePayload.current = null;
            quickCreatedStrategyRef.current = null;
          } else {
            throw err;
          }
        }
        if (existing) {
          const sub = existing.submissions.find((item) => item.requestId === quickRequestIds.current.submission);
          const prev = quickCreatedStrategyRef.current;
          const prevTemplateId =
            existing.promptTemplateId !== undefined ? existing.promptTemplateId : prev?.promptTemplateId;
          const prevHighRes =
            existing.highRes !== undefined ? Boolean(existing.highRes) : Boolean(prev?.highRes);
          const prevSolve =
            existing.solveBeforeGrade !== undefined
              ? Boolean(existing.solveBeforeGrade)
              : Boolean(prev?.solveBeforeGrade);
          const prevRecheck: 'off' | 'smart' =
            existing.recheckMode ?? prev?.recheckMode ?? 'smart';
          const prevInstructions =
            existing.instructions !== undefined ? existing.instructions : (prev?.instructions ?? '');
          const templateChanged =
            desiredTemplateId !== undefined && desiredTemplateId !== (prevTemplateId ?? null);
          const highResChanged = quickHighRes !== prevHighRes;
          const solveChanged = quickSolveBeforeGrade !== prevSolve;
          const recheckChanged = quickRecheckMode !== prevRecheck;
          const instructionsChanged = trimmedInstructions !== prevInstructions;
          const titleChanged = batchTitle !== existing.title;
          const providerChanged = desiredProviderId !== existing.providerId;
          const assessmentChanged = assessment.assessmentSource !==
            (existing.assessmentSource ?? quickCreatePayload.current?.assessmentSource) ||
            assessment.assessmentDate !== (existing.assessmentDate ?? quickCreatePayload.current?.assessmentDate);
          const settingsChanged =
            assessmentChanged ||
            titleChanged ||
            providerChanged ||
            templateChanged ||
            highResChanged ||
            solveChanged ||
            recheckChanged ||
            instructionsChanged;
          const uploadedFiles = quickUploadedFiles.current.get(
            sub?.sourceRevision ?? quickRequestIds.current.submission,
          );
          const filesChanged =
            !uploadedFiles ||
            uploadedFiles.length !== quickFiles.length ||
            quickFiles.some((file, index) => file !== uploadedFiles[index]);
          const labelChanged = Boolean(sub && sub.label !== batchTitle);
          if (sub && sub.status !== 'failed') {
            if (filesChanged || settingsChanged || labelChanged) {
              throw new Error('原答卷已进入批改，请另建任务以使用修改后的整卷');
            }
            return { batchId: existing.id, submissionId: sub.id };
          }
          if (sub && filesChanged && sub.pageCount > 0) {
            throw new Error('原答卷已生成批改数据，请另建任务以使用调整后的文件');
          }
          if (settingsChanged) {
            await api.updateBatch(existing.id, {
              ...(assessmentChanged ? assessment : {}),
              ...(titleChanged ? { title: batchTitle } : {}),
              ...(providerChanged ? { providerId: desiredProviderId } : {}),
              ...(desiredTemplateId !== undefined ? { promptTemplateId: desiredTemplateId } : {}),
              highRes: quickHighRes,
              ...(solveChanged ? { solveBeforeGrade: quickSolveBeforeGrade } : {}),
              ...(recheckChanged ? { recheckMode: quickRecheckMode } : {}),
              instructions: trimmedInstructions,
            });
            quickCreatedStrategyRef.current = {
              promptTemplateId: desiredTemplateId !== undefined ? desiredTemplateId : prevTemplateId,
              highRes: quickHighRes,
              solveBeforeGrade: quickSolveBeforeGrade,
              recheckMode: quickRecheckMode,
              instructions: trimmedInstructions,
            };
          }
          if (sub) {
            if (filesChanged || labelChanged) {
              const sourceRevision = filesChanged ? newRequestId() : undefined;
              if (sourceRevision) {
                const confirmedRevision = sub.sourceRevision ?? quickRequestIds.current.submission;
                quickUploadedFiles.current.clear();
                if (uploadedFiles) quickUploadedFiles.current.set(confirmedRevision, uploadedFiles);
                quickUploadedFiles.current.set(sourceRevision, quickFiles);
              }
              setQuickUploadStage({ phase: 'uploading', percent: 0 });
              await api.runSubmission(
                sub.id,
                {
                  ...(sourceRevision ? { files: payloads, sourceRevision } : {}),
                  ...(labelChanged ? { label: batchTitle } : {}),
                },
                sourceRevision
                  ? {
                      signal: controller.signal,
                      onProgress: (percent) => setQuickUploadStage({ phase: 'uploading', percent }),
                    }
                  : undefined,
              );
            } else {
              await api.runSubmission(sub.id);
            }
            return { batchId: existing.id, submissionId: sub.id };
          }
        }
      }

      if (!batchId) {
        const desiredHighRes = form.quickHighResOverride == null ? undefined : quickHighRes;
        const desiredSolve = form.quickSolveOverride == null ? undefined : quickSolveBeforeGrade;
        const desiredRecheck = form.quickRecheckOverride == null ? undefined : quickRecheckMode;
        quickCreatePayload.current ??= {
          requestId: quickRequestIds.current.batch,
          title: batchTitle,
          ...assessment,
          classId: null,
          paperId: null,
          providerId: desiredProviderId,
          ...(desiredTemplateId !== undefined ? { promptTemplateId: desiredTemplateId } : {}),
          ...(desiredHighRes !== undefined ? { highRes: desiredHighRes } : {}),
          ...(desiredSolve !== undefined ? { solveBeforeGrade: desiredSolve } : {}),
          ...(desiredRecheck !== undefined ? { recheckMode: desiredRecheck } : {}),
          referenceText: '',
          instructions: trimmedInstructions,
          referenceFiles: [],
        };
        let createdBatch: Awaited<ReturnType<typeof api.createBatch>>;
        try {
          createdBatch = await api.createBatch(quickCreatePayload.current, {
            signal: controller.signal,
          });
        } catch (err) {
          if (err instanceof ApiError && [400, 403, 404, 422].includes(err.status)) {
            quickCreatePayload.current = null;
          }
          throw err;
        }
        batchId = createdBatch.id;
        setQuickCreatedBatchId(batchId);
        if (
          quickCreatePayload.current.title !== batchTitle ||
          quickCreatePayload.current.assessmentSource !== assessment.assessmentSource ||
          quickCreatePayload.current.assessmentDate !== assessment.assessmentDate ||
          quickCreatePayload.current.providerId !== desiredProviderId ||
          quickCreatePayload.current.instructions !== trimmedInstructions ||
          quickCreatePayload.current.highRes !== desiredHighRes ||
          quickCreatePayload.current.solveBeforeGrade !== desiredSolve ||
          quickCreatePayload.current.recheckMode !== desiredRecheck ||
          quickCreatePayload.current.promptTemplateId !== desiredTemplateId
        ) {
          throw new Error('已找回此前创建的任务，请再次提交以应用当前设置');
        }
        // The batch now exists. Preserve its recorded source across upload retries and renames.
        form.quickAssessment.setChosen(assessment.assessmentSource);
        quickCreatedStrategyRef.current = {
          promptTemplateId:
            createdBatch.promptTemplateId !== undefined ? createdBatch.promptTemplateId : desiredTemplateId,
          highRes: createdBatch.highRes !== undefined ? Boolean(createdBatch.highRes) : quickHighRes,
          solveBeforeGrade:
            createdBatch.solveBeforeGrade !== undefined
              ? Boolean(createdBatch.solveBeforeGrade)
              : quickSolveBeforeGrade,
          recheckMode: createdBatch.recheckMode ?? quickRecheckMode,
          instructions:
            createdBatch.instructions !== undefined ? createdBatch.instructions : trimmedInstructions,
        };
      }

      quickUploadedFiles.current.set(quickRequestIds.current.submission, quickFiles);
      setQuickUploadStage({ phase: 'uploading', percent: 0 });
      const sub = await api.createSubmission(
        batchId,
        {
          requestId: quickRequestIds.current.submission,
          label: batchTitle,
          studentId: null,
          files: payloads,
        },
        {
          signal: controller.signal,
          onProgress: (percent) => setQuickUploadStage({ phase: 'uploading', percent }),
        },
      );
      if (sub.status === 'failed') {
        if (controller.signal.aborted) throw new ApiError(0, '上传已取消');
        await api.runSubmission(sub.id);
      }
      return { batchId, submissionId: sub.id };
    },
    onSuccess: ({ batchId, submissionId }) => {
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      setQuickOpen(false);
      setQuickFiles([]);
      setQuickInstructions('');
      setQuickAdvancedOpen(false);
      setQuickSolveOverride(null);
      setQuickRecheckOverride(null);
      setQuickHighResOverride(null);
      setQuickPromptOverride(null);
      setQuickCreatedBatchId(null);
      quickRequestIds.current = { batch: newRequestId(), submission: newRequestId() };
      quickCreatePayload.current = null;
      quickCreatedStrategyRef.current = null;
      quickUploadedFiles.current.clear();
      setQuickFormError(undefined);
      push('整卷已提交，AI 正在后台一次性整卷批改', 'success');
      navigate(`/batches/${batchId}/submissions/${submissionId}`);
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setQuickFormError((err as Error).message);
    },
    onSettled: () => {
      quickUploadAbortRef.current = null;
      setQuickUploadStage(null);
      quickGradePendingRef.current = false;
    },
  });

  return { quickGradeMutation };
}
