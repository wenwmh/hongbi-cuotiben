import { getModels, getProviders } from '@earendil-works/pi-ai/compat';
import { createSafeFetch } from '@hongbi/grading-core';
import type { ModelCatalogEntry, PricingCatalogSource } from '@hongbi/schema';

export const PRICING_CATALOG_PRESETS: Record<Exclude<PricingCatalogSource, 'custom'>, string> = {
  models_dev: 'https://models.dev/api.json',
  openrouter: 'https://openrouter.ai/api/v1/models',
  litellm: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
};

export const PRICING_CATALOG_SOURCE_LABELS: Record<PricingCatalogSource, string> = {
  models_dev: 'models.dev',
  openrouter: 'openrouter',
  litellm: 'litellm',
  custom: 'custom',
};

const MAX_CATALOG_BYTES = 25 * 1024 * 1024;
const DEFAULT_CATALOG_TIMEOUT_MS = 15_000;
const MAX_SCORE_COST = 100_000;

const KNOWN_VENDOR_PREFIXES = new Set([
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'deepseek-ai',
  'qwen',
  'alibaba',
  'alibaba-cn',
  'dashscope',
  'zai',
  'zai-org',
  'zhipu',
  'zhipuai',
  'thudm',
  'opengvlab',
  'accounts',
  'moonshot',
  'moonshotai',
  'moonshotai-cn',
  'x-ai',
  'xai',
  'meta',
  'meta-llama',
  'mistral',
  'mistralai',
  'volcengine',
  'bytedance',
  'doubao',
  'siliconflow',
  'siliconflow-cn',
  'gitee-ai',
  'minimax',
  'minimax-cn',
  'baai',
  'cohere',
  'nvidia',
  'perplexity',
  'groq',
  'fireworks',
  'together',
  'openrouter',
  'azure',
  'bedrock',
  'vertex',
  'google-vertex',
  'pro',
  'free',
  'models',
]);

const FIRST_PARTY_PROVIDERS = new Set([
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'alibaba',
  'alibaba-cn',
  'qwen',
  'zhipuai',
  'zai',
  'moonshotai',
  'moonshotai-cn',
  'volcengine',
  'xai',
  'x-ai',
  'mistral',
  'minimax',
  'minimax-cn',
]);

const PROVIDER_ALIASES: Record<string, readonly string[]> = {
  openai: ['openai', 'openai-codex'],
  anthropic: ['anthropic'],
  google: ['google', 'google-vertex', 'gemini'],
  deepseek: ['deepseek'],
  'alibaba-cn': ['alibaba-cn', 'alibaba', 'qwen', 'dashscope', 'qwen-token-plan-cn', 'qwen-token-plan'],
  alibaba: ['alibaba', 'alibaba-cn', 'qwen', 'dashscope'],
  qwen: ['qwen', 'alibaba-cn', 'alibaba', 'dashscope'],
  zhipuai: ['zhipuai', 'zai', 'zhipu', 'zai-coding-cn'],
  zai: ['zai', 'zhipuai', 'zhipu', 'zai-coding-cn'],
  'moonshotai-cn': ['moonshotai-cn', 'moonshotai', 'moonshot', 'kimi-coding'],
  moonshotai: ['moonshotai', 'moonshotai-cn', 'moonshot', 'kimi-coding'],
  volcengine: ['volcengine', 'bytedance', 'doubao', 'ark'],
  'siliconflow-cn': ['siliconflow-cn', 'siliconflow'],
  'gitee-ai': ['gitee-ai', 'gitee'],
  xai: ['xai', 'x-ai'],
  ollama: ['ollama'],
};

const EMBEDDING_MODEL_RE =
  /(?:^|[/:\-_])(embedding|embeddings|text-embedding|bge[-_]|gte[-_]|e5[-_]|jina-embeddings|voyage[-_]|m3e|nomic-embed|snowflake-arctic-embed|bce-embedding|embed[-_])|-embed(?:$|[0-9\-_:])/i;

export function isLikelyEmbeddingModel(modelId: string): boolean {
  const cleaned = modelId.trim();
  if (!cleaned) return false;
  return EMBEDDING_MODEL_RE.test(cleaned);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function parseNonNegativeCost(raw: unknown, multiplier = 1): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(num) || num < 0) return undefined;
  const scaled = roundCost(num * multiplier);
  if (!Number.isFinite(scaled) || scaled < 0 || scaled > MAX_SCORE_COST) return undefined;
  return scaled;
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.trunc(num);
}

function hasNegativeNumber(raw: unknown): boolean {
  if (raw === null || raw === undefined || raw === '') return false;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  return Number.isFinite(num) && num < 0;
}

function extractPrefixProvider(modelId: string): string {
  const idx = modelId.indexOf('/');
  if (idx <= 0) return '';
  return modelId.slice(0, idx).trim().toLowerCase();
}

function mergeCatalogEntry(existing: ModelCatalogEntry, incoming: ModelCatalogEntry): ModelCatalogEntry {
  const existingPriced = existing.inputCost > 0 || existing.outputCost > 0;
  const incomingPriced = incoming.inputCost > 0 || incoming.outputCost > 0;
  const primary = !existingPriced && incomingPriced ? incoming : existing;
  const secondary = primary === existing ? incoming : existing;
  return {
    id: primary.id,
    name: primary.name || secondary.name,
    provider: primary.provider || secondary.provider,
    inputCost: primary.inputCost,
    outputCost: primary.outputCost,
    ...(primary.cacheReadCost !== undefined
      ? { cacheReadCost: primary.cacheReadCost }
      : secondary.cacheReadCost !== undefined
        ? { cacheReadCost: secondary.cacheReadCost }
        : {}),
    ...(primary.supportsVision !== undefined
      ? { supportsVision: primary.supportsVision }
      : secondary.supportsVision !== undefined
        ? { supportsVision: secondary.supportsVision }
        : {}),
    ...(primary.supportsReasoning !== undefined
      ? { supportsReasoning: primary.supportsReasoning }
      : secondary.supportsReasoning !== undefined
        ? { supportsReasoning: secondary.supportsReasoning }
        : {}),
    ...(primary.isEmbedding !== undefined
      ? { isEmbedding: primary.isEmbedding }
      : secondary.isEmbedding !== undefined
        ? { isEmbedding: secondary.isEmbedding }
        : {}),
    ...(primary.contextWindow !== undefined
      ? { contextWindow: primary.contextWindow }
      : secondary.contextWindow !== undefined
        ? { contextWindow: secondary.contextWindow }
        : {}),
    source: primary.source || secondary.source,
  };
}

function dedupeCatalogEntries(entries: ModelCatalogEntry[]): ModelCatalogEntry[] {
  const byKey = new Map<string, ModelCatalogEntry>();
  for (const entry of entries) {
    const id = entry.id.trim();
    if (!id) continue;
    const normalized: ModelCatalogEntry = {
      ...entry,
      id,
      name: entry.name.trim(),
      provider: entry.provider.trim().toLowerCase(),
      source: entry.source.trim(),
    };
    const key = `${normalized.provider}::${normalized.id.toLowerCase()}`;
    const existing = byKey.get(key);
    byKey.set(key, existing ? mergeCatalogEntry(existing, normalized) : normalized);
  }
  return [...byKey.values()];
}

function parseOpenRouterArray(items: unknown[], sourceLabel: string): ModelCatalogEntry[] {
  const out: ModelCatalogEntry[] = [];
  for (const item of items) {
    if (!isPlainRecord(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    const pricing = isPlainRecord(item.pricing) ? item.pricing : undefined;
    if (pricing && (hasNegativeNumber(pricing.prompt) || hasNegativeNumber(pricing.completion))) {
      continue;
    }
    const inputCost = parseNonNegativeCost(pricing?.prompt, 1_000_000) ?? 0;
    const outputCost = parseNonNegativeCost(pricing?.completion, 1_000_000) ?? 0;
    const cacheReadCost = parseNonNegativeCost(pricing?.input_cache_read, 1_000_000);
    const arch = isPlainRecord(item.architecture) ? item.architecture : undefined;
    const inputModalities = Array.isArray(arch?.input_modalities)
      ? arch.input_modalities.filter((m): m is string => typeof m === 'string').map((m) => m.toLowerCase())
      : [];
    const modalityStr = typeof arch?.modality === 'string' ? arch.modality.toLowerCase() : '';
    const supportsVision =
      inputModalities.length > 0
        ? inputModalities.includes('image')
        : modalityStr
          ? modalityStr.includes('image')
          : undefined;
    const supportedParams = Array.isArray(item.supported_parameters)
      ? item.supported_parameters.filter((p): p is string => typeof p === 'string').map((p) => p.toLowerCase())
      : [];
    const supportsReasoning =
      supportedParams.length > 0
        ? supportedParams.includes('reasoning') || supportedParams.includes('include_reasoning')
        : undefined;
    const contextWindow = parsePositiveInt(item.context_length);
    const embeddingFlag = isLikelyEmbeddingModel(id);

    out.push({
      id,
      name: typeof item.name === 'string' ? item.name.trim() : '',
      provider: extractPrefixProvider(id),
      inputCost,
      outputCost,
      ...(cacheReadCost !== undefined ? { cacheReadCost } : {}),
      ...(supportsVision !== undefined ? { supportsVision } : {}),
      ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
      ...(embeddingFlag ? { isEmbedding: true } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      source: sourceLabel,
    });
  }
  return out;
}

function parseNewApiArray(items: unknown[], sourceLabel: string): ModelCatalogEntry[] {
  const out: ModelCatalogEntry[] = [];
  for (const item of items) {
    if (!isPlainRecord(item)) continue;
    const id =
      typeof item.model_name === 'string'
        ? item.model_name.trim()
        : typeof item.id === 'string'
          ? item.id.trim()
          : '';
    if (!id) continue;
    const quotaType = typeof item.quota_type === 'number' ? item.quota_type : 0;
    let inputCost = 0;
    let outputCost = 0;
    if (quotaType === 0) {
      const ratio = parseNonNegativeCost(item.model_ratio, 1);
      if (ratio !== undefined) {
        inputCost = roundCost(ratio * 2);
        const completionRatio = parseNonNegativeCost(item.completion_ratio, 1);
        outputCost = roundCost(inputCost * (completionRatio && completionRatio > 0 ? completionRatio : 1));
      } else {
        inputCost = parseNonNegativeCost(item.inputCost ?? item.input ?? item.input_cost, 1) ?? 0;
        outputCost = parseNonNegativeCost(item.outputCost ?? item.output ?? item.output_cost, 1) ?? 0;
      }
    } else if (item.inputCost !== undefined || item.input !== undefined) {
      inputCost = parseNonNegativeCost(item.inputCost ?? item.input, 1) ?? 0;
      outputCost = parseNonNegativeCost(item.outputCost ?? item.output, 1) ?? 0;
    }
    if (inputCost > MAX_SCORE_COST || outputCost > MAX_SCORE_COST) continue;
    const cacheReadCost = parseNonNegativeCost(item.cacheReadCost ?? item.cache_read, 1);
    const embeddingFlag = isLikelyEmbeddingModel(id);

    out.push({
      id,
      name: typeof item.name === 'string' ? item.name.trim() : '',
      provider:
        typeof item.provider === 'string' ? item.provider.trim().toLowerCase() : extractPrefixProvider(id),
      inputCost,
      outputCost,
      ...(cacheReadCost !== undefined ? { cacheReadCost } : {}),
      ...(typeof item.supportsVision === 'boolean' ? { supportsVision: item.supportsVision } : {}),
      ...(typeof item.supportsReasoning === 'boolean' ? { supportsReasoning: item.supportsReasoning } : {}),
      ...(embeddingFlag ? { isEmbedding: true } : {}),
      source: sourceLabel,
    });
  }
  return out;
}

function parseSimpleModelsArray(items: unknown[], sourceLabel: string): ModelCatalogEntry[] {
  const out: ModelCatalogEntry[] = [];
  for (const item of items) {
    if (!isPlainRecord(item)) continue;
    const id =
      typeof item.id === 'string'
        ? item.id.trim()
        : typeof item.model === 'string'
          ? item.model.trim()
          : typeof item.model_name === 'string'
            ? item.model_name.trim()
            : '';
    if (!id) continue;
    const inputCost =
      parseNonNegativeCost(item.inputCost ?? item.input ?? item.input_cost ?? item.prompt, 1) ?? 0;
    const outputCost =
      parseNonNegativeCost(item.outputCost ?? item.output ?? item.output_cost ?? item.completion, 1) ?? 0;
    const cacheReadCost = parseNonNegativeCost(
      item.cacheReadCost ?? item.cache_read ?? item.cacheRead,
      1,
    );
    const contextWindow = parsePositiveInt(item.contextWindow ?? item.context_length ?? item.context);
    const embeddingFlag =
      typeof item.isEmbedding === 'boolean' ? item.isEmbedding : isLikelyEmbeddingModel(id);

    out.push({
      id,
      name: typeof item.name === 'string' ? item.name.trim() : '',
      provider:
        typeof item.provider === 'string' ? item.provider.trim().toLowerCase() : extractPrefixProvider(id),
      inputCost,
      outputCost,
      ...(cacheReadCost !== undefined ? { cacheReadCost } : {}),
      ...(typeof item.supportsVision === 'boolean' ? { supportsVision: item.supportsVision } : {}),
      ...(typeof item.supportsReasoning === 'boolean' ? { supportsReasoning: item.supportsReasoning } : {}),
      ...(embeddingFlag ? { isEmbedding: true } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      source: sourceLabel,
    });
  }
  return out;
}

/**
 * 纯函数多源模型定价 JSON 解析器：
 * 自动识别并兼容 models.dev、OpenRouter /api/v1/models、LiteLLM model_prices_and_context_window.json、
 * New API / One API /api/pricing 以及简化自定义 JSON（{ models: [...] } 或 { [modelId]: { input, output } }）。
 */
export function parsePricingCatalogJson(raw: unknown, sourceLabel = 'custom'): ModelCatalogEntry[] {
  if (!raw || typeof raw !== 'object') return [];

  if (Array.isArray(raw)) {
    const hasNewApi = raw.some((item) => isPlainRecord(item) && typeof item.model_name === 'string');
    if (hasNewApi) return dedupeCatalogEntries(parseNewApiArray(raw, sourceLabel));
    const hasOpenRouter = raw.some((item) => isPlainRecord(item) && isPlainRecord(item.pricing));
    if (hasOpenRouter) return dedupeCatalogEntries(parseOpenRouterArray(raw, sourceLabel));
    return dedupeCatalogEntries(parseSimpleModelsArray(raw, sourceLabel));
  }

  if (!isPlainRecord(raw)) return [];

  // 1. { data: [...] } -> OpenRouter 或 New API / One API
  if (Array.isArray(raw.data)) {
    const items = raw.data;
    const isNewApi = items.some(
      (item) =>
        isPlainRecord(item) &&
        (typeof item.model_name === 'string' ||
          item.model_ratio !== undefined ||
          item.quota_type !== undefined),
    );
    if (isNewApi) return dedupeCatalogEntries(parseNewApiArray(items, sourceLabel));
    const isOpenRouter = items.some(
      (item) => isPlainRecord(item) && (isPlainRecord(item.pricing) || isPlainRecord(item.architecture)),
    );
    if (isOpenRouter) return dedupeCatalogEntries(parseOpenRouterArray(items, sourceLabel));
    return dedupeCatalogEntries(parseSimpleModelsArray(items, sourceLabel));
  }

  // 2. { models: [...] } -> 简化数组自定义格式
  if (Array.isArray(raw.models)) {
    return dedupeCatalogEntries(parseSimpleModelsArray(raw.models, sourceLabel));
  }

  const out: ModelCatalogEntry[] = [];
  const entries = Object.entries(raw);

  for (const [topKey, topVal] of entries) {
    if (!isPlainRecord(topVal)) continue;

    // 3. models.dev 格式：{ [providerKey]: { id, name, models: { [modelKey]: { ... } } } }
    if (isPlainRecord(topVal.models)) {
      const providerId =
        typeof topVal.id === 'string' && topVal.id.trim()
          ? topVal.id.trim().toLowerCase()
          : topKey.trim().toLowerCase();
      for (const [modelKey, modelVal] of Object.entries(topVal.models)) {
        if (!isPlainRecord(modelVal)) continue;
        const id =
          typeof modelVal.id === 'string' && modelVal.id.trim() ? modelVal.id.trim() : modelKey.trim();
        if (!id) continue;
        const cost = isPlainRecord(modelVal.cost) ? modelVal.cost : undefined;
        if (cost && (hasNegativeNumber(cost.input) || hasNegativeNumber(cost.output))) continue;
        const inputCost = parseNonNegativeCost(cost?.input, 1) ?? 0;
        const outputCost = parseNonNegativeCost(cost?.output, 1) ?? 0;
        const cacheReadCost = parseNonNegativeCost(cost?.cache_read, 1);
        const modalities = isPlainRecord(modelVal.modalities) ? modelVal.modalities : undefined;
        const inputMods = Array.isArray(modalities?.input)
          ? modalities.input.filter((m): m is string => typeof m === 'string').map((m) => m.toLowerCase())
          : [];
        const outputMods = Array.isArray(modalities?.output)
          ? modalities.output.filter((m): m is string => typeof m === 'string').map((m) => m.toLowerCase())
          : [];
        const supportsVision = inputMods.length > 0 ? inputMods.includes('image') : undefined;
        const supportsReasoning =
          typeof modelVal.reasoning === 'boolean' ? modelVal.reasoning : undefined;
        const isEmbedding = outputMods.includes('embedding') || isLikelyEmbeddingModel(id);
        const limit = isPlainRecord(modelVal.limit) ? modelVal.limit : undefined;
        const contextWindow = parsePositiveInt(limit?.context);

        out.push({
          id,
          name: typeof modelVal.name === 'string' ? modelVal.name.trim() : '',
          provider: providerId,
          inputCost,
          outputCost,
          ...(cacheReadCost !== undefined ? { cacheReadCost } : {}),
          ...(supportsVision !== undefined ? { supportsVision } : {}),
          ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
          ...(isEmbedding ? { isEmbedding: true } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          source: sourceLabel,
        });
      }
      continue;
    }

    // 4. LiteLLM 格式：{ [modelId]: { input_cost_per_token, output_cost_per_token, ... } }
    if (
      topKey !== 'sample_spec' &&
      (topVal.input_cost_per_token !== undefined ||
        topVal.output_cost_per_token !== undefined ||
        topVal.cache_read_input_token_cost !== undefined ||
        typeof topVal.litellm_provider === 'string' ||
        typeof topVal.mode === 'string')
    ) {
      if (
        hasNegativeNumber(topVal.input_cost_per_token) ||
        hasNegativeNumber(topVal.output_cost_per_token)
      ) {
        continue;
      }
      const id = topKey.trim();
      if (!id) continue;
      const inputCost = parseNonNegativeCost(topVal.input_cost_per_token, 1_000_000) ?? 0;
      const outputCost = parseNonNegativeCost(topVal.output_cost_per_token, 1_000_000) ?? 0;
      const cacheReadCost = parseNonNegativeCost(topVal.cache_read_input_token_cost, 1_000_000);
      const supportsVision =
        typeof topVal.supports_vision === 'boolean' ? topVal.supports_vision : undefined;
      const supportsReasoning =
        typeof topVal.supports_reasoning === 'boolean' ? topVal.supports_reasoning : undefined;
      const isEmbedding = topVal.mode === 'embedding' || isLikelyEmbeddingModel(id);
      const contextWindow = parsePositiveInt(topVal.max_input_tokens ?? topVal.max_tokens);
      const provider =
        typeof topVal.litellm_provider === 'string' && topVal.litellm_provider.trim()
          ? topVal.litellm_provider.trim().toLowerCase()
          : extractPrefixProvider(id);

      out.push({
        id,
        name: '',
        provider,
        inputCost,
        outputCost,
        ...(cacheReadCost !== undefined ? { cacheReadCost } : {}),
        ...(supportsVision !== undefined ? { supportsVision } : {}),
        ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
        ...(isEmbedding ? { isEmbedding: true } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        source: sourceLabel,
      });
      continue;
    }

    // 5. 简化自定义映射：{ [modelName]: { input, output, cache_read? } }
    if (
      topVal.input !== undefined ||
      topVal.output !== undefined ||
      topVal.inputCost !== undefined ||
      topVal.outputCost !== undefined
    ) {
      if (
        hasNegativeNumber(topVal.input ?? topVal.inputCost) ||
        hasNegativeNumber(topVal.output ?? topVal.outputCost)
      ) {
        continue;
      }
      const id = topKey.trim();
      if (!id) continue;
      const inputCost = parseNonNegativeCost(topVal.inputCost ?? topVal.input, 1) ?? 0;
      const outputCost = parseNonNegativeCost(topVal.outputCost ?? topVal.output, 1) ?? 0;
      const cacheReadCost = parseNonNegativeCost(
        topVal.cacheReadCost ?? topVal.cache_read ?? topVal.cacheRead,
        1,
      );
      const embeddingFlag =
        typeof topVal.isEmbedding === 'boolean' ? topVal.isEmbedding : isLikelyEmbeddingModel(id);

      out.push({
        id,
        name: typeof topVal.name === 'string' ? topVal.name.trim() : '',
        provider:
          typeof topVal.provider === 'string'
            ? topVal.provider.trim().toLowerCase()
            : extractPrefixProvider(id),
        inputCost,
        outputCost,
        ...(cacheReadCost !== undefined ? { cacheReadCost } : {}),
        ...(typeof topVal.supportsVision === 'boolean' ? { supportsVision: topVal.supportsVision } : {}),
        ...(typeof topVal.supportsReasoning === 'boolean'
          ? { supportsReasoning: topVal.supportsReasoning }
          : {}),
        ...(embeddingFlag ? { isEmbedding: true } : {}),
        ...(parsePositiveInt(topVal.contextWindow ?? topVal.context) !== undefined
          ? { contextWindow: parsePositiveInt(topVal.contextWindow ?? topVal.context) }
          : {}),
        source: sourceLabel,
      });
    }
  }

  return dedupeCatalogEntries(out);
}

let cachedBuiltinCatalog: ModelCatalogEntry[] | null = null;

/** 从 @earendil-works/pi-ai 内置注册表构建离线兜底定价目录 */
export function buildBuiltinCatalogEntries(): ModelCatalogEntry[] {
  if (cachedBuiltinCatalog) return cachedBuiltinCatalog;
  const out: ModelCatalogEntry[] = [];
  for (const prov of getProviders()) {
    const models = getModels(prov);
    for (const m of models) {
      const id = m.id?.trim();
      if (!id) continue;
      const inputCost = parseNonNegativeCost(m.cost?.input, 1) ?? 0;
      const outputCost = parseNonNegativeCost(m.cost?.output, 1) ?? 0;
      const cacheReadCost = parseNonNegativeCost(m.cost?.cacheRead, 1);
      const supportsVision = Array.isArray(m.input) ? m.input.includes('image') : undefined;
      const supportsReasoning = typeof m.reasoning === 'boolean' ? m.reasoning : undefined;
      const isEmbedding = isLikelyEmbeddingModel(id);
      const contextWindow = parsePositiveInt(m.contextWindow);

      out.push({
        id,
        name: m.name?.trim() || '',
        provider: prov.toLowerCase(),
        inputCost,
        outputCost,
        ...(cacheReadCost !== undefined ? { cacheReadCost } : {}),
        ...(supportsVision !== undefined ? { supportsVision } : {}),
        ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
        ...(isEmbedding ? { isEmbedding: true } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        source: 'builtin',
      });
    }
  }
  cachedBuiltinCatalog = dedupeCatalogEntries(out);
  return cachedBuiltinCatalog;
}

export function stripBracketPrefix(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:\[[^\]]+\]|【[^】]+】|\([^)]+\))\s*/u, '')
    .trim();
}

export function stripVendorPrefix(raw: string): string {
  let cur = stripBracketPrefix(raw).toLowerCase();
  cur = cur.replace(/^publishers\/[^/]+\/models\//, '');
  cur = cur.replace(/^models\//, '');
  for (let i = 0; i < 3; i++) {
    const slash = cur.indexOf('/');
    if (slash <= 0) break;
    const prefix = cur.slice(0, slash);
    if (KNOWN_VENDOR_PREFIXES.has(prefix) || i === 0) {
      cur = cur.slice(slash + 1);
    } else {
      break;
    }
  }
  return cur.trim();
}

export function stripVariantAndDateSuffix(raw: string): string {
  let cur = stripVendorPrefix(raw);
  // 去除 :free / :thinking / :online / @20250514 等路由标签
  cur = cur.replace(/(?::[a-z0-9._-]+|@[a-z0-9._-]+)+$/i, '');
  // 去除日期版本后缀如 -20250514 / -2026-01-01 / -preview-05-06 / -exp-03-25 / -latest
  cur = cur.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|20\d{4,6})$/i, '');
  cur = cur.replace(/-(?:preview|exp)-\d{2}-\d{2}$/i, '');
  cur = cur.replace(/-latest$/i, '');
  return cur.trim();
}

export function normalizeVersionSeparators(raw: string): string {
  // 仅在数字之间将小数点归一为连字符（如 claude-sonnet-4.6 -> claude-sonnet-4-6）
  return raw.replace(/(\d)\.(\d)/g, '$1-$2');
}

function providerMatchesPreferred(entryProvider: string, preferredProvider?: string): boolean {
  if (!preferredProvider) return false;
  const pref = preferredProvider.trim().toLowerCase();
  const actual = entryProvider.trim().toLowerCase();
  if (!pref || !actual) return false;
  if (actual === pref) return true;
  const aliases = PROVIDER_ALIASES[pref];
  if (aliases && aliases.includes(actual)) return true;
  return false;
}

export function inferCatalogProviderFromUrl(baseUrl: string): string | undefined {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return undefined;
  }
  if (host === 'api.openai.com' || host.endsWith('.openai.com')) return 'openai';
  if (host === 'api.anthropic.com' || host.endsWith('.anthropic.com')) return 'anthropic';
  if (host.includes('generativelanguage.googleapis.com') || host.endsWith('.googleapis.com'))
    return 'google';
  if (host.includes('dashscope.aliyuncs.com')) return 'alibaba-cn';
  if (host.includes('bigmodel.cn')) return 'zhipuai';
  if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek';
  if (host.includes('volces.com')) return 'volcengine';
  if (host.includes('moonshot.cn') || host.includes('moonshot.ai')) return 'moonshotai-cn';
  if (host.includes('siliconflow.cn') || host.includes('siliconflow.com')) return 'siliconflow-cn';
  if (host === 'ai.gitee.com') return 'gitee-ai';
  if (host === 'api.x.ai') return 'xai';
  if (host === 'openrouter.ai') return 'openrouter';
  if (host === '127.0.0.1' || host === 'localhost') return 'ollama';
  return undefined;
}

/**
 * 高精度模型目录匹配器：
 * 1. 精确匹配（忽略大小写与中转分组前缀如 [企业]）；
 * 2. 去除服务商前缀（openai/、anthropic/、google/ 等）匹配；
 * 3. 去除日期与路由后缀（-20250514、-2026-01-01、:free、:thinking 等）匹配；
 * 4. 版本分隔符归一化（4.6 <-> 4-6）兜底；
 * 同档内优先同厂商、非零单价、第一方官方条目。
 */
export function matchModelCatalogEntry(
  modelId: string,
  entries: readonly ModelCatalogEntry[],
  preferredProvider?: string,
): ModelCatalogEntry | null {
  const cleanedRaw = stripBracketPrefix(modelId).toLowerCase();
  if (!cleanedRaw || entries.length === 0) return null;

  const targetStrippedVendor = stripVendorPrefix(cleanedRaw);
  const targetCanonical = stripVariantAndDateSuffix(cleanedRaw);
  const targetVerNorm = normalizeVersionSeparators(targetCanonical);

  const inferredPrefixProvider = extractPrefixProvider(cleanedRaw);
  const effectivePreferred = preferredProvider || inferredPrefixProvider || undefined;

  let best: ModelCatalogEntry | null = null;
  let bestScore = -1;

  for (const entry of entries) {
    const entryRaw = entry.id.trim().toLowerCase();
    if (!entryRaw) continue;

    let tier = 0;
    if (entryRaw === cleanedRaw) {
      tier = 400;
    } else {
      const entryVendorStripped = stripVendorPrefix(entryRaw);
      if (entryVendorStripped === targetStrippedVendor && targetStrippedVendor.length > 0) {
        tier = 300;
      } else {
        const entryCanonical = stripVariantAndDateSuffix(entryRaw);
        if (entryCanonical === targetCanonical && targetCanonical.length > 0) {
          tier = 200;
        } else if (
          normalizeVersionSeparators(entryCanonical) === targetVerNorm &&
          targetVerNorm.length > 0
        ) {
          tier = 100;
        }
      }
    }

    if (tier === 0) continue;

    let score = tier;
    if (providerMatchesPreferred(entry.provider, effectivePreferred)) {
      score += 40;
    }
    if (entry.inputCost > 0 || entry.outputCost > 0) {
      score += 20;
    }
    if (FIRST_PARTY_PROVIDERS.has(entry.provider)) {
      score += 10;
    }
    if (entry.provider === 'azure' || entry.provider === 'openrouter' || entry.provider === 'vercel-ai-gateway') {
      score -= 4;
    }

    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }

  return best;
}

async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error('定价目录文件体积超出 25MB 安全上限');
    }
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('定价目录文件体积超出 25MB 安全上限');
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      total += buf.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('定价目录文件体积超出 25MB 安全上限');
      }
      chunks.push(buf);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export interface FetchRemotePricingCatalogOptions {
  source: PricingCatalogSource;
  customUrl?: string;
  allowLocalhost?: boolean;
  timeoutMs?: number;
  fetchOverride?: typeof fetch;
}

export interface FetchRemotePricingCatalogResult {
  source: PricingCatalogSource;
  sourceUrl: string;
  entries: ModelCatalogEntry[];
}

export async function fetchRemotePricingCatalog(
  opts: FetchRemotePricingCatalogOptions,
): Promise<FetchRemotePricingCatalogResult> {
  const sourceUrl =
    opts.source === 'custom'
      ? opts.customUrl?.trim() ?? ''
      : PRICING_CATALOG_PRESETS[opts.source];

  if (!sourceUrl) {
    throw new Error('请填写有效的自定义定价 JSON 地址');
  }

  const timeoutMs = Math.max(1000, Math.min(60_000, opts.timeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS));
  const safeTransport = opts.fetchOverride
    ? undefined
    : await createSafeFetch(sourceUrl, Boolean(opts.allowLocalhost));
  const doFetch = opts.fetchOverride ?? safeTransport!.fetch;

  try {
    const res = await doFetch(sourceUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Hongbi-PricingCatalog/1.0',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`拉取定价目录失败（HTTP ${res.status}），请检查目标地址是否可访问`);
    }

    const text = await readResponseTextBounded(res, MAX_CATALOG_BYTES);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      throw new Error('目标地址返回的不是合法 JSON 格式，无法解析模型定价目录');
    }

    const sourceLabel = PRICING_CATALOG_SOURCE_LABELS[opts.source];
    const entries = parsePricingCatalogJson(parsedJson, sourceLabel);
    if (entries.length === 0) {
      throw new Error('未从该 JSON 中解析出任何模型定价条目，请确认格式符合 models.dev / OpenRouter / LiteLLM / New API 规范');
    }

    return {
      source: opts.source,
      sourceUrl,
      entries,
    };
  } catch (err) {
    if (err instanceof Error) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new Error(`拉取定价目录超时（>${Math.round(timeoutMs / 1000)} 秒），请稍后重试或切换其他数据源`);
      }
      throw err;
    }
    throw new Error('拉取定价目录失败，请稍后重试');
  } finally {
    await safeTransport?.close().catch(() => {});
  }
}
