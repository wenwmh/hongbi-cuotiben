import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DiscoveredModel, ModelCatalogEntry, Provider } from '@hongbi/schema';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import {
  API_PROTOCOL_LABELS,
  EMPTY_PROVIDER,
  PRICING_CATALOG_SOURCE_LABELS,
  PROVIDER_PRESET_GROUPS,
  PROVIDER_PRESETS,
  THINKING_LABELS,
  applyPriceMultiplier,
  formatUsdPrice,
  inferCatalogProviderFromBaseUrl,
  matchCatalogEntryLocal,
  providerMatchesAlias,
  type ProviderFormState,
} from '@/lib/providerPresets';
import { useSubmitLock } from '@/lib/useSubmitLock';
import {
  Button,
  DialogActionBar,
  Field,
  Input,
  ModalDialog,
  Select,
  cn,
} from '@/components/ui/primitives';
import { Checkbox } from '@/components/ui/controls';
import { useToast } from '@/app/providers';

export interface EngineFormModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editingEngine: Provider | null;
  isAdmin: boolean;
  defaultShared?: boolean;
  onSaved?: (saved: Provider, isEdit: boolean, configChanged?: boolean) => void;
}

const MULTIPLIER_PRESETS = [
  { value: 1, label: '1× 官方' },
  { value: 0.5, label: '0.5×' },
  { value: 0.2, label: '0.2×' },
  { value: 0.1, label: '0.1×' },
] as const;

type FormFieldKey = 'name' | 'baseUrl' | 'model' | 'apiKey';

interface BasePriceSnapshot {
  inputCost: number;
  outputCost: number;
  sourceLabel: string;
}

function formatSourceLabel(rawSource?: string, fallbackUsed?: boolean): string {
  if (!rawSource || rawSource === 'builtin') {
    return fallbackUsed ? '内置目录' : '内置目录';
  }
  if (rawSource === 'models_dev' || rawSource === 'models.dev') return 'models.dev';
  if (rawSource === 'openrouter') return 'OpenRouter';
  if (rawSource === 'litellm') return 'LiteLLM';
  if (rawSource === 'custom') return '自定义目录';
  return rawSource;
}

function isLocalUrl(raw: string): boolean {
  try {
    const h = new URL(raw.trim()).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
  } catch {
    return false;
  }
}

export function EngineFormModal(props: EngineFormModalProps) {
  if (!props.open) return null;
  return (
    <EngineFormModalInner
      key={props.editingEngine ? `edit-${props.editingEngine.id}` : 'create'}
      {...props}
    />
  );
}

function EngineFormModalInner({
  open,
  onOpenChange,
  editingEngine,
  isAdmin,
  defaultShared = false,
  onSaved,
}: EngineFormModalProps) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const saveLock = useSubmitLock();
  const formId = isAdmin ? 'admin-engine-form' : 'provider-settings-form';

  const [form, setForm] = useState<ProviderFormState>(() =>
    editingEngine
      ? {
          name: editingEngine.name,
          api: editingEngine.api,
          baseUrl: editingEngine.baseUrl,
          model: editingEngine.model,
          thinking: editingEngine.thinking ?? 'off',
          embeddingModel: editingEngine.embeddingModel ?? '',
          apiKey: '',
          shared: editingEngine.shared,
          inputCost: String(editingEngine.inputCost),
          outputCost: String(editingEngine.outputCost),
        }
      : { ...EMPTY_PROVIDER, shared: defaultShared },
  );
  const [selectedPresetId, setSelectedPresetId] = useState<string>('');
  const [nameManuallyEdited, setNameManuallyEdited] = useState(() => Boolean(editingEngine));
  const [showApiKey, setShowApiKey] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FormFieldKey, string>>>({});
  const [formError, setFormError] = useState<string>();

  // 模型拉取与下拉面板状态
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredModel[]>([]);
  const [discoverSource, setDiscoverSource] = useState<'upstream' | 'catalog_fallback' | null>(null);
  const [discoverWarning, setDiscoverWarning] = useState<string>();
  const [discoverError, setDiscoverError] = useState<string>();
  const [discoverOpen, setDiscoverOpen] = useState(false);
  const [discoverSearch, setDiscoverSearch] = useState('');
  const [discoverFilter, setDiscoverFilter] = useState<'recommended' | 'all'>('recommended');

  // 本地目录即时联想
  const [modelInputFocused, setModelInputFocused] = useState(false);

  // 高级选项：向量模型 + 计费倍率 + 手动覆写单价
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [multiplierInput, setMultiplierInput] = useState('1');
  const [costManuallyOverridden, setCostManuallyOverridden] = useState(() => Boolean(editingEngine));
  const [selectedDiscoveredPrice, setSelectedDiscoveredPrice] = useState<{
    modelId: string;
    price: BasePriceSnapshot;
  } | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const capabilityRetryLocksRef = useRef(new Set<string>());

  const target = useMemo(
    () => ({ api: form.api, baseUrl: form.baseUrl.trim(), model: form.model.trim() }),
    [form.api, form.baseUrl, form.model],
  );
  const [settledTarget, setSettledTarget] = useState(target);
  const [retryingCapabilityKey, setRetryingCapabilityKey] = useState<string | null>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettledTarget(target), 250);
    return () => window.clearTimeout(timer);
  }, [target]);
  const capabilities = useQuery({
    queryKey: ['model-capabilities', target],
    queryFn: () => api.getModelCapabilities(target),
    enabled: open && target === settledTarget && Boolean(target.model && target.baseUrl),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  const retryCapabilities = async () => {
    const targetKey = JSON.stringify(target);
    if (capabilityRetryLocksRef.current.has(targetKey)) return;
    capabilityRetryLocksRef.current.add(targetKey);
    setRetryingCapabilityKey(targetKey);
    try {
      await capabilities.refetch();
    } finally {
      capabilityRetryLocksRef.current.delete(targetKey);
      setRetryingCapabilityKey((current) => current === targetKey ? null : current);
    }
  };
  const retryingCurrentCapability = retryingCapabilityKey === JSON.stringify(target);
  const supportsMax = capabilities.isSuccess && capabilities.data.supportsMax === true;
  const restrictedTaskNames = capabilities.isSuccess
    ? (capabilities.data.restrictedTasks ?? []).flatMap((level) => level === 'low'
      ? ['连通性测试、试卷排序和单题提取']
      : ['班级总结、订正检查、错题提示和变式练习'])
    : [];
  const maxBlocked = form.thinking === 'max' && !supportsMax;
  const maxHint = !target.model || !target.baseUrl
    ? '填写服务地址和批改模型后可确认 max 支持情况。'
    : capabilities.isPending
      ? '正在确认模型是否支持 max…'
      : capabilities.isError
        ? '能力核验失败，当前无法确认 max 支持情况。'
        : '当前模型与接口未确认支持 max，请选择其他推理强度或更换模型。';

  const catalogQuery = useQuery({
    queryKey: ['model-catalog'],
    queryFn: () => api.getModelCatalog(),
    enabled: open,
    staleTime: 5 * 60 * 1000,
  });

  const catalogEntries = useMemo(() => catalogQuery.data?.entries ?? [], [catalogQuery.data]);
  const catalogSourceDisplay = useMemo(() => {
    const snap = catalogQuery.data;
    if (!snap) return '定价目录';
    if (snap.fallbackUsed) return '内置目录';
    return PRICING_CATALOG_SOURCE_LABELS[snap.source] ?? snap.source;
  }, [catalogQuery.data]);

  // 切换预设时保留已明确选择的 max，待新协议和模型确认能力后再允许保存。
  const availablePresets = useMemo(
    () => PROVIDER_PRESETS.filter((p) => !p.adminOnly || isAdmin)
      .map((p) => form.thinking === 'max' ? { ...p, thinking: form.thinking } : p),
    [isAdmin, form.thinking],
  );

  const selectedPreset = useMemo(
    () => availablePresets.find((p) => p.id === selectedPresetId) ?? null,
    [availablePresets, selectedPresetId],
  );

  const preferredCatalogProvider = useMemo(
    () => selectedPreset?.catalogProvider ?? inferCatalogProviderFromBaseUrl(form.baseUrl),
    [selectedPreset, form.baseUrl],
  );

  const numericMultiplier = useMemo(() => {
    const n = Number(multiplierInput);
    if (!Number.isFinite(n) || n < 0) return 1;
    return n;
  }, [multiplierInput]);

  const matchedCatalogEntry: ModelCatalogEntry | null = useMemo(() => {
    const trimmed = form.model.trim();
    if (!trimmed || catalogEntries.length === 0) return null;
    return matchCatalogEntryLocal(trimmed, catalogEntries, preferredCatalogProvider);
  }, [form.model, catalogEntries, preferredCatalogProvider]);

  const activeBasePrice: BasePriceSnapshot | null = useMemo(() => {
    const trimmed = form.model.trim();
    if (!trimmed) return null;
    if (selectedDiscoveredPrice && selectedDiscoveredPrice.modelId === trimmed) {
      return selectedDiscoveredPrice.price;
    }
    if (matchedCatalogEntry) {
      return {
        inputCost: matchedCatalogEntry.inputCost,
        outputCost: matchedCatalogEntry.outputCost,
        sourceLabel: formatSourceLabel(
          matchedCatalogEntry.source || catalogQuery.data?.source,
          catalogQuery.data?.fallbackUsed,
        ),
      };
    }
    return null;
  }, [form.model, selectedDiscoveredPrice, matchedCatalogEntry, catalogQuery.data]);

  // 自动回填目录定价（当未手动覆写单价且命中目录价时）
  useEffect(() => {
    if (!open || costManuallyOverridden) return;
    if (!activeBasePrice) {
      if (!editingEngine) {
        setForm((prev) =>
          prev.inputCost === '0' && prev.outputCost === '0'
            ? prev
            : { ...prev, inputCost: '0', outputCost: '0' },
        );
      }
      return;
    }
    const nextIn = String(applyPriceMultiplier(activeBasePrice.inputCost, numericMultiplier));
    const nextOut = String(applyPriceMultiplier(activeBasePrice.outputCost, numericMultiplier));
    setForm((prev) =>
      prev.inputCost === nextIn && prev.outputCost === nextOut
        ? prev
        : { ...prev, inputCost: nextIn, outputCost: nextOut },
    );
  }, [open, costManuallyOverridden, activeBasePrice, numericMultiplier, editingEngine]);

  const clearFieldError = (field: FormFieldKey) => {
    setFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  // 上游实时拉取模型
  const discoverMutation = useMutation({
    mutationFn: () =>
      api.discoverModels({
        api: form.api,
        baseUrl: form.baseUrl.trim(),
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        ...(editingEngine ? { providerId: editingEngine.id } : {}),
      }),
    onSuccess: (res) => {
      setDiscoverError(undefined);
      setDiscoveredModels(res.models);
      setDiscoverSource(res.source);
      setDiscoverWarning(res.warning);
      setDiscoverSearch('');
      const hasVision = res.models.some((m) => !m.isEmbedding && m.supportsVision);
      setDiscoverFilter(hasVision ? 'recommended' : 'all');
      setDiscoverOpen(true);
      setModelInputFocused(false);
      window.setTimeout(() => searchInputRef.current?.focus(), 0);
    },
    onError: (err) => {
      setDiscoverError((err as Error).message);
      setDiscoverOpen(false);
    },
  });

  const handleDiscoverClick = () => {
    setDiscoverError(undefined);
    const trimmedUrl = form.baseUrl.trim();
    if (!trimmedUrl) {
      setFieldErrors((prev) => ({ ...prev, baseUrl: '请先填写服务地址，再获取模型列表' }));
      document.getElementById('engine-form-base-url')?.focus();
      return;
    }
    try {
      new URL(trimmedUrl);
    } catch {
      setFieldErrors((prev) => ({ ...prev, baseUrl: '请输入完整的 http:// 或 https:// 服务地址' }));
      document.getElementById('engine-form-base-url')?.focus();
      return;
    }
    if (!editingEngine && !form.apiKey.trim() && !isLocalUrl(trimmedUrl)) {
      setFieldErrors((prev) => ({ ...prev, apiKey: '请先填写访问密钥，再获取模型列表' }));
      document.getElementById('engine-form-api-key')?.focus();
      return;
    }
    discoverMutation.mutate();
  };

  const discoveredEmbeddingModels = useMemo(
    () => discoveredModels.filter((m) => m.isEmbedding),
    [discoveredModels],
  );

  const visibleDiscoveredModels = useMemo(() => {
    const q = discoverSearch.trim().toLowerCase();
    return discoveredModels.filter((m) => {
      if (discoverFilter === 'recommended') {
        if (m.isEmbedding) return false;
        const hasAnyVision = discoveredModels.some((item) => !item.isEmbedding && item.supportsVision);
        if (hasAnyVision && !m.supportsVision && !q) return false;
      }
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        (m.ownedBy ?? '').toLowerCase().includes(q)
      );
    });
  }, [discoveredModels, discoverSearch, discoverFilter]);

  // 本地定价目录即时联想候选（未打开上游面板时生效）
  const localCatalogSuggestions = useMemo(() => {
    if (!modelInputFocused || discoverOpen || catalogEntries.length === 0) return [];
    const q = form.model.trim().toLowerCase();
    const seen = new Set<string>();
    const ranked: Array<{ entry: ModelCatalogEntry; score: number }> = [];

    for (const entry of catalogEntries) {
      if (entry.isEmbedding) continue;
      const idLower = entry.id.toLowerCase();
      const nameLower = entry.name.toLowerCase();
      const providerMatch = providerMatchesAlias(entry.provider, preferredCatalogProvider);
      if (q) {
        if (!idLower.includes(q) && !nameLower.includes(q)) continue;
      } else if (preferredCatalogProvider && !providerMatch) {
        continue;
      }
      if (seen.has(idLower)) continue;
      seen.add(idLower);

      let score = 0;
      if (providerMatch) score += 50;
      if (q && idLower.startsWith(q)) score += 40;
      else if (q && idLower.includes(q)) score += 20;
      if (entry.supportsVision) score += 15;
      if (entry.inputCost > 0 || entry.outputCost > 0) score += 10;
      ranked.push({ entry, score });
    }

    ranked.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
    return ranked.slice(0, 8).map((r) => r.entry);
  }, [modelInputFocused, discoverOpen, catalogEntries, form.model, preferredCatalogProvider]);

  const handleSelectDiscoveredModel = (m: DiscoveredModel) => {
    setForm((prev) => ({ ...prev, model: m.id }));
    clearFieldError('model');
    setDiscoverOpen(false);
    if (m.priceMatched && m.inputCost !== undefined && m.outputCost !== undefined) {
      const priceSnap: BasePriceSnapshot = {
        inputCost: m.inputCost,
        outputCost: m.outputCost,
        sourceLabel: formatSourceLabel(m.priceSource, catalogQuery.data?.fallbackUsed),
      };
      setSelectedDiscoveredPrice({ modelId: m.id, price: priceSnap });
      if (!costManuallyOverridden || editingEngine) {
        setCostManuallyOverridden(false);
        setForm((prev) => ({
          ...prev,
          model: m.id,
          inputCost: String(applyPriceMultiplier(m.inputCost!, numericMultiplier)),
          outputCost: String(applyPriceMultiplier(m.outputCost!, numericMultiplier)),
        }));
      }
    } else {
      setSelectedDiscoveredPrice(null);
    }
  };

  const handleSelectCatalogSuggestion = (entry: ModelCatalogEntry) => {
    setSelectedDiscoveredPrice({
      modelId: entry.id,
      price: {
        inputCost: entry.inputCost,
        outputCost: entry.outputCost,
        sourceLabel: formatSourceLabel(entry.source || catalogQuery.data?.source, catalogQuery.data?.fallbackUsed),
      },
    });
    setModelInputFocused(false);
    clearFieldError('model');
    setCostManuallyOverridden(false);
    setForm((prev) => ({
      ...prev,
      model: entry.id,
      inputCost: String(applyPriceMultiplier(entry.inputCost, numericMultiplier)),
      outputCost: String(applyPriceMultiplier(entry.outputCost, numericMultiplier)),
    }));
  };

  const handleMultiplierChange = (nextStr: string) => {
    setMultiplierInput(nextStr);
    const num = Number(nextStr);
    if (!Number.isFinite(num) || num < 0) return;
    if (activeBasePrice) {
      setCostManuallyOverridden(false);
      setForm((prev) => ({
        ...prev,
        inputCost: String(applyPriceMultiplier(activeBasePrice.inputCost, num)),
        outputCost: String(applyPriceMultiplier(activeBasePrice.outputCost, num)),
      }));
    }
  };

  const handleRestoreCatalogPrice = () => {
    if (!activeBasePrice) return;
    setMultiplierInput('1');
    setCostManuallyOverridden(false);
    setForm((prev) => ({
      ...prev,
      inputCost: String(activeBasePrice.inputCost),
      outputCost: String(activeBasePrice.outputCost),
    }));
  };

  const probeSensitiveChanged = Boolean(
    editingEngine &&
      (form.api !== editingEngine.api ||
        form.baseUrl.trim() !== editingEngine.baseUrl ||
        form.model.trim() !== editingEngine.model ||
        Boolean(form.apiKey.trim())),
  );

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
        const configChanged = Boolean(
          patch.api !== undefined ||
            patch.baseUrl !== undefined ||
            patch.model !== undefined ||
            patch.apiKey !== undefined,
        );
        const saved = await api.updateProvider(editingEngine.id, patch);
        return { saved, configChanged };
      }
      const saved = await api.createProvider({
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
      return { saved, configChanged: false };
    },
    onSuccess: ({ saved, configChanged }) => {
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'engines'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
      onOpenChange(false);
      push(
        editingEngine
          ? configChanged
            ? 'AI 引擎配置已更新，请重新执行连通与视觉读图测试'
            : 'AI 引擎配置已更新'
          : '已接入新 AI 引擎',
        'success',
      );
      onSaved?.(saved, Boolean(editingEngine), configChanged);
    },
    onError: (err) => setFormError((err as Error).message),
    onSettled: () => saveLock.release(),
  });

  const handleClose = () => {
    if (saveMutation.isPending || saveLock.locked) return;
    onOpenChange(false);
    setFieldErrors({});
    setFormError(undefined);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (saveLock.lockedRef.current || maxBlocked) return;
    const errors: Partial<Record<FormFieldKey, string>> = {};
    if (!form.name.trim()) errors.name = '请填写引擎显示名称';
    if (!form.baseUrl.trim()) errors.baseUrl = '请填写服务地址';
    if (!form.model.trim()) errors.model = '请填写批改模型标识';
    if (!editingEngine && !form.apiKey.trim()) errors.apiKey = '新增引擎时访问密钥为必填项';
    setFieldErrors(errors);
    setFormError(undefined);
    const firstField = (['name', 'baseUrl', 'apiKey', 'model'] as const).find((f) => errors[f]);
    if (firstField) {
      const ids: Record<FormFieldKey, string> = {
        name: 'engine-form-name',
        baseUrl: 'engine-form-base-url',
        apiKey: 'engine-form-api-key',
        model: 'engine-form-model',
      };
      window.setTimeout(() => document.getElementById(ids[firstField])?.focus(), 0);
      return;
    }
    saveLock.trigger(() => saveMutation.mutate());
  };

  const advancedSummaryBadges = useMemo(() => {
    const tags: string[] = [];
    if (form.embeddingModel.trim()) tags.push(`向量: ${form.embeddingModel.trim()}`);
    if (numericMultiplier !== 1) tags.push(`${numericMultiplier}× 折算`);
    if (costManuallyOverridden && !editingEngine) tags.push('已覆写单价');
    else if (
      editingEngine &&
      (Number(form.inputCost || 0) !== editingEngine.inputCost ||
        Number(form.outputCost || 0) !== editingEngine.outputCost)
    ) {
      tags.push('单价已变更');
    }
    return tags;
  }, [form.embeddingModel, form.inputCost, form.outputCost, numericMultiplier, costManuallyOverridden, editingEngine]);

  const effectiveInputDisplay = formatUsdPrice(Number(form.inputCost || 0));
  const effectiveOutputDisplay = formatUsdPrice(Number(form.outputCost || 0));

  return (
    <ModalDialog
      open={open}
      preventClose={saveMutation.isPending || saveLock.locked}
      onOpenChange={(nextOpen) => {
        if (nextOpen) onOpenChange(true);
        else handleClose();
      }}
      title={editingEngine ? `编辑 AI 引擎 · ${editingEngine.name}` : '接入 AI 引擎'}
      description={
        isAdmin
          ? '支持中转站、主流官方模型服务与本机 Ollama；填好地址与密钥即可实时拉取可用模型并自动匹配定价目录。'
          : '支持中转站与主流大模型服务；填好地址与密钥即可实时拉取可用模型并自动匹配定价目录。'
      }
      widthClass="max-w-xl"
      footer={
        <DialogActionBar error={formError}>
          <Button
            variant="secondary"
            disabled={saveMutation.isPending || saveLock.locked}
            onClick={handleClose}
          >
            取消
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            disabled={maxBlocked}
            loading={saveMutation.isPending || saveLock.locked}
          >
            {editingEngine ? '保存修改' : '接入引擎'}
          </Button>
        </DialogActionBar>
      }
    >
      <form id={formId} onSubmit={handleSubmit} className="space-y-3.5">
        {probeSensitiveChanged && (
          <div
            role="status"
            data-slot="engine-probe-stale-warning"
            className="flex items-start gap-2 rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-3 py-2 text-xs text-[var(--ink-primary)]"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--verdict-review)]" />
            <span>已修改模型、服务地址、协议或密钥，保存后该引擎将标为「待重新测试」，需重新校验文本连通与视觉读图能力。</span>
          </div>
        )}
        {/* 1. 分组服务商预设下拉（仅新增模式显示，只填协议/地址/默认名，绝不塞入旧模型 ID） */}
        {!editingEngine && (
          <Field id="engine-form-preset" label="接入方式 / 服务商预设">
            <Select
              id="engine-form-preset"
              aria-label="接入方式 / 服务商预设"
              value={selectedPresetId}
              onValueChange={(id) => {
                setSelectedPresetId(id);
                const preset = availablePresets.find((p) => p.id === id);
                if (!preset) return;
                setForm((prev) => ({
                  ...prev,
                  name: nameManuallyEdited ? prev.name : preset.label,
                  api: preset.api,
                  baseUrl: preset.baseUrl,
                  thinking: preset.thinking,
                }));
                clearFieldError('name');
                clearFieldError('baseUrl');
                setDiscoverError(undefined);
              }}
              placeholder="选择服务商预设（可选，或直接填写下方字段）"
              options={[
                { value: '', label: '选择服务商预设（可选，或直接填写下方字段）' },
                ...PROVIDER_PRESET_GROUPS.flatMap((group) =>
                  availablePresets
                    .filter((preset) => preset.group === group.id)
                    .map((preset) => ({
                      value: preset.id,
                      label: preset.label,
                      group: group.id,
                      groupLabel: group.label,
                    })),
                ),
              ]}
            />
          </Field>
        )}

        {/* 2. 显示名称 + 协议类型 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field id="engine-form-name" label="显示名称" required error={fieldErrors.name}>
            <Input
              value={form.name}
              onChange={(e) => {
                setNameManuallyEdited(Boolean(e.target.value.trim()));
                setForm({ ...form, name: e.target.value });
                clearFieldError('name');
              }}
              placeholder={isAdmin ? '如：全校主阅卷引擎' : '如：我的主阅卷引擎'}
            />
          </Field>
          <Field label="协议类型">
            <Select
              aria-label="协议类型"
              value={form.api}
              onChange={(e) => setForm({ ...form, api: e.target.value as Provider['api'] })}
            >
              {(Object.keys(API_PROTOCOL_LABELS) as Provider['api'][]).map((k) => (
                <option key={k} value={k}>
                  {API_PROTOCOL_LABELS[k]}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {/* 3. 服务地址 */}
        <Field
          id="engine-form-base-url"
          label="服务地址（Base URL）"
          required
          error={fieldErrors.baseUrl}
        >
          <Input
            value={form.baseUrl}
            onChange={(e) => {
              setForm({ ...form, baseUrl: e.target.value });
              clearFieldError('baseUrl');
              setDiscoverError(undefined);
            }}
            placeholder="https://api.openai.com/v1"
            className="font-mono-data"
          />
        </Field>

        {/* 4. 访问密钥（位于批改模型之前，填完地址和密钥即可直接拉取模型） */}
        <Field
          id="engine-form-api-key"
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
                setDiscoverError(undefined);
              }}
              placeholder={editingEngine ? '已加密存储，如需轮换请输入新密钥' : 'sk-...'}
              className="pr-9 font-mono-data"
            />
            <button
              type="button"
              aria-label={showApiKey ? '隐藏访问密钥' : '显示访问密钥'}
              onClick={() => setShowApiKey((v) => !v)}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-[4px] p-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              {showApiKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            </button>
          </div>
        </Field>

        {/* 5. 批改模型 + 实时获取模型 + 可搜索下拉面板 + 自动定价提示条 */}
        <Field id="engine-form-model" label="批改模型" required error={fieldErrors.model}>
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <Input
                  value={form.model}
                  onFocus={() => setModelInputFocused(true)}
                  onBlur={() => window.setTimeout(() => setModelInputFocused(false), 120)}
                  onChange={(e) => {
                    setForm({ ...form, model: e.target.value });
                    setSelectedDiscoveredPrice(null);
                    clearFieldError('model');
                  }}
                  placeholder="点击右侧获取模型，或手动输入模型标识"
                  className="font-mono-data"
                />

                {/* 本地定价目录轻量联想 */}
                {localCatalogSuggestions.length > 0 && (
                  <div
                    role="listbox"
                    aria-label="目录联想模型"
                    className="absolute left-0 right-0 top-full z-30 mt-1 max-h-48 overflow-y-auto rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] py-1 shadow-[var(--shadow-popover)]"
                  >
                    <div className="flex items-center justify-between px-2.5 py-1 text-[10px] text-[var(--ink-muted)]">
                      <span>定价目录候选（{catalogSourceDisplay}）</span>
                      <span>$/1M Token</span>
                    </div>
                    {localCatalogSuggestions.map((entry) => (
                      <button
                        key={`${entry.provider}-${entry.id}`}
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => handleSelectCatalogSuggestion(entry)}
                        className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-subtle)] cursor-pointer"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-mono-data font-medium text-[var(--ink-primary)]">
                            {entry.id}
                          </span>
                          {entry.supportsVision && (
                            <span className="shrink-0 rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1 py-0 text-[10px] text-[var(--brand-ink)]">
                              视觉
                            </span>
                          )}
                          {entry.supportsReasoning && (
                            <span className="shrink-0 rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-1 py-0 text-[10px] text-[var(--verdict-review)]">
                              推理
                            </span>
                          )}
                        </span>
                        <span className="shrink-0 font-mono-data text-[11px] text-[var(--ink-muted)]">
                          ${formatUsdPrice(entry.inputCost)} / ${formatUsdPrice(entry.outputCost)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <Button
                type="button"
                variant="secondary"
                size="md"
                loading={discoverMutation.isPending}
                onClick={handleDiscoverClick}
                className="shrink-0 whitespace-nowrap"
              >
                {!discoverMutation.isPending && <RefreshCw className="h-3.5 w-3.5" />}
                获取模型
              </Button>
            </div>

            {discoverError && (
              <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
                {discoverError}
              </p>
            )}

            {/* 拉取到的可搜索模型下拉面板 */}
            {discoverOpen && (
              <div
                data-testid="discovered-models-panel"
                className="overflow-hidden rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)]"
              >
                {discoverWarning && (
                  <div className="flex items-start gap-2 border-b border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-3 py-2 text-[11px] text-[var(--verdict-review)]">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{discoverWarning}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-2">
                  <div className="relative min-w-0 flex-1">
                    <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
                    <input
                      ref={searchInputRef}
                      type="text"
                      aria-label="筛选模型列表"
                      value={discoverSearch}
                      onChange={(e) => setDiscoverSearch(e.target.value)}
                      placeholder="按名称或 ID 过滤模型…"
                      className="h-7 w-full rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] pl-7 pr-2 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--brand)] focus:outline-none"
                    />
                  </div>
                  <div className="inline-flex shrink-0 items-center rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setDiscoverFilter('recommended')}
                      className={cn(
                        'rounded-[3px] px-2 py-0.5 font-medium transition-colors cursor-pointer',
                        discoverFilter === 'recommended'
                          ? 'bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                          : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                      )}
                    >
                      视觉 / 推荐
                    </button>
                    <button
                      type="button"
                      onClick={() => setDiscoverFilter('all')}
                      className={cn(
                        'rounded-[3px] px-2 py-0.5 font-medium transition-colors cursor-pointer',
                        discoverFilter === 'all'
                          ? 'bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                          : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                      )}
                    >
                      全部 ({discoveredModels.length})
                    </button>
                  </div>
                  <button
                    type="button"
                    aria-label="收起模型列表"
                    onClick={() => setDiscoverOpen(false)}
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-black/5 hover:text-[var(--ink-primary)] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="max-h-52 overflow-y-auto divide-y divide-[var(--border-default)]/60">
                  {visibleDiscoveredModels.length === 0 ? (
                    <div className="px-3 py-5 text-center text-xs text-[var(--ink-muted)]">
                      未找到匹配「{discoverSearch}」的模型，可切换「全部」或直接手动输入
                    </div>
                  ) : (
                    visibleDiscoveredModels.map((m) => {
                      const active = form.model.trim() === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => handleSelectDiscoveredModel(m)}
                          className={cn(
                            'flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors cursor-pointer',
                            active
                              ? 'bg-[var(--brand-tint)]/75'
                              : 'hover:bg-[var(--bg-subtle)]',
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-mono-data text-xs font-medium text-[var(--ink-primary)]">
                                {m.id}
                              </span>
                              {m.supportsVision && (
                                <span className="rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-1.5 py-0 text-[10px] font-medium text-[var(--brand-ink)]">
                                  视觉
                                </span>
                              )}
                              {m.supportsReasoning && (
                                <span className="rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-1.5 py-0 text-[10px] font-medium text-[var(--verdict-review)]">
                                  推理
                                </span>
                              )}
                              {m.isEmbedding && (
                                <span className="rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1.5 py-0 text-[10px] font-medium text-[var(--ink-muted)]">
                                  向量
                                </span>
                              )}
                            </div>
                            {m.name && m.name !== m.id && (
                              <p className="mt-0.5 truncate text-[11px] text-[var(--ink-muted)]">
                                {m.name}
                              </p>
                            )}
                          </div>
                          <span className="shrink-0 font-mono-data text-[11px] text-[var(--ink-secondary)]">
                            {m.priceMatched && m.inputCost !== undefined && m.outputCost !== undefined
                              ? `$${formatUsdPrice(m.inputCost)} / $${formatUsdPrice(m.outputCost)}`
                              : '未标价'}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>

                <div className="flex items-center justify-between border-t border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[10px] text-[var(--ink-muted)]">
                  <span>
                    {discoverSource === 'catalog_fallback'
                      ? '来源：定价目录推荐'
                      : `已从上游拉取 ${discoveredModels.length} 个模型`}
                  </span>
                  <span>单价单位：$/1M Token（输入 / 输出）</span>
                </div>
              </div>
            )}

            {/* 单行精致定价元信息提示条 */}
            {form.model.trim() && (
              <div
                data-testid="model-pricing-hint"
                className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--ink-secondary)]"
              >
                {activeBasePrice ? (
                  <span className="flex min-w-0 flex-wrap items-center gap-1">
                    <Sparkles className="h-3 w-3 shrink-0 text-[var(--brand)]" />
                    {costManuallyOverridden ? (
                      <>
                        <span>当前单价：</span>
                        <span className="font-mono-data font-medium text-[var(--ink-primary)]">
                          ${effectiveInputDisplay} / ${effectiveOutputDisplay}
                        </span>
                        <span className="text-[var(--ink-muted)]">
                          （目录价 ${formatUsdPrice(activeBasePrice.inputCost)} / $
                          {formatUsdPrice(activeBasePrice.outputCost)} · {activeBasePrice.sourceLabel}）
                        </span>
                      </>
                    ) : numericMultiplier !== 1 ? (
                      <>
                        <span>目录价</span>
                        <span className="font-mono-data text-[var(--ink-muted)]">
                          ${formatUsdPrice(activeBasePrice.inputCost)}/${formatUsdPrice(activeBasePrice.outputCost)}
                        </span>
                        <span>· {numericMultiplier}× 折算为</span>
                        <span className="font-mono-data font-medium text-[var(--brand-ink)]">
                          ${effectiveInputDisplay} / ${effectiveOutputDisplay}
                        </span>
                        <span className="text-[var(--ink-muted)]">
                          （$/1M · {activeBasePrice.sourceLabel}）
                        </span>
                      </>
                    ) : (
                      <>
                        <span>目录定价：</span>
                        <span className="font-mono-data font-medium text-[var(--ink-primary)]">
                          ${formatUsdPrice(activeBasePrice.inputCost)} / $
                          {formatUsdPrice(activeBasePrice.outputCost)}
                        </span>
                        <span className="text-[var(--ink-muted)]">
                          （每百万 Token · 来源 {activeBasePrice.sourceLabel}）
                        </span>
                      </>
                    )}
                  </span>
                ) : (
                  <span className="text-[var(--ink-muted)]">
                    未命中公开定价，默认按 $0 估算，可在高级选项覆写
                  </span>
                )}

                {discoveredModels.length > 0 && !discoverOpen && (
                  <button
                    type="button"
                    onClick={() => setDiscoverOpen(true)}
                    className="shrink-0 text-[11px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
                  >
                    已获取列表 ({discoveredModels.length})
                  </button>
                )}
              </div>
            )}
          </div>
        </Field>

        {/* 6. 推理强度 */}
        <Field
          label="推理强度（Thinking / Effort）"
          error={maxBlocked && !capabilities.isPending && !capabilities.isError ? maxHint : undefined}
          hint={maxBlocked && capabilities.isPending ? maxHint : undefined}
        >
          <div className="space-y-2">
            <Select
              aria-label="推理强度"
              value={form.thinking}
              onChange={(e) => setForm({ ...form, thinking: e.target.value as Provider['thinking'] })}
            >
              {(Object.keys(THINKING_LABELS) as Provider['thinking'][]).map((lvl) => (
                <option key={lvl} value={lvl} disabled={lvl === 'max' && !supportsMax}>
                  {THINKING_LABELS[lvl]}
                  {lvl === 'max' && !supportsMax && !maxBlocked ? ' · 暂不可用' : ''}
                </option>
              ))}
            </Select>
            {(capabilities.isError || retryingCurrentCapability) && target.model && target.baseUrl && (
              <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--danger)]">
                <span>{retryingCurrentCapability ? '正在重新核验当前模型能力…' : maxHint}</span>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={capabilities.isFetching || retryingCurrentCapability}
                  onClick={() => void retryCapabilities()}
                >
                  {retryingCurrentCapability || capabilities.isFetching ? '正在重新核验…' : '重新核验'}
                </Button>
              </div>
            )}
            {supportsMax && form.thinking === 'max' && restrictedTaskNames.length > 0 && (
              <p role="status" className="text-xs text-[var(--ink-secondary)]">
                max 可用于常规批改。{restrictedTaskNames.join('、')}因模型缺少对应低档位而受限，任务仍按原上限执行并报告原因，不会自动提高档位或切换引擎。
              </p>
            )}
          </div>
        </Field>

        {/* 7. 全校共享勾选框 */}
        <label
          className={cn(
            'flex items-center gap-2 rounded-[4px] border px-3 py-2 text-xs cursor-pointer select-none',
            isAdmin
              ? 'border-[var(--brand-border)]/70 bg-[var(--brand-tint)]/50 text-[var(--brand-ink)]'
              : 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)]',
          )}
        >
          <Checkbox
            checked={form.shared}
            onCheckedChange={(v) => setForm({ ...form, shared: Boolean(v) })}
          />
          <span>
            {isAdmin
              ? '全校共享此 AI 引擎（所有教师可直接选用，无法查看密钥）'
              : '允许全校其他教师共享此引擎（他人仅可调用，无法查看密钥）'}
          </span>
        </label>

        {/* 8. 折叠区：高级选项（向量模型 + 计费倍率 + 手动单价覆写） */}
        <div className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
          <button
            type="button"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 bg-[var(--bg-subtle)]/70 px-3 py-2 text-left text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span>高级选项：向量模型与计费覆写</span>
              {advancedSummaryBadges.map((tag) => (
                <span
                  key={tag}
                  className="max-w-[160px] truncate rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0 text-[10px] font-normal text-[var(--ink-muted)]"
                >
                  {tag}
                </span>
              ))}
            </span>
            {advancedOpen ? (
              <ChevronUp className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
            )}
          </button>

          {advancedOpen && (
            <div className="space-y-3 border-t border-[var(--border-default)] p-3">
              {/* 向量模型 */}
              <Field
                id="engine-form-embedding"
                label="向量模型（可选）"
                hint="留空自动使用内置语义检索，免额外配置与费用"
              >
                <div className="space-y-1.5">
                  <Input
                    value={form.embeddingModel}
                    onChange={(e) => setForm({ ...form, embeddingModel: e.target.value })}
                    placeholder="text-embedding-3-small / BAAI/bge-m3"
                    className="font-mono-data"
                  />
                  {discoveredEmbeddingModels.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-[var(--ink-muted)]">已发现向量模型：</span>
                      {discoveredEmbeddingModels.slice(0, 8).map((em) => {
                        const selected = form.embeddingModel.trim() === em.id;
                        return (
                          <button
                            key={em.id}
                            type="button"
                            onClick={() => setForm((prev) => ({ ...prev, embeddingModel: em.id }))}
                            className={cn(
                              'rounded-[3px] border px-2 py-0.5 font-mono-data text-[11px] transition-colors cursor-pointer',
                              selected
                                ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                                : 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]',
                            )}
                          >
                            {em.id}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </Field>

              {/* 计费倍率 */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="engine-form-multiplier"
                    className="text-xs font-medium text-[var(--ink-secondary)]"
                  >
                    计费倍率（中转站折扣）
                  </label>
                  <div className="flex flex-wrap items-center gap-1">
                    {MULTIPLIER_PRESETS.map((preset) => {
                      const active = Math.abs(numericMultiplier - preset.value) < 1e-6;
                      return (
                        <button
                          key={preset.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => handleMultiplierChange(String(preset.value))}
                          className={cn(
                            'rounded-[3px] border px-2 py-0.5 font-mono-data text-[11px] font-medium transition-colors cursor-pointer',
                            active
                              ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                              : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)]',
                          )}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    id="engine-form-multiplier"
                    type="number"
                    step="0.05"
                    min="0"
                    value={multiplierInput}
                    onChange={(e) => handleMultiplierChange(e.target.value)}
                    className="h-8 w-28 font-mono-data text-right text-xs"
                  />
                  <span className="text-[11px] text-[var(--ink-muted)]">
                    基于目录官方价实时折算输入与输出单价
                  </span>
                </div>
              </div>

              {/* 输入 / 输出单价 */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--ink-secondary)]">
                    估算单价（$/1M Token）
                  </span>
                  {activeBasePrice && (
                    <button
                      type="button"
                      onClick={handleRestoreCatalogPrice}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
                    >
                      <RotateCcw className="h-3 w-3" />
                      恢复目录价
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <Field id="engine-form-input-cost" label="输入单价">
                    <Input
                      type="number"
                      step="0.0001"
                      min="0"
                      value={form.inputCost}
                      onChange={(e) => {
                        setCostManuallyOverridden(true);
                        setForm({ ...form, inputCost: e.target.value });
                      }}
                      className="h-8 font-mono-data text-right text-xs"
                    />
                  </Field>
                  <Field id="engine-form-output-cost" label="输出单价">
                    <Input
                      type="number"
                      step="0.0001"
                      min="0"
                      value={form.outputCost}
                      onChange={(e) => {
                        setCostManuallyOverridden(true);
                        setForm({ ...form, outputCost: e.target.value });
                      }}
                      className="h-8 font-mono-data text-right text-xs"
                    />
                  </Field>
                </div>
              </div>
            </div>
          )}
        </div>
      </form>
    </ModalDialog>
  );
}
