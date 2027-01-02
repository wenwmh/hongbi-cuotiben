import { useCreatingTopic } from '../bank/taxonomy';
import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { OptionLayout, PaperQuestion, StructuredOption } from '@hongbi/schema';
import { normalizeQuestionNo } from '@hongbi/schema';
import { api, type RecognizeQuestionResponse } from '@/lib/api';
import {
  extractClipboardImageFiles,
  prepareSingleQuestionPhoto,
  SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES,
} from '@/lib/files';
import { resolveCorrectionImageMime } from '@/lib/mistakesApi';
import { parseOptionLinePrefix } from '@/components/CompositeQuestionView';
import { resolvePhotoAnswerSource } from '../papers/poolPhotoHelpers';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';

function computeNextAvailableQuestionNo(existing: readonly PaperQuestion[], preferred?: string): string {
  const used = new Set(existing.map((q) => normalizeQuestionNo(q.no)));
  const trimmed = preferred?.trim();
  if (trimmed && !used.has(normalizeQuestionNo(trimmed))) {
    return trimmed;
  }
  let candidate = 1;
  while (used.has(normalizeQuestionNo(String(candidate)))) {
    candidate += 1;
  }
  return String(candidate);
}

export function usePaperPhotoCapture({
  open,
  onOpenChange,
  paperId,
  existingQuestions,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  paperId: string;
  subject?: string;
  existingQuestions: readonly PaperQuestion[];
  onAdded: (created: PaperQuestion) => void;
}) {
  const { push } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const saveLock = useSubmitLock();
  const [dragOver, setDragOver] = useState(false);
  const [sourcePreviewUrl, setSourcePreviewUrl] = useState<string | null>(null);
  const [recognized, setRecognized] = useState<RecognizeQuestionResponse | null>(null);
  const [no, setNo] = useState('');
  const [kind, setKind] = useState<PaperQuestion['kind']>('written');
  const [optionLayout, setOptionLayout] = useState<OptionLayout>('auto');
  const [maxScoreText, setMaxScoreText] = useState('5');
  const [stemLatex, setStemLatex] = useState('');
  const [optionsText, setOptionsText] = useState('');
  const [answerLatex, setAnswerLatex] = useState('');
  const [analysisLatex, setAnalysisLatex] = useState('');
  const [answerConfirmed, setAnswerConfirmed] = useState(false);
  const [knowledgePoints, setKnowledgePoints] = useState<string[]>([]);
  const [figureCaption, setFigureCaption] = useState('');
  const [keepCroppedFigure, setKeepCroppedFigure] = useState(true);
  const [formError, setFormError] = useState<string>();

  const resetState = () => {
    setSourcePreviewUrl((prev) => {
      if (prev && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(prev);
      return null;
    });
    setRecognized(null);
    setNo('');
    setKind('written');
    setOptionLayout('auto');
    setMaxScoreText('5');
    setStemLatex('');
    setOptionsText('');
    setAnswerLatex('');
    setAnalysisLatex('');
    setAnswerConfirmed(false);
    setKnowledgePoints([]);
    setFigureCaption('');
    setKeepCroppedFigure(true);
    setFormError(undefined);
  };

  useEffect(() => {
    if (!open) resetState();
  }, [open]);

  const recognizeMutation = useMutation({
    mutationFn: async (file: File) => {
      const prepared = await prepareSingleQuestionPhoto(file);
      return api.recognizeQuestion({ image: prepared, checkDuplicates: true });
    },
    onSuccess: (res) => {
      setRecognized(res);
      setNo(computeNextAvailableQuestionNo(existingQuestions, res.question.no));
      setKind(res.question.kind);
      setOptionLayout(res.question.optionLayout ?? 'auto');
      setMaxScoreText(String(res.question.maxScore));
      setStemLatex(res.question.stemLatex);
      setOptionsText(res.question.optionsJson.join('\n'));
      setAnswerLatex(res.question.answerLatex);
      setAnalysisLatex(res.question.analysisLatex);
      setAnswerConfirmed(false);
      setKnowledgePoints(res.question.knowledgePoints);
      setFigureCaption(res.question.figureCaption ?? '');
      setKeepCroppedFigure(Boolean(res.croppedFigure));
      setFormError(undefined);
    },
    onError: (err) => setFormError((err as Error).message),
  });

  const handleImageFile = (file: File | undefined) => {
    if (!file || recognizeMutation.isPending) return;
    const mime = resolveCorrectionImageMime(file);
    if (!mime) {
      setFormError('仅支持 JPEG、PNG 或 WebP 格式图片');
      return;
    }
    if (file.size === 0 || file.size > SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES) {
      setFormError('单题图片为空或超过 30 MB 上限，请适当裁剪后重试');
      return;
    }
    setFormError(undefined);
    setSourcePreviewUrl((prev) => {
      if (prev && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(prev);
      return typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null;
    });
    recognizeMutation.mutate(file);
  };

  const handleImageFileRef = useRef(handleImageFile);
  handleImageFileRef.current = handleImageFile;

  // 弹窗打开时支持 Ctrl/⌘+V 粘贴单题截图
  useEffect(() => {
    if (!open) return;
    const onPaste = (e: ClipboardEvent) => {
      const imgs = extractClipboardImageFiles(e.clipboardData);
      if (!imgs.length) return;
      e.preventDefault();
      handleImageFileRef.current(imgs[0]);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [open]);

  const saveMutation = useMutation({
    mutationFn: () => {
      const trimmedNo = no.trim();
      const trimmedStem = stemLatex.trim();
      const maxScore = Number(maxScoreText);
      if (!trimmedNo || !trimmedStem) throw new Error('题号与题干不能为空');
      if (!Number.isFinite(maxScore) || maxScore < 0) throw new Error('分值必须为非负数字');
      const effectiveOptionLayout = kind === 'choice' ? optionLayout : ('auto' as const);
      const isInStemGraphic = kind === 'choice' && effectiveOptionLayout === 'in_stem_figure';
      const optionsJson = isInStemGraphic
        ? []
        : optionsText
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean);
      const recQ = recognized?.question;
      let mergedStructuredOptions: StructuredOption[] | undefined;
      let syncedOptionsJson = optionsJson;
      if (kind !== 'choice') {
        mergedStructuredOptions = undefined;
      } else if (isInStemGraphic) {
        mergedStructuredOptions = [];
        syncedOptionsJson = [];
      } else if (recQ?.structuredOptions?.length) {
        const recByKey = new Map(
          recQ.structuredOptions.map((o) => [o.key.trim().toUpperCase(), o]),
        );
        if (optionsJson.length > 0) {
          mergedStructuredOptions = optionsJson.map((raw, idx) => {
            const parsed = parseOptionLinePrefix(raw, idx);
            const prev = recByKey.get(parsed.key);
            return {
              key: parsed.key,
              contentLatex: parsed.contentLatex,
              figureSvg: prev?.figureSvg ?? null,
              figureImageKey: null,
            };
          });
          syncedOptionsJson = mergedStructuredOptions.map((o) =>
            o.contentLatex ? `${o.key}. ${o.contentLatex}` : `${o.key}.`,
          );
        } else {
          mergedStructuredOptions = recQ.structuredOptions.map((o) => ({
            key: o.key.trim().toUpperCase(),
            contentLatex: (o.contentLatex ?? '').trim(),
            figureSvg: o.figureSvg ?? null,
            figureImageKey: null,
          }));
          syncedOptionsJson = mergedStructuredOptions.map((o) =>
            o.contentLatex ? `${o.key}. ${o.contentLatex}` : `${o.key}.`,
          );
        }
      }
      const shouldSendOptionFigureImages =
        kind === 'choice' &&
        !isInStemGraphic &&
        Boolean(recognized?.croppedOptionFigures?.length);
      const resolvedAnswerSource = resolvePhotoAnswerSource(
        recQ,
        answerLatex,
        analysisLatex,
        answerConfirmed,
        true,
      );
      return api.addPaperQuestion(paperId, {
        no: trimmedNo,
        kind,
        maxScore,
        stemLatex: trimmedStem,
        optionsJson: syncedOptionsJson,
        ...(mergedStructuredOptions !== undefined
          ? { structuredOptions: mergedStructuredOptions }
          : {}),
        optionLayout: effectiveOptionLayout,
        ...(recQ?.parts?.length ? { parts: recQ.parts } : {}),
        answerLatex: answerLatex.trim(),
        analysisLatex: analysisLatex.trim(),
        ...(resolvedAnswerSource ? { answerSource: resolvedAnswerSource } : {}),
        ...(recQ?.figureKind ? { figureKind: recQ.figureKind } : {}),
        ...(recQ?.diagramSpec !== undefined ? { diagramSpec: recQ.diagramSpec } : {}),
        ...(recQ?.figureSvg !== undefined ? { figureSvg: recQ.figureSvg } : {}),
        ...(recQ?.figureTikz !== undefined ? { figureTikz: recQ.figureTikz } : {}),
        ...(recQ?.figureMode ? { figureMode: recQ.figureMode } : {}),
        figureCaption: figureCaption.trim() || null,
        knowledgePoints,
        figureImage:
          keepCroppedFigure && recognized?.croppedFigure ? recognized.croppedFigure : undefined,
        ...(shouldSendOptionFigureImages && recognized?.croppedOptionFigures
          ? { optionFigureImages: recognized.croppedOptionFigures }
          : {}),
      });
    },
    onSuccess: (created) => {
      onAdded(created);
      onOpenChange(false);
      push(`已将第 ${created.no} 题加入当前试卷`, 'success');
    },
    onError: (err) => setFormError((err as Error).message),
    onSettled: () => saveLock.release(),
  });

  const busy = useCreatingTopic() || recognizeMutation.isPending || saveMutation.isPending || saveLock.locked;
  const similarList = recognized?.similarPaperQuestions ?? [];

  return {
    open, onOpenChange, fileInputRef, saveLock, dragOver, setDragOver, sourcePreviewUrl,
    recognized, no, setNo, kind, setKind, maxScoreText, setMaxScoreText, stemLatex, setStemLatex,
    optionsText, setOptionsText, answerLatex, setAnswerLatex, analysisLatex, setAnalysisLatex,
    answerConfirmed, setAnswerConfirmed,
    knowledgePoints, setKnowledgePoints, figureCaption, setFigureCaption, keepCroppedFigure, setKeepCroppedFigure,
    formError, setFormError, recognizeMutation, handleImageFile, saveMutation, busy, similarList,
  };
}
