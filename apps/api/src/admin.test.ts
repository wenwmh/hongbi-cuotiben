import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { hashPassword, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { DEFAULT_BRAND_CONFIG } from '@hongbi/schema';
import { LocalEvents, Workflow } from '@hongbi/worker';
import type { Job } from '@hongbi/worker';
import { buildApi } from './index.js';

const ORIGIN = 'https://tiji.test';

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
  const box = new SecretBox('cc'.repeat(32));

  let hintMeta = {
    callId: 'aux-hint-call-1',
    model: 'stub-hint-model',
    durationMs: 420,
    inputTokens: 600,
    outputTokens: 350,
    costUsd: 0.0045,
  };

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
    resolveModel: async () => ({
      provider: 'stub',
      model: 'stub',
      key: 'unused',
      baseUrl: 'https://test.invalid',
      api: 'openai-completions',
      admin: false,
      inputCost: 0,
      outputCost: 0,
      embeddingModel: 'stub',
    }),
    client: () => async (req) => {
      req.onMeta?.(hintMeta);
      return {
        hint: '先检查等式两边同时移项后的符号变化。',
        stepStatus: 'guidance',
        nextPrompt: '写出移项后的方程',
      };
    },
    embed: async () => [1, ...Array(1535).fill(0)],
  });

  const enqueue = vi.fn(async (job: Job) => {
    jobs.push(job);
  });

  const app = await buildApi({
    workflow: wf,
    dispatcher: { enqueue },
    box,
    origin: ORIGIN,
  });

  const makeRequester = (cookie?: string): RequestFn => async (method, path, payload) =>
    app.inject({
      method,
      url: '/api/v2' + path,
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
    createdAt = '2026-04-01T00:00:00.000Z',
  ) => {
    const password = `Pass_${username}_123456!`;
    await db.put('users', {
      id,
      username,
      role,
      passwordHash: await hashPassword(password),
      prefs: {},
      disabled: false,
      createdAt,
    });
    const loginRes = await makeRequester()('POST', '/auth/login', { username, password });
    expect(loginRes.statusCode).toBe(200);
    return makeRequester('hongbi_session=' + loginRes.cookies[0].value);
  };

  const adminReq = await createAndLogin('u-admin-1', 'admin_main', 'admin', '2026-04-01T08:00:00.000Z');
  const teacherReq = await createAndLogin('u-teacher-1', 'teacher_lin', 'teacher', '2026-04-01T09:00:00.000Z');
  const studentReq = await createAndLogin('u-student-1', 'student_ming', 'student', '2026-04-01T10:00:00.000Z');

  return {
    db,
    app,
    box,
    adminReq,
    teacherReq,
    studentReq,
    anonReq: makeRequester(),
    setHintMeta: (next: typeof hintMeta) => {
      hintMeta = next;
    },
  };
}

let f: Awaited<ReturnType<typeof fixture>>;
const savedBrandEnv: Record<string, string | undefined> = {};
const BRAND_ENV_KEYS = ['APP_BRAND_NAME', 'APP_BRAND_MARK', 'APP_BRAND_SLOGAN', 'APP_BRAND_SUBTITLE'] as const;

beforeEach(async () => {
  for (const key of BRAND_ENV_KEYS) {
    savedBrandEnv[key] = process.env[key];
    delete process.env[key];
  }
  f = await fixture();
});

afterEach(async () => {
  for (const key of BRAND_ENV_KEYS) {
    if (savedBrandEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedBrandEnv[key];
  }
  await f.app.close();
  vi.restoreAllMocks();
});

it('enforces 401 for unauthenticated requests and 403 for teacher/student on all admin portal read endpoints', async () => {
  const { anonReq, teacherReq, studentReq } = f;
  const endpoints = ['/admin/overview', '/admin/classes', '/admin/engines'] as const;

  for (const path of endpoints) {
    expect((await anonReq('GET', path)).statusCode).toBe(401);
    expect((await teacherReq('GET', path)).statusCode).toBe(403);
    expect((await studentReq('GET', path)).statusCode).toBe(403);
  }
});

it('aggregates users, engines, teaching metrics, deduplicated AI usage matching /admin/users, and brand config in /admin/overview', async () => {
  const { db, box, adminReq, teacherReq } = f;
  const t0 = '2026-04-02T08:00:00.000Z';

  // Extra accounts including disabled teacher and disabled student
  await db.put('users', {
    id: 'u-teacher-2',
    username: 'teacher_wang',
    role: 'teacher',
    passwordHash: await hashPassword('DisabledTeacher123!'),
    prefs: {},
    disabled: true,
    createdAt: '2026-04-02T08:01:00.000Z',
  });
  await db.put('users', {
    id: 'u-student-2',
    username: 'student_hua',
    role: 'student',
    passwordHash: await hashPassword('ActiveStudent123!'),
    prefs: {},
    disabled: false,
    createdAt: '2026-04-02T08:02:00.000Z',
  });
  await db.put('users', {
    id: 'u-student-3',
    username: 'student_disabled',
    role: 'student',
    passwordHash: await hashPassword('DisabledStudent123!'),
    prefs: {},
    disabled: true,
    createdAt: '2026-04-02T08:03:00.000Z',
  });

  // Providers: 2 shared + 1 private across 3 API kinds
  await db.put('providers', {
    id: 'p-1',
    ownerId: 'u-admin-1',
    name: '共享 OpenAI',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.example/v1',
    model: 'gpt-5',
    thinking: 'medium',
    embeddingModel: 'text-embedding-3-small',
    shared: true,
    inputCost: 1,
    outputCost: 2,
    encryptedKey: box.seal('sk-secret-openai-1', 'p-1'),
    createdAt: '2026-04-02T09:00:00.000Z',
  });
  await db.put('providers', {
    id: 'p-2',
    ownerId: 'u-admin-1',
    name: '共享 Anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.example',
    model: 'claude-sonnet-4-6',
    thinking: 'low',
    embeddingModel: null,
    shared: true,
    inputCost: 3,
    outputCost: 15,
    encryptedKey: box.seal('sk-secret-anthropic-2', 'p-2'),
    createdAt: '2026-04-02T09:10:00.000Z',
  });
  await db.put('providers', {
    id: 'p-3',
    ownerId: 'u-teacher-1',
    name: '教师私有 OpenAI',
    api: 'openai-completions',
    baseUrl: 'https://api.private.example/v1',
    model: 'gpt-4.1',
    thinking: 'off',
    embeddingModel: null,
    shared: false,
    inputCost: 2,
    outputCost: 8,
    encryptedKey: box.seal('sk-secret-private-3', 'p-3'),
    createdAt: '2026-04-02T09:20:00.000Z',
  });

  // Teaching entities
  await db.put('classes', {
    id: 'c-1',
    ownerId: 'u-teacher-1',
    name: '高一（1）班',
    code: '111222',
    createdAt: t0,
  });
  await db.put('classes', {
    id: 'c-2',
    ownerId: 'u-teacher-2',
    name: '高一（2）班',
    code: '333444',
    createdAt: t0,
  });
  await db.put('papers', {
    id: 'paper-1',
    ownerId: 'u-teacher-1',
    title: '月考数学卷',
    sourceFiles: [{ key: 'p1.pdf', mime: 'application/pdf', name: 'p1.pdf', bytes: 1024 }],
    createdAt: t0,
    updatedAt: t0,
  });
  await db.put('batches', {
    id: 'b-1',
    ownerId: 'u-teacher-1',
    title: '批次 A',
    classId: 'c-1',
    createdAt: t0,
  });
  await db.put('batches', {
    id: 'b-2',
    ownerId: 'u-admin-1',
    title: '批次 B',
    createdAt: t0,
  });
  await db.put('assignments', {
    id: 'a-1',
    ownerId: 'u-teacher-1',
    classId: 'c-1',
    batchId: 'b-1',
    title: '第一次作业',
    createdAt: t0,
    updatedAt: t0,
  });
  await db.put('submissions', {
    id: 'sub-1',
    batchId: 'b-1',
    label: '学生答卷 1',
    sourceFiles: [{ key: 's1.pdf', mime: 'application/pdf', name: 's1.pdf', bytes: 2048 }],
    status: 'done',
    createdAt: t0,
    updatedAt: t0,
  });
  await db.put('submissions', {
    id: 'sub-2',
    batchId: 'b-2',
    label: '学生答卷 2',
    sourceFiles: [{ key: 's2.pdf', mime: 'application/pdf', name: 's2.pdf', bytes: 2048 }],
    status: 'done',
    createdAt: t0,
    updatedAt: t0,
  });

  // Question results with shared callId, overlapping extraCalls, and legacy dedup
  await db.put('questionResults', {
    id: 'qr-1',
    submissionId: 'sub-1',
    orderIndex: 0,
    questionNo: '1',
    verdict: 'wrong',
    score: 0,
    maxScore: 5,
    status: 'ok',
    aiMeta: {
      callId: 'call-shared-1',
      model: 'gpt-5',
      durationMs: 1000,
      inputTokens: 500,
      outputTokens: 200,
      costUsd: 0.01,
      extraCalls: [
        { callId: 'call-extra-1', durationMs: 300, inputTokens: 100, outputTokens: 50, costUsd: 0.002 },
      ],
    },
    updatedAt: t0,
  });
  // Shares call-shared-1 and call-extra-1 -> MUST NOT double count
  await db.put('questionResults', {
    id: 'qr-2',
    submissionId: 'sub-1',
    orderIndex: 1,
    questionNo: '2',
    verdict: 'correct',
    score: 5,
    maxScore: 5,
    status: 'ok',
    aiMeta: {
      callId: 'call-shared-1',
      model: 'gpt-5',
      durationMs: 1000,
      inputTokens: 500,
      outputTokens: 200,
      costUsd: 0.01,
      extraCalls: [
        { callId: 'call-extra-1', durationMs: 300, inputTokens: 100, outputTokens: 50, costUsd: 0.002 },
        { callId: 'call-extra-2', durationMs: 250, inputTokens: 200, outputTokens: 100, costUsd: 0.003 },
      ],
    },
    updatedAt: t0,
  });
  // Legacy aiMeta without callId duplicated across two questions in sub-2 -> count once
  const legacyMeta = {
    model: 'legacy-model',
    durationMs: 800,
    inputTokens: 400,
    outputTokens: 100,
    costUsd: 0.005,
  };
  await db.put('questionResults', {
    id: 'qr-3',
    submissionId: 'sub-2',
    orderIndex: 0,
    questionNo: '1',
    verdict: 'correct',
    score: 5,
    maxScore: 5,
    status: 'ok',
    aiMeta: legacyMeta,
    updatedAt: t0,
  });
  await db.put('questionResults', {
    id: 'qr-4',
    submissionId: 'sub-2',
    orderIndex: 1,
    questionNo: '2',
    verdict: 'correct',
    score: 5,
    maxScore: 5,
    status: 'ok',
    aiMeta: legacyMeta,
    updatedAt: t0,
  });

  // Mistake + hint call to exercise auxAiUsageByUser (950 tokens, 0.0045 USD for u-teacher-1)
  await db.put('mistakes', {
    id: 'm-1',
    ownerId: 'u-teacher-1',
    title: '二次函数错题',
    stemLatex: '解方程 $x^2 - 4 = 0$',
    studentWrongLatex: '$x = 2$',
    analysisLatex: '漏掉了负根 $x = -2$',
    createdAt: t0,
    updatedAt: t0,
  });
  const hintRes = await teacherReq('POST', '/mistakes/m-1/hint', { level: 1 });
  expect(hintRes.statusCode).toBe(200);

  // Also test custom brand env pickup
  process.env.APP_BRAND_NAME = '青岚教研平台';
  process.env.APP_BRAND_MARK = '青';

  const overviewRes = await adminReq('GET', '/admin/overview');
  expect(overviewRes.statusCode).toBe(200);
  const overview = overviewRes.json();

  expect(overview.users).toEqual({
    total: 6,
    admins: 1,
    teachers: 2,
    students: 3,
    active: 4,
    disabled: 2,
  });
  expect(overview.engines).toEqual({
    total: 3,
    shared: 2,
    private: 1,
    byKind: {
      'openai-completions': 2,
      'anthropic-messages': 1,
    },
  });
  expect(overview.teaching).toEqual({
    classes: 2,
    papers: 1,
    batches: 2,
    assignments: 1,
    submissions: 2,
    mistakes: 1,
  });

  // Expected deduplicated usage:
  // sub-1 (u-teacher-1): call-shared-1 (700, 0.01) + call-extra-1 (150, 0.002) + call-extra-2 (300, 0.003) = 1150, 0.015
  // sub-2 (u-admin-1): legacyMeta once (500, 0.005)
  // aux (u-teacher-1): aux-hint-call-1 (950, 0.0045)
  // Grand total = 2600 tokens, 0.0245 USD
  expect(overview.usage.totalTokens).toBe(2600);
  expect(overview.usage.estimatedCostUsd).toBeCloseTo(0.0245, 10);

  // Strictly equals sum across GET /api/v2/admin/users
  const adminUsersRes = await adminReq('GET', '/admin/users');
  expect(adminUsersRes.statusCode).toBe(200);
  const adminUsers = adminUsersRes.json() as Array<{
    id: string;
    stats: { totalTokens: number; estimatedCostUsd: number };
  }>;
  const sumTokens = adminUsers.reduce((acc, u) => acc + u.stats.totalTokens, 0);
  const sumCost = adminUsers.reduce((acc, u) => acc + u.stats.estimatedCostUsd, 0);
  expect(overview.usage.totalTokens).toBe(sumTokens);
  expect(overview.usage.estimatedCostUsd).toBe(sumCost);

  expect(overview.brand).toEqual({
    ...DEFAULT_BRAND_CONFIG,
    name: '青岚教研平台',
    mark: '青',
  });
});

it('lists all classes across multiple teachers with accurate roster and assignment counts sorted by createdAt desc', async () => {
  const { db, adminReq } = f;

  await db.put('users', {
    id: 'u-teacher-2',
    username: 'teacher_zhao',
    role: 'teacher',
    passwordHash: await hashPassword('TeacherZhao1234!'),
    prefs: {},
    disabled: false,
    createdAt: '2026-04-01T11:00:00.000Z',
  });
  await db.put('users', {
    id: 'u-student-2',
    username: 'student_li',
    role: 'student',
    passwordHash: await hashPassword('StudentLi123456!'),
    prefs: {},
    disabled: false,
    createdAt: '2026-04-01T11:05:00.000Z',
  });

  // 3 classes across multiple teachers: oldest (teacher_lin), middle (teacher_zhao), newest (admin_main)
  await db.put('classes', {
    id: 'cls-old',
    ownerId: 'u-teacher-1',
    name: '高一（1）班',
    code: '100001',
    createdAt: '2026-04-01T12:00:00.000Z',
  });
  await db.put('classes', {
    id: 'cls-mid',
    ownerId: 'u-teacher-2',
    name: '高二（3）班',
    code: '200002',
    createdAt: '2026-04-03T12:00:00.000Z',
  });
  await db.put('classes', {
    id: 'cls-new',
    ownerId: 'u-admin-1',
    name: '竞赛实验班',
    code: '300003',
    createdAt: '2026-04-05T12:00:00.000Z',
  });

  // Memberships: 2 students in cls-old, 1 in cls-mid, 0 in cls-new
  await db.put('memberships', {
    id: 'mem-1',
    classId: 'cls-old',
    studentId: 'u-student-1',
    joinedAt: '2026-04-01T12:10:00.000Z',
  });
  await db.put('memberships', {
    id: 'mem-2',
    classId: 'cls-old',
    studentId: 'u-student-2',
    joinedAt: '2026-04-01T12:15:00.000Z',
  });
  await db.put('memberships', {
    id: 'mem-3',
    classId: 'cls-mid',
    studentId: 'u-student-1',
    joinedAt: '2026-04-03T12:10:00.000Z',
  });

  // Batches + Assignments: 2 assignments for cls-old, 1 for cls-mid
  const t = '2026-04-04T08:00:00.000Z';
  await db.put('batches', { id: 'b-a1', ownerId: 'u-teacher-1', title: 'B1', classId: 'cls-old', createdAt: t });
  await db.put('batches', { id: 'b-a2', ownerId: 'u-teacher-1', title: 'B2', classId: 'cls-old', createdAt: t });
  await db.put('batches', { id: 'b-a3', ownerId: 'u-teacher-2', title: 'B3', classId: 'cls-mid', createdAt: t });

  await db.put('assignments', {
    id: 'asgn-1',
    ownerId: 'u-teacher-1',
    classId: 'cls-old',
    batchId: 'b-a1',
    title: '作业一',
    createdAt: t,
    updatedAt: t,
  });
  await db.put('assignments', {
    id: 'asgn-2',
    ownerId: 'u-teacher-1',
    classId: 'cls-old',
    batchId: 'b-a2',
    title: '作业二',
    createdAt: t,
    updatedAt: t,
  });
  await db.put('assignments', {
    id: 'asgn-3',
    ownerId: 'u-teacher-2',
    classId: 'cls-mid',
    batchId: 'b-a3',
    title: '作业三',
    createdAt: t,
    updatedAt: t,
  });

  // Assignment submissions covering all 4 valid states for cls-old (4 submitted, 1 returned) and 1 graded for cls-mid
  const states = ['submitted', 'grading', 'graded', 'returned'] as const;
  for (let i = 0; i < states.length; i++) {
    await db.put('assignmentSubmissions', {
      id: `asub-old-${i}`,
      assignmentId: i < 2 ? 'asgn-1' : 'asgn-2',
      studentId: i % 2 === 0 ? 'u-student-1' : 'u-student-2',
      state: states[i],
      submittedAt: t,
      returnedAt: states[i] === 'returned' ? t : null,
      updatedAt: t,
    });
  }
  await db.put('assignmentSubmissions', {
    id: 'asub-mid-1',
    assignmentId: 'asgn-3',
    studentId: 'u-student-1',
    state: 'returned',
    submittedAt: t,
    returnedAt: t,
    updatedAt: t,
  });

  const res = await adminReq('GET', '/admin/classes');
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual([
    {
      id: 'cls-new',
      name: '竞赛实验班',
      code: '300003',
      ownerId: 'u-admin-1',
      ownerUsername: 'admin_main',
      studentCount: 0,
      assignmentCount: 0,
      submittedCount: 0,
      returnedCount: 0,
      createdAt: '2026-04-05T12:00:00.000Z',
    },
    {
      id: 'cls-mid',
      name: '高二（3）班',
      code: '200002',
      ownerId: 'u-teacher-2',
      ownerUsername: 'teacher_zhao',
      studentCount: 1,
      assignmentCount: 1,
      submittedCount: 1,
      returnedCount: 1,
      createdAt: '2026-04-03T12:00:00.000Z',
    },
    {
      id: 'cls-old',
      name: '高一（1）班',
      code: '100001',
      ownerId: 'u-teacher-1',
      ownerUsername: 'teacher_lin',
      studentCount: 2,
      assignmentCount: 2,
      submittedCount: 4,
      returnedCount: 1,
      createdAt: '2026-04-01T12:00:00.000Z',
    },
  ]);

  // Verify ownerUsername falls back to null if owner user row is missing during lookup
  const origList = db.list.bind(db);
  vi.spyOn(db, 'list').mockImplementation(((entity: Parameters<typeof db.list>[0], where?: unknown) => {
    if (entity === 'users') {
      return origList('users').then((list) => list.filter((u) => u.id !== 'u-teacher-2'));
    }
    return origList(entity, where as never);
  }) as typeof db.list);
  const resWithMissingOwner = await adminReq('GET', '/admin/classes');
  expect(resWithMissingOwner.statusCode).toBe(200);
  expect(
    (resWithMissingOwner.json() as Array<{ id: string; ownerUsername: string | null }>).find(
      (c) => c.id === 'cls-mid',
    )?.ownerUsername,
  ).toBeNull();
});

it('lists all shared and private engines sorted by shared desc then createdAt desc without leaking keys', async () => {
  const { db, box, adminReq } = f;

  const plainKeys = [
    'sk-live-shared-old-secret-9991',
    'sk-live-shared-new-secret-9992',
    'sk-live-private-new-secret-9993',
    'sk-live-private-old-secret-9994',
  ];
  const sealed = [
    box.seal(plainKeys[0], 'eng-shared-old'),
    box.seal(plainKeys[1], 'eng-shared-new'),
    box.seal(plainKeys[2], 'eng-private-new'),
    box.seal(plainKeys[3], 'eng-private-old'),
  ];

  await db.put('providers', {
    id: 'eng-private-old',
    ownerId: 'u-teacher-1',
    name: '私有旧引擎',
    api: 'openai-completions',
    baseUrl: 'https://private-old.example/v1',
    model: 'gpt-4o',
    thinking: 'off',
    embeddingModel: null,
    shared: false,
    inputCost: 1,
    outputCost: 3,
    encryptedKey: sealed[3],
    createdAt: '2026-04-01T10:00:00.000Z',
  });
  await db.put('providers', {
    id: 'eng-shared-old',
    ownerId: 'u-admin-1',
    name: '共享旧引擎',
    api: 'anthropic-messages',
    baseUrl: 'https://shared-old.example',
    model: 'claude-sonnet-4-6',
    thinking: 'low',
    embeddingModel: null,
    shared: true,
    inputCost: 3,
    outputCost: 15,
    encryptedKey: sealed[0],
    createdAt: '2026-04-02T10:00:00.000Z',
  });
  await db.put('users', {
    id: 'u-teacher-3',
    username: 'teacher_chen',
    role: 'teacher',
    passwordHash: await hashPassword('TeacherChen1234!'),
    prefs: {},
    disabled: false,
    createdAt: '2026-04-01T11:30:00.000Z',
  });
  await db.put('providers', {
    id: 'eng-private-new',
    ownerId: 'u-teacher-3',
    name: '私有新引擎',
    api: 'google-generative-ai',
    baseUrl: 'https://private-new.example/v1beta',
    model: 'gemini-2.5-pro',
    thinking: 'high',
    embeddingModel: null,
    shared: false,
    inputCost: 1.25,
    outputCost: 10,
    encryptedKey: sealed[2],
    createdAt: '2026-04-04T10:00:00.000Z',
  });
  await db.put('providers', {
    id: 'eng-shared-new',
    ownerId: 'u-admin-1',
    name: '共享新引擎',
    api: 'openai-responses',
    baseUrl: 'https://shared-new.example/v1',
    model: 'gpt-5.4',
    thinking: 'medium',
    embeddingModel: 'text-embedding-3-large',
    shared: true,
    inputCost: 2,
    outputCost: 8,
    encryptedKey: sealed[1],
    createdAt: '2026-04-03T10:00:00.000Z',
  });

  const res = await adminReq('GET', '/admin/engines');
  expect(res.statusCode).toBe(200);
  const rawBody = res.body;
  const engines = res.json() as Array<Record<string, unknown>>;

  expect(engines.map((e) => e.id)).toEqual([
    'eng-shared-new',
    'eng-shared-old',
    'eng-private-new',
    'eng-private-old',
  ]);
  expect(engines.map((e) => e.ownerUsername)).toEqual([
    'admin_main',
    'admin_main',
    'teacher_chen',
    'teacher_lin',
  ]);
  for (const eng of engines) {
    expect(eng.hasApiKey).toBe(true);
    expect(eng).not.toHaveProperty('encryptedKey');
    expect(eng).not.toHaveProperty('apiKey');
  }

  // Raw JSON body must never contain encryptedKey, sealed ciphertext, or plaintext API keys
  expect(rawBody).not.toContain('encryptedKey');
  for (const key of plainKeys) expect(rawBody).not.toContain(key);
  for (const cipher of sealed) expect(rawBody).not.toContain(cipher);

  // Verify ownerUsername falls back to null when owner lookup misses
  const origList = db.list.bind(db);
  vi.spyOn(db, 'list').mockImplementation(((entity: Parameters<typeof db.list>[0], where?: unknown) => {
    if (entity === 'users') {
      return origList('users').then((list) => list.filter((u) => u.id !== 'u-teacher-3'));
    }
    return origList(entity, where as never);
  }) as typeof db.list);
  const resWithMissingOwner = await adminReq('GET', '/admin/engines');
  expect(resWithMissingOwner.statusCode).toBe(200);
  expect(
    (resWithMissingOwner.json() as Array<{ id: string; ownerUsername: string | null }>).find(
      (e) => e.id === 'eng-private-new',
    )?.ownerUsername,
  ).toBeNull();
});
