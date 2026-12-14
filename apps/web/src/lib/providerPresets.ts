import type { ModelCatalogEntry, PricingCatalogSource, Provider } from '@hongbi/schema';

export type ProviderPresetGroup = 'custom' | 'international' | 'domestic' | 'local';

export interface ProviderPreset {
  id: string;
  group: ProviderPresetGroup;
  label: string;
  api: Provider['api'];
  baseUrl: string;
  thinking: Provider['thinking'];
  catalogProvider?: string;
  adminOnly?: boolean;
}

export const PROVIDER_PRESET_GROUPS: ReadonlyArray<{ id: ProviderPresetGroup; label: string }> = [
  { id: 'custom', label: '自定义 / 中转站（最常用）' },
  { id: 'international', label: '国际官方' },
  { id: 'domestic', label: '国内官方与聚合' },
  { id: 'local', label: '本地部署（仅管理员）' },
];

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'custom-openai',
    group: 'custom',
    label: '自定义中转站（OpenAI Chat）',
    api: 'openai-completions',
    baseUrl: '',
    thinking: 'off',
  },
  {
    id: 'custom-openai-responses',
    group: 'custom',
    label: '自定义中转站（OpenAI Responses）',
    api: 'openai-responses',
    baseUrl: '',
    thinking: 'off',
  },
  {
    id: 'openai',
    group: 'international',
    label: 'OpenAI 官方',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    thinking: 'medium',
    catalogProvider: 'openai',
  },
  {
    id: 'anthropic',
    group: 'international',
    label: 'Anthropic Claude',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    thinking: 'medium',
    catalogProvider: 'anthropic',
  },
  {
    id: 'google',
    group: 'international',
    label: 'Google Gemini',
    api: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    thinking: 'medium',
    catalogProvider: 'google',
  },
  {
    id: 'qwen',
    group: 'domestic',
    label: '通义千问（百炼）',
    api: 'openai-completions',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    thinking: 'off',
    catalogProvider: 'alibaba-cn',
  },
  {
    id: 'zhipu',
    group: 'domestic',
    label: '智谱 GLM',
    api: 'openai-completions',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    thinking: 'off',
    catalogProvider: 'zhipuai',
  },
  {
    id: 'deepseek',
    group: 'domestic',
    label: 'DeepSeek 官方',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com',
    thinking: 'off',
    catalogProvider: 'deepseek',
  },
  {
    id: 'ark',
    group: 'domestic',
    label: '豆包（火山方舟）',
    api: 'openai-completions',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    thinking: 'off',
    catalogProvider: 'volcengine',
  },
  {
    id: 'kimi',
    group: 'domestic',
    label: 'Kimi（月之暗面）',
    api: 'openai-completions',
    baseUrl: 'https://api.moonshot.cn/v1',
    thinking: 'off',
    catalogProvider: 'moonshotai-cn',
  },
  {
    id: 'siliconflow',
    group: 'domestic',
    label: '硅基流动',
    api: 'openai-completions',
    baseUrl: 'https://api.siliconflow.cn/v1',
    thinking: 'off',
    catalogProvider: 'siliconflow-cn',
  },
  {
    id: 'gitee-ai',
    group: 'domestic',
    label: '模力方舟',
    api: 'openai-completions',
    baseUrl: 'https://ai.gitee.com/v1',
    thinking: 'off',
    catalogProvider: 'gitee-ai',
  },
  {
    id: 'ollama',
    group: 'local',
    label: '本机 Ollama',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:11434/v1',
    thinking: 'off',
    catalogProvider: 'ollama',
    adminOnly: true,
  },
];

export const API_PROTOCOL_LABELS: Record<Provider['api'], string> = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-generative-ai': 'Google Generative AI',
};

export const THINKING_LABELS: Record<Provider['thinking'], string> = {
  off: '关闭（最快）',
  minimal: '极低（minimal）',
  low: '低（low）',
  medium: '中（medium · 推荐）',
  high: '高（high · 复杂推导）',
  xhigh: '极高（xhigh · 深度推理）',
  max: '最高（max）',
};

export const PRICING_CATALOG_SOURCE_LABELS: Record<PricingCatalogSource, string> = {
  models_dev: 'models.dev',
  openrouter: 'OpenRouter',
  litellm: 'LiteLLM',
  custom: '自定义 JSON',
};

export const PRICING_CATALOG_SOURCE_OPTIONS: ReadonlyArray<{
  value: PricingCatalogSource;
  label: string;
}> = [
  { value: 'models_dev', label: 'models.dev 公开目录（默认推荐）' },
  { value: 'openrouter', label: 'OpenRouter 实时目录' },
  { value: 'litellm', label: 'LiteLLM 官方定价表' },
  { value: 'custom', label: '自定义 JSON 地址（支持 New API /api/pricing 格式）' },
];

export interface ProviderFormState {
  name: string;
  api: Provider['api'];
  baseUrl: string;
  model: string;
  thinking: Provider['thinking'];
  embeddingModel: string;
  apiKey: string;
  shared: boolean;
  inputCost: string;
  outputCost: string;
}

export const EMPTY_PROVIDER: ProviderFormState = {
  name: '',
  api: 'openai-completions',
  baseUrl: '',
  model: '',
  thinking: 'off',
  embeddingModel: '',
  apiKey: '',
  shared: false,
  inputCost: '0',
  outputCost: '0',
};

const LOCAL_PROVIDER_ALIASES: Record<string, readonly string[]> = {
  openai: ['openai', 'openai-codex'],
  anthropic: ['anthropic'],
  google: ['google', 'google-vertex'],
  deepseek: ['deepseek'],
  'alibaba-cn': ['alibaba-cn', 'alibaba', 'qwen', 'dashscope', 'qwen-token-plan-cn', 'qwen-token-plan'],
  zhipuai: ['zhipuai', 'zai', 'zhipu', 'zai-coding-cn'],
  'moonshotai-cn': ['moonshotai-cn', 'moonshotai', 'moonshot', 'kimi-coding'],
  volcengine: ['volcengine', 'bytedance', 'doubao'],
  'siliconflow-cn': ['siliconflow-cn', 'siliconflow'],
  'gitee-ai': ['gitee-ai', 'gitee'],
  ollama: ['ollama'],
};

const FIRST_PARTY_LOCAL = new Set([
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'alibaba-cn',
  'alibaba',
  'qwen',
  'zhipuai',
  'zai',
  'moonshotai-cn',
  'moonshotai',
  'volcengine',
]);

export function inferCatalogProviderFromBaseUrl(baseUrl: string): string | undefined {
  let host: string;
  try {
    host = new URL(baseUrl.trim()).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (host === 'api.openai.com' || host.endsWith('.openai.com')) return 'openai';
  if (host === 'api.anthropic.com' || host.endsWith('.anthropic.com')) return 'anthropic';
  if (host.includes('generativelanguage.googleapis.com')) return 'google';
  if (host.includes('dashscope.aliyuncs.com')) return 'alibaba-cn';
  if (host.includes('bigmodel.cn')) return 'zhipuai';
  if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek';
  if (host.includes('volces.com')) return 'volcengine';
  if (host.includes('moonshot.cn') || host.includes('moonshot.ai')) return 'moonshotai-cn';
  if (host.includes('siliconflow.cn') || host.includes('siliconflow.com')) return 'siliconflow-cn';
  if (host === 'ai.gitee.com') return 'gitee-ai';
  if (host === '127.0.0.1' || host === 'localhost') return 'ollama';
  return undefined;
}

export function providerMatchesAlias(entryProvider: string, preferredProvider?: string): boolean {
  if (!preferredProvider) return false;
  const p = preferredProvider.trim().toLowerCase();
  const actual = entryProvider.trim().toLowerCase();
  if (!p || !actual) return false;
  if (actual === p) return true;
  const aliases = LOCAL_PROVIDER_ALIASES[p];
  return Boolean(aliases && aliases.includes(actual));
}

function stripLocalModelPrefix(raw: string): string {
  let cur = raw
    .trim()
    .replace(/^(?:\[[^\]]+\]|【[^】]+】|\([^)]+\))\s*/u, '')
    .toLowerCase();
  cur = cur.replace(/^publishers\/[^/]+\/models\//, '').replace(/^models\//, '');
  const slash = cur.indexOf('/');
  if (slash > 0) cur = cur.slice(slash + 1);
  return cur.trim();
}

function stripLocalModelSuffix(raw: string): string {
  return stripLocalModelPrefix(raw)
    .replace(/(?::[a-z0-9._-]+|@[a-z0-9._-]+)+$/i, '')
    .replace(/-(?:20\d{2}-?\d{2}-?\d{2}|20\d{4,6})$/i, '')
    .replace(/-(?:preview|exp)-\d{2}-\d{2}$/i, '')
    .replace(/-latest$/i, '')
    .trim();
}

export function matchCatalogEntryLocal(
  modelId: string,
  entries: readonly ModelCatalogEntry[],
  preferredProvider?: string,
): ModelCatalogEntry | null {
  const cleaned = modelId
    .trim()
    .replace(/^(?:\[[^\]]+\]|【[^】]+】|\([^)]+\))\s*/u, '')
    .toLowerCase();
  if (!cleaned || entries.length === 0) return null;

  const targetStripped = stripLocalModelPrefix(cleaned);
  const targetCanonical = stripLocalModelSuffix(cleaned);
  const targetVer = targetCanonical.replace(/(\d)\.(\d)/g, '$1-$2');

  let best: ModelCatalogEntry | null = null;
  let bestScore = -1;

  for (const entry of entries) {
    const raw = entry.id.trim().toLowerCase();
    if (!raw) continue;
    let tier = 0;
    if (raw === cleaned) {
      tier = 400;
    } else if (stripLocalModelPrefix(raw) === targetStripped) {
      tier = 300;
    } else {
      const entryCanonical = stripLocalModelSuffix(raw);
      if (entryCanonical === targetCanonical) {
        tier = 200;
      } else if (entryCanonical.replace(/(\d)\.(\d)/g, '$1-$2') === targetVer) {
        tier = 100;
      }
    }
    if (tier === 0) continue;

    let score = tier;
    if (providerMatchesAlias(entry.provider, preferredProvider)) score += 40;
    if (entry.inputCost > 0 || entry.outputCost > 0) score += 20;
    if (FIRST_PARTY_LOCAL.has(entry.provider)) score += 10;
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return best;
}

export function applyPriceMultiplier(baseCost: number, multiplier: number): number {
  if (!Number.isFinite(baseCost) || !Number.isFinite(multiplier) || baseCost < 0 || multiplier < 0) {
    return 0;
  }
  return Math.round(baseCost * multiplier * 10_000) / 10_000;
}

export function formatUsdPrice(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 10) return Number(value.toFixed(2)).toString();
  if (value >= 1) return Number(value.toFixed(3)).toString();
  return Number(value.toFixed(4)).toString();
}
