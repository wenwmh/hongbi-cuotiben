import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { useToast } from '@/app/providers';
import { api } from '@/lib/api';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { StaleSessionError } from '@/lib/sessionChanges';
import type { UploadProgressStage } from '@/components/UploadProgressBanner';
import { paperEditorPath } from '../../bank/usePaperList';
import type { PaperForm } from './usePaperForm';
import type { PaperLibrary } from './usePaperLibrary';

export function useVisualUpload(form: PaperForm, { addPaper, classId }: PaperLibrary) {
  const navigate = useNavigate();
  const { push } = useToast();
  const {
    createPaperPendingRef, title, subject, answerFiles, omitPromptTemplate, promptTemplateId,
    setCreateOpen, setTitle, setSubject, setPromptTemplateOverride, setSourceFiles, setAnswerFiles,
    setCreateFormError, setCreateTitleError, setWaitingForOrder,
  } = form;
  const paperUploadAbortRef = useRef<AbortController | null>(null);
  const [paperUploadStage, setPaperUploadStage] = useState<UploadProgressStage | null>(null);
  useEffect(() => () => {
    paperUploadAbortRef.current?.abort();
    paperUploadAbortRef.current = null;
  }, []);
  const createMutation = useMutation({
    mutationFn: async (sourceFiles: File[]) => {
      if (!sourceFiles.length) throw new Error('请上传至少 1 份空白试卷 PDF 或图片');
      paperUploadAbortRef.current?.abort();
      const controller = new AbortController();
      paperUploadAbortRef.current = controller;
      const combinedFiles = [...sourceFiles, ...answerFiles];
      setPaperUploadStage({ phase: 'preparing', done: 0, total: combinedFiles.length });
      const combinedPayloads = await prepareMultipartFiles(combinedFiles, {
        signal: controller.signal,
        onProgress: (done, total) => setPaperUploadStage({ phase: 'preparing', done, total }),
      });
      if (controller.signal.aborted) {
        throw new Error('上传已取消');
      }
      const sources = combinedPayloads.slice(0, sourceFiles.length);
      const answers = combinedPayloads.slice(sourceFiles.length);
      setPaperUploadStage({ phase: 'uploading', percent: 0 });
      return api.createPaper(
        {
          title: title.trim(),
          subject: subject.trim(),
          ...(omitPromptTemplate ? {} : { promptTemplateId: promptTemplateId || null }),
          sourceFiles: sources,
          answerFiles: answers,
        },
        {
          signal: controller.signal,
          onProgress: (percent) => setPaperUploadStage({ phase: 'uploading', percent }),
        },
      );
    },
    onSuccess: (created) => {
      addPaper(created);
      setCreateOpen(false);
      setTitle('');
      setSubject('');
      setPromptTemplateOverride(null);
      setSourceFiles([]);
      setAnswerFiles([]);
      push(`已上传试卷「${created.title}」，正在后台提取，可留在本页查看进度或继续上传`, 'success', {
        action: {
          label: '查看进度',
          onClick: () => navigate(paperEditorPath(created.id, classId)),
        },
      });
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setCreateFormError((err as Error).message);
    },
    onSettled: () => {
      createPaperPendingRef.current = false;
      paperUploadAbortRef.current = null;
      setPaperUploadStage(null);
    },
  });

  function submitOrdered(ordered: File[]) {
    if (createPaperPendingRef.current) return;
    setWaitingForOrder(false);
    if (!title.trim()) {
      setCreateTitleError('请填写试卷名称');
      return;
    }
    createPaperPendingRef.current = true;
    createMutation.mutate(ordered);
  }

  return {
    isCreatePending: createMutation.isPending, submitOrdered, paperUploadStage,
    cancel: () => paperUploadAbortRef.current?.abort(),
  };
}

export type VisualUpload = ReturnType<typeof useVisualUpload>;
