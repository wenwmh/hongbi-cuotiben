import { useAssessmentFields } from './AssessmentFields';
import { newRequestId } from '@/lib/requestId';
import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import type { UploadProgressStage } from '@/components/UploadProgressBanner';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { type CreateMode } from './createMode';

export function useCreationDraft() {
  const refFileInputRef = useRef<HTMLInputElement>(null);
  const asgnFileInputRef = useRef<HTMLInputElement>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [createMode, setCreateMode] = useState<CreateMode>('upload');
  const [createAdvancedOpen, setCreateAdvancedOpen] = useState(false);

  // 方式 A：教师传卷表单状态
  const createBatchPendingRef = useRef(false);
  const quickUploadAbortRef = useRef<AbortController | null>(null);
  const createUploadAbortRef = useRef<AbortController | null>(null);
  const [quickUploadStage, setQuickUploadStage] = useState<UploadProgressStage | null>(null);
  const [createUploadStage, setCreateUploadStage] = useState<UploadProgressStage | null>(null);

  useEffect(() => () => {
    quickUploadAbortRef.current?.abort();
    quickUploadAbortRef.current = null;
    createUploadAbortRef.current?.abort();
    createUploadAbortRef.current = null;
  }, []);
  const createRequestId = useRef(newRequestId());
  const [createTitleError, setCreateTitleError] = useState<string>();
  const [createFormError, setCreateFormError] = useState<string>();
  const [title, setTitle] = useState('');
  const [classId, setClassId] = useState('');
  const [paperId, setPaperId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [promptTemplateOverride, setPromptTemplateOverride] = useState<string | null>(null);
  const [asgnPromptTemplateOverride, setAsgnPromptTemplateOverride] = useState<string | undefined>(undefined);
  const [highResOverride, setHighResOverride] = useState<boolean | null>(null);
  const [solveBeforeGradeOverride, setSolveBeforeGradeOverride] = useState<boolean | null>(null);
  const [recheckModeOverride, setRecheckModeOverride] = useState<'off' | 'smart' | null>(null);
  const [referenceText, setReferenceText] = useState('');
  const [instructions, setInstructions] = useState('');
  const [refFiles, setRefFiles] = useState<File[]>([]);

  // 方式 B：班级在线作业表单状态
  const asgnSubmitLock = useSubmitLock();
  const [asgnClassId, setAsgnClassId] = useState('');
  const [asgnTitleDraft, setAsgnTitle] = useState<string | null>('');
  const [asgnDescription, setAsgnDescription] = useState('');
  const [asgnDueAtLocal, setAsgnDueAtLocal] = useState('');
  const [includeQuestions, setIncludeQuestions] = useState(true);
  const [asgnPaperId, setAsgnPaperId] = useState('');
  const [asgnAttachments, setAsgnAttachments] = useState<File[]>([]);
  const [asgnAllowResubmit, setAsgnAllowResubmit] = useState(true);
  const [asgnShowAnswers, setAsgnShowAnswers] = useState(false);
  const [asgnClassError, setAsgnClassError] = useState<string>();
  const [asgnTitleError, setAsgnTitleError] = useState<string>();
  const [asgnDueAtError, setAsgnDueAtError] = useState<string>();
  const [asgnAttachmentError, setAsgnAttachmentError] = useState<string>();
  const [asgnFormError, setAsgnFormError] = useState<string>();

  // 1 步快速整卷直批状态
  const [taskCreate, setTaskCreate] = useState(false);
  const [classUpload, setClassUpload] = useState<{ batchId: string; classId: string } | null>(null);
  const [quickFiles, setQuickFiles] = useState<File[]>([]);
  const [waitingForOrder, setWaitingForOrder] = useState(false);
  const [orderFailed, setOrderFailed] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickAdvancedOpen, setQuickAdvancedOpen] = useState(false);
  const [quickTitle, setQuickTitle] = useState('');
  const assessment = useAssessmentFields(title);
  const quickAssessment = useAssessmentFields(quickTitle);
  const [quickProviderId, setQuickProviderId] = useState('');
  const [quickInstructions, setQuickInstructions] = useState('');
  const [quickPromptOverride, setQuickPromptOverride] = useState<string | null>(null);
  const [quickHighResOverride, setQuickHighResOverride] = useState<boolean | null>(null);
  const [quickSolveOverride, setQuickSolveOverride] = useState<boolean | null>(null);
  const [quickRecheckOverride, setQuickRecheckOverride] = useState<'off' | 'smart' | null>(null);
  const [quickFormError, setQuickFormError] = useState<string>();
  const quickUploadedFiles = useRef(new Map<string, File[]>());
  const [quickCreatedBatchId, setQuickCreatedBatchId] = useState<string | null>(null);
  const quickRequestIds = useRef({ batch: newRequestId(), submission: newRequestId() });
  const quickCreatePayload = useRef<Parameters<typeof api.createBatch>[0] | null>(null);
  const quickGradePendingRef = useRef(false);
  const quickCreatedStrategyRef = useRef<{
    promptTemplateId: string | null | undefined;
    highRes: boolean;
    solveBeforeGrade: boolean;
    recheckMode: 'off' | 'smart';
    instructions: string;
  } | null>(null);

  useEffect(() => {
    if (createOpen) createRequestId.current = newRequestId();
  }, [createOpen]);

  return {
    assessment, quickAssessment,
    refFileInputRef, asgnFileInputRef, createOpen, setCreateOpen, createMode, setCreateMode,
    createAdvancedOpen, setCreateAdvancedOpen, createBatchPendingRef, quickUploadAbortRef,
    createUploadAbortRef, quickUploadStage, setQuickUploadStage, createUploadStage,
    setCreateUploadStage, createRequestId, createTitleError, setCreateTitleError, createFormError,
    setCreateFormError, title, setTitle, classId, setClassId, paperId, setPaperId, providerId,
    setProviderId, promptTemplateOverride, setPromptTemplateOverride, asgnPromptTemplateOverride,
    setAsgnPromptTemplateOverride, highResOverride, setHighResOverride, solveBeforeGradeOverride,
    setSolveBeforeGradeOverride, recheckModeOverride, setRecheckModeOverride, referenceText,
    setReferenceText, instructions, setInstructions, refFiles, setRefFiles, asgnSubmitLock, asgnClassId,
    setAsgnClassId, asgnTitleDraft, setAsgnTitle, asgnDescription, setAsgnDescription, asgnDueAtLocal,
    setAsgnDueAtLocal, includeQuestions, setIncludeQuestions, asgnPaperId, setAsgnPaperId,
    asgnAttachments, setAsgnAttachments, asgnAllowResubmit, setAsgnAllowResubmit, asgnShowAnswers,
    setAsgnShowAnswers, asgnClassError, setAsgnClassError, asgnTitleError, setAsgnTitleError,
    asgnDueAtError, setAsgnDueAtError, asgnAttachmentError, setAsgnAttachmentError, asgnFormError,
    setAsgnFormError, taskCreate, setTaskCreate, classUpload, setClassUpload, quickFiles, setQuickFiles,
    waitingForOrder, setWaitingForOrder, orderFailed, setOrderFailed, quickOpen, setQuickOpen,
    quickAdvancedOpen, setQuickAdvancedOpen, quickTitle, setQuickTitle, quickProviderId,
    setQuickProviderId, quickInstructions, setQuickInstructions, quickPromptOverride,
    setQuickPromptOverride, quickHighResOverride, setQuickHighResOverride, quickSolveOverride,
    setQuickSolveOverride, quickRecheckOverride, setQuickRecheckOverride, quickFormError,
    setQuickFormError, quickUploadedFiles, quickCreatedBatchId, setQuickCreatedBatchId, quickRequestIds,
    quickCreatePayload, quickGradePendingRef, quickCreatedStrategyRef,
  };
}
