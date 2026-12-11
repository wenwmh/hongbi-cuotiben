import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PromptScope, PromptTemplateView, User } from '@hongbi/schema';
import {
  BookOpenText,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Edit3,
  Eye,
  Lock,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { api, type PromptPreviewResponse } from '@/lib/api';
import { resolveEffectiveDefaultPromptId, splitComposedPrompt } from '@/lib/prompts';
import {
  Badge,
  Button,
  Card,
  DialogActionBar,
  EmptyState,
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

function PromptComposedPreviewBlock({
  preview,
  displayName,
  loading,
  error,
  onRetry,
}: {
  preview: PromptPreviewResponse | null;
  displayName?: string;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  if (loading && !preview) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-4 text-xs text-[var(--ink-muted)]">
        <Spinner className="h-3.5 w-3.5" />
        <span>正在实时合成完整系统提示词…</span>
      </div>
    );
  }
  if (error) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2.5 text-xs text-[var(--verdict-wrong)]">
        <span>预览合成失败：{error}</span>
        <Button size="sm" variant="secondary" onClick={onRetry}>
          <RefreshCw className="h-3 w-3" />
          重试
        </Button>
      </div>
    );
  }
  if (!preview) return null;

  const sections = splitComposedPrompt(preview.prompt);
  const resolvedLabel = displayName || preview.resolvedName;
  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--ink-muted)]">
        <span className="inline-flex items-center gap-1.5">
          <Lock className="h-3 w-3 text-[var(--ink-secondary)]" />
          <span>所见即所得 · 代码契约层固定注入，不可被模板正文篡改或覆盖</span>
        </span>
        {loading && (
          <span className="inline-flex items-center gap-1 text-[var(--verdict-info)]">
            <Spinner className="h-3 w-3" />
            更新中…
          </span>
        )}
      </div>

      {sections ? (
        <div className="space-y-2">
          <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Badge tone="neutral">
                <Lock className="h-3 w-3" />
                系统安全与输出契约（代码固化 · 只读）
              </Badge>
            </div>
            <pre className="whitespace-pre-wrap font-mono-data text-[11px] leading-relaxed text-[var(--ink-secondary)]">
              {sections.contract}
            </pre>
          </div>
          <div className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Badge tone="info">我的口径正文（{resolvedLabel}）</Badge>
              <span className="text-[10px] text-[var(--ink-muted)]">原样拼接，不解析变量</span>
            </div>
            <pre className="whitespace-pre-wrap font-mono-data text-[11px] leading-relaxed text-[var(--ink-primary)]">
              {`${sections.templateHeading}\n${sections.templateBody}`}
            </pre>
          </div>
          {sections.extra && (
            <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-3">
              <pre className="whitespace-pre-wrap font-mono-data text-[11px] leading-relaxed text-[var(--ink-secondary)]">
                {sections.extra}
              </pre>
            </div>
          )}
          {sections.finalDirectives && (
            <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Badge tone="neutral">
                  <Lock className="h-3 w-3" />
                  系统尾部强约束指令（代码固化 · 只读）
                </Badge>
              </div>
              <pre className="whitespace-pre-wrap font-mono-data text-[11px] leading-relaxed text-[var(--ink-secondary)]">
                {sections.finalDirectives}
              </pre>
            </div>
          )}
        </div>
      ) : (
        <pre className="whitespace-pre-wrap rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 font-mono-data text-[11px] leading-relaxed text-[var(--ink-primary)]">
          {preview.prompt}
        </pre>
      )}
    </div>
  );
}

export function PromptTemplatesSection({
  me,
  onSetDefault,
  prefsPending,
}: {
  me: User | undefined;
  onSetDefault: (scope: PromptScope, templateId: string) => void;
  prefsPending: boolean;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();

  const [activeScope, setActiveScope] = useState<PromptScope>('grade');

  // 新建 / 编辑模板弹窗状态
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<PromptTemplateView | null>(null);
  const [formScope, setFormScope] = useState<PromptScope>('grade');
  const [formName, setFormName] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formBody, setFormBody] = useState('');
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

  const allTemplates = templatesQuery.data ?? [];
  const scopedTemplates = useMemo(
    () => allTemplates.filter((t) => t.scope === activeScope),
    [allTemplates, activeScope],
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
    return Boolean(formName.trim() || formDescription.trim() || formBody.trim());
  }, [editorOpen, editingTemplate, formName, formDescription, formBody]);

  // 编辑器「预览完整提示词」展开时实时请求 POST /prompt-templates/preview（空正文不发请求）
  useEffect(() => {
    if (!editorOpen || !previewExpanded) return;
    if (!formBody.trim()) {
      setPreviewData(null);
      setPreviewLoading(false);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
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
    setFormBody('');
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
    setFormBody(t.body);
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
      const body = payload.body.trim();
      if (!name) throw new Error('请填写模板名称');
      if (!body) throw new Error('请填写纯中文口径正文');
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
      push(vars.editing ? `已更新模板「${saved.name}」` : `已新建模板「${saved.name}」`, 'success');
    },
    onError: (err, vars) => {
      if (editorSessionRef.current === vars.sessionId) {
        setEditorFormError((err as Error).message);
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
      push(`已克隆为个人模板「${cloned.name}」，可随时自由编辑`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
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
      push('自定义模板已删除，引用处已平滑回退到系统默认模板', 'info');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const builtinList = scopedTemplates.filter((t) => t.builtin);
  const customList = scopedTemplates.filter((t) => !t.builtin);

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-[200px] flex-1">
          <h2 className="flex items-center gap-2 font-display text-base font-semibold text-[var(--ink-primary)]">
            <BookOpenText className="h-4 w-4 text-[var(--brand)]" />
            Prompt 模板库
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-[var(--ink-muted)]">
            管理批改口径与试卷提取模板：纯中文口径正文直写，无需 <code className="font-mono-data">{'{{变量}}'}</code>{' '}
            语法；系统安全红线与输出契约由底层固定注入，绝不可被破坏
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <SegmentedControl
            aria-label="Prompt 模板类型切换"
            size="sm"
            value={activeScope}
            onValueChange={setActiveScope}
            options={[
              { value: 'grade', label: '批改口径' },
              { value: 'extract_paper', label: '试卷提取' },
            ]}
          />
          <Button size="sm" variant="primary" onClick={(e) => openCreateModal(e.currentTarget)}>
            <Plus className="h-3.5 w-3.5" />
            新建模板
          </Button>
        </div>
      </div>

      {templatesQuery.isLoading ? (
        <Card className="flex items-center justify-center py-12 text-xs text-[var(--ink-muted)]">
          <Spinner className="mr-2" />
          正在加载 Prompt 模板库…
        </Card>
      ) : templatesQuery.isError ? (
        <div className="rounded-[6px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/55 p-5 text-center text-xs text-[var(--verdict-wrong)] space-y-2.5">
          <p>加载 Prompt 模板失败：{(templatesQuery.error as Error).message}</p>
          <Button size="sm" variant="secondary" onClick={() => void templatesQuery.refetch()}>
            重试
          </Button>
        </div>
      ) : scopedTemplates.length === 0 ? (
        <EmptyState
          icon={<BookOpenText className="h-6 w-6" />}
          title="当前分类暂无模板"
          description="点击右上角「新建模板」创建您的个人口径模板。"
          action={
            <Button size="sm" variant="primary" onClick={(e) => openCreateModal(e.currentTarget)}>
              <Plus className="h-3.5 w-3.5" />
              新建模板
            </Button>
          }
        />
      ) : (
        <div className="space-y-6">
          {builtinList.length > 0 && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-xs font-semibold text-[var(--ink-primary)]">
                  系统内置预设（{builtinList.length}）
                </h3>
                <p className="text-[11px] text-[var(--ink-muted)]">
                  只读模板，支持查看完整合成效果或一键克隆为个人模板微调
                </p>
              </div>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {builtinList.map((t) => {
                  const isDefault = t.id === effectiveDefaultId;
                  return (
                    <Card
                      key={t.id}
                      className={`flex flex-col justify-between gap-4 p-5 ${
                        isDefault ? 'border-[var(--border-strong)]' : ''
                      }`}
                    >
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <h4 className="font-display text-[15px] font-semibold text-[var(--ink-primary)]">
                            {t.name}
                          </h4>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone="info">系统预设</Badge>
                            {isDefault && <Badge tone="correct">当前默认</Badge>}
                          </div>
                        </div>
                        {t.description && (
                          <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">{t.description}</p>
                        )}
                        <p className="line-clamp-3 rounded-[4px] border border-[var(--border-default)]/70 bg-[var(--bg-subtle)] px-3 py-2.5 text-[11px] leading-relaxed text-[var(--ink-muted)] whitespace-pre-line">
                          {t.body}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-3">
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={(e) => {
                            viewTriggerRef.current = captureTriggerElement(e.currentTarget);
                            setViewingTemplate(t);
                          }}
                        >
                          <Eye className="h-3.5 w-3.5" />
                          查看全文 / 预览合成
                        </Button>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="secondary"
                            loading={cloneMutation.isPending && cloneMutation.variables?.id === t.id}
                            onClick={() => cloneMutation.mutate(t)}
                          >
                            <Copy className="h-3.5 w-3.5" />
                            克隆为我的模板
                          </Button>
                          {!isDefault && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={prefsPending}
                              onClick={() => onSetDefault(t.scope, t.id)}
                            >
                              <Check className="h-3.5 w-3.5" />
                              设为默认
                            </Button>
                          )}
                        </div>
                      </div>
                    </Card>
                  );
                })}
              </div>
            </div>
          )}

          <div className="space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-xs font-semibold text-[var(--ink-primary)]">
                我的自定义模板（{customList.length}）
              </h3>
              <p className="text-[11px] text-[var(--ink-muted)]">
                仅本人可见，可随时编辑、克隆或设为默认口径
              </p>
            </div>
            {customList.length === 0 ? (
              <div className="rounded-[6px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)]/55 px-5 py-7 text-center text-xs text-[var(--ink-muted)]">
                暂无个人自定义{activeScope === 'grade' ? '批改口径' : '试卷提取'}模板。可直接「克隆为我的模板」微调，或点击右上角「新建模板」。
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {customList.map((t) => {
                  const isDefault = t.id === effectiveDefaultId;
                  return (
                    <Card
                      key={t.id}
                      className={`flex flex-col justify-between gap-4 p-5 ${
                        isDefault ? 'border-[var(--border-strong)]' : ''
                      }`}
                    >
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <h4 className="font-display text-[15px] font-semibold text-[var(--ink-primary)]">
                            {t.name}
                          </h4>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone="neutral">自定义</Badge>
                            {isDefault && <Badge tone="correct">当前默认</Badge>}
                          </div>
                        </div>
                        {t.description && (
                          <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">{t.description}</p>
                        )}
                        <p className="line-clamp-3 rounded-[4px] border border-[var(--border-default)]/70 bg-[var(--bg-subtle)] px-3 py-2.5 text-[11px] leading-relaxed text-[var(--ink-muted)] whitespace-pre-line">
                          {t.body}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-3">
                        <div className="flex items-center gap-1.5">
                          <Button size="sm" variant="secondary" onClick={(e) => openEditModal(t, e.currentTarget)}>
                            <Edit3 className="h-3.5 w-3.5" />
                            编辑
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={cloneMutation.isPending && cloneMutation.variables?.id === t.id}
                            onClick={() => cloneMutation.mutate(t)}
                          >
                            <Copy className="h-3.5 w-3.5" />
                            克隆
                          </Button>
                        </div>
                        <div className="flex items-center gap-1">
                          {!isDefault && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={prefsPending}
                              onClick={() => onSetDefault(t.scope, t.id)}
                            >
                              <Check className="h-3.5 w-3.5" />
                              设为默认
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-[var(--verdict-wrong)]"
                            onClick={() => setDeletingTemplate(t)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            删除
                          </Button>
                        </div>
                      </div>
                    </Card>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 系统预设只读全文 + 合成预览弹窗 */}
      <ModalDialog
        open={Boolean(viewingTemplate)}
        onOpenChange={(open) => !open && setViewingTemplate(null)}
        onCloseAutoFocus={(e) => {
          const trigger = viewTriggerRef.current;
          viewTriggerRef.current = null;
          if (trigger && trigger.isConnected) {
            e.preventDefault();
            trigger.focus();
          }
        }}
        title={viewingTemplate ? `${viewingTemplate.name}（系统预设 · 只读）` : ''}
        description={viewingTemplate?.description || '系统内置预设模板不可直接修改，可一键克隆为您的个人模板后自由编辑。'}
        widthClass="max-w-3xl"
        footer={
          <>
            <Button variant="secondary" onClick={() => setViewingTemplate(null)}>
              关闭
            </Button>
            {viewingTemplate && (
              <Button
                variant="primary"
                loading={cloneMutation.isPending}
                onClick={() => cloneMutation.mutate(viewingTemplate)}
              >
                <Copy className="h-3.5 w-3.5" />
                克隆为我的模板
              </Button>
            )}
          </>
        }
      >
        {viewingTemplate && (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-[var(--ink-secondary)]">纯中文口径正文</p>
              <pre className="whitespace-pre-wrap rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 text-xs leading-relaxed text-[var(--ink-primary)]">
                {viewingTemplate.body}
              </pre>
            </div>
            <div className="space-y-2 border-t border-[var(--border-default)] pt-3">
              <p className="text-xs font-semibold text-[var(--ink-primary)]">完整合成提示词预览</p>
              <PromptComposedPreviewBlock
                preview={viewPreviewData}
                loading={viewPreviewLoading}
                error={viewPreviewError}
                onRetry={() => setViewPreviewTick((n) => n + 1)}
              />
            </div>
          </div>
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
        title={editingTemplate ? `编辑模板 · ${editingTemplate.name}` : '新建自定义 Prompt 模板'}
        description="使用纯中文撰写评分或提取口径，不设 {{var}} 占位符语法；系统安全红线与输出格式契约由代码层固定拼接，无法被覆盖。"
        widthClass="max-w-3xl"
        footer={
          <DialogActionBar error={editorFormError}>
            <Button
              type="button"
              variant="secondary"
              disabled={isEditorSaving}
              onClick={requestCloseEditor}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="prompt-template-editor-form"
              variant="primary"
              loading={isEditorSaving}
            >
              {editingTemplate ? '保存模板' : '创建模板'}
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
            const trimmedBody = formBody.trim();
            const errors: Partial<Record<'name' | 'description' | 'body', string>> = {};
            if (!trimmedName) errors.name = '请填写模板名称';
            else if (trimmedName.length > 200) errors.name = '模板名称不能超过 200 字';
            if (trimmedDesc.length > 1000) errors.description = '模板简介不能超过 1000 字';
            if (!trimmedBody) errors.body = '请填写纯中文口径正文';
            else if (trimmedBody.length > 16000) errors.body = '纯中文口径正文不能超过 16000 字';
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
          className="space-y-3.5"
        >
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="md:col-span-2">
              <Field id="prompt-template-name" label="模板名称" required error={editorFieldErrors.name}>
                <Input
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
                disabled={Boolean(editingTemplate)}
                onValueChange={(v) => setFormScope(v as PromptScope)}
                options={[
                  { value: 'grade', label: '批改口径（整卷与单题）' },
                  { value: 'extract_paper', label: '试卷提取（LaTeX/SVG）' },
                ]}
              />
            </Field>
          </div>

          <Field
            id="prompt-template-description"
            label="模板简介（可选）"
            error={editorFieldErrors.description}
          >
            <Input
              value={formDescription}
              onChange={(e) => {
                setFormDescription(e.target.value);
                clearEditorFieldError('description');
              }}
              placeholder="简短说明适用年级、题型或严宽尺度，方便建批时辨认"
            />
          </Field>

          <Field
            id="prompt-template-body"
            label="纯中文口径正文"
            required
            error={editorFieldErrors.body}
            hint="直接写清楚评分尺度、扣分规则、评语风格或提取细节即可（1–16000 字），无需任何占位符语法。"
          >
            <Textarea
              rows={7}
              value={formBody}
              onChange={(e) => {
                setFormBody(e.target.value);
                clearEditorFieldError('body');
              }}
              placeholder={
                formScope === 'grade'
                  ? '例如：请按初二几何证明标准严格批改：\n1. 每一步辅助线与定理引用须交代清楚，跳步扣 1 分；\n2. 结论正确但中间符号笔误最多给一半分；\n3. 评语用两句话指出错在哪一步及如何订正。'
                  : '例如：请高保真还原试卷每道题的题干、公式与小问编号，保留全部已知条件，坐标系与几何图用简洁矢量 SVG 重绘。'
              }
              className="text-xs leading-relaxed"
            />
          </Field>

          {/* 预览完整提示词折叠面板 */}
          <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)]/70">
            <button
              type="button"
              aria-expanded={previewExpanded}
              onClick={() => setPreviewExpanded((v) => !v)}
              className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] cursor-pointer rounded-lg"
            >
              <span className="inline-flex items-center gap-1.5">
                {previewExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5 text-[var(--brand)]" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                )}
                <span>预览完整提示词（系统安全与输出契约 + 我的口径正文）</span>
              </span>
              <span className="text-[11px] font-normal text-[var(--ink-muted)]">
                {previewExpanded ? '收起预览' : '点击实时合成预览'}
              </span>
            </button>
            {previewExpanded && (
              <div className="border-t border-[var(--border-default)] px-3.5 py-3">
                {!formBody.trim() ? (
                  <div className="rounded-lg border border-dashed border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-4 text-center text-xs text-[var(--ink-muted)]">
                    请输入纯中文口径正文后实时预览
                  </div>
                ) : (
                  <PromptComposedPreviewBlock
                    preview={previewData}
                    displayName={formName.trim() || undefined}
                    loading={previewLoading}
                    error={previewError}
                    onRetry={() => setPreviewTick((n) => n + 1)}
                  />
                )}
              </div>
            )}
          </div>
        </form>
      </ModalDialog>

      {/* 未保存草稿关闭确认 */}
      <ConfirmDialog
        open={discardConfirmOpen}
        onOpenChange={setDiscardConfirmOpen}
        title="放弃未保存的模板草稿？"
        description="当前模板内容尚未保存，关闭后已编辑的修改将会丢失。"
        confirmLabel="放弃修改"
        cancelLabel="继续编辑"
        onConfirm={closeEditorImmediate}
      />

      {/* 删除自定义模板二次确认 */}
      <ConfirmDialog
        open={Boolean(deletingTemplate)}
        onOpenChange={(v) => !v && setDeletingTemplate(null)}
        title={`确认删除模板「${deletingTemplate?.name ?? ''}」？`}
        description="删除后无法恢复；已关联该模板的批次、试卷及个人默认偏好将自动回退至系统默认模板。"
        confirmLabel="确认删除"
        loading={deleteMutation.isPending}
        onConfirm={() => deletingTemplate && deleteMutation.mutate(deletingTemplate.id)}
      />
    </section>
  );
}
