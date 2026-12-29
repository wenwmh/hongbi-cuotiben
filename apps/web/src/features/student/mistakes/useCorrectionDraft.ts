import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { studentApi } from '@/lib/studentApi';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import {
  prepareSingleQuestionPhoto,
  SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES,
  UPLOAD_COMPRESS_THRESHOLD_BYTES,
} from '@/lib/files';
import {
  MISTAKE_IMAGE_MAX_BYTES,
  mistakesApi,
  resolveCorrectionImageMime,
  resolveCorrectionImageMimeAsync,
  reviewVerdictMeta,
} from '@/lib/mistakesApi';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import {
  clearStudentMistakeDraft,
  getStudentMistakeDraft,
  setStudentMistakeDraft,
} from '../studentDraftCache';
import type { WorkbookProps } from './MistakeWorkbookSheet';

export function useCorrectionDraft({
  userId, mistake, recheckingIndex, onCorrected,
}: Pick<WorkbookProps, 'userId' | 'mistake' | 'recheckingIndex' | 'onCorrected'>) {
  const { push } = useToast();
  const submitLock = useSubmitLock();
  const cameraRef = useRef<HTMLInputElement>(null);
  const albumRef = useRef<HTMLInputElement>(null);

  const initialDraft = useMemo(
    () => getStudentMistakeDraft(userId, mistake.id),
    // 仅按题目与用户初始化草稿
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [userId, mistake.id],
  );

  const [answer, setAnswer] = useState(() => initialDraft?.answer ?? '');
  const [note, setNote] = useState(() => initialDraft?.note ?? '');
  const [imageFile, setImageFile] = useState<File | null>(() => initialDraft?.imageFile ?? null);
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const hydratedDraftKeyRef = useRef<string | null>(
    userId ? `${userId}:${mistake.id}` : null,
  );

  useEffect(() => {
    if (!userId) return;
    const key = `${userId}:${mistake.id}`;
    if (hydratedDraftKeyRef.current === key) return;
    hydratedDraftKeyRef.current = key;
    const cached = getStudentMistakeDraft(userId, mistake.id);
    setAnswer(cached?.answer ?? '');
    setNote(cached?.note ?? '');
    setImageFile(cached?.imageFile ?? null);
  }, [userId, mistake.id]);

  useEffect(() => {
    if (!userId) return;
    if (hydratedDraftKeyRef.current !== `${userId}:${mistake.id}`) return;
    setStudentMistakeDraft(userId, mistake.id, { answer, note, imageFile });
  }, [userId, mistake.id, answer, note, imageFile]);

  useEffect(() => {
    if (!imageFile || typeof URL.createObjectURL !== 'function') {
      setImagePreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(imageFile);
    setImagePreviewUrl(url);
    return () => {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url);
      }
    };
  }, [imageFile]);

  const clearSelectedImage = () => {
    setImageFile(null);
  };

  const applySelectedImage = (file: File) => {
    if (file.size === 0) {
      setFormError('所选图片为空文件');
      return;
    }
    if (file.size > SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES) {
      setFormError('订正照片超过 30 MB 上限，请先裁剪后重试');
      return;
    }
    setImageFile(file);
  };

  const handleSelectImage = (file: File | undefined) => {
    if (!file) return;
    setFormError(null);
    const syncMime = resolveCorrectionImageMime(file);
    if (syncMime) {
      applySelectedImage(file);
      return;
    }
    void resolveCorrectionImageMimeAsync(file).then((asyncMime) => {
      if (!asyncMime) {
        setFormError('订正照片仅支持 JPEG、PNG 或 WebP 格式');
        return;
      }
      applySelectedImage(file);
    });
  };

  const correctionMutation = useMutation({
    mutationFn: async () => {
      const startedEpoch = getSessionEpoch();
      const trimmedAnswer = answer.trim();
      const trimmedNote = note.trim();
      if (!trimmedAnswer && !imageFile) {
        throw new Error('请填写订正答案或拍摄上传订正照片');
      }
      const imagePayload = imageFile
        ? await prepareSingleQuestionPhoto(imageFile, {
            maxBytes: MISTAKE_IMAGE_MAX_BYTES,
            compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
          })
        : undefined;
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      const updated = await studentApi.addMyMistakeCorrection(mistake.id, {
        answer: trimmedAnswer,
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(imagePayload ? { image: imagePayload } : {}),
      });
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      return updated;
    },
    onSuccess: (updated) => {
      clearStudentMistakeDraft(userId, mistake.id);
      setAnswer('');
      setNote('');
      clearSelectedImage();
      setFormError(null);
      onCorrected(updated);
      push('订正记录已保存', 'success');
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setFormError((err as Error).message || '保存订正失败，请重试');
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const submitAndCheckMutation = useMutation({
    mutationFn: async () => {
      const startedEpoch = getSessionEpoch();
      const trimmedAnswer = answer.trim();
      const trimmedNote = note.trim();
      if (!trimmedAnswer && !imageFile) {
        throw new Error('请填写订正答案或拍摄上传订正照片');
      }
      const prepared = imageFile
        ? await prepareSingleQuestionPhoto(imageFile, {
            maxBytes: MISTAKE_IMAGE_MAX_BYTES,
            compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
          })
        : undefined;
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      const res = await mistakesApi.checkStudentMistakeCorrection(mistake.id, {
        answer: trimmedAnswer || undefined,
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(prepared ? { imageData: prepared.data, imageMime: prepared.mime } : {}),
        saveCorrection: true,
      });
      if (getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      return res;
    },
    onSuccess: (res) => {
      clearStudentMistakeDraft(userId, mistake.id);
      setAnswer('');
      setNote('');
      clearSelectedImage();
      setFormError(null);
      const verdictLabel = reviewVerdictMeta(res.review.verdict).label;
      onCorrected(res.mistake, { isAsyncAiReview: true, verdictLabel });
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setFormError((err as Error).message || 'AI 检查订正失败，请重试');
    },
    onSettled: () => {
      submitLock.release();
    },
  });

  const handleSubmitCorrection = (e: React.FormEvent) => {
    e.preventDefault();
    if (recheckingIndex !== null) return;
    setFormError(null);
    if (!answer.trim() && !imageFile) {
      setFormError('请填写订正答案或拍摄上传订正照片');
      return;
    }
    submitLock.trigger(() => correctionMutation.mutate());
  };

  const handleSubmitAndAiCheck = () => {
    if (recheckingIndex !== null) return;
    setFormError(null);
    if (!answer.trim() && !imageFile) {
      setFormError('请填写订正答案或拍摄上传订正照片');
      return;
    }
    submitLock.trigger(() => submitAndCheckMutation.mutate());
  };

  const isSubmitting =
    submitLock.locked ||
    correctionMutation.isPending ||
    submitAndCheckMutation.isPending ||
    recheckingIndex !== null;

  return {
    answer, setAnswer, note, setNote, formError, setFormError, isSubmitting,
    cameraRef, albumRef, imageFile, imagePreviewUrl, clearSelectedImage, handleSelectImage,
    handleSubmitCorrection, handleSubmitAndAiCheck,
    saving: correctionMutation.isPending,
    checking: submitAndCheckMutation.isPending,
  };
}
