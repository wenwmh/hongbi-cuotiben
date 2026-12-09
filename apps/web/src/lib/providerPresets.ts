import type { Provider } from '@hongbi/schema';

export interface ProviderPreset {
  id: string;
  label: string;
  api: Provider['api'];
  baseUrl: string;
  modelHint: string;
  thinking: Provider['thinking'];
  embeddingHint?: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com',
    modelHint: 'deepseek-chat',
    thinking: 'off',
  },
  {
    id: 'qwen',
    label: '通义千问（百炼）',
    api: 'openai-completions',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelHint: 'qwen-vl-max-latest',
    thinking: 'off',
    embeddingHint: 'text-embedding-v3',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    api: 'openai-completions',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelHint: 'glm-4.5v',
    thinking: 'off',
    embeddingHint: 'embedding-3',
  },
  {
    id: 'ark',
    label: '豆包（火山方舟）',
    api: 'openai-completions',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    modelHint: 'doubao-1-5-vision-pro-32k',
    thinking: 'off',
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    api: 'openai-completions',
    baseUrl: 'https://api.siliconflow.cn/v1',
    modelHint: 'Qwen/Qwen2.5-VL-72B-Instruct',
    thinking: 'off',
    embeddingHint: 'BAAI/bge-m3',
  },
  {
    id: 'gitee-ai',
    label: '模力方舟（免费 BGE-M3 向量）',
    api: 'openai-completions',
    baseUrl: 'https://ai.gitee.com/v1',
    modelHint: 'Qwen2.5-VL-72B-Instruct',
    thinking: 'off',
    embeddingHint: 'BAAI/bge-m3',
  },
  {
    id: 'kimi',
    label: 'Kimi（月之暗面）',
    api: 'openai-completions',
    baseUrl: 'https://api.moonshot.cn/v1',
    modelHint: 'kimi-k2.5',
    thinking: 'off',
  },
  {
    id: 'openai',
    label: 'OpenAI 官方',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    modelHint: 'gpt-5',
    thinking: 'medium',
    embeddingHint: 'text-embedding-3-small',
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    modelHint: 'claude-sonnet-4-6',
    thinking: 'medium',
  },
  {
    id: 'google',
    label: 'Google Gemini',
    api: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    modelHint: 'gemini-2.5-pro',
    thinking: 'medium',
  },
  {
    id: 'ollama',
    label: '本机 Ollama（仅管理员）',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:11434/v1',
    modelHint: 'qwen2.5vl:7b',
    thinking: 'off',
    embeddingHint: 'bge-m3',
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
};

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
  baseUrl: 'https://api.openai.com/v1',
  model: '',
  thinking: 'off',
  embeddingModel: '',
  apiKey: '',
  shared: false,
  inputCost: '0',
  outputCost: '0',
};
