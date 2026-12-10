import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import {
  hashPassword,
  LOCAL_EMBEDDING_SPACE,
  localTextEmbedding1536,
  normalizeLatexForSearch,
  PyToolsClient,
  SecretBox,
} from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import { buildApi } from './index.js';

const ORIGIN = 'https://hongbi.test';
// 合法 1x1 PNG，可被 sharp / normalizeVisionImage 真实解码
const REAL_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const REAL_PNG_BYTES = Buffer.from(REAL_PNG_B64, 'base64');

interface MockAiHandler {
  onCall: (req: Parameters<ReturnType<Workflow['client']>>[0]) => unknown;
}

async function createTestApp(opts: { withSharedEngine?: boolean; aiHandler?: MockAiHandler } = {}) {
  const db = new MemoryRepositories();
  const at = now();
  const storage = new Map<string, Buffer>();
  const events = new LocalEvents();
  const py = new PyToolsClient('http://unused');
  vi.spyOn(py, 'localEmbed').mockRejectedValue(new Error('offline-local-embed-fallback'));

  const secrets = new SecretBox('a'.repeat(64));
  const teacherId = randomUUID();
  const teacher2Id = randomUUID();
  const studentId = randomUUID();
  const student2Id = randomUUID();

  await db.put('users', {
    id: teacherId,
    username: 'teacher_ai_1',
    role: 'teacher',
    prefs: {},
    passwordHash: await hashPassword('teacher-pass-123456'),
    createdAt: at,
  });
  await db.put('users', {
    id: teacher2Id,
    username: 'teacher_ai_2',
    role: 'teacher',
    prefs: {},
    passwordHash: await hashPassword('teacher2-pass-123456'),
    createdAt: at,
  });
  await db.put('users', {
    id: studentId,
    username: 'student_ai_1',
    role: 'student',
    prefs: {},
    passwordHash: await hashPassword('student-pass-123456'),
    createdAt: at,
  });
  await db.put('users', {
    id: student2Id,
    username: 'student_ai_2',
    role: 'student',
    prefs: {},
    passwordHash: await hashPassword('student2-pass-123456'),
    createdAt: at,
  });

  if (opts.withSharedEngine !== false) {
    const providerId = randomUUID();
    await db.put('providers', {
      id: providerId,
      ownerId: teacherId,
      name: '全校共享视觉引擎',
      api: 'openai-completions',
      baseUrl: 'https://mock-engine.test/v1',
      model: 'mock-vision-v1',
      thinking: 'medium',
      embeddingModel: null,
      encryptedKey: secrets.seal('sk-mock-secret', providerId),
      shared: true,
      inputCost: 1,
      outputCost: 2,
      createdAt: at,
    });
  }

  const aiCalls: Array<Parameters<ReturnType<Workflow['client']>>[0]> = [];

  const workflow = new Workflow({
    db,
    storage: {
      put: async (k, b) => {
        storage.set(k, Buffer.from(b));
      },
      get: async (k) => {
        const b = storage.get(k);
        if (!b) throw new Error('not found: ' + k);
        return b;
      },
      delete: async (k) => {
        storage.delete(k);
      },
    },
    py,
    events,
    resolveModel: async (ownerId) => {
      const all = await db.list('providers');
      const found = all.find((p) => p.ownerId === ownerId) ?? all.find((p) => p.shared);
      if (!found) return undefined;
      return {
        provider: found.name,
        api: found.api,
        baseUrl: found.baseUrl,
        key: secrets.open(found.encryptedKey, found.id),
        model: found.model,
        thinking: found.thinking,
        admin: false,
        embeddingModel: found.embeddingModel,
        inputCost: found.inputCost,
        outputCost: found.outputCost,
      };
    },
    client: () => async (req) => {
      aiCalls.push(req);
      req.onMeta?.({
        callId: 'mock-call-' + aiCalls.length,
        model: 'mock-vision-v1',
        durationMs: 42,
        inputTokens: 180,
        outputTokens: 64,
        costUsd: 0.0012,
      });
      if (opts.aiHandler) return opts.aiHandler.onCall(req);
      return {};
    },
  });

  const app = await buildApi({
    workflow,
    dispatcher: { enqueue: async () => {} },
    box: secrets,
    origin: ORIGIN,
  });

  async function login(username: string, password: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN },
      payload: { username, password },
    });
    expect(res.statusCode).toBe(200);
    const rawCookie = res.headers['set-cookie'];
    const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie)?.split(';')[0] ?? '';
    return async (
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      path: string,
      payload?: object,
    ) =>
      app.inject({
        method,
        url: '/api' + path,
        headers: { origin: ORIGIN, cookie },
        payload,
      });
  }

  return {
    app,
    db,
    storage,
    workflow,
    aiCalls,
    teacherId,
    teacher2Id,
    studentId,
    student2Id,
    loginTeacher: () => login('teacher_ai_1', 'teacher-pass-123456'),
    loginTeacher2: () => login('teacher_ai_2', 'teacher2-pass-123456'),
    loginStudent: () => login('student_ai_1', 'student-pass-123456'),
    loginStudent2: () => login('student_ai_2', 'student2-pass-123456'),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('scored search: returns matchMeta with score/tier/matchedTerms, filters unrelated noise in hybrid mode, and calibrates rerank scores', async () => {
  const env = await createTestApp({
    aiHandler: {
      onCall: (req) => {
        if (req.system.includes('语义检索重排器')) {
          const match = req.system.match(/id=([a-z0-9-]+) 标题=平面直角坐标系/i);
          return { rankedIds: match ? [match[1]] : [] };
        }
        return {};
      },
    },
  });
  const req = await env.loginTeacher();
  const at = now();

  const stemCoord = '在平面直角坐标系中，已知点 A(2, 3) 与点 B(-1, 7)，求线段 AB 的长度与中点坐标。';
  const stemChore = '某校随机抽样调查了八年级学生寒假期间每天帮父母做家务的时间，绘制频数分布直方图。';
  const stemQuadratic = '已知抛物线 y = x^2 - 4x + 3 在坐标系中的顶点坐标及与 x 轴交点。';

  const mCoord = await env.db.put('mistakes', {
    id: randomUUID(),
    ownerId: env.teacherId,
    title: '平面直角坐标系两点距离',
    stemLatex: stemCoord,
    normalizedText: normalizeLatexForSearch(stemCoord),
    embedding: localTextEmbedding1536(stemCoord),
    embeddingSpace: LOCAL_EMBEDDING_SPACE,
    createdAt: at,
    updatedAt: at,
  });
  const mChore = await env.db.put('mistakes', {
    id: randomUUID(),
    ownerId: env.teacherId,
    title: '调查寒假家务时间统计图',
    stemLatex: stemChore,
    normalizedText: normalizeLatexForSearch(stemChore),
    embedding: localTextEmbedding1536(stemChore),
    embeddingSpace: LOCAL_EMBEDDING_SPACE,
    createdAt: at,
    updatedAt: at,
  });
  const mQuad = await env.db.put('mistakes', {
    id: randomUUID(),
    ownerId: env.teacherId,
    title: '抛物线顶点坐标问题',
    stemLatex: stemQuadratic,
    normalizedText: normalizeLatexForSearch(stemQuadratic),
    embedding: localTextEmbedding1536(stemQuadratic),
    embeddingSpace: LOCAL_EMBEDDING_SPACE,
    createdAt: at,
    updatedAt: at,
  });

  // 1. GET /api/mistakes?q=平面直角坐标系 -> returns matchMeta with exact tier and matchedTerms
  const kwRes = await req('GET', '/mistakes?q=' + encodeURIComponent('平面直角坐标系'));
  expect(kwRes.statusCode).toBe(200);
  const kwItems = kwRes.json() as Array<{ id: string; matchMeta?: { score: number; tier: string; label: string; channels: string[]; matchedTerms: string[] } }>;
  expect(kwItems.length).toBeGreaterThanOrEqual(1);
  expect(kwItems[0].id).toBe(mCoord.id);
  expect(kwItems[0].matchMeta?.tier).toBe('exact');
  expect(kwItems[0].matchMeta?.score).toBeGreaterThanOrEqual(85);
  expect(kwItems[0].matchMeta?.channels).toEqual(['keyword']);
  expect(kwItems[0].matchMeta?.matchedTerms.length).toBeGreaterThan(0);

  // 2. POST /api/mistakes/search mode='hybrid' filters out completely unrelated "寒假家务时间"
  const hybRes = await req('POST', '/mistakes/search', {
    q: '平面直角坐标系',
    mode: 'hybrid',
    limit: 20,
  });
  expect(hybRes.statusCode).toBe(200);
  const hybItems = hybRes.json() as Array<{ id: string; matchMeta?: { score: number; tier: string; channels: string[] } }>;
  expect(hybItems.map((i) => i.id)).toContain(mCoord.id);
  expect(hybItems.map((i) => i.id)).not.toContain(mChore.id);
  expect(hybItems[0].id).toBe(mCoord.id);
  expect(hybItems[0].matchMeta?.score).toBeGreaterThanOrEqual(85);
  expect(hybItems[0].matchMeta?.channels).toContain('keyword');

  // 3. Searching completely unrelated topic yields empty list (no noise dump)
  const noiseRes = await req('POST', '/mistakes/search', {
    q: '电磁感应法拉第楞次定律',
    mode: 'hybrid',
    limit: 20,
  });
  expect(noiseRes.statusCode).toBe(200);
  expect(noiseRes.json()).toEqual([]);

  // 4. mode='rerank' attaches ai_rerank channel and reason
  const rrRes = await req('POST', '/mistakes/search', {
    q: '平面直角坐标系两点距离',
    mode: 'rerank',
    limit: 5,
  });
  expect(rrRes.statusCode).toBe(200);
  const rrItems = rrRes.json() as Array<{ id: string; matchMeta?: { score: number; channels: string[]; reason?: string } }>;
  expect(rrItems).toHaveLength(1);
  expect(rrItems[0].id).toBe(mCoord.id);
  expect(rrItems[0].matchMeta?.channels).toContain('ai_rerank');
  expect(rrItems[0].matchMeta?.reason).toContain('AI 语义精排');

  // Avoid unused warning for mQuad
  expect(mQuad.id).toBeTruthy();
  await env.app.close();
});

it('teacher photo correction upload, image retrieval auth, cleanup on delete, and AI correction check (new & existing)', async () => {
  const env = await createTestApp({
    aiHandler: {
      onCall: () => ({
        verdict: 'correct',
        summary: '配方变形正确，成功得出顶点坐标 $(1, 2)$。',
        missingPoints: [],
        suggestMastered: true,
      }),
    },
  });
  const reqT1 = await env.loginTeacher();
  const reqT2 = await env.loginTeacher2();
  const at = now();

  const mistake = await env.db.put('mistakes', {
    id: randomUUID(),
    ownerId: env.teacherId,
    title: '二次函数顶点配方',
    stemLatex: '求抛物线 $y = x^2 - 2x + 3$ 的顶点坐标。',
    analysisLatex: '配方得 $y = (x-1)^2 + 2$，顶点为 $(1, 2)$。',
    normalizedText: '求抛物线 y=x^2-2x+3 的顶点坐标',
    createdAt: at,
    updatedAt: at,
  });

  // 1. Forged / non-image bytes rejected with 400 (valid renamed PNG/WebP auto-corrected by magic bytes)
  const badMime = await reqT1('POST', `/mistakes/${mistake.id}/corrections`, {
    answer: '手写订正',
    imageData: Buffer.from('NOT_A_VALID_IMAGE_HEADER').toString('base64'),
    imageMime: 'image/jpeg',
  });
  expect(badMime.statusCode).toBe(400);

  // 2. Valid photo-only correction saved & image served with Cache-Control: private
  const addCorr = await reqT1('POST', `/mistakes/${mistake.id}/corrections`, {
    answer: '',
    note: '拍照上传手写订正',
    imageData: REAL_PNG_B64,
    imageMime: 'image/png',
  });
  expect(addCorr.statusCode).toBe(200);
  const addedEntry = addCorr.json() as { imageKey?: string; imageMime?: string };
  expect(addedEntry.imageKey).toMatch(/^mistakes\/.+\/corrections\/.+\.png$/);
  expect(addedEntry.imageMime).toBe('image/png');
  expect(env.storage.has(addedEntry.imageKey!)).toBe(true);

  const imgRes = await reqT1('GET', `/mistakes/${mistake.id}/corrections/0/image`);
  expect(imgRes.statusCode).toBe(200);
  expect(imgRes.headers['cache-control']).toContain('private');
  expect(imgRes.headers['content-type']).toContain('image/png');
  expect(imgRes.rawPayload.equals(REAL_PNG_BYTES)).toBe(true);

  // Cross-teacher access forbidden
  expect((await reqT2('GET', `/mistakes/${mistake.id}/corrections/0/image`)).statusCode).toBe(403);
  expect(
    (await reqT2('POST', `/mistakes/${mistake.id}/corrections/check`, { correctionIndex: 0 })).statusCode,
  ).toBe(403);

  // 3. AI check existing correctionIndex=0 (loads image from storage and persists aiReview)
  const checkExisting = await reqT1('POST', `/mistakes/${mistake.id}/corrections/check`, {
    correctionIndex: 0,
  });
  expect(checkExisting.statusCode).toBe(200);
  const checkExistingBody = checkExisting.json() as {
    review: { verdict: string; summary: string; suggestMastered: boolean; model: string };
    mistake: { corrections: Array<{ aiReview?: { verdict: string } }> };
  };
  expect(checkExistingBody.review.verdict).toBe('correct');
  expect(checkExistingBody.review.suggestMastered).toBe(true);
  expect(checkExistingBody.review.model).toBe('mock-vision-v1');
  expect(checkExistingBody.mistake.corrections[0].aiReview?.verdict).toBe('correct');
  expect(env.aiCalls[0].pages).toHaveLength(1);
  expect(env.aiCalls[0].imageDetail).toBe('high');

  // 4. AI check + save new text+photo correction in one call
  const checkNew = await reqT1('POST', `/mistakes/${mistake.id}/corrections/check`, {
    answer: '$y = (x-1)^2 + 2$，顶点 $(1,2)$',
    note: '二次复盘',
    imageData: REAL_PNG_B64,
    imageMime: 'image/png',
    saveCorrection: true,
  });
  expect(checkNew.statusCode).toBe(200);
  const savedAfter = await env.db.get('mistakes', mistake.id);
  expect(savedAfter?.corrections).toHaveLength(2);
  expect(savedAfter?.corrections[1].aiReview?.verdict).toBe('correct');
  const secondImgKey = savedAfter?.corrections[1].imageKey;
  expect(secondImgKey).toBeTruthy();

  // 5. Deleting mistake cleans up all stored correction images
  const delRes = await reqT1('DELETE', `/mistakes/${mistake.id}`);
  expect(delRes.statusCode).toBe(204);
  expect(env.storage.has(addedEntry.imageKey!)).toBe(false);
  expect(env.storage.has(secondImgKey!)).toBe(false);

  await env.app.close();
});

it('student portal: scored keyword search, AI correction review using shared engine, 409 when no engine, and photo similar search (teacher & student)', async () => {
  // 1. Test 409 when no AI engine is configured
  const noEngineEnv = await createTestApp({ withSharedEngine: false });
  const stuNoEngine = await noEngineEnv.loginStudent();
  const mNoEng = await noEngineEnv.db.put('mistakes', {
    id: randomUUID(),
    ownerId: noEngineEnv.studentId,
    title: '无引擎测试错题',
    stemLatex: '解方程 $x + 1 = 3$',
    createdAt: now(),
    updatedAt: now(),
  });
  const err409 = await stuNoEngine('POST', `/student/mistakes/${mNoEng.id}/corrections/check`, {
    answer: '$x = 2$',
    saveCorrection: true,
  });
  expect(err409.statusCode).toBe(409);
  await noEngineEnv.app.close();

  // 2. Test full student & teacher image search + student AI correction review with shared engine
  const env = await createTestApp({
    withSharedEngine: true,
    aiHandler: {
      onCall: (req) => {
        if (req.system.includes('拍照搜题助手')) {
          return {
            queryText: '含参一元二次方程 判别式 首项系数非零',
            summary: '含参一元二次方程根的判别式讨论',
          };
        }
        return {
          verdict: 'partial',
          summary: '判别式 $\\Delta > 0$ 列对了，但漏掉了二次项系数 $m \\ne 0$。',
          missingPoints: ['补充二次项系数 $m \\ne 0$ 的限制条件'],
          suggestMastered: true, // backend must coerce suggestMastered=false for partial!
        };
      },
    },
  });
  const reqStu1 = await env.loginStudent();
  const reqStu2 = await env.loginStudent2();
  const reqTeacher = await env.loginTeacher();
  const at = now();

  const stuStem = '关于 $x$ 的一元二次方程 $mx^2 + 2x - 1 = 0$ 有两个不相等实数根，求 $m$ 的取值范围。';
  const stuMistake = await env.db.put('mistakes', {
    id: randomUUID(),
    ownerId: env.studentId,
    title: '含参一元二次方程根的讨论',
    stemLatex: stuStem,
    normalizedText: normalizeLatexForSearch(stuStem),
    embedding: localTextEmbedding1536(stuStem),
    embeddingSpace: LOCAL_EMBEDDING_SPACE,
    createdAt: at,
    updatedAt: at,
  });
  const teacherMistake = await env.db.put('mistakes', {
    id: randomUUID(),
    ownerId: env.teacherId,
    title: '含参一元二次方程判别式',
    stemLatex: stuStem,
    normalizedText: normalizeLatexForSearch(stuStem),
    embedding: localTextEmbedding1536(stuStem),
    embeddingSpace: LOCAL_EMBEDDING_SPACE,
    createdAt: at,
    updatedAt: at,
  });

  // Student GET /api/student/mistakes?q= returns matchMeta
  const stuSearch = await reqStu1('GET', '/student/mistakes?q=' + encodeURIComponent('一元二次方程'));
  expect(stuSearch.statusCode).toBe(200);
  const stuList = stuSearch.json() as Array<{ id: string; matchMeta?: { score: number; tier: string } }>;
  expect(stuList).toHaveLength(1);
  expect(stuList[0].id).toBe(stuMistake.id);
  expect(stuList[0].matchMeta?.score).toBeGreaterThanOrEqual(85);

  // Student AI correction check (partial forces suggestMastered=false)
  const stuCheck = await reqStu1('POST', `/student/mistakes/${stuMistake.id}/corrections/check`, {
    answer: '令 $\\Delta = 4 + 4m > 0$ 得 $m > -1$',
    imageData: REAL_PNG_B64,
    imageMime: 'image/png',
    saveCorrection: true,
  });
  expect(stuCheck.statusCode).toBe(200);
  const stuCheckBody = stuCheck.json() as {
    review: { verdict: string; missingPoints: string[]; suggestMastered: boolean };
    mistake: { corrections: Array<{ hasImage: boolean; aiReview?: { verdict: string } }> };
  };
  expect(stuCheckBody.review.verdict).toBe('partial');
  expect(stuCheckBody.review.suggestMastered).toBe(false);
  expect(stuCheckBody.review.missingPoints).toHaveLength(1);
  expect(stuCheckBody.mistake.corrections[0].hasImage).toBe(true);
  expect(stuCheckBody.mistake.corrections[0].aiReview?.verdict).toBe('partial');

  // Cross-student isolation
  expect(
    (await reqStu2('POST', `/student/mistakes/${stuMistake.id}/corrections/check`, { correctionIndex: 0 }))
      .statusCode,
  ).toBe(403);

  // Student photo search-by-image
  const stuImgSearch = await reqStu1('POST', '/student/mistakes/search-by-image', {
    imageData: REAL_PNG_B64,
    imageMime: 'image/png',
    limit: 10,
  });
  expect(stuImgSearch.statusCode).toBe(200);
  const stuImgBody = stuImgSearch.json() as {
    extractedQuery: string;
    extractedSummary: string;
    items: Array<{ id: string; matchMeta?: { channels: string[]; score: number } }>;
  };
  expect(stuImgBody.extractedSummary).toBe('含参一元二次方程根的判别式讨论');
  expect(stuImgBody.items).toHaveLength(1);
  expect(stuImgBody.items[0].id).toBe(stuMistake.id);
  expect(stuImgBody.items[0].matchMeta?.channels).toContain('image');

  // Teacher photo search-by-image
  const teacherImgSearch = await reqTeacher('POST', '/mistakes/search-by-image', {
    imageData: REAL_PNG_B64,
    imageMime: 'image/png',
    limit: 10,
  });
  expect(teacherImgSearch.statusCode).toBe(200);
  const tImgBody = teacherImgSearch.json() as {
    extractedQuery: string;
    extractedSummary: string;
    items: Array<{ id: string; matchMeta?: { channels: string[]; score: number } }>;
  };
  expect(tImgBody.items).toHaveLength(1);
  expect(tImgBody.items[0].id).toBe(teacherMistake.id);
  expect(tImgBody.items[0].matchMeta?.channels).toContain('image');

  await env.app.close();
});
