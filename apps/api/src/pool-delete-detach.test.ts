import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRepositories, migrate, pgFromEnv } from '@hongbi/db';
import type { Entity, Repositories } from '@hongbi/db';
import { hashPassword, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import { buildApi } from './index.js';
import { HttpError } from './context.js';
import { LockOrderRetryError, withLockOrderRetry } from './questions.js';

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
  const admin = await db.put('users', {
    id: randomUUID(),
    username: `pool_del_adm_${suffix}`,
    role: 'admin',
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
  const studentCookie = await login(student.username);
  const adminCookie = await login(admin.username);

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
    admin,
    cls,
    t: reqAs(teacherCookie),
    t2: reqAs(otherCookie),
    s: reqAs(studentCookie),
    adm: reqAs(adminCookie),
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

  it('P1-1：POST /questions/delete-preview 批量查询保持常数级 DB 调用，杜绝 N+1 风暴', async () => {
    const baseDb = new MemoryRepositories();
    const counts = { list: 0, exists: 0, paperPositionHistory: 0 };
    const countedDb = new Proxy(baseDb, {
      get(target, prop, receiver) {
        if (prop === 'list') {
          return async (...args: Parameters<Repositories['list']>) => {
            counts.list += 1;
            return target.list(...args);
          };
        }
        if (prop === 'exists') {
          return async (...args: Parameters<Repositories['exists']>) => {
            counts.exists += 1;
            return target.exists(...args);
          };
        }
        if (prop === 'paperPositionHistory') {
          return async (...args: Parameters<Repositories['paperPositionHistory']>) => {
            counts.paperPositionHistory += 1;
            return target.paperPositionHistory(...args);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    const { db, teacher, cls, student, t } = await setupHarness(countedDb);
    const qIds: string[] = [];
    const idleIds: string[] = [];
    for (let i = 0; i < 30; i++) {
      const q = await createPoolQuestion(t, `批量预检题 ${i}：$x+${i}=100$`);
      qIds.push(q.id);
      if (i < 15) idleIds.push(q.id);
    }
    const idlePaper = await assemblePaper(t, '批量预检闲置卷', idleIds);
    const blockedBatch = await db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      paperId: idlePaper.paper.id,
      providerId: null,
      promptTemplateId: null,
      title: '批量预检未发布批次',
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
      batchId: blockedBatch.id,
      studentId: student.id,
      label: '学生甲',
      sourceFiles: [{ key: 'subs/bulk.png', mime: 'image/png', name: 'bulk.png', bytes: 64 }],
      pageCount: 1,
      status: 'failed',
      progressText: '',
      error: 'failed',
      totalScore: null,
      maxScore: null,
      needsReviewCount: 0,
      createdAt: now(),
      updatedAt: now(),
    });
    await db.put('questionResults', {
      id: randomUUID(),
      submissionId: sub.id,
      paperQuestionId: idlePaper.questions[0].id,
      paperItemId: idlePaper.questions[0].id,
      questionId: null,
      orderIndex: 0,
      questionNo: '1',
      page: 1,
      score: 3,
      maxScore: 3,
      status: 'ok',
      verdict: 'correct',
      studentAnswerLatex: 'C',
      studentSteps: [],
      stepScores: [],
      partResults: [],
      comment: 'ok',
      wrongExcerptLatex: '',
      teacherOverridden: false,
      recheck: null,
      updatedAt: now(),
    });

    // 重置计数器后发起 30 题预览
    counts.list = 0;
    counts.exists = 0;
    counts.paperPositionHistory = 0;

    const res = await t('POST', '/questions/delete-preview', { questionIds: qIds });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.summary).toEqual({ total: 30, direct: 15, detachable: 14, blocked: 1 });
    expect(counts.exists).toBe(0);
    expect(counts.paperPositionHistory).toBe(0);
    // 常数级批量查询（questions / paperItems / paperQuestions / directResults / directMistakes / papers / batches / itemResults / pqResults / pqMistakes / assignments / submissions / assignmentSubmissions）
    expect(counts.list).toBeLessThanOrEqual(13);
  });

  it('P1-2：withLockOrderRetry 重试耗尽抛出 HttpError(409) 而非泄漏 500 内部异常', async () => {
    let attempts = 0;
    let caught: unknown;
    try {
      await withLockOrderRetry(async () => {
        attempts += 1;
        throw new LockOrderRetryError();
      }, 4);
    } catch (err) {
      caught = err;
    }
    expect(attempts).toBe(4);
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).statusCode).toBe(409);

    // 第 3 次成功应正常返回
    let recoverAttempts = 0;
    const ok = await withLockOrderRetry(async () => {
      recoverAttempts += 1;
      if (recoverAttempts < 3) throw new LockOrderRetryError();
      return 'recovered';
    }, 4);
    expect(ok).toBe('recovered');
    expect(recoverAttempts).toBe(3);

    // 非重试异常立即透传，不重试
    let nonRetryAttempts = 0;
    await expect(
      withLockOrderRetry(async () => {
        nonRetryAttempts += 1;
        throw new HttpError(412, '版本冲突');
      }, 4),
    ).rejects.toMatchObject({ statusCode: 412 });
    expect(nonRetryAttempts).toBe(1);
  });

  it('P2-1..3：三角色权限、批量上限 400、越权零持锁、解析中试卷拦截、仅旧镜像与配图共享保护', async () => {
    const baseDb = new MemoryRepositories();
    const lockLog: Array<{ table: Entity; id: string }> = [];
    const trackedDb = wrapLockRecorder(baseDb, lockLog);
    const { db, storage, teacher, otherTeacher, s, t, t2, adm } = await setupHarness(trackedDb);

    // 1. 学生角色严格 403
    const qBase = await createPoolQuestion(t, '权限测试题：$1+2=3$');
    expect((await s('GET', '/questions')).statusCode).toBe(403);
    expect((await s('POST', '/questions/delete-preview', { questionIds: [qBase.id] })).statusCode).toBe(403);
    expect((await s('DELETE', `/questions/${qBase.id}?detachUnused=true`)).statusCode).toBe(403);

    // 2. delete-preview 批量上限（0 题 / 201 题严格 400）
    expect((await t('POST', '/questions/delete-preview', { questionIds: [] })).statusCode).toBe(400);
    expect(
      (await t('POST', '/questions/delete-preview', {
        questionIds: Array.from({ length: 201 }, () => randomUUID()),
      })).statusCode,
    ).toBe(400);

    // 3. P2-2：越权教师调用 DELETE ?detachUnused=true 应在进入加锁事务前直接 403，零行锁
    const idleForLock = await assemblePaper(t, '他人闲置卷', [qBase.id]);
    lockLog.length = 0;
    const unauthDel = await t2('DELETE', `/questions/${qBase.id}?detachUnused=true`);
    expect(unauthDel.statusCode).toBe(403);
    expect(lockLog).toHaveLength(0);

    // 4. P2-1：跨教师试卷标题纵深脱敏（普通教师看到「其他教师的试卷」，管理员看到真实标题）
    const otherPaper = await db.put('papers', {
      id: randomUUID(),
      ownerId: otherTeacher.id,
      title: '机密教研卷',
      subject: '数学',
      sourceKind: 'library',
      status: 'done',
      sourceFiles: [],
      answerFiles: [],
      pageCount: 1,
      progressText: '',
      error: null,
      fullLatex: '',
      createdAt: now(),
      updatedAt: now(),
    });
    const crossSlotId = randomUUID();
    await db.put('paperItems', {
      id: crossSlotId,
      paperId: otherPaper.id,
      ownerId: otherTeacher.id,
      questionId: qBase.id,
      no: '9',
      orderIndex: 0,
      maxScore: 3,
      createdAt: now(),
      updatedAt: now(),
    });
    const prevTeacher = await t('POST', '/questions/delete-preview', { questionIds: [qBase.id] });
    expect(prevTeacher.statusCode).toBe(200);
    const crossRefForTeacher = prevTeacher.json().items[0].papers.find((p: { paperId: string }) => p.paperId === otherPaper.id);
    expect(crossRefForTeacher.title).toBe('其他教师的试卷');
    expect(prevTeacher.json().items[0].category).toBe('blocked');
    expect(prevTeacher.json().items[0].reason).toBe('关联其他教师的试卷');

    const detailTeacher = await t('GET', `/questions/${qBase.id}`);
    expect(detailTeacher.statusCode).toBe(200);
    expect(
      detailTeacher.json().papers.find((p: { paperId: string }) => p.paperId === otherPaper.id)?.title,
    ).toBe('其他教师的试卷');

    // 管理员跨教师预览与删除：能看到真实标题并联动删除
    const prevAdmin = await adm('POST', '/questions/delete-preview', { questionIds: [qBase.id] });
    expect(prevAdmin.statusCode).toBe(200);
    expect(
      prevAdmin.json().items[0].papers.find((p: { paperId: string }) => p.paperId === otherPaper.id)?.title,
    ).toBe('机密教研卷');
    expect(prevAdmin.json().items[0].category).toBe('detachable');
    const admDel = await adm('DELETE', `/questions/${qBase.id}?detachUnused=true`);
    expect(admDel.statusCode).toBe(204);
    expect(await db.get('questions', qBase.id)).toBeUndefined();
    expect((await t('GET', `/papers/${idleForLock.paper.id}`)).json().questions).toHaveLength(0);

    // 5. 解析中试卷（queued / extracting）严格拦截 409
    for (const status of ['queued', 'extracting'] as const) {
      const qParsing = await createPoolQuestion(t, `解析中试卷题_${status}`);
      const parsingPaper = await assemblePaper(t, `解析中_${status}`, [qParsing.id]);
      const rawP = (await db.get('papers', parsingPaper.paper.id))!;
      await db.put('papers', { ...rawP, status });
      const prevParsing = await t('POST', '/questions/delete-preview', { questionIds: [qParsing.id] });
      expect(prevParsing.statusCode).toBe(200);
      expect(prevParsing.json().items[0].category).toBe('blocked');
      expect(prevParsing.json().items[0].reason).toContain('正在解析中');
      expect((await t('DELETE', `/questions/${qParsing.id}?detachUnused=true`)).statusCode).toBe(409);
    }

    // 6. 仅剩旧镜像（paper_questions without paper_items）：闲置可删 vs 关联错题拦截 409
    const qLegacyIdle = await createPoolQuestion(t, '旧镜像闲置题：$2a=4$');
    const qLegacyBlocked = await createPoolQuestion(t, '旧镜像有错题：$3a=6$');
    const legacyPaper = await db.put('papers', {
      id: randomUUID(),
      ownerId: teacher.id,
      title: '历史旧镜像卷',
      subject: '数学',
      sourceKind: 'library',
      status: 'done',
      sourceFiles: [],
      answerFiles: [],
      pageCount: 1,
      progressText: '',
      error: null,
      fullLatex: '',
      createdAt: now(),
      updatedAt: now(),
    });
    const mirrorIdleId = randomUUID();
    const mirrorBlockedId = randomUUID();
    for (const [mid, qid, no, idx] of [
      [mirrorIdleId, qLegacyIdle.id, '1', 0],
      [mirrorBlockedId, qLegacyBlocked.id, '2', 1],
    ] as const) {
      await db.put('paperQuestions', {
        id: mid,
        paperId: legacyPaper.id,
        ownerId: teacher.id,
        questionId: qid,
        no,
        orderIndex: idx,
        kind: 'choice',
        stemLatex: `镜像题 ${no}`,
        optionsJson: ['A. 1', 'B. 2'],
        answerLatex: 'A',
        analysisLatex: '',
        maxScore: 3,
        figureSvg: null,
        figureImageKey: null,
        figureMode: 'auto',
        figureKind: 'none',
        figureCaption: '',
        rubric: [],
        knowledgePoints: [],
        normalizedText: `镜像题 ${no}`,
        embedding: null,
        embeddingSpace: '',
        createdAt: now(),
        updatedAt: now(),
      });
    }
    await db.put('mistakes', {
      id: randomUUID(),
      ownerId: teacher.id,
      questionResultId: null,
      paperQuestionId: mirrorBlockedId,
      questionId: null,
      title: '旧镜像错题',
      stemLatex: '旧镜像错题',
      studentWrongLatex: 'B',
      analysisLatex: '',
      figureSvg: null,
      figureImageKey: null,
      figureMode: 'auto',
      topicIds: [],
      favorite: false,
      mastered: false,
      corrections: [],
      similarItems: [],
      normalizedText: '旧镜像错题',
      embedding: null,
      embeddingSpace: '',
      createdAt: now(),
      updatedAt: now(),
    });

    const listLegacy = await t('GET', '/questions?limit=50');
    expect(listLegacy.statusCode).toBe(200);
    const listMap = new Map<string, { usageCount: number }>(
      listLegacy.json().items.map((x: { id: string; usageCount: number }) => [x.id, x]),
    );
    expect(listMap.get(qLegacyIdle.id)?.usageCount).toBe(1);
    expect(listMap.get(qLegacyBlocked.id)?.usageCount).toBe(1);

    const prevLegacy = await t('POST', '/questions/delete-preview', {
      questionIds: [qLegacyIdle.id, qLegacyBlocked.id],
    });
    expect(prevLegacy.statusCode).toBe(200);
    const prevLegacyMap = new Map<string, { category: string }>(
      prevLegacy.json().items.map((x: { id: string; category: string }) => [x.id, x]),
    );
    expect(prevLegacyMap.get(qLegacyIdle.id)?.category).toBe('detachable');
    expect(prevLegacyMap.get(qLegacyBlocked.id)?.category).toBe('blocked');

    expect((await t('DELETE', `/questions/${qLegacyBlocked.id}?detachUnused=true`)).statusCode).toBe(409);
    expect((await t('DELETE', `/questions/${qLegacyIdle.id}?detachUnused=true`)).statusCode).toBe(204);
    expect(await db.get('questions', qLegacyIdle.id)).toBeUndefined();
    expect(await db.get('paperQuestions', mirrorIdleId)).toBeUndefined();

    // 7. 配图共享保护 vs 独享配图清理（含 paperQuestion 选项子图）
    const sharedKey = 'figures/shared-circle.png';
    const exclusiveKey = 'figures/exclusive-main.png';
    const exclusiveMirrorOptKey = 'figures/exclusive-mirror-opt.png';
    storage.set(sharedKey, Buffer.from('shared-png'));
    storage.set(exclusiveKey, Buffer.from('exclusive-png'));
    storage.set(exclusiveMirrorOptKey, Buffer.from('mirror-opt-png'));

    const qShared1 = await createPoolQuestion(t, '共享配图题 1');
    const qShared2 = await createPoolQuestion(t, '共享配图题 2');
    const rawS1 = (await db.get('questions', qShared1.id))!;
    const rawS2 = (await db.get('questions', qShared2.id))!;
    await db.put('questions', { ...rawS1, figureImageKey: sharedKey });
    await db.put('questions', { ...rawS2, figureImageKey: sharedKey });

    expect((await t('DELETE', `/questions/${qShared1.id}?detachUnused=true`)).statusCode).toBe(204);
    expect(storage.has(sharedKey)).toBe(true); // 仍被 qShared2 引用，绝不误删

    const qExcl = await createPoolQuestion(t, '独享配图题');
    const rawExcl = (await db.get('questions', qExcl.id))!;
    await db.put('questions', { ...rawExcl, figureImageKey: exclusiveKey });
    const exclPaper = await assemblePaper(t, '独享配图闲置卷', [qExcl.id]);
    const rawPq = (await db.get('paperQuestions', exclPaper.questions[0].id))!;
    await db.put('paperQuestions', {
      ...rawPq,
      structuredOptions: [{ key: 'A', contentLatex: '图A', figureImageKey: exclusiveMirrorOptKey }],
    });

    expect((await t('DELETE', `/questions/${qExcl.id}?detachUnused=true`)).statusCode).toBe(204);
    expect(storage.has(exclusiveKey)).toBe(false);
    expect(storage.has(exclusiveMirrorOptKey)).toBe(false);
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
