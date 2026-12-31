import './editor/editor.css';
import { refreshReferences } from './libraryCache';
import type { PaperDetail, PaperQuestion } from '@hongbi/schema';
import { DOCX_MIME } from '@hongbi/schema';
import { RotateCw, AlertCircle } from 'lucide-react';
import { api } from '@/lib/api';
import { formatScore, getPaperStatusMeta } from '@/lib/format';
import { Button, EmptyState, Spinner } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { SOLID_FOCUS_RING } from '../paper-builder/editorFocus';
import { type PendingPaperDirtyAction } from './editor/dirtyAction';
import { resolveQuestionSourcePage } from './editor/sourcePage';
import { PaperHeader } from './editor/PaperHeader';
import { PaperStage } from './editor/PaperStage';
import { EditorDialogs } from './editor/EditorDialogs';
import { usePaperSession } from './editor/usePaperSession';
import { usePaperExport } from './editor/usePaperExport';
import { usePaperOutline } from './editor/usePaperOutline';
import { usePaperMutations } from './editor/usePaperMutations';

function usePaperWorkspace() {
  const data = usePaperSession();
  const outlineState = usePaperOutline(data);
  const exports = usePaperExport(data, outlineState);
  const mutations = usePaperMutations(data);
  return { data, exports, outlineState, mutations };
}

function preparePaperWorkspace(state: ReturnType<typeof usePaperWorkspace>, paper: PaperDetail) {
  const {
    paperId, navigate, queryClient, push, addQuestionLock, selectedQid, setSelectedQid,
    setFocusPartRequest, setEditorRevision, setShowFullLatex, setCopiedTex, setPhotoCaptureOpen,
    setMobileOutlineOpen, multiSelectMode, setMultiSelectMode, setSelectedQids, selectionAnchorQid,
    setSelectionAnchorQid, setMergeTargets, setMergeDialogOpen, setPendingDirtyAction,
    bypassRouteBlockerRef, activeEditorHandleRef, page, setPage, showSourceViewer, questions,
  } = state.data;
  const { executePaperExport, handleRequestPaperExport } = state.exports;
  const { addQuestionMutation, retryMutation } = state.mutations;
  const meta = getPaperStatusMeta(paper.status);
  const progressText = paper.progressText
    ?.replace(/\bLaTeX\b/gi, '数学公式')
    .replace(/\bRubric\b/gi, '评分细则')
    .replace(/\b(?:SVG|TikZ|SceneGraph)\b(?:\s*源码)?/gi, '规范配图');
  const activeQ = questions.find((q) => q.id === selectedQid) ?? questions[0] ?? null;
  const pageUrl = paper.pageCount > 0 ? api.paperPageUrl(paper.id, page, 'full') : null;
  const hasSourceFiles = (paper.sourceFiles?.length ?? 0) > 0;
  const isDocxOnly =
    hasSourceFiles &&
    paper.sourceFiles.every((f) => f.mime === DOCX_MIME) &&
    paper.pageCount === 0;
  const isSourceLessPaper =
    paper.status === 'done' && paper.pageCount === 0 && !hasSourceFiles;
  const hasVisualSourcePanel = !isDocxOnly && !isSourceLessPaper;
  const isSourceRenderFailed =
    hasVisualSourcePanel && paper.status === 'done' && paper.pageCount === 0;
  const effectiveShowSourceViewer = hasVisualSourcePanel && showSourceViewer;

  const performOutlineQuestionClick = (qid: string, shiftKey: boolean) => {
    setFocusPartRequest(null);
    if (shiftKey && questions.length > 1) {
      const validAnchorId =
        selectionAnchorQid && questions.some((q) => q.id === selectionAnchorQid)
          ? selectionAnchorQid
          : (activeQ?.id ?? qid);
      const anchorIdx = questions.findIndex((q) => q.id === validAnchorId);
      const targetIdx = questions.findIndex((q) => q.id === qid);
      if (anchorIdx >= 0 && targetIdx >= 0) {
        const start = Math.min(anchorIdx, targetIdx);
        const end = Math.max(anchorIdx, targetIdx);
        const rangeIds = questions.slice(start, end + 1).map((q) => q.id);
        setMultiSelectMode(true);
        setMobileOutlineOpen(true);
        setSelectedQids(rangeIds);
        setSelectedQid(qid);
        setSelectionAnchorQid(validAnchorId);
        return;
      }
    }
    if (multiSelectMode) {
      setSelectedQids((prev) =>
        prev.includes(qid) ? prev.filter((id) => id !== qid) : [...prev, qid],
      );
      setSelectionAnchorQid(qid);
      setSelectedQid(qid);
      return;
    }
    setSelectedQid(qid);
    setSelectionAnchorQid(qid);
    const nextPage = resolveQuestionSourcePage(questions, qid, paper.pageCount);
    if (nextPage !== null && nextPage !== page) setPage(nextPage);
  };

  const executePendingDirtyAction = (action: PendingPaperDirtyAction) => {
    if (action.kind === 'split_question' || action.kind === 'batch_taxonomy') return action.open();
    if (action.kind === 'select_question') {
      performOutlineQuestionClick(action.qid, action.shiftKey);
      if (action.focusPartId) {
        const targetPartId = action.focusPartId;
        setFocusPartRequest((prev) => ({
          partId: targetPartId,
          seq: (prev?.seq ?? 0) + 1,
        }));
      }
      return;
    }
    if (action.kind === 'navigate') {
      bypassRouteBlockerRef.current = true;
      navigate(action.to);
      queueMicrotask(() => {
        bypassRouteBlockerRef.current = false;
      });
      return;
    }
    if (action.kind === 'add_question') {
      addQuestionLock.trigger(() => addQuestionMutation.mutate());
      return;
    }
    if (action.kind === 'open_photo_capture') {
      setPhotoCaptureOpen(true);
      return;
    }
    if (action.kind === 'reextract_paper') {
      retryMutation.mutate();
      return;
    }
    if (action.kind === 'open_full_latex') {
      setShowFullLatex(true);
      return;
    }
    if (action.exportKind === 'json') {
      void executePaperExport(paper, 'json', action.showAnswers);
    } else {
      void handleRequestPaperExport(action.exportKind, { showAnswers: action.showAnswers });
    }
  };

  const guardDirtyAction = (action: PendingPaperDirtyAction) => {
    if (activeEditorHandleRef.current?.isDirty()) {
      setPendingDirtyAction(action);
      return;
    }
    executePendingDirtyAction(action);
  };

  const openSmartMerge = (targets: PaperQuestion[]) => {
    if (targets.length < 2) return;
    const handle = activeEditorHandleRef.current;
    if (handle && targets.some((q) => q.id === handle.questionId) && handle.isDirty()) {
      void handle
        .saveBeforeMerge()
        .then((savedQuestion) => {
          const updatedTargets = targets.map((q) =>
            q.id === savedQuestion.id ? savedQuestion : q,
          );
          setMergeTargets(updatedTargets);
          setMergeDialogOpen(true);
        })
        .catch(() => {
          // saveMutation 已弹出具体错误提示，阻止打开合并弹窗以免静默丢失未保存改动
        });
      return;
    }
    setMergeTargets(targets);
    setMergeDialogOpen(true);
  };

  const clearMultiSelect = () => {
    setMultiSelectMode(false);
    setSelectedQids([]);
  };

  const handleOutlineQuestionClick = (qid: string, shiftKey: boolean) => {
    if (qid !== activeQ?.id && activeEditorHandleRef.current?.isDirty()) {
      setPendingDirtyAction({ kind: 'select_question', qid, shiftKey });
      return;
    }
    performOutlineQuestionClick(qid, shiftKey);
  };

  const toggleGroupSelection = (groupChildIds: string[]) => {
    setSelectedQids((prev) => {
      const prevSet = new Set(prev);
      const allSelected = groupChildIds.every((id) => prevSet.has(id));
      if (allSelected) {
        return prev.filter((id) => !groupChildIds.includes(id));
      }
      const merged = [...prev];
      for (const id of groupChildIds) {
        if (!prevSet.has(id)) merged.push(id);
      }
      return merged;
    });
    if (groupChildIds[0]) setSelectionAnchorQid(groupChildIds[0]);
  };

  const handleQuestionsMerged = (merged: PaperQuestion, mergedIds: string[]) => {
    const removedSet = new Set(mergedIds.filter((id) => id !== merged.id));
    queryClient.setQueryData<PaperDetail>(['paper', paperId], (prev) => {
      if (!prev) return prev;
      const nextQuestions = prev.questions
        .filter((q) => !removedSet.has(q.id))
        .map((q) => (q.id === merged.id ? merged : q))
        .map((q, orderIndex) => ({ ...q, orderIndex }));
      return { ...prev, questions: nextQuestions };
    });
    clearMultiSelect();
    setSelectedQid(merged.id);
    setSelectionAnchorQid(merged.id);
    setEditorRevision((v) => v + 1);
    void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
    void queryClient.invalidateQueries({ queryKey: ['papers'] });
    refreshReferences(queryClient);
    push(`已将 ${mergedIds.length} 道题合并为第 ${merged.no} 题（${formatScore(merged.maxScore)} 分）`, 'success');
  };

  const copyFullLatex = async () => {
    try {
      await navigator.clipboard.writeText(paper.fullLatex);
      setCopiedTex(true);
      push('已复制整卷 LaTeX 源码', 'success');
      setTimeout(() => setCopiedTex(false), 2000);
    } catch {
      push('复制失败，请手动全选复制', 'error');
    }
  };

  return {
    ...state, paper, meta, progressText, activeQ, pageUrl, isDocxOnly, hasVisualSourcePanel, isSourceRenderFailed,
    effectiveShowSourceViewer, executePendingDirtyAction, guardDirtyAction, openSmartMerge,
    clearMultiSelect, handleOutlineQuestionClick, toggleGroupSelection, handleQuestionsMerged,
    copyFullLatex,
  };
}

export type PaperWorkspaceModel = ReturnType<typeof preparePaperWorkspace>;

export function PaperEditorPage() {
  const state = usePaperWorkspace();
  const { papersPath, navigate, paperQuery, paper } = state.data;
  if (paperQuery.isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[var(--ink-muted)]">
        <Spinner className="mr-2" />
        正在载入试卷校对台…
      </div>
    );
  }

  if (paperQuery.isError || !paper) {
    return (
      <div className="p-8">
        <EmptyState
          icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-wrong)]" />}
          title="无法加载试卷"
          description={(paperQuery.error as Error)?.message ?? '试卷不存在'}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                variant="primary"
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                onClick={() => void paperQuery.refetch()}
              >
                <RotateCw className="h-3.5 w-3.5" />
                重新加载
              </Button>
              <Button
                variant="secondary"
                className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                onClick={() => navigate(papersPath)}
              >
                返回试卷
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  const model = preparePaperWorkspace(state, paper);
  return (
    <div className="paper-editor flex h-full flex-col overflow-hidden">
      <PaperHeader model={model} />
      <PaperStage model={model} />
      <EditorDialogs model={model} />
    </div>
  );
}
