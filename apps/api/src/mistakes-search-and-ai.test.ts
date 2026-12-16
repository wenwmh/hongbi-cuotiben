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
  const adminId = randomUUID();
  const teacherId = randomUUID();
  const teacher2Id = randomUUID();
  const studentId = randomUUID();
  const student2Id = randomUUID();

  await db.put('users', {
    id: adminId,
    username: 'admin_ai_1',
    role: 'admin',
    prefs: {},
    passwordHash: await hashPassword('admin-pass-123456'),
    createdAt: at,
  });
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
    adminId,
    teacherId,
    teacher2Id,
    studentId,
    student2Id,
    loginAdmin: () => login('admin_ai_1', 'admin-pass-123456'),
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

it('PR 3 班级学生错题档案聚合、管理员跨教师兼容、来源字段增强与跨教师多班严格隐私隔离', async () => {
  const env = await createTestApp({
    aiHandler: {
      onCall: () => ({
        queryText: '抛物线 顶点坐标 y=x^2-2x+3',
        summary: '求抛物线顶点坐标',
      }),
    },
  });
  const reqAdmin = await env.loginAdmin();
  const reqTeacher1 = await env.loginTeacher();
  const reqTeacher2 = await env.loginTeacher2();
  const at = now();

  // 1. 建立 3 个班级：教师 1 的 3 班 (cls1) 与 4 班 (cls1Other)，以及教师 2 的物理班 (cls2)
  const cls1 = await env.db.put('classes', {
    id: randomUUID(),
    ownerId: env.teacherId,
    name: '八年级 3 班（数学）',
    code: '112233',
    createdAt: at,
  });
  const cls1Other = await env.db.put('classes', {
    id: randomUUID(),
    ownerId: env.teacherId,
    name: '八年级 4 班（数学）',
    code: '112244',
    createdAt: at,
  });
  const cls2 = await env.db.put('classes', {
    id: randomUUID(),
    ownerId: env.teacher2Id,
    name: '八年级 3 班（物理）',
    code: '223344',
    createdAt: at,
  });

  // student1 同时加入 cls1、cls1Other 与 cls2（跨教师多班场景）；student2 不在 cls1
  await env.db.put('memberships', {
    id: randomUUID(),
    classId: cls1.id,
    studentId: env.studentId,
    joinedAt: at,
  });
  await env.db.put('memberships', {
    id: randomUUID(),
    classId: cls1Other.id,
    studentId: env.studentId,
    joinedAt: at,
  });
  await env.db.put('memberships', {
    id: randomUUID(),
    classId: cls2.id,
    studentId: env.studentId,
    joinedAt: at,
  });

  // 2. cls1 内建 2 个批次：一个未发还直批批次 (batchUnreturned)，一个已发还在线作业批次 (batchReturned)
  const batchUnreturned = await env.db.put('batches', {
    id: randomUUID(),
    ownerId: env.teacherId,
    classId: cls1.id,
    title: '二次函数随堂小测',
    createdAt: '2026-05-01T08:00:00.000Z',
  });
  const subUnreturned = await env.db.put('submissions', {
    id: randomUUID(),
    batchId: batchUnreturned.id,
    studentId: env.studentId,
    label: 'student_ai_1',
    sourceFiles: [{ key: 's/p1.png', mime: 'image/png', name: 'p1.png', bytes: 128 }],
    status: 'done',
    createdAt: '2026-05-01T08:10:00.000Z',
    updatedAt: '2026-05-01T08:10:00.000Z',
  });
  const qrUnreturnedWrong = await env.db.put('questionResults', {
    id: randomUUID(),
    submissionId: subUnreturned.id,
    questionNo: '12',
    orderIndex: 0,
    page: 1,
    verdict: 'wrong',
    status: 'ok',
    score: 2,
    maxScore: 6,
    studentAnswerLatex: '顶点写成 $(2, 3)$',
    comment: '顶点横坐标符号相反',
    updatedAt: '2026-05-01T08:20:00.000Z',
  });
  // 同批次一道做对的题：不应出现在错题档案
  await env.db.put('questionResults', {
    id: randomUUID(),
    submissionId: subUnreturned.id,
    questionNo: '11',
    orderIndex: 1,
    page: 1,
    verdict: 'correct',
    status: 'ok',
    score: 5,
    maxScore: 5,
    studentAnswerLatex: '$x=3$',
    comment: '正确',
    updatedAt: '2026-05-01T08:20:00.000Z',
  });
  const figKey1 = `mistakes/fig-${qrUnreturnedWrong.id}.png`;
  await env.storage.set(figKey1, REAL_PNG_BYTES);
  const teacherMistake1 = await env.db.put('mistakes', {
    id: randomUUID(),
    ownerId: env.teacherId,
    questionResultId: qrUnreturnedWrong.id,
    title: '二次函数顶点配方',
    stemLatex: '求抛物线 $y = x^2 - 2x + 3$ 的顶点坐标。',
    studentWrongLatex: '顶点写成 $(2, 3)$',
    analysisLatex: '配方得 $y = (x-1)^2 + 2$，顶点为 $(1, 2)$。',
    figureImageKey: figKey1,
    figureMode: 'image',
    normalizedText: normalizeLatexForSearch('求抛物线 y = x^2 - 2x + 3 的顶点坐标'),
    embedding: localTextEmbedding1536('求抛物线 y = x^2 - 2x + 3 的顶点坐标'),
    embeddingSpace: LOCAL_EMBEDDING_SPACE,
    createdAt: '2026-05-01T08:25:00.000Z',
    updatedAt: '2026-05-01T08:25:00.000Z',
  });

  // 已发还在线作业批次 + 学生端订正与 AI 复批同步
  const batchReturned = await env.db.put('batches', {
    id: randomUUID(),
    ownerId: env.teacherId,
    classId: cls1.id,
    title: '一元二次方程周末作业',
    createdAt: '2026-05-02T08:00:00.000Z',
  });
  const asgnReturned = await env.db.put('assignments', {
    id: randomUUID(),
    ownerId: env.teacherId,
    classId: cls1.id,
    batchId: batchReturned.id,
    title: '一元二次方程周末作业',
    createdAt: '2026-05-02T08:00:00.000Z',
    updatedAt: '2026-05-02T08:00:00.000Z',
  });
  const subReturned = await env.db.put('submissions', {
    id: randomUUID(),
    batchId: batchReturned.id,
    studentId: env.studentId,
    label: 'student_ai_1',
    sourceFiles: [{ key: 's/p1.png', mime: 'image/png', name: 'p1.png', bytes: 128 }],
    status: 'done',
    createdAt: '2026-05-02T09:00:00.000Z',
    updatedAt: '2026-05-02T09:00:00.000Z',
  });
  await env.db.put('assignmentSubmissions', {
    id: randomUUID(),
    assignmentId: asgnReturned.id,
    studentId: env.studentId,
    submissionId: subReturned.id,
    state: 'returned',
    submittedAt: '2026-05-02T09:00:00.000Z',
    returnedAt: '2026-05-02T10:00:00.000Z',
    updatedAt: '2026-05-02T10:00:00.000Z',
  });
  const qrReturnedWrong = await env.db.put('questionResults', {
    id: randomUUID(),
    submissionId: subReturned.id,
    questionNo: '14',
    orderIndex: 0,
    page: 2,
    verdict: 'partial',
    status: 'ok',
    score: 3,
    maxScore: 6,
    studentAnswerLatex: '$m > -1$',
    comment: '漏写首项系数非零',
    updatedAt: '2026-05-02T09:30:00.000Z',
  });
  await env.db.put('mistakes', {
    id: randomUUID(),
    ownerId: env.teacherId,
    questionResultId: qrReturnedWrong.id,
    title: '含参一元二次方程判别式',
    stemLatex: '方程 $mx^2 + 2x - 1 = 0$ 有两个不等实根，求 $m$ 范围。',
    studentWrongLatex: '$m > -1$',
    analysisLatex: '需 $m \\ne 0$ 且 $\\Delta > 0$。',
    normalizedText: normalizeLatexForSearch('含参一元二次方程判别式'),
    embedding: localTextEmbedding1536('含参一元二次方程判别式'),
    embeddingSpace: LOCAL_EMBEDDING_SPACE,
    createdAt: '2026-05-02T09:35:00.000Z',
    updatedAt: '2026-05-02T09:35:00.000Z',
  });
  // 发还同步到学生名下的错题记录（学生已提交订正并通过 AI 复批标为已掌握）
  await env.db.put('mistakes', {
    id: randomUUID(),
    ownerId: env.studentId,
    questionResultId: qrReturnedWrong.id,
    title: '含参一元二次方程判别式',
    stemLatex: '方程 $mx^2 + 2x - 1 = 0$ 有两个不等实根，求 $m$ 范围。',
    studentWrongLatex: '$m > -1$',
    mastered: true,
    corrections: [
      {
        createdAt: '2026-05-02T12:00:00.000Z',
        answer: '$m > -1$ 且 $m \\ne 0$',
        note: '记住检查二次项系数非零',
        aiReview: {
          verdict: 'correct',
          summary: '条件完整，订正正确。',
          missingPoints: [],
          suggestMastered: true,
          model: 'mock-vision-v1',
          checkedAt: '2026-05-02T12:01:00.000Z',
        },
      },
    ],
    createdAt: '2026-05-02T10:00:00.000Z',
    updatedAt: '2026-05-02T12:01:00.000Z',
  });

  // 3. 隔离干扰数据：
  // 3a. 教师 2 物理班 (cls2) 的同学生错题 —— 绝不可泄露给教师 1 的 cls1！
  const batchT2 = await env.db.put('batches', {
    id: randomUUID(),
    ownerId: env.teacher2Id,
    classId: cls2.id,
    title: '物理力学随堂测（他师保密）',
    createdAt: '2026-05-03T08:00:00.000Z',
  });
  const subT2 = await env.db.put('submissions', {
    id: randomUUID(),
    batchId: batchT2.id,
    studentId: env.studentId,
    label: 'student_ai_1',
    sourceFiles: [{ key: 's/p1.png', mime: 'image/png', name: 'p1.png', bytes: 128 }],
    status: 'done',
    createdAt: '2026-05-03T08:10:00.000Z',
    updatedAt: '2026-05-03T08:10:00.000Z',
  });
  const qrT2 = await env.db.put('questionResults', {
    id: randomUUID(),
    submissionId: subT2.id,
    questionNo: '1',
    orderIndex: 0,
    page: 1,
    verdict: 'wrong',
    status: 'ok',
    score: 0,
    maxScore: 5,
    studentAnswerLatex: '摩擦力方向画反',
    comment: '物理保密题',
    updatedAt: '2026-05-03T08:20:00.000Z',
  });
  await env.db.put('mistakes', {
    id: randomUUID(),
    ownerId: env.teacher2Id,
    questionResultId: qrT2.id,
    title: '物理保密错题',
    stemLatex: '斜面静摩擦力方向判断',
    createdAt: '2026-05-03T08:25:00.000Z',
    updatedAt: '2026-05-03T08:25:00.000Z',
  });

  // 3b. 教师 1 另一个班级 (cls1Other) 的同学生错题 —— 查 cls1 时绝不可混入 cls1Other！
  const batchOtherClass = await env.db.put('batches', {
    id: randomUUID(),
    ownerId: env.teacherId,
    classId: cls1Other.id,
    title: '4 班单独加练',
    createdAt: '2026-05-03T09:00:00.000Z',
  });
  const subOtherClass = await env.db.put('submissions', {
    id: randomUUID(),
    batchId: batchOtherClass.id,
    studentId: env.studentId,
    label: 'student_ai_1',
    sourceFiles: [{ key: 's/p1.png', mime: 'image/png', name: 'p1.png', bytes: 128 }],
    status: 'done',
    createdAt: '2026-05-03T09:10:00.000Z',
    updatedAt: '2026-05-03T09:10:00.000Z',
  });
  await env.db.put('questionResults', {
    id: randomUUID(),
    submissionId: subOtherClass.id,
    questionNo: '2',
    orderIndex: 0,
    page: 1,
    verdict: 'wrong',
    status: 'ok',
    score: 0,
    maxScore: 5,
    studentAnswerLatex: '4班错解',
    comment: '4班批注',
    updatedAt: '2026-05-03T09:20:00.000Z',
  });

  // 3c. 学生自己在外部私自录入的个人错题 —— 绝不可泄露给教师！
  await env.db.put('mistakes', {
    id: randomUUID(),
    ownerId: env.studentId,
    questionResultId: null,
    title: '学生私密自录课外题',
    stemLatex: '课外奥数私密练习题',
    createdAt: '2026-05-03T10:00:00.000Z',
    updatedAt: '2026-05-03T10:00:00.000Z',
  });

  // 4. 教师 1 正常聚合查询 cls1 下的 student1 错题档案
  const resT1 = await reqTeacher1('GET', `/classes/${cls1.id}/students/${env.studentId}/mistakes`);
  expect(resT1.statusCode).toBe(200);
  const bodyT1 = resT1.json() as {
    classId: string;
    className: string;
    studentId: string;
    studentUsername: string;
    summary: {
      totalCount: number;
      returnedCount: number;
      correctedCount: number;
      pendingCount: number;
      masteredCount: number;
    };
    items: Array<{
      questionResultId: string;
      title: string;
      returned: boolean;
      studentCorrected: boolean;
      studentMastered: boolean;
      correctionCount: number;
      latestAiVerdict: string | null;
      latestAiSummary: string | null;
      latestCorrectionNote: string | null;
      figureImageUrl: string | null;
      batchTitle: string;
    }>;
  };
  expect(bodyT1.classId).toBe(cls1.id);
  expect(bodyT1.studentUsername).toBe('student_ai_1');
  expect(bodyT1.summary).toEqual({
    totalCount: 2,
    returnedCount: 1,
    correctedCount: 1,
    pendingCount: 1,
    masteredCount: 1,
  });
  expect(bodyT1.items.map((x) => x.questionResultId)).toEqual([
    qrReturnedWrong.id,
    qrUnreturnedWrong.id,
  ]);
  expect(bodyT1.items[0]).toMatchObject({
    title: '含参一元二次方程判别式',
    returned: true,
    studentCorrected: true,
    studentMastered: true,
    correctionCount: 1,
    latestAiVerdict: 'correct',
    latestAiSummary: '条件完整，订正正确。',
    latestCorrectionNote: '记住检查二次项系数非零',
  });
  expect(bodyT1.items[1]).toMatchObject({
    title: '二次函数顶点配方',
    returned: false,
    studentCorrected: false,
    studentMastered: false,
    correctionCount: 0,
    figureImageUrl: `/api/mistakes/${encodeURIComponent(teacherMistake1.id)}/figure?v=${encodeURIComponent(teacherMistake1.figureImageKey!)}`,
  });
  // 严格隐私隔离：零泄露教师 2、4 班或学生自录错题
  expect(JSON.stringify(bodyT1)).not.toContain('物理');
  expect(JSON.stringify(bodyT1)).not.toContain('4 班');
  expect(JSON.stringify(bodyT1)).not.toContain('私密');

  // 5. 管理员跨教师查看 cls1 下的 student1 错题档案 -> 返回同样 2 条（绝非空列表！）
  const resAdmin = await reqAdmin('GET', `/classes/${cls1.id}/students/${env.studentId}/mistakes`);
  expect(resAdmin.statusCode).toBe(200);
  expect((resAdmin.json() as typeof bodyT1).summary.totalCount).toBe(2);
  expect((resAdmin.json() as typeof bodyT1).items.map((x) => x.questionResultId)).toEqual([
    qrReturnedWrong.id,
    qrUnreturnedWrong.id,
  ]);

  // 6. 非本班学生返回 404
  const resNotMember = await reqTeacher1(
    'GET',
    `/classes/${cls1.id}/students/${env.student2Id}/mistakes`,
  );
  expect(resNotMember.statusCode).toBe(404);

  // 7. 他师越权访问教师 1 班级返回 403
  const resForbidden = await reqTeacher2(
    'GET',
    `/classes/${cls1.id}/students/${env.studentId}/mistakes`,
  );
  expect(resForbidden.statusCode).toBe(403);

  // 8. 教师 2 查自己物理班 (cls2) 仅看到物理题，绝不泄露教师 1 的数学题
  const resT2 = await reqTeacher2('GET', `/classes/${cls2.id}/students/${env.studentId}/mistakes`);
  expect(resT2.statusCode).toBe(200);
  const bodyT2 = resT2.json() as typeof bodyT1;
  expect(bodyT2.summary.totalCount).toBe(1);
  expect(bodyT2.items[0].questionResultId).toBe(qrT2.id);
  expect(JSON.stringify(bodyT2)).not.toContain('二次函数');

  // 9. GET /api/mistakes & POST /api/mistakes/search 补齐 source.classId / className / studentId 且支持按班/按学生筛选与管理员跨教师筛选
  const listByClassAndStudent = await reqTeacher1(
    'GET',
    `/mistakes?classId=${cls1.id}&studentId=${env.studentId}`,
  );
  expect(listByClassAndStudent.statusCode).toBe(200);
  const enrichedList = listByClassAndStudent.json() as Array<{
    id: string;
    source: { classId?: string; className?: string; studentId?: string } | null;
  }>;
  expect(enrichedList).toHaveLength(2);
  expect(enrichedList.every((m) => m.source?.classId === cls1.id)).toBe(true);
  expect(enrichedList.every((m) => m.source?.className === cls1.name)).toBe(true);
  expect(enrichedList.every((m) => m.source?.studentId === env.studentId)).toBe(true);

  const searchByClass = await reqAdmin('POST', '/mistakes/search', {
    q: '抛物线 顶点坐标',
    mode: 'hybrid',
    classId: cls1.id,
    studentId: env.studentId,
    limit: 10,
  });
  expect(searchByClass.statusCode).toBe(200);
  const searchRows = searchByClass.json() as Array<{
    id: string;
    source: { classId?: string; studentId?: string } | null;
    matchMeta?: { score: number; label: string };
  }>;
  expect(searchRows.length).toBeGreaterThanOrEqual(1);
  expect(searchRows[0].id).toBe(teacherMistake1.id);
  expect(searchRows[0].source?.classId).toBe(cls1.id);
  expect(searchRows[0].matchMeta?.score).toBeGreaterThan(0);

  // 10. 检索下推回归：在另一班级灌入 120 条同关键词高分干扰错题后，按 cls1 / studentId 检索绝不发生先截断后过滤假零
  const batchDistractor = await env.db.put('batches', {
    id: randomUUID(),
    ownerId: env.teacherId,
    classId: cls1Other.id,
    title: '4 班大量抛物线干扰批次',
    createdAt: '2026-05-04T08:00:00.000Z',
  });
  const subDistractor = await env.db.put('submissions', {
    id: randomUUID(),
    batchId: batchDistractor.id,
    studentId: env.student2Id,
    label: 'student_ai_2',
    sourceFiles: [{ key: 's/p1.png', mime: 'image/png', name: 'p1.png', bytes: 128 }],
    status: 'done',
    createdAt: '2026-05-04T08:10:00.000Z',
    updatedAt: '2026-05-04T08:10:00.000Z',
  });
  for (let i = 0; i < 120; i++) {
    const qrD = await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: subDistractor.id,
      questionNo: String(i + 1),
      orderIndex: i,
      page: 1,
      verdict: 'wrong',
      status: 'ok',
      score: 0,
      maxScore: 5,
      studentAnswerLatex: '错',
      comment: '干扰',
      updatedAt: '2026-05-04T08:20:00.000Z',
    });
    await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.teacherId,
      questionResultId: qrD.id,
      title: `抛物线顶点坐标干扰题 ${i + 1}`,
      stemLatex: '抛物线 顶点坐标 y = x^2 - 2x + 3 抛物线 顶点坐标',
      normalizedText: normalizeLatexForSearch('抛物线 顶点坐标 y = x^2 - 2x + 3 抛物线 顶点坐标'),
      embedding: localTextEmbedding1536('抛物线 顶点坐标 y = x^2 - 2x + 3'),
      embeddingSpace: LOCAL_EMBEDDING_SPACE,
      createdAt: '2026-05-04T08:25:00.000Z',
      updatedAt: '2026-05-04T08:25:00.000Z',
    });
  }

  const pushdownPost = await reqTeacher1('POST', '/mistakes/search', {
    q: '抛物线 顶点坐标',
    mode: 'hybrid',
    classId: cls1.id,
    studentId: env.studentId,
    limit: 5,
  });
  expect(pushdownPost.statusCode).toBe(200);
  const pushdownPostRows = pushdownPost.json() as Array<{ id: string; source: { classId?: string; studentId?: string } | null }>;
  expect(pushdownPostRows.map((x) => x.id)).toContain(teacherMistake1.id);
  expect(pushdownPostRows.every((x) => x.source?.classId === cls1.id && x.source?.studentId === env.studentId)).toBe(true);

  const pushdownGet = await reqTeacher1(
    'GET',
    `/mistakes?q=${encodeURIComponent('抛物线 顶点坐标')}&classId=${cls1.id}&studentId=${env.studentId}`,
  );
  expect(pushdownGet.statusCode).toBe(200);
  const pushdownGetRows = pushdownGet.json() as Array<{ id: string; source: { classId?: string; studentId?: string } | null }>;
  expect(pushdownGetRows.map((x) => x.id)).toContain(teacherMistake1.id);
  expect(pushdownGetRows.every((x) => x.source?.classId === cls1.id && x.source?.studentId === env.studentId)).toBe(true);

  // 11. POST /api/mistakes/search-by-image 透传 classId/studentId 且支持管理员跨师查班（不被 120 条他班干扰截断）
  const adminImgSearch = await reqAdmin('POST', '/mistakes/search-by-image', {
    imageData: REAL_PNG_BYTES.toString('base64'),
    imageMime: 'image/png',
    classId: cls1.id,
    studentId: env.studentId,
    limit: 5,
  });
  expect(adminImgSearch.statusCode).toBe(200);
  const adminImgBody = adminImgSearch.json() as {
    extractedSummary: string;
    items: Array<{ id: string; source: { classId?: string; studentId?: string } | null }>;
  };
  expect(adminImgBody.extractedSummary).toBe('求抛物线顶点坐标');
  expect(adminImgBody.items.map((x) => x.id)).toContain(teacherMistake1.id);
  expect(adminImgBody.items.every((x) => x.source?.classId === cls1.id && x.source?.studentId === env.studentId)).toBe(true);

  // 12. GET /api/mistakes/overview：按目标教师汇总总题数/高频数与班级学生选项，支持管理员跨师查班且拦截越权教师
  const ownerOverview = await reqTeacher1('GET', `/mistakes/overview?classId=${cls1.id}`);
  expect(ownerOverview.statusCode).toBe(200);
  const ownerOverviewBody = ownerOverview.json() as {
    total: number;
    highFrequency: number;
    students: Array<{ value: string; label: string }>;
  };
  expect(ownerOverviewBody.total).toBeGreaterThanOrEqual(1);
  expect(ownerOverviewBody.students.some((s) => s.value === env.studentId)).toBe(true);

  const adminOverview = await reqAdmin('GET', `/mistakes/overview?classId=${cls1.id}`);
  expect(adminOverview.statusCode).toBe(200);
  expect(adminOverview.json()).toEqual(ownerOverviewBody);

  const otherTeacherOverview = await reqTeacher2('GET', `/mistakes/overview?classId=${cls1.id}`);
  expect(otherTeacherOverview.statusCode).toBe(403);

  await env.app.close();
});
