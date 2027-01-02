import { AssignmentContent, AssignmentGradingHeading, AssignmentStudentPreview } from '@/features/classes/AssignmentStudentPreview';
import { RuleChoice } from '@/features/settings/RuleChoice';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Paperclip, SlidersHorizontal, Trash2, Upload } from 'lucide-react';
import type { Paper } from '@hongbi/schema';
import { api } from '@/lib/api';
import {
  assignmentsApi,
  type AssignmentDetailView,
  type AssignmentStatus,
  type CreateAssignmentInput,
  type UpdateAssignmentInput,
} from '@/lib/assignmentsApi';
import { mergeReorderedItems, UPLOAD_LIMIT_HINT, validateIncomingFiles } from '@/lib/files';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { StaleSessionError } from '@/lib/sessionChanges';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import type { UploadProgressStage } from '@/components/UploadProgressBanner';
import {
  buildPromptSelectOptions,
  filterTemplatesForOwner,
  resolveEffectiveDefaultPromptId,
} from '@/lib/prompts';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { Checkbox, Switch } from '@/components/ui/controls';
import {
  Button,
  DialogActionBar,
  Field,
  Input,
  ModalDialog,
  Select,
  Textarea,
} from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useToast } from '@/app/providers';

const MAX_ASSIGNMENT_ATTACHMENTS = 20;

export function isoToLocalDateTimeInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function localDateTimeInputToIso(raw: string): string | null | 'invalid' {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return 'invalid';
  return d.toISOString();
}

interface AssignmentFormModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: 'create' | 'edit';
  classId: string;
  classOwnerId: string;
  className: string;
  initialAssignment?: AssignmentDetailView | null;
  papers: Paper[];
  onSaved?: (assignment: AssignmentDetailView) => void;
}

export function AssignmentFormModal({
  open,
  onOpenChange,
  mode,
  classId,
  classOwnerId,
  className,
  initialAssignment,
  papers,
  onSaved,
}: AssignmentFormModalProps) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const submitLock = useSubmitLock();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const [uploadStage, setUploadStage] = useState<UploadProgressStage | null>(null);

  useEffect(() => () => {
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
  }, []);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [dueAtLocal, setDueAtLocal] = useState('');
  const [includeQuestions, setIncludeQuestions] = useState(true);
  const [paperId, setPaperId] = useState('');
  const [attachmentFiles, setAttachmentFiles] = useState<File[]>([]);
  const [allowResubmit, setAllowResubmit] = useState(true);
  const [showAnswers, setShowAnswers] = useState(false);
  const [status, setStatus] = useState<AssignmentStatus>('open');

  // 可折叠批改口径/模型区（仅发布时）
  const [gradingOptionsOpen, setGradingOptionsOpen] = useState(false);
  const [providerId, setProviderId] = useState('');
  const [promptTemplateOverride, setPromptTemplateOverride] = useState<string | null>(null);
  const [highResOverride, setHighResOverride] = useState<boolean | null>(null);
  const [solveBeforeGradeOverride, setSolveBeforeGradeOverride] = useState<boolean | null>(null);
  const [recheckModeOverride, setRecheckModeOverride] = useState<'off' | 'smart' | null>(null);
  const [instructions, setInstructions] = useState('');
  const [referenceText, setReferenceText] = useState('');

  const [titleError, setTitleError] = useState<string>();
  const [dueAtError, setDueAtError] = useState<string>();
  const [attachmentError, setAttachmentError] = useState<string>();
  const [formError, setFormError] = useState<string>();

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const me = meQuery.data;
  const viewer = { userId: me?.id, role: me?.role };
  const providersQuery = useQuery({ queryKey: ['providers', viewer], queryFn: api.listProviders, enabled: open && mode === 'create' });
  const gradeTemplatesQuery = useQuery({ queryKey: ['prompt-templates', 'grade', viewer], queryFn: () => api.listPromptTemplates('grade'), enabled: open && mode === 'create' });
  const assigningForAnother = Boolean(classOwnerId && me?.id && classOwnerId !== me.id);
  const ownerPrefs = assigningForAnother ? undefined : me?.prefs;
  const usablePapers = useMemo(
    () => papers.filter((p) => p.status === 'done' && p.ownerId === classOwnerId),
    [papers, classOwnerId],
  );
  const usableProviders = useMemo(
    () => (providersQuery.data ?? []).filter((p) => p.ownerId === classOwnerId || p.shared),
    [providersQuery.data, classOwnerId],
  );
  const gradeTemplates = useMemo(
    () => filterTemplatesForOwner(gradeTemplatesQuery.data ?? [], classOwnerId),
    [gradeTemplatesQuery.data, classOwnerId],
  );
  const gradeTemplatesLoadState = gradeTemplatesQuery.isLoading ? 'loading' : gradeTemplatesQuery.isError ? 'error' : 'ready';
  const effectiveDefaultGradeId = useMemo(
    () => resolveEffectiveDefaultPromptId('grade', ownerPrefs, gradeTemplates),
    [ownerPrefs, gradeTemplates],
  );
  const promptTemplateId = assigningForAnother ? promptTemplateOverride ?? undefined : promptTemplateOverride ?? effectiveDefaultGradeId;
  const highRes = highResOverride ?? Boolean(ownerPrefs?.defaultHighRes);
  const hasGroundTruth = Boolean(paperId) || referenceText.trim() !== '';
  const solveBeforeGrade = solveBeforeGradeOverride ?? (Boolean(ownerPrefs?.defaultSolveBeforeGrade) || !hasGroundTruth);
  const recheckMode: 'off' | 'smart' = recheckModeOverride ?? (ownerPrefs?.defaultRecheckMode === 'off' ? 'off' : 'smart');

  const promptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        gradeTemplates,
        'grade',
        assigningForAnother ? undefined : effectiveDefaultGradeId,
        assigningForAnother ? '沿用任课教师的批改要求' : undefined,
        promptTemplateId,
        gradeTemplatesLoadState,
      ),
    [gradeTemplates, effectiveDefaultGradeId, promptTemplateId, gradeTemplatesLoadState, assigningForAnother],
  );

  // 打开弹窗时初始化表单
  useEffect(() => {
    if (!open) return;
    setTitleError(undefined);
    setDueAtError(undefined);
    setAttachmentError(undefined);
    setFormError(undefined);

    if (mode === 'edit' && initialAssignment) {
      setTitle(initialAssignment.title);
      setDescription(initialAssignment.description);
      setDueAtLocal(isoToLocalDateTimeInput(initialAssignment.dueAt));
      setAllowResubmit(initialAssignment.allowResubmit);
      setShowAnswers(initialAssignment.showAnswers);
      setStatus(initialAssignment.status);
    } else {
      setTitle('');
      setDescription('');
      setDueAtLocal('');
      setPaperId('');
      setIncludeQuestions(true);
      setAttachmentFiles([]);
      setAllowResubmit(true);
      setShowAnswers(false);
      setStatus('open');
      setGradingOptionsOpen(false);
      setProviderId('');
      setPromptTemplateOverride(null);
      setHighResOverride(null);
      setSolveBeforeGradeOverride(null);
      setRecheckModeOverride(null);
      setInstructions('');
      setReferenceText('');
    }
  }, [open, mode, initialAssignment]);

  const createMutation = useMutation({
    mutationFn: async (payload: {
      base: Omit<CreateAssignmentInput, 'attachments'>;
      files: File[];
    }) => {
      if (payload.files.length > 0) {
        uploadAbortRef.current?.abort();
        const controller = new AbortController();
        uploadAbortRef.current = controller;
        setUploadStage({ phase: 'preparing', done: 0, total: payload.files.length });
        const attachments = await prepareMultipartFiles(payload.files, {
          maxFiles: MAX_ASSIGNMENT_ATTACHMENTS,
          signal: controller.signal,
          onProgress: (done, total) => setUploadStage({ phase: 'preparing', done, total }),
        });
        if (controller.signal.aborted) throw new Error('上传已取消');
        setUploadStage({ phase: 'uploading', percent: 0 });
        return assignmentsApi.createAssignment(
          {
            ...payload.base,
            attachments,
          },
          {
            signal: controller.signal,
            onProgress: (percent) => setUploadStage({ phase: 'uploading', percent }),
          },
        );
      }
      return assignmentsApi.createAssignment({
        ...payload.base,
        attachments: [],
      });
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['batch', created.batchId] });
      queryClient.setQueryData(['assignment', created.id], created);
      onOpenChange(false);
      onSaved?.(created);
      push(`已发布班级作业「${created.title}」`, 'success');
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setFormError((err as Error).message);
    },
    onSettled: () => {
      uploadAbortRef.current = null;
      setUploadStage(null);
      submitLock.release();
    },
  });

  const updateMutation = useMutation({
    mutationFn: (payload: { id: string; body: UpdateAssignmentInput }) =>
      assignmentsApi.updateAssignment(payload.id, payload.body),
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['batch', updated.batchId] });
      queryClient.setQueryData(['assignment', updated.id], updated);
      onOpenChange(false);
      onSaved?.(updated);
      push(`已更新作业「${updated.title}」`, 'success');
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setFormError((err as Error).message);
    },
    onSettled: () => submitLock.release(),
  });

  const isPending = createMutation.isPending || updateMutation.isPending || submitLock.locked;

  const handlePickAttachments = (rawList: FileList | null) => {
    if (!rawList || rawList.length === 0) return;
    const { valid, error } = validateIncomingFiles(Array.from(rawList), attachmentFiles, {
      maxFiles: MAX_ASSIGNMENT_ATTACHMENTS,
    });
    setAttachmentError(error);
    if (valid.length > 0) {
      setAttachmentFiles((prev) => [...prev, ...valid]);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleMoveAttachment = (idx: number, delta: -1 | 1) => {
    setAttachmentFiles((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const handleRemoveAttachment = (idx: number) => {
    setAttachmentFiles((prev) => prev.filter((_, i) => i !== idx));
    setAttachmentError(undefined);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (submitLock.lockedRef.current) return;

    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setTitleError('请填写作业标题');
      setFormError(undefined);
      window.setTimeout(() => document.getElementById('assignment-title')?.focus(), 0);
      return;
    }

    const dueAtIso = localDateTimeInputToIso(dueAtLocal);
    if (dueAtIso === 'invalid') {
      setDueAtError('截止时间格式无效，请重新选择');
      setFormError(undefined);
      window.setTimeout(() => document.getElementById('assignment-due-at')?.focus(), 0);
      return;
    }

    setTitleError(undefined);
    setDueAtError(undefined);
    setAttachmentError(undefined);
    setFormError(undefined);

    if (mode === 'edit' && initialAssignment) {
      const patch: UpdateAssignmentInput = {
        title: trimmedTitle,
        description: description.trim(),
        dueAt: dueAtIso,
        allowResubmit,
        showAnswers,
        status,
      };
      submitLock.trigger(() => updateMutation.mutate({ id: initialAssignment.id, body: patch }));
      return;
    }

    const omitPrompt = promptTemplateOverride === null || (assigningForAnother && !promptTemplateOverride);
    const base: Omit<CreateAssignmentInput, 'attachments'> = {
      classId,
      title: trimmedTitle,
      description: description.trim(),
      dueAt: dueAtIso,
      allowResubmit,
      showAnswers,
      paperId: paperId || null,
      ...(paperId ? { includePaperQuestions: includeQuestions } : {}),
      providerId: providerId || null,
      ...(omitPrompt ? {} : { promptTemplateId: promptTemplateId || null }),
      ...(highResOverride === null ? {} : { highRes }),
      ...(solveBeforeGradeOverride === null ? {} : { solveBeforeGrade }),
      ...(recheckModeOverride === null ? {} : { recheckMode }),
      referenceText: referenceText.trim(),
      instructions: instructions.trim(),
    };
    submitLock.trigger(() => createMutation.mutate({ base, files: attachmentFiles }));
  };

  const formId = mode === 'edit' ? 'edit-assignment-form' : 'create-assignment-form';

  return (
    <ModalDialog
      open={open}
      preventClose={isPending}
      onOpenChange={(next) => {
        if (!next && isPending) return;
        onOpenChange(next);
      }}
      title={mode === 'edit' ? '编辑作业信息' : `发布班级作业 · ${className}`}
      description={
        mode === 'edit'
          ? '调整作业说明、截止时间、收交状态或发还后是否公开答案。'
          : '发布后学生可在学生端直接拍照或上传 PDF 交卷，老师一键批量送批并核对发还。'
      }
      widthClass="max-w-2xl"
      footer={
        <div className="w-full space-y-2.5">
          <UploadProgressBanner
            stage={uploadStage}
            ariaLabel="作业附件上传进度"
            slot="assignment-upload-progress"
            onCancel={uploadStage ? () => uploadAbortRef.current?.abort() : undefined}
          />
          <DialogActionBar error={formError}>
            {!uploadStage && (
              <Button
                type="button"
                variant="secondary"
                disabled={isPending}
                onClick={() => onOpenChange(false)}
              >
                取消
              </Button>
            )}
            {mode === 'create' && !isPending && (
              <AssignmentStudentPreview title={title} description={description} due={dueAtLocal}
                paperId={includeQuestions ? paperId : ''} attachments={attachmentFiles} allowResubmit={allowResubmit} />
            )}
            <Button
              type="submit"
              form={formId}
              variant={mode === 'edit' ? 'primary' : 'brand'}
              loading={isPending}
            >
              {mode === 'edit' ? '保存修改' : '发布班级作业'}
            </Button>
          </DialogActionBar>
        </div>
      }
    >
      <form id={formId} onSubmit={handleSubmit} className="space-y-4">
        <Field id="assignment-title" label="作业标题" required error={titleError}>
          <Input
            value={title}
            maxLength={200}
            onChange={(e) => {
              setTitle(e.target.value);
              if (titleError) setTitleError(undefined);
            }}
            placeholder="例如：八年级数学 · 二次函数周末练习"
            autoFocus
          />
        </Field>

        <Field id="assignment-description" label="作业要求与说明">
          <Textarea
            rows={3}
            maxLength={4000}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="例如：完成讲义第 1–10 题，解答题须写出完整步骤，拍照保持光线清晰。"
            className="sm:text-xs max-sm:text-[16px]"
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            id="assignment-due-at"
            label="截止时间（可选）"
            hint="留空表示不限截止时间，可随时手动停止收交。"
            error={dueAtError}
          >
            <div className="flex items-center gap-1.5">
              <Input
                type="datetime-local"
                value={dueAtLocal}
                onChange={(e) => {
                  setDueAtLocal(e.target.value);
                  if (dueAtError) setDueAtError(undefined);
                }}
                className="font-mono-data sm:text-xs max-sm:text-[16px]"
              />
              {dueAtLocal && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setDueAtLocal('');
                    setDueAtError(undefined);
                  }}
                >
                  清空
                </Button>
              )}
            </div>
          </Field>

          {mode === 'create' ? (
            <Field
              id="assignment-paper"
              label="关联试卷库试卷（可选）"
              hint="关联后按试卷标准题干、满分与参考答案精准批改。"
            >
              <Select
                value={paperId}
                onValueChange={(id) => { setPaperId(id); setIncludeQuestions(true); }}
                options={[
                  { value: '', label: '不关联试卷（AI 自动识题批改）' },
                  ...usablePapers.map((p) => ({
                    value: p.id,
                    label: p.subject ? `${p.title}（${p.subject}）` : p.title,
                  })),
                ]}
              />
            </Field>
          ) : (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-[var(--ink-secondary)]">收交状态</span>
              <SegmentedControl<AssignmentStatus>
                aria-label="作业收交状态"
                value={status}
                onValueChange={setStatus}
                size="md"
                fullWidth
                options={[
                  { value: 'open', label: '收交中' },
                  { value: 'closed', label: '已截止' },
                ]}
              />
            </div>
          )}
        </div>

        {mode === 'create' && (
          <AssignmentContent paperId={paperId} include={includeQuestions} onChange={setIncludeQuestions} />
        )}
        {/* 作业题目附件（发布时） */}
        {mode === 'create' && (
          <div className="space-y-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/65 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-primary)]">
                <Paperclip className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                <span>作业题目附件（可选）</span>
                {attachmentFiles.length > 0 && (
                  <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                    {attachmentFiles.length} / {MAX_ASSIGNMENT_ATTACHMENTS}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {attachmentFiles.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={isPending}
                    onClick={() => {
                      setAttachmentFiles([]);
                      setAttachmentError(undefined);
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
                  disabled={isPending || attachmentFiles.length >= MAX_ASSIGNMENT_ATTACHMENTS}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload className="h-3.5 w-3.5" />
                  添加题目照片 / PDF
                </Button>
              </div>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,application/pdf,image/jpeg,image/png,image/webp,image/heic,image/heif"
              multiple
              className="hidden"
              onChange={(e) => handlePickAttachments(e.target.files)}
            />
            <p className="text-[11px] text-[var(--ink-muted)]">
              支持 JPG / PNG / WebP / HEIC / PDF（{UPLOAD_LIMIT_HINT}），学生打开作业详情即可直接查看或下载题面。
            </p>
            {attachmentError && (
              <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
                {attachmentError}
              </p>
            )}
            {attachmentFiles.length > 0 && (
              <FileThumbStrip
                files={attachmentFiles}
                disabled={isPending}
                onMove={handleMoveAttachment}
                onReorderFiles={(ordered) =>
                  setAttachmentFiles((curr) => mergeReorderedItems(curr, ordered))
                }
                onReplaceFiles={(nextFiles) => setAttachmentFiles(nextFiles)}
                onRemove={handleRemoveAttachment}
                enableAiSort={false}
              />
            )}
          </div>
        )}

        {/* 两枚核心业务开关 */}
        <div className="space-y-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <label
                htmlFor="assignment-allow-resubmit"
                className="block cursor-pointer text-xs font-medium text-[var(--ink-primary)]"
              >
                允许送批前改交
              </label>
              <p className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                开启后，学生在老师送批前可重新拍照覆盖原卷，并记录改交版本。
              </p>
            </div>
            <Switch
              id="assignment-allow-resubmit"
              checked={allowResubmit}
              onCheckedChange={setAllowResubmit}
              disabled={isPending}
            />
          </div>
          <div className="h-px bg-[var(--border-default)]" />
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <label
                htmlFor="assignment-show-answers"
                className="block cursor-pointer text-xs font-medium text-[var(--ink-primary)]"
              >
                发还时向学生公开参考答案与解析
              </label>
              <p className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                关闭时学生发还后仅查看得分、批注与错题，不直接展示参考答案与解析。
              </p>
            </div>
            <Switch
              id="assignment-show-answers"
              checked={showAnswers}
              onCheckedChange={setShowAnswers}
              disabled={isPending}
            />
          </div>
        </div>

        {mode === 'create' && <AssignmentGradingHeading />}
        {/* 可折叠批改口径与模型设置（发布时） */}
        {mode === 'create' && (
          <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/50">
            <button
              type="button"
              aria-expanded={gradingOptionsOpen}
              onClick={() => setGradingOptionsOpen((v) => !v)}
              className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              <span className="flex items-center gap-1.5">
                <SlidersHorizontal className="h-3.5 w-3.5" />
                本次批改 · {gradeTemplatesQuery.isError ? '要求加载失败，请展开重试' : gradeTemplates.find((t) => t.id === promptTemplateId)?.name ?? '沿用教学偏好'}
              </span>
              {gradingOptionsOpen ? (
                <ChevronDown className="h-4 w-4 text-[var(--ink-muted)]" />
              ) : (
                <ChevronRight className="h-4 w-4 text-[var(--ink-muted)]" />
              )}
            </button>
            {gradingOptionsOpen && (
              <div className="space-y-3.5 border-t border-[var(--border-default)] px-3.5 py-3.5">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field id="assignment-provider" label="批改模型">
                    <Select
                      value={providerId}
                      onValueChange={setProviderId}
                      options={[
                        { value: '', label: '跟随系统默认模型' },
                        ...usableProviders.map((p) => ({
                          value: p.id,
                          label: `${p.name}（${p.model}）`,
                        })),
                      ]}
                    />
                  </Field>
                  <Field id="assignment-prompt-template" label="批改要求">
                    <Select
                      value={promptTemplateId}
                      onValueChange={(v) => setPromptTemplateOverride(v || null)}
                      options={promptOptions}
                    />
                  </Field>
                </div>

                {gradeTemplatesQuery.isError && (
                  <Button type="button" size="sm" variant="secondary" onClick={() => void gradeTemplatesQuery.refetch()}>重新读取批改要求</Button>
                )}
                <RuleChoice
                  templates={gradeTemplates}
                  selectedId={promptTemplateId}
                  defaultId={effectiveDefaultGradeId}
                  onSelect={setPromptTemplateOverride}
                  disabled={isPending}
                />

                <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-[var(--ink-secondary)]">
                  <label className="inline-flex cursor-pointer items-center gap-2">
                    <Checkbox
                      checked={highRes}
                      onCheckedChange={(checked) => setHighResOverride(checked === true)}
                    />
                    <span>高清原卷识别</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-2">
                    <Checkbox
                      checked={solveBeforeGrade}
                      onCheckedChange={(checked) => setSolveBeforeGradeOverride(checked === true)}
                    />
                    <span>先独立求解，再统一评分</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-2">
                    <Checkbox
                      checked={recheckMode === 'smart'}
                      onCheckedChange={(checked) =>
                        setRecheckModeOverride(checked === true ? 'smart' : 'off')
                      }
                    />
                    <span>自动独立复核</span>
                  </label>
                </div>

                <Field id="assignment-instructions" label="补充批改要求">
                  <Textarea
                    rows={2}
                    value={instructions}
                    onChange={(e) => setInstructions(e.target.value)}
                    placeholder="例如：未写单位扣 1 分；方程题须验根。"
                    className="sm:text-xs max-sm:text-[16px]"
                  />
                </Field>

                <Field id="assignment-reference-text" label="参考答案文本（可选）">
                  <Textarea
                    rows={2}
                    value={referenceText}
                    onChange={(e) => setReferenceText(e.target.value)}
                    placeholder="未关联试卷库时，可直接粘贴简明参考答案或评分细则。"
                    className="sm:text-xs max-sm:text-[16px]"
                  />
                </Field>
              </div>
            )}
          </div>
        )}
      </form>
    </ModalDialog>
  );
}
