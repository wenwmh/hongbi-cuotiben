import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRepositories, migrate, pgFromEnv } from '@hongbi/db';
import type { Repositories } from '@hongbi/db';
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
    username: `bulk_teacher_${suffix}`,
    role: 'teacher',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const otherTeacher = await db.put('users', {
    id: randomUUID(),
    username: `bulk_other_teacher_${suffix}`,
    role: 'teacher',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const admin = await db.put('users', {
    id: randomUUID(),
    username: `bulk_admin_${suffix}`,
    role: 'admin',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const student1 = await db.put('users', {
    id: randomUUID(),
    username: `bulk_stu1_${suffix}`,
    role: 'student',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const student2 = await db.put('users', {
    id: randomUUID(),
    username: `bulk_stu2_${suffix}`,
    role: 'student',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const cls = await db.put('classes', {
    id: randomUUID(),
    ownerId: teacher.id,
    name: `测试班_${suffix}`,
    code: String(Math.floor(100000 + Math.random() * 900000)),
    createdAt: at,
  });
  const otherCls = await db.put('classes', {
    id: randomUUID(),
    ownerId: otherTeacher.id,
    name: `别班_${suffix}`,
    code: String(Math.floor(100000 + Math.random() * 900000)),
    createdAt: at,
  });
  await db.put('memberships', {
    id: randomUUID(),
    classId: cls.id,
    studentId: student1.id,
    joinedAt: at,
  });
  await db.put('memberships', {
    id: randomUUID(),
    classId: cls.id,
    studentId: student2.id,
    joinedAt: at,
  });

  const app = await buildApi({
    workflow,
    dispatcher: { enqueue: async () => {} },
    box: new SecretBox(Buffer.alloc(32, 9).toString('hex')),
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
  const otherTeacherCookie = await login(otherTeacher.username);
  const adminCookie = await login(admin.username);
  const student1Cookie = await login(student1.username);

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
    at,
    storage,
    teacher,
    otherTeacher,
    admin,
    student1,
    student2,
    cls,
    otherCls,
    t: reqAs(teacherCookie),
    t2: reqAs(otherTeacherCookie),
    adm: reqAs(adminCookie),
    s1: reqAs(student1Cookie),
  };
}

async function seedBatch(
  db: Repositories,
  ownerId: string,
  title: string,
  classId: string | null = null,
) {
  return db.put('batches', {
    id: randomUUID(),
    ownerId,
    classId,
    paperId: null,
    providerId: null,
    promptTemplateId: null,
    title,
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
}

async function seedSubmission(
  db: Repositories,
  batchId: string,
  status: 'queued' | 'grading' | 'done' | 'failed',
  studentId: string | null = null,
) {
  const at = now();
  return db.put('submissions', {
    id: randomUUID(),
    batchId,
    studentId,
    label: studentId ? '学生答卷' : '测试答卷',
    sourceFiles: [{ key: `subs/${randomUUID()}.jpg`, name: 'p1.jpg', mime: 'image/jpeg', bytes: 128 }],
    pageCount: 1,
    status,
    totalScore: status === 'done' ? 8 : 0,
    maxScore: 10,
    needsReviewCount: 0,
    createdAt: at,
    updatedAt: at,
  });
}

async function seedAssignment(
  db: Repositories,
  ownerId: string,
  classId: string,
  batchId: string,
  status: 'open' | 'closed',
  title: string,
) {
  const at = now();
  return db.put('assignments', {
    id: randomUUID(),
    ownerId,
    classId,
    batchId,
    title,
    description: '',
    attachments: [],
    dueAt: null,
    allowResubmit: true,
    status,
    createdAt: at,
    updatedAt: at,
  });
}

describe('Batch deletion guards, lock order, and roster bulk removal (Memory)', () => {
  it('allows deleting empty, done, and failed batches while blocking queued, grading, regrading, and open assignments with 409', async () => {
    const db = new MemoryRepositories();
    const { teacher, student1, cls, t } = await setupHarness(db);

    // 1. Empty batch (0/0) -> 204
    const emptyBatch = await seedBatch(db, teacher.id, '空批次 0/0');
    expect((await t('DELETE', `/batches/${emptyBatch.id}`)).statusCode).toBe(204);
    expect(await db.get('batches', emptyBatch.id)).toBeUndefined();

    // 2. Done batch -> 204
    const doneBatch = await seedBatch(db, teacher.id, '已完成测试批次');
    await seedSubmission(db, doneBatch.id, 'done', student1.id);
    expect((await t('DELETE', `/batches/${doneBatch.id}`)).statusCode).toBe(204);

    // 3. Failed batch -> 204
    const failedBatch = await seedBatch(db, teacher.id, '失败测试批次');
    await seedSubmission(db, failedBatch.id, 'failed', student1.id);
    expect((await t('DELETE', `/batches/${failedBatch.id}`)).statusCode).toBe(204);

    // 4. Queued batch -> 409
    const queuedBatch = await seedBatch(db, teacher.id, '排队批改中批次');
    await seedSubmission(db, queuedBatch.id, 'queued', student1.id);
    const queuedRes = await t('DELETE', `/batches/${queuedBatch.id}`);
    expect(queuedRes.statusCode).toBe(409);
    expect(queuedRes.json().error).toContain('排队或正在批改');
    expect(await db.get('batches', queuedBatch.id)).toBeDefined();

    // 5. Grading batch -> 409
    const gradingBatch = await seedBatch(db, teacher.id, '正在批改批次');
    await seedSubmission(db, gradingBatch.id, 'grading', student1.id);
    const gradingRes = await t('DELETE', `/batches/${gradingBatch.id}`);
    expect(gradingRes.statusCode).toBe(409);
    expect(gradingRes.json().error).toContain('排队或正在批改');

    // 6. Regrading result -> 409
    const regradingBatch = await seedBatch(db, teacher.id, '单题重批中批次');
    const regradingSub = await seedSubmission(db, regradingBatch.id, 'done', student1.id);
    await db.put('questionResults', {
      id: randomUUID(),
      submissionId: regradingSub.id,
      questionNo: '1',
      orderIndex: 1,
      page: 1,
      anchorY: 100,
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'regrading',
      studentAnswerLatex: 'x=1',
      comment: '',
      wrongExcerptLatex: '',
      teacherOverridden: false,
      updatedAt: now(),
    });
    const regradingRes = await t('DELETE', `/batches/${regradingBatch.id}`);
    expect(regradingRes.statusCode).toBe(409);
    expect(regradingRes.json().error).toContain('单题重批');

    // 7. Open online assignment -> 409, then close -> 204
    const openAsgnBatch = await seedBatch(db, teacher.id, '开放中在线作业', cls.id);
    const openAsgn = await seedAssignment(db, teacher.id, cls.id, openAsgnBatch.id, 'open', '开放中在线作业');
    const openRes = await t('DELETE', `/batches/${openAsgnBatch.id}`);
    expect(openRes.statusCode).toBe(409);
    expect(openRes.json().error).toContain('收卷中');
    expect(openRes.json().error).not.toContain('接口');
    expect(await db.get('batches', openAsgnBatch.id)).toBeDefined();

    const closeRes = await t('PATCH', `/assignments/${openAsgn.id}`, { status: 'closed' });
    expect(closeRes.statusCode).toBe(200);
    const afterCloseRes = await t('DELETE', `/batches/${openAsgnBatch.id}`);
    expect(afterCloseRes.statusCode).toBe(204);
    expect(await db.get('batches', openAsgnBatch.id)).toBeUndefined();

    // 8. Closed assignment with failed submission (as.state === 'grading' pointing to failed sub) -> 204
    const failedAsgnBatch = await seedBatch(db, teacher.id, '已关闭失败作业', cls.id);
    const failedAsgn = await seedAssignment(db, teacher.id, cls.id, failedAsgnBatch.id, 'closed', '已关闭失败作业');
    const failedSub = await seedSubmission(db, failedAsgnBatch.id, 'failed', student1.id);
    await db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: failedAsgn.id,
      studentId: student1.id,
      files: [],
      submissionId: failedSub.id,
      state: 'grading',
      submittedAt: now(),
      updatedAt: now(),
    });
    expect((await t('DELETE', `/batches/${failedAsgnBatch.id}`)).statusCode).toBe(204);

    // 9. Closed assignment with submitted (ungraded) student work -> 409, preserving files & records
    const submittedAsgnBatch = await seedBatch(db, teacher.id, '已关闭待批作业', cls.id);
    const submittedAsgn = await seedAssignment(db, teacher.id, cls.id, submittedAsgnBatch.id, 'closed', '已关闭待批作业');
    const studentFileKey = `assignments/${submittedAsgn.id}/stu1.jpg`;
    await db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: submittedAsgn.id,
      studentId: student1.id,
      files: [{ key: studentFileKey, name: 'stu1.jpg', mime: 'image/jpeg', bytes: 128 }],
      submissionId: null,
      state: 'submitted',
      submittedAt: now(),
      updatedAt: now(),
    });
    const submittedRes = await t('DELETE', `/batches/${submittedAsgnBatch.id}`);
    expect(submittedRes.statusCode).toBe(409);
    expect(submittedRes.json().error).toContain('待批改');
    expect(await db.get('batches', submittedAsgnBatch.id)).toBeDefined();

    // 10. Closed assignment with grading state + null or dangling submissionId -> 409
    const nullGradingBatch = await seedBatch(db, teacher.id, '空答卷ID批改中', cls.id);
    const nullGradingAsgn = await seedAssignment(db, teacher.id, cls.id, nullGradingBatch.id, 'closed', '空答卷ID批改中');
    await db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: nullGradingAsgn.id,
      studentId: student1.id,
      files: [],
      submissionId: null,
      state: 'grading',
      submittedAt: now(),
      updatedAt: now(),
    });
    expect((await t('DELETE', `/batches/${nullGradingBatch.id}`)).statusCode).toBe(409);

    const otherBatchForCrossRef = await seedBatch(db, teacher.id, '跨批次答卷容器', cls.id);
    const crossBatchSub = await seedSubmission(db, otherBatchForCrossRef.id, 'done', student1.id);
    const danglingGradingBatch = await seedBatch(db, teacher.id, '跨批次答卷ID批改中', cls.id);
    const danglingGradingAsgn = await seedAssignment(
      db,
      teacher.id,
      cls.id,
      danglingGradingBatch.id,
      'closed',
      '跨批次答卷ID批改中',
    );
    await db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: danglingGradingAsgn.id,
      studentId: student1.id,
      files: [],
      submissionId: crossBatchSub.id,
      state: 'grading',
      submittedAt: now(),
      updatedAt: now(),
    });
    expect((await t('DELETE', `/batches/${danglingGradingBatch.id}`)).statusCode).toBe(409);

    // 11. Active solve lease (draftStandard solving) -> 409
    const solvingBatch = await seedBatch(db, teacher.id, '正在生成草稿标准批次', cls.id);
    await db.put('batches', {
      ...solvingBatch,
      draftStandard: {
        status: 'solving',
        sourceSubmissionId: null,
        solvingToken: randomUUID(),
        solvingOwner: 'job',
        solvingStartedAt: now(),
        generatedAt: null,
        updatedAt: now(),
        error: null,
        questions: [],
      },
    });
    const solvingRes = await t('DELETE', `/batches/${solvingBatch.id}`);
    expect(solvingRes.statusCode).toBe(409);
    expect(solvingRes.json().error).toContain('草稿标准');
  });

  it('enforces 3-role auth matrix on batch delete, roster removal, and bulk mistakes plus idempotency', async () => {
    const db = new MemoryRepositories();
    const { teacher, student1, cls, otherCls, t, t2, adm, s1 } = await setupHarness(db);

    // 1. Batch delete: student -> 403, otherTeacher -> 403, admin -> 204
    const b1 = await seedBatch(db, teacher.id, '权限校验批次', cls.id);
    expect((await s1('DELETE', `/batches/${b1.id}`)).statusCode).toBe(403);
    expect((await t2('DELETE', `/batches/${b1.id}`)).statusCode).toBe(403);
    expect(await db.get('batches', b1.id)).toBeDefined();
    expect((await adm('DELETE', `/batches/${b1.id}`)).statusCode).toBe(204);
    expect(await db.get('batches', b1.id)).toBeUndefined();

    // 2. Roster removal: student -> 403, otherTeacher -> 403, wrong class -> 404, repeated delete -> 404, admin -> 204
    expect((await s1('DELETE', `/classes/${cls.id}/students/${student1.id}`)).statusCode).toBe(403);
    expect((await t2('DELETE', `/classes/${cls.id}/students/${student1.id}`)).statusCode).toBe(403);
    expect((await t('DELETE', `/classes/${otherCls.id}/students/${student1.id}`)).statusCode).toBe(403);
    expect((await adm('DELETE', `/classes/${cls.id}/students/${student1.id}`)).statusCode).toBe(204);
    // Repeated delete is safe (404, no 500)
    expect((await t('DELETE', `/classes/${cls.id}/students/${student1.id}`)).statusCode).toBe(404);

    // 3. Bulk mistake delete: student -> 403, otherTeacher -> 403, owner -> 200 and idempotent repeat -> 200 { updated: 0 }
    const teacherMistake = await db.put('mistakes', {
      id: randomUUID(),
      ownerId: teacher.id,
      title: '教师错题权限测试',
      stemLatex: '2x=6',
      studentWrongLatex: 'x=2',
      analysisLatex: '除错',
      topicIds: [],
      favorite: false,
      mastered: false,
      corrections: [],
      similarItems: [],
      normalizedText: '2x=6',
      embedding: null,
      embeddingSpace: '',
      createdAt: now(),
      updatedAt: now(),
    });
    expect((await s1('POST', '/mistakes/bulk', { ids: [teacherMistake.id], action: 'delete' })).statusCode).toBe(403);
    expect((await t2('POST', '/mistakes/bulk', { ids: [teacherMistake.id], action: 'delete' })).statusCode).toBe(403);
    expect(await db.get('mistakes', teacherMistake.id)).toBeDefined();

    const del1 = await t('POST', '/mistakes/bulk', { ids: [teacherMistake.id], action: 'delete' });
    expect(del1.statusCode).toBe(200);
    expect(del1.json().updated).toBe(1);
    const del2 = await t('POST', '/mistakes/bulk', { ids: [teacherMistake.id], action: 'delete' });
    expect(del2.statusCode).toBe(200);
    expect(del2.json().updated).toBe(0);
  });

  it('preserves returned student mistakes and still-referenced figure images when deleting auto-draft batches', async () => {
    const db = new MemoryRepositories();
    const { teacher, student1, cls, storage, t } = await setupHarness(db);

    const sharedFigKey = `figures/shared-${randomUUID()}.png`;
    const orphanFigKey = `figures/orphan-${randomUUID()}.png`;
    const stuFileKey = `assignments/submitted-${randomUUID()}.jpg`;
    storage.set(sharedFigKey, Buffer.from('shared-figure'));
    storage.set(orphanFigKey, Buffer.from('orphan-figure'));
    storage.set(stuFileKey, Buffer.from('student-upload'));

    // Auto-draft paper with two questions: qShared (referenced by returned student mistake) and qOrphan (unreferenced)
    const draftPaper = await db.put('papers', {
      id: randomUUID(),
      ownerId: teacher.id,
      title: '自动草稿卷配图测试',
      subject: 'math',
      sourceKind: 'draft',
      sourceFiles: [],
      answerFiles: [],
      status: 'done',
      createdAt: now(),
      updatedAt: now(),
    });
    const qShared = await db.put('questions', {
      id: randomUUID(),
      ownerId: teacher.id,
      stemLatex: '三角形面积',
      answerLatex: '6',
      analysisLatex: '',
      knowledgePoints: [],
      kind: 'written',
      poolStatus: 'incomplete',
      figureImageKey: sharedFigKey,
      normalizedText: '三角形面积',
      embedding: null,
      embeddingSpace: '',
      createdAt: now(),
      updatedAt: now(),
    });
    const qOrphan = await db.put('questions', {
      id: randomUUID(),
      ownerId: teacher.id,
      stemLatex: '孤儿图题',
      answerLatex: '3',
      analysisLatex: '',
      knowledgePoints: [],
      kind: 'written',
      poolStatus: 'incomplete',
      figureImageKey: orphanFigKey,
      normalizedText: '孤儿图题',
      embedding: null,
      embeddingSpace: '',
      createdAt: now(),
      updatedAt: now(),
    });
    await db.put('paperItems', {
      id: randomUUID(),
      ownerId: teacher.id,
      paperId: draftPaper.id,
      questionId: qShared.id,
      orderIndex: 1,
      no: '1',
      maxScore: 5,
      createdAt: now(),
      updatedAt: now(),
    });
    await db.put('paperItems', {
      id: randomUUID(),
      ownerId: teacher.id,
      paperId: draftPaper.id,
      questionId: qOrphan.id,
      orderIndex: 2,
      no: '2',
      maxScore: 5,
      createdAt: now(),
      updatedAt: now(),
    });
    const batch = await db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      paperId: draftPaper.id,
      providerId: null,
      promptTemplateId: null,
      title: '配图保护测试批次',
      referenceFiles: [],
      referenceText: '',
      instructions: '',
      highRes: false,
      solveBeforeGrade: false,
      recheckMode: 'off',
      published: true,
      showAnswers: true,
      createdAt: now(),
    });
    const sub = await seedSubmission(db, batch.id, 'done', student1.id);
    const qr = await db.put('questionResults', {
      id: randomUUID(),
      submissionId: sub.id,
      questionId: qShared.id,
      questionNo: '1',
      orderIndex: 1,
      page: 1,
      anchorY: 120,
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '4',
      comment: '',
      wrongExcerptLatex: '',
      teacherOverridden: false,
      updatedAt: now(),
    });
    const returnedStudentMistake = await db.put('mistakes', {
      id: randomUUID(),
      ownerId: student1.id,
      questionId: qShared.id,
      questionResultId: qr.id,
      title: '已发还学生错题',
      stemLatex: '三角形面积',
      studentWrongLatex: '4',
      analysisLatex: '',
      figureImageKey: sharedFigKey,
      topicIds: [],
      favorite: false,
      mastered: false,
      corrections: [],
      similarItems: [],
      normalizedText: '三角形面积',
      embedding: null,
      embeddingSpace: '',
      createdAt: now(),
      updatedAt: now(),
    });

    // Also verify closed + submitted preserves stuFileKey on 409
    const guardBatch = await seedBatch(db, teacher.id, '守卫存储测试批次', cls.id);
    const guardAsgn = await seedAssignment(db, teacher.id, cls.id, guardBatch.id, 'closed', '守卫存储测试作业');
    await db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: guardAsgn.id,
      studentId: student1.id,
      files: [{ key: stuFileKey, name: 'upload.jpg', mime: 'image/jpeg', bytes: 14 }],
      submissionId: null,
      state: 'submitted',
      submittedAt: now(),
      updatedAt: now(),
    });
    expect((await t('DELETE', `/batches/${guardBatch.id}`)).statusCode).toBe(409);
    expect(storage.has(stuFileKey)).toBe(true);

    // Delete auto-draft batch
    expect((await t('DELETE', `/batches/${batch.id}`)).statusCode).toBe(204);
    expect(await db.get('batches', batch.id)).toBeUndefined();
    // Returned student mistake remains intact
    expect(await db.get('mistakes', returnedStudentMistake.id)).toBeDefined();
    // Figure still referenced by returned student mistake is preserved
    expect(storage.has(sharedFigKey)).toBe(true);
    // Unreferenced orphan figure from auto-draft paper is cleaned up
    expect(storage.has(orphanFigKey)).toBe(false);
  });

  it('acquires locks in strict global order batches -> papers -> questions -> assignments -> submissions', async () => {
    const baseDb = new MemoryRepositories();
    const lockOrder: string[] = [];
    const trackedDb = new Proxy(baseDb, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async <T,>(fn: (tx: Repositories) => Promise<T>) =>
            target.transaction(async (tx) =>
              fn(
                new Proxy(tx, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === 'lock') {
                      return async (table: Parameters<Repositories['lock']>[0], recordId: string) => {
                        lockOrder.push(`${String(table)}:${recordId}`);
                        return txTarget.lock(table, recordId);
                      };
                    }
                    const value = Reflect.get(txTarget, txProp, txReceiver);
                    return typeof value === 'function' ? value.bind(txTarget) : value;
                  },
                }),
              ),
            );
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Repositories;

    const { teacher, student1, cls, t } = await setupHarness(trackedDb);
    const paper = await baseDb.put('papers', {
      id: randomUUID(),
      ownerId: teacher.id,
      title: '自动草稿卷',
      subject: 'math',
      sourceKind: 'draft',
      sourceFiles: [],
      answerFiles: [],
      status: 'done',
      createdAt: now(),
      updatedAt: now(),
    });
    const q1 = await baseDb.put('questions', {
      id: '00000000-0000-4000-8000-000000000001',
      ownerId: teacher.id,
      stemLatex: '1+1',
      answerLatex: '2',
      analysisLatex: '',
      knowledgePoints: [],
      kind: 'written',
      poolStatus: 'candidate',
      normalizedText: '1+1',
      embedding: null,
      embeddingSpace: '',
      createdAt: now(),
      updatedAt: now(),
    });
    const q2 = await baseDb.put('questions', {
      ...q1,
      id: '00000000-0000-4000-8000-000000000002',
    });
    await baseDb.put('paperItems', {
      id: randomUUID(),
      ownerId: teacher.id,
      paperId: paper.id,
      questionId: q2.id,
      orderIndex: 1,
      no: '1',
      maxScore: 5,
      createdAt: now(),
      updatedAt: now(),
    });
    await baseDb.put('paperItems', {
      id: randomUUID(),
      ownerId: teacher.id,
      paperId: paper.id,
      questionId: q1.id,
      orderIndex: 2,
      no: '2',
      maxScore: 5,
      createdAt: now(),
      updatedAt: now(),
    });
    const batch = await baseDb.put('batches', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      paperId: paper.id,
      providerId: null,
      promptTemplateId: null,
      title: '锁序验证批次',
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
    const asgn = await seedAssignment(baseDb, teacher.id, cls.id, batch.id, 'closed', '锁序作业');
    const subB = await baseDb.put('submissions', {
      id: '00000000-0000-4000-8000-0000000000b2',
      batchId: batch.id,
      studentId: student1.id,
      label: '学生答卷B',
      sourceFiles: [{ key: `subs/${randomUUID()}.jpg`, name: 'b.jpg', mime: 'image/jpeg', bytes: 128 }],
      pageCount: 1,
      status: 'done',
      totalScore: 8,
      maxScore: 10,
      needsReviewCount: 0,
      createdAt: now(),
      updatedAt: now(),
    });
    const subA = await baseDb.put('submissions', {
      id: '00000000-0000-4000-8000-0000000000a1',
      batchId: batch.id,
      studentId: student1.id,
      label: '学生答卷A',
      sourceFiles: [{ key: `subs/${randomUUID()}.jpg`, name: 'a.jpg', mime: 'image/jpeg', bytes: 128 }],
      pageCount: 1,
      status: 'done',
      totalScore: 8,
      maxScore: 10,
      needsReviewCount: 0,
      createdAt: now(),
      updatedAt: now(),
    });

    lockOrder.length = 0;
    const res = await t('DELETE', `/batches/${batch.id}`);
    expect(res.statusCode).toBe(204);
    const firstAcquisitionOrder = [...new Set(lockOrder)];
    expect(firstAcquisitionOrder).toEqual([
      `batches:${batch.id}`,
      `papers:${paper.id}`,
      `questions:${q1.id}`,
      `questions:${q2.id}`,
      `assignments:${asgn.id}`,
      `submissions:${subA.id}`,
      `submissions:${subB.id}`,
    ]);
  });

  it('removes multiple students from class roster while preserving their historical submissions and mistakes', async () => {
    const db = new MemoryRepositories();
    const { teacher, student1, student2, cls, t } = await setupHarness(db);

    const batch = await seedBatch(db, teacher.id, '历史作业', cls.id);
    const sub1 = await seedSubmission(db, batch.id, 'done', student1.id);
    const studentMistake = await db.put('mistakes', {
      id: randomUUID(),
      ownerId: student1.id,
      title: '学生历史错题',
      stemLatex: 'x^2=4',
      studentWrongLatex: 'x=2',
      analysisLatex: '漏解',
      topicIds: [],
      favorite: false,
      mastered: false,
      corrections: [],
      similarItems: [],
      normalizedText: 'x^2=4',
      embedding: null,
      embeddingSpace: '',
      createdAt: now(),
      updatedAt: now(),
    });

    expect((await t('DELETE', `/classes/${cls.id}/students/${student1.id}`)).statusCode).toBe(204);
    expect((await t('DELETE', `/classes/${cls.id}/students/${student2.id}`)).statusCode).toBe(204);

    const remainingRes = await t('GET', `/classes/${cls.id}/students`);
    expect(remainingRes.statusCode).toBe(200);
    expect(remainingRes.json()).toEqual([]);

    // Historical submission and personal mistake remain intact
    expect(await db.get('submissions', sub1.id)).toBeDefined();
    expect(await db.get('mistakes', studentMistake.id)).toBeDefined();
  });
});

const pgEnabled = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!pgEnabled)('PG16 real database batch deletion protection and concurrency', () => {
  it('enforces open-assignment & grading guards and survives concurrent DELETE vs PATCH/DELETE without deadlocks', async () => {
    await migrate(process.env.TEST_DATABASE_URL!);
    const db = pgFromEnv({ DATABASE_URL: process.env.TEST_DATABASE_URL });
    const { teacher, student1, cls, t } = await setupHarness(db);

    // 1. Open assignment blocked with 409, closed assignment deletes cleanly
    const batch1 = await seedBatch(db, teacher.id, 'PG16 开放作业', cls.id);
    const asgn1 = await seedAssignment(db, teacher.id, cls.id, batch1.id, 'open', 'PG16 开放作业');
    expect((await t('DELETE', `/batches/${batch1.id}`)).statusCode).toBe(409);

    expect((await t('PATCH', `/assignments/${asgn1.id}`, { status: 'closed' })).statusCode).toBe(200);
    expect((await t('DELETE', `/batches/${batch1.id}`)).statusCode).toBe(204);
    expect(await db.get('batches', batch1.id)).toBeUndefined();

    // 1b. Closed assignment with submitted student work -> 409 on PG16
    const batchSubmitted = await seedBatch(db, teacher.id, 'PG16 已关闭待批作业', cls.id);
    const asgnSubmitted = await seedAssignment(
      db,
      teacher.id,
      cls.id,
      batchSubmitted.id,
      'closed',
      'PG16 已关闭待批作业',
    );
    await db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: asgnSubmitted.id,
      studentId: student1.id,
      files: [],
      submissionId: null,
      state: 'submitted',
      submittedAt: now(),
      updatedAt: now(),
    });
    expect((await t('DELETE', `/batches/${batchSubmitted.id}`)).statusCode).toBe(409);
    expect(await db.get('batches', batchSubmitted.id)).toBeDefined();

    // 1c. Auto-draft paper batch deletes cleanly on real PG16 without in-transaction Promise.all
    const draftPaper = await db.put('papers', {
      id: randomUUID(),
      ownerId: teacher.id,
      title: 'PG16 自动草稿卷',
      subject: 'math',
      sourceKind: 'draft',
      sourceFiles: [],
      answerFiles: [],
      status: 'done',
      createdAt: now(),
      updatedAt: now(),
    });
    const draftBatch = await db.put('batches', {
      id: randomUUID(),
      ownerId: teacher.id,
      classId: cls.id,
      paperId: draftPaper.id,
      providerId: null,
      promptTemplateId: null,
      title: 'PG16 自动草稿批次',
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
    expect((await t('DELETE', `/batches/${draftBatch.id}`)).statusCode).toBe(204);
    expect(await db.get('batches', draftBatch.id)).toBeUndefined();
    expect(await db.get('papers', draftPaper.id)).toBeUndefined();

    // 2. Concurrent DELETE /batches/:id vs PATCH /assignments/:id (closing/reopening) across 8 rounds -> zero deadlocks/500s
    for (let round = 0; round < 8; round++) {
      const b = await seedBatch(db, teacher.id, `PG16 并发批次 ${round}`, cls.id);
      const a = await seedAssignment(db, teacher.id, cls.id, b.id, 'open', `PG16 并发作业 ${round}`);
      await seedSubmission(db, b.id, 'done', student1.id);

      const [del1, del2, patchRes] = await Promise.all([
        t('DELETE', `/batches/${b.id}`),
        t('DELETE', `/batches/${b.id}`),
        t('PATCH', `/assignments/${a.id}`, { status: 'closed' }),
      ]);

      for (const r of [del1, del2, patchRes]) {
        expect(r.statusCode).toBeLessThan(500);
      }
      const deletedCount = [del1, del2].filter((r) => r.statusCode === 204).length;
      expect(deletedCount).toBeLessThanOrEqual(1);

      const remainingBatch = await db.get('batches', b.id);
      if (deletedCount === 1) {
        expect(remainingBatch).toBeUndefined();
      } else {
        expect(remainingBatch).toBeDefined();
        // Now that assignment is closed, subsequent delete must succeed cleanly
        expect((await t('DELETE', `/batches/${b.id}`)).statusCode).toBe(204);
      }
    }
  });
});
