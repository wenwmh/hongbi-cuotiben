import type { useBackgroundRedraw } from '../papers/useBackgroundRedraw';
import { refreshSharedQuestion } from '../papers/libraryCache';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { FigureKind, MistakeFigureMode, OptionLayout, PaperDetail, PaperQuestion } from '@hongbi/schema';
import { type NormalizedQuestionDraft, type QuestionConflictDiffItem } from '../papers/paperQuestionDraft';
import { useToast } from '@/app/providers';

import {
  type RubricDraft,
  type PartDraft,
  hasUnsavedPartAnswers,
  toPartDrafts,
  analyzePartDrafts,
  analyzeRubricDrafts,
} from './questionFields';
import type { ActiveQuestionEditorHandle } from './PaperDirtyRouteBlocker';

export function useQuestionForm({
  focusLayout,
  redraws,
  paperId,
  pageCount,
  currentPage,
  question,
  nextQuestion,
  focusPartRequest,
  recropRequest,
  onConsumeRecropRequest,
  onDeleted,
  onStaleReload,
  onSelectQuestion,
  onRequestMerge,
  editorHandleRef,
}: {
  focusLayout: boolean;
  redraws: ReturnType<typeof useBackgroundRedraw<PaperQuestion>>;
  paperId: string;
  pageCount: number;
  currentPage: number;
  question: PaperQuestion;
  nextQuestion: PaperQuestion | null;
  focusPartRequest?: { partId: string; seq: number } | null;
  recropRequest?: {
    paperQuestionId: string;
    target: 'stem' | 'option' | 'part' | 'part_option';
    optionKey?: string;
    partId?: string;
    partNo?: string;
    seq: number;
  } | null;
  onConsumeRecropRequest?: (seq: number) => void;
  onDeleted: (questionId: string) => void;
  onStaleReload: () => Promise<void> | void;
  onSelectQuestion: (qid: string, rebuild?: boolean) => void;
  onRequestMerge: (targets: PaperQuestion[]) => void;
  editorHandleRef?: React.MutableRefObject<ActiveQuestionEditorHandle | null>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();

  // 冻结当前表单所基于的快照版本，防止切回标签页触发 usePaperEvents 重拉后静默推进 updatedAt 绕过 412 乐观锁
  const [baseQuestion, setBaseQuestion] = useState<PaperQuestion>(question);
  const baseQuestionRef = useRef<PaperQuestion>(question);
  baseQuestionRef.current = baseQuestion;

  const [no, setNo] = useState(question.no);
  const [kind, setKind] = useState<PaperQuestion['kind']>(question.kind);
  const [optionLayout, setOptionLayout] = useState<OptionLayout>(question.optionLayout ?? 'auto');
  const [maxScoreText, setMaxScoreText] = useState(String(question.maxScore));
  const [stemLatex, setStemLatex] = useState(question.stemLatex);
  const [optionsText, setOptionsText] = useState(question.optionsJson.join('\n'));
  const [answerLatex, setAnswerLatex] = useState(question.answerLatex);
  const [analysisLatex, setAnalysisLatex] = useState(question.analysisLatex);
  const [figureKind, setFigureKind] = useState<FigureKind>(question.figureKind ?? 'none');
  const [figureSvg, setFigureSvg] = useState(question.figureSvg ?? '');
  const [figureTikz, setFigureTikz] = useState(question.figureTikz ?? '');
  const [figureCaption, setFigureCaption] = useState(question.figureCaption ?? '');
  const [figureMode, setFigureMode] = useState<MistakeFigureMode>(question.figureMode ?? 'auto');
  const [kpText, setKpText] = useState(question.knowledgePoints.join(', '));
  const [partDrafts, setPartDrafts] = useState<PartDraft[]>(() => toPartDrafts(question.parts));
  const [highlightedPartId, setHighlightedPartId] = useState<string | null>(null);
  const [rubricDrafts, setRubricDrafts] = useState<RubricDraft[]>(() =>
    (question.rubric ?? []).map((item, idx) => ({
      id: item.id || `r-${idx + 1}`,
      step: item.step,
      pointsText: String(item.points),
      rule: item.rule ?? '',
    })),
  );
  const [rubricOpen, setRubricOpen] = useState<boolean>(
    () => question.kind === 'written' || (question.rubric ?? []).length > 0,
  );
  const [recropOpen, setRecropOpen] = useState(false);
  const [recropOptionTarget, setRecropOptionTarget] = useState<{
    optionKey: string;
    partId?: string;
    partNo?: string;
  } | null>(null);
  const lastRecropTargetRef = useRef<{
    optionKey: string;
    partId?: string;
    partNo?: string;
  } | null>(null);
  if (recropOptionTarget) {
    lastRecropTargetRef.current = recropOptionTarget;
  }
  const displayRecropTarget = recropOptionTarget ?? lastRecropTargetRef.current;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const pendingFocusOptKeyRef = useRef<string | null>(null);
  const latestUpdatedAtRef = useRef(question.updatedAt);
  if (question.updatedAt > latestUpdatedAtRef.current) {
    latestUpdatedAtRef.current = question.updatedAt;
  }
  const [redrawOpen, setRedrawOpen] = useState(false);
  const redrawTrigger = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const [conflictState, setConflictState] = useState<{
    remote: PaperQuestion;
    diffs: QuestionConflictDiffItem[];
    message: string;
  } | null>(null);
  const [confirmAnswerOpen, setConfirmAnswerOpen] = useState(false);
  const [reverifyNotice, setReverifyNotice] = useState<string | null>(null);
  // 同题后台可能已更新；仅提交教师亲自编辑的图字段，不能靠与最新缓存的差异推断编辑。
  const editedFigure = useRef(new Set<'figureSvg' | 'figureTikz' | 'figureCaption' | 'figureMode'>());

  const partsAnalysis = useMemo(() => analyzePartDrafts(partDrafts), [partDrafts]);
  const partAnswersDirty = hasUnsavedPartAnswers(partDrafts, baseQuestion.parts);
  const hasParts = partDrafts.length > 0;
  const isGraphicChoiceMode = kind === 'choice' && optionLayout === 'in_stem_figure';

  useEffect(() => {
    if (!focusPartRequest?.partId) return;
    setHighlightedPartId(focusPartRequest.partId);
    const el = document.getElementById(`part-editor-${focusPartRequest.partId}`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    const timer = window.setTimeout(() => setHighlightedPartId(null), 1200);
    return () => window.clearTimeout(timer);
  }, [focusPartRequest]);

  const consumedRecropSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!recropRequest || recropRequest.paperQuestionId !== question.id) return;
    if (consumedRecropSeqRef.current === recropRequest.seq) return;
    consumedRecropSeqRef.current = recropRequest.seq;
    onConsumeRecropRequest?.(recropRequest.seq);

    if (recropRequest.partId) {
      const partEl = document.getElementById(`part-editor-${recropRequest.partId}`);
      if (partEl && typeof partEl.scrollIntoView === 'function') {
        partEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      setHighlightedPartId(recropRequest.partId);
    }

    if (pageCount > 0) {
      if (
        (recropRequest.target === 'option' || recropRequest.target === 'part_option') &&
        recropRequest.optionKey
      ) {
        setRecropOptionTarget({
          optionKey: recropRequest.optionKey,
          partId: recropRequest.partId,
          partNo: recropRequest.partNo,
        });
      } else if (recropRequest.target === 'stem') {
        setRecropOpen(true);
      }
    }
  }, [recropRequest, question.id, pageCount, onConsumeRecropRequest]);

  const buildNormalizedDraft = (): NormalizedQuestionDraft => {
    const rawMaxScore = Number(maxScoreText);
    if (!Number.isFinite(rawMaxScore) || rawMaxScore < 0) {
      throw new Error('分值必须为非负数字');
    }
    if (!no.trim() || !stemLatex.trim()) {
      throw new Error('题号与题干 LaTeX 不能为空');
    }
    if (hasParts && partsAnalysis.firstError) {
      throw new Error(partsAnalysis.firstError);
    }
    const resolvedMaxScore = hasParts ? partsAnalysis.totalScore : rawMaxScore;
    const optionsJson = isGraphicChoiceMode
      ? []
      : optionsText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean);
    const knowledgePoints = kpText
      .split(/[,，、\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const rubricAnalysisNow = analyzeRubricDrafts(rubricDrafts);
    if (rubricAnalysisNow.firstError) {
      throw new Error(rubricAnalysisNow.firstError);
    }
    return {
      no: no.trim(),
      kind,
      maxScore: resolvedMaxScore,
      stemLatex: stemLatex.trim(),
      optionsJson,
      isGraphicChoiceMode,
      optionLayout: kind === 'choice' ? optionLayout : ('auto' as const),
      parts: partsAnalysis.normalized,
      answerLatex: answerLatex.trim(),
      analysisLatex: analysisLatex.trim(),
      figureSvg: figureSvg.trim() || null,
      figureTikz: figureTikz.trim() || null,
      figureCaption: figureCaption.trim() || null,
      figureMode,
      editedFigureFields: editedFigure.current,
      knowledgePoints,
      rubric: rubricAnalysisNow.normalized,
    };
  };

  const toRubricDraftsFromQuestion = (rubric?: PaperQuestion['rubric']): RubricDraft[] =>
    (rubric ?? []).map((item, idx) => ({
      id: item.id || `r-${idx + 1}`,
      step: item.step,
      pointsText: String(item.points),
      rule: item.rule ?? '',
    }));

  const syncFormToQuestionSnapshot = (snapshot: PaperQuestion) => {
    setConfirmAnswerOpen(false);
    if (snapshot.updatedAt) {
      latestUpdatedAtRef.current = snapshot.updatedAt;
    }
    baseQuestionRef.current = snapshot;
    setBaseQuestion(snapshot);
    setNo(snapshot.no);
    setKind(snapshot.kind);
    setOptionLayout(snapshot.optionLayout ?? 'auto');
    setMaxScoreText(String(snapshot.maxScore));
    setStemLatex(snapshot.stemLatex);
    setOptionsText((snapshot.optionsJson ?? []).join('\n'));
    setAnswerLatex(snapshot.answerLatex);
    setAnalysisLatex(snapshot.analysisLatex);
    editedFigure.current.clear();
    setFigureKind(snapshot.figureKind ?? 'none');
    setFigureSvg(snapshot.figureSvg ?? '');
    setFigureTikz(snapshot.figureTikz ?? '');
    setFigureCaption(snapshot.figureCaption ?? '');
    setFigureMode(snapshot.figureMode ?? 'auto');
    setKpText((snapshot.knowledgePoints ?? []).join(', '));
    setPartDrafts(toPartDrafts(snapshot.parts));
    setRubricDrafts(toRubricDraftsFromQuestion(snapshot.rubric));
  };

  const applySavedQuestion = (updated: PaperQuestion) => {
    syncFormToQuestionSnapshot(updated);
    queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) =>
      prev
        ? {
            ...prev,
            questions: prev.questions.map((q) => (q.id === updated.id ? updated : q)),
          }
        : prev,
    );
    refreshSharedQuestion(queryClient);
  };

  return {
    focusLayout, redraws, paperId, pageCount, currentPage, question, nextQuestion, onDeleted,
    onStaleReload, onSelectQuestion, onRequestMerge, editorHandleRef, queryClient, push,
    baseQuestion, setBaseQuestion, baseQuestionRef, no, setNo, kind, setKind, optionLayout,
    setOptionLayout, maxScoreText, setMaxScoreText, stemLatex, setStemLatex, optionsText,
    setOptionsText, answerLatex, setAnswerLatex, analysisLatex, setAnalysisLatex, figureKind,
    setFigureKind, figureSvg, setFigureSvg, figureTikz, setFigureTikz, figureCaption,
    setFigureCaption, figureMode, setFigureMode, kpText, setKpText, partDrafts, setPartDrafts,
    highlightedPartId, rubricDrafts, setRubricDrafts, rubricOpen, setRubricOpen, recropOpen,
    setRecropOpen, recropOptionTarget, setRecropOptionTarget, displayRecropTarget, mountedRef,
    pendingFocusOptKeyRef, latestUpdatedAtRef, redrawOpen, setRedrawOpen, redrawTrigger,
    saveButton, conflictState, setConflictState, confirmAnswerOpen, setConfirmAnswerOpen,
    reverifyNotice, setReverifyNotice, editedFigure, partsAnalysis, partAnswersDirty, hasParts, isGraphicChoiceMode,
    buildNormalizedDraft, syncFormToQuestionSnapshot, applySavedQuestion,
  };
}

export type QuestionForm = ReturnType<typeof useQuestionForm>;
