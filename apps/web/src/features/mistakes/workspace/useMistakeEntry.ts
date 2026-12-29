import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { mistakeClusterKey } from '@hongbi/schema';
import { api, type RecognizeQuestionResponse } from '@/lib/api';
import { extractClipboardImageFiles, prepareSingleQuestionPhoto } from '@/lib/files';
import { patchSearchParams } from '@/lib/urlState';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import type { useMistakeFilters } from './useMistakeFilters';

export function useMistakeEntry({ filters }: {
  filters: ReturnType<typeof useMistakeFilters>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { setSearchParams, setImageSearchState, setSelectedClusterKey, setNarrowPane } = filters;
  // 弹窗状态
  const [newMistakeOpen, setNewMistakeOpen] = useState(false);
  const [newMistakeMode, setNewMistakeMode] = useState<'photo' | 'manual'>('photo');
  const [mTitle, setMTitle] = useState('');
  const [mStem, setMStem] = useState('');
  const [mAnalysis, setMAnalysis] = useState('');
  const [mTopicId, setMTopicId] = useState('');
  const [mLinkedPaperQuestionId, setMLinkedPaperQuestionId] = useState<string | null>(null);
  const [mRecognized, setMRecognized] = useState<RecognizeQuestionResponse | null>(null);
  const [mKeepFigure, setMKeepFigure] = useState(true);
  const [mPhotoDragOver, setMPhotoDragOver] = useState(false);
  const [newMistakeFieldErrors, setNewMistakeFieldErrors] = useState<{ title?: string; stem?: string }>({});

  const [newMistakeFormError, setNewMistakeFormError] = useState<string>();
  const newMistakeLock = useSubmitLock();
  const newMistakePhotoInputRef = useRef<HTMLInputElement>(null);

  const resetNewMistakeDraft = () => {
    setMTitle('');
    setMStem('');
    setMAnalysis('');
    setMLinkedPaperQuestionId(null);
    setMRecognized(null);
    setMKeepFigure(true);
    setNewMistakeFieldErrors({});
    setNewMistakeFormError(undefined);
  };

  const recognizeNewMistakeMutation = useMutation({
    mutationFn: async (file: File) => {
      const prepared = await prepareSingleQuestionPhoto(file);
      return api.recognizeQuestion({ image: prepared, checkDuplicates: true });
    },
    onSuccess: (res) => {
      setMRecognized(res);
      setMTitle(res.question.title);
      const opts = res.question.optionsJson.length ? `\n${res.question.optionsJson.join('\n')}` : '';
      setMStem(`${res.question.stemLatex}${opts}`);
      const analysisParts = [
        res.question.answerLatex ? `参考答案：${res.question.answerLatex}` : '',
        res.question.analysisLatex,
      ].filter(Boolean);
      setMAnalysis(analysisParts.join('\n\n'));
      setMKeepFigure(Boolean(res.croppedFigure));
      setMLinkedPaperQuestionId(null);
      setNewMistakeFieldErrors({});
      setNewMistakeFormError(undefined);
    },
    onError: (err) => setNewMistakeFormError((err as Error).message),
  });

  const handleNewMistakePhotoFile = (file: File | undefined) => {
    if (!file || recognizeNewMistakeMutation.isPending) return;
    setNewMistakeMode('photo');
    setNewMistakeFormError(undefined);
    recognizeNewMistakeMutation.mutate(file);
  };

  useEffect(() => {
    if (!newMistakeOpen) return;
    const onPaste = (e: ClipboardEvent) => {
      if (recognizeNewMistakeMutation.isPending || newMistakeLock.lockedRef.current) return;
      const imgs = extractClipboardImageFiles(e.clipboardData);
      if (!imgs.length) return;
      e.preventDefault();
      handleNewMistakePhotoFile(imgs[0]);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  });

  const createMistakeMutation = useMutation({
    mutationFn: (vars: {
      title: string;
      stemLatex: string;
      analysisLatex?: string;
      topicIds: string[];
      paperQuestionId?: string | null;
      figureImage?: { mime: 'image/jpeg' | 'image/png' | 'image/webp'; data: string } | null;
    }) =>
      api.createMistake({
        title: vars.title,
        stemLatex: vars.stemLatex,
        ...(vars.analysisLatex ? { analysisLatex: vars.analysisLatex } : {}),
        topicIds: vars.topicIds,
        ...(vars.paperQuestionId ? { paperQuestionId: vars.paperQuestionId } : {}),
        ...(vars.figureImage ? { figureImage: vars.figureImage } : {}),
        favorite: false,
      }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      setNewMistakeOpen(false);
      resetNewMistakeDraft();
      setImageSearchState(null);
      patchSearchParams(setSearchParams, { q: null, id: null, mistakeId: null, questionResultId: null });
      setSelectedClusterKey(mistakeClusterKey(created));
      setNarrowPane('detail');
      push('已录入新错题', 'success');
    },
    onError: (err) => setNewMistakeFormError((err as Error).message),
    onSettled: () => newMistakeLock.release(),
  });

  return {
    newMistakeOpen, setNewMistakeOpen, newMistakeMode, setNewMistakeMode, mTitle, setMTitle,
    mStem, setMStem, mAnalysis, setMAnalysis, mTopicId, setMTopicId, mLinkedPaperQuestionId,
    setMLinkedPaperQuestionId, mRecognized, mKeepFigure, setMKeepFigure, mPhotoDragOver,
    setMPhotoDragOver, newMistakeFieldErrors, setNewMistakeFieldErrors, newMistakeFormError,
    setNewMistakeFormError, newMistakeLock, newMistakePhotoInputRef, resetNewMistakeDraft,
    recognizeNewMistakeMutation, handleNewMistakePhotoFile, createMistakeMutation,
  };
}
