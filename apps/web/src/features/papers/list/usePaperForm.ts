import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { User } from '@hongbi/schema';
import { useToast } from '@/app/providers';
import { api } from '@/lib/api';
import { buildPromptSelectOptions, resolveEffectiveDefaultPromptId } from '@/lib/prompts';
import { extractClipboardImageFiles, isDocxFile, stripExtension, validateIncomingFiles } from '@/lib/files';

export function usePaperForm(prefs: User['prefs'] | undefined, showList: boolean) {
  const { push } = useToast();
  const createPaperPendingRef = useRef(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createMode, setCreateMode] = useState<'visual' | 'docx'>('visual');
  const [createTitleError, setCreateTitleError] = useState<string>();
  const [createSourceError, setCreateSourceError] = useState<string>();
  const [createFormError, setCreateFormError] = useState<string>();
  const [title, setTitle] = useState('');
  const [subject, setSubject] = useState('');
  const [promptTemplateOverride, setPromptTemplateOverride] = useState<string | null>(null);
  const [waitingForOrder, setWaitingForOrder] = useState(false);
  const [orderFailed, setOrderFailed] = useState(false);
  const [sourceFiles, setSourceFiles] = useState<File[]>([]);
  const [answerFiles, setAnswerFiles] = useState<File[]>([]);
  const [docxFile, setDocxFile] = useState<File | null>(null);
  const [answerDocxFile, setAnswerDocxFile] = useState<File | null>(null);
  const [docxUseAi, setDocxUseAi] = useState(true);
  const handlePickDocxFile = (file: File | undefined) => {
    if (!file) return;
    if (!isDocxFile(file)) {
      setCreateSourceError('仅支持 .docx 格式的 Word 电子卷');
      return;
    }
    if (file.size === 0 || file.size > 15_000_000) {
      setCreateSourceError('Word (.docx) 文件为空或超过 15 MB 大小上限');
      return;
    }
    setDocxFile(file);
    setCreateSourceError(undefined);
    setCreateFormError(undefined);
    if (!title.trim()) {
      setTitle(stripExtension(file.name));
      setCreateTitleError(undefined);
    }
  };

  const handleIncomingVisualFiles = (list: File[], fromClipboard = false) => {
    if (createPaperPendingRef.current) return;
    const docxHit = list.find((f) => isDocxFile(f));
    if (docxHit) {
      setWaitingForOrder(false);
      setCreateMode('docx');
      handlePickDocxFile(docxHit);
      push(`已检测到 Word 试卷「${docxHit.name}」，已切换到 Word 导入`, 'info');
      return;
    }
    if (!list.length) return;
    const { valid, error } = validateIncomingFiles(list, [...sourceFiles, ...answerFiles]);
    if (error) {
      setCreateSourceError(error);
    } else {
      setCreateSourceError(undefined);
    }
    if (valid.length) {
      setSourceFiles((prev) => [...prev, ...valid]);
      setCreateFormError(undefined);
      if (fromClipboard) {
        push(`已从剪贴板追加 ${valid.length} 页试卷图`, 'success');
      }
    }
  };

  const handleIncomingAnswerFiles = (list: File[]) => {
    if (createPaperPendingRef.current || !list.length) return;
    const { valid, error } = validateIncomingFiles(list, [...answerFiles, ...sourceFiles]);
    if (error) {
      setCreateFormError(error);
    } else {
      setCreateFormError(undefined);
    }
    if (valid.length) {
      setAnswerFiles((prev) => [...prev, ...valid]);
    }
  };

  // 上传弹窗内支持 Ctrl/⌘+V 粘贴试卷截图（统一走单文件/总量 64 MB 增量预检）
  const handleIncomingVisualFilesRef = useRef(handleIncomingVisualFiles);
  handleIncomingVisualFilesRef.current = handleIncomingVisualFiles;
  useEffect(() => {
    if (!createOpen || createMode !== 'visual') return;
    const onPaste = (e: ClipboardEvent) => {
      if (createPaperPendingRef.current) return;
      const imgs = extractClipboardImageFiles(e.clipboardData);
      if (!imgs.length) return;
      e.preventDefault();
      handleIncomingVisualFilesRef.current(imgs, true);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [createOpen, createMode]);
  const extractTemplatesQuery = useQuery({
    queryKey: ['prompt-templates', 'extract_paper'],
    queryFn: () => api.listPromptTemplates('extract_paper'),
    enabled: createOpen || showList,
  });

  const extractTemplates = extractTemplatesQuery.data ?? [];
  const extractTemplatesLoadState = extractTemplatesQuery.isLoading
    ? 'loading'
    : extractTemplatesQuery.isError
      ? 'error'
      : 'ready';
  const effectiveDefaultExtractId = useMemo(
    () => resolveEffectiveDefaultPromptId('extract_paper', prefs, extractTemplates),
    [prefs, extractTemplates],
  );
  const promptTemplateId = promptTemplateOverride ?? effectiveDefaultExtractId;
  const extractPromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        extractTemplates,
        'extract_paper',
        effectiveDefaultExtractId,
        undefined,
        promptTemplateId,
        extractTemplatesLoadState,
      ),
    [extractTemplates, effectiveDefaultExtractId, promptTemplateId, extractTemplatesLoadState],
  );

  function clearErrors() {
    setCreateTitleError(undefined);
    setCreateSourceError(undefined);
    setCreateFormError(undefined);
  }

  function closeCreateDialog() {
    if (createPaperPendingRef.current) return;
    setWaitingForOrder(false);
    setCreateOpen(false);
    clearErrors();
  }

  return {
    createOpen, setCreateOpen, createMode, setCreateMode, createPaperPendingRef,
    createTitleError, setCreateTitleError, createSourceError, setCreateSourceError,
    createFormError, setCreateFormError, title, setTitle, subject, setSubject,
    setPromptTemplateOverride, waitingForOrder, setWaitingForOrder, orderFailed, setOrderFailed,
    sourceFiles, setSourceFiles, answerFiles, setAnswerFiles, docxFile, setDocxFile,
    answerDocxFile, setAnswerDocxFile, docxUseAi, setDocxUseAi, handlePickDocxFile,
    handleIncomingVisualFiles, handleIncomingAnswerFiles, extractTemplatesQuery, extractTemplates,
    effectiveDefaultExtractId, promptTemplateId, extractPromptOptions, closeCreateDialog, clearErrors,
    omitPromptTemplate: extractTemplatesQuery.isError && promptTemplateOverride === null,
  };
}

export type PaperForm = ReturnType<typeof usePaperForm>;
