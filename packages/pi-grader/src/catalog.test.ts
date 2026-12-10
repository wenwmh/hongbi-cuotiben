import { describe, expect, it, vi } from 'vitest';
import type { ModelCatalogEntry } from '@hongbi/schema';
import {
  buildBuiltinCatalogEntries,
  fetchRemotePricingCatalog,
  isLikelyEmbeddingModel,
  matchModelCatalogEntry,
  parsePricingCatalogJson,
} from './catalog.js';
import { DiscoveryUpstreamError, discoverUpstreamModels } from './discovery.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('parsePricingCatalogJson 多源定价格式解析', () => {
  it('解析 models.dev 格式并提取单价、视觉、推理与上下文窗口', () => {
    const raw = {
      openai: {
        id: 'openai',
        name: 'OpenAI',
        models: {
          'gpt-5.4': {
            id: 'gpt-5.4',
            name: 'GPT-5.4',
            cost: { input: 2.5, output: 15, cache_read: 0.25 },
            modalities: { input: ['text', 'image'], output: ['text'] },
            reasoning: true,
            limit: { context: 400000 },
          },
        },
      },
      deepseek: {
        id: 'deepseek',
        name: 'DeepSeek',
        models: {
          'deepseek-chat': {
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            cost: { input: 0.27, output: 1.1 },
            modalities: { input: ['text'], output: ['text'] },
            reasoning: false,
            limit: { context: 128000 },
          },
        },
      },
    };

    const entries = parsePricingCatalogJson(raw, 'models.dev');
    expect(entries).toHaveLength(2);
    const gpt = entries.find((e) => e.id === 'gpt-5.4')!;
    expect(gpt.provider).toBe('openai');
    expect(gpt.inputCost).toBe(2.5);
    expect(gpt.outputCost).toBe(15);
    expect(gpt.cacheReadCost).toBe(0.25);
    expect(gpt.supportsVision).toBe(true);
    expect(gpt.supportsReasoning).toBe(true);
    expect(gpt.contextWindow).toBe(400000);
    expect(gpt.source).toBe('models.dev');
  });

  it('解析 OpenRouter /api/v1/models 格式并将 $/token 换算为 $/1M Token 且过滤负值与 NaN', () => {
    const raw = {
      data: [
        {
          id: 'anthropic/claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          pricing: {
            prompt: '0.000003',
            completion: '0.000015',
            input_cache_read: '0.0000003',
          },
          architecture: { input_modalities: ['text', 'image'] },
          supported_parameters: ['reasoning', 'tools'],
          context_length: 200000,
        },
        {
          id: 'openrouter/auto',
          name: 'Auto Router',
          pricing: { prompt: '-1', completion: '-1' },
        },
        {
          id: 'broken/nan-model',
          name: 'Broken',
          pricing: { prompt: 'not-a-number', completion: '0.000002' },
        },
      ],
    };

    const entries = parsePricingCatalogJson(raw, 'openrouter');
    expect(entries.find((e) => e.id === 'openrouter/auto')).toBeUndefined();
    const claude = entries.find((e) => e.id === 'anthropic/claude-sonnet-4-6')!;
    expect(claude.provider).toBe('anthropic');
    expect(claude.inputCost).toBe(3);
    expect(claude.outputCost).toBe(15);
    expect(claude.cacheReadCost).toBe(0.3);
    expect(claude.supportsVision).toBe(true);
    expect(claude.supportsReasoning).toBe(true);
    expect(claude.contextWindow).toBe(200000);

    const nanEntry = entries.find((e) => e.id === 'broken/nan-model')!;
    expect(nanEntry.inputCost).toBe(0);
    expect(nanEntry.outputCost).toBe(2);
  });

  it('解析 LiteLLM model_prices_and_context_window.json 并忽略 sample_spec', () => {
    const raw = {
      sample_spec: {
        input_cost_per_token: 0.00001,
        output_cost_per_token: 0.00002,
      },
      'gemini/gemini-2.5-pro': {
        litellm_provider: 'gemini',
        input_cost_per_token: 0.00000125,
        output_cost_per_token: 0.00001,
        cache_read_input_token_cost: 0.00000031,
        supports_vision: true,
        supports_reasoning: true,
        mode: 'chat',
        max_input_tokens: 1048576,
      },
      'text-embedding-3-small': {
        litellm_provider: 'openai',
        input_cost_per_token: 0.00000002,
        output_cost_per_token: 0,
        mode: 'embedding',
      },
    };

    const entries = parsePricingCatalogJson(raw, 'litellm');
    expect(entries).toHaveLength(2);
    const gemini = entries.find((e) => e.id === 'gemini/gemini-2.5-pro')!;
    expect(gemini.inputCost).toBe(1.25);
    expect(gemini.outputCost).toBe(10);
    expect(gemini.cacheReadCost).toBe(0.31);
    expect(gemini.supportsVision).toBe(true);
    expect(gemini.supportsReasoning).toBe(true);
    expect(gemini.contextWindow).toBe(1048576);

    const embed = entries.find((e) => e.id === 'text-embedding-3-small')!;
    expect(embed.isEmbedding).toBe(true);
    expect(embed.inputCost).toBe(0.02);
  });

  it('解析 New API / One API /api/pricing 格式与简化自定义 JSON', () => {
    const newApiRaw = {
      data: [
        { model_name: 'gpt-5', quota_type: 0, model_ratio: 0.625, completion_ratio: 8 },
        { model_name: 'deepseek-chat', quota_type: 0, model_ratio: 0.14, completion_ratio: 4 },
      ],
    };
    const newApiEntries = parsePricingCatalogJson(newApiRaw, 'custom');
    expect(newApiEntries).toHaveLength(2);
    expect(newApiEntries[0].inputCost).toBe(1.25);
    expect(newApiEntries[0].outputCost).toBe(10);
    expect(newApiEntries[1].inputCost).toBe(0.28);
    expect(newApiEntries[1].outputCost).toBe(1.12);

    const simpleMapRaw = {
      'my-custom-vl': { input: 0.5, output: 1.5, supportsVision: true },
    };
    const simpleEntries = parsePricingCatalogJson(simpleMapRaw, 'custom');
    expect(simpleEntries).toHaveLength(1);
    expect(simpleEntries[0].inputCost).toBe(0.5);
    expect(simpleEntries[0].outputCost).toBe(1.5);
    expect(simpleEntries[0].supportsVision).toBe(true);
  });
});

describe('离线内置目录、模糊匹配与向量模型识别', () => {
  it('buildBuiltinCatalogEntries 提供离线 pi-ai 内置模型目录', () => {
    const entries = buildBuiltinCatalogEntries();
    expect(entries.length).toBeGreaterThan(100);
    expect(entries.some((e) => e.provider === 'openai' && e.inputCost > 0)).toBe(true);
    expect(entries.some((e) => e.provider === 'anthropic' && e.supportsVision)).toBe(true);
  });

  it('matchModelCatalogEntry 支持精确、厂商前缀、中转分组、日期/路由后缀与优先厂商匹配', () => {
    const catalog: ModelCatalogEntry[] = [
      {
        id: 'gpt-5',
        name: 'GPT-5',
        provider: 'openrouter',
        inputCost: 1.5,
        outputCost: 12,
        supportsVision: true,
        source: 'openrouter',
      },
      {
        id: 'gpt-5',
        name: 'GPT-5',
        provider: 'openai',
        inputCost: 1.25,
        outputCost: 10,
        supportsVision: true,
        source: 'models.dev',
      },
      {
        id: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        provider: 'anthropic',
        inputCost: 3,
        outputCost: 15,
        supportsVision: true,
        supportsReasoning: true,
        source: 'models.dev',
      },
      {
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        provider: 'deepseek',
        inputCost: 0.27,
        outputCost: 1.1,
        source: 'models.dev',
      },
    ];

    expect(matchModelCatalogEntry('GPT-5', catalog, 'openai')?.inputCost).toBe(1.25);
    expect(matchModelCatalogEntry('openai/gpt-5', catalog)?.inputCost).toBe(1.25);
    expect(matchModelCatalogEntry('[企业] anthropic/claude-sonnet-4-6-20260219', catalog)?.id).toBe(
      'claude-sonnet-4-6',
    );
    expect(matchModelCatalogEntry('claude-sonnet-4.6:thinking', catalog)?.id).toBe('claude-sonnet-4-6');
    expect(matchModelCatalogEntry('deepseek/deepseek-chat:free', catalog)?.outputCost).toBe(1.1);
    expect(matchModelCatalogEntry('Pro/deepseek-ai/deepseek-chat', catalog)?.outputCost).toBe(1.1);
    expect(matchModelCatalogEntry('accounts/fireworks/models/deepseek-chat', catalog)?.outputCost).toBe(1.1);

    const extraCatalog: ModelCatalogEntry[] = [
      ...catalog,
      { id: 'glm-4.5v', name: 'GLM 4.5V', provider: 'zhipuai', inputCost: 0.6, outputCost: 1.8, supportsVision: true, source: 'models.dev' },
      { id: 'glm-4-9b-chat', name: 'GLM 4 9B', provider: 'zhipuai', inputCost: 0.1, outputCost: 0.2, source: 'models.dev' },
      { id: 'internvl2_5-78b', name: 'InternVL2.5 78B', provider: 'opengvlab', inputCost: 0.5, outputCost: 1.0, supportsVision: true, source: 'models.dev' },
    ];
    expect(matchModelCatalogEntry('Pro/zai-org/GLM-4.5V', extraCatalog)?.id).toBe('glm-4.5v');
    expect(matchModelCatalogEntry('Free/THUDM/GLM-4-9B-Chat', extraCatalog)?.id).toBe('glm-4-9b-chat');
    expect(matchModelCatalogEntry('OpenGVLab/InternVL2_5-78B', extraCatalog)?.id).toBe('internvl2_5-78b');
  });

  it('isLikelyEmbeddingModel 精准区分向量模型与对话/视觉模型', () => {
    for (const id of [
      'text-embedding-3-small',
      'text-embedding-v3',
      'BAAI/bge-m3',
      'gte-large-zh',
      'e5-mistral-7b-instruct',
      'jina-embeddings-v3',
      'voyage-3-large',
      'm3e-base',
      'nomic-embed-text',
      'snowflake-arctic-embed2',
    ]) {
      expect(isLikelyEmbeddingModel(id), id).toBe(true);
    }

    for (const id of ['gpt-5', 'claude-sonnet-4-6', 'gemini-2.5-pro', 'deepseek-chat', 'qwen-vl-max']) {
      expect(isLikelyEmbeddingModel(id), id).toBe(false);
    }
  });
});

describe('discoverUpstreamModels 多协议拉取与 SSRF/密钥脱敏防护', () => {
  const catalog: ModelCatalogEntry[] = [
    {
      id: 'gpt-5',
      name: 'GPT-5',
      provider: 'openai',
      inputCost: 1.25,
      outputCost: 10,
      supportsVision: true,
      supportsReasoning: true,
      source: 'models.dev',
    },
    {
      id: 'claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6',
      provider: 'anthropic',
      inputCost: 3,
      outputCost: 15,
      supportsVision: true,
      supportsReasoning: true,
      source: 'models.dev',
    },
    {
      id: 'gemini-2.5-pro',
      name: 'Gemini 2.5 Pro',
      provider: 'google',
      inputCost: 1.25,
      outputCost: 10,
      supportsVision: true,
      supportsReasoning: true,
      source: 'models.dev',
    },
  ];

  it('OpenAI 协议：优先尝试 /v1/models，遇 404/405/SPA HTML 200 回退 /models，并剥离误贴端点后缀与补齐定价', async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get('authorization') });
      if (url.includes('/v1/models')) {
        return new Response('<!doctype html><html><body>One API SPA</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return jsonResponse({
        data: [
          { id: 'BAAI/bge-m3', owned_by: 'baai' },
          { id: 'gpt-5', owned_by: 'openai' },
          { id: 'gpt-5', owned_by: 'openai' },
        ],
      });
    }) as unknown as typeof fetch;

    const models = await discoverUpstreamModels({
      api: 'openai-completions',
      baseUrl: 'https://relay.example.com/chat/completions',
      apiKey: 'sk-secret-openai-999',
      catalogEntries: catalog,
      fetchOverride: fetchMock,
    });

    expect(calls.map((c) => c.url)).toEqual([
      'https://relay.example.com/v1/models',
      'https://relay.example.com/models',
    ]);
    expect(calls[0].auth).toBe('Bearer sk-secret-openai-999');
    expect(models).toHaveLength(2);
    expect(models[0].id).toBe('gpt-5');
    expect(models[0].priceMatched).toBe(true);
    expect(models[0].inputCost).toBe(1.25);
    expect(models[0].supportsVision).toBe(true);
    expect(models[1].id).toBe('BAAI/bge-m3');
    expect(models[1].isEmbedding).toBe(true);

    // 405 时同样继续回退到下一候选，不提前退出
    const calls405: string[] = [];
    const fetch405: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      calls405.push(url);
      if (url.includes('/v1/models')) return new Response('Method Not Allowed', { status: 405 });
      return jsonResponse({ data: [{ id: 'gpt-5' }] });
    }) as unknown as typeof fetch;
    const models405 = await discoverUpstreamModels({
      api: 'openai-completions',
      baseUrl: 'https://relay405.example.com',
      apiKey: 'sk-test',
      catalogEntries: catalog,
      fetchOverride: fetch405,
    });
    expect(calls405).toEqual([
      'https://relay405.example.com/v1/models',
      'https://relay405.example.com/models',
    ]);
    expect(models405.map((m) => m.id)).toEqual(['gpt-5']);
  });

  it('Anthropic 协议携带 x-api-key 与 anthropic-version 并解析 data 数组', async () => {
    let seenUrl = '';
    let seenKey = '';
    let seenVer = '';
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      seenUrl = String(input);
      const h = new Headers(init?.headers);
      seenKey = h.get('x-api-key') ?? '';
      seenVer = h.get('anthropic-version') ?? '';
      return jsonResponse({
        data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' }],
      });
    }) as unknown as typeof fetch;

    const models = await discoverUpstreamModels({
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-secret',
      catalogEntries: catalog,
      fetchOverride: fetchMock,
    });

    expect(seenUrl).toBe('https://api.anthropic.com/v1/models');
    expect(seenKey).toBe('sk-ant-secret');
    expect(seenVer).toBe('2023-06-01');
    expect(models[0].id).toBe('claude-sonnet-4-6');
    expect(models[0].inputCost).toBe(3);
  });

  it('Google 协议剥离 models/ 前缀并按 supportedGenerationMethods 过滤', async () => {
    let seenUrl = '';
    let seenKey = '';
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      seenUrl = String(input);
      seenKey = new Headers(init?.headers).get('x-goog-api-key') ?? '';
      return jsonResponse({
        models: [
          {
            name: 'models/gemini-2.5-pro',
            displayName: 'Gemini 2.5 Pro',
            supportedGenerationMethods: ['generateContent'],
          },
          {
            name: 'models/text-embedding-004',
            displayName: 'Embedding 004',
            supportedGenerationMethods: ['embedContent'],
          },
          {
            name: 'models/imagen-3',
            displayName: 'Imagen 3',
            supportedGenerationMethods: ['predict'],
          },
        ],
      });
    }) as unknown as typeof fetch;

    const models = await discoverUpstreamModels({
      api: 'google-generative-ai',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIza-secret',
      catalogEntries: catalog,
      fetchOverride: fetchMock,
    });

    expect(seenUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(seenKey).toBe('AIza-secret');
    expect(models.map((m) => m.id)).toEqual(['gemini-2.5-pro', 'text-embedding-004']);
    expect(models[1].isEmbedding).toBe(true);
  });

  it('401 抛出 auth 类别错误且网络异常绝不泄露 apiKey，SSRF 内网地址被拒绝', async () => {
    const authFetch: typeof fetch = vi.fn(
      async () => new Response('invalid sk-top-secret-123', { status: 401 }),
    ) as unknown as typeof fetch;

    await expect(
      discoverUpstreamModels({
        api: 'openai-completions',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-top-secret-123',
        catalogEntries: catalog,
        fetchOverride: authFetch,
      }),
    ).rejects.toMatchObject({
      name: 'DiscoveryUpstreamError',
      code: 'auth',
      status: 401,
    });

    const leakingErrFetch: typeof fetch = vi.fn(async () => {
      throw new Error('connect failed with key sk-leak-check-xyz789');
    }) as unknown as typeof fetch;

    try {
      await discoverUpstreamModels({
        api: 'openai-completions',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-leak-check-xyz789',
        catalogEntries: catalog,
        fetchOverride: leakingErrFetch,
      });
      expect.unreachable('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(DiscoveryUpstreamError);
      expect((err as Error).message).not.toContain('sk-leak-check-xyz789');
    }

    // SSRF 拦截：未传 fetchOverride 时必须走 createSafeFetch 拒绝内网/元数据地址
    await expect(
      discoverUpstreamModels({
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: '',
        allowLocalhost: false,
        catalogEntries: catalog,
      }),
    ).rejects.toThrow();

    await expect(
      fetchRemotePricingCatalog({
        source: 'custom',
        customUrl: 'http://169.254.169.254/latest/meta-data',
        allowLocalhost: true,
      }),
    ).rejects.toThrow();
  });
});
