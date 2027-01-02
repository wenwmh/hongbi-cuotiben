import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useToast } from '@/app/providers';
import { api } from '@/lib/api';
import { fileToBase64 } from '@/lib/files';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { paperEditorPath } from '../../bank/usePaperList';
import { refreshReferences } from '../libraryCache';
import type { WordImportJobPayload, WordImportJobState } from '../WordImportDock';
import type { PaperForm } from './usePaperForm';
import type { PaperLibrary } from './usePaperLibrary';

export function useWordImport(form: PaperForm, { addPaper, classId }: PaperLibrary) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const {
    setCreateFormError, setCreateOpen, setTitle, setSubject, setDocxFile, setAnswerDocxFile,
    setDocxUseAi, setPromptTemplateOverride, setCreateMode, clearErrors,
  } = form;
  const wordImportAbortRef = useRef<AbortController | null>(null);
  const wordImportJobSeqRef = useRef(0);
  const [wordImportJob, setWordImportJob] = useState<WordImportJobState | null>(null);

  useEffect(() => () => {
    wordImportJobSeqRef.current += 1;
    wordImportAbortRef.current?.abort();
    wordImportAbortRef.current = null;
  }, []);

  const startWordImport = async (payload: WordImportJobPayload) => {
    const startedEpoch = getSessionEpoch();
    if (payload.docxFile.size === 0 || payload.docxFile.size > 15_000_000) {
      setCreateFormError('Word (.docx) 文件为空或超过 15 MB 限制');
      return;
    }
    if (payload.answerDocxFile && (payload.answerDocxFile.size === 0 || payload.answerDocxFile.size > 15_000_000)) {
      setCreateFormError('参考答案 Word (.docx) 文件为空或超过 15 MB 限制');
      return;
    }
    wordImportAbortRef.current?.abort();
    const controller = new AbortController();
    wordImportAbortRef.current = controller;
    const jobId = ++wordImportJobSeqRef.current;
    const isStaleOrAborted = () =>
      controller.signal.aborted ||
      wordImportJobSeqRef.current !== jobId ||
      getSessionEpoch() !== startedEpoch;

    // 非锁窗提交：立即收起弹窗让老师继续浏览题库/试卷，在页顶提供柔和进度条与取消/重试入口
    setCreateOpen(false);
    clearErrors();
    setWordImportJob({
      id: jobId,
      payload,
      status: 'running',
      startedAt: Date.now(),
    });

    try {
      const docxData = await fileToBase64(payload.docxFile);
      if (isStaleOrAborted()) return;
      const answerDocx = payload.answerDocxFile
        ? { name: payload.answerDocxFile.name, data: await fileToBase64(payload.answerDocxFile) }
        : null;
      if (isStaleOrAborted()) return;

      const res = await api.importDocxPaper({
        title: payload.title.trim() || undefined,
        subject: payload.subject.trim(),
        docx: { name: payload.docxFile.name, data: docxData },
        answerDocx,
        useAi: payload.useAi,
        ...(payload.useAi && !payload.omitPromptTemplate ? { promptTemplateId: payload.promptTemplateId || null } : {}),
        signal: controller.signal,
      });

      if (isStaleOrAborted()) return;
      wordImportAbortRef.current = null;
      addPaper(res.paper);
      refreshReferences(queryClient);
      setTitle('');
      setSubject('');
      setPromptTemplateOverride(null);
      setDocxFile(null);
      setAnswerDocxFile(null);
      setWordImportJob((prev) =>
        prev && prev.id === jobId ? { ...prev, status: 'done', result: res } : prev,
      );
      const s = res.stats;
      const parts = [`共 ${s.questionCount} 题`];
      if (s.mathCount > 0 || s.imageCount > 0) {
        parts.push(`解析 ${s.mathCount} 处公式、${s.imageCount} 张原图`);
      }
      if (s.notice) parts.push(s.notice);
      push(`Word 导入完成：${parts.join('，')}`, 'success', {
        action: { label: '编辑试卷', onClick: () => navigate(paperEditorPath(res.paper.id, classId)) },
      });
    } catch (err) {
      if (
        err instanceof StaleSessionError ||
        getSessionEpoch() !== startedEpoch ||
        wordImportJobSeqRef.current !== jobId
      ) {
        if (wordImportAbortRef.current === controller) {
          wordImportAbortRef.current = null;
        }
        return;
      }
      wordImportAbortRef.current = null;
      if (controller.signal.aborted) {
        setWordImportJob((prev) =>
          prev && prev.id === jobId ? { ...prev, status: 'cancelled' } : prev,
        );
        return;
      }
      const message = (err as Error).message || 'Word 导入失败，请重试';
      setWordImportJob((prev) =>
        prev && prev.id === jobId ? { ...prev, status: 'error', error: message } : prev,
      );
      push(`Word 导入失败：${message}`, 'error');
    }
  };

  const cancelWordImport = () => {
    wordImportAbortRef.current?.abort();
    wordImportAbortRef.current = null;
    setWordImportJob((prev) => (prev && prev.status === 'running' ? { ...prev, status: 'cancelled' } : prev));
    push('已取消 Word 导入，原文件已保留可随时重试', 'info');
  };

  const retryWordImport = () => {
    if (!wordImportJob || wordImportJob.status === 'running') return;
    void startWordImport(wordImportJob.payload);
  };

  const reopenWordImportConfig = () => {
    if (!wordImportJob) return;
    const { payload } = wordImportJob;
    setCreateMode('docx');
    setTitle(payload.title);
    setSubject(payload.subject);
    setDocxFile(payload.docxFile);
    setAnswerDocxFile(payload.answerDocxFile);
    setDocxUseAi(payload.useAi);
    setPromptTemplateOverride(payload.omitPromptTemplate ? null : payload.promptTemplateId);
    clearErrors();
    setCreateOpen(true);
  };

  return {
    startWordImport,
    isWordImporting: wordImportJob?.status === 'running',
    dock: {
      job: wordImportJob,
      onCancel: cancelWordImport,
      onRetry: retryWordImport,
      onReopenConfig: reopenWordImportConfig,
      onOpenPaper: (id: string) => navigate(paperEditorPath(id, classId)),
      onDismiss: () => setWordImportJob(null),
    },
  };
}

export type WordImport = ReturnType<typeof useWordImport>;
