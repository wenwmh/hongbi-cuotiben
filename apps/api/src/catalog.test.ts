import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { hashPassword, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { DiscoveryUpstreamError } from '@hongbi/pi-grader';
import type { DiscoveredModel, ModelCatalogEntry } from '@hongbi/schema';
import { LocalEvents, Workflow } from '@hongbi/worker';
import type { Job } from '@hongbi/worker';
import { buildApi } from './index.js';

const ORIGIN = 'https://hongbi.test';

type RequestFn = (
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  payload?: object,
) => Promise<Awaited<ReturnType<Awaited<ReturnType<typeof buildApi>>['inject']>>>;

async function fixture() {
  const db = new MemoryRepositories();
  const storage = new Map<string, Buffer>();
  const jobs: Job[] = [];
  const events = new LocalEvents();
  const py = new PyToolsClient('http://unused');
  const box = new SecretBox('dd'.repeat(32));

  const catalogFetcher = vi.fn(async (opts: { source: 'models_dev' | 'openrouter' | 'litellm' | 'custom'; customUrl?: string }) => ({
    source: opts.source,
    sourceUrl: opts.customUrl ?? 'https://models.dev/api.json',
    entries: [
      {
        id: 'gpt-5',
        name: 'GPT-5',
        provider: 'openai',
        inputCost: 1.25,
        outputCost: 10,
        cacheReadCost: 0.125,
        supportsVision: true,
        supportsReasoning: true,
        source: opts.source === 'custom' ? 'custom' : 'models.dev',
      },
      {
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        provider: 'deepseek',
        inputCost: 0.27,
        outputCost: 1.1,
        supportsVision: false,
        supportsReasoning: false,
        source: opts.source === 'custom' ? 'custom' : 'models.dev',
      },
    ] satisfies ModelCatalogEntry[],
  }));

  const modelDiscoverer = vi.fn(
    async (_opts: {
      api: string;
      baseUrl: string;
      apiKey?: string;
      allowLocalhost?: boolean;
      catalogEntries: readonly ModelCatalogEntry[];
    }): Promise<DiscoveredModel[]> => [
      {
        id: 'gpt-5',
        name: 'GPT-5',
        ownedBy: 'openai',
        isEmbedding: false,
        supportsVision: true,
        supportsReasoning: true,
        inputCost: 1.25,
        outputCost: 10,
        priceSource: 'models.dev',
        priceMatched: true,
      },
      {
        id: 'text-embedding-3-small',
        name: 'Embedding 3 Small',
        ownedBy: 'openai',
        isEmbedding: true,
        priceMatched: false,
      },
    ],
  );

  const wf = new Workflow({
    db,
    py,
    events,
    storage: {
      get: async (key) => {
        const val = storage.get(key);
        if (!val) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return val;
      },
      put: async (k, v) => {
        storage.set(k, Buffer.from(v));
      },
      delete: async (k) => {
        storage.delete(k);
      },
    },
    resolveModel: async () => undefined,
    client: () => async () => ({}),
    embed: async () => [1, ...Array(1535).fill(0)],
  });

  const app = await buildApi({
    workflow: wf,
    dispatcher: { enqueue: async (j) => { jobs.push(j); } },
    box,
    origin: ORIGIN,
    catalogFetcher,
    modelDiscoverer,
    disableCatalogBackgroundSync: true,
  });

  const makeRequester = (cookie?: string): RequestFn => async (method, path, payload) =>
    app.inject({
      method,
      url: '/api' + path,
      headers: {
        origin: ORIGIN,
        ...(cookie ? { cookie } : {}),
      },
      payload,
    });

  const createAndLogin = async (
    id: string,
    username: string,
    role: 'admin' | 'teacher' | 'student',
  ) => {
    const password = `Pass_${username}_123456!`;
    await db.put('users', {
      id,
      username,
      role,
      passwordHash: await hashPassword(password),
      prefs: {},
      disabled: false,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    const loginRes = await makeRequester()('POST', '/auth/login', { username, password });
    expect(loginRes.statusCode).toBe(200);
    return makeRequester('hongbi_session=' + loginRes.cookies[0].value);
  };

  const adminReq = await createAndLogin('u-admin', 'admin_cat', 'admin');
  const teacherReq = await createAndLogin('u-teacher', 'teacher_cat', 'teacher');
  const teacher2Req = await createAndLogin('u-teacher-2', 'teacher_other', 'teacher');
  const studentReq = await createAndLogin('u-student', 'student_cat', 'student');

  return {
    db,
    app,
    box,
    storage,
    catalogFetcher,
    modelDiscoverer,
    adminReq,
    teacherReq,
    teacher2Req,
    studentReq,
    anonReq: makeRequester(),
  };
}

let f: Awaited<ReturnType<typeof fixture>>;

beforeEach(async () => {
  f = await fixture();
});

afterEach(async () => {
  await f.app.close();
  vi.restoreAllMocks();
});

it('GET /api/model-catalog 权限隔离、内置离线目录兜底与 q/provider 过滤', async () => {
  const { anonReq, studentReq, teacherReq, adminReq, catalogFetcher } = f;

  expect((await anonReq('GET', '/model-catalog')).statusCode).toBe(401);
  expect((await studentReq('GET', '/model-catalog')).statusCode).toBe(403);

  const res = await teacherReq('GET', '/model-catalog');
  expect(res.statusCode).toBe(200);
  const body = res.json();
  expect(body.fallbackUsed).toBe(true);
  expect(body.modelCount).toBeGreaterThan(50);
  expect(body.entries.length).toBe(body.modelCount);
  // 测试环境下绝不偷偷发公网请求
  expect(catalogFetcher).not.toHaveBeenCalled();

  const filtered = await adminReq('GET', '/model-catalog?provider=anthropic&q=claude');
  expect(filtered.statusCode).toBe(200);
  const fBody = filtered.json();
  expect(fBody.entries.length).toBeGreaterThan(0);
  expect(fBody.entries.every((e: ModelCatalogEntry) => e.provider === 'anthropic')).toBe(true);
});

it('POST /api/admin/model-catalog/sync 仅管理员可用，落盘 storage 并校验 customUrl SSRF', async () => {
  const { teacherReq, studentReq, adminReq, storage, catalogFetcher } = f;

  expect((await teacherReq('POST', '/admin/model-catalog/sync', { source: 'models_dev' })).statusCode).toBe(403);
  expect((await studentReq('POST', '/admin/model-catalog/sync', { source: 'models_dev' })).statusCode).toBe(403);

  // custom 模式未提供 URL 或链路本地元数据地址被拦截
  expect((await adminReq('POST', '/admin/model-catalog/sync', { source: 'custom' })).statusCode).toBe(400);
  expect(
    (
      await adminReq('POST', '/admin/model-catalog/sync', {
        source: 'custom',
        customUrl: 'http://169.254.169.254/latest/meta-data',
      })
    ).statusCode,
  ).toBe(400);

  const syncRes = await adminReq('POST', '/admin/model-catalog/sync', { source: 'models_dev' });
  expect(syncRes.statusCode).toBe(200);
  const summary = syncRes.json();
  expect(summary.source).toBe('models_dev');
  expect(summary.modelCount).toBe(2);
  expect(summary.fallbackUsed).toBe(false);
  expect(catalogFetcher).toHaveBeenCalledTimes(1);
  expect(storage.has('catalog/model-pricing.json')).toBe(true);

  const getRes = await teacherReq('GET', '/model-catalog');
  expect(getRes.statusCode).toBe(200);
  expect(getRes.json().fallbackUsed).toBe(false);
  expect(getRes.json().modelCount).toBe(2);
});

it('POST /api/admin/engines/sync-pricing 支持仅补全 0/0 引擎与覆盖刷新全部引擎', async () => {
  const { db, box, adminReq, teacherReq } = f;

  expect((await teacherReq('POST', '/admin/engines/sync-pricing', { onlyZeroCost: true })).statusCode).toBe(403);

  // 先同步目录，使目录包含 gpt-5 (1.25/10) 与 deepseek-chat (0.27/1.1)
  expect((await adminReq('POST', '/admin/model-catalog/sync', { source: 'models_dev' })).statusCode).toBe(200);

  await db.put('providers', {
    id: 'p-zero',
    ownerId: 'u-admin',
    name: '零价 GPT-5',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5',
    thinking: 'off',
    embeddingModel: null,
    shared: true,
    inputCost: 0,
    outputCost: 0,
    encryptedKey: box.seal('sk-1', 'p-zero'),
    createdAt: '2026-04-01T00:00:00.000Z',
  });
  await db.put('providers', {
    id: 'p-custom-price',
    ownerId: 'u-teacher',
    name: '旧价 DeepSeek',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    thinking: 'off',
    embeddingModel: null,
    shared: false,
    inputCost: 0.5,
    outputCost: 2,
    encryptedKey: box.seal('sk-2', 'p-custom-price'),
    createdAt: '2026-04-01T00:00:00.000Z',
  });
  await db.put('providers', {
    id: 'p-unknown',
    ownerId: 'u-admin',
    name: '自研内部模型',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    model: 'unknown-private-model-x',
    thinking: 'off',
    embeddingModel: null,
    shared: true,
    inputCost: 0,
    outputCost: 0,
    encryptedKey: box.seal('sk-3', 'p-unknown'),
    createdAt: '2026-04-01T00:00:00.000Z',
  });

  // 1. 仅刷新 0/0 引擎：p-zero 被更新，p-custom-price 保持原价，p-unknown 记入 unmatched
  const zeroOnlyRes = await adminReq('POST', '/admin/engines/sync-pricing', { onlyZeroCost: true });
  expect(zeroOnlyRes.statusCode).toBe(200);
  expect(zeroOnlyRes.json()).toEqual({
    checked: 2,
    updated: 1,
    unmatched: ['自研内部模型 (unknown-private-model-x)'],
  });
  expect((await db.get('providers', 'p-zero'))?.inputCost).toBe(1.25);
  expect((await db.get('providers', 'p-custom-price'))?.inputCost).toBe(0.5);

  // 2. 刷新全部引擎：p-custom-price 也被更新为 0.27/1.1
  const allRes = await adminReq('POST', '/admin/engines/sync-pricing', { onlyZeroCost: false });
  expect(allRes.statusCode).toBe(200);
  expect(allRes.json()).toEqual({
    checked: 3,
    updated: 1,
    unmatched: ['自研内部模型 (unknown-private-model-x)'],
  });
  expect((await db.get('providers', 'p-custom-price'))?.inputCost).toBe(0.27);
  expect((await db.get('providers', 'p-custom-price'))?.outputCost).toBe(1.1);
});

it('POST /api/providers/discover-models 强制权限边界、跨 origin 禁复用密钥、401 报错与 404 目录回退', async () => {
  const { db, box, adminReq, teacherReq, teacher2Req, studentReq, modelDiscoverer } = f;

  // 学生禁止调用
  expect(
    (
      await studentReq('POST', '/providers/discover-models', {
        api: 'openai-completions',
        baseUrl: 'https://1.1.1.1/v1',
        apiKey: 'sk-123',
      })
    ).statusCode,
  ).toBe(403);

  // 普通教师严禁访问本机/内网地址
  expect(
    (
      await teacherReq('POST', '/providers/discover-models', {
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:11434/v1',
      })
    ).statusCode,
  ).toBe(400);

  // 管理员允许探测本机 Ollama
  const adminLocal = await adminReq('POST', '/providers/discover-models', {
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:11434/v1',
  });
  expect(adminLocal.statusCode).toBe(200);
  expect(adminLocal.json().source).toBe('upstream');

  // 准备：教师私有引擎 + 管理员全校共享引擎（使用公网 IP 避免单测触发外网 DNS 解析）
  await db.put('providers', {
    id: 'p-teacher-own',
    ownerId: 'u-teacher',
    name: '教师自建引擎',
    api: 'openai-completions',
    baseUrl: 'https://1.1.1.1/v1',
    model: 'gpt-5',
    thinking: 'off',
    embeddingModel: null,
    shared: false,
    inputCost: 0,
    outputCost: 0,
    encryptedKey: box.seal('sk-teacher-secret-key', 'p-teacher-own'),
    createdAt: '2026-04-01T00:00:00.000Z',
  });
  await db.put('providers', {
    id: 'p-admin-shared',
    ownerId: 'u-admin',
    name: '全校共享引擎',
    api: 'openai-completions',
    baseUrl: 'https://1.1.1.1/v1',
    model: 'gpt-5',
    thinking: 'off',
    embeddingModel: null,
    shared: true,
    inputCost: 1.25,
    outputCost: 10,
    encryptedKey: box.seal('sk-admin-shared-secret', 'p-admin-shared'),
    createdAt: '2026-04-01T00:00:00.000Z',
  });

  // 1. 引擎所有者本人编辑且 baseUrl 同 origin 时，留空 apiKey 可安全复用解密密钥
  modelDiscoverer.mockClear();
  const reuseOk = await teacherReq('POST', '/providers/discover-models', {
    api: 'openai-completions',
    baseUrl: 'https://1.1.1.1/v2',
    providerId: 'p-teacher-own',
  });
  expect(reuseOk.statusCode).toBe(200);
  expect(modelDiscoverer).toHaveBeenCalledWith(
    expect.objectContaining({ apiKey: 'sk-teacher-secret-key' }),
  );

  // 2. 跨 origin 企图复用已存密钥 -> 拒绝（400）且绝不调用上游！
  modelDiscoverer.mockClear();
  const crossOrigin = await teacherReq('POST', '/providers/discover-models', {
    api: 'openai-completions',
    baseUrl: 'https://8.8.8.8/v1',
    providerId: 'p-teacher-own',
  });
  expect(crossOrigin.statusCode).toBe(400);
  expect(crossOrigin.json().error).toContain('重新填写访问密钥');
  expect(modelDiscoverer).not.toHaveBeenCalled();

  // 3. 普通教师严禁借他人/管理员共享引擎的 providerId 探测 URL（403）
  modelDiscoverer.mockClear();
  const hijackShared = await teacher2Req('POST', '/providers/discover-models', {
    api: 'openai-completions',
    baseUrl: 'https://1.1.1.1/v1',
    providerId: 'p-admin-shared',
  });
  expect(hijackShared.statusCode).toBe(403);
  expect(modelDiscoverer).not.toHaveBeenCalled();

  // 4. 上游返回 401 鉴权失败 -> 返回 400 中文提示，不泄露密钥
  modelDiscoverer.mockRejectedValueOnce(new DiscoveryUpstreamError('bad key', 'auth', 401));
  const authFail = await teacherReq('POST', '/providers/discover-models', {
    api: 'openai-completions',
    baseUrl: 'https://1.1.1.1/v1',
    apiKey: 'sk-wrong-key-secret',
  });
  expect(authFail.statusCode).toBe(400);
  expect(authFail.json().error).toContain('访问密钥无效');
  expect(authFail.json().error).not.toContain('sk-wrong-key-secret');

  // 5. 上游不支持 /models（404/403）-> 优雅降级返回 catalog_fallback 与中文提示
  modelDiscoverer.mockRejectedValueOnce(new DiscoveryUpstreamError('not supported', 'unsupported', 404));
  const fallbackRes = await teacherReq('POST', '/providers/discover-models', {
    api: 'anthropic-messages',
    baseUrl: 'https://1.1.1.1',
    apiKey: 'sk-ant-ok',
  });
  expect(fallbackRes.statusCode).toBe(200);
  const fbBody = fallbackRes.json();
  expect(fbBody.source).toBe('catalog_fallback');
  expect(fbBody.warning).toContain('定价目录推荐模型');
  expect(fbBody.models.length).toBeGreaterThan(0);
});
