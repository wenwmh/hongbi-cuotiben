import { MessageSquarePlus, Plus, Upload } from 'lucide-react';
import type { StudentAssignmentDetailView } from '@hongbi/schema';
import { Button, FormError, Textarea, cn } from '@/components/ui/primitives';
import { RecoverableErrorCard } from '@/components/ui/recoverable-error';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import type { AssignmentUpload } from './useAssignmentUpload';
import { AssignmentFilePicker } from './AssignmentFilePicker';

export function AssignmentUploadForm({ detail, upload, isResubmitMode }: {
  detail: StudentAssignmentDetailView;
  upload: AssignmentUpload;
  isResubmitMode: boolean;
}) {
  const {
    isSubmitting, handleSubmit, triggerValidatedSubmit, uploadStage,
    uploadAbortRef, setRawSubmitConfirmMode,
  } = upload;
  const {
    draftFiles, formError, fileSummary, note, setNote, noteTextareaRef, noteFocused,
    setNoteFocused, isNoteVisible, setNoteExpanded, scanStatus, isStageBarRetreated, cameraInputRef,
  } = upload.draft;

  return (
    <section className="pt-5">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
            {isResubmitMode
              ? `重新提交答卷（第 ${(detail.submission?.revision ?? 0) + 1} 次）`
              : '拍照交作业'}
          </h2>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            保持纸面平整、四角完整入镜，可连续拍摄多页或上传 PDF
          </p>
        </div>

        <AssignmentFilePicker upload={upload} />

        {/* #132 默认折叠的可选留言（无内容时单行收拢，草稿已有留言时默认展开） */}
        <div className="border-t border-[var(--border-default)] pt-2.5">
          {!isNoteVisible && (
            <button
              type="button"
              data-slot="expand-submit-note"
              aria-expanded={false}
              disabled={isSubmitting}
              onClick={() => {
                setNoteExpanded(true);
                requestAnimationFrame(() => {
                  noteTextareaRef.current?.focus();
                });
              }}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] px-1 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)] disabled:opacity-50 cursor-pointer"
            >
              <MessageSquarePlus className="h-3.5 w-3.5 text-[var(--ink-primary)]" />
              <span>给老师留言（选填）</span>
            </button>
          )}

          <div
            data-slot="submit-note-panel"
            className={
              isNoteVisible
                ? 'space-y-1.5'
                : 'sr-only h-0 overflow-hidden pointer-events-none'
            }
          >
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="student-submit-note"
                className="block text-xs font-medium text-[var(--ink-secondary)]"
              >
                给老师留言（选填）
              </label>
              {isNoteVisible && !note.trim() && (
                <button
                  type="button"
                  onClick={() => {
                    setNoteFocused(false);
                    setNoteExpanded(false);
                  }}
                  className="inline-flex min-h-[44px] items-center px-1.5 text-[12px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  收起
                </button>
              )}
            </div>
            <Textarea
              ref={noteTextareaRef}
              id="student-submit-note"
              rows={2}
              maxLength={1000}
              tabIndex={isNoteVisible ? 0 : -1}
              disabled={isSubmitting}
              value={note}
              onFocus={() => {
                setNoteExpanded(true);
                setNoteFocused(true);
              }}
              onBlur={() => setNoteFocused(false)}
              onChange={(e) => {
                setNote(e.target.value);
                if (e.target.value) setNoteExpanded(true);
              }}
              placeholder="例如：第 14 题的第二问写了两种解法，请老师指正"
              className="rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] text-[16px] sm:text-sm"
            />
          </div>
        </div>

        {/* #132 可恢复错误卡：上传失败完整保图并支持一键重试 */}
        {formError &&
          (draftFiles.length > 0 ? (
            <RecoverableErrorCard
              compact
              title={formError}
              description={
                <>
                  已准备的文件（{fileSummary.text.replace(/^已备\s*/, '')}）
                  {note.trim() ? '与留言草稿' : ''}均完整保留，无需重新选图。
                </>
              }
              secondaryAction={{
                label: '一键重试提交',
                disabled: isSubmitting || scanStatus.scanning,
                onClick: triggerValidatedSubmit,
              }}
            />
          ) : (
            <FormError>{formError}</FormError>
          ))}

        <UploadProgressBanner
          stage={uploadStage}
          slot="student-upload-progress"
          ariaLabel="作业上传进度"
          onCancel={() => uploadAbortRef.current?.abort()}
        />

        {/* #132 阶段 1（>= 1 个文件）：吸附 StudentShell 底部导航上方的固定阶段行动栏，软键盘聚焦时自动退让 */}
        {draftFiles.length > 0 && (
          <div
            data-slot="student-submit-stage-bar"
            onMouseDown={(event) => {
              // 按钮按下到点击之间保持留言框焦点，避免操作栏提前切回固定定位。
              if (noteFocused && event.target instanceof Element && event.target.closest('button')) {
                event.preventDefault();
              }
            }}
            data-keyboard-retreated={isStageBarRetreated ? 'true' : 'false'}
            className={cn(
              'no-print transition-colors',
              isStageBarRetreated
                ? 'relative z-10 border-t border-[var(--border-default)] bg-[var(--bg-surface)] pt-3'
                : 'fixed inset-x-0 bottom-[calc(63px+env(safe-area-inset-bottom))] z-20 border-y md:border-b-0 border-[var(--border-default)] bg-[var(--bg-surface)]/96 px-3.5 py-2.5 shadow-[var(--shadow-paper)] backdrop-blur-md md:sticky md:bottom-0 md:mx-0 md:px-0 md:py-3 md:shadow-none',
            )}
          >
            <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-2.5">
              <div className="min-w-0">
                <p
                  data-slot="stage-bar-file-summary"
                  className="font-mono-data tabular-nums text-xs font-semibold text-[var(--ink-primary)]"
                >
                  {fileSummary.text}
                </p>
                <p className="hidden text-[12px] text-[var(--ink-muted)] sm:block">
                  按缩略图排列顺序提交
                </p>
              </div>

              <div className="flex flex-auto flex-wrap items-center justify-end gap-2 sm:flex-initial">
                <button
                  type="button"
                  disabled={isSubmitting || scanStatus.scanning}
                  onClick={() => cameraInputRef.current?.click()}
                  className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5 text-[var(--ink-primary)]" />
                  <span>继续拍照</span>
                </button>

                {scanStatus.scanning && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="lg"
                    disabled={isSubmitting}
                    onClick={() => setRawSubmitConfirmMode('scanning')}
                    className="min-h-[44px] shrink-0 rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium"
                  >
                    改用原图提交
                  </Button>
                )}

                <Button
                  type="submit"
                  variant="brand"
                  size="lg"
                  loading={isSubmitting}
                  disabled={isSubmitting || scanStatus.scanning}
                  className="min-h-[44px] flex-1 rounded-[4px] bg-[var(--action-primary)] px-4 text-sm font-semibold text-white hover:bg-[var(--action-primary-hover)] sm:flex-initial sm:min-w-[144px]"
                >
                  <Upload className="h-4 w-4" />
                  {scanStatus.scanning
                    ? `扫描处理中 ${scanStatus.completed}/${scanStatus.total}`
                    : uploadStage
                      ? uploadStage.phase === 'preparing'
                        ? '正在准备上传文件…'
                        : uploadStage.percent >= 100
                          ? '文件已发送，正在保存…'
                          : `正在上传 ${uploadStage.percent}%`
                      : isResubmitMode
                        ? `重新提交（第 ${(detail.submission?.revision ?? 0) + 1} 次）`
                        : '提交作业'}
                </Button>
              </div>
            </div>
          </div>
        )}
      </form>
    </section>
  );
}
