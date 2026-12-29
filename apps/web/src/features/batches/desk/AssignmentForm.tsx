import { AssignmentContent, AssignmentGradingHeading } from '@/features/classes/AssignmentStudentPreview';
import { Paperclip, Trash2, Upload } from 'lucide-react';
import { mergeReorderedItems, UPLOAD_LIMIT_HINT } from '@/lib/files';
import { ListSyncError } from '@/components/ListSyncError';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { Button, Field, Input, Select, Textarea } from '@/components/ui/primitives';
import { Skeleton, Switch } from '@/components/ui/controls';
import { MAX_ASSIGNMENT_ATTACHMENTS } from './createMode';
import { GradingOptions } from './GradingOptions';
import type { TeacherDeskModel } from '../BatchesPage';

export function AssignmentForm({ model }: { model: TeacherDeskModel }) {
  const { navigate, classesQuery } = model.route;
  const {
    asgnFileInputRef, setCreateOpen, asgnClassId, setAsgnClassId, setAsgnTitle, asgnDescription,
    setAsgnDescription, asgnDueAtLocal, setAsgnDueAtLocal, includeQuestions, setIncludeQuestions,
    asgnPaperId, setAsgnPaperId, asgnAttachments, setAsgnAttachments, asgnAllowResubmit,
    setAsgnAllowResubmit, asgnShowAnswers, setAsgnShowAnswers, asgnClassError, setAsgnClassError,
    asgnTitleError, setAsgnTitleError, asgnDueAtError, setAsgnDueAtError, asgnAttachmentError,
    setAsgnAttachmentError,
  } = model.form;
  const { assignmentClasses, fallbackPaper, selectedPaper, asgnTitle, asgnPapers } = model.options;
  const { isCreateSubmitting } = model.create;
  const { handlePickAsgnAttachments, assignmentReady, handleSubmitAssignment } = model.actions;

  return (
    <form id="create-assignment-form" onSubmit={handleSubmitAssignment} className="space-y-4">
      {classesQuery.isError ? (
        <ListSyncError query={classesQuery} label="班级信息" />
      ) : classesQuery.isPending ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : assignmentClasses.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-xs text-[var(--ink-primary)]">
          <span>你还没有创建班级，请先新建班级后再发布在线作业。</span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => {
              setCreateOpen(false);
              navigate('/classes');
            }}
          >
            前往新建班级 →
          </Button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field id="assignment-class" label="目标班级" required error={asgnClassError}>
            <Select
              aria-label="目标班级"
              value={asgnClassId}
              onValueChange={(val) => {
                if (selectedPaper && assignmentClasses.find((c) => c.id === val)?.ownerId !== selectedPaper.ownerId) {
                  setAsgnPaperId('');
                }
                setAsgnClassId(val);
                if (asgnClassError) setAsgnClassError(undefined);
              }}
              options={[
                { value: '', label: '请选择班级…' },
                ...assignmentClasses.map((c) => ({
                  value: c.id,
                  label: `${c.name}（${c.code}）`,
                })),
              ]}
            />
          </Field>

          <Field id="assignment-paper" label="关联题库试卷（可选）">
            <Select
              aria-label="关联题库试卷"
              value={asgnPaperId}
              onValueChange={(id) => { setAsgnPaperId(id); setIncludeQuestions(true); }}
              options={[
                { value: '', label: '不关联试卷（AI 自动识题批改）' },
                ...asgnPapers.map((p) => ({
                  value: p.id,
                  label: p.subject ? `${p.title}（${p.subject}）` : p.title,
                })),
              ]}
            />
          </Field>
        </div>
      )}

      {asgnPaperId && !assignmentReady && (
        <p role="status" className="text-xs text-[var(--ink-secondary)]">
          {fallbackPaper.isError || selectedPaper ? '请确认试卷与班级属于同一位老师，或重新选择试卷。' : '正在读取关联试卷…'}
        </p>
      )}
      <AssignmentContent paperId={asgnPaperId} include={includeQuestions} onChange={setIncludeQuestions} />
      <Field id="assignment-title" label="作业标题" required error={asgnTitleError}>
        <Input
          value={asgnTitle}
          maxLength={200}
          onChange={(e) => {
            setAsgnTitle(e.target.value);
            if (asgnTitleError) setAsgnTitleError(undefined);
          }}
          placeholder="例如：八年级数学 · 二次函数周末练习"
          autoFocus
        />
      </Field>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field id="assignment-description" label="作业要求与说明">
          <Textarea
            rows={2}
            maxLength={4000}
            value={asgnDescription}
            onChange={(e) => setAsgnDescription(e.target.value)}
            placeholder="例如：完成讲义第 1–10 题，解答题须写出完整步骤。"
            className="sm:text-xs max-sm:text-[16px]"
          />
        </Field>

        <Field
          id="assignment-due-at"
          label="截止时间（可选）"
          hint="留空表示不限截止时间，可随时手动停止收交。"
          error={asgnDueAtError}
        >
          <div className="flex items-center gap-1.5">
            <Input
              type="datetime-local"
              value={asgnDueAtLocal}
              onChange={(e) => {
                setAsgnDueAtLocal(e.target.value);
                if (asgnDueAtError) setAsgnDueAtError(undefined);
              }}
              className="font-mono-data sm:text-xs max-sm:text-[16px]"
            />
            {asgnDueAtLocal && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setAsgnDueAtLocal('');
                  setAsgnDueAtError(undefined);
                }}
              >
                清空
              </Button>
            )}
          </div>
        </Field>
      </div>

      {/* 作业题目附件 */}
      <div className="space-y-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/60 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-primary)]">
            <Paperclip className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
            <span>作业题目附件（可选）</span>
            {asgnAttachments.length > 0 && (
              <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                {asgnAttachments.length} / {MAX_ASSIGNMENT_ATTACHMENTS}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {asgnAttachments.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={isCreateSubmitting}
                onClick={() => {
                  setAsgnAttachments([]);
                  setAsgnAttachmentError(undefined);
                }}
              >
                <Trash2 className="h-3.5 w-3.5" />
                清空附件
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={isCreateSubmitting || asgnAttachments.length >= MAX_ASSIGNMENT_ATTACHMENTS}
              onClick={() => asgnFileInputRef.current?.click()}
            >
              <Upload className="h-3.5 w-3.5" />
              添加题目照片 / PDF
            </Button>
          </div>
        </div>
        <input
          ref={asgnFileInputRef}
          type="file"
          accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,application/pdf,image/jpeg,image/png,image/webp,image/heic,image/heif"
          multiple
          className="hidden"
          onChange={(e) => handlePickAsgnAttachments(e.target.files)}
        />
        {asgnAttachmentError && (
          <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
            {asgnAttachmentError}
          </p>
        )}
        <p className="text-[12px] text-[var(--ink-muted)]">{UPLOAD_LIMIT_HINT}</p>
        {asgnAttachments.length > 0 && (
          <FileThumbStrip
            files={asgnAttachments}
            disabled={isCreateSubmitting}
            onMove={(idx, delta) => {
              setAsgnAttachments((prev) => {
                const target = idx + delta;
                if (target < 0 || target >= prev.length) return prev;
                const copy = [...prev];
                const [item] = copy.splice(idx, 1);
                copy.splice(target, 0, item);
                return copy;
              });
            }}
            onReorderFiles={(ordered) =>
              setAsgnAttachments((curr) => mergeReorderedItems(curr, ordered))
            }
            onReplaceFiles={(nextFiles) => setAsgnAttachments(nextFiles)}
            onRemove={(idx) => {
              setAsgnAttachments((prev) => prev.filter((_, i) => i !== idx));
              setAsgnAttachmentError(undefined);
            }}
            enableAiSort={false}
          />
        )}
      </div>

      {/* 核心业务开关 */}
      <div className="divide-y divide-[var(--border-default)] rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5">
        <div className="flex items-center justify-between gap-4 py-3">
          <div className="min-w-0">
            <label
              htmlFor="assignment-allow-resubmit"
              className="block cursor-pointer text-xs font-medium text-[var(--ink-primary)]"
            >
              允许送批前改交
            </label>
            <p className="mt-0.5 text-[12px] text-[var(--ink-muted)]">
              学生在老师送批前可重新拍照覆盖原卷。
            </p>
          </div>
          <Switch
            id="assignment-allow-resubmit"
            checked={asgnAllowResubmit}
            onCheckedChange={setAsgnAllowResubmit}
            disabled={isCreateSubmitting}
          />
        </div>
        <div className="flex items-center justify-between gap-4 py-3">
          <div className="min-w-0">
            <label
              htmlFor="assignment-show-answers"
              className="block cursor-pointer text-xs font-medium text-[var(--ink-primary)]"
            >
              发还时向学生公开参考答案与解析
            </label>
            <p className="mt-0.5 text-[12px] text-[var(--ink-muted)]">
              关闭时发还后仅展示得分、批注与错题，不直接公开参考答案。
            </p>
          </div>
          <Switch
            id="assignment-show-answers"
            checked={asgnShowAnswers}
            onCheckedChange={setAsgnShowAnswers}
            disabled={isCreateSubmitting}
          />
        </div>
      </div>

      <AssignmentGradingHeading />
      <GradingOptions model={model} formPrefix="create-asgn" />
    </form>
  );
}
