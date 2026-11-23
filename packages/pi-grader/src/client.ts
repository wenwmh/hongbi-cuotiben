import { randomUUID } from 'node:crypto';
import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ResourceLoader,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import {
  createAssistantMessageEventStream,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type AssistantMessage,
  type ImageContent,
  type JsonObject,
  type Tool,
} from '@earendil-works/pi-ai';
import {
  registerBuiltInApiProviders,
  streamSimpleAnthropic,
  streamSimpleOpenAICompletions,
  streamSimpleOpenAIResponses,
} from '@earendil-works/pi-ai/compat';
import { Unsafe } from 'typebox';
import { alignEmbeddingTo1536, createSafeFetch, providerJSON } from '@hongbi/grading-core';
import { descriptions, executeTool } from '@hongbi/grading-mcp';
import type { ToolContext } from '@hongbi/grading-mcp';
import { aiMeta, embedding, toolInputs, z } from '@hongbi/schema';
import { finalizeAgentSystemPrompt } from './prompts.js';

registerBuiltInApiProviders();

export type ModelApi =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai';

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

const DEFAULT_MAX_TOKENS = 32768;
const DEFAULT_CONTEXT_WINDOW = 256000;

export interface ModelConfig {
  provider: string;
  model: string;
  api: ModelApi;
  baseUrl: string;
  key: string;
  admin: boolean;
  inputCost: number;
  outputCost: number;
  embeddingModel?: string | null;
  thinking?: ThinkingLevel;
}

export interface PageImage {
  page: number;
  data: string;
}

export interface ModelRequest {
  system: string;
  pages: PageImage[];
  references: PageImage[];
  shape: unknown;
  signal: AbortSignal;
  tools?: ToolContext;
  /** 可选最大输出 Token 预算（仍受目录模型上限约束） */
  maxTokens?: number;
  /** 可选结构校验函数：若 submit_result 校验不通过，会把错误文本回传给 Pi 让模型当场自纠 */
  validate?: (raw: unknown) => unknown;
  onMeta?: (meta: z.output<typeof aiMeta>) => void;
  /** 可选实时进度回调（如工具裁切/验算/提交阶段提示），透传给 SSE */
  onProgress?: (text: string) => void | Promise<void>;
}

/** 上游模型接口调用失败（错误消息已在抛错前强制脱敏，不含 API Key 或敏感凭据） */
export class ProviderRequestError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ProviderRequestError';
  }
}

/** 提取 HTTP 状态码并对上游错误信息做严格凭据脱敏，避免共享 Provider 密钥外泄 */
export function sanitizeUpstreamError(
  raw: string | undefined,
  secretKey?: string,
  knownStatus?: number,
): { message: string; status?: number } {
  let text = (raw ?? '').trim();
  const statusMatch = text.match(
    /\b(?:HTTP|status(?:\s*code)?)\s*[:=]?\s*(\d{3})\b|\bAPI\s+error\s*\((\d{3})\)|^(\d{3})\b/i,
  );
  const parsedStatus = statusMatch ? Number(statusMatch[1] ?? statusMatch[2] ?? statusMatch[3]) : undefined;
  const status = knownStatus && knownStatus >= 400 ? knownStatus : parsedStatus;

  // 固定安全摘要：凡已知 HTTP 4xx/5xx，绝不将任意上游原始响应正文原样落库或透给共享用户
  if (status === 401 || status === 403) {
    return { status, message: `鉴权失败，请检查模型 API Key 与权限（HTTP ${status}）` };
  }
  if (status === 404) {
    return { status, message: '模型或接口路径不存在，请检查 Base URL 与模型 ID（HTTP 404）' };
  }
  if (status === 429) {
    return { status, message: '上游接口触发限流（HTTP 429），请稍后重试' };
  }
  if (status && status >= 500) {
    return { status, message: `上游模型服务异常（HTTP ${status}）` };
  }
  if (status && status >= 400) {
    return { status, message: `请求参数被上游拒绝（HTTP ${status}），请检查模型与推理配置` };
  }

  // 无 HTTP 状态码时（如网络中断/DNS/超时）：严格抹除任何密钥（含短密钥、URL 编码与子串）再输出极简摘要
  if (secretKey) {
    const trimmedKey = secretKey.trim();
    if (trimmedKey) {
      for (const needle of [trimmedKey, encodeURIComponent(trimmedKey)]) {
        if (needle) text = text.split(needle).join('[REDACTED]');
      }
      if (trimmedKey.length >= 6) {
        const half = Math.max(4, Math.floor(trimmedKey.length / 2));
        text = text.split(trimmedKey.slice(0, half)).join('[REDACTED]');
        text = text.split(trimmedKey.slice(-half)).join('[REDACTED]');
      }
    }
  }

  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|rk|pk|gsk|xai|ant|hf)_[A-Za-z0-9_-]{4,}\b/gi, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{4,}\b/gi, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{8,}\b/g, '[REDACTED]')
    .replace(/([?&](?:key|api_key|apikey|token|access_token)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/("(?:api[_-]?key|authorization|x-goog-api-key|token|secret)"\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text || /<!doctype\s+html|<html[\s>]/i.test(text)) {
    return { status, message: '上游模型请求失败' };
  }
  const clipped = text.length > 160 ? text.slice(0, 160) + '…' : text;
  return { status, message: clipped };
}

const FIRST_PARTY_PROVIDERS = new Set([
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'xai',
  'mistral',
  'groq',
  'moonshot',
  'minimax',
  'qwen',
  'zai',
]);

function safeHost(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function resolveCatalogModel(
  builtIns: ReturnType<ModelRuntime['getModels']>,
  modelId: string,
  api: ModelApi,
  baseUrl: string,
) {
  const shortId = modelId.includes('/') ? modelId.split('/').at(-1)! : modelId;
  const targetHost = safeHost(baseUrl);
  const candidates = builtIns.filter((m) => m.id === modelId || m.id === shortId);
  if (!candidates.length) return undefined;

  const exactId = (m: (typeof candidates)[number]) => m.id === modelId;
  const exactApi = (m: (typeof candidates)[number]) => m.api === api;
  const hostMatch = (m: (typeof candidates)[number]) => {
    const mh = safeHost(m.baseUrl);
    return Boolean(targetHost && mh && mh === targetHost);
  };
  const firstParty = (m: (typeof candidates)[number]) => FIRST_PARTY_PROVIDERS.has(m.provider);
  const notAzure = (m: (typeof candidates)[number]) => m.provider !== 'azure';

  return (
    candidates.find((m) => hostMatch(m) && exactId(m) && exactApi(m)) ??
    candidates.find((m) => hostMatch(m) && exactId(m)) ??
    candidates.find((m) => hostMatch(m) && exactApi(m)) ??
    candidates.find((m) => hostMatch(m)) ??
    candidates.find((m) => firstParty(m) && exactId(m) && exactApi(m)) ??
    candidates.find((m) => firstParty(m) && exactId(m)) ??
    candidates.find((m) => firstParty(m) && exactApi(m)) ??
    candidates.find((m) => firstParty(m)) ??
    candidates.find((m) => notAzure(m) && exactId(m) && exactApi(m)) ??
    candidates.find((m) => notAzure(m) && exactId(m)) ??
    candidates.find((m) => exactId(m) && exactApi(m)) ??
    candidates[0]
  );
}

export type AskModel = (request: ModelRequest) => Promise<unknown>;

export class EmbeddingConfigurationError extends Error {
  constructor() {
    super('请先配置兼容 OpenAI 接口的 Embedding 模型（1536 维）');
  }
}

export async function embedText(c: ModelConfig, text: string, signal?: AbortSignal) {
  if (!c.embeddingModel) throw new EmbeddingConfigurationError();
  const rawVecSchema = z.object({
    data: z.array(z.object({ embedding: z.array(z.number()).min(16).max(8192) })).min(1),
  });
  const call = (withDim: boolean) =>
    providerJSON(c.baseUrl, 'embeddings', {
      admin: c.admin,
      signal,
      headers: { Authorization: 'Bearer ' + c.key },
      body: withDim
        ? { model: c.embeddingModel, input: text, dimensions: 1536 }
        : { model: c.embeddingModel, input: text },
    });
  let raw: unknown;
  try {
    raw = await call(true);
  } catch (err) {
    const status = (err as { status?: number })?.status;
    // 兼容 Ollama / 硅基流动 / BGE 等不支持 dimensions 参数的 OpenAI 兼容向量服务：仅在 400/422 时无参重试
    if (status === 400 || status === 422) {
      raw = await call(false);
    } else {
      throw err;
    }
  }
  const vec = rawVecSchema.parse(raw).data[0].embedding;
  return embedding.parse(alignEmbeddingTo1536(vec));
}

type ProviderConfig = Parameters<ModelRuntime['registerProvider']>[1];
export type PiStreamFn = NonNullable<ProviderConfig['streamSimple']>;

function stripJsonSchemaMeta(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(stripJsonSchemaMeta);
  if (typeof schema !== 'object' || schema === null) return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === '$schema') continue;
    out[k] = stripJsonSchemaMeta(v);
  }
  if ('const' in out && out.enum === undefined && (typeof out.const === 'string' || typeof out.const === 'number')) {
    out.enum = [out.const];
    delete out.const;
  }
  return out;
}

function buildGoogleThinkingConfig(
  model: { id: string; reasoning?: boolean },
  level: string | undefined,
) {
  const id = model.id.toLowerCase();
  const usesDiscrete =
    /gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) ||
    /gemini-(?:[4-9]|[1-9]\d)/.test(id) ||
    id === 'gemini-flash-latest' ||
    id === 'gemini-flash-lite-latest';
  if (!level || level === 'off') {
    if (!model.reasoning) return undefined;
    // gemini-2.5-pro 强制思考不能设 0；gemini-2.5-flash / flash-lite 显式设 thinkingBudget: 0 关闭思考
    if (!usesDiscrete && !id.includes('2.5-pro')) {
      return { thinkingBudget: 0 };
    }
    return undefined;
  }
  if (usesDiscrete) {
    const mapped = level === 'xhigh' ? 'HIGH' : level.toUpperCase();
    return { includeThoughts: true, thinkingLevel: mapped };
  }
  const budgets: Record<string, number> = {
    minimal: 1024,
    low: 2048,
    medium: 8192,
    high: 16384,
    xhigh: 24576,
  };
  return { includeThoughts: true, thinkingBudget: budgets[level] ?? 8192 };
}

/**
 * 支持请求级 SSRF safeFetch 的 Google Generative AI Pi 流适配器：
 * 保留同源校验、IP 固定与禁止重定向；完整转发 Pi SystemMessage sections、parametersJsonSchema、
 * thinkingConfig 与多轮 thoughtSignature。
 */
function streamSafeGoogle(safeFetch: typeof fetch): PiStreamFn {
  return (model, context, options) => {
    const outStream = createAssistantMessageEventStream();
    const output: AssistantMessage = {
      role: 'assistant',
      content: [],
      api: 'google-generative-ai',
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    };

    void (async () => {
      try {
        const apiKey = options?.apiKey;
        if (!apiKey) throw new Error('Missing Google API key');
        const base = (model.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
        const url = `${base}/models/${encodeURIComponent(model.id)}:streamGenerateContent?alt=sse`;

        const contents: Array<{ role: 'user' | 'model'; parts: unknown[] }> = [];
        const systemTexts: string[] = [];
        const activeTools = new Map<string, Tool>();
        const supportsMultimodalFnResp =
          /gemini-(?:3(?:\.\d+)?|[4-9]|[1-9]\d)/.test(model.id.toLowerCase()) ||
          model.id.toLowerCase().includes('flash-latest');
        let pendingFnResponses: unknown[] = [];
        let pendingToolImages: unknown[] = [];
        const flushToolResults = () => {
          if (!pendingFnResponses.length) return;
          contents.push({ role: 'user', parts: pendingFnResponses });
          if (pendingToolImages.length) {
            contents.push({
              role: 'user',
              parts: [{ text: 'Tool result image:' }, ...pendingToolImages],
            });
          }
          pendingFnResponses = [];
          pendingToolImages = [];
        };

        for (const msg of context.messages) {
          if (msg.role !== 'toolResult') flushToolResults();
          if (msg.role === 'system') {
            const pieces: string[] = [];
            const baseText =
              typeof msg.content === 'string'
                ? msg.content
                : msg.content.map((c) => c.text).join('\n');
            if (baseText.trim()) pieces.push(baseText);
            for (const sec of Object.values(msg.sections ?? {})) {
              if (sec !== null && sec.trim()) pieces.push(sec);
            }
            if (pieces.length) systemTexts.push(pieces.join('\n\n'));
            for (const t of msg.toolsAdded ?? []) activeTools.set(t.name, t);
            for (const r of msg.toolsRemoved ?? []) activeTools.delete(r.name);
          } else if (msg.role === 'user') {
            const parts: unknown[] =
              typeof msg.content === 'string'
                ? [{ text: msg.content }]
                : msg.content.map((c) =>
                    c.type === 'text'
                      ? { text: c.text }
                      : { inlineData: { mimeType: c.mimeType, data: c.data } },
                  );
            contents.push({ role: 'user', parts });
          } else if (msg.role === 'assistant') {
            const parts: unknown[] = [];
            for (const c of msg.content) {
              if (c.type === 'thinking' && (c.thinking || c.thinkingSignature)) {
                parts.push({
                  thought: true,
                  text: c.thinking,
                  ...(c.thinkingSignature ? { thoughtSignature: c.thinkingSignature } : {}),
                });
              } else if (c.type === 'text' && (c.text || c.textSignature)) {
                parts.push({
                  text: c.text,
                  ...(c.textSignature ? { thoughtSignature: c.textSignature } : {}),
                });
              } else if (c.type === 'toolCall') {
                parts.push({
                  functionCall: { name: c.name, args: c.arguments ?? {} },
                  ...(c.thoughtSignature ? { thoughtSignature: c.thoughtSignature } : {}),
                });
              }
            }
            if (parts.length) contents.push({ role: 'model', parts });
          } else if (msg.role === 'toolResult') {
            const textParts = msg.content
              .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
              .map((c) => c.text)
              .join('\n');
            const imgParts = msg.content
              .filter((c): c is ImageContent => c.type === 'image')
              .map((c) => ({ inlineData: { mimeType: c.mimeType, data: c.data } }));
            pendingFnResponses.push({
              functionResponse: {
                name: msg.toolName,
                response: { output: textParts || 'ok' },
                ...(supportsMultimodalFnResp && imgParts.length ? { parts: imgParts } : {}),
              },
            });
            if (!supportsMultimodalFnResp && imgParts.length) {
              pendingToolImages.push(...imgParts);
            }
          }
        }
        flushToolResults();

        const thinkingConfig = buildGoogleThinkingConfig(model, options?.reasoning);
        const generationConfig: Record<string, unknown> = {
          maxOutputTokens: options?.maxTokens ?? model.maxTokens ?? DEFAULT_MAX_TOKENS,
          ...(thinkingConfig ? { thinkingConfig } : {}),
        };
        const payload: Record<string, unknown> = { contents, generationConfig };
        if (systemTexts.length) {
          payload.systemInstruction = { parts: [{ text: systemTexts.join('\n\n') }] };
        }
        if (activeTools.size > 0) {
          payload.tools = [
            {
              functionDeclarations: [...activeTools.values()].map((t) => ({
                name: t.name,
                description: t.description,
                parametersJsonSchema: stripJsonSchemaMeta(t.parameters),
              })),
            },
          ];
        }

        const res = await safeFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(payload),
          signal: options?.signal,
        });
        if (!res.ok || !res.body) {
          const errText = await res.text().catch(() => '');
          const clean = sanitizeUpstreamError(errText, apiKey, res.status);
          throw new ProviderRequestError(clean.message, res.status);
        }

        outStream.push({ type: 'start', partial: output });
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let callSeq = 1;
        let hasToolCalls = false;
        let finishReason: string | undefined;

        const processDataLine = (rawJson: string) => {
          const trimmed = rawJson.trim();
          if (!trimmed || trimmed === '[DONE]') return;
          const chunk = JSON.parse(trimmed) as {
            candidates?: Array<{
              content?: {
                parts?: Array<{
                  thought?: boolean;
                  text?: string;
                  thoughtSignature?: string;
                  functionCall?: { name: string; args?: JsonObject };
                }>;
              };
              finishReason?: string;
            }>;
            usageMetadata?: {
              promptTokenCount?: number;
              candidatesTokenCount?: number;
              thoughtsTokenCount?: number;
              totalTokenCount?: number;
            };
          };
          if (chunk.usageMetadata) {
            output.usage.input = chunk.usageMetadata.promptTokenCount ?? output.usage.input;
            output.usage.output =
              (chunk.usageMetadata.candidatesTokenCount ?? 0) + (chunk.usageMetadata.thoughtsTokenCount ?? 0);
            output.usage.totalTokens =
              chunk.usageMetadata.totalTokenCount ?? output.usage.input + output.usage.output;
          }
          const candidate = chunk.candidates?.[0];
          if (candidate?.finishReason) finishReason = candidate.finishReason;
          const parts = candidate?.content?.parts ?? [];
          for (const part of parts) {
            if (part.thought === true && part.text !== undefined) {
              const last = output.content.at(-1);
              const splitForSig =
                last?.type === 'thinking' &&
                Boolean(last.thinkingSignature) &&
                Boolean(part.thoughtSignature) &&
                last.thinkingSignature !== part.thoughtSignature;
              if (!last || last.type !== 'thinking' || splitForSig) {
                if (splitForSig && last?.type === 'thinking') {
                  outStream.push({
                    type: 'thinking_end',
                    contentIndex: output.content.length - 1,
                    content: last.thinking,
                    partial: output,
                  });
                }
                output.content.push({
                  type: 'thinking',
                  thinking: part.text,
                  ...(part.thoughtSignature ? { thinkingSignature: part.thoughtSignature } : {}),
                });
                const idx = output.content.length - 1;
                outStream.push({ type: 'thinking_start', contentIndex: idx, partial: output });
                outStream.push({ type: 'thinking_delta', contentIndex: idx, delta: part.text, partial: output });
              } else {
                last.thinking += part.text;
                if (part.thoughtSignature) last.thinkingSignature = part.thoughtSignature;
                outStream.push({
                  type: 'thinking_delta',
                  contentIndex: output.content.length - 1,
                  delta: part.text,
                  partial: output,
                });
              }
            } else if (part.text !== undefined) {
              const last = output.content.at(-1);
              const splitForSig =
                last?.type === 'text' &&
                Boolean(last.textSignature) &&
                Boolean(part.thoughtSignature) &&
                last.textSignature !== part.thoughtSignature;
              if (!last || last.type !== 'text' || splitForSig) {
                if (splitForSig && last?.type === 'text') {
                  outStream.push({
                    type: 'text_end',
                    contentIndex: output.content.length - 1,
                    content: last.text,
                    partial: output,
                  });
                }
                output.content.push({
                  type: 'text',
                  text: part.text,
                  ...(part.thoughtSignature ? { textSignature: part.thoughtSignature } : {}),
                });
                const idx = output.content.length - 1;
                outStream.push({ type: 'text_start', contentIndex: idx, partial: output });
                outStream.push({ type: 'text_delta', contentIndex: idx, delta: part.text, partial: output });
              } else {
                last.text += part.text;
                if (part.thoughtSignature) last.textSignature = part.thoughtSignature;
                outStream.push({
                  type: 'text_delta',
                  contentIndex: output.content.length - 1,
                  delta: part.text,
                  partial: output,
                });
              }
            }
            if (part.functionCall) {
              hasToolCalls = true;
              const tc = {
                type: 'toolCall' as const,
                id: `gcall_${callSeq++}`,
                name: part.functionCall.name,
                arguments: part.functionCall.args ?? {},
                ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
              };
              output.content.push(tc);
              const idx = output.content.length - 1;
              outStream.push({ type: 'toolcall_start', contentIndex: idx, partial: output });
              outStream.push({ type: 'toolcall_end', contentIndex: idx, toolCall: tc, partial: output });
            }
          }
        };

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (line.startsWith('data:')) processDataLine(line.slice(5));
          }
        }
        if (buffer.trim().startsWith('data:')) processDataLine(buffer.trim().slice(5));

        output.content.forEach((b, idx) => {
          if (b.type === 'text')
            outStream.push({ type: 'text_end', contentIndex: idx, content: b.text, partial: output });
          else if (b.type === 'thinking')
            outStream.push({ type: 'thinking_end', contentIndex: idx, content: b.thinking, partial: output });
        });
        // 先确认流已正常终止（STOP），严禁在 MAX_TOKENS、异常终止或缺少 finishReason（流提前断开）时执行工具调用
        if (finishReason === 'MAX_TOKENS') {
          output.stopReason = 'length';
          outStream.push({ type: 'done', reason: 'length', message: output });
        } else if (!finishReason) {
          output.stopReason = 'error';
          output.errorMessage = 'Google API 流提前中断（缺少 finishReason）';
          outStream.push({ type: 'error', reason: 'error', error: output });
        } else if (finishReason !== 'STOP') {
          output.stopReason = 'error';
          output.errorMessage = `Google API 非正常终止：${finishReason}`;
          outStream.push({ type: 'error', reason: 'error', error: output });
        } else if (hasToolCalls) {
          output.stopReason = 'toolUse';
          outStream.push({ type: 'done', reason: 'toolUse', message: output });
        } else {
          output.stopReason = 'stop';
          outStream.push({ type: 'done', reason: 'stop', message: output });
        }
      } catch (err) {
        output.stopReason = options?.signal?.aborted ? 'aborted' : 'error';
        output.errorMessage = err instanceof Error ? err.message : String(err);
        outStream.push({ type: 'error', reason: output.stopReason, error: output });
      }
    })();

    return outStream;
  };
}

function pickNativeStream(api: ModelApi, safeFetch?: typeof fetch): PiStreamFn {
  switch (api) {
    case 'anthropic-messages':
      return streamSimpleAnthropic as unknown as PiStreamFn;
    case 'openai-responses':
      return streamSimpleOpenAIResponses as unknown as PiStreamFn;
    case 'google-generative-ai':
      return streamSafeGoogle(safeFetch ?? globalThis.fetch);
    case 'openai-completions':
    default:
      return streamSimpleOpenAICompletions as unknown as PiStreamFn;
  }
}

/** 从模型纯文本回复中宽容提取最外层 JSON（兜底用，优先走 submit_result 工具） */
export function extractJsonFallback(text: string): unknown {
  const cleaned = text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('模型未通过 submit_result 提交结果，且文本中未包含合法 JSON');
  }
}

function makeInMemoryResourceLoader(systemPrompt: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

/**
 * 基于 @earendil-works/pi-coding-agent (createAgentSession) 的极简多模态 Agent 运行时：
 * - 原生支持 OpenAI Completions / OpenAI Responses / Anthropic / Google 协议与 thinkingLevel；
 * - 挂载无状态 MCP 工具（crop_and_zoom / verify_math / run_python_math），工具报错回传给 Pi 自纠；
 * - 通过 submit_result 工具接收并校验结构化结果，不合规时返回具体原因让模型当场修正；
 * - 彻底摒弃旧版 WireAudit / BlindReadGate / 裸 fetch 循环。
 */
export function modelClient(c: ModelConfig, streamOverride?: PiStreamFn): AskModel {
  return async (req) => {
    const started = Date.now();
    const safeTransport = streamOverride ? undefined : await createSafeFetch(c.baseUrl, c.admin);

    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });

    // 参照 Pi 内置模型目录获取已知模型的真实上限与推理能力（优先匹配 baseUrl host 与第一方官方提供商）
    const knownModel = resolveCatalogModel(modelRuntime.getModels(), c.model, c.api, c.baseUrl);

    const modelMaxTokens = knownModel?.maxTokens ?? DEFAULT_MAX_TOKENS;
    const effectiveMaxTokens = Math.min(req.maxTokens ?? DEFAULT_MAX_TOKENS, modelMaxTokens);
    const modelContextWindow = knownModel?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    const thinking: ThinkingLevel = c.thinking ?? 'off';
    const supportsReasoning = knownModel ? knownModel.reasoning : thinking !== 'off';
    const thinkingLevelMap = knownModel
      ? knownModel.thinkingLevelMap
      : thinking !== 'off'
        ? { xhigh: 'xhigh' }
        : undefined;

    let lastHttpStatus: number | undefined;
    const observedFetch: typeof fetch | undefined = safeTransport
      ? async (input, init) => {
          const res = await safeTransport.fetch(input, init);
          lastHttpStatus = res.status;
          return res;
        }
      : undefined;

    const nativeStream = streamOverride ?? pickNativeStream(c.api, observedFetch);
    const wrappedStream: PiStreamFn = (model, context, options) => {
      const mergedSignal = options?.signal ? AbortSignal.any([req.signal, options.signal]) : req.signal;
      return nativeStream(model, context, {
        ...options,
        signal: mergedSignal,
        maxTokens: Math.min(options?.maxTokens ?? effectiveMaxTokens, modelMaxTokens),
        ...(observedFetch && c.api !== 'google-generative-ai' ? { fetch: observedFetch } : {}),
      });
    };

    modelRuntime.registerProvider('tiji', {
      baseUrl: c.baseUrl,
      api: c.api,
      streamSimple: wrappedStream,
      models: [
        {
          id: c.model,
          name: c.model,
          input: ['text', 'image'],
          reasoning: supportsReasoning,
          ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
          contextWindow: modelContextWindow,
          maxTokens: modelMaxTokens,
          cost: { input: c.inputCost, output: c.outputCost, cacheRead: c.inputCost, cacheWrite: c.inputCost },
        },
      ],
    });
    await modelRuntime.setRuntimeApiKey('tiji', c.key);

    const model = modelRuntime.getModel('tiji', c.model);
    if (!model) throw new Error('无法初始化 Pi 模型配置');

    let submitted: { ok: true; data: unknown } | null = null;
    const callsMeta: NonNullable<z.output<typeof aiMeta>['toolCalls']> = [];
    const customTools: ToolDefinition[] = [];
    let turns = 0;
    const maxTurns = req.tools ? Math.min(36, Math.max(18, req.pages.length * 4 + 10)) : 5;
    const softToolCutoff = req.tools ? maxTurns - 2 : maxTurns;

    // 1. 注册结构化提交工具：校验失败时把原因返还给模型自纠，不再一碰就炸整卷
    customTools.push({
      name: 'submit_result',
      label: '提交结构化结果',
      description: '完成分析或批改后调用此工具提交最终结构化结果。',
      parameters: Unsafe(req.shape as Record<string, unknown>),
      execute: async (_id, params) => {
        await req.onProgress?.('正在校验并提交结构化结果…');
        try {
          const data = req.validate ? req.validate(params) : params;
          submitted = { ok: true, data };
          return {
            content: [{ type: 'text', text: '结果已接收，请立即结束对话。' }],
            details: { accepted: true },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            content: [{ type: 'text', text: `提交校验未通过，请修正后重新调用 submit_result：${msg}` }],
            details: { accepted: false, error: msg },
          };
        }
      },
    });

    // 2. 按需挂载无状态工具（crop_and_zoom / verify_math / run_python_math）
    if (req.tools) {
      const toolCtx = req.tools;
      for (const name of Object.keys(toolInputs) as (keyof typeof toolInputs)[]) {
        const jsonSchema = z.toJSONSchema(toolInputs[name], { io: 'input' }) as Record<string, unknown>;
        customTools.push({
          name,
          label: name,
          description: descriptions[name],
          parameters: Unsafe(jsonSchema),
          execute: async (_id, params, toolSignal) => {
            // 软上限收口：给模型留出最后 2 轮专门调用 submit_result，彻底避免硬斩首导致空失败
            if (turns >= softToolCutoff) {
              await req.onProgress?.('接近工具轮次上限，引导模型汇总提交结果…');
              return {
                content: [
                  {
                    type: 'text',
                    text: '已达到本段批改的工具调用轮次上限。请停止继续放大或验算，立即根据已有信息调用 submit_result 提交所有题目的最终结果（如有字迹模糊或来不及复验的题，请将 needs_review 设为 true）。',
                  },
                ],
                details: { tool: name, budgetReached: true },
              };
            }
            const t0 = Date.now();
            const callNo = callsMeta.length + 1;
            const pObj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
            const progressLabel =
              name === 'crop_and_zoom'
                ? `正在放大查看第 ${typeof pObj.page === 'number' ? pObj.page : '?'} 页细节（第 ${callNo} 次工具调用）`
                : name === 'verify_math'
                  ? `正在用 SymPy 核验数学等价性（第 ${callNo} 次工具调用）`
                  : name === 'verify_step_chain'
                    ? `正在用 SymPy 逐步核验推导链（第 ${callNo} 次工具调用）`
                    : `正在运行 SymPy 数值验算（第 ${callNo} 次工具调用）`;
            await req.onProgress?.(progressLabel);
            try {
              const sig = toolSignal ? AbortSignal.any([req.signal, toolSignal]) : req.signal;
              const res = await executeTool(toolCtx, name, params, sig);
              callsMeta.push({
                tool: name,
                summary: res.type === 'image' ? '返回高清裁切图' : '返回数学验算结果',
                durationMs: Date.now() - t0,
              });
              if (res.type === 'image') {
                return {
                  content: [
                    { type: 'text', text: '已返回高清放大切片。' },
                    { type: 'image', data: res.data, mimeType: 'image/jpeg' },
                  ],
                  details: { tool: name },
                };
              }
              return {
                content: [{ type: 'text', text: res.text }],
                details: { tool: name },
              };
            } catch (err) {
              const rawMsg = err instanceof Error ? err.message : String(err);
              const cleanMsg = rawMsg
                .replace(/\u0000/g, '')
                .replace(
                  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
                  '\uFFFD',
                );
              const shortMsg = [...cleanMsg].slice(0, 80).join('');
              callsMeta.push({ tool: name, summary: `调用失败: ${shortMsg}`, durationMs: Date.now() - t0 });
              return {
                content: [{ type: 'text', text: `工具 ${name} 调用失败（${cleanMsg}），请检查参数后重试或继续批改。` }],
                details: { error: cleanMsg },
              };
            }
          },
        });
      }
    }

    const systemPrompt = finalizeAgentSystemPrompt(req.system);

    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: true, maxRetries: 2 },
    });

    const { session } = await createAgentSession({
      cwd: process.cwd(),
      model,
      thinkingLevel: thinking,
      modelRuntime,
      resourceLoader: makeInMemoryResourceLoader(systemPrompt),
      settingsManager,
      sessionManager: SessionManager.inMemory(),
      noTools: 'builtin',
      customTools,
    });

    let inputTokens = 0;
    let outputTokens = 0;
    let totalCost = 0;
    let sawUsage = false;
    let lastStopReason: AssistantMessage['stopReason'] | undefined;
    let lastErrorMessage: string | undefined;

    const unsubscribe = session.subscribe((event) => {
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        lastStopReason = event.message.stopReason;
        lastErrorMessage = event.message.errorMessage;
        const u = event.message.usage;
        if (u && (u.input > 0 || u.output > 0 || u.totalTokens > 0)) {
          sawUsage = true;
          inputTokens += u.input + u.cacheRead + u.cacheWrite;
          outputTokens += u.output;
          totalCost += u.cost?.total ?? 0;
        }
      }
    });

    // 一旦 submit_result 校验通过或达到回合上限，立刻优雅结束 Agent 循环
    const prevFinishTurn = session.agent.finishTurn;
    session.agent.finishTurn = async (turn, sig) => {
      turns += 1;
      if (submitted || turns >= maxTurns) return { action: 'end' };
      const prior = prevFinishTurn ? await prevFinishTurn(turn, sig) : undefined;
      return prior || undefined;
    };

    const onAbort = () => {
      void session.abort().catch(() => {});
    };
    req.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const images: ImageContent[] = [];
      const lines: string[] = [];
      let imgIdx = 1;
      for (const p of req.pages) {
        lines.push(`图 ${imgIdx++}：学生原卷第 ${p.page} 页`);
        images.push({ type: 'image', mimeType: 'image/jpeg', data: p.data });
      }
      for (const p of req.references) {
        lines.push(`图 ${imgIdx++}：参考答案第 ${p.page} 页`);
        images.push({ type: 'image', mimeType: 'image/jpeg', data: p.data });
      }
      const userText = lines.length
        ? `请按顺序查看以下 ${lines.length} 张页面图像，完成后调用 submit_result 提交结果：\n${lines.join('\n')}`
        : '请执行任务并通过 submit_result 提交结果。';

      await session.prompt(userText, {
        images: images.length ? images : undefined,
        expandPromptTemplates: false,
      });
      req.signal.throwIfAborted();

      if (sawUsage) {
        const cleanModel = [
          ...c.model
            .replace(/\u0000/g, '')
            .replace(
              /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
              '\uFFFD',
            ),
        ]
          .slice(0, 200)
          .join('');
        req.onMeta?.({
          callId: randomUUID(),
          model: cleanModel,
          durationMs: Date.now() - started,
          inputTokens,
          outputTokens,
          costUsd: totalCost > 0 ? totalCost : (inputTokens * c.inputCost + outputTokens * c.outputCost) / 1e6,
          toolCalls: callsMeta,
        });
      }

      if (submitted) return (submitted as { ok: true; data: unknown }).data;

      if (lastStopReason === 'error') {
        const clean = sanitizeUpstreamError(lastErrorMessage, c.key, lastHttpStatus);
        throw new ProviderRequestError(`模型接口返回错误：${clean.message}`, clean.status);
      }
      if (lastStopReason === 'length') {
        throw new ProviderRequestError(
          `模型单轮输出达到 ${effectiveMaxTokens} Token 上限被截断，未能完成结果提交`,
        );
      }

      // 兜底：若模型未调 submit_result 而直接吐了 JSON 文本，尝试宽容解析；解析失败且已达回合上限时报告轮次耗尽
      const fallbackText = session.getLastAssistantText() ?? '';
      if (!fallbackText.trim()) {
        if (turns >= maxTurns) {
          throw new Error(`模型在 ${turns} 轮工具调用后仍未调用 submit_result 提交结果，请重试`);
        }
        throw new Error('模型未提交结果且未返回文本');
      }
      try {
        const parsed = extractJsonFallback(fallbackText);
        return req.validate ? req.validate(parsed) : parsed;
      } catch (fallbackErr) {
        if (turns >= maxTurns) {
          throw new Error(`模型在 ${turns} 轮工具调用后仍未调用 submit_result 提交结果，请重试`);
        }
        throw fallbackErr;
      }
    } finally {
      req.signal.removeEventListener('abort', onAbort);
      unsubscribe();
      session.dispose();
      await safeTransport?.close().catch(() => {});
    }
  };
}

export function deadline(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(600000);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

export async function connectionTest(c: ModelConfig, streamOverride?: PiStreamFn) {
  const schema = z.object({ ok: z.boolean() });
  const res = await modelClient(c, streamOverride)({
    system: '连通性测试：请立即调用 submit_result 提交 {"ok": true}。',
    shape: z.toJSONSchema(schema, { io: 'input' }),
    validate: (raw) => schema.parse(raw),
    pages: [],
    references: [],
    maxTokens: c.thinking && c.thinking !== 'off' ? 4096 : 512,
    signal: deadline(),
  });
  if (!schema.parse(res).ok) throw new Error('模型连通性测试未返回 ok=true');
}
