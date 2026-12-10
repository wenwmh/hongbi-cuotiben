import {
  DiscoveryUpstreamError,
  PRICING_CATALOG_PRESETS,
  buildBuiltinCatalogEntries,
  discoverUpstreamModels,
  fetchRemotePricingCatalog,
  inferCatalogProviderFromUrl,
  matchModelCatalogEntry,
} from '@hongbi/pi-grader';
import {
  discoverModelsInput,
  discoverModelsResponse,
  modelCatalogSnapshot,
  syncEnginesPricingInput,
  syncEnginesPricingResponse,
  syncModelCatalogInput,
  z,
  type DiscoveredModel,
  type ModelApi,
  type ModelCatalogEntry,
  type ModelCatalogSnapshot,
} from '@hongbi/schema';
import { now } from '@hongbi/worker';
import { HttpError, bad, exists, parseOptionalBody, prefix } from './context.js';
import type { Context } from './context.js';

const CATALOG_STORAGE_KEY = 'catalog/model-pricing.json';
const CATALOG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CATALOG_STORAGE_MAX_BYTES = 25 * 1024 * 1024;

const FALLBACK_MAJOR_PROVIDERS = new Set([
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

const PROVIDER_QUERY_ALIASES: Record<string, readonly string[]> = {
  'alibaba-cn': ['alibaba-cn', 'alibaba', 'qwen', 'dashscope', 'qwen-token-plan-cn', 'qwen-token-plan'],
  zhipuai: ['zhipuai', 'zai', 'zhipu', 'zai-coding-cn'],
  'moonshotai-cn': ['moonshotai-cn', 'moonshotai', 'moonshot', 'kimi-coding'],
  volcengine: ['volcengine', 'bytedance', 'doubao'],
  'siliconflow-cn': ['siliconflow-cn', 'siliconflow'],
  google: ['google', 'google-vertex'],
  openai: ['openai', 'openai-codex'],
};

const catalogSyncSummary = modelCatalogSnapshot.omit({ entries: true });

export interface CatalogRoutesOptions {
  address: (raw: string, admin: boolean) => Promise<void>;
  catalogFetcher?: typeof fetchRemotePricingCatalog;
  modelDiscoverer?: typeof discoverUpstreamModels;
  disableBackgroundSync?: boolean;
}

function compactCatalogEntry(entry: ModelCatalogEntry): ModelCatalogEntry {
  return {
    id: entry.id,
    name: entry.name && entry.name !== entry.id ? entry.name : '',
    provider: entry.provider,
    inputCost: entry.inputCost,
    outputCost: entry.outputCost,
    ...(entry.cacheReadCost !== undefined ? { cacheReadCost: entry.cacheReadCost } : {}),
    ...(entry.supportsVision !== undefined ? { supportsVision: entry.supportsVision } : {}),
    ...(entry.supportsReasoning !== undefined ? { supportsReasoning: entry.supportsReasoning } : {}),
    ...(entry.isEmbedding ? { isEmbedding: true } : {}),
    ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
    source: entry.source,
  };
}

function providerFilterMatches(entryProvider: string, requestedProvider: string): boolean {
  const actual = entryProvider.trim().toLowerCase();
  const target = requestedProvider.trim().toLowerCase();
  if (!target) return true;
  if (actual === target) return true;
  const aliases = PROVIDER_QUERY_ALIASES[target];
  return Boolean(aliases && aliases.includes(actual));
}

function inferFallbackProvider(api: ModelApi, baseUrl: string): string | undefined {
  const fromUrl = inferCatalogProviderFromUrl(baseUrl);
  if (fromUrl) return fromUrl;
  if (api === 'anthropic-messages') return 'anthropic';
  if (api === 'google-generative-ai') return 'google';
  if (api === 'openai-responses') return 'openai';
  return undefined;
}

function buildCatalogFallbackModels(
  snapshot: ModelCatalogSnapshot,
  api: ModelApi,
  baseUrl: string,
): DiscoveredModel[] {
  const inferred = inferFallbackProvider(api, baseUrl);
  const filtered = inferred
    ? snapshot.entries.filter((e) => providerFilterMatches(e.provider, inferred))
    : [];
  const pool =
    filtered.length > 0
      ? filtered
      : snapshot.entries.filter((e) => FALLBACK_MAJOR_PROVIDERS.has(e.provider));
  const sourcePool = pool.length > 0 ? pool : snapshot.entries;

  const deduped = new Map<string, ModelCatalogEntry>();
  for (const entry of sourcePool) {
    const key = entry.id.toLowerCase();
    const prev = deduped.get(key);
    if (!prev || (prev.inputCost === 0 && prev.outputCost === 0 && (entry.inputCost > 0 || entry.outputCost > 0))) {
      deduped.set(key, entry);
    }
  }

  return [...deduped.values()]
    .sort((a, b) => {
      const aEmbed = a.isEmbedding ? 1 : 0;
      const bEmbed = b.isEmbedding ? 1 : 0;
      if (aEmbed !== bEmbed) return aEmbed - bEmbed;
      const aVision = a.supportsVision ? 0 : 1;
      const bVision = b.supportsVision ? 0 : 1;
      if (aVision !== bVision) return aVision - bVision;
      const aPriced = a.inputCost > 0 || a.outputCost > 0 ? 0 : 1;
      const bPriced = b.inputCost > 0 || b.outputCost > 0 ? 0 : 1;
      if (aPriced !== bPriced) return aPriced - bPriced;
      return a.id.localeCompare(b.id);
    })
    .slice(0, 80)
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      ...(entry.provider ? { ownedBy: entry.provider } : {}),
      isEmbedding: Boolean(entry.isEmbedding),
      ...(entry.supportsVision !== undefined ? { supportsVision: entry.supportsVision } : {}),
      ...(entry.supportsReasoning !== undefined ? { supportsReasoning: entry.supportsReasoning } : {}),
      inputCost: entry.inputCost,
      outputCost: entry.outputCost,
      ...(entry.cacheReadCost !== undefined ? { cacheReadCost: entry.cacheReadCost } : {}),
      priceSource: entry.source || snapshot.source,
      priceMatched: true,
    }));
}

export function catalogRoutes(ctx: Context, opts: CatalogRoutesOptions) {
  const { app, teacher, admin, own, limitAi, box, workflow } = ctx;
  const { db, storage } = workflow.deps;
  const fetcher = opts.catalogFetcher ?? fetchRemotePricingCatalog;
  const discoverer = opts.modelDiscoverer ?? discoverUpstreamModels;
  const isTestEnv =
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.VITEST) ||
    Boolean(opts.disableBackgroundSync) ||
    Boolean(opts.catalogFetcher);

  let memCache: { snapshot: ModelCatalogSnapshot; loadedAt: number } | null = null;
  let backgroundSyncInFlight: Promise<void> | null = null;

  async function persistSnapshot(snapshot: ModelCatalogSnapshot): Promise<void> {
    const payload = Buffer.from(JSON.stringify(snapshot), 'utf8');
    await storage.put(CATALOG_STORAGE_KEY, payload);
    memCache = { snapshot, loadedAt: Date.now() };
  }

  function triggerBackgroundSyncOnce() {
    if (isTestEnv || backgroundSyncInFlight) return;
    backgroundSyncInFlight = (async () => {
      try {
        const fetched = await fetcher({
          source: 'models_dev',
          allowLocalhost: false,
        });
        const entries = fetched.entries.map(compactCatalogEntry);
        const snapshot: ModelCatalogSnapshot = {
          source: fetched.source,
          sourceUrl: fetched.sourceUrl,
          updatedAt: now(),
          modelCount: entries.length,
          fallbackUsed: false,
          entries,
        };
        await persistSnapshot(snapshot);
      } catch {
        // 后台预热静默失败，仍保留内置离线目录可用
      } finally {
        backgroundSyncInFlight = null;
      }
    })();
  }

  async function loadCatalogSnapshot(): Promise<ModelCatalogSnapshot> {
    if (memCache && Date.now() - memCache.loadedAt < CATALOG_CACHE_TTL_MS) {
      return memCache.snapshot;
    }

    try {
      const rawBuf = await storage.get(CATALOG_STORAGE_KEY, CATALOG_STORAGE_MAX_BYTES);
      const parsedJson = JSON.parse(rawBuf.toString('utf8')) as unknown;
      const parsed = modelCatalogSnapshot.safeParse(parsedJson);
      if (parsed.success && parsed.data.entries.length > 0) {
        memCache = { snapshot: parsed.data, loadedAt: Date.now() };
        return parsed.data;
      }
    } catch {
      // 尚未落盘或读取失败时自动回退至内置离线目录
    }

    const builtinEntries = buildBuiltinCatalogEntries().map(compactCatalogEntry);
    const fallbackSnapshot: ModelCatalogSnapshot = {
      source: 'models_dev',
      sourceUrl: PRICING_CATALOG_PRESETS.models_dev,
      updatedAt: now(),
      modelCount: builtinEntries.length,
      fallbackUsed: true,
      entries: builtinEntries,
    };
    memCache = { snapshot: fallbackSnapshot, loadedAt: Date.now() };
    triggerBackgroundSyncOnce();
    return fallbackSnapshot;
  }

  // 1. 获取已缓存的模型定价目录（支持 ?q= / ?provider= 过滤）
  app.get(
    prefix + '/model-catalog',
    {
      schema: {
        querystring: z.object({
          q: z.string().trim().max(120).optional(),
          provider: z.string().trim().max(80).optional(),
        }),
        response: { 200: modelCatalogSnapshot },
      },
    },
    async (req) => {
      await teacher(req);
      const snapshot = await loadCatalogSnapshot();
      const q = req.query.q?.toLowerCase() ?? '';
      const providerFilter = req.query.provider?.toLowerCase() ?? '';
      if (!q && !providerFilter) {
        return snapshot;
      }
      const filteredEntries = snapshot.entries.filter((entry) => {
        if (providerFilter && !providerFilterMatches(entry.provider, providerFilter)) {
          return false;
        }
        if (!q) return true;
        return (
          entry.id.toLowerCase().includes(q) ||
          entry.name.toLowerCase().includes(q) ||
          entry.provider.toLowerCase().includes(q)
        );
      });
      return {
        ...snapshot,
        entries: filteredEntries,
      };
    },
  );

  // 2. 管理员主动同步远程定价目录 JSON
  app.post(
    prefix + '/admin/model-catalog/sync',
    {
      schema: {
        response: { 200: catalogSyncSummary },
      },
    },
    async (req) => {
      await admin(req);
      const body = parseOptionalBody(req, syncModelCatalogInput);
      if (body.source === 'custom') {
        if (!body.customUrl) {
          bad('选择自定义 JSON 数据源时，请填写目标地址');
        }
        await opts.address(body.customUrl!, true);
      }

      let fetched: Awaited<ReturnType<typeof fetchRemotePricingCatalog>>;
      try {
        fetched = await fetcher({
          source: body.source,
          customUrl: body.customUrl,
          allowLocalhost: body.source === 'custom',
        });
      } catch (err) {
        if (err instanceof HttpError) throw err;
        const msg = err instanceof Error ? err.message : '同步模型定价目录失败';
        throw new HttpError(502, msg);
      }

      const entries = fetched.entries.map(compactCatalogEntry);
      const snapshot: ModelCatalogSnapshot = {
        source: fetched.source,
        sourceUrl: fetched.sourceUrl,
        updatedAt: now(),
        modelCount: entries.length,
        fallbackUsed: false,
        entries,
      };
      await persistSnapshot(snapshot);
      return {
        source: snapshot.source,
        sourceUrl: snapshot.sourceUrl,
        updatedAt: snapshot.updatedAt,
        modelCount: snapshot.modelCount,
        fallbackUsed: snapshot.fallbackUsed,
      };
    },
  );

  // 3. 管理员按最新定价目录批量刷新已接入引擎的输入/输出单价
  app.post(
    prefix + '/admin/engines/sync-pricing',
    {
      schema: {
        response: { 200: syncEnginesPricingResponse },
      },
    },
    async (req) => {
      await admin(req);
      const body = parseOptionalBody(req, syncEnginesPricingInput);
      const snapshot = await loadCatalogSnapshot();

      const result = await db.transaction(async (r) => {
        const providers = await r.list('providers');
        let checked = 0;
        let updated = 0;
        const unmatched: string[] = [];

        for (const p of providers) {
          if (body.onlyZeroCost && (p.inputCost > 0 || p.outputCost > 0)) {
            continue;
          }
          checked += 1;
          const preferred = inferCatalogProviderFromUrl(p.baseUrl);
          const matched = matchModelCatalogEntry(p.model, snapshot.entries, preferred);
          if (!matched || (matched.inputCost === 0 && matched.outputCost === 0)) {
            unmatched.push(`${p.name} (${p.model})`);
            continue;
          }
          const live = await r.lock('providers', p.id);
          if (!live) continue;
          if (body.onlyZeroCost && (live.inputCost > 0 || live.outputCost > 0)) {
            continue;
          }
          if (live.inputCost !== matched.inputCost || live.outputCost !== matched.outputCost) {
            await r.put('providers', {
              ...live,
              inputCost: matched.inputCost,
              outputCost: matched.outputCost,
            });
            updated += 1;
          }
        }
        return { checked, updated, unmatched };
      });

      return syncEnginesPricingResponse.parse(result);
    },
  );

  // 4. 上游实时拉取模型列表并自动补齐定价目录元信息
  app.post(
    prefix + '/providers/discover-models',
    {
      schema: {
        body: discoverModelsInput,
        response: { 200: discoverModelsResponse },
      },
    },
    async (req) => {
      const a = await teacher(req);
      const { api, baseUrl, apiKey, providerId } = req.body;
      await opts.address(baseUrl, a.role === 'admin');

      let resolvedApiKey = apiKey?.trim() ?? '';
      if (!resolvedApiKey && providerId) {
        const stored = exists(await db.get('providers', providerId));
        own(a, stored.ownerId);
        const requestedOrigin = new URL(baseUrl).origin;
        const storedOrigin = new URL(stored.baseUrl).origin;
        if (requestedOrigin !== storedOrigin) {
          bad('服务地址与已保存引擎不一致，为保护密钥安全请重新填写访问密钥');
        }
        resolvedApiKey = box.open(stored.encryptedKey, stored.id);
      }

      limitAi(a.id);
      const snapshot = await loadCatalogSnapshot();

      try {
        const models = await discoverer({
          api,
          baseUrl,
          apiKey: resolvedApiKey,
          allowLocalhost: a.role === 'admin',
          catalogEntries: snapshot.entries,
          preferredProvider: inferCatalogProviderFromUrl(baseUrl),
        });
        if (models.length === 0) {
          return {
            models: buildCatalogFallbackModels(snapshot, api, baseUrl),
            source: 'catalog_fallback' as const,
            warning:
              '上游服务返回空模型列表，已为您切换至定价目录推荐模型，也可直接手动输入模型标识。',
          };
        }
        return {
          models,
          source: 'upstream' as const,
        };
      } catch (err) {
        if (err instanceof DiscoveryUpstreamError) {
          if (err.code === 'auth') {
            bad('访问密钥无效或已过期，请核对后重试');
          }
          if (err.code === 'unsupported') {
            return {
              models: buildCatalogFallbackModels(snapshot, api, baseUrl),
              source: 'catalog_fallback' as const,
              warning:
                '当前服务未开放模型列表查询，已切换为定价目录推荐模型，您也可以直接手动输入模型标识。',
            };
          }
          throw new HttpError(502, err.message);
        }
        throw new HttpError(502, '无法连接至目标服务地址，请检查网络与地址配置');
      }
    },
  );
}
