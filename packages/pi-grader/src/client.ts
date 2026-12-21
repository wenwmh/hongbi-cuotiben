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
  getSupportedThinkingLevels,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type AssistantMessage,
  type ImageContent,
  type JsonObject,
  type Tool,
} from '@earendil-works/pi-ai';
import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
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
import {
  aiMeta,
  classifyGradingError,
  embedding,
  extractHttpStatusCode,
  sanitizeDiagnosticText,
  thinkingLevel,
  toolInputs,
  z,
  type GradingErrorCategory,
} from '@hongbi/schema';
import {
  normalizeVersionSeparators,
  stripBracketPrefix,
  stripVariantAndDateSuffix,
  stripVendorPrefix,
} from './catalog.js';
import { finalizeAgentSystemPrompt } from './prompts.js';

registerBuiltInApiProviders();

export type ModelApi =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai';

export type ThinkingLevel = z.output<typeof thinkingLevel>;
export type ImageDetail = 'low' | 'high' | 'auto';

const THINKING_ORDER = thinkingLevel.options;
const DEFAULT_MAX_TOKENS = 32768;
const CONSERVATIVE_UNKNOWN_MAX_TOKENS = 8192;
const MIN_GOOGLE_OUTPUT_HEADROOM = 1024;
const MIN_GOOGLE_THINKING_BUDGET = 128;
const DEFAULT_CONTEXT_WINDOW = 256000;
const EMBED_MAX_INPUT_CHARS = 8000;
const MAX_VALIDATION_FEEDBACK_CHARS = 1800;
const MAX_VALIDATION_ISSUES = 12;
const MAX_TOOL_TEXT_OUTPUT_CHARS = 4000;
const DEFAULT_MAX_CROP_CALLS = 6;
const CACHE_READ_COST_MULTIPLIER = 0.1;

function clampThinkingLevel(
  configured: ThinkingLevel,
  cap: ThinkingLevel | undefined,
  model?: BuiltInModel,
  target?: ModelTarget,
): ThinkingLevel {
  if (!cap) return configured;
  const capIndex = THINKING_ORDER.indexOf(cap);
  if (capIndex < 0 || THINKING_ORDER.indexOf(configured) <= capIndex) return configured;
  if (configured !== 'max' || !model) return cap;

  const usable = getUsableThinkingLevels(model, target);
  const capped = usable.filter((level) => THINKING_ORDER.indexOf(level) <= capIndex).at(-1);
  if (!capped) {
    throw new ProviderRequestError(
      '当前引擎没有符合此任务推理上限的档位，已停止请求。请改用支持该档位的模型。',
      400,
      'upstream_or_parse',
      { localConfiguration: true },
    );
  }
  return capped;
}

function getUsableThinkingLevels(model: BuiltInModel, target?: ModelTarget): ThinkingLevel[] {
  const levels = getSupportedThinkingLevels(model) as ThinkingLevel[];
  if (!levels.includes('off') || canExplicitlyDisableThinking(model, target)) return levels;
  return levels.filter((level) => level !== 'off');
}

function canExplicitlyDisableThinking(model: BuiltInModel, target?: ModelTarget): boolean {
  if (typeof model.thinkingLevelMap?.off === 'string') return true;
  if (!target || target.api !== 'openai-completions') return true;

  const host = safeHost(target.baseUrl);
  if (host === 'opencode.ai' && target.baseUrl.includes('/inference/go/')) {
    return model.id === 'deepseek-v4-pro';
  }

  return ['api.deepseek.com', 'api.cloudflare.com', 'openrouter.ai', 'api.z.ai', 'open.bigmodel.cn'].includes(host ?? '');
}

function safeTruncateCodePoints(text: string, maxChars: number): { text: string; truncated: boolean } {
  const clean = text
    .replace(/\u0000/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
  const cps = [...clean];
  if (cps.length <= maxChars) return { text: clean, truncated: false };
  return { text: cps.slice(0, maxChars).join(''), truncated: true };
}

function formatSubmitValidationFeedback(err: unknown): string {
  if (err instanceof z.ZodError) {
    const seen = new Set<string>();
    const uniqueLines: string[] = [];
    for (const issue of err.issues) {
      const path = issue.path.length > 0 ? issue.path.join('.') : 'root';
      const line = `${path}: ${issue.message}`;
      if (!seen.has(line)) {
        seen.add(line);
        uniqueLines.push(line);
      }
    }
    const shown = uniqueLines.slice(0, MAX_VALIDATION_ISSUES);
    if (uniqueLines.length > MAX_VALIDATION_ISSUES) {
      shown.push(`…（其余 ${uniqueLines.length - MAX_VALIDATION_ISSUES} 条校验错误已省略）`);
    }
    const joined = shown.join('\n');
    const clipped = safeTruncateCodePoints(joined, MAX_VALIDATION_FEEDBACK_CHARS);
    return clipped.truncated ? `${clipped.text}…（校验错误过长已截断）` : clipped.text;
  }
  const raw = err instanceof Error ? err.message : String(err);
  const clipped = safeTruncateCodePoints(raw, MAX_VALIDATION_FEEDBACK_CHARS);
  return clipped.truncated ? `${clipped.text}…（校验错误过长已截断）` : clipped.text;
}

function applyImageDetailToPayload(api: ModelApi, payload: unknown, detail: ImageDetail): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  const record = payload as Record<string, unknown>;
  if (api === 'openai-responses' && Array.isArray(record.input)) {
    for (const item of record.input) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (entry.role === 'user' && Array.isArray(entry.content)) {
        for (const part of entry.content) {
          if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'input_image') {
            (part as Record<string, unknown>).detail = detail;
          }
        }
      } else if (entry.type === 'function_call_output' && Array.isArray(entry.output)) {
        for (const part of entry.output) {
          if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'input_image') {
            (part as Record<string, unknown>).detail = detail;
          }
        }
      }
    }
  } else if (api === 'openai-completions' && Array.isArray(record.messages)) {
    for (const msg of record.messages) {
      if (!msg || typeof msg !== 'object') continue;
      const content = (msg as Record<string, unknown>).content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        if (p.type === 'image_url' && p.image_url && typeof p.image_url === 'object') {
          (p.image_url as Record<string, unknown>).detail = detail;
        }
      }
    }
  }
  return payload;
}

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
  /** 可选图片 MIME 类型（默认 image/jpeg，向后兼容） */
  mimeType?: 'image/jpeg' | 'image/png' | 'image/webp';
  /** 可选单张图像语义标签（覆盖默认「学生原卷第 N 页 / 参考答案第 N 页」） */
  label?: string;
}

export interface ModelRequest {
  system: string;
  /** 可选用户消息正文（放在 user role，与 system 严格隔离，适合承载不可信用户输入） */
  userPrompt?: string;
  pages: PageImage[];
  references: PageImage[];
  /** 可选页面图像标签前缀（默认仍为「学生原卷第 N 页」，完全向后兼容） */
  pageLabelPrefix?: string;
  /** 可选参考图像标签前缀（默认仍为「参考答案第 N 页」，完全向后兼容） */
  referenceLabelPrefix?: string;
  shape: unknown;
  signal: AbortSignal;
  tools?: ToolContext;
  /** 可选最大输出 Token 预算（仍受目录模型上限约束） */
  maxTokens?: number;
  /** 可选视觉细节档位（默认 'high'，避免 openai-responses 'auto' 无封顶像素计费） */
  imageDetail?: ImageDetail;
  /** 可选单会话 crop_and_zoom 最大调用次数（挂载 tools 时默认 6） */
  maxCropCalls?: number;
  /** 可选单会话最大轮次上限（挂载 tools 时默认按页数紧凑收口） */
  maxTurns?: number;
  /** 可选推理深度上限（仅向下钳位，绝不在 thinking='off' 时强行开启推理） */
  maxThinking?: ThinkingLevel;
  /** 可选结构校验函数：若 submit_result 校验不通过，会把错误文本回传给 Pi 让模型当场自纠 */
  validate?: (raw: unknown) => unknown;
  onMeta?: (meta: z.output<typeof aiMeta>) => void;
  /** 可选实时进度回调（如工具裁切/验算/提交阶段提示），透传给 SSE */
  onProgress?: (text: string) => void | Promise<void>;
}

/** 上游模型接口调用失败（错误消息已在抛错前强制脱敏，不含 API Key 或敏感凭据） */
export class ProviderRequestError extends Error {
  readonly truncated: boolean;
  readonly localConfiguration: boolean;
  constructor(
    message: string,
    readonly status?: number,
    readonly category?: GradingErrorCategory,
    options?: { truncated?: boolean; localConfiguration?: boolean },
  ) {
    super(message);
    this.name = 'ProviderRequestError';
    this.truncated = Boolean(options?.truncated);
    this.localConfiguration = Boolean(options?.localConfiguration);
  }
}

export function isOutputTruncatedError(err: unknown): boolean {
  if (err instanceof ProviderRequestError && err.truncated) return true;
  if (err instanceof Error) {
    return /输出达到.*Token.*上限被截断|stopReason.*length|\bMAX_TOKENS\b/i.test(err.message);
  }
  return false;
}

export interface PreConnectRetryInfo {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  reason: string;
}

export interface PreConnectRetryOptions {
  /** 最大安全重试次数（默认 2，仅针对建连前明确未发包的错误） */
  maxRetries?: number;
  /** 首次退避毫秒数，按指数退避（默认 250ms -> 250ms, 500ms） */
  baseDelayMs?: number;
  signal?: AbortSignal;
  onRetry?: (info: PreConnectRetryInfo) => void;
}

export interface ModelClientOptions {
  /** 测试或自定义传输层注入（替代默认 createSafeFetch） */
  fetchOverride?: typeof fetch;
  /** 建连前有限安全重试配置 */
  preConnectRetry?: Omit<PreConnectRetryOptions, 'signal'>;
}

const DEFAULT_PRE_CONNECT_MAX_RETRIES = 2;
const DEFAULT_PRE_CONNECT_BASE_DELAY_MS = 250;

const PRE_CONNECT_RETRY_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const NON_RETRYABLE_ERROR_CODES = new Set([
  'ABORT_ERR',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_RESPONSE_STATUS_CODE',
  'UND_ERR_ABORTED',
  'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH',
  'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_INVALID_PROTOCOL_VERSION',
]);

const PRE_TLS_DISCONNECT_PATTERN = /before\s+secure\s+tls\s+connection\s+was\s+established/i;
const NON_RETRYABLE_MSG_PATTERN =
  /禁止跨源|禁止访问内网|禁止访问非公网|无效的模型地址|模型地址协议或格式不安全|request\s+was\s+aborted|aborted\s+due\s+to\s+timeout/i;

function collectErrorChain(err: unknown, maxDepth = 8): unknown[] {
  const result: unknown[] = [];
  const seen = new Set<unknown>();
  const queue: Array<{ node: unknown; depth: number }> = [{ node: err, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const { node, depth } = current;
    if (node === null || node === undefined || seen.has(node)) continue;
    seen.add(node);
    result.push(node);
    if (depth >= maxDepth || typeof node !== 'object') continue;
    const obj = node as { cause?: unknown; errors?: unknown };
    if (obj.cause !== undefined) {
      queue.push({ node: obj.cause, depth: depth + 1 });
    }
    if (Array.isArray(obj.errors)) {
      for (const child of obj.errors) {
        queue.push({ node: child, depth: depth + 1 });
      }
    }
  }
  return result;
}

/** 保留底层 cause 与错误码（解决 undici fetch failed 丢失 TLS/DNS 根因的问题） */
export function formatTransportErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const chain = collectErrorChain(err).filter((n): n is Error => n instanceof Error);
  const rootMsg = (err.message || err.name).trim();
  let deepest: Error | undefined;
  for (let i = chain.length - 1; i >= 1; i--) {
    const candidate = chain[i];
    if (candidate.message?.trim() || (candidate as Error & { code?: unknown }).code) {
      deepest = candidate;
      break;
    }
  }
  if (!deepest) {
    const rootCode = (err as Error & { code?: unknown }).code;
    if ((typeof rootCode === 'string' || typeof rootCode === 'number') && !rootMsg.includes(String(rootCode))) {
      return rootMsg ? `${rootMsg} (${rootCode})` : String(rootCode);
    }
    return rootMsg;
  }
  let detail = (deepest.message || deepest.name).trim();
  const code = (deepest as Error & { code?: unknown }).code;
  if ((typeof code === 'string' || typeof code === 'number') && !detail.includes(String(code))) {
    detail = detail ? `${detail} (${code})` : String(code);
  }
  if (!detail || rootMsg.includes(detail)) return rootMsg;
  return rootMsg ? `${rootMsg}: ${detail}` : detail;
}

/**
 * 精准判定是否属于「可明确证明请求尚未发出的建连前错误」：
 * - 允许：TLS 握手建立前断开（before secure TLS connection was established）、
 *         TCP 建连被拒绝（ECONNREFUSED）、DNS 解析瞬时失败（ENOTFOUND/EAI_AGAIN）、
 *         路由不可达（ENETUNREACH/EHOSTUNREACH）、undici 建连阶段超时（UND_ERR_CONNECT_TIMEOUT）。
 * - 严禁：任何 HTTP 4xx/5xx 响应、读/响应头/响应体超时、AbortError/TimeoutError、
 *         已建连后的普通 ECONNRESET / socket hang up、证书配置错误、SSRF 拦截等。
 */
export function isRetryablePreConnectError(err: unknown, signal?: AbortSignal): boolean {
  return describePreConnectRetryReason(err, signal) !== null;
}

function describePreConnectRetryReason(err: unknown, signal?: AbortSignal): string | null {
  if (signal?.aborted) return null;
  const chain = collectErrorChain(err);
  let matchedReason: string | null = null;

  for (const node of chain) {
    if (typeof node !== 'object' || node === null) continue;
    const e = node as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
    };
    const name = typeof e.name === 'string' ? e.name : '';
    const msg = typeof e.message === 'string' ? e.message : '';
    const code = typeof e.code === 'string' ? e.code : '';

    if (name === 'AbortError' || name === 'TimeoutError') return null;
    if (typeof e.status === 'number' && e.status >= 400) return null;
    if (typeof e.statusCode === 'number' && e.statusCode >= 400) return null;
    if (code && NON_RETRYABLE_ERROR_CODES.has(code)) return null;
    if (msg && NON_RETRYABLE_MSG_PATTERN.test(msg)) return null;

    if (!matchedReason) {
      if (msg && PRE_TLS_DISCONNECT_PATTERN.test(msg)) {
        matchedReason = 'TLS 握手建立前连接断开';
      } else if (code && PRE_CONNECT_RETRY_CODES.has(code)) {
        matchedReason = code;
      }
    }
  }

  return matchedReason;
}

function isReplayableFetchRequest(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): boolean {
  const body = init?.body;
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return false;
  if (typeof Request !== 'undefined' && input instanceof Request && input.body !== null) return false;
  return true;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 仅对建连前明确未发出的失败执行有限次指数退避重试，避免与 SDK 重试叠乘放大 */
export async function withPreConnectRetry<T>(
  fn: () => Promise<T>,
  options?: PreConnectRetryOptions,
): Promise<T> {
  const maxRetries = Math.max(0, Math.min(3, Math.trunc(options?.maxRetries ?? DEFAULT_PRE_CONNECT_MAX_RETRIES)));
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? DEFAULT_PRE_CONNECT_BASE_DELAY_MS);
  const signal = options?.signal;
  let attempt = 0;

  for (;;) {
    try {
      return await fn();
    } catch (err) {
      const reason = describePreConnectRetryReason(err, signal);
      if (!reason || attempt >= maxRetries) {
        throw err;
      }
      attempt += 1;
      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      if (options?.onRetry) {
        options.onRetry({ attempt, maxRetries, delayMs, reason });
      } else {
        console.warn(
          `[pi-grader] 建连前网络/TLS 握手失败（${reason}），将在 ${delayMs}ms 后执行第 ${attempt}/${maxRetries} 次安全重试`,
        );
      }
      await sleepWithSignal(delayMs, signal);
    }
  }
}

/** 提取 HTTP 状态码并对上游错误信息做严格凭据脱敏与结构化归类，避免共享 Provider 密钥外泄 */
export function sanitizeUpstreamError(
  raw: string | undefined,
  secretKey?: string,
  knownStatus?: number,
): { message: string; status?: number; category: GradingErrorCategory } {
  const preSanitized = sanitizeDiagnosticText(raw, secretKey);
  const status = extractHttpStatusCode(preSanitized, knownStatus);

  // 固定安全摘要：凡已知 HTTP 4xx/5xx，绝不将任意上游原始响应正文原样落库或透给共享用户
  if (status === 401 || status === 403) {
    return {
      status,
      category: 'auth',
      message: `鉴权失败，请检查模型 API Key 与权限（HTTP ${status}）`,
    };
  }
  if (status === 404) {
    return {
      status,
      category: 'upstream_or_parse',
      message: '模型或接口路径不存在，请检查 Base URL 与模型 ID（HTTP 404）',
    };
  }
  if (status === 408 || status === 504) {
    return {
      status,
      category: 'timeout',
      message: `上游模型接口响应超时（HTTP ${status}），请稍后重试`,
    };
  }
  if (status === 429) {
    return {
      status,
      category: 'rate_limit',
      message: '上游接口触发限流（HTTP 429），请稍后重试',
    };
  }
  if (status && status >= 500) {
    return {
      status,
      category: 'upstream_or_parse',
      message: `上游模型服务异常（HTTP ${status}）`,
    };
  }
  if (status === 400 || status === 422) {
    if (
      /(?:image_url|input_image|inline_data|multimodal|vision|does\s+not\s+support\s+image|not\s+support(?:ed)?\s+(?:image|vision)|unknown\s+variant\s+`?image_url`?|cannot\s+read\s+image|images?\s+(?:are|is)\s+not\s+supported|不支持图像识别)/i.test(
        preSanitized,
      )
    ) {
      return {
        status,
        category: 'upstream_or_parse',
        message: `当前模型不支持图像识别，请更换支持视觉的多模态模型（HTTP ${status}）`,
      };
    }
    if (
      /(?:context_length_exceeded|maximum\s+context\s+length|context\s+window|prompt\s+is\s+too\s+long|too\s+many\s+tokens|input\s+token\s+count\s+exceeds|exceeds?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:context|input)\s+(?:length|limit|tokens?)|上下文长度限制)/i.test(
        preSanitized,
      )
    ) {
      return {
        status,
        category: 'upstream_or_parse',
        message: `请求内容超出模型上下文长度限制，请减少单次页数或关闭高清模式后重试（HTTP ${status}）`,
      };
    }
    if (
      /(?:max_tokens|max_completion_tokens|max_output_tokens|thinking_?budget|输出 Token 或思考预算配置超出模型上限)/i.test(
        preSanitized,
      )
    ) {
      return {
        status,
        category: 'upstream_or_parse',
        message: `输出 Token 或思考预算配置超出模型上限，请调低推理深度或更换模型配置（HTTP ${status}）`,
      };
    }
    if (
      /(?:unsupported\s+parameter|unknown\s+parameter|unrecognized\s+request\s+argument|extra\s+inputs?\s+are\s+not\s+permitted|not\s+supported\s+by\s+this\s+model|invalid\s+(?:role|parameter)|role[^\n]*developer|reasoning_effort|thinking_?config|does\s+not\s+support\s+tools|function\s+calling\s+is\s+not\s+supported|当前接口不支持的参数)/i.test(
        preSanitized,
      )
    ) {
      return {
        status,
        category: 'upstream_or_parse',
        message: `请求包含当前接口不支持的参数，请检查接口协议或关闭深度思考后重试（HTTP ${status}）`,
      };
    }
  }
  if (status && status >= 400) {
    return {
      status,
      category: 'upstream_or_parse',
      message: `请求参数被上游拒绝（HTTP ${status}），请检查模型与推理配置`,
    };
  }

  if (!preSanitized || /<!doctype\s+html|<html[\s>]/i.test(preSanitized)) {
    return { status, category: 'upstream_or_parse', message: '上游模型请求失败' };
  }
  const clipped = preSanitized.length > 400 ? preSanitized.slice(0, 400) + '…' : preSanitized;
  const diag = classifyGradingError(clipped, { status });
  return { status: diag.statusCode ?? status, category: diag.category, message: clipped };
}

function formatProviderFailureMessage(clean: { message: string; category: GradingErrorCategory }): string {
  if (clean.category === 'network_connect') {
    return clean.message.startsWith('连接模型接口失败')
      ? clean.message
      : `连接模型接口失败：${clean.message}`;
  }
  if (clean.category === 'timeout') {
    return clean.message.startsWith('模型请求超时') || clean.message.includes('超时')
      ? clean.message
      : `模型请求超时：${clean.message}`;
  }
  return clean.message.startsWith('模型接口返回错误')
    ? clean.message
    : `模型接口返回错误：${clean.message}`;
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
    return new URL(raw).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
}

function safePath(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).pathname.replace(/\/+$/, '') || '/';
  } catch {
    return null;
  }
}

const ENDPOINT_SUFFIX_RE = /\/(?:chat\/completions|responses|messages|embeddings)\/?$/i;

/** 去除误贴的端点后缀与尾斜杠（供三协议 URL 规范化与模型发现共用） */
export function stripProviderEndpointSuffix(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return trimmed;
  try {
    const u = new URL(trimmed);
    let pathname = u.pathname.replace(/\/+$/, '');
    while (ENDPOINT_SUFFIX_RE.test(pathname)) {
      pathname = pathname.replace(ENDPOINT_SUFFIX_RE, '').replace(/\/+$/, '');
    }
    u.pathname = pathname || '/';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return trimmed.replace(ENDPOINT_SUFFIX_RE, '').replace(/\/+$/, '');
  }
}

/**
 * 统一规范化三协议 Base URL：
 * - 去尾斜杠并剥离误贴端点后缀（/chat/completions、/responses、/messages、/embeddings）；
 * - anthropic-messages 剥离末尾 /v1（避免 SDK 拼出 /v1/v1/messages 404）；
 * - google-generative-ai 缺少 /vN(alpha|beta)? 时自动补 /v1beta；
 * - openai-completions / openai-responses 在无路径段且非 DeepSeek 根域时自动补 /v1。
 */
export function normalizeProviderBaseUrl(api: ModelApi, rawBaseUrl: string): string {
  const stripped = stripProviderEndpointSuffix(rawBaseUrl);
  if (!stripped) return stripped;
  let u: URL;
  try {
    u = new URL(stripped);
  } catch {
    return stripped;
  }
  const host = u.hostname.toLowerCase();
  let pathname = u.pathname.replace(/\/+$/, '');

  if (api === 'anthropic-messages') {
    pathname = pathname.replace(/\/v1$/i, '').replace(/\/+$/, '');
  } else if (api === 'google-generative-ai') {
    if (!/\/v\d+(?:alpha|beta)?$/i.test(pathname)) {
      pathname = `${pathname}/v1beta`;
    }
  } else {
    // openai-completions / openai-responses
    const isDeepSeekRoot = host === 'api.deepseek.com' || host.endsWith('.deepseek.com');
    if ((!pathname || pathname === '/') && !isDeepSeekRoot) {
      pathname = '/v1';
    }
  }

  u.pathname = pathname || '/';
  return u.toString().replace(/\/+$/, '');
}

function isNonThinkingGoogleModel(modelId: string): boolean {
  const canonical = stripVendorPrefix(modelId);
  return /^gemini-(?:1\.0|1\.5|2\.0)(?:[-._:]|$)|^gemini-pro(?:[-._:]|$)/i.test(canonical);
}

function isKnownTextOnlyModel(modelId: string): boolean {
  const canonical = stripVariantAndDateSuffix(modelId);
  if (!canonical) return false;
  if (/(?:^|[-_/.])(?:vl|vision|omni|qvq|4v|4\.5v|4\.6v|multimodal)(?:$|[-_/.0-9])/i.test(canonical)) {
    return false;
  }
  return /^(?:deepseek-(?:chat|reasoner|r1|v\d[\d.-]*|coder)|o[13]-mini|o1-preview|gpt-3\.5(?:-|$)|qwq(?:-|$)|qwen(?:2\.5)?-(?:max|plus|turbo|long|coder|math)(?:-|$)|glm-4-(?:flash|air|plus|long|airx)(?:-|$)|moonshot-v1-(?:8k|32k|128k)$)/i.test(
    canonical,
  );
}

function inferUnknownModelMaxTokens(modelId: string): number {
  const canonical = stripVariantAndDateSuffix(modelId);
  if (/^(?:gpt-5|o3|o4|claude-(?:opus|sonnet|haiku)-4|gemini-(?:2\.5|3|4))/i.test(canonical)) {
    return DEFAULT_MAX_TOKENS;
  }
  if (/^(?:qwen3|qwq|glm-4\.[56]|glm-5|kimi-k2|doubao-seed|deepseek-r1|deepseek-reasoner|claude-3-7)/i.test(canonical)) {
    return 16384;
  }
  return CONSERVATIVE_UNKNOWN_MAX_TOKENS;
}

function buildProviderCompat(
  api: ModelApi,
  modelId: string,
  baseUrl: string,
  knownModel: ReturnType<ModelRuntime['getModels']>[number] | undefined,
): Record<string, unknown> | undefined {
  const knownCompat =
    knownModel && knownModel.api === api && knownModel.compat && typeof knownModel.compat === 'object'
      ? ({ ...(knownModel.compat as Record<string, unknown>) } as Record<string, unknown>)
      : undefined;
  const canonical = stripVariantAndDateSuffix(modelId);

  if (api === 'openai-completions') {
    const host = safeHost(baseUrl);
    const isOfficialOpenAI = host === 'api.openai.com';
    const needsReasoningContent =
      Boolean(knownCompat?.requiresReasoningContentOnAssistantMessages) ||
      /^(?:deepseek-(?:reasoner|r1|v3\.2|v3-2|v4)|kimi-k2(?:\.\d+)?-thinking|kimi-k2\.5|kimi-thinking)/i.test(
        canonical,
      );
    const compat: Record<string, unknown> = {
      ...(knownCompat ?? {}),
      ...(!isOfficialOpenAI
        ? {
            supportsStore: false,
            supportsDeveloperRole: false,
            maxTokensField: 'max_tokens',
          }
        : {}),
      ...(needsReasoningContent ? { requiresReasoningContentOnAssistantMessages: true } : {}),
    };
    return Object.keys(compat).length > 0 ? compat : undefined;
  }

  if (api === 'anthropic-messages') {
    const needsAdaptive =
      Boolean(knownCompat?.forceAdaptiveThinking) || /^claude-opus-4[.-](?:6|7|8)/i.test(canonical);
    const compat: Record<string, unknown> = {
      ...(knownCompat ?? {}),
      ...(needsAdaptive ? { forceAdaptiveThinking: true } : {}),
    };
    return Object.keys(compat).length > 0 ? compat : undefined;
  }

  if (api === 'openai-responses') {
    return knownCompat;
  }

  return undefined;
}

function extractJsonTopLevelError(
  rawText: string,
  secretKey?: string,
): { message: string; status?: number; category: GradingErrorCategory; rawDetail: string } | null {
  const trimmed = rawText.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const errVal = (parsed as Record<string, unknown>).error;
  if (errVal === undefined || errVal === null || errVal === false || errVal === '') return null;
  let status: number | undefined;
  let rawDetail: string;
  if (typeof errVal === 'object') {
    const e = errVal as Record<string, unknown>;
    const rawCode = typeof e.code === 'number' ? e.code : typeof e.status === 'number' ? e.status : undefined;
    if (rawCode !== undefined && Number.isInteger(rawCode) && rawCode >= 400 && rawCode < 600) {
      status = rawCode;
    } else if (typeof e.code === 'string' && /^\d{3}$/.test(e.code)) {
      const n = Number(e.code);
      if (n >= 400 && n < 600) status = n;
    }
    const parts = [e.status, e.type, e.code, e.message]
      .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number')
      .map(String);
    rawDetail = parts.length > 0 ? parts.join(': ') : JSON.stringify(errVal);
  } else {
    rawDetail = String(errVal);
  }
  const clean = sanitizeUpstreamError(rawDetail, secretKey, status);
  return { ...clean, rawDetail };
}

function extractMaxTokensOverflowNextBudget(
  rawError: string | undefined,
  status: number | undefined,
  currentBudget: number,
): number | null {
  if (status !== 400 || !rawError || currentBudget <= 1024) return null;
  const mentionsMaxTokens =
    /(?:max_tokens|max_completion_tokens|max_output_tokens)/i.test(rawError) &&
    /(?:exceed|limit|greater|less|range|invalid|too\s+large|must\s+be|<=|between|maximum|upper|at\s+most|out\s+of)/i.test(
      rawError,
    );
  const mentionsSanitizedMaxTokens = /输出 Token.*上限/.test(rawError);
  if (!mentionsMaxTokens && !mentionsSanitizedMaxTokens) return null;

  const limitPatterns = [
    /\[\s*\d+\s*,\s*(\d+)\s*\]/,
    /<=\s*(\d+)/,
    /(?:max(?:imum)?|limit|at\s+most|exceeds?)(?:\s+(?:is|of|allowed|value))?\s*[:=]?\s*(\d+)/i,
  ];
  for (const re of limitPatterns) {
    const m = rawError.match(re);
    if (m) {
      const hinted = Number(m[1]);
      if (Number.isInteger(hinted) && hinted >= 256 && hinted < currentBudget) {
        return hinted;
      }
    }
  }
  if (currentBudget > 8192) return 8192;
  if (currentBudget > 4096) return 4096;
  if (currentBudget > 2048) return 2048;
  return null;
}

type BuiltInModel = ReturnType<ModelRuntime['getModels']>[number];

function resolveCatalogModel(
  builtIns: ReturnType<ModelRuntime['getModels']>,
  modelId: string,
  api: ModelApi,
  baseUrl: string,
) {
  const cleanedRaw = stripBracketPrefix(modelId).toLowerCase();
  if (!cleanedRaw) return undefined;
  const targetStripped = stripVendorPrefix(cleanedRaw);
  const targetCanonical = stripVariantAndDateSuffix(cleanedRaw);
  const targetVerNorm = normalizeVersionSeparators(targetCanonical);
  const targetHost = safeHost(baseUrl);
  const targetPath = safePath(baseUrl);

  const scored: Array<{ model: BuiltInModel; tier: number }> = [];
  let bestTier = 0;

  for (const m of builtIns) {
    const mRaw = m.id.trim().toLowerCase();
    if (!mRaw) continue;
    let tier = 0;
    if (mRaw === cleanedRaw) {
      tier = 4;
    } else {
      const mStripped = stripVendorPrefix(mRaw);
      if (mStripped === targetStripped && targetStripped.length > 0) {
        tier = 3;
      } else {
        const mCanonical = stripVariantAndDateSuffix(mRaw);
        if (mCanonical === targetCanonical && targetCanonical.length > 0) {
          tier = 2;
        } else if (
          normalizeVersionSeparators(mCanonical) === targetVerNorm &&
          targetVerNorm.length > 0
        ) {
          tier = 1;
        }
      }
    }
    if (tier === 0) continue;
    if (tier > bestTier) {
      bestTier = tier;
      scored.length = 0;
      scored.push({ model: m, tier });
    } else if (tier === bestTier) {
      scored.push({ model: m, tier });
    }
  }

  if (!scored.length) return undefined;
  const candidates = scored.map((s) => s.model);

  const exactId = (m: BuiltInModel) => m.id.trim().toLowerCase() === cleanedRaw;
  const exactApi = (m: BuiltInModel) => m.api === api;
  const hostMatch = (m: BuiltInModel) => {
    const mh = safeHost(m.baseUrl);
    return Boolean(targetHost && mh && mh === targetHost);
  };
  const pathMatch = (m: BuiltInModel) => safePath(m.baseUrl) === targetPath;
  const firstParty = (m: BuiltInModel) => FIRST_PARTY_PROVIDERS.has(m.provider);
  const notAzure = (m: BuiltInModel) => m.provider !== 'azure';

  return (
    candidates.find((m) => hostMatch(m) && pathMatch(m) && exactId(m) && exactApi(m)) ??
    candidates.find((m) => hostMatch(m) && pathMatch(m) && exactId(m)) ??
    candidates.find((m) => hostMatch(m) && pathMatch(m) && exactApi(m)) ??
    candidates.find((m) => hostMatch(m) && pathMatch(m)) ??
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
    candidates.find((m) => exactApi(m)) ??
    candidates[0]
  );
}

const builtinModels = getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider));
const builtinHosts = new Set(builtinModels.map((model) => safeHost(model.baseUrl)));
type ModelTarget = Pick<ModelConfig, 'api' | 'baseUrl' | 'model'>;

function canSendMax(model: BuiltInModel): boolean {
  if (!getSupportedThinkingLevels(model).includes('max')) return false;
  const compat = model.compat;
  switch (model.api) {
    case 'openai-completions':
      return !(compat && 'supportsReasoningEffort' in compat && compat.supportsReasoningEffort === false);
    case 'anthropic-messages':
      return Boolean(compat && 'forceAdaptiveThinking' in compat && compat.forceAdaptiveThinking);
    case 'openai-responses':
      return true;
    default:
      return false;
  }
}

// max 只按协议和完整模型 ID 匹配。已知主机限定本厂商，自定义中转若目录能力有冲突则拒绝。
function resolveMaxThinkingModel({ api, baseUrl, model }: ModelTarget) {
  const host = safeHost(baseUrl);
  if (!host) return;
  const knownHost = builtinHosts.has(host);
  const candidates = builtinModels.filter(
    (m) => m.api === api && m.id === model && (!knownHost || safeHost(m.baseUrl) === host),
  );
  if (!candidates.length || !candidates.every(canSendMax)) return;
  return resolveCatalogModel(candidates, model, api, baseUrl);
}

export function supportsMaxThinking(target: ModelTarget): boolean {
  return getMaxThinkingCapability(target).supportsMax;
}

export function getMaxThinkingCapability(target: ModelTarget) {
  const model = resolveMaxThinkingModel(target);
  const supportedLevels = model ? getUsableThinkingLevels(model, target) : [];
  const supportsThrough = (cap: ThinkingLevel) => {
    const capIndex = THINKING_ORDER.indexOf(cap);
    return supportedLevels.some((level) => THINKING_ORDER.indexOf(level) <= capIndex);
  };
  return {
    supportsMax: Boolean(model),
    supportedLevels,
    restrictedTasks: model
      ? [
          ...(!supportsThrough('low') ? ['low'] : []),
          ...(!supportsThrough('medium') ? ['medium'] : []),
        ]
      : [],
  };
}

export const MAX_THINKING_UNAVAILABLE = '当前模型与接口未确认支持 max，请选择其他推理强度或更换模型。';

export type AskModel = (request: ModelRequest) => Promise<unknown>;

export class EmbeddingConfigurationError extends Error {
  constructor() {
    super('请先配置兼容 OpenAI 接口的 Embedding 模型（1536 维）');
  }
}

export async function embedText(c: ModelConfig, text: string, signal?: AbortSignal) {
  if (!c.embeddingModel) throw new EmbeddingConfigurationError();
  const safeInput = safeTruncateCodePoints(text, EMBED_MAX_INPUT_CHARS).text;
  const normalizedBase = normalizeProviderBaseUrl('openai-completions', c.baseUrl);
  const rawVecSchema = z.object({
    data: z.array(z.object({ embedding: z.array(z.number()).min(16).max(8192) })).min(1),
  });
  const call = (withDim: boolean) =>
    providerJSON(normalizedBase, 'embeddings', {
      admin: c.admin,
      signal,
      headers: { Authorization: 'Bearer ' + c.key },
      body: withDim
        ? { model: c.embeddingModel, input: safeInput, dimensions: 1536 }
        : { model: c.embeddingModel, input: safeInput },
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
  maxOutputTokens?: number,
) {
  if (!model.reasoning || isNonThinkingGoogleModel(model.id)) return undefined;
  const id = model.id.toLowerCase();
  const usesDiscrete =
    /gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) ||
    /gemini-(?:[4-9]|[1-9]\d)/.test(id) ||
    id === 'gemini-flash-latest' ||
    id === 'gemini-flash-lite-latest';
  if (!level || level === 'off') {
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
  const desired = budgets[level] ?? 8192;
  if (typeof maxOutputTokens === 'number' && Number.isFinite(maxOutputTokens)) {
    const maxAllowed = Math.floor(maxOutputTokens) - MIN_GOOGLE_OUTPUT_HEADROOM;
    if (maxAllowed < MIN_GOOGLE_THINKING_BUDGET) {
      if (id.includes('2.5-pro')) {
        return { includeThoughts: true, thinkingBudget: MIN_GOOGLE_THINKING_BUDGET };
      }
      return undefined;
    }
    return { includeThoughts: true, thinkingBudget: Math.min(desired, maxAllowed) };
  }
  return { includeThoughts: true, thinkingBudget: desired };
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
        const base = normalizeProviderBaseUrl(
          'google-generative-ai',
          model.baseUrl || 'https://generativelanguage.googleapis.com/v1beta',
        );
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

        let maxOutputTokens = options?.maxTokens ?? model.maxTokens ?? DEFAULT_MAX_TOKENS;
        if (
          options?.reasoning &&
          (options.reasoning as string) !== 'off' &&
          model.reasoning &&
          !isNonThinkingGoogleModel(model.id) &&
          maxOutputTokens < 2048
        ) {
          maxOutputTokens = Math.min(model.maxTokens ?? DEFAULT_MAX_TOKENS, Math.max(maxOutputTokens, 2048));
        }
        const thinkingConfig = buildGoogleThinkingConfig(model, options?.reasoning, maxOutputTokens);
        if (
          thinkingConfig &&
          'thinkingBudget' in thinkingConfig &&
          typeof thinkingConfig.thinkingBudget === 'number' &&
          thinkingConfig.thinkingBudget > 0 &&
          thinkingConfig.thinkingBudget + MIN_GOOGLE_OUTPUT_HEADROOM > maxOutputTokens
        ) {
          maxOutputTokens = thinkingConfig.thinkingBudget + MIN_GOOGLE_OUTPUT_HEADROOM;
        }
        const generationConfig: Record<string, unknown> = {
          maxOutputTokens,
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

        let finalPayload: unknown = payload;
        if (options?.onPayload) {
          const nextPayload = await options.onPayload(payload, model);
          if (nextPayload !== undefined) finalPayload = nextPayload;
        }

        const res = await safeFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(finalPayload),
          signal: options?.signal,
        });
        if (!res.ok || !res.body) {
          const errText = await res.text().catch(() => '');
          const clean = sanitizeUpstreamError(errText, apiKey, res.status);
          throw new ProviderRequestError(clean.message, res.status, clean.category);
        }
        const resCt = (res.headers.get('content-type') ?? '').toLowerCase();
        if (resCt.includes('application/json') && !resCt.includes('text/event-stream')) {
          const bodyText = await res.text().catch(() => '');
          const jsonErr = extractJsonTopLevelError(bodyText, apiKey);
          if (jsonErr) {
            throw new ProviderRequestError(jsonErr.message, jsonErr.status, jsonErr.category);
          }
          const clean = sanitizeUpstreamError(bodyText || 'Google API 返回了非 SSE JSON 响应', apiKey);
          throw new ProviderRequestError(clean.message, clean.status, clean.category);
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
            error?: {
              code?: number | string;
              status?: string | number;
              message?: string;
            };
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
              cachedContentTokenCount?: number;
              candidatesTokenCount?: number;
              thoughtsTokenCount?: number;
              totalTokenCount?: number;
            };
          };
          if (chunk.error) {
            const rawCode =
              typeof chunk.error.code === 'number'
                ? chunk.error.code
                : typeof chunk.error.code === 'string' && /^\d{3}$/.test(chunk.error.code)
                  ? Number(chunk.error.code)
                  : undefined;
            const errStatus = rawCode && rawCode >= 400 && rawCode < 600 ? rawCode : undefined;
            const rawDetail = [chunk.error.status, chunk.error.code, chunk.error.message]
              .filter((v): v is string | number => v !== undefined && v !== '')
              .join(': ');
            const clean = sanitizeUpstreamError(rawDetail || JSON.stringify(chunk.error), apiKey, errStatus);
            throw new ProviderRequestError(clean.message, clean.status, clean.category);
          }
          if (chunk.usageMetadata) {
            const cacheRead = chunk.usageMetadata.cachedContentTokenCount ?? output.usage.cacheRead;
            const rawPrompt = chunk.usageMetadata.promptTokenCount;
            const uncachedInput =
              rawPrompt !== undefined ? Math.max(0, rawPrompt - cacheRead) : output.usage.input;
            const outTokens =
              (chunk.usageMetadata.candidatesTokenCount ?? 0) + (chunk.usageMetadata.thoughtsTokenCount ?? 0);
            output.usage.cacheRead = cacheRead;
            output.usage.input = uncachedInput;
            output.usage.output = outTokens;
            output.usage.totalTokens =
              chunk.usageMetadata.totalTokenCount ?? uncachedInput + cacheRead + outTokens;
            const costInput = (uncachedInput * (model.cost?.input ?? 0)) / 1e6;
            const costCacheRead = (cacheRead * (model.cost?.cacheRead ?? 0)) / 1e6;
            const costOutput = (outTokens * (model.cost?.output ?? 0)) / 1e6;
            output.usage.cost = {
              input: costInput,
              output: costOutput,
              cacheRead: costCacheRead,
              cacheWrite: 0,
              total: costInput + costOutput + costCacheRead,
            };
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

        const processEventBlock = (block: string) => {
          const dataLines = block
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).replace(/^ /, ''));
          if (!dataLines.length) return;
          if (dataLines.length === 1) {
            processDataLine(dataLines[0]);
            return;
          }
          const joined = dataLines.join('\n');
          try {
            processDataLine(joined);
          } catch (err) {
            if (err instanceof ProviderRequestError) throw err;
            // 兼容非标准中转站未在单行 data: 事件间插入空行的流
            for (const line of dataLines) {
              processDataLine(line);
            }
          }
        };

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() ?? '';
          for (const block of blocks) {
            processEventBlock(block);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const block of buffer.split(/\r?\n\r?\n/)) {
            processEventBlock(block);
          }
        }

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
        output.errorMessage = formatTransportErrorMessage(err);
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

/**
 * 递归还原被 JSON 解析器误消费的单反斜杠 LaTeX 控制字符：
 * - \x0c(?=rac|orall) -> \f（\frac / \forall）
 * - \x08(?=eta|inom|ar|ig|egin|matrix|old) -> \b（\beta / \binom / \bar / \big / \begin / \bmatrix / \bold）
 * - \x0d(?=ight|ho|angle) -> \r（\right / \rho / \rangle）
 * - \x09(?=heta|ext|imes|an|au|o(?![a-z])|riangle) -> \t（\theta / \text / \times / \tan / \tau / \to / \triangle）
 */
export function repairLatexControlChars<T>(value: T): T {
  if (typeof value === 'string') {
    const repaired = value
      .replace(/\x0c(?=rac|orall)/g, '\\f')
      .replace(/\x08(?=eta|inom|ar|ig|egin|matrix|old)/g, '\\b')
      .replace(/\x0d(?=ight|ho|angle)/g, '\\r')
      .replace(/\x09(?=heta|ext|imes|anh?(?![a-z])|au(?![a-z])|o(?![a-z])|riangle)/g, '\\t');
    return repaired as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => repairLatexControlChars(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = repairLatexControlChars(v);
    }
    return out as T;
  }
  return value;
}

const VALID_JSON_ESCAPE_CHARS = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u']);
const LATEX_ESCAPE_ROOT_RE =
  /^(?:f(?:rac|orall)|b(?:eta|inom|ar|ig|egin|matrix|old)|r(?:ight|ho|angle)|t(?:heta|ext|imes|anh?(?![a-z])|au(?![a-z])|o(?![a-z])|riangle)|n(?:eq|abla|otin|atural|u(?![a-z])))/;

function repairJsonBackslashes(raw: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (ch === '"') {
      out += ch;
      inString = false;
      continue;
    }
    if (ch !== '\\') {
      if (ch === '\x0c') {
        out += /^(?:rac|orall)/.test(raw.slice(i + 1)) ? '\\\\f' : '\\f';
      } else if (ch === '\x08') {
        out += /^(?:eta|inom|ar|ig|egin|matrix|old)/.test(raw.slice(i + 1)) ? '\\\\b' : '\\b';
      } else if (ch === '\x0d') {
        out += /^(?:ight|ho|angle)/.test(raw.slice(i + 1)) ? '\\\\r' : '\\r';
      } else if (ch === '\x09') {
        out += /^(?:heta|ext|imes|anh?(?![a-z])|au(?![a-z])|o(?![a-z])|riangle)/.test(raw.slice(i + 1)) ? '\\\\t' : '\\t';
      } else {
        out += ch;
      }
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) {
      out += '\\\\';
      continue;
    }
    // 保留合法双反斜杠（如 \\frac），绝不重复加倍
    if (next === '\\') {
      out += '\\\\';
      i += 1;
      continue;
    }
    if (next === '"' || next === '/') {
      out += '\\' + next;
      i += 1;
      continue;
    }
    if (next === 'u') {
      const hex = raw.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += '\\u' + hex;
        i += 5;
      } else {
        out += '\\\\u';
        i += 1;
      }
      continue;
    }
    const rest = raw.slice(i + 1);
    if (!VALID_JSON_ESCAPE_CHARS.has(next) || LATEX_ESCAPE_ROOT_RE.test(rest)) {
      out += '\\\\' + next;
      i += 1;
      continue;
    }
    out += '\\' + next;
    i += 1;
  }
  return out;
}

function parseJsonWithLatexRepair(candidate: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    try {
      return { ok: true, value: JSON.parse(repairJsonBackslashes(trimmed)) };
    } catch {
      return { ok: false };
    }
  }
}

function extractBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          results.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

function stripThinkTags(text: string): string {
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const unclosedIdx = cleaned.search(/<think>/i);
  if (unclosedIdx >= 0) {
    const before = cleaned.slice(0, unclosedIdx).trim();
    const after = cleaned.slice(unclosedIdx).replace(/^<think>/i, '').trim();
    cleaned = before.includes('{') ? before : after;
  }
  return cleaned;
}

/** 从模型纯文本回复中宽容提取最外层 JSON（兜底用，优先走 submit_result 工具） */
export function extractJsonFallback(text: string): unknown {
  const cleaned = stripThinkTags(text);

  // 1. 优先解析最后一个 ```json ... ``` 代码块，再兜底通用 ``` ... ``` 代码块
  const jsonFences = [...cleaned.matchAll(/```json\s*([\s\S]*?)```/gi)].map((m) => m[1]);
  for (let i = jsonFences.length - 1; i >= 0; i--) {
    const parsed = parseJsonWithLatexRepair(jsonFences[i]);
    if (parsed.ok) return repairLatexControlChars(parsed.value);
  }
  const genericFences = [...cleaned.matchAll(/```(?:\w*)\s*([\s\S]*?)```/g)].map((m) => m[1]);
  for (let i = genericFences.length - 1; i >= 0; i--) {
    const parsed = parseJsonWithLatexRepair(genericFences[i]);
    if (parsed.ok) return repairLatexControlChars(parsed.value);
  }

  // 2. 尝试整体解析
  const whole = parseJsonWithLatexRepair(cleaned);
  if (whole.ok) return repairLatexControlChars(whole.value);

  // 3. 按括号平衡扫描提取顶层 JSON 对象（自后向前优先，避开前文 LaTeX 花括号）
  const balanced = extractBalancedJsonObjects(cleaned);
  for (let i = balanced.length - 1; i >= 0; i--) {
    const parsed = parseJsonWithLatexRepair(balanced[i]);
    if (parsed.ok) return repairLatexControlChars(parsed.value);
  }

  throw new Error('模型未通过 submit_result 提交结果，且文本中未包含合法 JSON');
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
export function modelClient(
  c: ModelConfig,
  streamOverride?: PiStreamFn,
  clientOptions?: ModelClientOptions,
): AskModel {
  return async (req) => {
    const started = Date.now();
    const normalizedBaseUrl = normalizeProviderBaseUrl(c.api, c.baseUrl);
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });

    // 参照 Pi 内置模型目录获取已知模型的真实上限与推理能力（大小写不敏感 + 前缀/日期归一化，优先匹配 baseUrl host 与第一方官方提供商）
    const knownModel = c.thinking === 'max'
      ? resolveMaxThinkingModel(c)
      : resolveCatalogModel(modelRuntime.getModels(), c.model, c.api, normalizedBaseUrl);
    if (c.thinking === 'max' && !knownModel) {
      throw new ProviderRequestError(MAX_THINKING_UNAVAILABLE, 400, 'upstream_or_parse', { localConfiguration: true });
    }

    const rawThinking = clampThinkingLevel(c.thinking ?? 'off', req.maxThinking, knownModel, c);

    // 前置拦截纯文本模型处理识图请求，免除无效建连与晦涩 400 报错
    const hasVisualInputs = req.pages.length > 0 || req.references.length > 0;
    const modelRejectsVision = knownModel
      ? Array.isArray(knownModel.input) && !knownModel.input.includes('image')
      : isKnownTextOnlyModel(c.model);
    if (hasVisualInputs && modelRejectsVision) {
      throw new ProviderRequestError(
        '当前模型不支持图像识别，请更换支持视觉的多模态模型（如 GPT-4o / Gemini / Qwen-VL / Claude）',
        400,
        'upstream_or_parse',
      );
    }

    const safeTransport =
      streamOverride || clientOptions?.fetchOverride
        ? undefined
        : await withPreConnectRetry(() => createSafeFetch(normalizedBaseUrl, c.admin), {
            ...clientOptions?.preConnectRetry,
            signal: req.signal,
          }).catch((err) => {
            if (req.signal.aborted) throw err;
            const clean = sanitizeUpstreamError(formatTransportErrorMessage(err), c.key);
            throw new ProviderRequestError(formatProviderFailureMessage(clean), clean.status, clean.category);
          });

    const inferredUnknownMaxTokens = inferUnknownModelMaxTokens(c.model);
    const modelMaxTokens = knownModel?.maxTokens ?? inferredUnknownMaxTokens;
    const initialMaxTokens = Math.min(
      req.maxTokens ?? (knownModel ? DEFAULT_MAX_TOKENS : inferredUnknownMaxTokens),
      modelMaxTokens,
    );
    const modelContextWindow = knownModel?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    const thinking: ThinkingLevel = !knownModel && rawThinking === 'xhigh' ? 'high' : rawThinking;
    const effectiveImageDetail: ImageDetail = req.imageDetail ?? 'high';
    const isGoogleNonThinking = c.api === 'google-generative-ai' && isNonThinkingGoogleModel(c.model);
    const supportsReasoning = isGoogleNonThinking
      ? false
      : knownModel
        ? knownModel.reasoning
        : thinking !== 'off';
    const thinkingLevelMap = knownModel
      ? knownModel.thinkingLevelMap
      : thinking !== 'off'
        ? { xhigh: null }
        : undefined;
    const compat = buildProviderCompat(c.api, c.model, normalizedBaseUrl, knownModel);

    let lastHttpStatus: number | undefined;
    let lastRawUpstreamError: string | undefined;
    const baseFetch = clientOptions?.fetchOverride ?? safeTransport?.fetch;
    const observedFetch: typeof fetch | undefined = baseFetch
      ? async (input, init) => {
          const mergedSignal = init?.signal ? AbortSignal.any([req.signal, init.signal]) : req.signal;
          const runOnce = async () => {
            lastHttpStatus = undefined;
            lastRawUpstreamError = undefined;
            const res = await baseFetch(input, init);
            lastHttpStatus = res.status;
            return res;
          };
          const res = isReplayableFetchRequest(input, init)
            ? await withPreConnectRetry(runOnce, {
                ...clientOptions?.preConnectRetry,
                signal: mergedSignal,
              })
            : await runOnce();

          const ct = (res.headers.get('content-type') ?? '').toLowerCase();
          if (res.ok && ct.includes('application/json') && !ct.includes('text/event-stream')) {
            const cl = Number(res.headers.get('content-length') ?? '');
            if (!Number.isFinite(cl) || cl <= 1_048_576) {
              const clonedText = await res.clone().text().catch(() => '');
              const jsonErr = extractJsonTopLevelError(clonedText, c.key);
              if (jsonErr) {
                lastHttpStatus = jsonErr.status;
                lastRawUpstreamError = jsonErr.rawDetail;
                throw new ProviderRequestError(jsonErr.message, jsonErr.status, jsonErr.category);
              }
            }
          } else if (!res.ok && res.status === 400) {
            const clonedText = await res.clone().text().catch(() => '');
            if (clonedText) lastRawUpstreamError = clonedText.slice(0, 1200);
          }
          return res;
        }
      : undefined;

    let currentMaxTokens = initialMaxTokens;
    const nativeStream = streamOverride ?? pickNativeStream(c.api, observedFetch);
    const wrappedStream: PiStreamFn = (model, context, options) => {
      const mergedSignal = options?.signal ? AbortSignal.any([req.signal, options.signal]) : req.signal;
      const upstreamOnPayload = options?.onPayload;
      return nativeStream(model, context, {
        ...options,
        // 显式关闭 pi-ai / OpenAI / Anthropic SDK 层默认重试，避免与建连前重试叠乘放大或误重放已发出请求
        maxRetries: 0,
        signal: mergedSignal,
        maxTokens: Math.min(options?.maxTokens ?? currentMaxTokens, currentMaxTokens, modelMaxTokens),
        onPayload: async (payload, payloadModel) => {
          const base = upstreamOnPayload ? ((await upstreamOnPayload(payload, payloadModel)) ?? payload) : payload;
          return applyImageDetailToPayload(c.api, base, effectiveImageDetail);
        },
        ...(observedFetch && c.api !== 'google-generative-ai' ? { fetch: observedFetch } : {}),
      });
    };

    modelRuntime.registerProvider('hongbi', {
      baseUrl: normalizedBaseUrl,
      api: c.api,
      streamSimple: wrappedStream,
      models: [
        {
          id: c.model,
          name: c.model,
          input: ['text', 'image'],
          reasoning: supportsReasoning,
          ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
          ...(compat ? { compat: compat as never } : {}),
          contextWindow: modelContextWindow,
          maxTokens: modelMaxTokens,
          cost: {
            input: c.inputCost,
            output: c.outputCost,
            cacheRead: c.inputCost * CACHE_READ_COST_MULTIPLIER,
            cacheWrite: c.inputCost,
          },
        },
      ],
    });
    await modelRuntime.setRuntimeApiKey('hongbi', c.key);

    const model = modelRuntime.getModel('hongbi', c.model);
    if (!model) throw new Error('无法初始化 Pi 模型配置');

    const systemPrompt = finalizeAgentSystemPrompt(req.system);
    const sanitizedSubmitShape = stripJsonSchemaMeta(req.shape) as Record<string, unknown>;
    const sanitizedToolSchemas = req.tools
      ? (Object.keys(toolInputs) as (keyof typeof toolInputs)[]).map((name) => ({
          name,
          schema: stripJsonSchemaMeta(z.toJSONSchema(toolInputs[name], { io: 'input' })) as Record<string, unknown>,
        }))
      : [];

    const images: ImageContent[] = [];
    const lines: string[] = [];
    let imgIdx = 1;
    let hasCustomLabels = Boolean(req.pageLabelPrefix || req.referenceLabelPrefix);
    for (const p of req.pages) {
      if (p.label) hasCustomLabels = true;
      const label = p.label
        ? p.label
        : req.pageLabelPrefix
          ? `${req.pageLabelPrefix} ${p.page}`
          : `学生原卷第 ${p.page} 页`;
      lines.push(`图 ${imgIdx++}：${label}`);
      images.push({ type: 'image', mimeType: p.mimeType ?? 'image/jpeg', data: p.data });
    }
    for (const p of req.references) {
      if (p.label) hasCustomLabels = true;
      const label = p.label
        ? p.label
        : req.referenceLabelPrefix
          ? `${req.referenceLabelPrefix} ${p.page}`
          : `参考答案第 ${p.page} 页`;
      lines.push(`图 ${imgIdx++}：${label}`);
      images.push({ type: 'image', mimeType: p.mimeType ?? 'image/jpeg', data: p.data });
    }
    const multiPageHint =
      req.pages.length > 1
        ? `\n系统页码说明：本窗包含系统页码 [${req.pages.map((p) => p.page).join(', ')}]，填写 page / figure_page 时必须严格使用页标签中的绝对系统页码数字，严禁混淆“图 1/图 2”序号或抄录纸面印刷页脚。`
        : '';
    const baseIntro = lines.length
      ? hasCustomLabels
        ? `请按顺序查看以下 ${lines.length} 张图像，完成后调用 submit_result 提交结果：\n${lines.join('\n')}${multiPageHint}`
        : `请按顺序查看以下 ${lines.length} 张页面图像，完成后调用 submit_result 提交结果：\n${lines.join('\n')}${multiPageHint}`
      : '请执行任务并通过 submit_result 提交结果。';
    const customUserPrompt = req.userPrompt?.trim();
    const userText = customUserPrompt
      ? lines.length
        ? `${baseIntro}\n\n${customUserPrompt}`
        : `${customUserPrompt}\n\n完成后请调用 submit_result 提交结果。`
      : baseIntro;

    let inputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    let totalCost = 0;
    let sawUsage = false;
    let emittedMeta = false;
    const callsMeta: NonNullable<z.output<typeof aiMeta>['toolCalls']> = [];

    const emitMetaOnce = () => {
      if (emittedMeta || !sawUsage) return;
      emittedMeta = true;
      const cleanModel = safeTruncateCodePoints(c.model, 200).text;
      const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
      const fallbackCostUsd =
        (uncachedInputTokens * c.inputCost +
          cachedInputTokens * c.inputCost * CACHE_READ_COST_MULTIPLIER +
          outputTokens * c.outputCost) /
        1e6;
      req.onMeta?.({
        callId: randomUUID(),
        model: cleanModel,
        durationMs: Date.now() - started,
        inputTokens,
        ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
        outputTokens,
        costUsd: totalCost > 0 ? totalCost : fallbackCostUsd,
        toolCalls: callsMeta,
      });
    };

    const runAttempt = async (budget: number): Promise<
      | { ok: true; data: unknown }
      | { ok: false; retryBudget: number }
    > => {
      currentMaxTokens = budget;
      lastHttpStatus = undefined;
      lastRawUpstreamError = undefined;
      let submitted: { ok: true; data: unknown } | null = null;
      const customTools: ToolDefinition[] = [];
      let turns = 0;
      let cropCallsUsed = 0;
      const defaultMaxTurns = req.tools ? Math.min(20, Math.max(10, req.pages.length * 2 + 6)) : 5;
      const maxTurns = Math.max(1, Math.trunc(req.maxTurns ?? defaultMaxTurns));
      const softToolCutoff = req.tools ? Math.max(1, maxTurns - 2) : maxTurns;
      const maxCropCalls = Math.max(0, Math.trunc(req.maxCropCalls ?? DEFAULT_MAX_CROP_CALLS));

      // 1. 注册结构化提交工具：自动修复单反斜杠 LaTeX 控制字符，校验失败时把紧凑原因返还给模型自纠
      customTools.push({
        name: 'submit_result',
        label: '提交结构化结果',
        description: '完成分析或批改后调用此工具提交最终结构化结果。',
        parameters: Unsafe(sanitizedSubmitShape),
        execute: async (_id, params) => {
          await req.onProgress?.('正在校验并提交结构化结果…');
          try {
            const repaired = repairLatexControlChars(params);
            const data = req.validate ? req.validate(repaired) : repaired;
            submitted = { ok: true, data };
            return {
              content: [{ type: 'text', text: '结果已接收，请立即结束对话。' }],
              details: { accepted: true },
            };
          } catch (err) {
            const msg = formatSubmitValidationFeedback(err);
            return {
              content: [{ type: 'text', text: `提交校验未通过，请修正后重新调用 submit_result：\n${msg}` }],
              details: { accepted: false, error: msg },
            };
          }
        },
      });

      // 2. 按需挂载无状态工具（crop_and_zoom / verify_math / verify_step_chain / run_python_math）
      if (req.tools) {
        const toolCtx = req.tools;
        for (const { name, schema: jsonSchema } of sanitizedToolSchemas) {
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
              if (name === 'crop_and_zoom') {
                if (cropCallsUsed >= maxCropCalls) {
                  await req.onProgress?.('已达局部放大次数上限，引导模型直接汇总提交结果…');
                  return {
                    content: [
                      {
                        type: 'text',
                        text: `已达到本次会话的局部放大次数上限（最多 ${maxCropCalls} 次）。请停止继续调用 crop_and_zoom，直接结合已有的清晰页面与裁切图调用 submit_result 提交结果（确有局部字迹辨认不清处请将 needs_review 设为 true）。`,
                      },
                    ],
                    details: { tool: name, cropBudgetReached: true },
                  };
                }
                cropCallsUsed += 1;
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
                const clippedText = safeTruncateCodePoints(res.text, MAX_TOOL_TEXT_OUTPUT_CHARS);
                const toolText = clippedText.truncated
                  ? `${clippedText.text}\n…（工具输出超过 ${MAX_TOOL_TEXT_OUTPUT_CHARS} 字符已截断）`
                  : clippedText.text;
                return {
                  content: [{ type: 'text', text: toolText }],
                  details: { tool: name },
                };
              } catch (err) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                const cleanMsg = safeTruncateCodePoints(rawMsg, MAX_VALIDATION_FEEDBACK_CHARS).text;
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

      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: false },
        // 所有入模图片均已由前端/服务端按分辨率与体积上限规范化，关闭 Pi 内置 Photon 二次缩放以免在无 WASM 环境静默丢图
        images: { autoResize: false },
        // 禁用 AgentSession 层宽泛自动重试（其正则会重放超时、响应流中断及 HTTP 429/5xx），
        // 严格仅由底层 observedFetch 对可证明未发出的建连前错误做有限安全重试。
        retry: { enabled: false, maxRetries: 0 },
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

      let lastStopReason: AssistantMessage['stopReason'] | undefined;
      let lastErrorMessage: string | undefined;

      const unsubscribe = session.subscribe((event) => {
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          lastStopReason = event.message.stopReason;
          lastErrorMessage = event.message.errorMessage;
          const u = event.message.usage;
          if (u && (u.input > 0 || u.output > 0 || u.cacheRead > 0 || u.cacheWrite > 0 || u.totalTokens > 0)) {
            sawUsage = true;
            cachedInputTokens += u.cacheRead;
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
        await session.prompt(userText, {
          images: images.length ? images : undefined,
          expandPromptTemplates: false,
        });
        req.signal.throwIfAborted();

        if (submitted) return { ok: true, data: (submitted as { ok: true; data: unknown }).data };

        if (lastStopReason === 'error') {
          const diagnosticRaw = lastRawUpstreamError || lastErrorMessage;
          const resolvedStatus = extractHttpStatusCode(
            sanitizeDiagnosticText(diagnosticRaw, c.key),
            lastHttpStatus,
          );
          if (turns <= 1 && !req.signal.aborted) {
            const nextBudget = extractMaxTokensOverflowNextBudget(diagnosticRaw, resolvedStatus, budget);
            if (nextBudget !== null && nextBudget < budget) {
              return { ok: false, retryBudget: nextBudget };
            }
          }
          const clean = sanitizeUpstreamError(diagnosticRaw, c.key, resolvedStatus);
          throw new ProviderRequestError(formatProviderFailureMessage(clean), clean.status, clean.category);
        }
        if (lastStopReason === 'length') {
          throw new ProviderRequestError(
            `模型单轮输出达到 ${budget} Token 上限被截断，未能完成结果提交`,
            undefined,
            'upstream_or_parse',
            { truncated: true },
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
          return { ok: true, data: req.validate ? req.validate(parsed) : parsed };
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
      }
    };

    try {
      const first = await runAttempt(initialMaxTokens);
      if (first.ok) {
        emitMetaOnce();
        return first.data;
      }
      // 收到上游 400 max_tokens / max_completion_tokens 超限错误时自动降档重试一次
      const second = await runAttempt(first.retryBudget);
      if (second.ok) {
        emitMetaOnce();
        return second.data;
      }
      const clean = sanitizeUpstreamError(lastRawUpstreamError, c.key, lastHttpStatus ?? 400);
      throw new ProviderRequestError(formatProviderFailureMessage(clean), clean.status, clean.category);
    } finally {
      emitMetaOnce();
      await safeTransport?.close().catch(() => {});
    }
  };
}

export function deadline(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(600000);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

export async function connectionTest(
  c: ModelConfig,
  streamOverride?: PiStreamFn,
  onMeta?: ModelRequest['onMeta'],
) {
  const schema = z.object({ ok: z.boolean() });
  const res = await modelClient(c, streamOverride)({
    system: '连通性测试：请立即调用 submit_result 提交 {"ok": true}。',
    shape: z.toJSONSchema(schema, { io: 'input' }),
    validate: (raw) => schema.parse(raw),
    pages: [],
    references: [],
    maxThinking: 'low',
    maxTokens: c.thinking && c.thinking !== 'off' ? 4096 : 512,
    onMeta,
    signal: deadline(),
  });
  if (!schema.parse(res).ok) throw new Error('模型连通性测试未返回 ok=true');
}
