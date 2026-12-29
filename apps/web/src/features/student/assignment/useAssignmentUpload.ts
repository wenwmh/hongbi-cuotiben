import { useContext, useEffect, useRef, useState } from 'react';
import { UNSAFE_DataRouterContext } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { studentApi } from '@/lib/studentApi';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { useSubmitLock } from '@/lib/useSubmitLock';
import type { UploadProgressStage } from '@/components/UploadProgressBanner';
import { useToast } from '@/app/providers';
import { clearStudentAssignmentDraft } from '../studentDraftCache';
import { MAX_STUDENT_FILES, useAssignmentDraft } from './useAssignmentDraft';

export function useAssignmentUpload(currentUserId: string | null, assignmentId: string) {
  const draft = useAssignmentDraft(currentUserId, assignmentId);
  const {
    draftFiles, setDraftFiles, note, setNote, setNoteExpanded, setScannedOriginals,
    setFailedScans, setFormError, setResubmitExpanded, scanStatus, scanAbortRef,
  } = draft;
  const queryClient = useQueryClient();
  const { push } = useToast();
  const submitLock = useSubmitLock();

  const uploadAbortRef = useRef<AbortController | null>(null);
  const hasDataRouter = Boolean(useContext(UNSAFE_DataRouterContext));
  const [uploadStage, setUploadStage] = useState<UploadProgressStage | null>(null);
  const [rawSubmitConfirmMode, setRawSubmitConfirmMode] = useState<'scanning' | 'failed' | null>(null);
  const [pendingUploadLeaveTo, setPendingUploadLeaveTo] = useState<string | null>(null);

  useEffect(() => () => {
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
  }, []);

  const submitMutation = useMutation({
    mutationFn: async () => {
      const startedEpoch = getSessionEpoch();
      if (draftFiles.length === 0) {
        throw new Error('请先拍照或选择作业图片 / PDF');
      }
      if (draftFiles.length > MAX_STUDENT_FILES) {
        throw new Error(`单次提交最多包含 ${MAX_STUDENT_FILES} 个文件`);
      }
      uploadAbortRef.current?.abort();
      const controller = new AbortController();
      uploadAbortRef.current = controller;
      setUploadStage({ phase: 'preparing', done: 0, total: draftFiles.length });
      const payloads = await prepareMultipartFiles(draftFiles, {
        maxFiles: MAX_STUDENT_FILES,
        signal: controller.signal,
        onProgress: (done, total) => setUploadStage({ phase: 'preparing', done, total }),
      });
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      if (controller.signal.aborted) {
        throw new Error('上传已取消');
      }
      setUploadStage({ phase: 'uploading', percent: 0 });
      const res = await studentApi.submitMyAssignment(
        assignmentId,
        {
          files: payloads,
          note: note.trim(),
        },
        {
          signal: controller.signal,
          onUploadProgress: (percent) => setUploadStage({ phase: 'uploading', percent }),
        },
      );
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      return res;
    },
    onSuccess: (res) => {
      if (currentUserId) {
        clearStudentAssignmentDraft(currentUserId, assignmentId);
      }
      setDraftFiles([]);
      setNote('');
      setNoteExpanded(false);
      setScannedOriginals(new Map());
      setFailedScans(new Map());
      setFormError(null);
      setResubmitExpanded(false);
      void queryClient.invalidateQueries({ queryKey: ['student', 'assignment', assignmentId] });
      void queryClient.invalidateQueries({ queryKey: ['student', 'assignments'] });
      push(
        res.revision > 1 ? `已更新为第 ${res.revision} 次提交` : '作业提交成功！',
        'success',
      );
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setFormError((err as Error).message || '提交失败，请重试');
    },
    onSettled: () => {
      uploadAbortRef.current = null;
      setUploadStage(null);
      submitLock.release();
    },
  });

  const triggerValidatedSubmit = () => {
    setFormError(null);
    if (draftFiles.length === 0) {
      setFormError('请先拍照或选择至少一张作业图片 / PDF');
      return;
    }
    if (scanStatus.scanning) {
      setRawSubmitConfirmMode('scanning');
      return;
    }
    if (scanStatus.failedCount > 0) {
      setRawSubmitConfirmMode('failed');
      return;
    }
    submitLock.trigger(() => submitMutation.mutate());
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    triggerValidatedSubmit();
  };

  const confirmRawSubmit = () => {
    setRawSubmitConfirmMode(null);
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    if (draftFiles.length === 0) return;
    submitLock.trigger(() => submitMutation.mutate());
  };

  const isSubmitting = submitLock.locked || submitMutation.isPending;
  useEffect(() => {
    if (!isSubmitting) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isSubmitting]);

  return {
    draft, isSubmitting, handleSubmit, triggerValidatedSubmit, confirmRawSubmit,
    rawSubmitConfirmMode, setRawSubmitConfirmMode, uploadStage, uploadAbortRef,
    hasDataRouter, pendingUploadLeaveTo, setPendingUploadLeaveTo,
  };
}

export type AssignmentUpload = ReturnType<typeof useAssignmentUpload>;
