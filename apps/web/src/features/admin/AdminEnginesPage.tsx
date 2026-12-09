import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AdminEngineSummary, Provider } from '@hongbi/schema';
import {
  Check,
  CheckCircle2,
  Cpu,
  Edit3,
  Eye,
  EyeOff,
  Globe,
  Lock,
  PlugZap,
  Plus,
  Search,
  Trash2,
  User as UserIcon,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import { adminApi } from '@/lib/adminApi';
import {
  API_PROTOCOL_LABELS,
  EMPTY_PROVIDER,
  PROVIDER_PRESETS,
  THINKING_LABELS,
  type ProviderFormState,
} from '@/lib/providerPresets';
import { useSubmitLock } from '@/lib/useSubmitLock';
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
  cn,
} from '@/components/ui/primitives';
import { Checkbox, Switch } from '@/components/ui/controls';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useToast } from '@/app/providers';

type ShareFilter = 'all' | 'shared' | 'private';

const ADMIN_DEFAULT_PROVIDER: ProviderFormState = {
  ...EMPTY_PROVIDER,
  shared: true,
};

export function AdminEnginesPage() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const [shareFilter, setShareFilter] = useState<ShareFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const [modalOpen, setModalOpen] = useState(false);
  const [editingEngine, setEditingEngine] = useState<AdminEngineSummary | null>(null);
  const [form, setForm] = useState<ProviderFormState>(ADMIN_DEFAULT_PROVIDER);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [nameManuallyEdited, setNameManuallyEdited] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<'name' | 'baseUrl' | 'model' | 'apiKey', string>>
  >({});
  const [formError, setFormError] = useState<string>();
  const saveLock = useSubmitLock();

  const [testingId, setTestingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; durationMs: number; at: string }>
  >({});

  const [deletingEngine, setDeletingEngine] = useState<AdminEngineSummary | null>(null);
  const [deleteError, setDeleteError] = useState<string>();
  const deleteLock = useSubmitLock();

  const enginesQuery = useQuery({
    queryKey: ['admin', 'engines'],
    queryFn: adminApi.listEngines,
  });

  const openCreateModal = () => {
    setEditingEngine(null);
    setForm(ADMIN_DEFAULT_PROVIDER);
    setSelectedPresetId(null);
    setNameManuallyEdited(false);
    setShowApiKey(false);
    setFieldErrors({});
    setFormError(undefined);
    setModalOpen(true);
  };

  useEffect(() => {
    if (searchParams.get('action') === 'create') {
      openCreateModal();
      const next = new URLSearchParams(searchParams);
      next.delete('action');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const openEditModal = (eng: AdminEngineSummary) => {
    setEditingEngine(eng);
    setSelectedPresetId(null);
    setNameManuallyEdited(true);
    setShowApiKey(false);
    setForm({
      name: eng.name,
      api: eng.api,
      baseUrl: eng.baseUrl,
      model: eng.model,
      thinking: eng.thinking ?? 'off',
      embeddingModel: eng.embeddingModel ?? '',
      apiKey: '',
      shared: eng.shared,
      inputCost: String(eng.inputCost),
      outputCost: String(eng.outputCost),
    });
    setFieldErrors({});
    setFormError(undefined);
    setModalOpen(true);
  };

  const invalidateAdminEngineCaches = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin', 'engines'] });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
    void queryClient.invalidateQueries({ queryKey: ['providers'] });
  };

  const saveMutation = useMutation({
    mutationFn: async () => {
      const inputCost = Number(form.inputCost || 0);
      const outputCost = Number(form.outputCost || 0);
      if (editingEngine) {
        const patch: Record<string, unknown> = {};
        if (form.name.trim() !== editingEngine.name) patch.name = form.name.trim();
        if (form.api !== editingEngine.api) patch.api = form.api;
        if (form.baseUrl.trim() !== editingEngine.baseUrl) patch.baseUrl = form.baseUrl.trim();
        if (form.model.trim() !== editingEngine.model) patch.model = form.model.trim();
        if (form.thinking !== (editingEngine.thinking ?? 'off')) patch.thinking = form.thinking;
        const nextEmbed = form.embeddingModel.trim();
        const prevEmbed = editingEngine.embeddingModel ?? '';
        if (nextEmbed !== prevEmbed) patch.embeddingModel = nextEmbed ? nextEmbed : null;
        if (form.apiKey.trim()) patch.apiKey = form.apiKey.trim();
        if (form.shared !== editingEngine.shared) patch.shared = form.shared;
        if (inputCost !== editingEngine.inputCost) patch.inputCost = inputCost;
        if (outputCost !== editingEngine.outputCost) patch.outputCost = outputCost;
        return api.updateProvider(editingEngine.id, patch);
      }
      return api.createProvider({
        name: form.name.trim(),
        api: form.api,
        baseUrl: form.baseUrl.trim(),
        model: form.model.trim(),
        thinking: form.thinking,
        embeddingModel: form.embeddingModel.trim() || null,
        apiKey: form.apiKey.trim(),
        shared: form.shared,
        inputCost,
        outputCost,
      });
    },
    onSuccess: () => {
      invalidateAdminEngineCaches();
      setModalOpen(false);
      push(editingEngine ? 'AI 引擎配置已更新' : '已接入新 AI 引擎', 'success');
    },
    onError: (err) => setFormError((err as Error).message),
    onSettled: () => saveLock.release(),
  });

  const toggleShareMutation = useMutation({
    mutationFn: async ({ id, shared }: { id: string; shared: boolean }) => {
      setTogglingId(id);
      return api.updateProvider(id, { shared });
    },
    onSuccess: (_res, vars) => {
      invalidateAdminEngineCaches();
      push(vars.shared ? '已设为全校共享，所有教师开箱即用' : '已切换为仅创建者私有', 'success');
    },
    onError: (err) => push(`切换共享状态失败：${(err as Error).message}`, 'error'),
    onSettled: () => setTogglingId(null),
  });

  const testMutation = useMutation({
    mutationFn: async (id: string) => {
      setTestingId(id);
      const started = performance.now();
      const res = await api.testProvider(id);
      return { id, res, durationMs: Math.round(performance.now() - started) };
    },
    onSuccess: ({ id, durationMs }) => {
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: true,
          durationMs,
          at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        },
      }));
      push(`连通性测试通过（${durationMs} ms），批改模型可正常响应`, 'success');
    },
    onError: (err, id) => {
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: false,
          durationMs: 0,
          at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        },
      }));
      push(`连通测试失败：${(err as Error).message}`, 'error');
    },
    onSettled: () => setTestingId(null),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteProvider(id),
    onSuccess: () => {
      setDeletingEngine(null);
      setDeleteError(undefined);
      invalidateAdminEngineCaches();
      push('AI 引擎已删除', 'info');
    },
    onError: (err) => setDeleteError((err as Error).message),
    onSettled: () => deleteLock.release(),
  });

  const closeModal = () => {
    if (saveMutation.isPending || saveLock.locked) return;
    setModalOpen(false);
    setFieldErrors({});
    setFormError(undefined);
  };

  const clearFieldError = (field: 'name' | 'baseUrl' | 'model' | 'apiKey') => {
    setFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const engines = enginesQuery.data ?? [];
  const counts = useMemo(() => {
    let shared = 0;
    let priv = 0;
    for (const e of engines) {
      if (e.shared) shared += 1;
      else priv += 1;
    }
    return { all: engines.length, shared, private: priv };
  }, [engines]);

  const filteredEngines = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return engines.filter((e) => {
      if (shareFilter === 'shared' && !e.shared) return false;
      if (shareFilter === 'private' && e.shared) return false;
      if (!q) return true;
      return (
        e.name.toLowerCase().includes(q) ||
        e.model.toLowerCase().includes(q) ||
        e.baseUrl.toLowerCase().includes(q) ||
        (e.ownerUsername ?? '').toLowerCase().includes(q)
      );
    });
  }, [engines, shareFilter, searchQuery]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-7 py-4">
        <div>
          <h1 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
            AI 引擎中心
          </h1>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            集中接入并治理全校批改模型与服务地址；开启「全校共享」后，教师无需自行配置密钥即可开箱即用
          </p>
        </div>
        <Button variant="primary" onClick={openCreateModal}>
          <Plus className="h-4 w-4" />
          接入 AI 引擎
        </Button>
      </header>

      <div className="flex-1 overflow-y-auto px-7 py-6">
        <div className="mx-auto w-full max-w-6xl space-y-5">
          {/* 筛选与搜索栏 */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SegmentedControl<ShareFilter>
              aria-label="共享状态筛选"
              size="sm"
              value={shareFilter}
              onValueChange={setShareFilter}
              options={[
                { value: 'all', label: `全部引擎 (${counts.all})` },
                { value: 'shared', label: `全校共享 (${counts.shared})` },
                { value: 'private', label: `私有引擎 (${counts.private})` },
              ]}
            />

            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
              <Input
                aria-label="搜索 AI 引擎"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索引擎名称、批改模型或所属账号…"
                className="h-9 pl-9 pr-8 text-xs"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清空引擎搜索"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {enginesQuery.isLoading ? (
            <Card className="flex items-center justify-center py-16 text-xs text-[var(--ink-muted)]">
              <Spinner className="mr-2" />
              正在加载全站 AI 引擎列表…
            </Card>
          ) : enginesQuery.isError ? (
            <EmptyState
              icon={<Cpu className="h-6 w-6 text-[var(--verdict-wrong)]" />}
              title="加载 AI 引擎失败"
              description={(enginesQuery.error as Error).message}
              action={
                <Button variant="secondary" onClick={() => void enginesQuery.refetch()}>
                  重试
                </Button>
              }
            />
          ) : engines.length === 0 ? (
            <EmptyState
              icon={<Cpu className="h-7 w-7 text-[var(--brand)]/80" />}
              title="尚未接入任何 AI 引擎"
              description="接入支持视觉理解的批改模型并开启「全校共享」，全校教师即可立即开始整卷阅卷与试卷提取。"
              action={
                <Button variant="primary" onClick={openCreateModal}>
                  <Plus className="h-4 w-4" />
                  接入首个 AI 引擎
                </Button>
              }
            />
          ) : filteredEngines.length === 0 ? (
            <EmptyState
              icon={<Search className="h-6 w-6 text-[var(--ink-muted)]" />}
              title="没有匹配的 AI 引擎"
              description="请尝试切换共享状态筛选或调整搜索关键词。"
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setShareFilter('all');
                    setSearchQuery('');
                  }}
                >
                  重置筛选
                </Button>
              }
            />
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {filteredEngines.map((eng) => {
                const result = testResults[eng.id];
                const isToggling = togglingId === eng.id;
                return (
                  <Card key={eng.id} className="flex flex-col justify-between gap-4 p-5">
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <h2 className="truncate font-display text-[15px] font-semibold text-[var(--ink-primary)]">
                            {eng.name}
                          </h2>
                          <p className="font-mono-data text-xs text-[var(--ink-secondary)]">
                            {eng.model}
                            <span className="mx-1.5 text-[var(--border-strong)]">·</span>
                            {API_PROTOCOL_LABELS[eng.api]}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {eng.shared ? (
                            <Badge tone="brand">
                              <Globe className="h-3 w-3" />
                              全校共享
                            </Badge>
                          ) : (
                            <Badge tone="neutral">
                              <Lock className="h-3 w-3" />
                              仅私有
                            </Badge>
                          )}
                          {eng.thinking && eng.thinking !== 'off' && (
                            <Badge tone="review">推理: {eng.thinking}</Badge>
                          )}
                          {eng.hasApiKey && (
                            <Badge tone="neutral">
                              <CheckCircle2 className="h-3 w-3 text-[var(--verdict-correct)]" />
                              密钥已加密
                            </Badge>
                          )}
                        </div>
                      </div>

                      <div className="space-y-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-[11px] text-[var(--ink-secondary)]">
                        <p className="flex items-center gap-1.5">
                          <UserIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                          <span className="text-[var(--ink-muted)]">所属账号：</span>
                          <span className="font-medium text-[var(--ink-primary)]">
                            {eng.ownerUsername || '未关联账号'}
                          </span>
                        </p>
                        <p className="truncate font-mono-data" title={eng.baseUrl}>
                          <span className="font-sans text-[var(--ink-muted)]">服务地址：</span>
                          {eng.baseUrl}
                        </p>
                        <p className="font-mono-data">
                          <span className="font-sans text-[var(--ink-muted)]">计费单价（$/1M Token）：</span>
                          输入 ${eng.inputCost} / 输出 ${eng.outputCost}
                        </p>
                        {eng.embeddingModel && (
                          <p className="truncate font-mono-data">
                            <span className="font-sans text-[var(--ink-muted)]">向量模型：</span>
                            {eng.embeddingModel}
                          </p>
                        )}
                      </div>

                      {result && (
                        <div
                          className={cn(
                            'inline-flex items-center gap-2 rounded-md border px-2.5 py-1 font-mono-data text-[11px]',
                            result.ok
                              ? 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]'
                              : 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)]',
                          )}
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
                          最近测试（{result.at}）：
                          {result.ok ? `连通正常 · ${result.durationMs} ms` : '连通失败'}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-3">
                      <label className="inline-flex items-center gap-2 text-xs text-[var(--ink-secondary)] cursor-pointer select-none">
                        <Switch
                          aria-label={`切换 ${eng.name} 全校共享`}
                          checked={eng.shared}
                          disabled={isToggling}
                          onCheckedChange={(checked) =>
                            toggleShareMutation.mutate({ id: eng.id, shared: Boolean(checked) })
                          }
                        />
                        <span>全校共享</span>
                      </label>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={testingId === eng.id}
                          onClick={() => testMutation.mutate(eng.id)}
                        >
                          <PlugZap className="h-3.5 w-3.5" />
                          连通测试
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => openEditModal(eng)}>
                          <Edit3 className="h-3.5 w-3.5" />
                          编辑
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-[var(--verdict-wrong)]"
                          onClick={() => {
                            setDeleteError(undefined);
                            setDeletingEngine(eng);
                          }}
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

      {/* 接入 / 编辑 AI 引擎弹窗 */}
      <ModalDialog
        open={modalOpen}
        preventClose={saveMutation.isPending || saveLock.locked}
        onOpenChange={(open) => {
          if (open) setModalOpen(true);
          else closeModal();
        }}
        title={editingEngine ? `编辑 AI 引擎 · ${editingEngine.name}` : '接入 AI 引擎'}
        description="支持主流服务商预设及本机 Ollama；管理员新增引擎默认开启全校共享，方便教师开箱即用。"
        widthClass="max-w-xl"
        footer={
          <DialogActionBar error={formError}>
            <Button
              variant="secondary"
              disabled={saveMutation.isPending || saveLock.locked}
              onClick={closeModal}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="admin-engine-form"
              variant="primary"
              loading={saveMutation.isPending || saveLock.locked}
            >
              {editingEngine ? '保存修改' : '接入引擎'}
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="admin-engine-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (saveLock.lockedRef.current) return;
            const errors: typeof fieldErrors = {};
            if (!form.name.trim()) errors.name = '请填写引擎显示名称';
            if (!form.baseUrl.trim()) errors.baseUrl = '请填写服务地址';
            if (!form.model.trim()) errors.model = '请填写批改模型标识';
            if (!editingEngine && !form.apiKey.trim()) errors.apiKey = '新增引擎时访问密钥为必填项';
            setFieldErrors(errors);
            setFormError(undefined);
            const firstField = (['name', 'baseUrl', 'model', 'apiKey'] as const).find(
              (f) => errors[f],
            );
            if (firstField) {
              const ids = {
                name: 'admin-engine-name',
                baseUrl: 'admin-engine-base-url',
                model: 'admin-engine-model',
                apiKey: 'admin-engine-api-key',
              } as const;
              window.setTimeout(() => document.getElementById(ids[firstField])?.focus(), 0);
              return;
            }
            saveLock.trigger(() => saveMutation.mutate());
          }}
          className="space-y-3"
        >
          {!editingEngine && (
            <div className="space-y-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3">
              <p className="text-[11px] font-medium text-[var(--ink-secondary)]">
                一键填充主流服务商预设（含管理员专属本机 Ollama）：
              </p>
              <div className="flex flex-wrap gap-1.5">
                {PROVIDER_PRESETS.map((preset) => {
                  const active = selectedPresetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setSelectedPresetId(preset.id);
                        setForm((prev) => ({
                          ...prev,
                          name: nameManuallyEdited ? prev.name : preset.label,
                          api: preset.api,
                          baseUrl: preset.baseUrl,
                          model: preset.modelHint,
                          thinking: preset.thinking,
                          embeddingModel: preset.embeddingHint ?? '',
                        }));
                        clearFieldError('name');
                        clearFieldError('baseUrl');
                        clearFieldError('model');
                      }}
                      className={cn(
                        'inline-flex min-h-8 items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer',
                        active
                          ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                          : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-primary)] hover:border-[var(--border-strong)]',
                      )}
                    >
                      {active && <Check className="h-3 w-3" />}
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field id="admin-engine-name" label="显示名称" required error={fieldErrors.name}>
              <Input
                value={form.name}
                onChange={(e) => {
                  setNameManuallyEdited(Boolean(e.target.value.trim()));
                  setForm({ ...form, name: e.target.value });
                  clearFieldError('name');
                }}
                placeholder="如：全校主阅卷引擎"
              />
            </Field>
            <Field label="协议类型">
              <Select
                aria-label="协议类型"
                value={form.api}
                onChange={(e) => setForm({ ...form, api: e.target.value as Provider['api'] })}
              >
                <option value="openai-completions">OpenAI Chat Completions</option>
                <option value="openai-responses">OpenAI Responses</option>
                <option value="anthropic-messages">Anthropic Messages</option>
                <option value="google-generative-ai">Google Generative AI</option>
              </Select>
            </Field>
          </div>

          <Field id="admin-engine-base-url" label="服务地址" required error={fieldErrors.baseUrl}>
            <Input
              value={form.baseUrl}
              onChange={(e) => {
                setForm({ ...form, baseUrl: e.target.value });
                clearFieldError('baseUrl');
              }}
              placeholder="https://api.openai.com/v1"
              className="font-mono-data"
            />
          </Field>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field id="admin-engine-model" label="批改模型标识" required error={fieldErrors.model}>
              <Input
                value={form.model}
                onChange={(e) => {
                  setForm({ ...form, model: e.target.value });
                  clearFieldError('model');
                }}
                placeholder="gpt-5 / claude-sonnet-4-6 / gemini-2.5-pro"
                className="font-mono-data"
              />
            </Field>
            <Field label="推理强度（Thinking / Effort）">
              <Select
                aria-label="推理强度"
                value={form.thinking}
                onChange={(e) =>
                  setForm({ ...form, thinking: e.target.value as Provider['thinking'] })
                }
              >
                {(Object.keys(THINKING_LABELS) as Provider['thinking'][]).map((lvl) => (
                  <option key={lvl} value={lvl}>
                    {THINKING_LABELS[lvl]}
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          <Field label="向量模型（可选，留空自动使用内置语义检索）">
            <Input
              value={form.embeddingModel}
              onChange={(e) => setForm({ ...form, embeddingModel: e.target.value })}
              placeholder="text-embedding-3-small / BAAI/bge-m3"
              className="font-mono-data"
            />
          </Field>

          <Field
            id="admin-engine-api-key"
            label={`访问密钥${editingEngine ? '（留空保留原密钥）' : ''}`}
            required={!editingEngine}
            error={fieldErrors.apiKey}
          >
            <div className="relative">
              <Input
                type={showApiKey ? 'text' : 'password'}
                autoComplete="new-password"
                value={form.apiKey}
                onChange={(e) => {
                  setForm({ ...form, apiKey: e.target.value });
                  clearFieldError('apiKey');
                }}
                placeholder={editingEngine ? '已加密存储，如需轮换请输入新密钥' : 'sk-...'}
                className="pr-9 font-mono-data"
              />
              <button
                type="button"
                aria-label={showApiKey ? '隐藏访问密钥' : '显示访问密钥'}
                onClick={() => setShowApiKey((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                {showApiKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <Field label="输入单价（$/1M Token）">
              <Input
                type="number"
                step="0.01"
                min="0"
                value={form.inputCost}
                onChange={(e) => setForm({ ...form, inputCost: e.target.value })}
                className="font-mono-data text-right"
              />
            </Field>
            <Field label="输出单价（$/1M Token）">
              <Input
                type="number"
                step="0.01"
                min="0"
                value={form.outputCost}
                onChange={(e) => setForm({ ...form, outputCost: e.target.value })}
                className="font-mono-data text-right"
              />
            </Field>
          </div>

          <label className="flex items-center gap-2 rounded-lg border border-[var(--brand-border)]/70 bg-[var(--brand-tint)]/50 px-3 py-2.5 text-xs text-[var(--brand-ink)] cursor-pointer select-none">
            <Checkbox
              checked={form.shared}
              onCheckedChange={(v) => setForm({ ...form, shared: Boolean(v) })}
            />
            <span>全校共享此 AI 引擎（所有教师可直接选用，无法查看密钥）</span>
          </label>
        </form>
      </ModalDialog>

      <ConfirmDialog
        open={Boolean(deletingEngine)}
        onOpenChange={(v) => {
          if (!v && (deleteMutation.isPending || deleteLock.locked)) return;
          if (!v) {
            setDeletingEngine(null);
            setDeleteError(undefined);
          }
        }}
        title={`确认删除 AI 引擎「${deletingEngine?.name ?? ''}」？`}
        description="删除后无法恢复；引用此引擎的阅卷任务需要切换其他可用批改模型。"
        confirmLabel="确认删除"
        loading={deleteMutation.isPending || deleteLock.locked}
        error={deleteError}
        onConfirm={() => {
          if (!deletingEngine) return;
          setDeleteError(undefined);
          deleteLock.trigger(() => deleteMutation.mutate(deletingEngine.id));
        }}
      />
    </div>
  );
}
