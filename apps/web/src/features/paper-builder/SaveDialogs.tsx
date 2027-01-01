import { Save, RotateCw, Check } from 'lucide-react';
import { MathText } from '@/components/MathText';
import { Badge, Button, ModalDialog } from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/alert-dialog';

import type { QuestionEditor } from './useQuestionEditor';

export function SaveDialogs({ editor }: { editor: QuestionEditor }) {
  const {
    question, onStaleReload, push, baseQuestion, answerLatex, analysisLatex, partAnswersDirty, deleteOpen,
    setDeleteOpen, deleteError, setDeleteError, deleteVersionRef, deleteTrigger, deleteLock,
    conflictState, setConflictState, confirmAnswerOpen, setConfirmAnswerOpen, applySavedQuestion,
    saveMutation, confirmAnswerMutation, deleteMutation,
  } = editor;
  const savedAnswers = (baseQuestion.parts ?? []).filter((part) => part.answerLatex?.trim());
  const savedAnalyses = (baseQuestion.parts ?? []).filter((part) => part.analysisLatex?.trim());
  return (
    <>
      <ConfirmDialog
        open={deleteOpen}
        onCloseAutoFocus={(event) => {
          if (deleteMutation.isSuccess) return;
          const trigger = deleteTrigger.current;
          if (trigger?.isConnected && !trigger.disabled) {
            event.preventDefault();
            trigger.focus({ preventScroll: true });
          }
        }}
        onOpenChange={(v) => {
          if (!v && (deleteMutation.isPending || deleteLock.locked)) return;
          setDeleteOpen(v);
          if (!v) {
            setDeleteError(undefined);
            deleteVersionRef.current = null;
          }
        }}
        title={`从本卷移除第 ${question.no} 题？`}
        description="只移除本卷编排中的这道题及其卷内文件，题库原题和其他试卷保留。"
        confirmLabel="确认移除"
        loading={deleteMutation.isPending || deleteLock.locked}
        error={deleteError}
        onConfirm={() => {
          const expectedVersion = deleteVersionRef.current;
          if (!expectedVersion || expectedVersion !== question.updatedAt) {
            setDeleteOpen(false);
            setDeleteError(undefined);
            deleteVersionRef.current = null;
            push('本题内容已变更或已重新关联，未执行移除。正在重新加载最新题面，请核对后再决定。', 'info');
            void onStaleReload();
            return;
          }
          setDeleteError(undefined);
          deleteLock.trigger(() => deleteMutation.mutate(expectedVersion));
        }}
      />

      {/* 显式确认参考答案弹窗（与普通保存解耦） */}
      <ModalDialog
        open={confirmAnswerOpen}
        onOpenChange={setConfirmAnswerOpen}
        title={`确认第 ${baseQuestion.no} 题参考答案`}
        description="确认后将把本题参考答案来源标记为「教师审定」，后续 AI 阅卷将以该答案作为正式标准。"
        widthClass="max-w-xl"
        footer={
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={confirmAnswerMutation.isPending}
              onClick={() => setConfirmAnswerOpen(false)}
            >
              取消
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={confirmAnswerMutation.isPending}
              disabled={partAnswersDirty || saveMutation.isPending}
              onClick={editor.confirmAnswer}
            >
              <Check className="h-3.5 w-3.5" />
              确认设为教师审定答案
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-xs">
          <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 p-3">
            <div className="mb-1 text-[12px] font-medium text-[var(--ink-secondary)]">当前参考答案</div>
            <div className="text-[var(--ink-primary)] space-y-1.5">
              {answerLatex.trim() && <MathText text={answerLatex.trim()} />}
              {savedAnswers.map((part) => (
                <div key={part.id}>
                  <span className="font-mono-data font-medium text-[var(--ink-secondary)]">
                    {part.partNo}{' '}
                  </span>
                  <MathText text={part.answerLatex.trim()} />
                </div>
              ))}
              {!answerLatex.trim() && !savedAnswers.length && '（空）'}
            </div>
          </div>
          {(analysisLatex.trim() || savedAnalyses.length > 0) && (
            <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/50 p-3">
              <div className="mb-1 text-[12px] font-medium text-[var(--ink-secondary)]">当前解析</div>
              <div className="text-[var(--ink-primary)] space-y-1.5">
                {analysisLatex.trim() && <MathText text={analysisLatex.trim()} />}
                {savedAnalyses.map((part) => (
                  <div key={part.id}>
                    <span className="font-mono-data font-medium text-[var(--ink-secondary)]">
                      {part.partNo}{' '}
                    </span>
                    <MathText text={part.analysisLatex.trim()} />
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </ModalDialog>

      {/* 乐观锁并发冲突处理弹窗（保留本地草稿不清空） */}
      <ModalDialog
        open={Boolean(conflictState)}
        onOpenChange={(open) => {
          if (!open) setConflictState(null);
        }}
        title="检测到并发编辑冲突"
        description={
          conflictState?.message ||
          '该题已在其他标签页或窗口更新，本地草稿已完整保留。请核对以下差异并选择处理方式：'
        }
        widthClass="max-w-2xl"
        footer={
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={saveMutation.isPending}
              onClick={() => setConflictState(null)}
            >
              取消继续编辑
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={saveMutation.isPending}
              onClick={() => {
                if (!conflictState) return;
                const latestRemote = conflictState.remote;
                setConflictState(null);
                applySavedQuestion(latestRemote);
                void onStaleReload();
                push('已重新加载远端最新版本', 'info');
              }}
            >
              <RotateCw className="h-3.5 w-3.5" />
              重新加载远端版本
            </Button>
            <Button
              size="sm"
              variant="brand"
              loading={saveMutation.isPending}
              onClick={() => {
                if (!conflictState) return;
                editor.save(conflictState.remote);
              }}
            >
              <Save className="h-3.5 w-3.5" />
              以本地草稿覆盖提交
            </Button>
          </>
        }
      >
        <div className="space-y-2.5 text-xs">
          <p className="text-[var(--ink-secondary)]">
            远端更新时间：
            <span className="font-mono-data text-[var(--ink-primary)]">
              {conflictState?.remote.updatedAt || '未知'}
            </span>
          </p>
          {conflictState && conflictState.diffs.length > 0 ? (
            <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
              {conflictState.diffs.map((diff) => (
                <div
                  key={diff.field}
                  data-slot="conflict-diff-item"
                  className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/60 p-2.5 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--ink-primary)]">{diff.label}</span>
                    {diff.remoteChangedFromBase && <Badge tone="review">远端已修改</Badge>}
                  </div>
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    <div className="rounded bg-[var(--bg-surface)] px-2 py-1">
                      <div className="text-[12px] text-[var(--ink-muted)]">远端最新</div>
                      <div className="break-words text-[var(--ink-primary)]">{diff.remoteSummary}</div>
                    </div>
                    <div className="rounded bg-[var(--brand-tint)]/60 px-2 py-1">
                      <div className="text-[12px] text-[var(--brand-ink)]">本地草稿</div>
                      <div className="break-words text-[var(--ink-primary)]">{diff.localSummary}</div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/60 p-3 text-[var(--ink-secondary)]">
              远端版本时间已更新，建议先重新加载远端版本确认后再保存。
            </p>
          )}
        </div>
      </ModalDialog>
    </>
  );
}
