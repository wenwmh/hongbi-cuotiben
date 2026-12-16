import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRepositories, migrate, pgFromEnv } from '@hongbi/db';
import type { Entity, Repositories } from '@hongbi/db';
import { hashPassword, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import { buildApi } from './index.js';

const ORIGIN = 'https://hongbi.test';
const appsToClose: Array<Awaited<ReturnType<typeof buildApi>>> = [];

afterEach(async () => {
  while (appsToClose.length) {
    await appsToClose.pop()!.close();
  }
});

function wrapLockRecorder(base: Repositories, log: Array<{ table: Entity; id: string }>): Repositories {
  const wrapRepo = (repo: Repositories): Repositories =>
    new Proxy(repo, {
      get(target, prop, receiver) {
        if (prop === 'lock') {
          return async (table: Entity, lockId: string) => {
            log.push({ table, id: lockId });
            return target.lock(table, lockId);
          };
        }
        if (prop === 'transaction') {
          return async <T,>(fn: (tx: Repositories) => Promise<T>) =>
            target.transaction((tx) => fn(wrapRepo(tx)));
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
  return wrapRepo(base);
}

async function setupHarness(db: Repositories) {
  const at = now();
  const storage = new Map<string, Buffer>();
  const workflow = new Workflow({
    db,
    py: new PyToolsClient('http://unused'),
    storage: {
      get: async (k) => {
        const v = storage.get(k);
        if (!v) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
        return v;
      },
      put: async (k, v) => {
        storage.set(k, Buffer.from(v));
      },
      delete: async (k) => {
        storage.delete(k);
      },
    },
    events: new LocalEvents(),
    resolveModel: async () => ({} as never),
    client: () => () => {
      throw new Error('Model disabled');
    },
  });

  const suffix = randomUUID().slice(0, 8);
  const pwHash = await hashPassword('Password123456!');
  const teacher = await db.put('users', {
    id: randomUUID(),
    username: `pool_del_t_${suffix}`,
    role: 'teacher',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const otherTeacher = await db.put('users', {
    id: randomUUID(),
    username: `pool_del_other_${suffix}`,
    role: 'teacher',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const student = await db.put('users', {
    id: randomUUID(),
    username: `pool_del_stu_${suffix}`,
    role: 'student',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const cls = await db.put('classes', {
    id: randomUUID(),
    ownerId: teacher.id,
    name: `删除测试班_${suffix}`,
    code: String(Math.floor(100000 + Math.random() * 900000)),
    createdAt: at,
  });
  await db.put('memberships', {
    id: randomUUID(),
    classId: cls.id,
    studentId: student.id,
    joinedAt: at,
  });

  const app = await buildApi({
    workflow,
    dispatcher: { enqueue: async () => {} },
    box: new SecretBox(Buffer.alloc(32, 7).toString('hex')),
    origin: ORIGIN,
    secureCookie: false,
    disableCatalogBackgroundSync: true,
  });
  appsToClose.push(app);

  const login = async (username: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN },
      payload: { username, password: 'Password123456!' },
    });
    expect(res.statusCode).toBe(200);
    return res.cookies.find((c) => c.name === 'hongbi_session')!.value;
  };
  const teacherCookie = await login(teacher.username);
  const otherCookie = await login(otherTeacher.username);

  const reqAs =
    (cookie: string) =>
    (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: Record<string, unknown>) =>
      app.inject({
        method,
        url: '/api' + path,
        headers: { origin: ORIGIN, cookie: `hongbi_session=${cookie}` },
        ...(payload !== undefined ? { payload } : {}),
      });

  return {
    db,
    storage,
    teacher,
    otherTeacher,
    student,
    cls,
    t: reqAs(teacherCookie),
    t2: reqAs(otherCookie),
  };
}

async function createPoolQuestion(
  t: Awaited<ReturnType<typeof setupHarness>>['t'],
  stemLatex: string,
  extra: Record<string, unknown> = {},
) {
  const res = await t('POST', '/questions', {
    poolStatus: 'verified',
    subject: '数学',
    kind: 'choice',
    defaultMaxScore: 3,
    stemLatex,
    optionsJson: ['A. 1', 'B. 2', 'C. 3', 'D. 4'],
    answerLatex: 'C',
    analysisLatex: '选 C',
    ...extra,
  });
  expect([200, 201]).toContain(res.statusCode);
  return res.json().question as { id: string; updatedAt: string; usageCount: number };
}

async function assemblePaper(
  t: Awaited<ReturnType<typeof setupHarness>>['t'],
  title: string,
  questionIds: string[],
) {
  const res = await t('POST', '/papers/assemble', {
    title,
    subject: '数学',
    items: questionIds.map((questionId, idx) => ({
      questionId,
      no: String(idx + 1),
      maxScore: 3,
    })),
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    paper: { id: string; title: string; updatedAt: string; fullLatex: string };
    questions: Array<{ id: string; questionId: string; no: string; orderIndex: number }>;
  };
}

describe('题库删除预检（delete-preview）、计数纠偏与闲置试卷联动移出（detachUnused）', () => {
  it('GET /questions 实时纠偏漂移的 usageCount，delete-preview 精确分桶并拒绝跨租户越权', async () => {
    const baseDb = new MemoryRepositories();
    const { db, teacher, cls, student, t, t2 } = await setupHarness(baseDb);

    // 1. 造 5 道题：直接可删 / 漂移计数 / 闲置卷可联动 / 历史批改拦截 / 开放作业拦截
    const qDirect = await createPoolQuestion(t, '直删题：求 $1+1$ 的值');
    const qDrifted = await createPoolQuestion(t, '计数漂移题：求 $2+2$ 的值');
    const rawDrifted = (await db.get('questions', qDrifted.id))!;
    await db.put('questions', { ...rawDrifted, usageCount: 2 });

    const qIdle = await createPoolQuestion(t, '闲置卷题目：如图 $\\odot O$ 半径为 3');
    const qSibling = await createPoolQuestion(t, '闲置卷兄弟题：计算 $3^2$');
    const idlePaper = await assemblePaper(t, '闲置练习卷', [qIdle.id, qSibling.id]);

    const qGraded = await createPoolQuestion(t, '历史批改题：解方程 $x^2=9$');
    const gradedPaper = await assemblePaper(t, '已批改期中卷', [qGraded.id]);
    const gradedBatch = await db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      paperId: gradedPaper.paper.id,
      providerId: null,
      promptTemplateId: null,
      title: '期中批改批次',
      referenceFiles: [],
      referenceText: '',
      instructions: '',
      highRes: false,
      solveBeforeGrade: false,
      recheckMode: 'off',
      published: false,
      showAnswers: false,
      createdAt: now(),
    });
    const sub = await db.put('submissions', {
      id: randomUUID(),
      batchId: gradedBatch.id,
      studentId: student.id,
      label: '张三',
      sourceFiles: [{ key: 'subs/s1.png', mime: 'image/png', name: 's1.png', bytes: 128 }],
      pageCount: 1,
      status: 'done',
      progressText: '',
      error: null,
      totalScore: 3,
      maxScore: 3,
      needsReviewCount: 0,
      createdAt: now(),
      updatedAt: now(),
    });
    await db.put('questionResults', {
      id: randomUUID(),
      submissionId: sub.id,
      paperQuestionId: gradedPaper.questions[0].id,
      paperItemId: gradedPaper.questions[0].id,
      questionId: qGraded.id,
      orderIndex: 0,
      questionNo: '1',
      page: 1,
      pages: [1],
      anchorY: 200,
      verdict: 'correct',
      score: 3,
      maxScore: 3,
      status: 'ok',
      studentAnswerLatex: 'C',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: null,
      comment: '正确',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: null,
      recheck: null,
      updatedAt: now(),
    });

    const qOpenAsgn = await createPoolQuestion(t, '开放作业题：计算 $\\frac{3}{2} + 1$');
    const openPaper = await assemblePaper(t, '期中作业卷', [qOpenAsgn.id]);
    const openBatch = await db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      paperId: openPaper.paper.id,
      providerId: null,
      promptTemplateId: null,
      title: '开放作业批次',
      referenceFiles: [],
      referenceText: '',
      instructions: '',
      highRes: false,
      solveBeforeGrade: false,
      recheckMode: 'off',
      published: false,
      showAnswers: false,
      createdAt: now(),
    });
    await db.put('assignments', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      batchId: openBatch.id,
      title: '期中卷作业',
      description: '',
      dueAt: null,
      status: 'open',
      createdAt: now(),
      updatedAt: now(),
    });

    // 验证 GET /questions 与 GET /questions/:id 实时纠偏 qDrifted.usageCount -> 0
    const listRes = await t('GET', '/questions?limit=50');
    expect(listRes.statusCode).toBe(200);
    const listedDrifted = listRes.json().items.find((row: { id: string }) => row.id === qDrifted.id);
    expect(listedDrifted.usageCount).toBe(0);

    const detailDrifted = await t('GET', `/questions/${qDrifted.id}`);
    expect(detailDrifted.statusCode).toBe(200);
    expect(detailDrifted.json().usageCount).toBe(0);

    // 跨租户 delete-preview 严格 403
    const crossRes = await t2('POST', '/questions/delete-preview', { questionIds: [qDirect.id] });
    expect(crossRes.statusCode).toBe(403);

    // delete-preview 准确分桶
    const previewRes = await t('POST', '/questions/delete-preview', {
      questionIds: [qDirect.id, qDrifted.id, qIdle.id, qGraded.id, qOpenAsgn.id],
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json() as {
      summary: { total: number; direct: number; detachable: number; blocked: number };
      items: Array<{ id: string; category: string; usageCount: number; reason: string | null }>;
    };
    expect(preview.summary).toEqual({ total: 5, direct: 2, detachable: 1, blocked: 2 });
    const byId = new Map(preview.items.map((x) => [x.id, x]));
    expect(byId.get(qDirect.id)).toMatchObject({ category: 'direct', usageCount: 0, reason: null });
    expect(byId.get(qDrifted.id)).toMatchObject({ category: 'direct', usageCount: 0, reason: null });
    expect(byId.get(qIdle.id)).toMatchObject({ category: 'detachable', usageCount: 1, reason: null });
    expect(byId.get(qGraded.id)).toMatchObject({ category: 'blocked', reason: '已有历史批改记录' });
    expect(byId.get(qOpenAsgn.id)?.category).toBe('blocked');
    expect(byId.get(qOpenAsgn.id)?.reason).toContain('开放中作业');

    // 验证 idlePaper 仍保留完整 2 题
    const idleDetail = await t('GET', `/papers/${idlePaper.paper.id}`);
    expect(idleDetail.json().questions).toHaveLength(2);
  });

  it('DELETE /questions/:id?detachUnused=true 严格遵守全局锁序、支持 412 乐观锁、联动移出闲置卷槽位并保留兄弟题 embedding，遇到历史记录/在用作业严格 409', async () => {
    const lockLog: Array<{ table: Entity; id: string }> = [];
    const baseDb = new MemoryRepositories();
    const wrappedDb = wrapLockRecorder(baseDb, lockLog);
    const { db, teacher, cls, student, t } = await setupHarness(wrappedDb);

    // 1. 闲置试卷含 2 题（带空批次以验证 batches -> papers -> questions -> ... 锁序）
    const q1 = await createPoolQuestion(t, '可移出母题：求 $2x = 8$ 的解');
    const q2 = await createPoolQuestion(t, '保留兄弟题：求 $3x = 12$ 的解');
    const paper = await assemblePaper(t, '闲置可移出卷', [q1.id, q2.id]);
    const idleBatch = await db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      paperId: paper.paper.id,
      providerId: null,
      promptTemplateId: null,
      title: '空草稿批次',
      referenceFiles: [],
      referenceText: '',
      instructions: '',
      highRes: false,
      solveBeforeGrade: false,
      recheckMode: 'off',
      published: false,
      showAnswers: false,
      createdAt: now(),
    });
    const closedAsgn = await db.put('assignments', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      batchId: idleBatch.id,
      title: '已关闭无提交作业',
      description: '',
      dueAt: null,
      status: 'closed',
      createdAt: now(),
      updatedAt: now(),
    });

    // 记录兄弟题 q2 的 embedding，确保压紧 orderIndex 时绝不被 listLite 抹空
    const siblingBefore = (await db.get('paperQuestions', paper.questions[1].id))!;
    expect(siblingBefore.embedding).not.toBeNull();

    // 默认不带 detachUnused 时仍严格返回 409（保持旧调用兼容）
    const defaultDel = await t('DELETE', `/questions/${q1.id}`);
    expect(defaultDel.statusCode).toBe(409);

    // 过期 expectedUpdatedAt 返回 412，绝不改动试卷或题库
    const staleDel = await t(
      'DELETE',
      `/questions/${q1.id}?detachUnused=true&expectedUpdatedAt=${encodeURIComponent('2020-01-01T00:00:00.000Z')}`,
    );
    expect(staleDel.statusCode).toBe(412);
    expect(await db.get('questions', q1.id)).toBeDefined();

    // 带正确 expectedUpdatedAt + detachUnused=true 成功移出槽位并永久删除母题
    const liveQ1 = (await db.get('questions', q1.id))!;
    const paperUpdatedBefore = (await db.get('papers', paper.paper.id))!.updatedAt;
    lockLog.length = 0;

    const detachRes = await t(
      'DELETE',
      `/questions/${q1.id}?detachUnused=true&expectedUpdatedAt=${encodeURIComponent(liveQ1.updatedAt)}`,
    );
    expect(detachRes.statusCode).toBe(204);

    // 验证严格全局锁序：batches -> papers -> questions -> assignments -> submissions -> paperItems -> paperQuestions
    const rank: Record<string, number> = {
      batches: 1,
      papers: 2,
      questions: 3,
      assignments: 4,
      submissions: 5,
      paperItems: 6,
      paperQuestions: 7,
    };
    const trackedLocks = lockLog.filter((entry) => entry.table in rank);
    expect(trackedLocks.some((e) => e.table === 'batches' && e.id === idleBatch.id)).toBe(true);
    expect(trackedLocks.some((e) => e.table === 'papers' && e.id === paper.paper.id)).toBe(true);
    expect(trackedLocks.some((e) => e.table === 'questions' && e.id === q1.id)).toBe(true);
    expect(trackedLocks.some((e) => e.table === 'assignments' && e.id === closedAsgn.id)).toBe(true);
    for (let i = 1; i < trackedLocks.length; i++) {
      expect(rank[trackedLocks[i].table]).toBeGreaterThanOrEqual(rank[trackedLocks[i - 1].table]);
    }

    // 验证母题已删，槽位已移出，剩余题 orderIndex 压紧为 0，embedding 保留，试卷 fullLatex / updatedAt 已刷新
    expect(await db.get('questions', q1.id)).toBeUndefined();
    expect(await db.get('paperItems', paper.questions[0].id)).toBeUndefined();
    expect(await db.get('paperQuestions', paper.questions[0].id)).toBeUndefined();
    const siblingAfter = (await db.get('paperQuestions', paper.questions[1].id))!;
    expect(siblingAfter.orderIndex).toBe(0);
    expect(siblingAfter.embedding).toEqual(siblingBefore.embedding);
    const siblingItemAfter = (await db.get('paperItems', paper.questions[1].id))!;
    expect(siblingItemAfter.orderIndex).toBe(0);
    const paperAfter = (await db.get('papers', paper.paper.id))!;
    expect(paperAfter.updatedAt > paperUpdatedBefore).toBe(true);
    expect(paperAfter.fullLatex).not.toContain('可移出母题');
    expect(paperAfter.fullLatex).toContain('保留兄弟题');

    // 2. 保护拦截矩阵：存在错题 -> 409
    await db.put('mistakes', {
      id: randomUUID(),
      ownerId: teacher.id,
      questionResultId: null,
      paperQuestionId: siblingAfter.id,
      questionId: q2.id,
      title: '错题保护',
      stemLatex: '求 $3x=12$',
      studentWrongLatex: 'x=3',
      analysisLatex: '',
      figureSvg: null,
      figureImageKey: null,
      figureMode: 'auto',
      topicIds: [],
      favorite: false,
      mastered: false,
      corrections: [],
      similarItems: [],
      normalizedText: '3x=12',
      embedding: null,
      embeddingSpace: '',
      createdAt: now(),
      updatedAt: now(),
    });
    const blockedByMistake = await t('DELETE', `/questions/${q2.id}?detachUnused=true`);
    expect(blockedByMistake.statusCode).toBe(409);
    expect(await db.get('questions', q2.id)).toBeDefined();

    // 3. 保护拦截：已发布批次 -> 409；待批作业 -> 409
    const qPub = await createPoolQuestion(t, '已发布批次题：$x+5=7$');
    const pubPaper = await assemblePaper(t, '已发布测试卷', [qPub.id]);
    await db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      paperId: pubPaper.paper.id,
      providerId: null,
      promptTemplateId: null,
      title: '已发布期末批改',
      referenceFiles: [],
      referenceText: '',
      instructions: '',
      highRes: false,
      solveBeforeGrade: false,
      recheckMode: 'off',
      published: true,
      showAnswers: false,
      createdAt: now(),
    });
    expect((await t('DELETE', `/questions/${qPub.id}?detachUnused=true`)).statusCode).toBe(409);

    const qSub = await createPoolQuestion(t, '待批作业题：$x-1=4$');
    const subPaper = await assemblePaper(t, '待批作业卷', [qSub.id]);
    const subBatch = await db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      paperId: subPaper.paper.id,
      providerId: null,
      promptTemplateId: null,
      title: '作业批次',
      referenceFiles: [],
      referenceText: '',
      instructions: '',
      highRes: false,
      solveBeforeGrade: false,
      recheckMode: 'off',
      published: false,
      showAnswers: false,
      createdAt: now(),
    });
    const subAsgn = await db.put('assignments', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      batchId: subBatch.id,
      title: '周测作业',
      description: '',
      dueAt: null,
      status: 'closed',
      createdAt: now(),
      updatedAt: now(),
    });
    await db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: subAsgn.id,
      studentId: student.id,
      files: [],
      submissionId: null,
      state: 'submitted',
      submittedAt: now(),
      updatedAt: now(),
    });
    expect((await t('DELETE', `/questions/${qSub.id}?detachUnused=true`)).statusCode).toBe(409);
  });
});

describe.skipIf(!process.env.DATABASE_URL)('真实 PG16：delete-preview、detachUnused 事务与并发无死锁回归', () => {
  it('在真实 PG16 上完成闲置卷联动删题、历史保护 409、412 乐观锁与多轮并发删除零死锁', async () => {
    const connStr = process.env.DATABASE_URL!;
    await migrate(connStr);
    const db = pgFromEnv()!;
    try {
    const { teacher, cls, student, t } = await setupHarness(db);

    const qIdle1 = await createPoolQuestion(t, 'PG16 闲置题 1：$x+1=2$');
    const qIdle2 = await createPoolQuestion(t, 'PG16 闲置题 2：$x+2=4$');
    const qProtected = await createPoolQuestion(t, 'PG16 保护题：$x+3=6$');
    const idlePaper = await assemblePaper(t, 'PG16 闲置联删卷', [qIdle1.id, qIdle2.id]);
    const protectedPaper = await assemblePaper(t, 'PG16 活跃作业卷', [qProtected.id]);

    const openBatch = await db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      paperId: protectedPaper.paper.id,
      providerId: null,
      promptTemplateId: null,
      title: 'PG16 活跃批次',
      referenceFiles: [],
      referenceText: '',
      instructions: '',
      highRes: false,
      solveBeforeGrade: false,
      recheckMode: 'off',
      published: false,
      showAnswers: false,
      createdAt: now(),
    });
    await db.put('assignments', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      batchId: openBatch.id,
      title: 'PG16 开放作业',
      description: '',
      dueAt: null,
      status: 'open',
      createdAt: now(),
      updatedAt: now(),
    });

    // 1. delete-preview 准确识别可联动与被保护题
    const prevRes = await t('POST', '/questions/delete-preview', {
      questionIds: [qIdle1.id, qIdle2.id, qProtected.id],
    });
    expect(prevRes.statusCode).toBe(200);
    expect(prevRes.json().summary).toEqual({ total: 3, direct: 0, detachable: 2, blocked: 1 });

    // 2. 保护题严格 409
    expect((await t('DELETE', `/questions/${qProtected.id}?detachUnused=true`)).statusCode).toBe(409);

    // 3. 过期版本严格 412
    expect(
      (await t('DELETE', `/questions/${qIdle1.id}?detachUnused=true&expectedUpdatedAt=${encodeURIComponent('2020-01-01T00:00:00.000Z')}`)).statusCode,
    ).toBe(412);

    // 4. 并发联动删同卷两道闲置题 -> 零死锁、零 500、两题均安全移出并删除
    const live1 = (await db.get('questions', qIdle1.id))!;
    const live2 = (await db.get('questions', qIdle2.id))!;
    const [r1, r2] = await Promise.all([
      t('DELETE', `/questions/${qIdle1.id}?detachUnused=true&expectedUpdatedAt=${encodeURIComponent(live1.updatedAt)}`),
      t('DELETE', `/questions/${qIdle2.id}?detachUnused=true&expectedUpdatedAt=${encodeURIComponent(live2.updatedAt)}`),
    ]);
    expect(r1.statusCode).toBe(204);
    expect(r2.statusCode).toBe(204);
    expect(await db.get('questions', qIdle1.id)).toBeUndefined();
    expect(await db.get('questions', qIdle2.id)).toBeUndefined();
    const afterPaper = await t('GET', `/papers/${idlePaper.paper.id}`);
    expect(afterPaper.statusCode).toBe(200);
    expect(afterPaper.json().questions).toHaveLength(0);

    // 5. 多轮并发：DELETE /questions/:id?detachUnused=true vs DELETE /papers/:id -> 零死锁/500
    for (let round = 0; round < 6; round++) {
      const qr = await createPoolQuestion(t, `PG16 并发题 ${round}：$y=${round}x$`);
      const pr = await assemblePaper(t, `PG16 并发卷 ${round}`, [qr.id]);
      const [delQ, delP] = await Promise.all([
        t('DELETE', `/questions/${qr.id}?detachUnused=true`),
        t('DELETE', `/papers/${pr.paper.id}`),
      ]);
      expect(delQ.statusCode).toBeLessThan(500);
      expect(delP.statusCode).toBeLessThan(500);
      expect([204, 404, 409]).toContain(delQ.statusCode);
      expect([204, 404, 409]).toContain(delP.statusCode);
    }

    // 6. 历史答卷拦截回归（done submission）
    const qDone = await createPoolQuestion(t, 'PG16 历史答卷题：$a+b=c$');
    const donePaper = await assemblePaper(t, 'PG16 已批卷', [qDone.id]);
    const doneBatch = await db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      paperId: donePaper.paper.id,
      providerId: null,
      promptTemplateId: null,
      title: 'PG16 已批批次',
      referenceFiles: [],
      referenceText: '',
      instructions: '',
      highRes: false,
      solveBeforeGrade: false,
      recheckMode: 'off',
      published: false,
      showAnswers: false,
      createdAt: now(),
    });
    await db.put('submissions', {
      id: randomUUID(),
      batchId: doneBatch.id,
      studentId: student.id,
      label: '李四',
      sourceFiles: [{ key: 'subs/s2.png', mime: 'image/png', name: 's2.png', bytes: 128 }],
      pageCount: 1,
      status: 'done',
      progressText: '',
      error: null,
      totalScore: 3,
      maxScore: 3,
      needsReviewCount: 0,
      createdAt: now(),
      updatedAt: now(),
    });
    expect((await t('DELETE', `/questions/${qDone.id}?detachUnused=true`)).statusCode).toBe(409);
    } finally {
      await db.close();
    }
  });
});
