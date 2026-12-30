import { refreshReferences } from '../libraryCache';
import { Save } from 'lucide-react';
import { PaperExportPreflightDialog } from '../PaperExportPreflightDialog';
import { Button, ModalDialog } from '@/components/ui/primitives';
import { PaperDirtyRouteBlocker } from '../../paper-builder/PaperDirtyRouteBlocker';
import { PaperSmartMergeDialog } from '../../paper-builder/PaperSmartMergeDialog';
import { PaperPhotoCaptureDialog } from '../../paper-builder/PaperPhotoCaptureDialog';
import { PaperSourceDialog } from './advanced/PaperSourceDialog';
import type { PaperWorkspaceModel } from '../PaperEditorPage';

export function EditorDialogs({ model }: { model: PaperWorkspaceModel }) {
  const { activeQ, executePendingDirtyAction, handleQuestionsMerged } = model;
  const {
    paperId, queryClient, setSelectedQid, exportingFormat, preflightDialog, setPreflightDialog,
    pendingJumpFocusRef, photoCaptureOpen, setPhotoCaptureOpen, setSelectionAnchorQid, mergeTargets,
    mergeDialogOpen, setMergeDialogOpen, pendingDirtyAction, setPendingDirtyAction, savingBeforeAction,
    setSavingBeforeAction, hasDataRouter, bypassRouteBlockerRef, activeEditorHandleRef, source,
    questions,
  } = model.data;
  const { executePaperExport, handleJumpToPreflightIssue } = model.exports;
  const { paper } = model;

  return (
    <>
      <PaperPhotoCaptureDialog
        open={photoCaptureOpen}
        onOpenChange={setPhotoCaptureOpen}
        paperId={paper.id}
        subject={paper.subject}
        existingQuestions={questions}
        onAdded={(created) => {
          void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
          void queryClient.invalidateQueries({ queryKey: ['papers'] });
          refreshReferences(queryClient);
          setSelectedQid(created.id);
          setSelectionAnchorQid(created.id);
        }}
      />

      {mergeTargets.length >= 2 && (
        <PaperSmartMergeDialog
          key={mergeTargets.map((q) => q.id).join(',')}
          open={mergeDialogOpen}
          onOpenChange={setMergeDialogOpen}
          paperId={paper.id}
          targetQuestions={mergeTargets}
          allQuestions={questions}
          onMerged={handleQuestionsMerged}
        />
      )}

      <PaperSourceDialog model={model} />
      <PaperExportPreflightDialog
        open={preflightDialog.open}
        onOpenChange={(open) =>
          setPreflightDialog((prev) => ({ ...prev, open, error: open ? prev.error : undefined }))
        }
        onCloseAutoFocus={(event) => {
          const pending = pendingJumpFocusRef.current;
          pendingJumpFocusRef.current = null;
          if (!pending) return;
          const partTarget = pending.partId
            ? (document.querySelector<HTMLElement>(
                `#part-editor-${pending.partId} textarea, #part-editor-${pending.partId} input, #part-editor-${pending.partId} button`,
              ) ?? document.getElementById(`part-editor-${pending.partId}`))
            : null;
          const outlineTarget = document.querySelector<HTMLElement>(
            '#paper-outline-tree-list button[aria-current="true"]',
          );
          const focusEl = partTarget ?? outlineTarget;
          if (focusEl && focusEl.isConnected) {
            event.preventDefault();
            focusEl.focus({ preventScroll: false });
          }
        }}
        formatLabel={preflightDialog.formatLabel}
        preflight={preflightDialog.preflight}
        exporting={Boolean(exportingFormat)}
        canRecrop={paper.pageCount > 0 && !source.unavailable}
        error={preflightDialog.error}
        onJumpToQuestion={handleJumpToPreflightIssue}
        onConfirmExport={() => {
          if (!paper) return;
          void executePaperExport(paper, preflightDialog.format, preflightDialog.showAnswers);
        }}
      />

      {/* 未保存草稿全路径保护弹窗（切题、返回列表、触发导出） */}
      <ModalDialog
        open={Boolean(pendingDirtyAction)}
        onOpenChange={(open) => {
          if (!open && !savingBeforeAction) setPendingDirtyAction(null);
        }}
        title="当前题目有未保存的修改"
        description={
          pendingDirtyAction?.kind === 'export' || pendingDirtyAction?.kind === 'open_full_latex'
            ? '当前题目尚未保存，直接查看或导出整卷将使用服务器旧版本。建议先保存并继续，或放弃当前修改。'
            : pendingDirtyAction?.kind === 'reextract_paper'
              ? '重新提取整卷将覆盖当前未保存修改。建议先保存当前题，或确认放弃修改后重新提取。'
              : '继续操作前，请选择如何处理当前题目未保存的修改。'
        }
        widthClass="max-w-md"
        footer={
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={savingBeforeAction}
              onClick={() => setPendingDirtyAction(null)}
            >
              留在当前题
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={savingBeforeAction}
              onClick={() => {
                const action = pendingDirtyAction;
                setPendingDirtyAction(null);
                activeEditorHandleRef.current?.discardDraft();
                if (action) executePendingDirtyAction(action);
              }}
            >
              放弃修改
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={savingBeforeAction}
              onClick={() => {
                const action = pendingDirtyAction;
                const handle = activeEditorHandleRef.current;
                if (!action || !handle) {
                  setPendingDirtyAction(null);
                  return;
                }
                setSavingBeforeAction(true);
                void handle
                  .saveCurrent()
                  .then(() => {
                    setPendingDirtyAction(null);
                    executePendingDirtyAction(action);
                  })
                  .catch(() => {
                    // 保存失败或触发 412 并发冲突时关闭切题确认弹窗，保留本地草稿以便用户处理
                    setPendingDirtyAction(null);
                  })
                  .finally(() => setSavingBeforeAction(false));
              }}
            >
              <Save className="h-3.5 w-3.5" />
              保存并继续
            </Button>
          </>
        }
      >
        <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
          当前正在编辑第 {activeQ?.no ?? '?'} 题，检测到尚未提交的表单改动。
        </p>
      </ModalDialog>

      {hasDataRouter && (
        <PaperDirtyRouteBlocker
          shouldBlock={() =>
            !bypassRouteBlockerRef.current && Boolean(activeEditorHandleRef.current?.isDirty())
          }
          onSaveBeforeProceed={() =>
            activeEditorHandleRef.current?.saveCurrent() ?? Promise.resolve()
          }
          activeQuestionNo={activeQ?.no ?? '?'}
        />
      )}
    </>
  );
}
