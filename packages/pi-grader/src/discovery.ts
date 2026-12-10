import { createSafeFetch } from '@hongbi/grading-core';
import {
  sanitizeDiagnosticText,
  type DiscoveredModel,
  type ModelApi,
  type ModelCatalogEntry,
} from '@hongbi/schema';
import {
  inferCatalogProviderFromUrl,
  isLikelyEmbeddingModel,
  matchModelCatalogEntry,
} from './catalog.js';
import { normalizeProviderBaseUrl, stripProviderEndpointSuffix } from './client.js';

const DEFAULT_DISCOVERY_TIMEOUT_MS = 12_000;
const MAX_DISCOVERY_BYTES = 10 * 1024 * 1024;

export type DiscoveryErrorCode = 'auth' | 'unsupported' | 'network';

export class DiscoveryUpstreamError extends Error {
  constructor(
    message: string,
    readonly code: DiscoveryErrorCode,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'DiscoveryUpstreamError';
  }
}

export interface DiscoverUpstreamModelsOptions {
  api: ModelApi;
  baseUrl: string;
  apiKey?: string;
  allowLocalhost?: boolean;
  catalogEntries: readonly ModelCatalogEntry[];
  preferredProvider?: string;
  timeoutMs?: number;
  fetchOverride?: typeof fetch;
}

interface RawDiscoveredItem {
  id: string;
  name?: string;
  ownedBy?: string;
  isEmbeddingHint?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasVersionSegment(baseUrl: string): boolean {
  try {
    const pathname = new URL(baseUrl).pathname.replace(/\/+$/, '');
    return /\/(?:v\d+(?:alpha|beta)?|api\/v\d+|api\/paas\/v\d+)$/i.test(pathname);
  } catch {
    return false;
  }
}

function buildDiscoveryTargets(api: ModelApi, baseUrl: string): string[] {
  if (api === 'anthropic-messages') {
    const normalized = normalizeProviderBaseUrl(api, baseUrl);
    return [`${normalized}/v1/models`];
  }
  if (api === 'google-generative-ai') {
    const normalized = normalizeProviderBaseUrl(api, baseUrl);
    return [`${normalized}/models`];
  }
  // openai-completions / openai-responses：先剥离误贴端点后缀，无版本段时优先 /v1/models 再回退 /models
  const base = stripProviderEndpointSuffix(baseUrl);
  if (hasVersionSegment(base)) {
    return [`${base}/models`];
  }
  return [`${base}/v1/models`, `${base}/models`];
}

function buildDiscoveryHeaders(api: ModelApi, apiKey?: string): Record<string, string> {
  const trimmedKey = apiKey?.trim() ?? '';
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (api === 'anthropic-messages') {
    headers['anthropic-version'] = '2023-06-01';
    if (trimmedKey) headers['x-api-key'] = trimmedKey;
    return headers;
  }
  if (api === 'google-generative-ai') {
    if (trimmedKey) headers['x-goog-api-key'] = trimmedKey;
    return headers;
  }
  if (trimmedKey) {
    headers['Authorization'] = `Bearer ${trimmedKey}`;
  }
  return headers;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const cl = res.headers.get('content-length');
  if (cl && Number.isFinite(Number(cl)) && Number(cl) > maxBytes) {
    throw new DiscoveryUpstreamError('上游模型列表响应体积超出限制', 'unsupported', res.status);
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new DiscoveryUpstreamError('上游模型列表响应体积超出限制', 'unsupported', res.status);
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
        throw new DiscoveryUpstreamError('上游模型列表响应体积超出限制', 'unsupported', res.status);
      }
      chunks.push(buf);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function parseRawModelsPayload(api: ModelApi, payload: unknown): RawDiscoveredItem[] {
  const items: RawDiscoveredItem[] = [];

  if (api === 'google-generative-ai') {
    const list = isPlainRecord(payload) && Array.isArray(payload.models) ? payload.models : [];
    for (const raw of list) {
      if (!isPlainRecord(raw)) continue;
      const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
      const id = rawName.replace(/^models\//i, '').trim();
      if (!id) continue;
      const methods = Array.isArray(raw.supportedGenerationMethods)
        ? raw.supportedGenerationMethods.filter((m): m is string => typeof m === 'string')
        : [];
      const supportsGen = methods.includes('generateContent');
      const supportsEmbed = methods.includes('embedContent') || methods.includes('batchEmbedContents');
      if (methods.length > 0 && !supportsGen && !supportsEmbed) {
        continue;
      }
      items.push({
        id,
        name: typeof raw.displayName === 'string' ? raw.displayName.trim() : '',
        ownedBy: 'google',
        isEmbeddingHint: supportsEmbed && !supportsGen,
      });
    }
    return items;
  }

  const rawList = Array.isArray(payload)
    ? payload
    : isPlainRecord(payload) && Array.isArray(payload.data)
      ? payload.data
      : isPlainRecord(payload) && Array.isArray(payload.models)
        ? payload.models
        : [];

  for (const raw of rawList) {
    if (typeof raw === 'string') {
      const id = raw.trim();
      if (id) items.push({ id });
      continue;
    }
    if (!isPlainRecord(raw)) continue;
    const id =
      typeof raw.id === 'string'
        ? raw.id.trim()
        : typeof raw.model === 'string'
          ? raw.model.trim()
          : typeof raw.name === 'string'
            ? raw.name.trim()
            : '';
    if (!id) continue;
    const name =
      typeof raw.display_name === 'string'
        ? raw.display_name.trim()
        : typeof raw.name === 'string' && raw.name.trim() !== id
          ? raw.name.trim()
          : '';
    const ownedBy =
      typeof raw.owned_by === 'string'
        ? raw.owned_by.trim()
        : typeof raw.provider === 'string'
          ? raw.provider.trim()
          : undefined;
    items.push({ id, name, ownedBy });
  }
  return items;
}

function modelSortRank(model: DiscoveredModel): number {
  if (model.isEmbedding) return 100;
  let rank = 50;
  if (model.supportsVision) rank -= 20;
  if (model.priceMatched) rank -= 10;
  if (model.supportsReasoning) rank -= 5;
  return rank;
}

/**
 * 按协议实时拉取上游可用模型列表，并基于定价目录自动补齐单价、视觉与推理能力元信息。
 * 全程走 createSafeFetch SSRF 防护，且严禁在任何异常或日志中泄露 apiKey。
 */
export async function discoverUpstreamModels(
  opts: DiscoverUpstreamModelsOptions,
): Promise<DiscoveredModel[]> {
  const timeoutMs = Math.max(1000, Math.min(30_000, opts.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS));
  const targets = buildDiscoveryTargets(opts.api, opts.baseUrl);
  const headers = buildDiscoveryHeaders(opts.api, opts.apiKey);

  const safeTransport = opts.fetchOverride
    ? undefined
    : await createSafeFetch(opts.baseUrl, Boolean(opts.allowLocalhost));
  const doFetch = opts.fetchOverride ?? safeTransport!.fetch;

  try {
    let lastStatus: number | undefined;
    let payload: unknown = null;
    let succeeded = false;

    for (let i = 0; i < targets.length; i++) {
      const targetUrl = targets[i];
      const res = await doFetch(targetUrl, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = res.status;

      if (res.status === 401) {
        throw new DiscoveryUpstreamError(
          '访问密钥无效或已过期，请核对后重试（HTTP 401）',
          'auth',
          401,
        );
      }

      const hasMoreCandidates = i < targets.length - 1;
      if ((res.status === 404 || res.status === 405) && hasMoreCandidates) {
        await res.body?.cancel().catch(() => {});
        continue;
      }

      if (res.status === 403 || res.status === 404 || res.status === 405 || res.status === 501) {
        throw new DiscoveryUpstreamError(
          `当前服务未开放模型列表查询（HTTP ${res.status}）`,
          'unsupported',
          res.status,
        );
      }

      if (!res.ok) {
        throw new DiscoveryUpstreamError(
          `上游模型列表查询返回异常（HTTP ${res.status}）`,
          res.status >= 500 ? 'network' : 'unsupported',
          res.status,
        );
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.includes('text/html') && hasMoreCandidates) {
        await res.body?.cancel().catch(() => {});
        continue;
      }

      const text = await readBoundedText(res, MAX_DISCOVERY_BYTES);
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object') {
          if (hasMoreCandidates) continue;
          throw new DiscoveryUpstreamError('上游返回的模型列表不是合法 JSON 格式', 'unsupported', res.status);
        }
        payload = parsed;
      } catch (parseErr) {
        if (parseErr instanceof DiscoveryUpstreamError) throw parseErr;
        if (hasMoreCandidates) continue;
        throw new DiscoveryUpstreamError('上游返回的模型列表不是合法 JSON 格式', 'unsupported', res.status);
      }
      succeeded = true;
      break;
    }

    if (!succeeded) {
      throw new DiscoveryUpstreamError(
        `当前服务未开放模型列表查询${lastStatus ? `（HTTP ${lastStatus}）` : ''}`,
        'unsupported',
        lastStatus,
      );
    }

    const rawItems = parseRawModelsPayload(opts.api, payload);
    const inferredProvider = opts.preferredProvider ?? inferCatalogProviderFromUrl(opts.baseUrl);
    const seen = new Set<string>();
    const enriched: DiscoveredModel[] = [];

    for (const item of rawItems) {
      const dedupeKey = item.id.toLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const matched = matchModelCatalogEntry(item.id, opts.catalogEntries, inferredProvider);
      const isEmbedding = Boolean(
        item.isEmbeddingHint || matched?.isEmbedding || isLikelyEmbeddingModel(item.id),
      );
      const priceMatched = matched !== null;

      enriched.push({
        id: item.id,
        name: item.name || matched?.name || '',
        ...(item.ownedBy ? { ownedBy: item.ownedBy } : {}),
        isEmbedding,
        ...(matched?.supportsVision !== undefined ? { supportsVision: matched.supportsVision } : {}),
        ...(matched?.supportsReasoning !== undefined
          ? { supportsReasoning: matched.supportsReasoning }
          : {}),
        ...(matched !== null ? { inputCost: matched.inputCost, outputCost: matched.outputCost } : {}),
        ...(matched?.cacheReadCost !== undefined ? { cacheReadCost: matched.cacheReadCost } : {}),
        ...(matched?.source ? { priceSource: matched.source } : {}),
        priceMatched,
      });
    }

    enriched.sort((a, b) => {
      const rankDiff = modelSortRank(a) - modelSortRank(b);
      if (rankDiff !== 0) return rankDiff;
      return a.id.localeCompare(b.id);
    });

    return enriched;
  } catch (err) {
    if (err instanceof DiscoveryUpstreamError) {
      throw err;
    }
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new DiscoveryUpstreamError('获取上游模型列表超时，请稍后重试', 'network');
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanMsg = sanitizeDiagnosticText(rawMsg, opts.apiKey);
    throw new DiscoveryUpstreamError(
      cleanMsg || '无法连接至目标服务地址，请检查网络与地址配置',
      'network',
    );
  } finally {
    await safeTransport?.close().catch(() => {});
  }
}
