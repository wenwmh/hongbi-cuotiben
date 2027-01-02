import { useCreatingTopic } from '../bank/taxonomy';
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  poolQuestionReference,
  sameQuestionSolution,
  type Paper,
  type PoolQuestionView,
} from '@hongbi/schema';
import { api, ApiError } from '@/lib/api';
import { initialDraft, photoTopics, usePoolPhotos, type PoolPhotoDraft, type PoolPhotoItem } from './PoolPhotoSession';
import {
  canAutoVerifyPhotoQuestion,
  computeNextAvailablePaperNo,
  describeSolution,
  isRejected,
  resolvePhotoAnswerSource,
} from './poolPhotoHelpers';
import { useSubmitLock } from '@/lib/useSubmitLock';

export type PhotoCaptureOptions = {
  open: boolean;
  papers: readonly Paper[];
  onCreated: (question: PoolQuestionView, reused: boolean) => void;
};

export function usePoolPhotoCapture({ open, papers, onCreated }: PhotoCaptureOptions) {
  const queryClient = useQueryClient();
  const saveLock = useSubmitLock();
  const photos = usePoolPhotos();
  const { items: photoItems, active: activePhotoId, storage } = photos;
  const activePhoto = photoItems.find((item) => item.id === activePhotoId);
  const recognized = activePhoto?.result;
  const [manual, setManual] = useState(() => initialDraft());
  const [manualResult, setManualResult] = useState<Pick<PoolPhotoItem, 'poolResult' | 'reference'>>();
  const [manualUnknown, setManualUnknown] = useState(false);
  const { poolResult, reference } = activePhoto ?? manualResult ?? {};
  const pooled = activePhoto ? activePhoto.pooled : Boolean(manualResult);
  const unknown = activePhoto ? activePhoto.status === 'unknown' : manualUnknown;
  const recheck = pooled && !reference;
  const stale = activePhoto?.status === 'stale';
  const choosing = !activePhoto && photoItems.some((item) => item.status !== 'saved');
  const draft = activePhoto ? activePhoto.draft ?? initialDraft() : manual;
  const {
    subject, kind, optionLayout, maxScoreText, stemLatex, optionsText, answerLatex,
    analysisLatex, figureCaption, keepCroppedFigure, alsoAddToPaper, targetPaperId,
  } = draft;
  const [formError, setFormError] = useState<string>();
  const [receipt, setReceipt] = useState<string>();
  function clearFeedback() {
    setFormError(undefined);
    setReceipt(undefined);
  }
  useEffect(() => {
    if (!open) clearFeedback();
  }, [open]);

  function edit(change: Partial<PoolPhotoDraft>) {
    if (busy || unknown || choosing) return;
    if (pooled && !('targetPaperId' in change || 'paperQuestionNo' in change)) return;
    clearFeedback();
    if (!activePhoto) setManual((current) => ({ ...current, ...change }));
    else if (activePhoto.status === 'ready') photos.patch(activePhoto.id, { draft: { ...draft, ...change } });
  }
  const readyPapers = useMemo(() => papers.filter((p) => p.status === 'done'), [papers]);

  const addToPaper = pooled || alsoAddToPaper;
  const target = addToPaper ? readyPapers.find((p) => p.id === targetPaperId) : undefined;
  const targetPaperQuery = useQuery({
    queryKey: ['paper', targetPaperId],
    queryFn: () => api.getPaper(targetPaperId),
    enabled: open && !choosing && !stale && Boolean(target),
  });

  const paperQuestionNo = draft.paperQuestionNo ??
    computeNextAvailablePaperNo(targetPaperQuery.data?.questions ?? [], recognized?.question.no);

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (addToPaper && !target) throw new Error('请选择目标试卷');
      const trimmedStem = stemLatex.trim();
      const maxScore = Number(maxScoreText);
      if (!trimmedStem) throw new Error('题干内容不能为空');
      if (!Number.isFinite(maxScore) || maxScore < 0) throw new Error('分值必须为非负数字');
      const effectiveOptionLayout = kind === 'choice' ? optionLayout : ('auto' as const);
      const isGraphicOptions = kind === 'choice' && effectiveOptionLayout === 'in_stem_figure';
      const optionsJson = isGraphicOptions
        ? []
        : optionsText
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean);
      const knowledgePoints = photoTopics(draft);
      const inlineFigure =
        keepCroppedFigure && recognized?.croppedFigure ? recognized.croppedFigure : undefined;
      const recQ = recognized?.question;
      const resolvedAnswerSource =
        resolvePhotoAnswerSource(recQ, answerLatex, analysisLatex, draft.answerConfirmed) ?? 'none';
      const canAutoVerify = canAutoVerifyPhotoQuestion(resolvedAnswerSource, analysisLatex, recQ, {
        stemLatex: trimmedStem,
        optionLayout: effectiveOptionLayout,
        hasValidStemFigure: Boolean(inlineFigure),
        hasValidSvg: Boolean(recQ?.figureSvg?.trim()),
      });
      const shouldSendOptionFigureImages =
        kind === 'choice' && !isGraphicOptions && Boolean(recognized?.croppedOptionFigures?.length);
      const sharedRichFields = {
        ...(isGraphicOptions
          ? { structuredOptions: [] }
          : recQ?.structuredOptions?.length
            ? { structuredOptions: recQ.structuredOptions }
            : {}),
        optionLayout: effectiveOptionLayout,
        ...(recQ?.parts?.length ? { parts: recQ.parts } : {}),
        answerSource: resolvedAnswerSource,
        ...(recQ?.figureKind ? { figureKind: recQ.figureKind } : {}),
        ...(recQ?.diagramSpec !== undefined ? { diagramSpec: recQ.diagramSpec } : {}),
        ...(recQ?.figureSvg !== undefined ? { figureSvg: recQ.figureSvg } : {}),
        ...(recQ?.figureTikz !== undefined ? { figureTikz: recQ.figureTikz } : {}),
        ...(recQ?.figureMode ? { figureMode: recQ.figureMode } : {}),
      };

      if (!photos.isCurrent() || (activePhoto && photos.find(activePhoto.id) !== activePhoto)) return;
      const actions: string[] = [];
      let result = poolResult;
      let selected = reference;
      let createdPoolStatus: PoolQuestionView['poolStatus'] | undefined;
      const solution = { answerLatex: answerLatex.trim(), analysisLatex: analysisLatex.trim(), parts: recQ?.parts ?? [] };
      if (!pooled) {
        if (activePhoto && !await photos.beginSubmission(activePhoto.id)) return;
        let created;
        let mismatch = '';
        try {
          created = await api.createPoolQuestion({
            ...(canAutoVerify ? { poolStatus: 'verified' as const } : {}),
            subject: subject.trim(),
            kind,
            defaultMaxScore: maxScore,
            stemLatex: trimmedStem,
            optionsJson,
            ...sharedRichFields,
            answerLatex: solution.answerLatex,
            analysisLatex: solution.analysisLatex,
            figureCaption: figureCaption.trim() || null,
            knowledgePoints,
            inlineFigure,
            ...(shouldSendOptionFigureImages && recognized?.croppedOptionFigures
              ? { optionFigureImages: recognized.croppedOptionFigures }
              : {}),
            deduplicate: !draft.keepSeparate,
          });
          const returnedStatus = created?.question?.poolStatus;
          if (
            !created?.question?.id ||
            !returnedStatus ||
            !['verified', 'candidate', 'incomplete'].includes(returnedStatus) ||
            typeof created.reused !== 'boolean'
          ) {
            throw new Error('未收到入库确认');
          }
          if (!sameQuestionSolution(created.question, solution)) {
            mismatch = `回执与原稿的答案或解析不一致。${describeSolution(created.question)}`;
            throw new Error(mismatch);
          }
          createdPoolStatus = returnedStatus;
          selected = poolQuestionReference.parse({ questionId: created.question.id, questionVersion: created.questionVersion });
        } catch (error) {
          const rejected = isRejected(error);
          if (activePhoto) photos.patch(activePhoto.id, { status: rejected ? 'ready' : 'unknown' });
          else setManualUnknown(!rejected);
          if (rejected) throw error;
          throw new Error(mismatch || '入库结果未知，请先到题库核对，避免重复提交。');
        }
        if (!photos.isCurrent() || (activePhoto && !photos.find(activePhoto.id))) return;
        result = created.reused ? 'reused' : 'created';
        const isPendingPool = createdPoolStatus === 'candidate' || createdPoolStatus === 'incomplete';
        actions.push(
          isPendingPool
            ? created.reused
              ? '已复用待审题库已有题目（确认答案/配图后转入正式库）'
              : '已存入待审题库（确认答案/配图后转入正式库）'
            : created.reused
              ? '已复用题库已有题目'
              : '已存入题库',
        );
        onCreated(created.question, created.reused);
      }
      if (target && createdPoolStatus === 'incomplete') {
        void queryClient.invalidateQueries({ queryKey: ['pool-questions'] });
        actions.push(`因配图尚未完备，请先在题库完成配图重绘后再加入《${target.title}》`);
      } else if (target) {
        if (!selected) throw new Error('题目版本无法确认，请核对题库和目标试卷。');
        const targetNo =
          paperQuestionNo.trim() ||
          computeNextAvailablePaperNo(targetPaperQuery.data?.questions ?? [], recQ?.no);
        // Recovery must show the attempted number even if the server already used it.
        const submittedDraft = { ...draft, paperQuestionNo: targetNo };
        const confirmed = { poolResult: result, reference: selected };
        if (activePhoto) {
          const attempt = { pooled: true, ...confirmed, draft: submittedDraft };
          if (!await photos.beginSubmission(activePhoto.id, attempt)) return;
        } else {
          setManual(submittedDraft);
          setManualResult(confirmed);
        }
        try {
          const added = await api.addPaperQuestion(targetPaperId, { ...selected, no: targetNo, maxScore });
          if (!added?.id || added.paperId !== target.id || added.questionId !== selected.questionId ||
              added.no !== targetNo || !sameQuestionSolution({ ...added, parts: added.parts ?? [] }, solution)) {
            throw new Error('未收到匹配的加卷确认');
          }
          if (!photos.isCurrent()) return;
          actions.push(`已加入《${target.title}》第 ${added.no} 题`);
          void queryClient.invalidateQueries({ queryKey: ['pool-questions'] });
          void queryClient.invalidateQueries({ queryKey: ['question-references', selected.questionId] });
          void queryClient.invalidateQueries({ queryKey: ['paper', targetPaperId] });
          void queryClient.invalidateQueries({ queryKey: ['papers'] });
        } catch (addErr) {
          if (!photos.isCurrent()) return;
          if (addErr instanceof ApiError && addErr.status === 412) {
            if (activePhoto) photos.patch(activePhoto.id, { status: 'unknown', reference: undefined });
            else {
              setManualResult({ poolResult: result });
              setManualUnknown(true);
            }
            const current = await api.getPoolQuestion(selected.questionId).catch(() => null);
            const detail = current ? describeSolution(current) : '';
            throw new Error(`加卷失败，${addErr.message}。${detail}`);
          }
          const uncertain = !isRejected(addErr);
          if (activePhoto) photos.patch(activePhoto.id, { status: uncertain ? 'unknown' : 'ready' });
          else setManualUnknown(uncertain);
          if (uncertain) throw new Error(`加入《${target.title}》结果未知，请先核对试卷。`);
          throw new Error(`加入《${target.title}》失败（${(addErr as Error).message || '题号冲突'}），请检查试卷和题号。`);
        }
      }
      if (!photos.isCurrent() || (activePhoto && !photos.find(activePhoto.id))) return;
      if (activePhoto) {
        URL.revokeObjectURL?.(activePhoto.previewUrl);
        // Clear selection atomically so a second tap or Enter cannot submit the next draft.
        const saved: PoolPhotoItem = { id: activePhoto.id, name: activePhoto.name, status: 'saved', previewUrl: '' };
        photos.update(photos.store.getState().items.map((item) => item.id === saved.id ? saved : item), null);
      } else {
        setManual(initialDraft());
        setManualResult(undefined);
      }
      const label = activePhoto ? `第 ${photoItems.indexOf(activePhoto) + 1} 张` : '';
      return label + actions.join('，');
    },
    onSuccess: (message) => {
      if (open && photos.isCurrent()) setReceipt(message);
    },
    onError: (err) => {
      if (open && photos.isCurrent()) setFormError(err.message);
    },
    onSettled: () => saveLock.release(),
  });

  const busy = saveMutation.isPending || saveLock.locked || photoItems.some((item) => item.status === 'saving');
  const locked = useCreatingTopic() || busy || choosing || unknown || storage === 'loading' || Boolean(activePhoto && activePhoto.status !== 'ready');
  const canSubmit = !locked && !receipt && stemLatex.trim() && (!addToPaper || target);
  const submitLabel = addToPaper ? '存入题库并加入试卷' : '存入题库';

  function retryAfterReview() {
    clearFeedback();
    if (recheck) {
      if (activePhoto) photos.patch(activePhoto.id, { status: 'ready', pooled: false, poolResult: undefined });
      else {
        setManualUnknown(false);
        setManualResult(undefined);
      }
    } else if (activePhoto) photos.patch(activePhoto.id, { status: 'ready' });
    else setManualUnknown(false);
  }

  function discardManual() {
    setManual(initialDraft());
    setManualResult(undefined);
    clearFeedback();
  }

  function submit() {
    if (saveLock.lockedRef.current || !canSubmit) return;
    clearFeedback();
    saveLock.trigger(() => saveMutation.mutate());
  }

  return {
    activePhoto, photoItems, draft, edit, pooled, poolResult, choosing, unknown, stale, recheck,
    addToPaper, readyPapers, target, paperQuestionNo, loadingPaper: targetPaperQuery.isLoading,
    formError, setFormError, receipt, clearFeedback, busy, locked, canSubmit, submitLabel,
    saving: saveMutation.isPending || saveLock.locked, lockedRef: saveLock.lockedRef,
    submit, retryAfterReview, discardManual,
  };
}
