import { AssignmentStudentPreview } from '@/features/classes/AssignmentStudentPreview';
import { validateFileGroup } from '@/lib/files';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import { ListSyncError } from '@/components/ListSyncError';
import { Button, DialogActionBar, ModalDialog } from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { type CreateMode } from './createMode';
import { UploadForm } from './UploadForm';
import { AssignmentForm } from './AssignmentForm';
import type { TeacherDeskModel } from '../BatchesPage';

export function CreateDialog({ model, actions }: { model: TeacherDeskModel; actions?: React.ReactNode }) {
  const { classesQuery, papersQuery } = model.route;
  const {
    createOpen, setCreateOpen, createMode, setCreateMode, createUploadAbortRef, createUploadStage,
    createFormError, setCreateFormError, asgnSubmitLock, asgnDescription, asgnDueAtLocal,
    includeQuestions, asgnPaperId, asgnAttachments, asgnAllowResubmit, asgnFormError, setAsgnFormError,
    taskCreate, quickFiles,
  } = model.form;
  const { providersQuery, asgnTitle } = model.options;
  const { openQuickFiles } = model.entry;
  const { createBatchMutation, createAssignmentMutation, isCreateSubmitting } = model.create;
  const { closeCreateDialog, assignmentReady } = model.actions;

  return (
    <ModalDialog
      open={createOpen}
      preventClose={isCreateSubmitting}
      onOpenChange={(open) => {
        if (open) setCreateOpen(true);
        else closeCreateDialog();
      }}
      title={taskCreate ? (createMode === 'upload' ? '批全班答卷' : '布置作业') : '新建作业 / 阅卷'}
      description={
        createMode === 'upload'
          ? '由老师上传整叠扫描件或答卷照片，AI 自动完成逐题批改与全班学情诊断。'
          : '向班级学生发布在线收卷任务，学生拍照或传 PDF 交卷后统一送批、核清发还。'
      }
      widthClass="max-w-2xl"
      footer={
        <div className="w-full space-y-2.5">
          <UploadProgressBanner
            stage={createUploadStage}
            ariaLabel={createMode === 'upload' ? '参考卷上传进度' : '作业附件上传进度'}
            slot={
              createMode === 'upload'
                ? 'batch-create-upload-progress'
                : 'batch-assignment-upload-progress'
            }
            onCancel={createUploadStage ? () => createUploadAbortRef.current?.abort() : undefined}
          />
          <DialogActionBar error={createMode === 'upload' ? createFormError : asgnFormError}>
            {!createUploadStage && (
              <Button variant="secondary" disabled={isCreateSubmitting} onClick={closeCreateDialog}>
                取消
              </Button>
            )}
            {createMode === 'assignment' && !isCreateSubmitting && (
              <AssignmentStudentPreview title={asgnTitle} description={asgnDescription} due={asgnDueAtLocal}
                paperId={includeQuestions ? asgnPaperId : ''} attachments={asgnAttachments} allowResubmit={asgnAllowResubmit} />
            )}
            {createMode === 'upload' ? (
              <Button
                type="submit"
                form="create-batch-form"
                variant="primary"
                loading={createBatchMutation.isPending}
              >
                {quickFiles.length ? '创建并核对答卷' : '创建并进入阅卷'}
              </Button>
            ) : (
              <Button
                type="submit"
                form="create-assignment-form"
                variant="brand"
                disabled={!assignmentReady}
                loading={createAssignmentMutation.isPending || asgnSubmitLock.locked}
              >
                发布班级作业
              </Button>
            )}
          </DialogActionBar>
        </div>
      }
    >
      <div className="space-y-4">
        {!taskCreate && !isCreateSubmitting && actions}
        {!taskCreate && (
          <SegmentedControl<CreateMode>
            aria-label="选择收卷方式"
            value={createMode}
            onValueChange={(next) => {
              if (isCreateSubmitting) return;
              setCreateMode(next);
              setCreateFormError(undefined);
              setAsgnFormError(undefined);
            }}
            size="md"
            fullWidth
            options={[
              { value: 'upload', label: '教师传卷批改' },
              { value: 'assignment', label: '发布班级在线作业' },
            ]}
          />
        )}
        {quickFiles.length > 0 && (
          <div className="space-y-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong>学生答卷 · {quickFiles.length} 个文件，创建后逐份核对</strong>
              <Button size="sm" disabled={isCreateSubmitting} onClick={() => {
                const check = validateFileGroup(quickFiles);
                if (!check.ok) {
                  setCreateFormError(check.error);
                  return;
                }
                setCreateOpen(false);
                openQuickFiles(quickFiles, false);
              }}>改为批一份答卷</Button>
            </div>
            <p className="max-h-20 overflow-y-auto break-all text-[var(--ink-secondary)]">
              {quickFiles.map((file) => file.name).join('、')}
            </p>
          </div>
        )}

        <ListSyncError query={providersQuery} label="批改模型" />
        <ListSyncError query={papersQuery} label="试卷信息" />
        {createMode === 'upload' && <ListSyncError query={classesQuery} label="班级信息" />}
        {createMode === 'upload' ? (
            <UploadForm model={model} />
        ) : (
            <AssignmentForm model={model} />
        )}
      </div>
    </ModalDialog>
  );
}
