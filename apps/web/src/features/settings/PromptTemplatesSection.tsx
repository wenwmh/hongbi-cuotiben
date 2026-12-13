import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PromptScope, PromptTemplateView, User } from '@hongbi/schema';
import { Check, ChevronDown, ChevronRight, Copy, Eye, Plus, Trash2 } from 'lucide-react';
import { useBlocker } from 'react-router-dom';
import { CollapseMotion, ContentSoftSwap } from '@/components/ui/motion';
import { createRuleDraft, editRuleDraft, ruleBody, ruleText } from './ruleText';
import { api, ApiError, type PromptPreviewResponse } from '@/lib/api';
import { filterTemplatesForOwner, resolveEffectiveDefaultPromptId, splitComposedPrompt } from '@/lib/prompts';
import {
  cn,
  Button,
  DialogActionBar,
  Field,
  Input,
  ModalDialog,
  Select,
  Spinner,
  Textarea,
} from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useToast } from '@/app/providers';

function captureTriggerElement(fallback?: HTMLElement | null): HTMLElement | null {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) return active;
  return fallback ?? null;
}

function RulePreview({
  preview,
  fallback,
  loading,
  error,
  onRetry,
}: {
  preview: PromptPreviewResponse | null;
  fallback: string;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  if (loading)
    return (
      <p role="status" className="text-sm">
        正在预览…
      </p>
    );
  if (error)
    return (
      <div role="alert" className="flex items-center gap-3 text-sm text-[var(--verdict-wrong)]">
        暂时无法预览
        <Button type="button" size="sm" variant="secondary" onClick={onRetry}>
          重试
        </Button>
      </div>
    );
  if (!preview) return null;
  // 仅展示服务端确认的教学要求。返回格式变化时仍可核对自己的原文。
  const confirmed = splitComposedPrompt(preview.prompt)?.templateBody;
  const body = confirmed === fallback.trim() ? confirmed : fallback;
  return (
    <div className="space-y-3 text-sm leading-7 [overflow-wrap:anywhere]">
      {ruleText(body)
        .split('\n')
        .map((line, index) => (
          <p key={index} className="whitespace-pre-wrap">
            {line}
          </p>
        ))}
    </div>
  );
}

export function PromptTemplatesSection({
  me,
  activeScope,
  setActiveScope,
  onSetDefault,
  prefsPending,
}: {
  me: User | undefined;
  activeScope: PromptScope;
  setActiveScope: (scope: PromptScope) => void;
  onSetDefault: (scope: PromptScope, templateId: string) => void;
  prefsPending: boolean;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();

  // 新建 / 编辑模板弹窗状态
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<PromptTemplateView | null>(null);
  const [formScope, setFormScope] = useState<PromptScope>('grade');
  const [formName, setFormName] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [draft, setDraft] = useState(() => createRuleDraft(''));
  const formBody = ruleBody(draft).trim();
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [previewData, setPreviewData] = useState<PromptPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewTick, setPreviewTick] = useState(0);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [editorFieldErrors, setEditorFieldErrors] = useState<
    Partial<Record<'name' | 'description' | 'body', string>>
  >({});
  const [editorFormError, setEditorFormError] = useState<string>();
  const [saveLocked, setSaveLocked] = useState(false);
  const saveTemplatePendingRef = useRef(false);
  const editorSessionRef = useRef(0);
  const editorTriggerRef = useRef<HTMLElement | null>(null);

  // 查看系统预设全文 & 预览合成弹窗
  const [viewingTemplate, setViewingTemplate] = useState<PromptTemplateView | null>(null);
  const [viewPreviewData, setViewPreviewData] = useState<PromptPreviewResponse | null>(null);
  const [viewPreviewLoading, setViewPreviewLoading] = useState(false);
  const [viewPreviewError, setViewPreviewError] = useState<string | null>(null);
  const [viewPreviewTick, setViewPreviewTick] = useState(0);
  const viewTriggerRef = useRef<HTMLElement | null>(null);

  // 删除确认弹窗
  const [deletingTemplate, setDeletingTemplate] = useState<PromptTemplateView | null>(null);

  const templatesQuery = useQuery({
    queryKey: ['prompt-templates'],
    queryFn: () => api.listPromptTemplates(),
  });

  const allTemplates = templatesQuery.data;
  const scopedTemplates = useMemo(
    () => filterTemplatesForOwner(allTemplates ?? [], me?.id).filter((t) => t.scope === activeScope),
    [allTemplates, me?.id, activeScope],
  );
  const effectiveDefaultId = useMemo(
    () => resolveEffectiveDefaultPromptId(activeScope, me?.prefs, scopedTemplates),
    [activeScope, me?.prefs, scopedTemplates],
  );
  const isEditorDirty = useMemo(() => {
    if (!editorOpen) return false;
    if (editingTemplate) {
      return (
        formName !== editingTemplate.name ||
        formDescription !== editingTemplate.description ||
        formBody !== editingTemplate.body
      );
    }
    return Boolean(formName.trim() || formDescription.trim() || formBody);
  }, [editorOpen, editingTemplate, formName, formDescription, formBody]);

  const blocker = useBlocker(isEditorDirty);
  useEffect(() => {
    if (blocker.state === 'blocked' && saveLocked) blocker.reset();
  }, [blocker, saveLocked]);
  useEffect(() => {
    if (!isEditorDirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [isEditorDirty]);

  useEffect(() => {
    if (!editorOpen || !previewExpanded) return;
    if (!formBody || formBody.length > 16000) {
      setPreviewData(null);
      setPreviewLoading(false);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    setPreviewData(null);
    setPreviewLoading(true);
    setPreviewError(null);
    const timer = setTimeout(() => {
      void api
        .previewPromptTemplate({
          scope: formScope,
          ...(editingTemplate ? { templateId: editingTemplate.id } : {}),
          body: formBody,
        })
        .then((res) => {
          if (cancelled) return;
          setPreviewData(res);
          setPreviewLoading(false);
        })
        .catch((err) => {
          if (cancelled) return;
          setPreviewError((err as Error).message);
          setPreviewLoading(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [editorOpen, previewExpanded, formScope, formBody, editingTemplate, previewTick]);

  // 系统预设只读查看弹窗加载合成提示词
  useEffect(() => {
    if (!viewingTemplate) {
      setViewPreviewData(null);
      setViewPreviewError(null);
      return;
    }
    let cancelled = false;
    setViewPreviewLoading(true);
    setViewPreviewError(null);
    void api
      .previewPromptTemplate({
        scope: viewingTemplate.scope,
        templateId: viewingTemplate.id,
      })
      .then((res) => {
        if (cancelled) return;
        setViewPreviewData(res);
        setViewPreviewLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setViewPreviewError((err as Error).message);
        setViewPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [viewingTemplate, viewPreviewTick]);

  const invalidateTemplates = () => {
    void queryClient.invalidateQueries({ queryKey: ['prompt-templates'] });
  };

  const resetEditorErrors = () => {
    setEditorFieldErrors({});
    setEditorFormError(undefined);
  };

  const clearEditorFieldError = (field: 'name' | 'description' | 'body') => {
    setEditorFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const openCreateModal = (triggerEl?: HTMLElement | null) => {
    if (saveTemplatePendingRef.current) return;
    editorSessionRef.current += 1;
    editorTriggerRef.current = captureTriggerElement(triggerEl);
    setDiscardConfirmOpen(false);
    resetEditorErrors();
    setEditingTemplate(null);
    setFormScope(activeScope);
    setFormName('');
    setFormDescription('');
    setDraft(createRuleDraft(''));
    setPreviewExpanded(false);
    setPreviewData(null);
    setPreviewError(null);
    setEditorOpen(true);
  };

  const openEditModal = (t: PromptTemplateView, triggerEl?: HTMLElement | null) => {
    if (saveTemplatePendingRef.current) return;
    editorSessionRef.current += 1;
    editorTriggerRef.current = captureTriggerElement(triggerEl);
    setDiscardConfirmOpen(false);
    resetEditorErrors();
    setEditingTemplate(t);
    setFormScope(t.scope);
    setFormName(t.name);
    setFormDescription(t.description);
    setDraft(createRuleDraft(t.body));
    setPreviewExpanded(false);
    setPreviewData(null);
    setPreviewError(null);
    setEditorOpen(true);
  };

  const closeEditorImmediate = () => {
    if (saveTemplatePendingRef.current) return;
    editorSessionRef.current += 1;
    setDiscardConfirmOpen(false);
    resetEditorErrors();
    setEditorOpen(false);
  };

  const saveMutation = useMutation({
    mutationFn: async (payload: {
      sessionId: number;
      editing: PromptTemplateView | null;
      scope: PromptScope;
      name: string;
      description: string;
      body: string;
    }) => {
      const name = payload.name.trim();
      const description = payload.description.trim();
      const body = payload.body;
      if (!name) throw new Error('请填写要求名称');
      if (!body) throw new Error('请填写具体要求');
      if (payload.editing) {
        return api.updatePromptTemplate(payload.editing.id, { name, description, body });
      }
      return api.createPromptTemplate({
        scope: payload.scope,
        name,
        description,
        body,
      });
    },
    onSuccess: (saved, vars) => {
      invalidateTemplates();
      setActiveScope(saved.scope);
      if (editorSessionRef.current === vars.sessionId) {
        setDiscardConfirmOpen(false);
        resetEditorErrors();
        setEditorOpen(false);
      }
      push(
        vars.editing ? `已更新「${saved.name}」` : `已保存「${saved.name}」，可设为默认或在创建时选用`,
        'success',
      );
    },
    onError: (err, vars) => {
      if (editorSessionRef.current === vars.sessionId) {
        setEditorFormError(
          err instanceof ApiError
            ? '暂时无法保存，已保留输入，请重试。'
            : `未能保存，已保留输入，请重试。${err.message}`,
        );
      }
    },
    onSettled: () => {
      saveTemplatePendingRef.current = false;
      setSaveLocked(false);
    },
  });

  const isEditorSaving = saveLocked || saveMutation.isPending;

  const requestCloseEditor = () => {
    if (saveTemplatePendingRef.current || isEditorSaving) return;
    if (isEditorDirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    closeEditorImmediate();
  };

  const cloneMutation = useMutation({
    mutationFn: (source: PromptTemplateView) => api.clonePromptTemplate(source.id),
    onSuccess: (cloned) => {
      invalidateTemplates();
      setViewingTemplate(null);
      setActiveScope(cloned.scope);
      push(`已复制为「${cloned.name}」，可在列表中编辑`, 'success');
    },
    onError: () => push('复制失败，请重试', 'error'),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deletePromptTemplate(id),
    onSuccess: () => {
      setDeletingTemplate(null);
      invalidateTemplates();
      void queryClient.invalidateQueries({ queryKey: ['me'] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      void queryClient.invalidateQueries({ queryKey: ['batch'] });
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      void queryClient.invalidateQueries({ queryKey: ['paper'] });
      push('已删除，原先使用此要求的任务将采用系统默认要求', 'info');
    },
    onError: () => push('删除失败，请重试', 'error'),
  });

  const current = scopedTemplates.find((t) => t.id === effectiveDefaultId);
  const ordered = current ? [current, ...scopedTemplates.filter((t) => t !== current)] : scopedTemplates;
  const saving = prefsPending || deleteMutation.isPending;

  return (
    <section className="pb-1">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] py-4">
        <SegmentedControl
          aria-label="教学场景"
          size="md"
          value={activeScope}
          onValueChange={setActiveScope}
          className="max-sm:[&_button]:min-h-11 max-sm:[&_button]:px-2"
          options={[
            { value: 'grade', label: '批改要求', disabled: cloneMutation.isPending || prefsPending },
            { value: 'extract_paper', label: '试卷提取', disabled: cloneMutation.isPending || prefsPending },
          ]}
        />
        <Button
          size="sm"
          variant="primary"
          className="h-8 text-xs max-sm:h-[44px]"
          onClick={(e) => openCreateModal(e.currentTarget)}
        >
          <Plus className="h-3.5 w-3.5" />
          新建要求
        </Button>
      </div>
      <ContentSoftSwap swapKey={activeScope}>
        {templatesQuery.isLoading ? (
          <div role="status" className="flex min-h-40 items-center justify-center gap-2 text-sm">
            <Spinner />
            正在读取要求…
          </div>
        ) : templatesQuery.isError ? (
          <div
            role="alert"
            className="flex min-h-32 items-center justify-center gap-3 text-sm text-[var(--verdict-wrong)]"
          >
            暂时无法读取要求
            <Button size="sm" variant="secondary" onClick={() => void templatesQuery.refetch()}>
              重试
            </Button>
          </div>
        ) : ordered.length === 0 ? (
          <p className="py-6 text-sm text-[var(--ink-secondary)]">
            暂无可选要求。点击「新建要求」写下你的做法。
          </p>
        ) : (
          <div className="divide-y divide-[var(--border-default)]">
            {ordered.map((t) => {
              const isDefault = t === current;
              return (
                <article key={t.id} aria-label={t.name} className="py-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <h2
                        className={cn(
                          'font-display font-semibold [overflow-wrap:anywhere]',
                          isDefault ? 'text-[17px] text-[var(--brand-ink)]' : 'text-[15px]',
                        )}
                      >
                        {t.name}
                      </h2>
                      <span className="text-xs text-[var(--ink-muted)]">
                        {t.builtin ? '系统预设' : '我的要求'}
                      </span>
                    </div>
                    {isDefault && (
                      <span className="inline-flex shrink-0 items-center gap-1 pt-1 text-xs font-semibold text-[var(--brand-ink)]">
                        <Check className="h-4 w-4" />
                        当前默认
                      </span>
                    )}
                  </div>
                  <p className="mt-1 line-clamp-2 text-[13px] leading-relaxed text-[var(--ink-secondary)] [overflow-wrap:anywhere]">
                    {t.description || ruleText(t.body)}
                  </p>
                  <div className="-ml-2 mt-2 flex flex-wrap items-center gap-1 [&_button]:min-h-8 [&_button]:text-xs max-sm:[&_button]:min-h-[44px]">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={(e) => {
                        viewTriggerRef.current = captureTriggerElement(e.currentTarget);
                        setViewingTemplate(t);
                      }}
                    >
                      <Eye className="h-3.5 w-3.5" />
                      预览
                    </Button>
                    {!t.builtin && (
                      <Button size="sm" variant="ghost" onClick={(e) => openEditModal(t, e.currentTarget)}>
                        编辑
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={cloneMutation.isPending}
                      loading={cloneMutation.isPending && cloneMutation.variables?.id === t.id}
                      onClick={() => cloneMutation.mutate(t)}
                    >
                      <Copy className="h-3.5 w-3.5" />
                      {t.builtin ? '复制到我的要求' : '复制'}
                    </Button>
                    {!t.builtin && (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label="删除"
                        disabled={saving}
                        onClick={() => setDeletingTemplate(t)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    {!isDefault && (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="ml-auto"
                        disabled={saving}
                        onClick={() => onSetDefault(t.scope, t.id)}
                      >
                        设为默认
                      </Button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </ContentSoftSwap>
      <ModalDialog
        open={Boolean(viewingTemplate)}
        onClose={() => setViewingTemplate(null)}
        onCloseAutoFocus={(event) => {
          if (viewTriggerRef.current?.isConnected) {
            event.preventDefault();
            viewTriggerRef.current.focus();
          }
        }}
        title={viewingTemplate?.name ?? '要求预览'}
        description={viewingTemplate?.builtin ? '系统预设，复制后可按自己的习惯修改。' : '我的要求'}
        widthClass="max-w-2xl [overflow-wrap:anywhere]"
        footer={
          <>
            <Button variant="secondary" onClick={() => setViewingTemplate(null)}>
              返回
            </Button>
            {viewingTemplate && (
              <Button
                variant="primary"
                loading={cloneMutation.isPending}
                onClick={() => cloneMutation.mutate(viewingTemplate)}
              >
                <Copy className="h-3.5 w-3.5" />
                复制到我的要求
              </Button>
            )}
          </>
        }
      >
        {viewingTemplate && (
          <RulePreview
            preview={viewPreviewData}
            fallback={viewingTemplate.body}
            loading={viewPreviewLoading}
            error={viewPreviewError}
            onRetry={() => setViewPreviewTick((n) => n + 1)}
          />
        )}
      </ModalDialog>

      {/* 新建 / 编辑自定义模板弹窗 */}
      <ModalDialog
        open={editorOpen}
        preventClose={isEditorSaving}
        onOpenChange={(open) => {
          if (!open) requestCloseEditor();
          else setEditorOpen(true);
        }}
        onCloseAutoFocus={(e) => {
          const trigger = editorTriggerRef.current;
          editorTriggerRef.current = null;
          if (trigger && trigger.isConnected) {
            e.preventDefault();
            trigger.focus();
          }
        }}
        title={editingTemplate ? '编辑要求' : '新建要求'}
        description={
          editingTemplate
            ? '已选用这条要求的任务，后续处理也会使用修改后的内容。如需保留原版，请先复制。'
            : '保存后可在创建时选用，也可以设为默认。'
        }
        widthClass="max-w-2xl"
        footer={
          <DialogActionBar error={editorFormError}>
            <Button type="button" variant="secondary" disabled={isEditorSaving} onClick={requestCloseEditor}>
              取消
            </Button>
            <Button
              type="submit"
              form="prompt-template-editor-form"
              variant="primary"
              loading={isEditorSaving}
            >
              保存要求
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="prompt-template-editor-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (saveTemplatePendingRef.current) return;
            const trimmedName = formName.trim();
            const trimmedDesc = formDescription.trim();
            const errors: Partial<Record<'name' | 'description' | 'body', string>> = {};
            if (!trimmedName) errors.name = '请填写要求名称';
            else if (trimmedName.length > 200) errors.name = '要求名称不能超过 200 字';
            if (trimmedDesc.length > 1000) errors.description = '适用说明不能超过 1000 字';
            if (!formBody) errors.body = '请填写具体要求';
            else if (formBody.length > 16000) errors.body = '具体要求不能超过 16000 字';
            setEditorFieldErrors(errors);
            setEditorFormError(undefined);
            const firstInvalid = (['name', 'description', 'body'] as const).find((k) => errors[k]);
            if (firstInvalid) {
              const ids = {
                name: 'prompt-template-name',
                description: 'prompt-template-description',
                body: 'prompt-template-body',
              } as const;
              window.setTimeout(() => document.getElementById(ids[firstInvalid])?.focus(), 0);
              return;
            }
            saveTemplatePendingRef.current = true;
            setSaveLocked(true);
            setDiscardConfirmOpen(false);
            try {
              saveMutation.mutate({
                sessionId: editorSessionRef.current,
                editing: editingTemplate,
                scope: formScope,
                name: formName,
                description: formDescription,
                body: formBody,
              });
            } catch (err) {
              saveTemplatePendingRef.current = false;
              setSaveLocked(false);
              throw err;
            }
          }}
          className="space-y-3.5 max-sm:[&_input]:h-[44px]"
        >
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="md:col-span-2">
              <Field id="prompt-template-name" label="要求名称" required error={editorFieldErrors.name}>
                <Input
                  disabled={isEditorSaving}
                  value={formName}
                  onChange={(e) => {
                    setFormName(e.target.value);
                    clearEditorFieldError('name');
                  }}
                  placeholder="例如：八年级几何严格证明版"
                  autoFocus
                />
              </Field>
            </div>
            <Field label="适用场景">
              <Select
                aria-label="适用场景"
                value={formScope}
                disabled={isEditorSaving || Boolean(editingTemplate)}
                onValueChange={(v) => setFormScope(v as PromptScope)}
                options={[
                  { value: 'grade', label: '批改要求' },
                  { value: 'extract_paper', label: '试卷提取' },
                ]}
              />
            </Field>
          </div>

          <Field
            id="prompt-template-description"
            label="适用说明（可选）"
            error={editorFieldErrors.description}
          >
            <Input
              disabled={isEditorSaving}
              value={formDescription}
              onChange={(e) => {
                setFormDescription(e.target.value);
                clearEditorFieldError('description');
              }}
              placeholder="例如：八年级几何周练"
            />
          </Field>

          <Field
            id="prompt-template-body"
            label="具体要求"
            required
            error={editorFieldErrors.body}
            hint="最多 16000 字。"
          >
            <Textarea
              rows={7}
              disabled={isEditorSaving}
              value={draft.text}
              onChange={(e) => {
                const { value, selectionStart } = e.currentTarget;
                const input = e.nativeEvent as InputEvent;
                setDraft((previous) => editRuleDraft(previous, value, selectionStart, input));
                clearEditorFieldError('body');
              }}
              placeholder={
                formScope === 'grade'
                  ? '例如：几何证明要写出关键定理。若思路正确但步骤不全，请在评语中指出缺少的依据。'
                  : '例如：按原卷保留题号、小问和分值，注意图中的辅助线。'
              }
              className="text-sm leading-relaxed max-sm:text-[16px]"
            />
          </Field>

          <div className="border-t border-[var(--border-default)]">
            <button
              type="button"
              aria-expanded={previewExpanded}
              onClick={() => setPreviewExpanded((v) => !v)}
              className="flex min-h-11 w-full cursor-pointer items-center gap-2 text-sm font-medium text-[var(--brand-ink)]"
            >
              {previewExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
              预览要求
            </button>
            <CollapseMotion open={previewExpanded}>
              {!formBody ? (
                <p className="text-sm text-[var(--ink-secondary)]">填写具体要求后即可预览</p>
              ) : formBody.length > 16000 ? (
                <p className="text-sm text-[var(--ink-secondary)]">具体要求不能超过 16000 字</p>
              ) : (
                <RulePreview
                  preview={previewData}
                  fallback={formBody}
                  loading={previewLoading}
                  error={previewError}
                  onRetry={() => setPreviewTick((n) => n + 1)}
                />
              )}
            </CollapseMotion>
          </div>
        </form>
      </ModalDialog>

      {/* 未保存草稿关闭确认 */}
      <ConfirmDialog
        open={discardConfirmOpen || (blocker.state === 'blocked' && !isEditorSaving)}
        onOpenChange={(open) => {
          setDiscardConfirmOpen(open);
          if (!open && blocker.state === 'blocked') blocker.reset();
        }}
        title="放弃未保存的要求？"
        description="放弃后，刚才填写的内容将丢失。"
        confirmLabel="放弃修改"
        cancelLabel="继续编辑"
        onConfirm={() => {
          closeEditorImmediate();
          if (blocker.state === 'blocked') blocker.proceed();
        }}
      />

      {/* 删除自定义模板二次确认 */}
      <ConfirmDialog
        open={Boolean(deletingTemplate)}
        onOpenChange={(v) => !v && setDeletingTemplate(null)}
        title={`确认删除「${deletingTemplate?.name ?? ''}」？`}
        description="删除后无法恢复。已选用这条要求的阅卷、试卷和个人默认设置会改用系统默认要求。"
        confirmLabel="确认删除"
        loading={deleteMutation.isPending}
        onConfirm={() => deletingTemplate && deleteMutation.mutate(deletingTemplate.id)}
      />
    </section>
  );
}
