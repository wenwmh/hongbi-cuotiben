import { newRequestId } from '@/lib/requestId';
import { type CreateAssignmentInput } from '@/lib/assignmentsApi';
import { validateIncomingFiles } from '@/lib/files';
import { localDateTimeInputToIso } from '@/features/classes/AssignmentFormModal';
import { MAX_ASSIGNMENT_ATTACHMENTS } from './createMode';
import type { useDeskContext } from './useDeskContext';
import type { useCreationDraft } from './useCreationDraft';
import type { useGradingOptions } from './useGradingOptions';
import type { useCreateAssessment } from './useCreateAssessment';

export function useCreationActions(
  route: ReturnType<typeof useDeskContext>,
  form: ReturnType<typeof useCreationDraft>,
  options: ReturnType<typeof useGradingOptions>,
  create: ReturnType<typeof useCreateAssessment>,
) {
  const { classesQuery } = route;
  const {
    asgnFileInputRef, setCreateOpen, setCreateAdvancedOpen, createBatchPendingRef, setCreateTitleError,
    setCreateFormError, providerId, promptTemplateOverride, setPromptTemplateOverride,
    asgnPromptTemplateOverride, setAsgnPromptTemplateOverride, setHighResOverride,
    setSolveBeforeGradeOverride, setRecheckModeOverride, referenceText, instructions, asgnSubmitLock,
    asgnClassId, asgnDescription, asgnDueAtLocal, includeQuestions, asgnPaperId, asgnAttachments,
    setAsgnAttachments, asgnAllowResubmit, asgnShowAnswers, setAsgnClassError, setAsgnTitleError,
    setAsgnDueAtError, setAsgnAttachmentError, setAsgnFormError, setTaskCreate, setQuickFiles,
    setWaitingForOrder, setQuickOpen, setQuickAdvancedOpen, setQuickInstructions,
    setQuickPromptOverride, setQuickHighResOverride, setQuickSolveOverride, setQuickRecheckOverride,
    setQuickFormError, quickUploadedFiles, setQuickCreatedBatchId, quickRequestIds, quickCreatePayload,
    quickGradePendingRef, quickCreatedStrategyRef,
  } = form;
  const {
    gradeTemplatesQuery, selectedAsgnClass, asgnTitle, asgnPapers, assigningForAnotherTeacher,
    asgnPromptTemplateId, highRes, solveBeforeGrade, recheckMode,
  } = options;
  const { createAssignmentMutation, isCreateSubmitting } = create;

  const resetCreateOverrides = () => {
    setPromptTemplateOverride(null);
    setAsgnPromptTemplateOverride(undefined);
    setHighResOverride(null);
    setSolveBeforeGradeOverride(null);
    setRecheckModeOverride(null);
  };

  const closeCreateDialog = () => {
    if (createBatchPendingRef.current || asgnSubmitLock.lockedRef.current || isCreateSubmitting) return;
    setCreateOpen(false);
    setQuickFiles([]);
    setTaskCreate(false);
    setCreateAdvancedOpen(false);
    resetCreateOverrides();
    setCreateTitleError(undefined);
    setCreateFormError(undefined);
    setAsgnClassError(undefined);
    setAsgnTitleError(undefined);
    setAsgnDueAtError(undefined);
    setAsgnAttachmentError(undefined);
    setAsgnFormError(undefined);
  };

  const closeQuickDialog = () => {
    if (quickGradePendingRef.current) return;
    setWaitingForOrder(false);
    setTaskCreate(false);
    setQuickOpen(false);
    setQuickFiles([]);
    setQuickInstructions('');
    setQuickAdvancedOpen(false);
    setQuickSolveOverride(null);
    setQuickRecheckOverride(null);
    setQuickHighResOverride(null);
    setQuickPromptOverride(null);
    setQuickCreatedBatchId(null);
    setQuickFormError(undefined);
    quickRequestIds.current = { batch: newRequestId(), submission: newRequestId() };
    quickCreatePayload.current = null;
    quickCreatedStrategyRef.current = null;
    quickUploadedFiles.current.clear();
  };

  const handlePickAsgnAttachments = (rawList: FileList | null) => {
    if (!rawList || rawList.length === 0) return;
    const { valid, error } = validateIncomingFiles(Array.from(rawList), asgnAttachments, {
      maxFiles: MAX_ASSIGNMENT_ATTACHMENTS,
    });
    setAsgnAttachmentError(error);
    if (valid.length > 0) {
      setAsgnAttachments((prev) => [...prev, ...valid]);
    }
    if (asgnFileInputRef.current) asgnFileInputRef.current.value = '';
  };

  const assignmentReady = classesQuery.isSuccess && (!asgnPaperId || asgnPapers.some((paper) => paper.id === asgnPaperId));

  const handleSubmitAssignment = (e: React.FormEvent) => {
    e.preventDefault();
    if (asgnSubmitLock.lockedRef.current || !assignmentReady) return;

    if (!selectedAsgnClass) {
      setAsgnClassError('请选择要发布作业的目标班级');
      setAsgnFormError(undefined);
      window.setTimeout(() => document.getElementById('assignment-class')?.focus(), 0);
      return;
    }

    const trimmedTitle = asgnTitle.trim();
    if (!trimmedTitle) {
      setAsgnTitleError('请填写作业标题');
      setAsgnFormError(undefined);
      window.setTimeout(() => document.getElementById('assignment-title')?.focus(), 0);
      return;
    }

    const dueAtIso = localDateTimeInputToIso(asgnDueAtLocal);
    if (dueAtIso === 'invalid') {
      setAsgnDueAtError('截止时间格式无效，请重新选择');
      setAsgnFormError(undefined);
      window.setTimeout(() => document.getElementById('assignment-due-at')?.focus(), 0);
      return;
    }

    setAsgnClassError(undefined);
    setAsgnTitleError(undefined);
    setAsgnDueAtError(undefined);
    setAsgnAttachmentError(undefined);
    setAsgnFormError(undefined);

    const omitPromptTemplate = assigningForAnotherTeacher
      ? asgnPromptTemplateOverride == null
      : gradeTemplatesQuery.isError && promptTemplateOverride === null;
    const base: Omit<CreateAssignmentInput, 'attachments'> = {
      classId: asgnClassId,
      title: trimmedTitle,
      description: asgnDescription.trim(),
      dueAt: dueAtIso,
      allowResubmit: asgnAllowResubmit,
      showAnswers: asgnShowAnswers,
      paperId: asgnPaperId || null,
      ...(asgnPaperId ? { includePaperQuestions: includeQuestions } : {}),
      providerId: providerId || null,
      ...(omitPromptTemplate ? {} : { promptTemplateId: asgnPromptTemplateId || null }),
      ...(form.highResOverride == null ? {} : { highRes }),
      ...(form.solveBeforeGradeOverride == null ? {} : { solveBeforeGrade }),
      ...(form.recheckModeOverride == null ? {} : { recheckMode }),
      referenceText: referenceText.trim(),
      instructions: instructions.trim(),
    };
    asgnSubmitLock.trigger(() =>
      createAssignmentMutation.mutate({ base, files: asgnAttachments }),
    );
  };

  return {
    closeCreateDialog, closeQuickDialog, handlePickAsgnAttachments, assignmentReady,
    handleSubmitAssignment,
  };
}
